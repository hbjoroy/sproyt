//! Who a message addresses. The composer reads a draft the same way in `frontend/src/mentions.ts`,
//! and both answer to the cases in `frontend/tests/fixtures/mentions.json`.
use std::collections::HashSet;

fn in_handle(character: char) -> bool {
    character.is_alphanumeric() || matches!(character, '_' | '-' | '.')
}

/// Whether the `@` belongs to what stands before it: an address, a path or a piece of code.
fn joined(before: &str) -> bool {
    before.contains("://")
        || match before.chars().next_back() {
            Some('@' | '`') => true,
            Some('/') => !before.contains('@'),
            // "_@kari_" is emphasis, "ola_@kari" is one word.
            Some('_' | '-' | '.') => before.chars().any(char::is_alphanumeric),
            Some(character) => character.is_alphanumeric(),
            None => false,
        }
}

/// The handles a text names, in lower case. Punctuation around a name is not part of it.
pub(crate) fn mentioned_handles(body: &str) -> HashSet<String> {
    let mut handles = HashSet::new();
    for word in body.split_whitespace() {
        // A user name from outside can hold characters its handle left out, such as another "@".
        if let Some(name) = word.strip_prefix('@') {
            handles.insert(
                name.chars()
                    .filter(|character| in_handle(*character))
                    .collect::<String>()
                    .to_lowercase(),
            );
        }
        for (start, _) in word.match_indices('@') {
            let tail = &word[start + 1..];
            let end = tail
                .find(|character| !in_handle(character))
                .unwrap_or(tail.len());
            if joined(&word[..start]) || tail[end..].starts_with('@') {
                continue;
            }
            // A handle can itself end in one of these, so a closing full stop leaves both readings.
            let mut handle = &tail[..end];
            handles.insert(handle.to_lowercase());
            while let Some(shorter) = handle.strip_suffix(['.', '-', '_']) {
                handle = shorter;
                handles.insert(handle.to_lowercase());
            }
        }
    }
    handles.remove("");
    handles
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_name_is_found_whatever_punctuation_surrounds_it() {
        let cases: Vec<(String, Vec<String>)> =
            serde_json::from_str(include_str!("../../frontend/tests/fixtures/mentions.json"))
                .unwrap();
        assert!(cases.len() > 20);
        for (body, expected) in cases {
            let found = mentioned_handles(&body);
            for handle in ["rolf", "rolf.berg", "kari-2", "åse", "olaeksempel.no"] {
                assert_eq!(
                    found.contains(handle),
                    expected.iter().any(|item| item == handle),
                    "{handle} in {body:?}: {found:?}"
                );
            }
        }
    }
}
