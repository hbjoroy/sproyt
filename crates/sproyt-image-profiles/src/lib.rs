//! Pure, bounded catalog and job contract. Node types and model paths are server-owned.
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::sync::LazyLock;

const SCHEMA: &str = "imagegen-profile/v1";
const MODEL: &str = "qwen_image_edit_2511_fp8mixed.safetensors";
const ENCODER: &str = "qwen_2.5_vl_7b_fp8_scaled.safetensors";
const VAE: &str = "qwen_image_vae.safetensors";
const LIGHTNING: &str = "Qwen-Image-Edit-2511-Lightning-4steps-V1.0-bf16.safetensors";
const EXTRA: &str = "qwen-image-edit-plus-nsfw-lora.safetensors";
pub const MAX_BYTES: usize = 32768;
pub static LEGACY: LazyLock<Catalog> = LazyLock::new(|| {
    Catalog::parse(include_bytes!("legacy.json")).expect("bundled image profiles")
});

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(deny_unknown_fields)]
struct Adapter {
    id: String,
    strength: f64,
}
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(deny_unknown_fields)]
pub struct Profile {
    id: String,
    graph: String,
    model: String,
    encoder: String,
    vae: String,
    loras: Vec<Adapter>,
    steps: u8,
    width: u16,
    height: u16,
}

#[derive(Serialize, Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct Catalog {
    schema: String,
    profiles: Vec<Profile>,
}

fn digest(value: &impl Serialize) -> String {
    hex::encode(Sha256::digest(
        serde_json::to_vec(value).expect("validated profile data"),
    ))
}

impl Catalog {
    pub fn parse(bytes: &[u8]) -> Result<Self, &'static str> {
        if bytes.len() > MAX_BYTES {
            return Err("catalog too large");
        }
        let catalog: Self =
            serde_json::from_slice(bytes).map_err(|_| "invalid catalog structure")?;
        if catalog.schema != SCHEMA || !(2..=32).contains(&catalog.profiles.len()) {
            return Err("unsupported schema or profile count");
        }
        for (i, p) in catalog.profiles.iter().enumerate() {
            p.validate()?;
            if catalog.profiles[..i].iter().any(|prior| prior.id == p.id) {
                return Err("duplicate profile");
            }
        }
        catalog.get("default")?;
        catalog.get("uc")?;
        Ok(catalog)
    }

    pub fn get(&self, id: &str) -> Result<&Profile, &'static str> {
        self.profiles
            .iter()
            .find(|p| p.id == id)
            .ok_or("unknown image profile")
    }

    pub fn version(&self) -> String {
        digest(self)
    }

    pub fn public_view(&self) -> Value {
        let profiles: Vec<_> = self
            .profiles
            .iter()
            .map(|p| {
                json!({
                    "id":p.id,"hash":p.hash(),"settings":p.settings(),
                })
            })
            .collect();
        json!({"schema":SCHEMA,"version":self.version(),"profiles":profiles,"max_references":3,"literal":true})
    }

    /// Deployment preflight only. Never expose provider paths to web clients.
    pub fn inventory(&self) -> Value {
        json!({"version":self.version(),"models":{
            "UNETLoader":{"unet_name":[MODEL]},"CLIPLoader":{"clip_name":[ENCODER]},
            "VAELoader":{"vae_name":[VAE]},"LoraLoaderModelOnly":{"lora_name":[LIGHTNING,EXTRA]}
        }})
    }
}

