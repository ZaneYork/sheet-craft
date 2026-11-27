use chrono::{Datelike, NaiveDate, NaiveDateTime};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DateGranularity {
    Year,
    Quarter,
    Month,
    CustomMonths,
}

/// Parse common Chinese/international date representations without forcing users to know strftime.
pub fn parse_flexible_date(raw: &str, custom_format: Option<&str>) -> Option<NaiveDate> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }

    if let Some(fmt) = custom_format.filter(|s| !s.trim().is_empty()) {
        if let Ok(d) = NaiveDate::parse_from_str(trimmed, fmt) {
            return Some(d);
        }
        if let Ok(dt) = NaiveDateTime::parse_from_str(trimmed, fmt) {
            return Some(dt.date());
        }
    }

    // Standard date formats
    let date_part = trimmed.split([' ', 'T']).next().unwrap_or(trimmed);
    for fmt in [
        "%Y-%m-%d",
        "%Y/%m/%d",
        "%Y.%m.%d",
        "%Y%m%d",
        "%Y-%m",
        "%Y/%m",
        "%Y%m",
    ] {
        if let Ok(d) = NaiveDate::parse_from_str(date_part, fmt) {
            return Some(d);
        }
    }

    // Flexible non-zero-padded YYYY-M-D or YYYY/M/D
    let parts: Vec<&str> = date_part.split(['-', '/', '.']).collect();
    if parts.len() == 3 {
        if let (Ok(y), Ok(m), Ok(d)) = (
            parts[0].parse::<i32>(),
            parts[1].parse::<u32>(),
            parts[2].parse::<u32>(),
        ) {
            if let Some(date) = NaiveDate::from_ymd_opt(y, m, d) {
                return Some(date);
            }
        }
    } else if parts.len() == 2 {
        if let (Ok(y), Ok(m)) = (parts[0].parse::<i32>(), parts[1].parse::<u32>()) {
            if let Some(date) = NaiveDate::from_ymd_opt(y, m, 1) {
                return Some(date);
            }
        }
    }

    // Excel serial date (days since 1899-12-30)
    if let Ok(serial) = trimmed.parse::<f64>() {
        if (20000.0..=80000.0).contains(&serial) {
            let base = NaiveDate::from_ymd_opt(1899, 12, 30)?;
            return base.checked_add_days(chrono::Days::new(serial.floor() as u64));
        }
    }

    None
}

/// Convert a date into its bucket key label.
pub fn date_bucket_label(
    date: NaiveDate,
    granularity: DateGranularity,
    custom_months: u32,
    anchor_month_index: Option<i32>,
) -> String {
    let y = date.year();
    let m = date.month();
    match granularity {
        DateGranularity::Year => format!("{y:04}"),
        DateGranularity::Quarter => {
            let q = (m - 1) / 3 + 1;
            format!("{y:04}-Q{q}")
        }
        DateGranularity::Month => format!("{y:04}-{m:02}"),
        DateGranularity::CustomMonths => {
            let step = custom_months.clamp(1, 12) as i32;
            if step == 1 {
                return format!("{y:04}-{m:02}");
            }
            let total_m = y * 12 + (m as i32 - 1);
            let anchor = anchor_month_index.unwrap_or(total_m);
            let offset = (total_m - anchor).div_euclid(step) * step;
            let start_m = anchor + offset;
            let end_m = start_m + step - 1;
            let sy = start_m.div_euclid(12);
            let sm = start_m.rem_euclid(12) + 1;
            let ey = end_m.div_euclid(12);
            let em = end_m.rem_euclid(12) + 1;
            format!("{sy:04}-{sm:02}_{ey:04}-{em:02}")
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_various_date_formats() {
        let d = NaiveDate::from_ymd_opt(2025, 2, 14).unwrap();
        assert_eq!(parse_flexible_date("20250214", None), Some(d));
        assert_eq!(parse_flexible_date("2025-02-14", None), Some(d));
        assert_eq!(parse_flexible_date("2025/2/14 08:30:00", None), Some(d));
        assert_eq!(parse_flexible_date("2025.02.14", None), Some(d));
    }

    #[test]
    fn computes_date_buckets() {
        let d = NaiveDate::from_ymd_opt(2025, 4, 15).unwrap();
        assert_eq!(date_bucket_label(d, DateGranularity::Year, 1, None), "2025");
        assert_eq!(date_bucket_label(d, DateGranularity::Quarter, 1, None), "2025-Q2");
        assert_eq!(date_bucket_label(d, DateGranularity::Month, 1, None), "2025-04");
        let anchor = 2025 * 12; // 2025-01
        assert_eq!(
            date_bucket_label(d, DateGranularity::CustomMonths, 3, Some(anchor)),
            "2025-04_2025-06"
        );
    }
}
