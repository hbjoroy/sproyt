use crate::{
    server::AppState,
    web::{
        http::{WsQuery, repository_response},
        personal_space::authenticated_user,
    },
    work_items::{FactoryCompletion, FactoryStart},
};
use axum::{
    Json,
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
};
use serde::Deserialize;
use uuid::Uuid;

#[derive(Deserialize)]
pub(crate) struct ListQuery {
    participant: Option<String>,
    channel_id: Option<Uuid>,
    cursor: Option<String>,
    limit: Option<usize>,
}

fn cursor(value: &str) -> Option<(Uuid, Uuid)> {
    let (link, task) = value.split_once(':')?;
    Some((Uuid::parse_str(link).ok()?, Uuid::parse_str(task).ok()?))
}

fn private(value: impl serde::Serialize) -> Response {
    ([(header::CACHE_CONTROL, "private, no-store")], Json(value)).into_response()
}

// A malformed operator allowlist fails closed; names and URL parameters never grant eligibility.
fn setup_channel_allowed(configured: &str, channel: Uuid) -> bool {
    let entries: Result<Vec<Uuid>, _> = configured
        .split(',')
        .filter(|v| !v.trim().is_empty())
        .map(|v| Uuid::parse_str(v.trim()))
        .collect();
    entries.is_ok_and(|entries| entries.contains(&channel))
}

pub(crate) async fn connection(
    State(state): State<AppState>,
    Path(channel): Path<Uuid>,
    Query(query): Query<WsQuery>,
    headers: HeaderMap,
) -> Response {
    let user = match authenticated_user(&state, query, &headers).await {
        Ok(user) => user,
        Err(response) => return response,
    };
    let Some(service) = state.work_items else {
        return private(serde_json::json!({"connected":false,"setup_allowed":false}));
    };
    let configured = std::env::var("SPROYT_SOFTWARE_FACTORY_SETUP_CHANNELS").unwrap_or_default();
    let setup_allowed = if setup_channel_allowed(&configured, channel) {
        match service.factory_setup_owner(&user.id, channel).await {
            Ok(allowed) => allowed,
            Err(error) => return repository_response(error),
        }
    } else {
        false
    };
    match service.factory_connected(&user.id, channel).await {
        Ok(connected) => {
            private(serde_json::json!({"connected":connected,"setup_allowed":setup_allowed}))
        }
        Err(error) => repository_response(error),
    }
}

pub(crate) async fn list(
    State(state): State<AppState>,
    Query(query): Query<ListQuery>,
    headers: HeaderMap,
) -> Response {
    let user = match authenticated_user(
        &state,
        WsQuery {
            participant: query.participant,
        },
        &headers,
    )
    .await
    {
        Ok(v) => v,
        Err(r) => return r,
    };
    let limit = query.limit.unwrap_or(25);
    if !(1..=100).contains(&limit) {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let after = match query.cursor.as_deref() {
        None => None,
        Some(v) => match cursor(v) {
            Some(c) => Some(c),
            None => return StatusCode::BAD_REQUEST.into_response(),
        },
    };
    let Some(service) = state.work_items else {
        return private(serde_json::json!({"tasks":[],"next_cursor":null}));
    };
    match service
        .factory_queue(user.id, query.channel_id, after, limit)
        .await
    {
        Ok((tasks, next)) => private(
            serde_json::json!({"tasks":tasks,"next_cursor":next.map(|(l,t)|format!("{l}:{t}"))}),
        ),
        Err(e) => repository_response(e),
    }
}

pub(crate) async fn start(
    State(state): State<AppState>,
    Query(query): Query<WsQuery>,
    headers: HeaderMap,
    Json(body): Json<FactoryStart>,
) -> Response {
    let user = match authenticated_user(&state, query, &headers).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let Some(service) = state.work_items else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    match service.factory_start(user.id.clone(), user.id, body).await {
        Ok(v) => private(v),
        Err(e) => repository_response(e),
    }
}

pub(crate) async fn task(
    State(state): State<AppState>,
    Path((link, id)): Path<(Uuid, Uuid)>,
    Query(query): Query<WsQuery>,
    headers: HeaderMap,
) -> Response {
    let user = match authenticated_user(&state, query, &headers).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let Some(service) = state.work_items else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    match service.factory_task(user.id, link, id).await {
        Ok(v) => private(v),
        Err(e) => repository_response(e),
    }
}

pub(crate) async fn complete(
    State(state): State<AppState>,
    Path((link, id)): Path<(Uuid, Uuid)>,
    Query(query): Query<WsQuery>,
    headers: HeaderMap,
    Json(body): Json<FactoryCompletion>,
) -> Response {
    let user = match authenticated_user(&state, query, &headers).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let Some(service) = state.work_items else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    match service.factory_complete(user.id, link, id, body).await {
        Ok(v) => private(v),
        Err(e) => repository_response(e),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct MessageStart {
    channel_id: Uuid,
    source_message_id: Uuid,
}

pub(crate) async fn start_message(
    State(state): State<AppState>,
    Query(query): Query<WsQuery>,
    headers: HeaderMap,
    Json(body): Json<MessageStart>,
) -> Response {
    let user = match authenticated_user(&state, query, &headers).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    if headers
        .get("x-sproyt-account")
        .and_then(|v| v.to_str().ok())
        != Some(user.id.to_string().as_str())
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    let Some(service) = state.work_items else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    match service
        .factory_start_message(
            user.id.clone(),
            user.id,
            body.channel_id,
            body.source_message_id,
        )
        .await
    {
        Ok(v) => private(v),
        Err(e) => repository_response(e),
    }
}

#[cfg(test)]
mod setup_tests {
    use super::*;
    #[test]
    fn setup_allowlist_is_exact_and_malformed_values_fail_closed() {
        let channel = Uuid::now_v7();
        assert!(setup_channel_allowed(&channel.to_string(), channel));
        assert!(!setup_channel_allowed("", channel));
        assert!(!setup_channel_allowed(&Uuid::now_v7().to_string(), channel));
        assert!(!setup_channel_allowed(
            &format!("{channel},not-a-uuid"),
            channel
        ));
    }
}
