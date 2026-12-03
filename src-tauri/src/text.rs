//! Text encodings: recognising a file's encoding when it is read, and writing the same
//! encoding back when it is saved.

use encoding_rs::{EncoderResult, Encoding, REPLACEMENT, UTF_16BE, UTF_16LE, UTF_8};

/// Text read from bytes, with what it takes to write it back unchanged.
#[derive(Debug, PartialEq, Eq)]
pub struct Decoded {
    pub text: String,
    pub encoding: &'static Encoding,
    /// Whether the bytes began with a byte order mark, which `text` leaves out.
    pub bom: bool,
}

/// The encoding with this name, as `Encoding::name` gives it or as a label.
pub fn named(name: &str) -> Result<&'static Encoding, String> {
    Encoding::for_label(name.as_bytes())
        .filter(|encoding| *encoding != REPLACEMENT)
        .ok_or_else(|| {
            tr!(
                format!("不支持“{name}”编码"),
                format!("The \"{name}\" encoding isn't supported")
            )
        })
}

/// Reads `bytes` as text. `chosen` names the encoding outright; otherwise it is recognised
/// from a byte order mark, as UTF-8, as `like` (the encoding of a related copy), or by
/// guessing. `None` means binary data, or bytes that the chosen encoding does not allow.
pub fn decode(
    bytes: &[u8],
    chosen: Option<&'static Encoding>,
    like: Option<&'static Encoding>,
) -> Option<Decoded> {
    let bom = Encoding::for_bom(bytes);
    if let Some(encoding) = chosen {
        let skip = match bom {
            Some((found, length)) if found == encoding => length,
            _ => 0,
        };
        return exactly(&bytes[skip..], encoding, skip > 0);
    }
    if let Some((encoding, length)) = bom {
        return exactly(&bytes[length..], encoding, true);
    }
    // Text in a byte-oriented encoding never holds NUL; UTF-16 is only recognised by its mark.
    if bytes.contains(&0) {
        return None;
    }
    if let Ok(text) = std::str::from_utf8(bytes) {
        return Some(Decoded {
            text: text.to_owned(),
            encoding: UTF_8,
            bom: false,
        });
    }
    if let Some(decoded) = like.and_then(|encoding| exactly(bytes, encoding, false)) {
        return Some(decoded);
    }
    let mut detector = chardetng::EncodingDetector::new();
    detector.feed(bytes, true);
    exactly(bytes, detector.guess(None, false), false)
}

/// Decodes `bytes` only if they are valid in `encoding` and encode back to the very same
/// bytes, so that saving cannot alter the parts of a file that were not edited.
fn exactly(bytes: &[u8], encoding: &'static Encoding, bom: bool) -> Option<Decoded> {
    let text = encoding
        .decode_without_bom_handling_and_without_replacement(bytes)?
        .into_owned();
    if encode(&text, encoding, false).ok()? != bytes {
        return None;
    }
    Some(Decoded {
        text,
        encoding,
        bom,
    })
}

