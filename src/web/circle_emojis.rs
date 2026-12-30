//! A circle's own emojis, and the workshop that makes them.

use axum::{
    Json,
    body::Bytes,
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
};
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::{
    chat::ChatError,
    domain::{CircleEmoji, CircleId, CreateCircleEmoji, RepositoryError, UserId},
    emoji_smith::{EmojiSmith, Trouble},
    server::AppState,
    web::{
        http::{WsQuery, chat_error_response},
        media::{admit_media, decode_image, process_image},
        personal_space::authenticated_user,
    },
};

/// The rasterised logo a person has chosen to send to Santorini.
pub(crate) const PICTURE_MAX_BYTES: usize = 2 * 1024 * 1024;
/// Room for the largest drawing the rebuilder reads, escaped as JSON.
pub(crate) const CREATE_MAX_BYTES: usize = 160 * 1024;

fn problem(status: StatusCode, message: &'static str) -> Response {
    (status, [(header::CACHE_CONTROL, "no-store")], message).into_response()
}

fn private(status: StatusCode, value: Value) -> Response {
    (
        status,
        [(header::CACHE_CONTROL, "private, no-store")],
        Json(value),
    )
        .into_response()
}

/// Seen from another circle, or from outside them all, a shared emoji does not say
/// where it comes from or who made it: that circle may be a private one.
fn view(item: &CircleEmoji, circle: Option<&CircleId>) -> Value {
    let own = circle == Some(&item.circle_id);
    json!({
        "id": item.id,
        "name": item.name,
        "words": item.words,
        "svg": item.svg,
        "shared": item.shared,
        "own": own,
        "created_by": item.created_by.as_ref().filter(|_| own),
        "created_by_name": item.created_by_name.as_ref().filter(|_| own),
        "created_at": item.created_at,
    })
}

async fn member(
    state: &AppState,
    query: WsQuery,
    headers: &HeaderMap,
    circle: Uuid,
) -> Result<(UserId, CircleId, Vec<CircleEmoji>), Response> {
    let user = authenticated_user(state, query, headers).await?;
    let circle = CircleId::from_uuid(circle);
    let items = state
        .chat
        .circle_emojis(user.id.clone(), Some(circle.clone()))
        .await
        .map_err(chat_error_response)?;
    Ok((user.id, circle, items))
}

pub(crate) async fn list(
    State(state): State<AppState>,
    Path(circle): Path<Uuid>,
    Query(query): Query<WsQuery>,
    headers: HeaderMap,
) -> Result<Response, Response> {
    let (_, circle, items) = member(&state, query, &headers, circle).await?;
    let emojis = items.iter().map(|item| view(item, Some(&circle)));
    Ok(private(
        StatusCode::OK,
        json!({
            "emojis": emojis.collect::<Vec<_>>(),
            "assistant": state.emoji_smith.is_some(),
        }),
    ))
}

/// For Felles and direct messages, which belong to no circle.
pub(crate) async fn list_shared(
    State(state): State<AppState>,
    Query(query): Query<WsQuery>,
    headers: HeaderMap,
) -> Result<Response, Response> {
    let user = authenticated_user(&state, query, &headers).await?;
    let items = state
        .chat
        .circle_emojis(user.id, None)
        .await
        .map_err(chat_error_response)?;
    let emojis = items.iter().map(|item| view(item, None));
    Ok(private(
        StatusCode::OK,
        json!({ "emojis": emojis.collect::<Vec<_>>(), "assistant": false }),
    ))
}

