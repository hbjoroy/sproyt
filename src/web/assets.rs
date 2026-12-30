use axum::{
    extract::Path,
    http::{
        HeaderName, HeaderValue,
        header::{CACHE_CONTROL, CONTENT_TYPE},
    },
    response::{Html, IntoResponse},
};
use sha2::{Digest, Sha256};

pub(crate) const BUILD_REVISION: &str = match option_env!("SPROYT_BUILD_REVISION") {
    Some(revision) => revision,
    None => "unknown",
};
pub(crate) const PWA_MANIFEST: &str = include_str!("../../assets/manifest.webmanifest");
pub(crate) const APP_BUNDLE: &str = include_str!(concat!(env!("OUT_DIR"), "/app.js"));
pub(crate) const CLIENT_CORE_WASM: &[u8] =
    include_bytes!(concat!(env!("OUT_DIR"), "/client-core.wasm"));
#[cfg(test)]
pub(crate) const APP_SOURCE: &str = include_str!("../../frontend/src/app.ts");
#[cfg(test)]
pub(crate) const CONNECTION_SOURCE: &str = include_str!("../../frontend/src/connection.ts");
#[cfg(test)]
pub(crate) const SESSION_SOURCE: &str = include_str!("../../frontend/src/session.ts");
#[cfg(test)]
pub(crate) const NAVIGATION_SOURCE: &str = include_str!("../../frontend/src/navigation.ts");
// Compatibility endpoint for already-open pages during the app bundle rollout.
pub(crate) const CLIENT_STORE: &str = include_str!(concat!(env!("OUT_DIR"), "/client-store.js"));
pub(crate) const SERVICE_WORKER: &str = include_str!("../../assets/service-worker.js");
pub(crate) const SHARE_INBOX: &str = include_str!("../../assets/share-inbox.js");
pub(crate) const OFFLINE_HTML: &str = include_str!("../../assets/offline.html");
pub(crate) const INDEX_HTML: &str = include_str!("../../assets/index.html");
pub(crate) const FLAG_FONT: &[u8] = include_bytes!("../../assets/fonts/flags-v1.woff2");
pub(crate) const WAVE_LOGO_192: &[u8] = include_bytes!("../../assets/sproyt-wave-icon-192.png");
pub(crate) const WAVE_LOGO_512: &[u8] = include_bytes!("../../assets/sproyt-wave-icon-512.png");

pub(crate) async fn pwa_manifest() -> axum::response::Response {
    (
        [
            (CONTENT_TYPE, "application/manifest+json"),
            (CACHE_CONTROL, "public, max-age=3600"),
        ],
        PWA_MANIFEST,
    )
        .into_response()
}

pub(crate) fn asset_fingerprint(build_revision: &str, asset: &[u8]) -> String {
    let revision_is_safe = (7..=64).contains(&build_revision.len())
        && build_revision
            .bytes()
            .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'));
    if revision_is_safe {
        return build_revision.to_owned();
    }
    hex::encode(Sha256::digest(asset))
}

pub(crate) fn client_store_fingerprint(build_revision: &str, client_store: &[u8]) -> String {
    asset_fingerprint(build_revision, client_store)
}

pub(crate) fn app_bundle_fingerprint(build_revision: &str, app_bundle: &[u8]) -> String {
    asset_fingerprint(build_revision, app_bundle)
}

pub(crate) fn client_core_fingerprint(build_revision: &str, client_core: &[u8]) -> String {
    asset_fingerprint(build_revision, client_core)
}

pub(crate) async fn client_store_legacy() -> axum::response::Response {
    (
        [
            (CONTENT_TYPE, "text/javascript; charset=utf-8"),
            (CACHE_CONTROL, "no-cache"),
        ],
        CLIENT_STORE,
    )
        .into_response()
}

pub(crate) async fn client_store(Path(fingerprint): Path<String>) -> axum::response::Response {
    if fingerprint != client_store_fingerprint(BUILD_REVISION, CLIENT_STORE.as_bytes()) {
        return axum::http::StatusCode::NOT_FOUND.into_response();
    }
    (
        [
            (CONTENT_TYPE, "text/javascript; charset=utf-8"),
            (CACHE_CONTROL, "public, max-age=31536000, immutable"),
        ],
        CLIENT_STORE,
    )
        .into_response()
}

pub(crate) async fn app_bundle(Path(fingerprint): Path<String>) -> axum::response::Response {
    if fingerprint != app_bundle_fingerprint(BUILD_REVISION, APP_BUNDLE.as_bytes()) {
        return axum::http::StatusCode::NOT_FOUND.into_response();
    }
    (
        [
            (CONTENT_TYPE, "text/javascript; charset=utf-8"),
            (CACHE_CONTROL, "public, max-age=31536000, immutable"),
        ],
        APP_BUNDLE,
    )
        .into_response()
}

pub(crate) async fn client_core_wasm(Path(fingerprint): Path<String>) -> axum::response::Response {
    if fingerprint != client_core_fingerprint(BUILD_REVISION, CLIENT_CORE_WASM) {
        return axum::http::StatusCode::NOT_FOUND.into_response();
    }
    (
        [
            (CONTENT_TYPE, "application/wasm"),
            (CACHE_CONTROL, "public, max-age=31536000, immutable"),
        ],
        CLIENT_CORE_WASM,
    )
        .into_response()
}

