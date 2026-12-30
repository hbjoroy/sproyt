use std::time::Duration;

use axum::{
    Router,
    extract::DefaultBodyLimit,
    http::HeaderName,
    middleware,
    routing::{delete, get, post},
};
use tower_http::{
    request_id::{MakeRequestUuid, PropagateRequestIdLayer, SetRequestIdLayer},
    trace::TraceLayer,
};
use tracing::{info, warn};
use tracing_subscriber::EnvFilter;

use crate::{
    account_data::AccountDataService,
    agent::AgentService,
    auth::AuthService,
    chat::ChatEngine,
    config::{AppConfig, AuthMode, LogFormat},
    db,
    enrollment::EnrollmentService,
    integration::IntegrationService,
    notification::NotificationService,
    operations::{OperationalState, healthz, metrics, record_metrics},
    process::{HeartGateway, ProcessService, SharedProcessGateway},
    web::account::{
        add_favorite_circle, add_saved_emoji, check_push_subscription, count_emoji_use,
        disable_channel_notifications, emoji_use, enable_channel_notifications, favorite_circles,
        notification_settings, record_client_event, remove_favorite_circle, remove_saved_emoji,
        remove_saved_status, save_notification_preferences, saved_emojis, saved_statuses,
        subscribe_push, unsubscribe_push,
    },
    web::account_export::export_my_data,
    web::agents::{
        approve_agent_message, create_agent, grant_agent, list_owned_agents, revoke_agent,
        revoke_agent_grant, rotate_agent_credential,
    },
    web::assets::{
        app_bundle, client_core_wasm, client_store, client_store_legacy, dice_sprite, flag_font,
        offline_page, pwa_manifest, service_worker, wave_logo_192, wave_logo_512,
    },
    web::auth::{
        auth_callback, auth_login, auth_logout, auth_refresh, auth_session, share_identity,
    },
    web::browser::index,
    web::enrollment::{create_enrollment_invitation, create_global_enrollment_invitation},
    web::integrations::{create_grafana_integration, receive_grafana_alerts, receive_report},
    web::mcp::mcp_handler,
    web::media::{download_media, download_media_attachment, download_media_preview, upload_media},
    web::processes::{
        bind_process_application, configure_application, configure_application_processor,
        configure_process_binding, configure_process_role, configure_task_route, correlate_process,
        get_process, inspect_process, list_process_applications, set_heart_feature, start_process,
    },
    web::socket::ws_handler,
    web::stream::{command_handler, events_handler},
    web::system::{add_security_headers, app_readyz, versionz},
};

#[derive(Clone)]
pub(super) struct AppState {
    pub(super) topics: Option<crate::topics::TopicStore>,
    pub(super) native_sessions: Option<crate::native_sessions::NativeSessions>,
    pub(super) media_store: Option<crate::media_store::MediaStore>,
    pub(super) auth: AuthService,
    pub(super) chat: ChatEngine,
    pub(super) account_data: AccountDataService,
    pub(super) operations: OperationalState,
    pub(super) processes: ProcessService,
    pub(super) agents: AgentService,
    pub(super) chat_agents: Option<crate::chatbot::CircleChatAgents>,
    pub(super) integrations: IntegrationService,
    pub(super) notifications: NotificationService,
    pub(super) imagegen: Option<crate::imagegen::ImageGeneration>,
    pub(super) emoji_smith: Option<crate::emoji_smith::EmojiSmith>,
    pub(super) process_pilot: Option<crate::process_pilot::ProcessPilot>,
    pub(super) work_items: Option<crate::work_items::WorkItems>,
    pub(super) enrollment: Option<EnrollmentService>,
    pub(super) websocket_idle_timeout: Duration,
    pub(super) advanced_ui_enabled: bool,
    pub(super) agent_ui_enabled: bool,
}

impl axum::extract::FromRef<AppState> for OperationalState {
    fn from_ref(state: &AppState) -> Self {
        state.operations.clone()
    }
}