/// `text` in `encoding`, after a byte order mark when `bom` is set and the encoding has one.
/// Fails with the first character the encoding cannot represent.
pub fn encode(text: &str, encoding: &'static Encoding, bom: bool) -> Result<Vec<u8>, char> {
    let mut bytes = Vec::with_capacity(text.len() + 3);
    // encoding_rs writes UTF-8 for the UTF-16 encodings, as the web requires; files need UTF-16.
    if encoding == UTF_16LE || encoding == UTF_16BE {
        let little = encoding == UTF_16LE;
        if bom {
            bytes.extend_from_slice(if little { &[0xFF, 0xFE] } else { &[0xFE, 0xFF] });
        }
        for unit in text.encode_utf16() {
            bytes.extend_from_slice(&if little {
                unit.to_le_bytes()
            } else {
                unit.to_be_bytes()
            });
        }
        return Ok(bytes);
    }
    if bom && encoding == UTF_8 {
        bytes.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
    }
    let mut encoder = encoding.new_encoder();
    let mut rest = text;
    loop {
        let room = encoder
            .max_buffer_length_from_utf8_without_replacement(rest.len())
            .unwrap_or(rest.len() * 4 + 16);
        bytes.reserve(room);
        let (result, read) =
            encoder.encode_from_utf8_to_vec_without_replacement(rest, &mut bytes, true);
        rest = &rest[read..];
        match result {
            EncoderResult::InputEmpty => return Ok(bytes),
            EncoderResult::OutputFull => {}
            EncoderResult::Unmappable(character) => return Err(character),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use encoding_rs::{BIG5, GBK, SHIFT_JIS, WINDOWS_1252};

    const CHINESE: &str = "这是一段简体中文说明，用来检查编码识别。\n第二行也有中文。\n";

    fn bytes_in(encoding: &'static Encoding, text: &str) -> Vec<u8> {
        encode(text, encoding, false).unwrap()
    }

    #[test]
    fn recognises_common_encodings() {
        let cases: [(&'static Encoding, &str); 4] = [
            (GBK, CHINESE),
            (BIG5, "這是一段繁體中文說明，用來檢查編碼識別。\n"),
            (
                SHIFT_JIS,
                "これは日本語の説明です。文字コードを確認します。\n",
            ),
            (WINDOWS_1252, "Café, naïve, résumé and über.\n"),
        ];
        for (encoding, text) in cases {
            let decoded = decode(&bytes_in(encoding, text), None, None).unwrap();
            assert_eq!(decoded.encoding, encoding, "{text}");
            assert_eq!(decoded.text, text);
            assert!(!decoded.bom);
        }
    }

    #[test]
    fn reads_byte_order_marks() {
        let mut utf8 = vec![0xEF, 0xBB, 0xBF];
        utf8.extend_from_slice("标记".as_bytes());
        let mut utf16 = vec![0xFF, 0xFE];
        utf16.extend(bytes_in(UTF_16LE, "a\n中"));
        for (bytes, encoding, text) in [(utf8, UTF_8, "标记"), (utf16, UTF_16LE, "a\n中")] {
            let decoded = decode(&bytes, None, None).unwrap();
            assert_eq!((decoded.encoding, decoded.text.as_str()), (encoding, text));
            assert!(decoded.bom);
            assert_eq!(encode(&decoded.text, encoding, true).unwrap(), bytes);
        }
    }

    #[test]
    fn keeps_binary_data_out() {
        assert_eq!(decode(b"PNG\0\x01\x02", None, None), None);
        // UTF-16 without a mark looks like binary until the user names the encoding.
        let unmarked = bytes_in(UTF_16LE, "plain text");
        assert_eq!(decode(&unmarked, None, None), None);
        let named = decode(&unmarked, Some(UTF_16LE), None).unwrap();
        assert_eq!((named.text.as_str(), named.bom), ("plain text", false));
    }

    #[test]
    fn honours_a_chosen_encoding() {
        let gbk = bytes_in(GBK, CHINESE);
        assert_eq!(decode(&gbk, Some(GBK), None).unwrap().text, CHINESE);
        assert_eq!(decode(&gbk, Some(UTF_8), None), None);
        assert_eq!(named("gbk"), Ok(GBK));
        assert!(named("replacement").is_err());
        assert!(named("nonsense").is_err());
    }

    #[test]
    fn names_unsupported_encodings_in_english() {
        let error = crate::i18n::in_english(|| named("nonsense")).unwrap_err();
        assert_eq!(error, "The \"nonsense\" encoding isn't supported");
    }

    #[test]
    fn prefers_a_related_copys_encoding() {
        // Too short to recognise alone, but the work tree copy said GBK.
        let short = bytes_in(GBK, "中文");
        assert_eq!(decode(&short, None, Some(GBK)).unwrap().encoding, GBK);
    }

    #[test]
    fn reports_characters_an_encoding_cannot_hold() {
        assert_eq!(encode("中文 😀", GBK, false), Err('😀'));
        assert_eq!(encode("中文", WINDOWS_1252, false), Err('中'));
        assert!(encode("😀", UTF_16BE, true).is_ok());
    }
}
