use axum::{
    Json,
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::Deserialize;
use serde_json::json;
use uuid::Uuid;

use crate::{
    domain::{ChannelId, MediaId, MediaUpload, UserId},
    imagegen::{AdmissionError, GenerationOptions, ImageGeneration, Job, PromptMode},
    server::AppState,
    web::{
        http::{WsQuery, auth_error_response, authenticate_http, chat_error_response},
        media::prepare_uploaded_media,
    },
};

fn unavailable() -> Response {
    (
        StatusCode::SERVICE_UNAVAILABLE,
        "Image generation is not enabled.",
    )
        .into_response()
}
fn internal() -> Response {
    (
        StatusCode::INTERNAL_SERVER_ERROR,
        "Could not update your image request. Please retry.",
    )
        .into_response()
}
fn private_json(value: serde_json::Value) -> Response {
    ([(header::CACHE_CONTROL, "private, no-store")], Json(value)).into_response()
}

#[derive(Deserialize)]
pub(crate) struct Request {
    channel_id: String,
    request_id: Uuid,
    prompt: String,
    #[serde(default)]
    mode: PromptMode,
    #[serde(default)]
    profile: Option<String>,
    expected_profile_hash: Option<String>,
    seed: Option<u64>,
    #[serde(default)]
    reference_ids: Vec<String>,
}

pub(crate) async fn profiles(
    State(state): State<AppState>,
    Query(query): Query<WsQuery>,
    headers: HeaderMap,
) -> Response {
    if let Err(error) = authenticate_http(&state, query, &headers).await {
        return auth_error_response(error);
    }
    match state.imagegen.as_ref().and_then(|s| s.catalog().ok()) {
        Some(catalog) => private_json(catalog),
        None => unavailable(),
    }
}

pub(crate) async fn enqueue(
    State(state): State<AppState>,
    Query(query): Query<WsQuery>,
    headers: HeaderMap,
    Json(body): Json<Request>,
) -> Response {
    let principal = match authenticate_http(&state, query, &headers).await {
        Ok(p) => p,
        Err(e) => return auth_error_response(e),
    };
    let Some(service) = &state.imagegen else {
        return unavailable();
    };
    let channel = match ChannelId::new(body.channel_id) {
        Ok(id) => id,
        Err(_) => return (StatusCode::BAD_REQUEST, "Invalid channel").into_response(),
    };
    if let Err(e) = state
        .chat
        .list_channel_users(principal.user.id.clone(), channel.clone())
        .await
    {
        return chat_error_response(e);
    }
    if body.seed.is_some_and(|seed| seed > 9_007_199_254_740_991) {
        return (
            StatusCode::BAD_REQUEST,
            "Seed exceeds the safe integer range.",
        )
            .into_response();
    }
    let prompt = body.prompt.trim();
    if prompt.is_empty() || prompt.chars().count() > 2000 {
        return (
            StatusCode::BAD_REQUEST,
            "Use a prompt between 1 and 2000 characters.",
        )
            .into_response();
    }
    if body.reference_ids.len() > 3
        || body
            .reference_ids
            .iter()
            .collect::<std::collections::HashSet<_>>()
            .len()
            != body.reference_ids.len()
    {
        return (
            StatusCode::BAD_REQUEST,
            "Use at most three distinct draft images.",
        )
            .into_response();
    }
    let mut references = Vec::new();
    if crate::imagegen_prompt::maria_requested(prompt) && body.reference_ids.len() > 2 {
        return (
            StatusCode::BAD_REQUEST,
            "Maria treng ein referanseplass. Bruk opptil to bilete frå utkastet.",
        )
            .into_response();
    }
    let _admission = if body.reference_ids.is_empty() {
        None
    } else {
        match crate::web::media::admit_media() {
            Ok(permit) => Some(permit),
            Err(response) => return *response,
        }
    };
    for id in &body.reference_ids {
        let media_id = match MediaId::new(id.clone()) {
            Ok(id) => id,
            Err(_) => return StatusCode::BAD_REQUEST.into_response(),
        };
        let media = match state
            .chat
            .media_metadata(principal.user.id.clone(), media_id)
            .await
        {
            Ok(value) => value,
            Err(_) => return StatusCode::NOT_FOUND.into_response(),
        };
        if media.owner_id != principal.user.id
            || media.channel_id != channel
            || !media.content_type.starts_with("image/")
        {
            return StatusCode::NOT_FOUND.into_response();
        }
        let content = match state
            .chat
            .load_media_preview(principal.user.id.clone(), media_id)
            .await
        {
            Ok(Some(preview))
                if preview.content.len() <= crate::media_store::preview::PREVIEW_MAX_BYTES =>
            {
                preview.content
            }
            Ok(None) => {
                let preview_state = match state
                    .chat
                    .media_preview_state(principal.user.id.clone(), media_id)
                    .await
                {
                    Ok(value) => value,
                    Err(_) => return StatusCode::NOT_FOUND.into_response(),
                };
                if preview_state != "legacy" {
                    return (
                        StatusCode::CONFLICT,
                        "Førehandsvisinga er ikkje klar. Prøv igjen når biletet er behandla.",
                    )
                        .into_response();
                }
                if media.size_bytes > 2 * 1024 * 1024 {
                    return (
                        StatusCode::CONFLICT,
                        "Dette biletet manglar ei avgrensa førehandsvising.",
                    )
                        .into_response();
                }
                let mut content = Vec::new();
                while content.len() < media.size_bytes as usize {
                    let block = match state
                        .chat
                        .read_media_slice(
                            principal.user.id.clone(),
                            media_id,
                            content.len() as u64,
                            crate::media_store::CHUNK_BYTES,
                        )
                        .await
                    {
                        Ok(bytes) if !bytes.is_empty() => bytes,
                        _ => return internal(),
                    };
                    content.extend(block);
                }
                content
            }
            _ => return internal(),
        };
        match service.media_published(id).await {
            Ok(false) => (),
            Ok(true) => {
                return (
                    StatusCode::CONFLICT,
                    "Only unsent draft images can be used.",
                )
                    .into_response();
            }
            Err(_) => return internal(),
        }
        let encoded = crate::web::media::process_image(move || -> Result<String, String> {
            let image = crate::web::media::decode_image(&content)
                .map_err(|_| "Reference image exceeds limits or is invalid".to_owned())?
                .thumbnail(1024, 1024)
                .to_rgb8();
            let mut bytes = Vec::new();
            image::codecs::jpeg::JpegEncoder::new_with_quality(&mut bytes, 90)
                .encode_image(&image)
                .map_err(|e| e.to_string())?;
            if bytes.len() > 2 * 1024 * 1024 {
                return Err("Reference too large".into());
            }
            Ok(STANDARD.encode(bytes))
        })
        .await;
        match encoded {
            Ok(Ok(encoded)) => references.push((id.clone(), encoded)),
            _ => {
                return (StatusCode::BAD_REQUEST, "Could not read reference image.")
                    .into_response();
            }
        }
    }
    match service
        .enqueue_with_options(
            principal.user.id,
            channel,
            body.request_id,
            prompt.into(),
            references,
            GenerationOptions {
                mode: body.mode,
                profile: body.profile,
                expected_profile_hash: body.expected_profile_hash,
                seed: body.seed,
            },
        )
        .await
    {
        Ok(job) => private_json(json!({"job":job.view()})),
        Err(e) => {
            if let Some(reason) = e.downcast_ref::<AdmissionError>() {
                let status = match reason {
                    AdmissionError::Unknown => StatusCode::BAD_REQUEST,
                    AdmissionError::Unavailable => StatusCode::SERVICE_UNAVAILABLE,
                    AdmissionError::Changed => StatusCode::CONFLICT,
                };
                return (status, reason.to_string()).into_response();
            }
            tracing::warn!(error=%e,"image request admission failed");
            (
                StatusCode::CONFLICT,
                "Review your current image first, or try again when the queue has room.",
            )
                .into_response()
        }
    }
}

pub(crate) async fn list(
    State(state): State<AppState>,
    Query(query): Query<WsQuery>,
    headers: HeaderMap,
) -> Response {
    let principal = match authenticate_http(&state, query, &headers).await {
        Ok(p) => p,
        Err(e) => return auth_error_response(e),
    };
    let Some(service) = &state.imagegen else {
        return private_json(json!({"enabled":false,"jobs":[]}));
    };
    match service.list(principal.user.id).await {
        Ok(jobs) => private_json(
            json!({"enabled":true,"jobs":jobs.iter().filter(|j| !j.is_avatar()).map(Job::view).collect::<Vec<_>>()}),
        ),
        Err(_) => internal(),
    }
}

async fn owned(service: &ImageGeneration, id: &str, owner: UserId) -> Result<Job, Response> {
    match service.get(id).await {
        Ok(Some(job)) if job.owner_id == owner && !job.is_avatar() => Ok(job),
        Ok(_) => Err(StatusCode::NOT_FOUND.into_response()),
        Err(_) => Err(internal()),
    }
}

pub(crate) async fn preview(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(query): Query<WsQuery>,
    headers: HeaderMap,
) -> Response {
    let principal = match authenticate_http(&state, query, &headers).await {
        Ok(p) => p,
        Err(e) => return auth_error_response(e),
    };
    let Some(service) = &state.imagegen else {
        return unavailable();
    };
    let job = match owned(service, &id, principal.user.id.clone()).await {
        Ok(j) => j,
        Err(r) => return r,
    };
    if !matches!(job.state.as_str(), "ready" | "accepting" | "accepted") {
        return StatusCode::NOT_FOUND.into_response();
    }
    if let Err(e) = state
        .chat
        .list_channel_users(principal.user.id.clone(), job.channel_id.clone())
        .await
    {
        return chat_error_response(e);
    }
    match job.image.and_then(|s| STANDARD.decode(s).ok()) {
        Some(bytes) => (
            [
                (header::CONTENT_TYPE, "image/png"),
                (header::CACHE_CONTROL, "private, no-store"),
                (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
            ],
            bytes,
        )
            .into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Decision {
    Accept,
    Decline,
    Dismiss,
}

#[derive(Deserialize)]
pub(crate) struct Review {
    decision: Decision,
}

pub(crate) async fn review(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(query): Query<WsQuery>,
    headers: HeaderMap,
    Json(body): Json<Review>,
) -> Response {
    let principal = match authenticate_http(&state, query, &headers).await {
        Ok(p) => p,
        Err(e) => return auth_error_response(e),
    };
    let Some(service) = &state.imagegen else {
        return unavailable();
    };
    let _admission = if matches!(body.decision, Decision::Accept) {
        match crate::web::media::admit_media() {
            Ok(permit) => Some(permit),
            Err(response) => return *response,
        }
    } else {
        None
    };
    let mut job = match owned(service, &id, principal.user.id.clone()).await {
        Ok(j) => j,
        Err(r) => return r,
    };
    if let Err(e) = state
        .chat
        .list_channel_users(principal.user.id.clone(), job.channel_id.clone())
        .await
    {
        return chat_error_response(e);
    }
    if service.published(&job).await.unwrap_or(true) {
        return (StatusCode::CONFLICT, "This image has already been posted.").into_response();
    }
    match body.decision {
        Decision::Accept if job.state == "accepted" => {
            return private_json(json!({"job":job.view(),"media":job.media}));
        }
        Decision::Accept if job.state == "ready" => {
            job.transition("accepting");
            if !service.save(&mut job).await.unwrap_or(false) {
                return StatusCode::CONFLICT.into_response();
            }
            let bytes = match job.image.as_ref().and_then(|s| STANDARD.decode(s).ok()) {
                Some(b) => b,
                None => return internal(),
            };
            let prepared = match prepare_uploaded_media(bytes, "image/png").await {
                Ok(p) => p,
                Err(error) => {
                    // A rejected image must remain dismissible/retryable, rather
                    // than leaving its durable job stuck in "accepting".
                    job.transition("ready");
                    if !service.save(&mut job).await.unwrap_or(false) {
                        return internal();
                    }
                    return match error {
                        crate::web::media::MediaPreparationError::TooLarge => (
                            StatusCode::PAYLOAD_TOO_LARGE,
                            "Det genererte biletet er for stort å behandle. Avvis det og prøv eit mindre bilete.",
                        ).into_response(),
                        crate::web::media::MediaPreparationError::InvalidImage => (
                            StatusCode::UNPROCESSABLE_ENTITY,
                            "Det genererte biletet er ugyldig. Avvis det og prøv igjen.",
                        ).into_response(),
                        crate::web::media::MediaPreparationError::Worker => internal(),
                    };
                }
            };
            match state
                .chat
                .store_media(MediaUpload {
                    actor: principal.user.id,
                    channel_id: job.channel_id.clone(),
                    filename: crate::imagegen_prompt::image_filename(
                        job.expansion.as_ref().and_then(|e| e.filename.as_deref()),
                        &job.prompt,
                    ),
                    content_type: "image/png".into(),
                    content: prepared.0,
                    dimensions: prepared.1,
                    preview: prepared.2,
                })
                .await
            {
                Ok(media) => {
                    job.media = Some(media);
                    job.transition("accepted");
                }
                Err(e) => {
                    job.transition("ready");
                    let _ = service.save(&mut job).await;
                    return chat_error_response(e);
                }
            }
        }
        Decision::Decline if matches!(job.state.as_str(), "ready" | "declined") => {
            job.transition("declined");
            job.image = None;
            job.prompt.clear();
            job.expansion = None;
        }
        Decision::Dismiss if matches!(job.state.as_str(), "accepted" | "failed" | "dismissed") => {
            job.transition("dismissed");
            job.image = None;
            job.prompt.clear();
            job.expansion = None;
        }
        _ => {
            return (
                StatusCode::CONFLICT,
                "This image is not ready for that action.",
            )
                .into_response();
        }
    }
    match service.save(&mut job).await {
        Ok(true) => private_json(json!({"job":job.view(),"media":job.media})),
        Ok(false) => StatusCode::CONFLICT.into_response(),
        Err(_) => internal(),
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn request_mode_is_explicit_and_defaults_for_legacy_clients() {
        let base =
            serde_json::json!({"channel_id":"c", "request_id":uuid::Uuid::now_v7(), "prompt":"p"});
        assert_eq!(
            serde_json::from_value::<super::Request>(base.clone())
                .unwrap()
                .mode,
            crate::imagegen::PromptMode::Expanded
        );
        let mut profiled = base.clone();
        profiled["profile"] = serde_json::json!("uc");
        profiled["seed"] = serde_json::json!(0);
        let request = serde_json::from_value::<super::Request>(profiled.clone()).unwrap();
        assert_eq!(request.profile.as_deref(), Some("uc"));
        assert_eq!(request.seed, Some(0));
        profiled["profile"] = serde_json::json!({"node":"unknown"});
        assert!(serde_json::from_value::<super::Request>(profiled).is_err());
        let mut literal = base.clone();
        literal["mode"] = serde_json::json!("literal");
        assert_eq!(
            serde_json::from_value::<super::Request>(literal)
                .unwrap()
                .mode,
            crate::imagegen::PromptMode::Literal
        );
        let mut unknown = base;
        unknown["mode"] = serde_json::json!("invented");
        assert!(serde_json::from_value::<super::Request>(unknown).is_err());
    }

    use super::*;
    #[tokio::test]
    async fn imagegen_private_job_cannot_be_read_or_reviewed_by_another_owner() {
        let service = ImageGeneration::test("http://unused").await;
        let alice = UserId::named("alice");
        let job = service
            .enqueue(
                alice.clone(),
                ChannelId::generate(),
                Uuid::now_v7(),
                "private prompt".into(),
            )
            .await
            .unwrap();
        assert!(owned(&service, &job.id, alice).await.is_ok());
        assert_eq!(
            owned(&service, &job.id, UserId::named("bob"))
                .await
                .err()
                .unwrap()
                .status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            owned(&service, "unknown", UserId::named("bob"))
                .await
                .err()
                .unwrap()
                .status(),
            StatusCode::NOT_FOUND
        );
        assert!(service.list(UserId::named("bob")).await.unwrap().is_empty());
    }
}