pub(super) async fn run() -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    if std::env::args().nth(1).as_deref() == Some("media-policy") {
        let database = AppConfig::database_from_env()?;
        init_tracing(AppConfig::log_format_from_env()?)?;
        let pool = db::connect_postgres_pool(&database, 2).await?;
        crate::media_store::MediaStore::initialize_policy_from_env(&database, pool.as_ref())
            .await?;
        info!("shared media budget initialized or matched existing policy");
        return Ok(());
    }
    if std::env::args().nth(1).as_deref() == Some("media-worker") {
        return Err("use the separate sproyt-media-worker binary".into());
    }
    if matches!(
        std::env::args().nth(1).as_deref(),
        Some("migrate" | "migrate-media")
    ) {
        let database = AppConfig::database_from_env()?;
        init_tracing(AppConfig::log_format_from_env()?)?;
        db::migrate(&database).await?;
        if std::env::args().nth(1).as_deref() == Some("migrate-media") {
            let pool = db::connect_postgres_pool(&database, 2).await?;
            crate::media_store::MediaStore::initialize_policy_from_env(&database, pool.as_ref())
                .await?;
        }
        info!(database = %database.kind(), "database migrations applied");
        return Ok(());
    }
    let config = AppConfig::from_env()?;
    crate::auth::blocked_accounts()?;
    init_tracing(config.log_format())?;
    let address = config.bind_address();
    let operations = OperationalState::default();
    let postgres_pool =
        db::connect_postgres_pool(config.database(), config.db_max_connections()).await?;
    operations.observe_postgres_pool(postgres_pool.as_ref());
    let repositories = db::connect_repositories(config.database(), postgres_pool.as_ref()).await?;
    let notifications =
        NotificationService::connect(config.database(), postgres_pool.as_ref()).await?;
    notifications.start_worker(operations.subscribe_shutdown());
    let auth = match config.auth_mode() {
        AuthMode::Development => AuthService::development(),
        AuthMode::Oidc => {
            AuthService::oidc(
                config
                    .oidc()
                    .expect("OIDC config is present when OIDC mode is selected"),
            )
            .await?
        }
    };
    let imagegen =
        crate::imagegen::ImageGeneration::from_env(config.database(), postgres_pool.as_ref())
            .await?;
    if let Some(service) = &imagegen {
        service.start_worker(operations.subscribe_shutdown());
    }
    let chat = ChatEngine::start(repositories.chat);
    let topics =
        crate::topics::TopicStore::connect(config.database(), postgres_pool.as_ref()).await?;
    crate::topics::spawn(topics.clone(), operations.subscribe_shutdown());
    let chat_agents =
        crate::chatbot::CircleChatAgents::from_env(config.database(), postgres_pool.as_ref())
            .await?;
    chat_agents.start_worker(chat.clone(), operations.subscribe_shutdown());
    let process_pilot =
        crate::process_pilot::ProcessPilot::from_env(config.database(), postgres_pool.as_ref())
            .await?;
    if let Some(pilot) = &process_pilot {
        pilot.start_worker(chat.clone(), operations.subscribe_shutdown());
    }
    let work_items =
        crate::work_items::WorkItems::from_env(config.database(), postgres_pool.as_ref()).await?;
    work_items.start_worker(chat.clone(), operations.subscribe_shutdown());
    work_items.start_feedback_worker(
        chat_agents.clone(),
        chat.clone(),
        operations.subscribe_shutdown(),
    );
    let media_store =
        crate::media_store::MediaStore::from_env(config.database(), postgres_pool.as_ref()).await?;
    if let Some(store) = &media_store {
        store.start_cleanup(operations.subscribe_shutdown());
    }
    let native_sessions =
        crate::native_sessions::NativeSessions::from_env(&config, postgres_pool.as_ref()).await?;
    let state = AppState {
        topics: Some(topics),
        native_sessions,
        media_store,
        process_pilot,
        work_items: Some(work_items),
        imagegen,
        emoji_smith: crate::emoji_smith::EmojiSmith::from_env()?,
        auth,
        chat,
        account_data: AccountDataService::new(repositories.profiles, repositories.account_exports),
        operations: operations.clone(),
        processes: process_service_from_env(repositories.process)?,
        agents: AgentService::new(repositories.agent),
        chat_agents: Some(chat_agents),
        integrations: IntegrationService::new(repositories.integration),
        notifications,
        enrollment: EnrollmentService::from_env()?,
        websocket_idle_timeout: config.websocket_idle_timeout(),
        advanced_ui_enabled: std::env::var("SPROYT_UI_ADVANCED_ENABLED").as_deref() == Ok("true"),
        agent_ui_enabled: std::env::var("SPROYT_UI_AGENT_ENABLED").as_deref() == Ok("true"),
    };
    let app = build_router(state, operations.clone());

    let listener = tokio::net::TcpListener::bind(address).await?;
    operations.set_ready(true);
    info!(
        %address,
        environment = %config.environment(),
        database = %config.database().kind(),
        "Sproyt is ready"
    );
    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal(operations))
        .await?;

    Ok(())
}

