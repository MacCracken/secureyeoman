//! Invisible text watermarks: who a text was handed to, when, and as what.
//! The encodings are those of the TS `WatermarkEngine`, so texts marked by it
//! can still be read.

use serde::{Deserialize, Serialize};

/// What a watermark says. The one-letter names are its encoded form.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct Payload {
    #[serde(rename = "t")]
    pub tenant_id: String,
    #[serde(rename = "u")]
    pub user_id: String,
    #[serde(rename = "c")]
    pub content_id: String,
    /// Unix ms.
    #[serde(rename = "s")]
    pub timestamp: i64,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Algorithm {
    /// Zero-width characters after the first word.
    #[default]
    UnicodeSteganography,
    /// A space at the end of a line is a one.
    Whitespace,
    /// Latin letters replaced by the Cyrillic ones that look the same.
    Homoglyph,
}

impl Algorithm {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::UnicodeSteganography => "unicode-steganography",
            Self::Whitespace => "whitespace",
            Self::Homoglyph => "homoglyph",
        }
    }
}

const ZERO: char = '\u{200B}';
const ONE: char = '\u{200C}';
const MARKER: char = '\u{200D}';

/// Latin letters and their Cyrillic lookalikes.
const LOOKALIKES: &[(char, char)] = &[
    ('a', '\u{0430}'),
    ('e', '\u{0435}'),
    ('o', '\u{043E}'),
    ('p', '\u{0440}'),
    ('c', '\u{0441}'),
    ('x', '\u{0445}'),
    ('A', '\u{0410}'),
    ('E', '\u{0415}'),
    ('O', '\u{041E}'),
    ('P', '\u{0420}'),
    ('C', '\u{0421}'),
    ('X', '\u{0425}'),
];

/// How many bits say how long a homoglyph mark is.
const LENGTH_BITS: usize = 16;

fn bits_of(bytes: &[u8]) -> impl Iterator<Item = bool> + '_ {
    bytes
        .iter()
        .flat_map(|byte| (0..8).rev().map(move |bit| byte >> bit & 1 == 1))
}

/// The payload `bits` spell; a last incomplete byte is left out.
fn payload_of(bits: &[bool]) -> Option<Payload> {
    let bytes: Vec<u8> = bits
        .as_chunks::<8>()
        .0
        .iter()
        .map(|byte| byte.iter().fold(0, |acc, &bit| acc << 1 | u8::from(bit)))
        .collect();
    serde_json::from_slice(&bytes).ok()
}

/// `text` with `payload` hidden in it; `None` when the algorithm finds no room
/// for it there.
pub fn embed(text: &str, payload: &Payload, algorithm: Algorithm) -> Option<String> {
    let json = serde_json::to_vec(payload).ok()?;
    match algorithm {
        Algorithm::UnicodeSteganography => {
            let mut mark = String::from(MARKER);
            mark.extend(bits_of(&json).map(|bit| if bit { ONE } else { ZERO }));
            mark.push(MARKER);
            let at = text.find(char::is_whitespace).unwrap_or(text.len());
            let (first, rest) = text.split_at(at);
            Some(format!("{first}{mark}{rest}"))
        }
        Algorithm::Whitespace => {
            let mut lines = text.split('\n');
            let mut marked: Vec<String> = bits_of(&json)
                .map(|bit| {
                    let line = lines.next().unwrap_or("").trim_end_matches(' ');
                    format!("{line}{}", if bit { " " } else { "" })
                })
                .collect();
            // A space further down would be read as part of the mark.
            marked.extend(lines.map(|line| line.trim_end_matches(' ').to_owned()));
            Some(marked.join("\n"))
        }
        // Letters that are Cyrillic already would be read as part of the mark.
        Algorithm::Homoglyph if detect(text, algorithm) => None,
        Algorithm::Homoglyph => {
            let length = u16::try_from(json.len() * 8).ok()?.to_be_bytes();
            let mut bits = bits_of(&length).chain(bits_of(&json)).peekable();
            let marked = text
                .chars()
                .map(|ch| {
                    let lookalike = LOOKALIKES.iter().find(|(latin, _)| *latin == ch);
                    match lookalike {
                        Some((_, cyrillic)) if bits.next() == Some(true) => *cyrillic,
                        _ => ch,
                    }
                })
                .collect();
            bits.peek().is_none().then_some(marked)
        }
    }
}

