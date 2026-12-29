use super::*;
use crate::domain::{ChannelKind, ChannelRef, ChannelSlug, DisplayName, MediaUpload, MessageBody};
use axum::{
    Extension, Json, Router,
    routing::{get, post},
};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering::SeqCst};

fn flags() -> Value {
    json!({"sexual":false,"violence":true,"injury":false,"coercion":false,
        "sexual_violence":false,"child_exploitation":false,"uncertain":true})
}
fn reply(model: &str, content: Value) -> Value {
    json!({"model":model,"choices":[{"finish_reason":"stop","message":{"content":content.to_string()}}]})
}

#[tokio::test]
async fn contract_rejects_drift_truncation_and_invented_categories() {
    let reviewer = Reviewer::new("muse-v1", "http://localhost/v1", None).unwrap();
    let model = &reviewer.profile.model;
    let good = reply(model, flags());
    assert_eq!(
        serde_json::to_value(reviewer.parse(&good).unwrap()).unwrap(),
        flags()
    );
    assert!(reviewer.parse(&reply("changed", flags())).is_none());
    let mut cut = good.clone();
    cut["choices"][0]["finish_reason"] = json!("length");
    assert!(reviewer.parse(&cut).is_none());
    let mut invalid = flags();
    invalid["violence"] = json!("yes");
    let mut extra = flags();
    extra["comment"] = json!("untrusted");
    for value in [invalid, extra, json!({}), json!(null)] {
        assert!(reviewer.parse(&reply(model, value)).is_none());
    }
    let mut other: Value = serde_json::from_str(MUSE).unwrap();
    other["model"] = json!("future");
    other["reasoning_effort"] = Value::Null;
    let next = Reviewer::new(&other.to_string(), "http://localhost/v1", None).unwrap();
    assert!(next.body("jpeg".into()).get("reasoning_effort").is_none());
    assert_eq!(next.body("jpeg".into())["model"], "future");
    assert!(Reviewer::new("invalid", "http://localhost/v1", None).is_none());
    assert!(Reviewer::new("muse-v1", "https://bad@host/", None).is_none());
}

async fn serve(router: Router) -> (String, tokio::task::JoinHandle<()>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    (url, server)
}

#[tokio::test]
async fn only_review_own_unsent_image_on_approved_model() {
    use crate::db::SqliteChatRepository;
    let repo = Arc::new(
        SqliteChatRepository::connect("sqlite::memory:")
            .await
            .unwrap(),
    );
    repo.migrate().await.unwrap();
    let (_, unused, state) =
        crate::protocol_capacity_tests::start_test_server_with_state(repo, Duration::from_secs(60))
            .await;
    unused.abort();
    let principal = |id: &str| state.auth.authenticate_request(Some(id.into()), None);
    let owner = principal("author").await.unwrap().user;
    let member = principal("member").await.unwrap().user;
    state.chat.ensure_user(owner.clone()).await.unwrap();
    state.chat.ensure_user(member.clone()).await.unwrap();
    let channel = state
        .chat
        .create_channel(
            owner.id.clone(),
            ChannelSlug::new("review").unwrap(),
            DisplayName::new("test").unwrap(),
            ChannelKind::Public,
            None,
        )
        .await
        .unwrap();
    state
        .chat
        .join_channel(member.id, ChannelRef::Id(channel.id.clone()))
        .await
        .unwrap();
    let mut bytes = std::io::Cursor::new(vec![]);
    image::RgbImage::new(10, 10)
        .write_to(&mut bytes, image::ImageFormat::Png)
        .unwrap();
    let media = state
        .chat
        .store_media(MediaUpload {
            actor: owner.id.clone(),
            channel_id: channel.id.clone(),
            filename: "secret-name.png".into(),
            content_type: "image/png".into(),
            content: bytes.into_inner(),
            dimensions: None,
            preview: None,
        })
        .await
        .unwrap();
    let id = media.id;
    let switched = Arc::new(AtomicBool::new(true));
    let calls = Arc::new(AtomicUsize::new(0));
    let flip = switched.clone();
    let count = calls.clone();
    let (base,mock)=serve(Router::new().route("/models",get(move ||async move {
        Json(json!({"data":[{"id":if flip.load(SeqCst) {"unverified"} else {"tested"}}]}))
    })).route("/chat/completions",post(move |Json(body):Json<Value>|async move{
        count.fetch_add(1,SeqCst);
        assert_eq!(body["model"],"tested");
        assert!(!body.to_string().contains("secret-name"));
        assert!(body["messages"][0]["content"][0]["image_url"]["url"].as_str().unwrap().starts_with("data:image/jpeg;base64,/9j/"));
        Json(reply("tested",flags()))
    }))).await;
    let mut profile: Value = serde_json::from_str(MUSE).unwrap();
    profile["model"] = json!("tested");
    let service = Service::Active(Arc::new(
        Reviewer::new(&profile.to_string(), &base, None).unwrap(),
    ));
    let (url, server) = serve(
        Router::new()
            .route("/review/{id}", post(crate::web::image_review::review))
            .layer(Extension(service))
            .with_state(state.clone()),
    )
    .await;
    let client = Client::new();
    let request = |name: &str| {
        client
            .post(format!("{url}/review/{id}?participant={name}"))
            .json(&json!({}))
            .send()
    };
    assert_eq!(request("member").await.unwrap().status(), 404);
    let unknown = request("author")
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(unknown, json!({"state":"unknown"}));
    assert_eq!(calls.load(SeqCst), 0);
    switched.store(false, SeqCst);
    let r = request("author").await.unwrap();
    assert_eq!(r.headers()["cache-control"], "private, no-store");
    assert_eq!(
        r.json::<Value>().await.unwrap(),
        json!({"state":"reviewed","flags":flags()})
    );
    state
        .chat
        .send_message(
            channel.id,
            owner.id,
            MessageBody::new(format!("[[media:{id}|image/png|photo.png]]")).unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(request("author").await.unwrap().status(), 404);
    assert_eq!(calls.load(SeqCst), 1);
    server.abort();
    mock.abort();
}
