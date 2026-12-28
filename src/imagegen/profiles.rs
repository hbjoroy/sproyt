//! Admission selects a profile once. Workers only consult the stored job or the frozen legacy graph.
use super::{Error, ImageGeneration, Job, Scene};
use serde_json::{Value, json};
use sproyt_image_profiles::{Catalog, LEGACY, MAX_BYTES, Profile};
use std::{
    path::{Path, PathBuf},
    sync::Arc,
};
use tokio::{io::AsyncReadExt, sync::watch};

// A missing field means a pre-v1 job. An explicit null must fail validation.
pub(super) fn read_snapshot<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Option<Value>, D::Error> {
    use serde::Deserialize;
    Value::deserialize(d).map(Some)
}

pub(super) fn default_id() -> String {
    "default".into()
}

pub(super) fn references(scene: Scene) -> &'static [&'static str] {
    match scene {
        Scene::Paroikia => &["artemis-jean-housen.jpg", "paroikia-olaf-tausch.jpg"],
        Scene::Coast => &["artemis-jean-housen.jpg"],
        Scene::Other => &[],
    }
}

async fn load(path: &Path) -> Result<Catalog, Error> {
    let mut data = Vec::new();
    tokio::fs::File::open(path)
        .await?
        .take(MAX_BYTES as u64 + 1)
        .read_to_end(&mut data)
        .await?;
    Ok(Catalog::parse(&data)?)
}

pub(crate) async fn check(path: &Path) -> Result<(), Error> {
    let catalog = if path == Path::new("--candidate-env") {
        Catalog::parse(std::env::var("SPROYT_PROFILE_CANDIDATE")?.as_bytes())?
    } else if path == Path::new("-") {
        use std::io::Read;
        let mut data = Vec::new();
        std::io::stdin()
            .take(MAX_BYTES as u64 + 1)
            .read_to_end(&mut data)?;
        Catalog::parse(&data)?
    } else {
        load(path).await?
    };
    println!("{}", catalog.inventory());
    Ok(())
}

#[derive(Clone, Default)]
pub(super) enum Source {
    // Readers land on every replica before any new fields are written.
    #[default]
    Legacy,
    Mounted {
        path: PathBuf,
        current: watch::Sender<Option<Arc<Catalog>>>,
    },
}

impl Source {
    pub(super) async fn from_env() -> Self {
        let Some(path) = std::env::var_os("SPROYT_IMAGE_PROFILES_FILE") else {
            return Self::Legacy;
        };
        let source = Self::mounted(path.into());
        source.reload().await;
        source
    }

    pub(super) fn mounted(path: PathBuf) -> Self {
        Self::Mounted {
            path,
            current: watch::Sender::new(None),
        }
    }

    pub(super) async fn reload(&self) {
        let Self::Mounted { path, current } = self else {
            return;
        };
        match load(path).await {
            Ok(catalog) => {
                let version = catalog.version();
                if current
                    .borrow()
                    .as_ref()
                    .is_none_or(|old| old.version() != version)
                {
                    current.send_replace(Some(Arc::new(catalog)));
                    tracing::info!(%version, "image profile catalog activated");
                }
            }
            Err(error) => {
                tracing::warn!(%error, "image profile reload rejected, retaining last valid catalog")
            }
        }
    }

    fn with_catalog<T>(
        &self,
        f: impl FnOnce(&Catalog) -> Result<T, AdmissionError>,
    ) -> Result<T, AdmissionError> {
        match self {
            Self::Legacy => f(&LEGACY),
            Self::Mounted { current, .. } => {
                let active = current
                    .borrow()
                    .clone()
                    .ok_or(AdmissionError::Unavailable)?;
                f(&active)
            }
        }
    }

    pub(super) fn resolve(
        &self,
        id: &str,
        expected: Option<&str>,
    ) -> Result<Option<Value>, AdmissionError> {
        self.with_catalog(|catalog| {
            let profile = catalog.get(id).map_err(|_| AdmissionError::Unknown)?;
            if expected.is_some_and(|hash| hash != profile.hash()) {
                return Err(AdmissionError::Changed);
            }
            Ok(matches!(self, Self::Mounted { .. }).then(|| profile.snapshot()))
        })
    }
}

#[derive(Debug, thiserror::Error)]
pub(crate) enum AdmissionError {
    #[error("Biletprofilane er mellombels utilgjengelege.")]
    Unavailable,
    #[error("Ukjend biletprofil. Skriv /imagegen cfg list for å sjå vala.")]
    Unknown,
    #[error("Biletprofilen er endra. Kontroller profilen og prøv igjen.")]
    Changed,
}

impl ImageGeneration {
    pub(crate) fn profile_status(&self) -> Value {
        let version = self.profiles.with_catalog(|c| Ok(c.version())).ok();
        json!({"reader":"imagegen-profile/v1","mounted":matches!(self.profiles,Source::Mounted{..}),"version":version})
    }

    pub(crate) fn catalog(&self) -> Result<Value, AdmissionError> {
        self.profiles.with_catalog(|c| Ok(c.public_view()))
    }
}

impl Job {
    pub(super) fn resolved_profile(&self) -> Result<Profile, &'static str> {
        match &self.profile_snapshot {
            Some(snapshot) => Profile::restore(&self.profile, snapshot),
            None => LEGACY.get(&self.profile).cloned(),
        }
    }

    pub(super) fn profile_view(&self) -> Value {
        match self.resolved_profile() {
            Ok(p) => json!({"settings":p.settings(),"profile_hash":p.hash()}),
            Err(_) => json!({"settings":"Ukjend profilversjon","profile_hash":null}),
        }
    }
}