pub(super) fn build_router(state: AppState, operations: OperationalState) -> Router {
    let request_id_header = HeaderName::from_static("x-request-id");
    Router::new()
        .route(
            "/api/v1/channels/{channel}/governance",
            get(crate::web::channel_governance::get),
        )
        .route(
            "/api/v1/channels/{channel}/events-enabled",
            axum::routing::put(crate::web::channel_governance::set_events_enabled),
        )
        .route(
            "/api/v1/channels/{channel}/hidden",
            axum::routing::put(crate::web::channel_governance::set_hidden),
        )
        .route(
            "/api/v1/channels/{channel}/members/{user}/role",
            axum::routing::put(crate::web::channel_governance::set_role),
        )
        .route(
            "/api/v1/channels/{channel}/events",
            get(crate::web::events::list).post(crate::web::events::create),
        )
        .route(
            "/api/v1/channels/{channel}/events/references",
            post(crate::web::events::references),
        )
        .route(
            "/api/v1/channels/{channel}/events/{event}",
            get(crate::web::events::detail).put(crate::web::events::update),
        )
        .route(
            "/api/v1/channels/{channel}/events/{event}/cancel",
            post(crate::web::events::cancel),
        )
        .route(
            "/api/v1/channels/{channel}/events/{event}/acknowledge",
            post(crate::web::events::acknowledge),
        )
        .route(
            "/api/v1/channels/{channel}/events/{event}/rsvp",
            axum::routing::put(crate::web::events::rsvp),
        )
        .route(
            "/api/v1/channels/{channel}/events/{event}/responses",
            get(crate::web::events::responses),
        )
        .route(
            "/api/v1/channels/{channel}/events/{event}/images",
            get(crate::web::events::images).post(crate::web::events::add_image),
        )
        .route(
            "/api/v1/channels/{channel}/events/{event}/images/{media}",
            axum::routing::delete(crate::web::events::remove_image),
        )
        .route(
            "/api/v1/channels/{channel}/events/{event}/cover",
            axum::routing::put(crate::web::events::cover),
        )
        .route(
            "/api/v1/channels/{channel}/events/{event}/messages",
            get(crate::web::events::messages),
        )
        .route(
            "/api/v1/channels/{channel_id}/topics",
            get(crate::web::topics::list).put(crate::web::topics::set_enabled),
        )
        .route(
            "/api/v1/channels/{channel_id}/topics/matches",
            get(crate::web::topics::matches),
        )
        .route(
            "/api/v1/channels/{channel_id}/topics/context",
            get(crate::web::topic_context::topic_context),
        )
        .merge(crate::web::native::routes())
        .route("/api/v1/native/ws", get(crate::web::native_chat::socket))
        .route(
            "/api/v1/native/commands",
            post(crate::web::native_chat::command).layer(DefaultBodyLimit::max(64 * 1024)),
        )
        .route("/", get(index))
        .route("/healthz", get(healthz))
        .route("/readyz", get(app_readyz))
        .route("/versionz", get(versionz))
        .route("/manifest.webmanifest", get(pwa_manifest))
        .route("/assets/client-store.js", get(client_store_legacy))
        .route(
            "/assets/client-store/{revision}/client-store.js",
            get(client_store),
        )
        .route("/assets/app/{revision}/app.js", get(app_bundle))
        .route(
            "/assets/client-core/{revision}/client-core.wasm",
            get(client_core_wasm),
        )
        .route("/service-worker.js", get(service_worker))
        .route("/offline", get(offline_page))
        .route("/assets/dice/v1/{file}", get(dice_sprite))
        .route("/assets/fonts/flags-v1.woff2", get(flag_font))
        .route("/assets/sproyt-wave-icon-192.png", get(wave_logo_192))
        .route("/assets/sproyt-wave-icon-512.png", get(wave_logo_512))
        .route("/metrics", get(metrics))
        .route("/auth/login", get(auth_login))
        .route("/auth/callback", get(auth_callback))
        .route("/auth/session", get(auth_session))
        .route("/auth/share-identity", get(share_identity))
        .route("/share-target", get(index))
        .route("/auth/refresh", post(auth_refresh))
        .route("/auth/logout", get(auth_logout))
        .route("/api/v1/me/export", get(export_my_data))
        .route(
            "/api/v1/me/circles/{circle_id}/chat-agents",
            get(crate::web::agent_memory::agents),
        )
        .route(
            "/api/v1/me/circles/{circle_id}/chat-agents/{agent_id}/memory",
            get(crate::web::agent_memory::read).patch(crate::web::agent_memory::choice),
        )
        .route(
            "/api/v1/me/circles/{circle_id}/chat-agents/{agent_id}/memory/actions",
            post(crate::web::agent_memory::action),
        )
        .route(
            "/api/v1/me/emojis",
            get(saved_emojis)
                .post(add_saved_emoji)
                .delete(remove_saved_emoji),
        )
        .route("/api/v1/me/emoji-use", get(emoji_use).post(count_emoji_use))
        .route(
            "/api/v1/me/mark-all-read",
            post(crate::web::account::mark_all_read),
        )
        .route("/api/v1/me/favorite-circles", get(favorite_circles))
        .route(
            "/api/v1/me/personal-space",
            post(crate::web::personal_space::open),
        )
        .route(
            "/api/v1/me/personal-space/note",
            get(crate::web::personal_space::note)
                .put(crate::web::personal_space::save_note)
                .layer(DefaultBodyLimit::max(512 * 1024)),
        )
        .route(
            "/api/v1/me/personal-space/saved-links/{message_id}",
            post(crate::web::personal_space::save_link),
        )
        .route(
            "/api/v1/me/personal-space/sources/{channel_id}/{message_id}/{sequence}",
            get(crate::web::personal_space::source_message),
        )
        .route(
            "/api/v1/people/{person}/avatar",
            get(crate::web::avatars::published),
        )
        .route("/api/v1/me/avatar", get(crate::web::avatars::current))
        .route(
            "/api/v1/me/avatar/generate/{style}/{request}",
            post(crate::web::avatars::generate).layer(DefaultBodyLimit::max(8 * 1024 * 1024)),
        )
        .route(
            "/api/v1/me/avatar/{id}/preview",
            get(crate::web::avatars::preview),
        )
        .route(
            "/api/v1/me/avatar/{id}/retry",
            post(crate::web::avatars::retry),
        )
        .route(
            "/api/v1/me/avatar/{id}/review",
            post(crate::web::avatars::review),
        )
        .route(
            "/api/v1/people/{person}/card",
            get(crate::web::account::person_card),
        )
        .route(
            "/api/v1/me/favorite-circles/{circle_id}",
            axum::routing::put(add_favorite_circle).delete(remove_favorite_circle),
        )
        .route(
            "/api/v1/me/statuses",
            get(saved_statuses).delete(remove_saved_status),
        )
        .route("/api/v1/client-events", post(record_client_event))
        .route(
            "/api/v1/me/notifications",
            get(notification_settings).put(save_notification_preferences),
        )
        .route(
            "/api/v1/me/push-subscriptions",
            post(subscribe_push).delete(unsubscribe_push),
        )
        .route(
            "/api/v1/me/push-subscriptions/check",
            post(check_push_subscription).layer(DefaultBodyLimit::max(8 * 1024)),
        )
        .route(
            "/api/v1/channels/{id}/notifications",
            axum::routing::put(enable_channel_notifications).delete(disable_channel_notifications),
        )
        .route(
            "/api/v1/channels/{id}/typing",
            post(crate::web::channel_typing::pulse),
        )
        .route(
            "/api/v1/channels/{id}/channel-references",
            post(crate::web::channel_references::resolve).layer(DefaultBodyLimit::max(8192)),
        )
        .route(
            "/api/v1/channels/{id}/thread-root-previews",
            post(crate::web::thread_previews::list).layer(DefaultBodyLimit::max(4096)),
        )
        .route(
            "/api/v1/circles/{id}/enrollment-invitations",
            post(create_enrollment_invitation),
        )
        .route(
            "/api/v1/enrollment-invitations",
            post(create_global_enrollment_invitation),
        )
        .route("/api/v1/channels/{id}/media", post(upload_media))
        .route(
            "/api/v1/media-uploads/config",
            get(crate::web::media_uploads::configuration),
        )
        .route(
            "/api/v1/channels/{id}/media-uploads",
            post(crate::web::media_uploads::create).layer(DefaultBodyLimit::max(8192)),
        )
        .route(
            "/api/v1/media-uploads/{id}",
            get(crate::web::media_uploads::status).delete(crate::web::media_uploads::abort),
        )
        .route(
            "/api/v1/media-uploads/{id}/chunks/{index}",
            axum::routing::put(crate::web::media_uploads::put_chunk),
        )
        .route(
            "/api/v1/media-uploads/{id}/complete",
            post(crate::web::media_uploads::complete),
        )
        .route(
            "/api/v1/imagegen/profiles",
            get(crate::web::imagegen::profiles),
        )
        .route(
            "/api/v1/imagegen",
            get(crate::web::imagegen::list).post(crate::web::imagegen::enqueue),
        )
        .route(
            "/api/v1/imagegen/{id}/preview",
            get(crate::web::imagegen::preview),
        )
        .route(
            "/api/v1/imagegen/{id}/review",
            post(crate::web::imagegen::review),
        )
        .route(
            "/api/v1/media/{id}/review",
            post(crate::web::image_review::review)
                .layer(axum::Extension(crate::image_review::Service::from_env())),
        )
        .route("/api/v1/media/{id}", get(download_media))
        .route(
            "/api/v1/media/{id}/download",
            get(download_media_attachment),
        )
        .route("/api/v1/media/{id}/preview", get(download_media_preview))
        .route(
            "/api/v1/media/{id}/status",
            get(crate::web::media::media_preview_status),
        )
        .route("/ws", get(ws_handler))
        .route(
            "/api/v1/commands",
            post(command_handler).layer(DefaultBodyLimit::max(64 * 1024)),
        )
        .route("/api/v1/events", get(events_handler))
        .route("/api/v1/processes", post(start_process))
        .route(
            "/api/v1/software-factory/cases",
            post(crate::web::factory::start),
        )
        .route(
            "/api/v1/software-factory/message-cases",
            post(crate::web::factory::start_message),
        )
        .route("/api/v1/me/factory-tasks", get(crate::web::factory::list))
        .route(
            "/api/v1/channels/{channel}/software-factory/connection",
            get(crate::web::factory::connection),
        )
        .route(
            "/api/v1/software-factory/cases/{link}/tasks/{task}",
            get(crate::web::factory::task),
        )
        .route(
            "/api/v1/software-factory/cases/{link}/tasks/{task}/complete",
            post(crate::web::factory::complete),
        )
        .route(
            "/api/v1/circles/{id}/work-applications",
            post(configure_application),
        )
        .route(
            "/api/v1/work-applications/{id}/processors",
            post(configure_application_processor),
        )
        .route(
            "/api/v1/work-applications/{id}/process-roles",
            post(configure_process_role),
        )
        .route(
            "/api/v1/channels/{id}/task-routes",
            post(configure_task_route),
        )
        .route(
            "/api/v1/channels/{id}/process-applications",
            get(list_process_applications).post(bind_process_application),
        )
        .route(
            "/api/v1/channels/{id}/work-items/draft/{message_id}",
            get(crate::web::work_items::draft),
        )
        .route(
            "/api/v1/channels/{id}/work-items/applications",
            get(crate::web::work_items::applications),
        )
        .route(
            "/api/v1/channels/{id}/work-items",
            post(crate::web::work_items::register),
        )
        .route(
            "/api/v1/work-item-tasks/{id}",
            get(crate::web::work_items::task),
        )
        .route(
            "/api/v1/integrations/github/feedback",
            post(crate::web::feedback::github_event)
                .layer(axum::extract::DefaultBodyLimit::max(256 * 1024)),
        )
        .route(
            "/api/v1/channels/{id}/messages/{message_id}/feedback-issue",
            get(crate::web::feedback::get),
        )
        .route(
            "/api/v1/channels/{id}/messages/{message_id}/feedback-issue/intake",
            get(crate::web::feedback::intake),
        )
        .route(
            "/api/v1/channels/{id}/messages/{message_id}/feedback-issue/intake/clarification",
            post(crate::web::feedback::clarify),
        )
        .route(
            "/api/v1/channels/{id}/messages/{message_id}/feedback-issue/activation",
            get(crate::web::feedback::activation).post(crate::web::feedback::activation),
        )
        .route(
            "/api/v1/channels/{id}/messages/{message_id}/feedback-issue/review",
            post(crate::web::feedback::review),
        )
        .route(
            "/api/v1/channels/{id}/work-items/source/{message_id}",
            get(crate::web::work_items::source_items),
        )
        .route(
            "/api/v1/work-items/{id}/supplements",
            post(crate::web::work_items::supplement),
        )
        .route(
            "/api/v1/work-item-tasks/{id}/decide",
            post(crate::web::work_items::decide),
        )
        .route(
            "/api/v1/work-item-tasks/{id}/github",
            post(crate::web::work_items::export_github),
        )
        .route(
            "/api/v1/work-items/{id}/status-change",
            post(crate::web::work_items::start_status),
        )
        .route(
            "/api/v1/work-item-tasks/{id}/status",
            post(crate::web::work_items::change_status),
        )
        .route(
            "/api/v1/work-items/{id}/status",
            get(crate::web::work_items::public_status),
        )
        .route(
            "/api/v1/channels/{id}/process-bindings",
            post(configure_process_binding),
        )
        .route(
            "/api/v1/channels/{id}/process-pilot",
            get(crate::web::process_pilot::configuration)
                .post(crate::web::process_pilot::configure),
        )
        .route(
            "/api/v1/channels/{id}/process-pilot/start",
            post(crate::web::process_pilot::start),
        )
        .route(
            "/api/v1/process-pilot/tasks/{id}",
            get(crate::web::process_pilot::task),
        )
        .route(
            "/api/v1/process-pilot/tasks/{id}/complete",
            post(crate::web::process_pilot::complete),
        )
        .route(
            "/api/v1/circles/{id}/processes",
            get(crate::web::processes::circle_processes),
        )
        .route(
            "/api/v1/me/process-tasks",
            get(crate::web::task_queue::list),
        )
        .route(
            "/api/v1/channels/{id}/processes",
            get(crate::web::processes::channel_processes),
        )
        .route(
            "/api/v1/channels/{id}/processes/{process_id}",
            get(crate::web::processes::channel_process_detail),
        )
        .route("/api/v1/processes/{id}", get(get_process))
        .route("/api/v1/processes/{id}/inspect", post(inspect_process))
        .route("/api/v1/processes/{id}/messages", post(correlate_process))
        .route(
            "/api/v1/circles/{id}/features/heart-event-planning",
            post(set_heart_feature),
        )
        .route("/api/v1/agents", get(list_owned_agents).post(create_agent))
        .route(
            "/api/v1/channels/{id}/chat-agents",
            get(crate::web::chatbot::list_channel),
        )
        .route(
            "/api/v1/channels/{id}/chat-agents/{agent_id}",
            axum::routing::patch(crate::web::chatbot::update_channel),
        )
        .route(
            "/api/v1/channels/{channel_id}/agent-locations",
            get(crate::web::agent_location::list),
        )
        .route(
            "/api/v1/channels/{channel_id}/agent-locations/{agent_id}",
            axum::routing::put(crate::web::agent_location::put)
                .delete(crate::web::agent_location::delete),
        )
        .route(
            "/api/v1/channels/{channel_id}/place-lookups",
            post(crate::web::agent_place_lookup::available)
                .layer(crate::web::agent_place_lookup::body_limit()),
        )
        .route(
            "/api/v1/channels/{channel_id}/messages/{message_id}/place-lookup",
            get(crate::web::agent_place_lookup::preview)
                .post(crate::web::agent_place_lookup::lookup)
                .layer(crate::web::agent_place_lookup::body_limit()),
        )
        .route(
            "/api/v1/channels/{channel_id}/messages/{message_id}/place-route",
            post(crate::web::agent_place_lookup::route)
                .layer(crate::web::agent_place_lookup::body_limit()),
        )
        .route(
            "/api/v1/channels/{channel_id}/messages/{message_id}/geoapify-roll",
            get(crate::web::agent_place_lookup::geoapify_preview)
                .post(crate::web::agent_place_lookup::geoapify_consent)
                .layer(crate::web::agent_place_lookup::body_limit()),
        )
        .route(
            "/api/v1/channels/{channel_id}/messages/{message_id}/geoapify-roll/origin",
            post(crate::web::agent_place_lookup::geoapify_origin)
                .layer(crate::web::agent_place_lookup::body_limit()),
        )
        .route(
            "/api/v1/circles/{id}/emojis",
            get(crate::web::circle_emojis::list)
                .post(crate::web::circle_emojis::create)
                .layer(DefaultBodyLimit::max(
                    crate::web::circle_emojis::CREATE_MAX_BYTES,
                )),
        )
        .route(
            "/api/v1/circles/{id}/emojis/drawing",
            post(crate::web::circle_emojis::draw).layer(DefaultBodyLimit::max(
                crate::web::circle_emojis::PICTURE_MAX_BYTES,
            )),
        )
        .route(
            "/api/v1/circles/{id}/emojis/suggestion",
            post(crate::web::circle_emojis::suggest).layer(DefaultBodyLimit::max(
                crate::web::circle_emojis::PICTURE_MAX_BYTES,
            )),
        )
        .route(
            "/api/v1/circles/{id}/emojis/{emoji_id}",
            delete(crate::web::circle_emojis::remove).patch(crate::web::circle_emojis::share),
        )
        .route(
            "/api/v1/emojis",
            get(crate::web::circle_emojis::list_shared),
        )
        .route(
            "/api/v1/circles/{id}/chat-agents",
            get(crate::web::chatbot::list).post(crate::web::chatbot::create),
        )
        .route(
            "/api/v1/circles/{id}/chat-agents/{agent_id}",
            axum::routing::patch(crate::web::chatbot::update),
        )
        .route(
            "/api/v1/circles/{id}/chat-agents/{agent_id}/handoff",
            get(crate::web::chatbot::handoff_get).put(crate::web::chatbot::handoff_put),
        )
        .route("/api/v1/agents/{id}/grants", post(grant_agent))
        .route("/api/v1/agents/{id}/rotate", post(rotate_agent_credential))
        .route("/api/v1/agents/{id}/revoke", post(revoke_agent))
        .route(
            "/api/v1/channels/{id}/integrations/grafana",
            post(create_grafana_integration),
        )
        .route(
            "/api/v1/integrations/{id}/rotate",
            post(rotate_agent_credential),
        )
        .route(
            "/api/v1/integrations/grafana/alerts",
            post(receive_grafana_alerts).layer(DefaultBodyLimit::max(256 * 1024)),
        )
        .route(
            "/api/v1/integrations/grafana/reports",
            post(receive_report).layer(DefaultBodyLimit::max(256 * 1024)),
        )
        .route("/api/v1/agent-grants/{id}/revoke", post(revoke_agent_grant))
        .route(
            "/api/v1/messages/{id}/approve-agent",
            post(approve_agent_message),
        )
        .route("/mcp", post(mcp_handler))
        .with_state(state.clone())
        // Leave room for multipart headers around the 35 MiB media payload.
        .layer(DefaultBodyLimit::max(36 * 1024 * 1024))
        .layer(middleware::from_fn_with_state(
            operations.clone(),
            record_metrics,
        ))
        .layer(PropagateRequestIdLayer::new(request_id_header.clone()))
        .layer(TraceLayer::new_for_http().make_span_with(request_span))
        .layer(SetRequestIdLayer::new(request_id_header, MakeRequestUuid))
        .layer(middleware::from_fn(add_security_headers))
}