impl Profile {
    fn validate(&self) -> Result<(), &'static str> {
        let id = self.id.as_bytes();
        if !(1..=32).contains(&id.len())
            || !id[0].is_ascii_lowercase()
            || !id
                .iter()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
            || matches!(self.id.as_str(), "list" | "info" | "seed" | "literal")
        {
            return Err("invalid or reserved profile name");
        }
        if self.graph != "qwen-edit-v1"
            || self.model != "qwen-edit-2511-fp8"
            || self.encoder != "qwen-2.5-vl-7b-fp8"
            || self.vae != "qwen-image"
            || self.steps != 4
            || !matches!(
                (self.width, self.height),
                (1024, 768) | (768, 1024) | (768, 768)
            )
        {
            return Err("unapproved graph, model or dimensions");
        }
        let lightning = |a: &Adapter| a.id == "lightning-4-v1" && a.strength == 1.0;
        match self.loras.as_slice() {
            [l] if lightning(l) && self.id != "uc" => Ok(()),
            [a, l]
                if self.id != "default"
                    && a.id == "edit-plus"
                    && (0.1..=1.0).contains(&a.strength)
                    && lightning(l) =>
            {
                Ok(())
            }
            _ => Err("unapproved adapter, order or strength"),
        }
    }

    pub fn hash(&self) -> String {
        digest(&(SCHEMA, self))
    }

    pub fn snapshot(&self) -> Value {
        json!({"schema":SCHEMA,"hash":self.hash(),"profile":self})
    }

    pub fn restore(id: &str, snapshot: &Value) -> Result<Self, &'static str> {
        if snapshot["schema"] != SCHEMA || snapshot.as_object().map(|o| o.len()) != Some(3) {
            return Err("unsupported profile snapshot");
        }
        let profile: Self = serde_json::from_value(snapshot["profile"].clone())
            .map_err(|_| "invalid profile snapshot")?;
        profile.validate()?;
        if id != profile.id || snapshot["hash"] != profile.hash() {
            return Err("profile snapshot mismatch");
        }
        Ok(profile)
    }

    pub fn settings(&self) -> String {
        let common = format!(
            "Qwen Image Edit 2511 FP8 · Qwen 2.5 VL 7B FP8 · Lightning 1 · Euler/simple · {} steg · CFG 1 · {} × {}",
            self.steps, self.width, self.height
        );
        if let [extra, _] = self.loras.as_slice() {
            format!(
                "{common} · Qwen Image Edit Plus NSFW LoRA {}",
                extra.strength
            )
        } else {
            common
        }
    }

    pub fn workflow(
        &self,
        prompt: &str,
        seed: u64,
        references: &[&str],
        uploaded: &[String],
    ) -> Value {
        let mut graph = json!({
            "1":{"class_type":"UNETLoader","inputs":{"unet_name":MODEL,"weight_dtype":"default"}},
            "2":{"class_type":"CLIPLoader","inputs":{"clip_name":ENCODER,"type":"qwen_image","device":"default"}},
            "3":{"class_type":"VAELoader","inputs":{"vae_name":VAE}},
            "4":{"class_type":"TextEncodeQwenImageEditPlus","inputs":{"prompt":prompt,"clip":["2",0],"vae":["3",0]}},
            "5":{"class_type":"ConditioningZeroOut","inputs":{"conditioning":["4",0]}},
            "6":{"class_type":"EmptySD3LatentImage","inputs":{"width":self.width,"height":self.height,"batch_size":1}},
            "7":{"class_type":"KSampler","inputs":{"model":["11",0],"positive":["4",0],"negative":["5",0],"latent_image":["6",0],"seed":seed,"steps":self.steps,"cfg":1,"sampler_name":"euler","scheduler":"simple","denoise":1}},
            "8":{"class_type":"VAEDecode","inputs":{"samples":["7",0],"vae":["3",0]}},
            "9":{"class_type":"SaveImage","inputs":{"images":["8",0],"filename_prefix":"Sproyt-Qwen-References"}},
            "10":{"class_type":"LoraLoaderModelOnly","inputs":{"model":["1",0],"lora_name":LIGHTNING,"strength_model":1}},
            "11":{"class_type":"ModelSamplingAuraFlow","inputs":{"model":["10",0],"shift":3.1}}
        });

        if let [extra, _] = self.loras.as_slice() {
            graph["12"] = json!({"class_type":"LoraLoaderModelOnly","inputs":{
                "model":["1",0],"lora_name":EXTRA,"strength_model":extra.strength
            }});
            graph["10"]["inputs"]["model"] = json!(["12", 0]);
        }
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reviewed_graph_and_settings_are_reproducible() {
        let uc = LEGACY.get("uc").unwrap();
        let base = LEGACY.get("default").unwrap();
        let normal = base.workflow("sea", 42, &[], &[]);
        let mut extra = uc.workflow("sea", 42, &[], &[]);
        assert_eq!(extra["12"]["inputs"]["strength_model"], 0.7);
        extra.as_object_mut().unwrap().remove("12");
        extra["10"]["inputs"]["model"] = json!(["1", 0]);
        assert_eq!(normal, extra);
        let restored = Profile::restore("uc", &uc.snapshot()).unwrap();
        assert_eq!(restored.hash(), uc.hash());
        assert!(Profile::restore("default", &uc.snapshot()).is_err());
        let mut changed = uc.snapshot();
        changed["profile"]["width"] = json!(768);
        assert!(Profile::restore("uc", &changed).is_err());
        assert_ne!(base.hash(), uc.hash());
    }

    #[test]
    fn extension_requires_no_new_client_or_graph() {
        let mut doc = serde_json::to_value(&*LEGACY).unwrap();
        let mut new = doc["profiles"][1].clone();
        new["id"] = json!("studio");
        new["loras"][0]["strength"] = json!(0.6);
        doc["profiles"].as_array_mut().unwrap().push(new);
        let next = Catalog::parse(&serde_json::to_vec(&doc).unwrap()).unwrap();
        assert_eq!(
            next.get("studio").unwrap().workflow("sea", 1, &[], &[])["12"]["inputs"]["strength_model"],
            0.6
        );
        assert_ne!(next.version(), LEGACY.version());
        assert_eq!(
            next.get("uc").unwrap().hash(),
            LEGACY.get("uc").unwrap().hash()
        );
    }

    #[test]
    fn untrusted_or_unsupported_inputs_are_rejected() {
        for (pointer, value) in [
            ("/schema", json!("v2")),
            ("/profiles/1/id", json!("default")),
            ("/profiles/1/id", json!("info")),
            ("/profiles/0/graph", json!("Custom")),
            ("/profiles/0/encoder", json!("../../other")),
            ("/profiles/0/width", json!(8192)),
            ("/profiles/0/steps", json!(99)),
            ("/profiles/1/loras/0/id", json!("https://other")),
            ("/profiles/1/loras/0/strength", json!(1.1)),
            ("/profiles/1/loras/0/strength", json!(-0.1)),
            ("/profiles/1/loras/1/id", json!("edit-plus")),
            ("/profiles/1/loras", json!([])),
        ] {
            let mut doc = serde_json::to_value(&*LEGACY).unwrap();
            *doc.pointer_mut(pointer).unwrap() = value;
            assert!(
                Catalog::parse(&serde_json::to_vec(&doc).unwrap()).is_err(),
                "{pointer}"
            );
        }
        let mut doc = serde_json::to_value(&*LEGACY).unwrap();
        doc["profiles"][1]["url"] = json!("https://other");
        assert!(Catalog::parse(&serde_json::to_vec(&doc).unwrap()).is_err());
        assert!(Catalog::parse(&vec![0; MAX_BYTES + 1]).is_err());
    }
}