fn refusal(error: ChatError, taken: &'static str) -> Response {
    match error {
        ChatError::Repository(RepositoryError::Conflict) => problem(StatusCode::CONFLICT, taken),
        ChatError::Repository(RepositoryError::Quota) => problem(
            StatusCode::CONFLICT,
            "Det er fullt. Ein krets kan ha 100 emojiar, og 100 kan vere tilgjengelege for alle.",
        ),
        error => chat_error_response(error),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct NewEmoji {
    name: String,
    #[serde(default)]
    words: String,
    svg: String,
    #[serde(default)]
    shared: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Sharing {
    shared: bool,
}

pub(crate) async fn create(
    State(state): State<AppState>,
    Path(circle): Path<Uuid>,
    Query(query): Query<WsQuery>,
    headers: HeaderMap,
    Json(input): Json<NewEmoji>,
) -> Result<Response, Response> {
    let user = authenticated_user(&state, query, &headers).await?;
    let command = CreateCircleEmoji::checked(
        user.id,
        CircleId::from_uuid(circle),
        &input.name,
        &input.words,
        &input.svg,
        input.shared,
    )
    .map_err(|message| problem(StatusCode::BAD_REQUEST, message))?;
    let item = state
        .chat
        .create_circle_emoji(command)
        .await
        .map_err(|error| {
            refusal(
                error,
                "Det finst alt ein emoji med det namnet. Vel eit anna namn.",
            )
        })?;
    Ok(private(
        StatusCode::CREATED,
        view(&item, Some(&item.circle_id)),
    ))
}

pub(crate) async fn share(
    State(state): State<AppState>,
    Path((circle, emoji)): Path<(Uuid, Uuid)>,
    Query(query): Query<WsQuery>,
    headers: HeaderMap,
    Json(input): Json<Sharing>,
) -> Result<Response, Response> {
    let user = authenticated_user(&state, query, &headers).await?;
    let item = state
        .chat
        .share_circle_emoji(user.id, CircleId::from_uuid(circle), emoji, input.shared)
        .await
        .map_err(|error| {
            refusal(
                error,
                "Ein annan krets har alt delt ein emoji med det namnet.",
            )
        })?;
    Ok(private(StatusCode::OK, view(&item, Some(&item.circle_id))))
}

pub(crate) async fn remove(
    State(state): State<AppState>,
    Path((circle, emoji)): Path<(Uuid, Uuid)>,
    Query(query): Query<WsQuery>,
    headers: HeaderMap,
) -> Result<Response, Response> {
    let user = authenticated_user(&state, query, &headers).await?;
    state
        .chat
        .remove_circle_emoji(user.id, CircleId::from_uuid(circle), emoji)
        .await
        .map_err(chat_error_response)?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

fn trouble(cause: Trouble) -> Response {
    match cause {
        Trouble::Offline => problem(
            StatusCode::SERVICE_UNAVAILABLE,
            crate::ai_availability::NOTICE,
        ),
        Trouble::Unusable => problem(
            StatusCode::UNPROCESSABLE_ENTITY,
            "Santorini kom ikkje fram til noko brukande denne gongen. Prøv igjen, eller bruk det du har.",
        ),
        Trouble::Failed(cause) => {
            tracing::warn!(cause, "emoji workshop request failed");
            problem(
                StatusCode::SERVICE_UNAVAILABLE,
                "Santorini svarte ikkje. Prøv igjen om litt.",
            )
        }
    }
}

/// Admits one request to Santorini and normalises the picture it will see.
async fn prepare(
    state: &AppState,
    picture: Bytes,
) -> Result<(EmojiSmith, tokio::sync::SemaphorePermit<'static>, Vec<u8>), Response> {
    static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
    let smith = state.emoji_smith.clone().ok_or_else(|| {
        problem(
            StatusCode::SERVICE_UNAVAILABLE,
            "Santorini er ikkje sett opp her.",
        )
    })?;
    let slot = SLOTS.try_acquire().map_err(|_| {
        problem(
            StatusCode::TOO_MANY_REQUESTS,
            "Emoji-smia er opptatt. Prøv igjen om litt.",
        )
    })?;
    // Someone else's upload holds the image slot for a moment. That is not worth an error here.
    let mut tries = 0;
    let _permit = loop {
        match admit_media() {
            Ok(permit) => break permit,
            Err(response) if tries == 10 => return Err(*response),
            Err(_) => tries += 1,
        }
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    };
    let png = process_image(move || {
        let image = decode_image(&picture).ok()?.thumbnail(512, 512).to_rgb8();
        let mut png = Vec::new();
        image
            .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
            .ok()?;
        Some(png)
    })
    .await
    .ok()
    .flatten()
    .ok_or_else(|| {
        problem(
            StatusCode::UNPROCESSABLE_ENTITY,
            "Kunne ikkje lese logoen. Vel han på nytt.",
        )
    })?;
    Ok((smith, slot, png))
}

pub(crate) async fn draw(
    State(state): State<AppState>,
    Path(circle): Path<Uuid>,
    Query(query): Query<WsQuery>,
    headers: HeaderMap,
    picture: Bytes,
) -> Result<Response, Response> {
    member(&state, query, &headers, circle).await?;
    let (smith, _slot, png) = prepare(&state, picture).await?;
    let svg = smith.draw(&png).await.map_err(trouble)?;
    Ok(private(StatusCode::OK, json!({ "svg": svg })))
}

pub(crate) async fn suggest(
    State(state): State<AppState>,
    Path(circle): Path<Uuid>,
    Query(query): Query<WsQuery>,
    headers: HeaderMap,
    picture: Bytes,
) -> Result<Response, Response> {
    let (_, _, items) = member(&state, query, &headers, circle).await?;
    let (smith, _slot, png) = prepare(&state, picture).await?;
    let taken = items.into_iter().map(|item| item.name).collect::<Vec<_>>();
    let found = smith.suggest(&png, &taken).await.map_err(trouble)?;
    Ok(private(
        StatusCode::OK,
        json!({ "name": found.name, "words": found.words }),
    ))
}