/// The payload hidden in `text`, if any.
pub fn extract(text: &str, algorithm: Algorithm) -> Option<Payload> {
    match algorithm {
        // Emoji are joined with the same character as marks are delimited with.
        Algorithm::UnicodeSteganography => text.split(MARKER).find_map(|mark| {
            let bits: Vec<bool> = mark
                .chars()
                .filter_map(|ch| match ch {
                    ZERO => Some(false),
                    ONE => Some(true),
                    _ => None,
                })
                .collect();
            payload_of(&bits)
        }),
        Algorithm::Whitespace => {
            let mut bits: Vec<bool> = text.split('\n').map(|line| line.ends_with(' ')).collect();
            // The lines after the mark read as zeros, as does the end of its
            // last byte.
            let end = bits.iter().rposition(|&bit| bit)? + 1;
            bits.truncate(end);
            bits.resize(end.next_multiple_of(8), false);
            payload_of(&bits)
        }
        Algorithm::Homoglyph => {
            let bits: Vec<bool> = text
                .chars()
                .filter_map(|ch| {
                    LOOKALIKES.iter().find_map(|&(latin, cyrillic)| {
                        (ch == latin || ch == cyrillic).then_some(ch == cyrillic)
                    })
                })
                .collect();
            let (length, rest) = bits.split_at_checked(LENGTH_BITS)?;
            let length = length
                .iter()
                .fold(0, |acc, &bit| acc << 1 | usize::from(bit));
            payload_of(rest.get(..length)?)
        }
    }
}

/// Whether `text` looks watermarked. For [`Algorithm::Whitespace`] and
/// [`Algorithm::Homoglyph`] that is a guess: other texts have spaces at the
/// end of lines, or Cyrillic letters.
pub fn detect(text: &str, algorithm: Algorithm) -> bool {
    match algorithm {
        Algorithm::UnicodeSteganography => text.contains(MARKER) && text.contains([ZERO, ONE]),
        Algorithm::Whitespace => {
            text.split('\n').nth(7).is_some()
                && text.split('\n').filter(|line| line.ends_with(' ')).count() >= 3
        }
        Algorithm::Homoglyph => text
            .chars()
            .any(|ch| LOOKALIKES.iter().any(|&(_, cyrillic)| ch == cyrillic)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ALL: [Algorithm; 3] = [
        Algorithm::UnicodeSteganography,
        Algorithm::Whitespace,
        Algorithm::Homoglyph,
    ];

    fn payload() -> Payload {
        Payload {
            tenant_id: "default".into(),
            user_id: "zoë".into(),
            content_id: "doc-1".into(),
            timestamp: 1_767_225_600_000,
        }
    }

    #[test]
    fn what_is_embedded_can_be_read_back() {
        let text = "The Example company expects a peaceful, cooperative approach.\n".repeat(40);
        for algorithm in ALL {
            assert!(!detect(&text, algorithm), "{algorithm:?}");
            assert_eq!(extract(&text, algorithm), None, "{algorithm:?}");
            let marked = embed(&text, &payload(), algorithm).unwrap();
            assert!(detect(&marked, algorithm), "{algorithm:?}");
            assert_eq!(
                extract(&marked, algorithm),
                Some(payload()),
                "{algorithm:?}"
            );
            assert_eq!(
                serde_json::to_value(algorithm).unwrap(),
                algorithm.as_str(),
                "stored as it is sent"
            );
        }
    }

    #[test]
    fn the_visible_text_stays_the_same() {
        let marked = embed("Hello there", &payload(), Algorithm::UnicodeSteganography).unwrap();
        let visible: String = marked
            .chars()
            .filter(|ch| ![ZERO, ONE, MARKER].contains(ch))
            .collect();
        assert_eq!(visible, "Hello there");
        assert!(marked.starts_with(&format!("Hello{MARKER}")));
    }

    /// The TS engine marked these all the same, and nothing could read it.
    #[test]
    fn a_text_without_room_for_the_mark_is_refused() {
        let cyrillic = "\u{0430} peaceful, cooperative approach. ".repeat(60);
        for text in ["Too short", &cyrillic] {
            assert_eq!(embed(text, &payload(), Algorithm::Homoglyph), None);
        }
    }

    #[test]
    fn what_is_in_the_text_does_not_hide_the_mark() {
        let trailing = "word \n".repeat(900);
        for (text, algorithm) in [
            ("👩\u{200D}💻 at work", Algorithm::UnicodeSteganography),
            (&trailing, Algorithm::Whitespace),
        ] {
            let marked = embed(text, &payload(), algorithm).unwrap();
            assert_eq!(
                extract(&marked, algorithm),
                Some(payload()),
                "{algorithm:?}"
            );
        }
    }

    /// Marked by the TS `WatermarkEngine` with
    /// `{ tenantId: 't', userId: 'u', contentId: 'c', timestamp: 1 }`.
    #[test]
    fn a_mark_of_the_ts_engine_is_read() {
        let bits: String = r#"{"t":"t","u":"u","c":"c","s":1}"#
            .bytes()
            .map(|byte| format!("{byte:08b}"))
            .collect();
        let mark = bits.replace('0', "\u{200B}").replace('1', "\u{200C}");
        let text = format!("Hi\u{200D}{mark}\u{200D} there");
        let read = extract(&text, Algorithm::UnicodeSteganography).unwrap();
        assert_eq!((read.user_id.as_str(), read.timestamp), ("u", 1));
        let ours = embed("Hi there", &read, Algorithm::UnicodeSteganography);
        assert_eq!(ours.as_deref(), Some(text.as_str()));
    }
}
