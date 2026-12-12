use reqwest::{RequestBuilder, Response, StatusCode};
use std::time::Duration;

pub(crate) const NOTICE: &str =
    "Beklagar, AI-funksjonar er i bruk for andre formål enn Sprøyt akkurat no";
pub(crate) const OFFLINE: &str = "ai_service_offline";

/// Only a failed connection or a temporarily unavailable upstream indicates downtime.
/// Authentication, bad routes and invalid responses keep their regular error paths.
pub(crate) async fn probe(request: RequestBuilder) -> Result<Response, &'static str> {
    let response = request
        .timeout(Duration::from_secs(3))
        .send()
        .await
        .map_err(|error| {
            if error.is_connect() || error.is_timeout() {
                OFFLINE
            } else {
                "model_transport"
            }
        })?;
    match response.status() {
        StatusCode::BAD_GATEWAY | StatusCode::SERVICE_UNAVAILABLE | StatusCode::GATEWAY_TIMEOUT => {
            Err(OFFLINE)
        }
        status if status.is_success() => Ok(response),
        _ => Err("model_status"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{Router, routing::get};

    #[tokio::test]
    async fn distinguishes_downtime_from_configuration_errors_and_recovery() {
        let app = Router::new()
            .route(
                "/offline",
                get(|| async { StatusCode::SERVICE_UNAVAILABLE }),
            )
            .route("/protected", get(|| async { StatusCode::UNAUTHORIZED }))
            .route("/ready", get(|| async { StatusCode::OK }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let client = reqwest::Client::new();
        let request = |path: &str| client.get(format!("http://{address}/{path}"));
        assert_eq!(probe(request("offline")).await.unwrap_err(), OFFLINE);
        assert_eq!(
            probe(request("protected")).await.unwrap_err(),
            "model_status"
        );
        assert!(probe(request("ready")).await.is_ok());
        server.abort();
    }
}
