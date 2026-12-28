//! Server-owned Qwen Image Edit profiles. Keep conditioning independent of prompt expansion.
use crate::imagegen_prompt::Scene;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Profile {
    #[default]
    Default,
    Uc,
}

const UC_LORA: &str = "qwen-image-edit-plus-nsfw-lora.safetensors";
const UC_STRENGTH: f64 = 0.7;

impl Profile {
    pub(super) fn settings(self) -> String {
        let common = "Qwen Image Edit 2511 FP8 · Qwen 2.5 VL 7B FP8 · Lightning 1 · Euler/simple · 4 steg · CFG 1 · 1024 × 768";
        match self {
            Self::Default => common.into(),
            Self::Uc => format!("{common} · Qwen Image Edit Plus NSFW LoRA {UC_STRENGTH}"),
        }
    }

    pub(super) fn workflow(
        self,
        prompt: &str,
        seed: u64,
        scene: Scene,
        uploaded: &[String],
    ) -> Value {
        let mut graph = json!({
            "1":{"class_type":"UNETLoader","inputs":{"unet_name":"qwen_image_edit_2511_fp8mixed.safetensors","weight_dtype":"default"}},
            "2":{"class_type":"CLIPLoader","inputs":{"clip_name":"qwen_2.5_vl_7b_fp8_scaled.safetensors","type":"qwen_image","device":"default"}},
            "3":{"class_type":"VAELoader","inputs":{"vae_name":"qwen_image_vae.safetensors"}},
            "4":{"class_type":"TextEncodeQwenImageEditPlus","inputs":{"prompt":prompt,"clip":["2",0],"vae":["3",0]}},
            "5":{"class_type":"ConditioningZeroOut","inputs":{"conditioning":["4",0]}},
            "6":{"class_type":"EmptySD3LatentImage","inputs":{"width":1024,"height":768,"batch_size":1}},
            "7":{"class_type":"KSampler","inputs":{"model":["11",0],"positive":["4",0],"negative":["5",0],"latent_image":["6",0],"seed":seed,"steps":4,"cfg":1,"sampler_name":"euler","scheduler":"simple","denoise":1}},
            "8":{"class_type":"VAEDecode","inputs":{"samples":["7",0],"vae":["3",0]}},
            "9":{"class_type":"SaveImage","inputs":{"images":["8",0],"filename_prefix":"Sproyt-Qwen-References"}},
            "10":{"class_type":"LoraLoaderModelOnly","inputs":{"model":["1",0],"lora_name":"Qwen-Image-Edit-2511-Lightning-4steps-V1.0-bf16.safetensors","strength_model":1}},
            "11":{"class_type":"ModelSamplingAuraFlow","inputs":{"model":["10",0],"shift":3.1}}
        });
        // Apply the additional model-only LoRA before Lightning, as in Santorini's manual graph.
        match self {
            Self::Default => {}
            Self::Uc => {
                graph["12"] = json!({"class_type":"LoraLoaderModelOnly","inputs":{
                    "model":["1",0],"lora_name":UC_LORA,"strength_model":UC_STRENGTH
                }});
                graph["10"]["inputs"]["model"] = json!(["12", 0]);
            }
        }
        // Fixed, reviewed input files on Santorini. No client-supplied paths or URLs.
        let references: &[&str] = match scene {
            Scene::Paroikia => &["artemis-jean-housen.jpg", "paroikia-olaf-tausch.jpg"],
            Scene::Coast => &["artemis-jean-housen.jpg"],
            Scene::Other => &[],
        };
        let paths = uploaded
            .iter()
            .cloned()
            .chain(references.iter().map(|f| format!("sproyt-references/{f}")));
        for (i, file) in paths.take(3).enumerate() {
            let n = 20 + i * 4;
            graph[n.to_string()] = json!({"class_type":"LoadImage","inputs":{"image":file}});
            graph[(n + 1).to_string()] = json!({"class_type":"ImageScaleToTotalPixels","inputs":{"image":[n.to_string(),0],"upscale_method":"lanczos","megapixels":0.5,"resolution_steps":16}});
            graph["4"]["inputs"][format!("image{}", i + 1)] = json!([(n + 1).to_string(), 0]);
        }
        graph
    }
}