pub(crate) async fn service_worker() -> axum::response::Response {
    (
        [
            (CONTENT_TYPE, "text/javascript; charset=utf-8"),
            (CACHE_CONTROL, "no-cache"),
            (HeaderName::from_static("service-worker-allowed"), "/"),
            (
                HeaderName::from_static("content-security-policy"),
                "default-src 'none'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
            ),
        ],
        format!("{SHARE_INBOX}\n{SERVICE_WORKER}"),
    )
        .into_response()
}

pub(crate) async fn offline_page() -> axum::response::Response {
    let mut response = Html(OFFLINE_HTML).into_response();
    response.headers_mut().insert(
        HeaderName::from_static("content-security-policy"),
        HeaderValue::from_static("default-src 'self'; img-src 'self'; style-src 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"),
    );
    response
}

pub(crate) async fn wave_logo_192() -> axum::response::Response {
    static_asset("image/png", WAVE_LOGO_192)
}

pub(crate) async fn wave_logo_512() -> axum::response::Response {
    static_asset("image/png", WAVE_LOGO_512)
}

fn static_asset(content_type: &'static str, content: &'static [u8]) -> axum::response::Response {
    (
        [
            (CONTENT_TYPE, content_type),
            (CACHE_CONTROL, "public, max-age=604800, immutable"),
        ],
        content,
    )
        .into_response()
}

/// Country flags for systems whose own emoji font has none. See frontend/src/ui/flag-font.ts.
pub(crate) async fn flag_font() -> axum::response::Response {
    (
        [
            (CONTENT_TYPE, "font/woff2"),
            (CACHE_CONTROL, "public, max-age=31536000, immutable"),
        ],
        FLAG_FONT,
    )
        .into_response()
}

/// Versioned local sprites; no uploaded/user-supplied path is ever opened.
pub(crate) async fn dice_sprite(Path(file): Path<String>) -> axum::response::Response {
    let bytes: &[u8] = match file.as_str() {
        "1-a.png" => include_bytes!("../../assets/dice/1-a.png"),
        "1-b.png" => include_bytes!("../../assets/dice/1-b.png"),
        "2-a.png" => include_bytes!("../../assets/dice/2-a.png"),
        "2-b.png" => include_bytes!("../../assets/dice/2-b.png"),
        "3-a.png" => include_bytes!("../../assets/dice/3-a.png"),
        "3-b.png" => include_bytes!("../../assets/dice/3-b.png"),
        "4-a.png" => include_bytes!("../../assets/dice/4-a.png"),
        "4-b.png" => include_bytes!("../../assets/dice/4-b.png"),
        "5-a.png" => include_bytes!("../../assets/dice/5-a.png"),
        "5-b.png" => include_bytes!("../../assets/dice/5-b.png"),
        "6-a.png" => include_bytes!("../../assets/dice/6-a.png"),
        "6-b.png" => include_bytes!("../../assets/dice/6-b.png"),
        _ => return axum::http::StatusCode::NOT_FOUND.into_response(),
    };
    (
        [
            (CONTENT_TYPE, "image/png"),
            (CACHE_CONTROL, "public, max-age=31536000, immutable"),
        ],
        bytes,
    )
        .into_response()
}

#[tokio::test]
async fn dice_sprites_are_versioned_transparent_pngs_and_unknown_paths_are_rejected() {
    for face in 1..=6 {
        for variant in ['a', 'b'] {
            let response = dice_sprite(Path(format!("{face}-{variant}.png"))).await;
            assert_eq!(response.status(), axum::http::StatusCode::OK);
            assert_eq!(response.headers()[CONTENT_TYPE], "image/png");
            assert!(
                response.headers()[CACHE_CONTROL]
                    .to_str()
                    .unwrap()
                    .contains("immutable")
            );
            let bytes = axum::body::to_bytes(response.into_body(), 256 * 1024)
                .await
                .unwrap();
            let image = image::load_from_memory(&bytes).unwrap().to_rgba8();
            assert_eq!(image.dimensions(), (256, 256));
            assert_eq!(image.get_pixel(0, 0)[3], 0);
            assert!(image.get_pixel(128, 128)[3] > 0);
        }
    }
    assert_eq!(
        dice_sprite(Path("../secret".into())).await.status(),
        axum::http::StatusCode::NOT_FOUND
    );
}

#[tokio::test]
async fn the_flag_font_is_a_small_cached_woff2() {
    let response = flag_font().await;
    assert_eq!(response.headers()[CONTENT_TYPE], "font/woff2");
    assert!(
        response.headers()[CACHE_CONTROL]
            .to_str()
            .unwrap()
            .contains("immutable")
    );
    let bytes = axum::body::to_bytes(response.into_body(), 100 * 1024)
        .await
        .unwrap();
    assert_eq!(&bytes[..4], b"wOF2");
}

#[cfg(test)]
mod fingerprint_compatibility_tests {
    use super::asset_fingerprint;

    #[test]
    fn sha256_fingerprint_keeps_leading_zeros_and_lowercase_wire_format() {
        // Independent fixed SHA-256 vector whose first output byte is zero.
        assert_eq!(
            asset_fingerprint("unknown", b"286"),
            "00328ce57bbc14b33bd6695bc8eb32cdf2fb5f3a7d89ec14a42825e15d39df60"
        );
        assert_eq!(asset_fingerprint("abcdef123456", b"286"), "abcdef123456");
    }
}
