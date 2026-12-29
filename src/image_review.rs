//! Advisory draft review. Only a locally approved profile may receive an image.
use reqwest::{Client, RequestBuilder, Url};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};
use tokio::sync::Semaphore;

#[cfg(test)]
mod tests;

const MUSE: &str = include_str!("image_review/muse-v1.json");

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Profile {
    version: String,
    model: String,
    max_tokens: u16,
    reasoning_effort: Option<String>,
    prompt: String,
}

#[derive(Deserialize, Serialize, Debug, PartialEq)]
#[serde(deny_unknown_fields)]
pub(crate) struct Findings {
    sexual: bool,
    violence: bool,
    injury: bool,
    coercion: bool,
    sexual_violence: bool,
    child_exploitation: bool,
    uncertain: bool,
}

#[derive(Clone)]
pub(crate) enum Service {
    Off,
    Misconfigured,
    Active(Arc<Reviewer>),
}

pub(crate) struct Reviewer {
    profile: Profile,
    base: String,
    key: Option<String>,
    http: Client,
    pub(crate) slots: Semaphore,
}

impl Service {
    pub(crate) fn from_env() -> Self {
        let Ok(profile) = std::env::var("SPROYT_IMAGE_REVIEW_PROFILE") else {
            return Self::Off;
        };
        if profile.is_empty() {
            return Self::Off;
        }
        let base = std::env::var("SPROYT_VLLM_URL").unwrap_or_default();
        match Reviewer::new(&profile, &base, std::env::var("SPROYT_VLLM_API_KEY").ok()) {
            Some(reviewer) => Self::Active(Arc::new(reviewer)),
            None => {
                tracing::warn!("invalid image review configuration, draft checks unavailable");
                Self::Misconfigured
            }
        }
    }
}

impl Reviewer {
    fn new(raw: &str, base: &str, key: Option<String>) -> Option<Self> {
        let profile: Profile =
            serde_json::from_str(if raw == "muse-v1" { MUSE } else { raw }).ok()?;
        let url = Url::parse(base).ok()?;
        if !matches!(url.scheme(), "http" | "https")
            || url.host_str().is_none()
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
            || profile.model.trim().is_empty()
            || profile.version.trim().is_empty()
            || !(64..=1024).contains(&profile.max_tokens)
            || profile.prompt.trim().is_empty()
            || profile.prompt.len() > 8192
        {
            return None;
        }
        let http = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(15))
            .build()
            .ok()?;
        Some(Self {
            profile,
            base: base.trim_end_matches('/').to_owned(),
            key,
            http,
            slots: Semaphore::new(2),
        })
    }

    async fn request(&self, mut req: RequestBuilder) -> Option<Value> {
        if let Some(key) = &self.key {
            req = req.bearer_auth(key);
        }
        let mut response = req.send().await.ok()?;
        if !response.status().is_success() {
            return None;
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.ok()? {
            if bytes.len() + chunk.len() > 65536 {
                return None;
            }
            bytes.extend_from_slice(&chunk);
        }
        serde_json::from_slice(&bytes).ok()
    }

    fn body(&self, jpeg: String) -> Value {
        let mut body = json!({
            "model":self.profile.model, "temperature":0, "seed":42, "stream":false,
            "max_tokens":self.profile.max_tokens,
            "messages":[{"role":"user","content":[
                {"type":"image_url","image_url":{"url":format!("data:image/jpeg;base64,{jpeg}")}},
                {"type":"text","text":self.profile.prompt}
            ]}]
        });
        if let Some(effort) = &self.profile.reasoning_effort {
            body["reasoning_effort"] = json!(effort);
        }
        body
    }

    fn parse(&self, result: &Value) -> Option<Findings> {
        let [choice] = result["choices"].as_array()?.as_slice() else {
            return None;
        };
        if result["model"] != self.profile.model || choice["finish_reason"] != "stop" {
            return None;
        }
        serde_json::from_str(choice["message"]["content"].as_str()?).ok()
    }

    pub(crate) async fn classify(&self, jpeg: String) -> Option<Findings> {
        // Never fall back to a renamed alias or the first model in a multi-model list.
        let list = self
            .request(self.http.get(format!("{}/models", self.base)))
            .await?;
        let [served] = list["data"].as_array()?.as_slice() else {
            return None;
        };
        if served["id"] != self.profile.model {
            return None;
        }
        let result = self
            .request(
                self.http
                    .post(format!("{}/chat/completions", self.base))
                    .json(&self.body(jpeg)),
            )
            .await?;
        self.parse(&result)
    }
}
