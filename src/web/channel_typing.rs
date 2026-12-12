use axum::{
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::Response,
};
use uuid::Uuid;

use crate::{
    domain::ChannelId,
    server::AppState,
    web::{
        http::{WsQuery, chat_error_response},
        personal_space::authenticated_user,
    },
};

/// An empty request carries neither draft text nor a caller-selected sender.
pub(crate) async fn pulse(
    State(state): State<AppState>,
    Path(channel): Path<Uuid>,
    Query(query): Query<WsQuery>,
    headers: HeaderMap,
) -> Result<StatusCode, Response> {
    let actor = authenticated_user(&state, query, &headers).await?;
    state
        .chat
        .typing_pulse(actor.id, ChannelId::from_uuid(channel))
        .await
        .map_err(chat_error_response)?;
    Ok(StatusCode::NO_CONTENT)
}
