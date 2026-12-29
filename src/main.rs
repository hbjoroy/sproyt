mod account_data;
mod agent;
mod ai_availability;
mod auth;
mod chat;
mod chatbot;
mod config;
mod db;
mod domain;
mod emoji_smith;
mod emoji_svg;
mod enrollment;
mod events;
#[allow(
    dead_code,
    reason = "Family app foundation is exercised by contract tests before the HTTP routes are enabled"
)]
mod family_apps;
#[allow(
    dead_code,
    reason = "Open Drinks authorization adapter is exercised by contract tests before the HTTP routes are enabled"
)]
mod family_apps_adapter;
mod github;
mod image_review;
mod imagegen;
mod imagegen_prompt;
mod integration;
mod media_store;
mod native_sessions;
mod notification;
mod operations;
mod process;
mod process_pilot;
mod protocol;
mod release_news;
mod server;
mod topics;
mod vllm;
mod web;
mod work_items;
mod ws;

#[cfg(test)]
use server::{AppState, build_router};
#[cfg(test)]
use web::media::{MediaPreparationError, detected_media_type, prepare_uploaded_media};

#[cfg(test)]
use axum::{
    Json,
    extract::State,
    http::{HeaderMap, HeaderName, HeaderValue},
    response::IntoResponse,
};
#[cfg(test)]
use axum::{Router, routing::post};
#[cfg(test)]
use std::time::Duration;

#[cfg(test)]
use crate::{
    agent::{AgentScope, CreateAgent, GrantAgent},
    auth::AuthService,
    chat::ChatEngine,
    domain::{ChannelId, UserId},
    notification::NotificationService,
    operations::OperationalState,
    process::{HeartGateway, SetCircleFeature, SharedProcessGateway},
    web::browser::is_safe_invitation_token,
    web::mcp::{MCP_PROTOCOL_VERSION, McpRequest, mcp_handler},
};
#[cfg(test)]
use axum::http::header::{ACCEPT, AUTHORIZATION, ORIGIN};

#[cfg(test)]
use web::assets::{
    APP_BUNDLE, APP_SOURCE, BUILD_REVISION, CLIENT_CORE_WASM, CLIENT_STORE, INDEX_HTML,
    app_bundle_fingerprint, client_core_fingerprint, client_store_fingerprint,
};
#[cfg(test)]
use web::assets::{PWA_MANIFEST, SERVICE_WORKER, WAVE_LOGO_192, WAVE_LOGO_512};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let mut args = std::env::args().skip(1);
    match args.next().as_deref() {
        Some("release-news") => return release_news::run(args).await,
        Some("check-image-profiles") => {
            let path = args.next().ok_or("expected image profile file")?;
            return imagegen::check_profiles(std::path::Path::new(&path)).await;
        }
        _ => {}
    }
    server::run().await
}

#[cfg(test)]
#[path = "main_tests/mcp.rs"]
mod mcp_tests;

#[cfg(test)]
#[path = "main_tests/protocol_capacity.rs"]
mod protocol_capacity_tests;
