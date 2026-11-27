use chardetng::{EncodingDetector, Iso2022JpDetection, Utf8Detection};
use encoding_rs::{GB18030, UTF_8, UTF_16BE, UTF_16LE};

use crate::model::TextEncoding;

/// Detect the most likely text encoding from a byte sample.
pub fn detect_encoding(sample: &[u8]) -> TextEncoding {
    if sample.starts_with(&[0xEF, 0xBB, 0xBF]) {
        return TextEncoding::Utf8Bom;
    }
    if sample.starts_with(&[0xFF, 0xFE]) {
        return TextEncoding::Utf16Le;
    }
    if sample.starts_with(&[0xFE, 0xFF]) {
        return TextEncoding::Utf16Be;
    }

    // Fast path: valid UTF-8 (including ASCII)
    if std::str::from_utf8(sample).is_ok() {
        return TextEncoding::Utf8;
    }

    let mut detector = EncodingDetector::new(Iso2022JpDetection::Deny);
    detector.feed(sample, true);
    let guessed = detector.guess(None, Utf8Detection::Allow);

    if guessed == UTF_8 {
        TextEncoding::Utf8
    } else if guessed == UTF_16LE {
        TextEncoding::Utf16Le
    } else if guessed == UTF_16BE {
        TextEncoding::Utf16Be
    } else if guessed == GB18030 || guessed.name().starts_with("GB") {
        TextEncoding::Gb18030
    } else {
        // Legacy Chinese office CSVs without UTF-8 validity are overwhelmingly GB18030.
        TextEncoding::Gb18030
    }
}

/// Decode raw bytes into a UTF-8 String, stripping BOM when present.
pub fn decode_bytes(bytes: &[u8], encoding: TextEncoding) -> String {
    match encoding {
        TextEncoding::Utf8 => {
            let trimmed = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes);
            UTF_8.decode(trimmed).0.into_owned()
        }
        TextEncoding::Utf8Bom => {
            let trimmed = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes);
            UTF_8.decode(trimmed).0.into_owned()
        }
        TextEncoding::Gb18030 => GB18030.decode(bytes).0.into_owned(),
        TextEncoding::Utf16Le => {
            let trimmed = bytes.strip_prefix(&[0xFF, 0xFE]).unwrap_or(bytes);
            UTF_16LE.decode(trimmed).0.into_owned()
        }
        TextEncoding::Utf16Be => {
            let trimmed = bytes.strip_prefix(&[0xFE, 0xFF]).unwrap_or(bytes);
            UTF_16BE.decode(trimmed).0.into_owned()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_utf8_and_bom() {
        assert_eq!(detect_encoding("姓名,身份证号\n张三,123".as_bytes()), TextEncoding::Utf8);
        let mut with_bom = vec![0xEF, 0xBB, 0xBF];
        with_bom.extend_from_slice("姓名,年龄".as_bytes());
        assert_eq!(detect_encoding(&with_bom), TextEncoding::Utf8Bom);
        assert_eq!(decode_bytes(&with_bom, TextEncoding::Utf8Bom), "姓名,年龄");
    }

    #[test]
    fn detects_gb18030() {
        let (encoded, _, _) = GB18030.encode("部门|姓名|标签\n研发部|张三|A类,B类");
        assert_eq!(detect_encoding(&encoded), TextEncoding::Gb18030);
        assert_eq!(
            decode_bytes(&encoded, TextEncoding::Gb18030),
            "部门|姓名|标签\n研发部|张三|A类,B类"
        );
    }
}
