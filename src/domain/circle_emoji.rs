//! Emojis a circle has made for itself.

use chrono::{DateTime, Utc};
use unicode_normalization::UnicodeNormalization;
use uuid::Uuid;

use super::{CircleId, UserId};

/// Enough for a circle's own set, and small enough to send as one list.
pub const CIRCLE_EMOJI_MAX: usize = 100;
/// Every conversation fetches the shared ones as well, so they have a limit of their own.
pub const SHARED_EMOJI_MAX: usize = 100;

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CircleEmoji {
    pub id: Uuid,
    pub circle_id: CircleId,
    pub name: String,
    /// Extra words the picker finds it by.
    pub words: String,
    /// Always rebuilt by `crate::emoji_svg`.
    pub svg: String,
    /// Usable in every circle, in Felles and in direct messages.
    pub shared: bool,
    pub created_by: Option<UserId>,
    pub created_by_name: Option<String>,
    pub created_at: DateTime<Utc>,
}

#[derive(Clone, Debug)]
pub struct CreateCircleEmoji {
    pub actor: UserId,
    pub circle_id: CircleId,
    pub name: String,
    pub words: String,
    pub svg: String,
    pub shared: bool,
}

impl CreateCircleEmoji {
    /// The only way in: the name is one everybody can type, and the drawing is the
    /// server's own. An error is written for the person who made it.
    pub fn checked(
        actor: UserId,
        circle_id: CircleId,
        name: &str,
        words: &str,
        svg: &str,
        shared: bool,
    ) -> Result<Self, &'static str> {
        let name = name.trim().nfc().collect::<String>();
        if !valid_circle_emoji_name(&name) {
            return Err(
                "Namnet må ha 2–24 små bokstavar eller tal, begynne med ein bokstav og ikkje ha mellomrom.",
            );
        }
        let words = words
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .nfc()
            .collect::<String>();
        if words.chars().count() > 80 || words.chars().any(char::is_control) {
            return Err("Søkjeorda kan ha høgst 80 teikn.");
        }
        let svg = crate::emoji_svg::rebuild(svg).map_err(|refused| {
            tracing::info!(%refused, "emoji drawing was refused");
            "Teikninga har noko vi ikkje kan bruke i ein emoji. Lag henne på nytt."
        })?;
        Ok(Self {
            actor,
            circle_id,
            name,
            words,
            svg,
            shared,
        })
    }
}

/// One created emoji in its author's own export.
pub fn exported_circle_emoji(item: &CircleEmoji) -> serde_json::Value {
    serde_json::json!({
        "circle_id": item.circle_id,
        "name": item.name,
        "words": item.words,
        "svg": item.svg,
        "shared": item.shared,
        "created_at": item.created_at,
    })
}

/// Two to 24 lower-case letters, digits, `_` and `-`, starting with a letter. A
/// time such as `10:30:45` can never be mistaken for one.
pub fn valid_circle_emoji_name(name: &str) -> bool {
    (2..=24).contains(&name.chars().count())
        // `:name:` shares the 32 bytes of every other reaction.
        && name.len() <= 30
        && name.starts_with(char::is_alphabetic)
        && name.chars().all(|character| {
            matches!(character, '_' | '-')
                || (character.is_alphanumeric() && character.to_lowercase().eq([character]))
        })
}

/// The name in a `:name:` token.
pub fn circle_emoji_name(token: &str) -> Option<&str> {
    token
        .strip_prefix(':')?
        .strip_suffix(':')
        .filter(|name| valid_circle_emoji_name(name))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_are_short_lower_case_and_never_look_like_a_time() {
        for token in [":båten:", ":sproyt-logo:", ":ok_2:", ":καφές:"] {
            assert!(circle_emoji_name(token).is_some(), "{token}");
        }
        for token in [
            "båten",
            ":b:",
            "::",
            ":",
            ":30:",
            ":Båten:",
            ":to ord:",
            ":a:b:",
            ":<b>:",
            // Too long in bytes even though the letters fit.
            ":καφέςκαφέςκαφέςα:",
            ":abcdefghijklmnopqrstuvwxy:",
            // A decomposed letter is another name than the composed one.
            ":ba\u{30a}ten:",
        ] {
            assert!(circle_emoji_name(token).is_none(), "{token}");
        }
    }

    #[test]
    fn a_new_emoji_is_normalised_and_redrawn_before_it_is_stored() {
        let make = |name: &str, words: &str, svg: &str| {
            CreateCircleEmoji::checked(
                UserId::named("maker"),
                CircleId::from_uuid(Uuid::nil()),
                name,
                words,
                svg,
                false,
            )
        };
        let svg = r##"<svg viewBox="0 0 64 64" id="a"><path fill="#000" d="M0 0h9v9z"/></svg>"##;
        let made = make(" ba\u{30a}ten ", "  sjø \n ferje ", svg).unwrap();
        assert_eq!(made.name, "båten");
        assert_eq!(made.words, "sjø ferje");
        assert!(made.svg.contains(r#"width="64" height="64""#) && !made.svg.contains("id="));
        assert!(make("Båten", "", svg).is_err());
        assert!(make("båten", &"å".repeat(81), svg).is_err());
        assert!(make("båten", "", "<svg><script/></svg>").is_err());
    }
}
