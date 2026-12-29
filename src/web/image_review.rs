//! Owner-only preview review. The browser supplies an ID, never a URL or image data.
use super::{
    http::{WsQuery, auth_error_response, authenticate_http},
    media::{decode_oriented_photo, process_image},
};
use crate::{
    domain::{MediaId, UserId},
    image_review::{Reviewer, Service},
    server::AppState,
};
use axum::{
    Extension, Json,
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::Deserialize;
use serde_json::json;
use std::time::Duration;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Request {}

enum Failure {
    Missing,
    Pending,
    Unknown,
}
const MAX_ORIGINAL: usize = 2 * 1024 * 1024;

async fn input(state: &AppState, actor: UserId, id: MediaId) -> Result<String, Failure> {
    use Failure::*;
    let chat = &state.chat;
    let size = chat
        .draft_image_size(actor.clone(), id)
        .await
        .map_err(|_| Missing)?;
    let bytes = match chat
        .load_media_preview(actor.clone(), id)
        .await
        .map_err(|_| Unknown)?
    {
        Some(v) if v.content.len() <= sproyt_media::PREVIEW_MAX_BYTES => v.content,
        Some(_) => return Err(Unknown),
        None => {
            match chat
                .media_preview_state(actor.clone(), id)
                .await
                .map_err(|_| Unknown)?
                .as_str()
            {
                "pending" | "running" => return Err(Pending),
                "legacy" if size > 0 && size <= MAX_ORIGINAL as i64 => (),
                _ => return Err(Unknown),
            }
            let mut bytes = Vec::new();
            while bytes.len() < size as usize {
                let chunk = chat
                    .read_media_slice(
                        actor.clone(),
                        id,
                        bytes.len() as u64,
                        crate::domain::MEDIA_READ_BLOCK_BYTES,
                    )
                    .await
                    .map_err(|_| Unknown)?;
                if chunk.is_empty() || bytes.len() + chunk.len() > size as usize {
                    return Err(Unknown);
                }
                bytes.extend(chunk);
            }
            bytes
        }
    };
    process_image(move || {
        let image = decode_oriented_photo(&bytes)
            .ok()?
            .thumbnail(896, 896)
            .to_rgb8();
        let mut jpeg = Vec::new();
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg, 93)
            .encode_image(&image)
            .ok()?;
        (jpeg.len() <= MAX_ORIGINAL).then(|| STANDARD.encode(jpeg))
    })
    .await
    .map_err(|_| Unknown)?
    .ok_or(Unknown)
}

async fn check(
    state: &AppState,
    actor: UserId,
    id: MediaId,
    reviewer: &Reviewer,
) -> Result<crate::image_review::Findings, Failure> {
    let _permit = reviewer.slots.try_acquire().map_err(|_| Failure::Pending)?;
    let jpeg = input(state, actor.clone(), id).await?;
    let findings = reviewer.classify(jpeg).await.ok_or(Failure::Unknown)?;
    state
        .chat
        .draft_image_size(actor, id)
        .await
        .map_err(|_| Failure::Missing)?;
    Ok(findings)
}

pub(crate) async fn review(
    State(state): State<AppState>,
    Extension(service): Extension<Service>,
    Path(id): Path<String>,
    Query(query): Query<WsQuery>,
    headers: HeaderMap,
    Json(_): Json<Request>,
) -> Response {
    let principal = match authenticate_http(&state, query, &headers).await {
        Ok(p) => p,
        Err(e) => return auth_error_response(e),
    };
    let Ok(id) = MediaId::new(id) else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    let result = match service {
        Service::Off => json!({"state":"off"}),
        Service::Misconfigured => json!({"state":"unknown"}),
        Service::Active(reviewer) => match tokio::time::timeout(
            Duration::from_secs(18),
            check(&state, principal.user.id, id, &reviewer),
        )
        .await
        {
            Ok(Ok(flags)) => json!({"state":"reviewed","flags":flags}),
            Ok(Err(Failure::Missing)) => return StatusCode::NOT_FOUND.into_response(),
            Ok(Err(Failure::Pending)) => json!({"state":"pending"}),
            Ok(Err(Failure::Unknown)) | Err(_) => json!({"state":"unknown"}),
        },
    };
    ([(header::CACHE_CONTROL, "private, no-store")], Json(result)).into_response()
}
