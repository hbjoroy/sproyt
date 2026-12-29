//! Ranks an account's emojis by how often and how recently they are used.

use chrono::{DateTime, SubsecRound, Utc};

use super::EmojiUse;

/// What one use is worth on the day it happens.
const POINTS_PER_USE: i64 = 1000;
/// A use counts half as much after two weeks.
const HALF_LIFE_SECONDS: f64 = 14.0 * 24.0 * 60.0 * 60.0;
/// Enough for a full "most used" page; older favourites give way.
pub const EMOJI_USE_MAX: usize = 64;

fn points_at(item: &EmojiUse, now: DateTime<Utc>) -> f64 {
    // A clock that has moved backwards must not inflate old uses.
    let age = (now - item.used_at).num_milliseconds().max(0) as f64 / 1000.0;
    item.points as f64 * 0.5_f64.powf(age / HALF_LIFE_SECONDS)
}

/// Most used first. The order of two unused emojis never changes with time.
pub fn rank_emoji_use(items: &mut [EmojiUse], now: DateTime<Utc>) {
    items.sort_by(|left, right| {
        points_at(right, now)
            .total_cmp(&points_at(left, now))
            .then_with(|| left.emoji.cmp(&right.emoji))
    });
}

/// Count one use, and return the emojis that no longer fit.
pub fn count_emoji_use(
    items: &mut Vec<EmojiUse>,
    emoji: String,
    now: DateTime<Utc>,
) -> Vec<EmojiUse> {
    // PostgreSQL keeps microseconds; every backend must return the same instant.
    let now = now.trunc_subsecs(3);
    let earlier = items
        .iter()
        .position(|item| item.emoji == emoji)
        .map(|index| items.swap_remove(index));
    let kept = earlier.map_or(0, |item| points_at(&item, now).round() as i64);
    items.push(EmojiUse {
        emoji,
        points: kept + POINTS_PER_USE,
        used_at: now,
    });
    rank_emoji_use(items, now);
    items.split_off(items.len().min(EMOJI_USE_MAX))
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Duration;

    #[test]
    fn frequent_and_recent_emojis_rank_first_and_old_habits_fade() {
        let start = "2026-01-01T12:00:00Z".parse::<DateTime<Utc>>().unwrap();
        let mut items = Vec::new();
        for day in 0..4 {
            count_emoji_use(&mut items, "🔥".into(), start + Duration::days(day));
        }
        count_emoji_use(&mut items, "🎉".into(), start + Duration::days(4));
        assert_eq!(items[0].emoji, "🔥");
        assert_eq!(items[1].points, POINTS_PER_USE);

        // Two months later one fresh use beats four old ones.
        let later = start + Duration::days(60);
        count_emoji_use(&mut items, "🎉".into(), later);
        assert_eq!(items[0].emoji, "🎉");
        assert!((1060..1070).contains(&items[0].points), "{items:?}");

        // A clock set back neither loses nor inflates what was counted.
        count_emoji_use(&mut items, "🎉".into(), later - Duration::days(30));
        assert!((2060..2070).contains(&items[0].points), "{items:?}");
    }

    #[test]
    fn a_new_emoji_always_fits_and_the_weakest_gives_way() {
        let start = "2026-01-01T12:00:00Z".parse::<DateTime<Utc>>().unwrap();
        let mut items = Vec::new();
        for index in 0..EMOJI_USE_MAX as u32 {
            let emoji = char::from_u32(0x1f400 + index).unwrap().to_string();
            assert!(
                count_emoji_use(&mut items, emoji, start + Duration::hours(index.into()))
                    .is_empty()
            );
        }
        let dropped = count_emoji_use(&mut items, "🔥".into(), start + Duration::days(9));
        assert_eq!(items.len(), EMOJI_USE_MAX);
        assert_eq!(items[0].emoji, "🔥");
        assert_eq!(dropped.len(), 1);
        assert_eq!(dropped[0].emoji, "\u{1f400}");
    }
}
