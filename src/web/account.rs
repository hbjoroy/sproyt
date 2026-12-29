use axum::{
    Json,
    extract::{Path, Query, State},
    http::HeaderMap,
    response::IntoResponse,
};
use serde::Deserialize;

use crate::{
    domain::{ChannelId, CircleId},
    notification::{NotificationPreferences, PushSubscriptionInput},
    operations::ClientEvent,
    server::AppState,
    web::http::{
        WsQuery, auth_error_response, authenticate_http, chat_error_response, repository_response,
    },
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct SavedEmojiInput {
    emoji: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct SavedStatusInput {
    text: String,
    emoji: String,
}

async fn current_account(
    state: &AppState,
    query: WsQuery,
    headers: &HeaderMap,
) -> Result<crate::auth::AuthenticatedPrincipal, axum::response::Response> {
    let principal = authenticate_http(state, query, headers)
        .await
        .map_err(auth_error_response)?;
    // This is an account-switch fence, not an authentication mechanism.
    if headers
        .get("x-sproyt-account")
        .and_then(|value| value.to_str().ok())
        != Some(principal.user.id.to_string().as_str())
    {
        return Err((
            axum::http::StatusCode::CONFLICT,
            "Kontoen vart endra. Prøv igjen på rett konto.",
        )
            .into_response());
    }
    state
        .chat
        .ensure_user(principal.user.clone())
        .await
        .map_err(chat_error_response)?;
    Ok(principal)
}

pub(crate) async fn mark_all_read(
    State(state): State<AppState>,
    Query(query): Query<WsQuery>,
    headers: HeaderMap,
    Json(through): Json<std::collections::BTreeMap<uuid::Uuid, i64>>,
) -> axum::response::Response {
    let principal = match current_account(&state, query, &headers).await {
        Ok(principal) => principal,
        Err(response) => return response,
    };
    if through.values().any(|sequence| *sequence < 0) {
        return axum::http::StatusCode::BAD_REQUEST.into_response();
    }
    match state.chat.mark_all_read(principal.user.id, through).await {
        Ok(()) => axum::http::StatusCode::NO_CONTENT.into_response(),
        Err(error) => chat_error_response(error),
    }
}

pub(crate) async fn favorite_circles(
    State(state): State<AppState>,
    Query(query): Query<WsQuery>,
    headers: HeaderMap,
) -> axum::response::Response {
    let principal = match current_account(&state, query, &headers).await {
        Ok(principal) => principal,
        Err(response) => return response,
    };
    match state.chat.favorite_circles(principal.user.id).await {
        Ok(circles) => (
            [(axum::http::header::CACHE_CONTROL, "no-store")],
            Json(
                circles
                    .into_iter()
                    .map(|circle| circle.to_string())
                    .collect::<Vec<_>>(),
            ),
        )
            .into_response(),
        Err(error) => chat_error_response(error),
    }
}

pub(crate) async fn add_favorite_circle(
    State(state): State<AppState>,
    Path(circle): Path<String>,
    Query(query): Query<WsQuery>,
    headers: HeaderMap,
) -> axum::response::Response {
    change_favorite_circle(state, circle, query, headers, true).await
}

pub(crate) async fn remove_favorite_circle(
    State(state): State<AppState>,
    Path(circle): Path<String>,
    Query(query): Query<WsQuery>,
    headers: HeaderMap,
) -> axum::response::Response {
    change_favorite_circle(state, circle, query, headers, false).await
}

async fn change_favorite_circle(
    state: AppState,
    circle: String,
    query: WsQuery,
    headers: HeaderMap,
    favorite: bool,
) -> axum::response::Response {
    let principal = match current_account(&state, query, &headers).await {
        Ok(principal) => principal,
        Err(response) => return response,
    };
    let circle = match uuid::Uuid::parse_str(&circle) {
        Ok(circle) => CircleId::from_uuid(circle),
        Err(_) => return axum::http::StatusCode::BAD_REQUEST.into_response(),
    };
    match state
        .chat
        .set_circle_favorite(principal.user.id, circle, favorite)
        .await
    {
        Ok(()) => axum::http::StatusCode::NO_CONTENT.into_response(),
        Err(crate::chat::ChatError::Repository(crate::domain::RepositoryError::Conflict)) => (
            axum::http::StatusCode::CONFLICT,
            "Du kan ha høgst 12 favorittkretsar. Fjern ein før du legg til ein ny.",
        )
            .into_response(),
        Err(error) => chat_error_response(error),
    }
}

pub(crate) async fn saved_statuses(
    State(state): State<AppState>,
    Query(query): Query<WsQuery>,
    headers: HeaderMap,
) -> axum::response::Response {
    let principal = match authenticate_http(&state, query, &headers).await {
        Ok(principal) => principal,
        Err(error) => return auth_error_response(error),
    };
    if let Err(error) = state.chat.ensure_user(principal.user.clone()).await {
        return chat_error_response(error);
    }
    match state.chat.saved_statuses(principal.user.id).await {
        Ok(statuses) => (
            [(axum::http::header::CACHE_CONTROL, "no-store")],
            Json(statuses),
        )
            .into_response(),
        Err(error) => chat_error_response(error),
    }
}

pub(crate) async fn remove_saved_status(
    State(state): State<AppState>,
    Query(query): Query<WsQuery>,
    headers: HeaderMap,
    Json(input): Json<SavedStatusInput>,
) -> axum::response::Response {
    let principal = match authenticate_http(&state, query, &headers).await {
        Ok(principal) => principal,
        Err(error) => return auth_error_response(error),
    };
    if let Err(error) = state.chat.ensure_user(principal.user.clone()).await {
        return chat_error_response(error);
    }
    match state
        .chat
        .remove_saved_status(principal.user.id, input.text, input.emoji)
        .await
    {
        Ok(()) => axum::http::StatusCode::NO_CONTENT.into_response(),
        Err(error) => chat_error_response(error),
    }
}

pub(crate) async fn saved_emojis(
    State(state): State<AppState>,
    Query(query): Query<WsQuery>,
    headers: HeaderMap,
) -> axum::response::Response {
    let principal = match authenticate_http(&state, query, &headers).await {
        Ok(principal) => principal,
        Err(error) => return auth_error_response(error),
    };
    if let Err(error) = state.chat.ensure_user(principal.user.clone()).await {
        return chat_error_response(error);
    }
    match state.chat.saved_emojis(principal.user.id).await {
        Ok(emojis) => (
            [(axum::http::header::CACHE_CONTROL, "no-store")],
            Json(emojis),
        )
            .into_response(),
        Err(error) => chat_error_response(error),
    }
}

pub(crate) async fn add_saved_emoji(
    State(state): State<AppState>,
    Query(query): Query<WsQuery>,
    headers: HeaderMap,
    Json(input): Json<SavedEmojiInput>,
) -> axum::response::Response {
    change_saved_emoji(state, query, headers, input, true).await
}

pub(crate) async fn remove_saved_emoji(
    State(state): State<AppState>,
    Query(query): Query<WsQuery>,
    headers: HeaderMap,
    Json(input): Json<SavedEmojiInput>,
) -> axum::response::Response {
    change_saved_emoji(state, query, headers, input, false).await
}

async fn change_saved_emoji(
    state: AppState,
    query: WsQuery,
    headers: HeaderMap,
    input: SavedEmojiInput,
    saved: bool,
) -> axum::response::Response {
    let principal = match authenticate_http(&state, query, &headers).await {
        Ok(principal) => principal,
        Err(error) => return auth_error_response(error),
    };
    if let Err(error) = state.chat.ensure_user(principal.user.clone()).await {
        return chat_error_response(error);
    }
    match state
        .chat
        .save_emoji(principal.user.id, input.emoji, saved)
        .await
    {
        Ok(()) => axum::http::StatusCode::NO_CONTENT.into_response(),
        Err(crate::chat::ChatError::Repository(crate::domain::RepositoryError::Conflict)) => (
            axum::http::StatusCode::CONFLICT,
            "Du kan lagre høgst 50 emoji. Fjern ein før du legg til ein ny.",
        )
            .into_response(),
        Err(error) => chat_error_response(error),
    }
}

pub(crate) async fn emoji_use(
    State(state): State<AppState>,
    Query(query): Query<WsQuery>,
    headers: HeaderMap,
) -> axum::response::Response {
    emoji_use_response(state, query, headers, None).await
}

pub(crate) async fn count_emoji_use(
    State(state): State<AppState>,
    Query(query): Query<WsQuery>,
    headers: HeaderMap,
    Json(input): Json<SavedEmojiInput>,
) -> axum::response::Response {
    emoji_use_response(state, query, headers, Some(input.emoji)).await
}

async fn emoji_use_response(
    state: AppState,
    query: WsQuery,
    headers: HeaderMap,
    used: Option<String>,
) -> axum::response::Response {
    let principal = match authenticate_http(&state, query, &headers).await {
        Ok(principal) => principal,
        Err(error) => return auth_error_response(error),
    };
    if let Err(error) = state.chat.ensure_user(principal.user.clone()).await {
        return chat_error_response(error);
    }
    let result = match used {
        Some(emoji) => state.chat.count_emoji_use(principal.user.id, emoji).await,
        None => state.chat.emoji_use(principal.user.id).await,
    };
    match result {
        Ok(items) => (
            [(axum::http::header::CACHE_CONTROL, "no-store")],
            Json(items),
        )
            .into_response(),
        Err(error) => chat_error_response(error),
    }
}

pub(crate) async fn enable_channel_notifications(
    State(state): State<AppState>,
    Path(channel): Path<String>,
    Query(query): Query<WsQuery>,
    headers: HeaderMap,
) -> axum::response::Response {
    set_channel_notifications(state, channel, query, headers, true).await
}

pub(crate) async fn disable_channel_notifications(
    State(state): State<AppState>,
    Path(channel): Path<String>,
    Query(query): Query<WsQuery>,
    headers: HeaderMap,
) -> axum::response::Response {
    set_channel_notifications(state, channel, query, headers, false).await
}

async fn set_channel_notifications(
    state: AppState,
    channel: String,
    query: WsQuery,
    headers: HeaderMap,
    enabled: bool,
) -> axum::response::Response {
    let principal = match authenticate_http(&state, query, &headers).await {
        Ok(principal) => principal,
        Err(error) => return auth_error_response(error),
    };
    let channel_id = match ChannelId::new(channel) {
        Ok(channel_id) => channel_id,
        Err(_) => return axum::http::StatusCode::BAD_REQUEST.into_response(),
    };
    match state
        .notifications
        .set_channel_subscription(principal.user.id, channel_id, enabled)
        .await
    {
        Ok(()) => axum::http::StatusCode::NO_CONTENT.into_response(),
        Err(error) => repository_response(error),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum ClientEventInput {
    WebsocketConnected,
    WebsocketDisconnected,
    WebsocketError,
    SessionRefreshSucceeded,
    SessionRefreshFailed,
    UploadSucceeded,
    UploadFailed,
    ResumeRecovery,
    ConnectTimeout,
    LivenessTimeout,
}

#[derive(Deserialize)]
pub(crate) struct ClientEventReport {
    event: ClientEventInput,
}

pub(crate) async fn record_client_event(
    State(state): State<AppState>,
    Query(query): Query<WsQuery>,
    headers: HeaderMap,
    Json(report): Json<ClientEventReport>,
) -> axum::response::Response {
    if let Err(error) = authenticate_http(&state, query, &headers).await {
        return auth_error_response(error);
    }
    let event = match report.event {
        ClientEventInput::WebsocketConnected => ClientEvent::WebSocketConnected,
        ClientEventInput::WebsocketDisconnected => ClientEvent::WebSocketDisconnected,
        ClientEventInput::WebsocketError => ClientEvent::WebSocketError,
        ClientEventInput::SessionRefreshSucceeded => ClientEvent::SessionRefreshSucceeded,
        ClientEventInput::SessionRefreshFailed => ClientEvent::SessionRefreshFailed,
        ClientEventInput::UploadSucceeded => ClientEvent::UploadSucceeded,
        ClientEventInput::UploadFailed => ClientEvent::UploadFailed,
        ClientEventInput::ResumeRecovery => ClientEvent::ResumeRecovery,
        ClientEventInput::ConnectTimeout => ClientEvent::ConnectTimeout,
        ClientEventInput::LivenessTimeout => ClientEvent::LivenessTimeout,
    };
    state.operations.record_client_event(event);
    axum::http::StatusCode::NO_CONTENT.into_response()
}

pub(crate) async fn notification_settings(
    State(state): State<AppState>,
    Query(query): Query<WsQuery>,
    headers: HeaderMap,
) -> axum::response::Response {
    let principal = match authenticate_http(&state, query, &headers).await {
        Ok(principal) => principal,
        Err(error) => return auth_error_response(error),
    };
    match state.notifications.settings(principal.user.id).await {
        Ok(settings) => Json(settings).into_response(),
        Err(error) => repository_response(error),
    }
}

pub(crate) async fn save_notification_preferences(
    State(state): State<AppState>,
    Query(query): Query<WsQuery>,
    headers: HeaderMap,
    Json(preferences): Json<NotificationPreferences>,
) -> axum::response::Response {
    let principal = match authenticate_http(&state, query, &headers).await {
        Ok(principal) => principal,
        Err(error) => return auth_error_response(error),
    };
    match state
        .notifications
        .save_preferences(principal.user.id, preferences)
        .await
    {
        Ok(preferences) => Json(preferences).into_response(),
        Err(error) => repository_response(error),
    }
}

pub(crate) async fn subscribe_push(
    State(state): State<AppState>,
    Query(query): Query<WsQuery>,
    headers: HeaderMap,
    Json(subscription): Json<PushSubscriptionInput>,
) -> axum::response::Response {
    let principal = match authenticate_http(&state, query, &headers).await {
        Ok(principal) => principal,
        Err(error) => return auth_error_response(error),
    };
    let user_agent = headers
        .get(axum::http::header::USER_AGENT)
        .and_then(|value| value.to_str().ok())
        .map(|value| value.chars().take(300).collect());
    match state
        .notifications
        .subscribe(principal.user.id, subscription, user_agent)
        .await
    {
        Ok(()) => axum::http::StatusCode::NO_CONTENT.into_response(),
        Err(error) => repository_response(error),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct PushCheck {
    endpoint: String,
}

pub(crate) async fn check_push_subscription(
    State(state): State<AppState>,
    Query(query): Query<WsQuery>,
    headers: HeaderMap,
    Json(input): Json<PushCheck>,
) -> axum::response::Response {
    let principal = match authenticate_http(&state, query, &headers).await {
        Ok(principal) => principal,
        Err(error) => return auth_error_response(error),
    };
    match state
        .notifications
        .has_subscription(principal.user.id, &input.endpoint)
        .await
    {
        Ok(registered) => (
            [(axum::http::header::CACHE_CONTROL, "no-store")],
            Json(serde_json::json!({ "registered": registered })),
        )
            .into_response(),
        Err(error) => repository_response(error),
    }
}

#[derive(Deserialize)]
pub(crate) struct PushUnsubscribe {
    endpoint: String,
}

pub(crate) async fn unsubscribe_push(
    State(state): State<AppState>,
    Query(query): Query<WsQuery>,
    headers: HeaderMap,
    Json(subscription): Json<PushUnsubscribe>,
) -> axum::response::Response {
    let principal = match authenticate_http(&state, query, &headers).await {
        Ok(principal) => principal,
        Err(error) => return auth_error_response(error),
    };
    match state
        .notifications
        .unsubscribe(principal.user.id, subscription.endpoint)
        .await
    {
        Ok(()) => axum::http::StatusCode::NO_CONTENT.into_response(),
        Err(error) => repository_response(error),
    }
}

pub(crate) async fn person_card(
    State(state): State<AppState>,
    Path(person): Path<uuid::Uuid>,
    Query(query): Query<WsQuery>,
    headers: HeaderMap,
) -> Result<axum::response::Response, axum::response::Response> {
    let viewer = crate::web::personal_space::authenticated_user(&state, query, &headers).await?;
    let card = state
        .chat
        .person_card(viewer.id, crate::domain::UserId::from_uuid(person))
        .await
        .map_err(chat_error_response)?;
    Ok((
        [(axum::http::header::CACHE_CONTROL, "private, no-store")],
        Json(card),
    )
        .into_response())
}
