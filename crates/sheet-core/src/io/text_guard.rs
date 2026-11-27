use std::collections::HashSet;

use crate::model::{ColumnMeta, ColumnType};

/// Determine whether a cell value must be written as text in Excel to avoid
/// scientific notation truncation or losing leading zeros (e.g., ID cards, bank cards, order IDs).
pub fn should_force_text(value: &str) -> bool {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return false;
    }

    let bytes = trimmed.as_bytes();
    // 18-char Chinese resident ID (17 digits + digit/X/x)
    if bytes.len() == 18
        && bytes[..17].iter().all(|b| b.is_ascii_digit())
        && (bytes[17].is_ascii_digit() || matches!(bytes[17], b'X' | b'x'))
    {
        return true;
    }

    let all_digits = bytes.iter().all(|b| b.is_ascii_digit());
    if all_digits {
        // Long numeric identifiers (>= 11 digits: phone numbers, bank accounts, order IDs)
        if bytes.len() >= 11 {
            return true;
        }
        // Leading-zero codes (e.g. "00123", "010")
        if bytes.len() > 1 && bytes[0] == b'0' {
            return true;
        }
    }

    false
}

/// Sanitize a string into a valid, unique Excel worksheet name (<= 31 chars, no illegal chars).
pub fn sanitize_sheet_name(raw: &str, used: &mut HashSet<String>) -> String {
    let mut cleaned: String = raw
        .trim()
        .chars()
        .map(|ch| match ch {
            '\\' | '/' | '*' | '?' | ':' | '[' | ']' => '_',
            c if c.is_control() => '_',
            c => c,
        })
        .collect();

    cleaned = cleaned.trim_matches('\'').trim().to_string();
    if cleaned.is_empty() {
        cleaned = "未命名".to_string();
    }

    let base: String = cleaned.chars().take(31).collect();
    let lower_base = base.to_lowercase();
    if used.insert(lower_base) {
        return base;
    }

    let mut suffix_num = 2usize;
    loop {
        let suffix = format!("_{suffix_num}");
        let max_prefix = 31usize.saturating_sub(suffix.chars().count());
        let prefix: String = cleaned.chars().take(max_prefix).collect();
        let candidate = format!("{prefix}{suffix}");
        if used.insert(candidate.to_lowercase()) {
            return candidate;
        }
        suffix_num += 1;
    }
}

/// Infer a column's semantic type from sampled preview values.
pub fn infer_column_type(samples: &[&str]) -> ColumnType {
    let non_empty: Vec<&str> = samples
        .iter()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .collect();

    if non_empty.is_empty() {
        return ColumnType::Empty;
    }

    let total = non_empty.len();
    let id_count = non_empty.iter().filter(|s| should_force_text(s)).count();
    if id_count * 10 >= total * 7 {
        return ColumnType::IdLike;
    }

    let date_count = non_empty.iter().filter(|s| looks_like_date(s)).count();
    if date_count * 10 >= total * 7 {
        return ColumnType::Date;
    }

    let num_count = non_empty.iter().filter(|s| looks_like_number(s)).count();
    if num_count * 10 >= total * 8 {
        return ColumnType::Number;
    }

    ColumnType::Text
}

fn looks_like_number(s: &str) -> bool {
    let cleaned = s.replace(',', "");
    if cleaned.len() > 1 && cleaned.starts_with('0') && !cleaned.starts_with("0.") {
        return false;
    }
    cleaned.parse::<f64>().is_ok_and(|v| v.is_finite())
}

fn looks_like_date(s: &str) -> bool {
    let b = s.as_bytes();
    // YYYYMMDD (e.g. 20250214)
    if b.len() == 8 && b.iter().all(|c| c.is_ascii_digit()) {
        if let (Ok(y), Ok(m), Ok(d)) = (
            s[0..4].parse::<u32>(),
            s[4..6].parse::<u32>(),
            s[6..8].parse::<u32>(),
        ) {
            return (1900..=2100).contains(&y) && (1..=12).contains(&m) && (1..=31).contains(&d);
        }
    }
    // YYYY-MM-DD or YYYY/MM/DD (optionally followed by time)
    let date_part = s.split([' ', 'T']).next().unwrap_or(s);
    let parts: Vec<&str> = date_part.split(['-', '/']).collect();
    if parts.len() == 3 {
        if let (Ok(y), Ok(m), Ok(d)) = (
            parts[0].parse::<u32>(),
            parts[1].parse::<u32>(),
            parts[2].parse::<u32>(),
        ) {
            return (1900..=2100).contains(&y) && (1..=12).contains(&m) && (1..=31).contains(&d);
        }
    }
    false
}

/// Build ColumnMeta list from headers and preview rows.
pub fn build_column_meta(headers: &[String], rows: &[Vec<String>]) -> Vec<ColumnMeta> {
    headers
        .iter()
        .enumerate()
        .map(|(idx, name)| {
            let mut non_empty_count = 0usize;
            let mut sample_values = Vec::with_capacity(5);
            let mut col_refs = Vec::with_capacity(rows.len());

            for row in rows {
                let val = row.get(idx).map(|s| s.as_str()).unwrap_or("");
                col_refs.push(val);
                let trimmed = val.trim();
                if !trimmed.is_empty() {
                    non_empty_count += 1;
                    if sample_values.len() < 5
                        && !sample_values.iter().any(|existing: &String| existing == trimmed)
                    {
                        sample_values.push(trimmed.to_string());
                    }
                }
            }

            ColumnMeta {
                index: idx,
                name: name.clone(),
                inferred_type: infer_column_type(&col_refs),
                non_empty_count,
                sample_values,
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn protects_id_cards_and_leading_zeros() {
        assert!(should_force_text("11010519491231002X"));
        assert!(should_force_text("13800138000"));
        assert!(should_force_text("00124"));
        assert!(!should_force_text("123.45"));
        assert!(!should_force_text("0.5"));
        assert!(!should_force_text("42"));
    }

    #[test]
    fn sanitizes_and_dedupes_sheet_names() {
        let mut used = HashSet::new();
        assert_eq!(sanitize_sheet_name("部门/一组:清单?", &mut used), "部门_一组_清单_");
        assert_eq!(sanitize_sheet_name("部门/一组:清单?", &mut used), "部门_一组_清单__2");
        let long = "这是一个非常非常非常非常非常非常非常非常非常非常非常非常长的名字";
        let sanitized = sanitize_sheet_name(long, &mut used);
        assert!(sanitized.chars().count() <= 31);
    }

    #[test]
    fn infers_column_types_accurately() {
        assert_eq!(
            infer_column_type(&["11010519491231002X", "000000200001010001"]),
            ColumnType::IdLike
        );
        assert_eq!(
            infer_column_type(&["20250214", "20250215", ""]),
            ColumnType::Date
        );
        assert_eq!(
            infer_column_type(&["12.5", "300", "0.01"]),
            ColumnType::Number
        );
        assert_eq!(
            infer_column_type(&["张三", "李四"]),
            ColumnType::Text
        );
    }
}
