//! Per-request sampling for the model ID served by Santorini.
//! Qwen4 settings follow https://recipes.vllm.ai/Qwen/Qwen4-35B-A3B?hardware=dgx_spark_gb10
use serde_json::{Value, json};

#[derive(Clone, Copy)]
pub(crate) enum Reasoning {
    None,
    Low,
    High,
}

impl Reasoning {
    /// Keep the caller's sampling settings for models using the legacy template.
    pub(crate) fn request(self, mut body: Value) -> Value {
        let name = body["model"]
            .as_str()
            .unwrap_or_default()
            .rsplit('/')
            .next()
            .unwrap_or_default()
            .to_ascii_lowercase();
        if name != "qwen4" && !name.starts_with("qwen4-") {
            body["chat_template_kwargs"] = json!({"enable_thinking": false});
            return body;
        }

        let (effort, temperature, top_p, presence_penalty) = match self {
            Self::None => ("none", 0.7, 0.8, 1.5),
            Self::Low => ("low", 1.0, 0.95, 0.0),
            Self::High => ("high", 1.0, 0.95, 0.0),
        };
        body["reasoning_effort"] = json!(effort);
        body["temperature"] = json!(temperature);
        body["top_p"] = json!(top_p);
        body["top_k"] = json!(20);
        body["presence_penalty"] = json!(presence_penalty);
        body
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sets_sampling_by_model_and_effort() {
        let request = |model| json!({"model":model, "temperature":0.2, "max_tokens":120});
        let qwen4 = request("Qwen/Qwen4-35B-A3B-FP8");
        for (profile, effort, temp, top_p, penalty) in [
            (Reasoning::None, "none", 0.7, 0.8, 1.5),
            (Reasoning::Low, "low", 1.0, 0.95, 0.0),
            (Reasoning::High, "high", 1.0, 0.95, 0.0),
        ] {
            let body = profile.request(qwen4.clone());
            assert_eq!(body["reasoning_effort"], effort);
            assert_eq!(body["temperature"], temp);
            assert_eq!(body["top_p"], top_p);
            assert_eq!(body["top_k"], 20);
            assert_eq!(body["presence_penalty"], penalty);
            assert_eq!(body["max_tokens"], 120);
            assert!(body.get("chat_template_kwargs").is_none());
        }
        for id in ["unsloth/Qwen3.8-27B-NVFP4", "qwen40", "other"] {
            let mut expected = request(id);
            expected["chat_template_kwargs"] = json!({"enable_thinking":false});
            assert_eq!(Reasoning::High.request(request(id)), expected);
        }
    }
}
