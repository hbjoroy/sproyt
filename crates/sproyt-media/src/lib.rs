//! Media upload and preview queue v1. No HTTP or application dependency.
use sqlx::{PgPool, SqlitePool};

pub const CHUNK_BYTES: usize = 1024 * 1024;
pub const PREVIEW_MAX_BYTES: usize = 4 * CHUNK_BYTES;
pub const QUEUE_VERSION: &str = "media-preview/v1";

#[derive(Clone)]
pub enum Store {
    Postgres(PgPool),
    Sqlite(SqlitePool),
}

#[derive(Debug, thiserror::Error)]
pub enum UploadError {
    #[error("upload not found or expired")]
    NotFound,
    #[error("upload conflicts with stored state")]
    Conflict,
    #[error("media storage budget is full")]
    Quota,
    #[error("invalid upload")]
    Invalid,
    #[error("unsupported media type")]
    Unsupported,
    #[error("media storage unavailable")]
    Storage(#[source] sqlx::Error),
}

impl UploadError {
    pub fn from_storage(error: sqlx::Error) -> Self {
        match &error {
            sqlx::Error::Database(db) if db.message() == "SPROYT_MEDIA_QUOTA" => Self::Quota,
            sqlx::Error::Database(db) if db.message() == "SPROYT_MEDIA_IMMUTABLE" => Self::Conflict,
            _ => Self::Storage(error),
        }
    }
}

pub fn sql(query: &str, pg: bool) -> String {
    let mut output = String::new();
    let mut rest = query;
    let mut index = 0;
    while let Some(at) = rest.find('?') {
        output.push_str(&rest[..at]);
        index += 1;
        rest = &rest[at + 1..];
        let marker = if rest.starts_with("uuid") {
            rest = &rest[4..];
            Some("uuid")
        } else if rest.starts_with("json") {
            rest = &rest[4..];
            Some("jsonb")
        } else {
            None
        };
        if pg {
            let parameter = format!("${index}");
            if let Some(kind) = marker {
                output.push_str(&format!("cast({parameter} as {kind})"));
            } else {
                output.push_str(&parameter);
            }
        } else {
            output.push('?');
        }
    }
    output.push_str(rest);
    output
}

// Both adapters execute the same state transitions; SQL parameter types are
// explicit casts, and SQLite obtains a write lock before read/modify/write.
#[macro_export]
macro_rules! with_store {
    ($self:expr, |$pool:ident, $pg:ident| $body:block) => {
        match &$self.store {
            $crate::Store::Postgres($pool) => {
                let $pg = true;
                $body
            }
            $crate::Store::Sqlite($pool) => {
                let $pg = false;
                $body
            }
        }
    };
}

#[macro_export]
macro_rules! write_transaction {
    ($pool:expr, $pg:expr) => {{
        let mut tx = $pool
            .begin()
            .await
            .map_err($crate::UploadError::from_storage)?;
        if !$pg {
            sqlx::query("update media_upload_budget set revision=revision where id=1")
                .execute(&mut *tx)
                .await
                .map_err($crate::UploadError::from_storage)?;
        }
        tx
    }};
}

pub fn detected_media_type(content: &[u8], declared: &str) -> Option<String> {
    let detected = if content.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if content.starts_with(&[0xff, 0xd8, 0xff]) {
        Some("image/jpeg")
    } else if content.starts_with(b"GIF87a") || content.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if content.starts_with(b"RIFF") && content.get(8..12) == Some(b"WEBP") {
        Some("image/webp")
    } else if content.get(4..8) == Some(b"ftyp") {
        match content.get(8..12) {
            Some(b"heic" | b"heix" | b"hevc" | b"hevx" | b"mif1" | b"msf1") => Some("image/heic"),
            Some(b"avif" | b"avis") => Some("image/avif"),
            Some(b"qt  ") => Some("video/quicktime"),
            _ => Some("video/mp4"),
        }
    } else if content.starts_with(&[0x1a, 0x45, 0xdf, 0xa3]) {
        Some(if declared == "video/webm" {
            "video/webm"
        } else {
            "video/x-matroska"
        })
    } else if content.starts_with(b"%PDF-")
        && content.get(5).is_some_and(u8::is_ascii_digit)
        && content.get(6) == Some(&b'.')
        && content.get(7).is_some_and(u8::is_ascii_digit)
    {
        Some("application/pdf")
    } else if content.starts_with(b"PK\x03\x04") || content.starts_with(b"PK\x05\x06") {
        Some("application/zip")
    } else if matches!(declared, "text/plain" | "text/csv") {
        // Full UTF-8/control-character validation is streamed by MediaStore;
        // never guess text from an octet-stream or accept uploaded HTML/SVG.
        Some(declared)
    } else {
        None
    };
    detected.map(str::to_owned)
}

#[cfg(feature = "consumer")]
pub mod preview;