fn request_span(request: &axum::http::Request<axum::body::Body>) -> tracing::Span {
    // Queries can contain enrollment capabilities and OAuth codes. Unmatched
    // paths may contain arbitrary client data too; only log router templates.
    let route = request
        .extensions()
        .get::<axum::extract::MatchedPath>()
        .map_or("unmatched", |route| route.as_str());
    tracing::debug_span!("request", method = %request.method(), route, version = ?request.version())
}

#[cfg(test)]
mod request_trace_tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    #[derive(Clone, Default)]
    struct Capture(Arc<Mutex<Vec<u8>>>);
    impl std::io::Write for Capture {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(bytes);
            Ok(bytes.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    impl<'a> tracing_subscriber::fmt::MakeWriter<'a> for Capture {
        type Writer = Self;
        fn make_writer(&'a self) -> Self {
            self.clone()
        }
    }

    #[tokio::test]
    async fn request_traces_exclude_capabilities_queries_and_unmatched_paths() {
        let logs = Capture::default();
        let subscriber = tracing_subscriber::fmt()
            .with_max_level(tracing::Level::DEBUG)
            .with_ansi(false)
            .without_time()
            .with_writer(logs.clone())
            .finish();
        let _subscriber = tracing::subscriber::set_default(subscriber);
        let app = Router::new()
            .route("/auth/login", get(|| async { "login" }))
            .route("/auth/callback", get(|| async { "callback" }))
            .route("/items/{id}", get(|| async { "item" }))
            .layer(TraceLayer::new_for_http().make_span_with(request_span));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let client = reqwest::Client::new();
        for path in [
            "/auth/login?enrollment=private-enrollment-capability",
            "/auth/callback?code=private-oauth-code&state=private-oauth-state",
            "/items/private-item-id?token=private-query-token",
            "/private-unmatched-path",
        ] {
            client
                .get(format!("http://{address}{path}"))
                .send()
                .await
                .unwrap();
        }
        let text = String::from_utf8(logs.0.lock().unwrap().clone()).unwrap();
        for route in ["/auth/login", "/auth/callback", "/items/{id}", "unmatched"] {
            assert!(text.contains(route), "missing route template {route}");
        }
        for secret in [
            "private-enrollment-capability",
            "private-oauth-code",
            "private-oauth-state",
            "private-item-id",
            "private-query-token",
            "private-unmatched-path",
        ] {
            assert!(
                !text.contains(secret),
                "request tracing disclosed client data"
            );
        }
        server.abort();
    }
}

fn process_service_from_env(
    repository: crate::process::SharedProcessRepository,
) -> Result<ProcessService, crate::process::ProcessError> {
    let Ok(url) = std::env::var("SPROYT_HEART_URL") else {
        return Ok(ProcessService::start(repository, None));
    };
    let gateway = HeartGateway::new(url, Duration::from_secs(5), 2)?;
    let worker = process_outbox_enabled(
        std::env::var("SPROYT_PROCESS_OUTBOX_ENABLED")
            .ok()
            .as_deref(),
    )
    .then(|| std::sync::Arc::new(gateway.clone()) as SharedProcessGateway);
    ProcessService::start(repository, worker).with_overview_gateway(&gateway)
}

fn process_outbox_enabled(value: Option<&str>) -> bool {
    value != Some("false")
}

#[cfg(test)]
#[test]
fn canary_can_disable_generic_process_worker_without_disabling_pilot() {
    assert!(!process_outbox_enabled(Some("false")));
    assert!(process_outbox_enabled(None));
    assert!(process_outbox_enabled(Some("true")));
}

fn init_tracing(log_format: LogFormat) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let filter =
        EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("sproyt=info"));
    match log_format {
        LogFormat::Json => tracing_subscriber::fmt()
            .with_env_filter(filter)
            .json()
            .try_init()?,
        LogFormat::Pretty => tracing_subscriber::fmt()
            .with_env_filter(filter)
            .try_init()?,
    }
    Ok(())
}

async fn shutdown_signal(operations: OperationalState) {
    let ctrl_c = async {
        if let Err(error) = tokio::signal::ctrl_c().await {
            warn!(%error, "failed to install Ctrl+C handler");
        }
    };

    #[cfg(unix)]
    let terminate = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut signal) => {
                signal.recv().await;
            }
            Err(error) => warn!(%error, "failed to install SIGTERM handler"),
        }
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        () = ctrl_c => {},
        () = terminate => {},
    }

    operations.begin_shutdown();
    info!(grace_period_seconds = 30, "shutdown requested");
}
