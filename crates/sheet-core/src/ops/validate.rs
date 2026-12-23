use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{Read, Seek};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;

use chrono::{Local, NaiveDate};
use regex::Regex;
use serde::{Deserialize, Serialize};

use crate::error::{CoreError, CoreResult};
use crate::io::reader::read_table_source;
use crate::io::writer::{build_csv_bytes, build_xlsx_bytes, sanitize_filename};
use crate::model::{
    CsvWriteOptions, ExcelStyleOptions, InputOptions, OutputFormat, ProgressUpdate, TableData,
    TaskResult, default_true,
};

// ===================== Part A: Data Validation =====================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ValidationRuleKind {
    CnIdCard,
    CnPhone,
    Email,
    NotEmpty,
    NumberRange { min: Option<f64>, max: Option<f64> },
    AllowedValues { values: Vec<String> },
    Regex { pattern: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ValidationRule {
    pub column_name: String,
    pub kind: ValidationRuleKind,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ValidationExportMode {
    InvalidOnly,
    ValidOnly,
    AllWithStatus,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ValidateConfig {
    pub rules: Vec<ValidationRule>,
    pub export_mode: ValidationExportMode,
    #[serde(default = "default_xlsx")]
    pub output_format: OutputFormat,
    #[serde(default = "default_validate_name")]
    pub output_name: String,
    #[serde(default)]
    pub excel_style: ExcelStyleOptions,
    #[serde(default)]
    pub csv_options: CsvWriteOptions,
}

fn default_xlsx() -> OutputFormat {
    OutputFormat::Xlsx
}

fn default_validate_name() -> String {
    "校验结果".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ValidatePreviewResult {
    pub total_rows: usize,
    pub valid_rows: usize,
    pub invalid_rows: usize,
    pub headers: Vec<String>,
    pub invalid_sample_rows: Vec<Vec<String>>,
    pub export_mode: ValidationExportMode,
    pub export_headers: Vec<String>,
    pub export_rows: Vec<Vec<String>>,
    pub export_total_rows: usize,
}

/// Strict 18-digit Chinese Mainland Resident ID validation (format + valid birth date + ISO 7064 checksum).
pub fn validate_cn_id_card(raw: &str) -> Result<(), &'static str> {
    let s = raw.trim();
    if s.is_empty() {
        return Err("身份证号为空");
    }
    let bytes = s.as_bytes();
    if bytes.len() != 18 {
        return Err("长度不是18位");
    }
    if !bytes[..17].iter().all(|b| b.is_ascii_digit()) {
        return Err("前17位包含非数字");
    }
    let last = bytes[17].to_ascii_uppercase();
    if !(last.is_ascii_digit() || last == b'X') {
        return Err("末位格式错误");
    }

    let birth = NaiveDate::parse_from_str(&s[6..14], "%Y%m%d").map_err(|_| "出生日期无效")?;
    let today = Local::now().date_naive();
    if birth > today || birth < NaiveDate::from_ymd_opt(1900, 1, 1).unwrap() {
        return Err("出生日期超出合理范围");
    }

    const WEIGHTS: [u32; 17] = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
    const CHECKSUM: [u8; 11] = [b'1', b'0', b'X', b'9', b'8', b'7', b'6', b'5', b'4', b'3', b'2'];
    let sum: u32 = bytes[..17]
        .iter()
        .zip(WEIGHTS.iter())
        .map(|(&b, &w)| ((b - b'0') as u32) * w)
        .sum();
    let expected = CHECKSUM[(sum % 11) as usize];
    if last != expected {
        return Err("校验码错误");
    }
    Ok(())
}

fn validate_cell(val: &str, kind: &ValidationRuleKind, compiled_re: Option<&Regex>) -> Option<String> {
    let trimmed = val.trim();
    match kind {
        ValidationRuleKind::CnIdCard => validate_cn_id_card(trimmed).err().map(|s| s.to_string()),
        ValidationRuleKind::CnPhone => {
            let b = trimmed.as_bytes();
            if b.len() == 11
                && b[0] == b'1'
                && (b'3'..=b'9').contains(&b[1])
                && b.iter().all(|c| c.is_ascii_digit())
            {
                None
            } else {
                Some("手机号格式错误".to_string())
            }
        }
        ValidationRuleKind::Email => {
            if let Some((local, domain)) = trimmed.split_once('@') {
                if !local.is_empty() && domain.contains('.') && !domain.starts_with('.') && !domain.ends_with('.') {
                    return None;
                }
            }
            Some("邮箱格式错误".to_string())
        }
        ValidationRuleKind::NotEmpty => {
            if trimmed.is_empty() {
                Some("必填项为空".to_string())
            } else {
                None
            }
        }
        ValidationRuleKind::NumberRange { min, max } => match trimmed.parse::<f64>() {
            Ok(v) if v.is_finite() => {
                if let Some(lo) = min {
                    if v < *lo {
                        return Some(format!("小于最小值 {lo}"));
                    }
                }
                if let Some(hi) = max {
                    if v > *hi {
                        return Some(format!("大于最大值 {hi}"));
                    }
                }
                None
            }
            _ => Some("非有效数字".to_string()),
        },
        ValidationRuleKind::AllowedValues { values } => {
            if values.iter().any(|allowed| allowed.trim() == trimmed) {
                None
            } else {
                Some(format!("不在允许值范围内"))
            }
        }
        ValidationRuleKind::Regex { .. } => {
            if compiled_re.is_some_and(|re| re.is_match(trimmed)) {
                None
            } else {
                Some("不匹配正则规则".to_string())
            }
        }
    }
}

fn run_validation(
    table: TableData,
    rules: &[ValidationRule],
    cancel: Option<&AtomicBool>,
) -> CoreResult<(Vec<String>, Vec<(Vec<String>, Vec<String>)>)> {
    if rules.is_empty() {
        return Err(CoreError::InvalidConfig("请至少添加一条校验规则".to_string()));
    }

    let mut prepared = Vec::with_capacity(rules.len());
    for rule in rules {
        let col_idx = table
            .headers
            .iter()
            .position(|h| h == &rule.column_name)
            .ok_or_else(|| {
                CoreError::InvalidConfig(format!("校验列「{}」不存在", rule.column_name))
            })?;
        let re = match &rule.kind {
            ValidationRuleKind::Regex { pattern } => Some(
                Regex::new(pattern)
                    .map_err(|e| CoreError::InvalidConfig(format!("校验正则无效：{e}")))?,
            ),
            _ => None,
        };
        prepared.push((col_idx, rule, re));
    }

    let mut evaluated = Vec::with_capacity(table.rows.len());
    for (r_idx, row) in table.rows.into_iter().enumerate() {
        if let Some(flag) = cancel {
            if r_idx % 2048 == 0 && flag.load(Ordering::Relaxed) {
                return Err(CoreError::Cancelled);
            }
        }
        let mut errors = Vec::new();
        for (col_idx, rule, re_opt) in &prepared {
            let val = row.get(*col_idx).map(|s| s.as_str()).unwrap_or("");
            if let Some(reason) = validate_cell(val, &rule.kind, re_opt.as_ref()) {
                errors.push(format!("[{}] {}", rule.column_name, reason));
            }
        }
        evaluated.push((row, errors));
    }

    Ok((table.headers, evaluated))
}

pub fn preview_validate<R: Read + Seek>(
    reader: R,
    file_name: &str,
    input_opts: &InputOptions,
    rules: &[ValidationRule],
    export_mode: ValidationExportMode,
    limit: usize,
) -> CoreResult<ValidatePreviewResult> {
    let table = read_table_source(reader, file_name, input_opts, None)?;
    let (base_headers, evaluated) = run_validation(table, rules, None)?;
    let total_rows = evaluated.len();
    let mut valid_rows = 0usize;
    let mut invalid_rows = 0usize;
    let mut sample = Vec::new();

    let mut invalid_headers = base_headers.clone();
    invalid_headers.push("错误原因".to_string());

    let mut export_headers = base_headers;
    match export_mode {
        ValidationExportMode::InvalidOnly => {
            export_headers.push("错误原因".to_string());
        }
        ValidationExportMode::ValidOnly => {}
        ValidationExportMode::AllWithStatus => {
            export_headers.push("校验状态".to_string());
            export_headers.push("错误原因".to_string());
        }
    }

    let cap = limit.max(1);
    let mut export_rows = Vec::new();
    let mut export_total_rows = 0usize;

    for (row, errs) in evaluated {
        let is_valid = errs.is_empty();
        if is_valid {
            valid_rows += 1;
        } else {
            invalid_rows += 1;
            if sample.len() < cap {
                let mut inv = row.clone();
                inv.push(errs.join("；"));
                sample.push(inv);
            }
        }

        match export_mode {
            ValidationExportMode::InvalidOnly => {
                if !is_valid {
                    export_total_rows += 1;
                    if export_rows.len() < cap {
                        let mut out = row;
                        out.push(errs.join("；"));
                        export_rows.push(out);
                    }
                }
            }
            ValidationExportMode::ValidOnly => {
                if is_valid {
                    export_total_rows += 1;
                    if export_rows.len() < cap {
                        export_rows.push(row);
                    }
                }
            }
            ValidationExportMode::AllWithStatus => {
                export_total_rows += 1;
                if export_rows.len() < cap {
                    let mut out = row;
                    if is_valid {
                        out.push("通过".to_string());
                        out.push(String::new());
                    } else {
                        out.push("异常".to_string());
                        out.push(errs.join("；"));
                    }
                    export_rows.push(out);
                }
            }
        }
    }

    Ok(ValidatePreviewResult {
        total_rows,
        valid_rows,
        invalid_rows,
        headers: invalid_headers,
        invalid_sample_rows: sample,
        export_mode,
        export_headers,
        export_rows,
        export_total_rows,
    })
}

pub fn execute_validate<R, F>(
    reader: R,
    file_name: &str,
    input_opts: &InputOptions,
    config: &ValidateConfig,
    output_dir: &Path,
    task_id: &str,
    cancel: Option<&AtomicBool>,
    mut on_progress: F,
) -> CoreResult<TaskResult>
where
    R: Read + Seek,
    F: FnMut(ProgressUpdate),
{
    let start = Instant::now();
    let mut report = |phase: &str, processed: usize, total: Option<usize>, msg: String| {
        let percent = match total {
            Some(t) if t > 0 => ((processed as f32 / t as f32) * 100.0).clamp(0.0, 100.0),
            _ => 0.0,
        };
        on_progress(ProgressUpdate {
            task_id: task_id.to_string(),
            phase: phase.to_string(),
            processed,
            total,
            percent,
            message: msg,
        });
    };

    report("reading", 0, None, "正在读取源数据进行规则校验…".to_string());
    let table = read_table_source(reader, file_name, input_opts, cancel)?;
    let total = table.rows.len();
    let (mut headers, evaluated) = run_validation(table, &config.rules, cancel)?;

    let mut out_rows = Vec::new();
    match config.export_mode {
        ValidationExportMode::InvalidOnly => {
            headers.push("错误原因".to_string());
            for (mut row, errs) in evaluated {
                if !errs.is_empty() {
                    row.push(errs.join("；"));
                    out_rows.push(row);
                }
            }
        }
        ValidationExportMode::ValidOnly => {
            for (row, errs) in evaluated {
                if errs.is_empty() {
                    out_rows.push(row);
                }
            }
        }
        ValidationExportMode::AllWithStatus => {
            headers.push("校验状态".to_string());
            headers.push("错误原因".to_string());
            for (mut row, errs) in evaluated {
                if errs.is_empty() {
                    row.push("通过".to_string());
                    row.push(String::new());
                } else {
                    row.push("异常".to_string());
                    row.push(errs.join("；"));
                }
                out_rows.push(row);
            }
        }
    }

    fs::create_dir_all(output_dir)?;
    let stem = sanitize_filename(&config.output_name);
    let out_count = out_rows.len();

    let (out_file, bytes) = match config.output_format {
        OutputFormat::Xlsx => (
            format!("{stem}.xlsx"),
            build_xlsx_bytes(&[("校验结果".to_string(), headers, out_rows)], &config.excel_style)?,
        ),
        OutputFormat::Csv | OutputFormat::Txt => {
            let ext = if config.output_format == OutputFormat::Txt {
                "txt"
            } else {
                "csv"
            };
            (
                format!("{stem}.{ext}"),
                build_csv_bytes(&headers, &out_rows, &config.csv_options)?,
            )
        }
    };

    let full_path = output_dir.join(&out_file);
    fs::write(&full_path, bytes)?;
    report("done", total, Some(total), "校验导出完成".to_string());

    Ok(TaskResult {
        output_path: full_path.to_string_lossy().into_owned(),
        is_zip: false,
        generated_files: vec![out_file],
        total_rows: out_count,
        group_count: 1,
        elapsed_ms: start.elapsed().as_millis() as u64,
        summary: format!("校验完成（共检 {total} 行，导出 {out_count} 行）"),
    })
}

// ===================== Part B: Group Summary / Pivot =====================

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AggFunc {
    Count,
    DistinctCount,
    Sum,
    Avg,
    Min,
    Max,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SummarizeConfig {
    pub group_by_column: String,
    pub pivot_column: Option<String>,
    pub explode_delimiter: Option<String>,
    pub value_column: Option<String>,
    pub agg: AggFunc,
    #[serde(default = "default_true")]
    pub add_total_row: bool,
    #[serde(default = "default_xlsx")]
    pub output_format: OutputFormat,
    #[serde(default = "default_summary_name")]
    pub output_name: String,
    #[serde(default)]
    pub excel_style: ExcelStyleOptions,
    #[serde(default)]
    pub csv_options: CsvWriteOptions,
}

fn default_summary_name() -> String {
    "分组汇总结果".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SummarizePreviewResult {
    pub headers: Vec<String>,
    pub rows: Vec<Vec<String>>,
    pub group_count: usize,
}

fn format_num(v: f64) -> String {
    if v.fract().abs() < 1e-9 {
        format!("{:.0}", v)
    } else {
        format!("{:.2}", v)
    }
}

fn compute_summary(table: TableData, config: &SummarizeConfig) -> CoreResult<(Vec<String>, Vec<Vec<String>>, usize)> {
    let group_idx = table
        .headers
        .iter()
        .position(|h| h == &config.group_by_column)
        .ok_or_else(|| {
            CoreError::InvalidConfig(format!("分组列「{}」不存在", config.group_by_column))
        })?;

    let pivot_col_opt = config
        .pivot_column
        .as_deref()
        .filter(|s| !s.trim().is_empty());

    if let Some(pivot_col) = pivot_col_opt {
        // Cross-tab pivot mode (e.g. group x delimited tags)
        let pivot_idx = table
            .headers
            .iter()
            .position(|h| h == pivot_col)
            .ok_or_else(|| CoreError::InvalidConfig(format!("交叉列「{pivot_col}」不存在")))?;

        let val_idx_opt = config
            .value_column
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .and_then(|v| table.headers.iter().position(|h| h == v));

        let delim = config
            .explode_delimiter
            .as_deref()
            .filter(|s| !s.is_empty());

        let mut group_order: Vec<String> = Vec::new();
        let mut group_seen: HashSet<String> = HashSet::new();
        let mut pivot_order: Vec<String> = Vec::new();
        let mut pivot_seen: HashSet<String> = HashSet::new();
        let mut acc: HashMap<(String, String), f64> = HashMap::new();

        for row in &table.rows {
            let g_key = row
                .get(group_idx)
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .unwrap_or("未分类")
                .to_string();
            if group_seen.insert(g_key.clone()) {
                group_order.push(g_key.clone());
            }

            let raw_p = row.get(pivot_idx).map(|s| s.as_str()).unwrap_or("");
            let items: Vec<String> = if let Some(d) = delim {
                raw_p
                    .split(d)
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .collect()
            } else {
                let t = raw_p.trim();
                if t.is_empty() {
                    vec!["(空)".to_string()]
                } else {
                    vec![t.to_string()]
                }
            };

            let delta = match (config.agg, val_idx_opt) {
                (AggFunc::Sum, Some(vi)) => row
                    .get(vi)
                    .and_then(|s| s.trim().replace(',', "").parse::<f64>().ok())
                    .unwrap_or(0.0),
                _ => 1.0,
            };

            for item in items {
                if pivot_seen.insert(item.clone()) {
                    pivot_order.push(item.clone());
                }
                *acc.entry((g_key.clone(), item)).or_insert(0.0) += delta;
            }
        }

        group_order.sort();
        let mut headers = vec![config.group_by_column.clone()];
        headers.extend(pivot_order.iter().cloned());

        let mut col_totals = vec![0.0f64; pivot_order.len()];
        let mut out_rows = Vec::with_capacity(group_order.len() + 1);
        for g in &group_order {
            let mut row = vec![g.clone()];
            for (p_i, p) in pivot_order.iter().enumerate() {
                let v = acc.get(&(g.clone(), p.clone())).copied().unwrap_or(0.0);
                col_totals[p_i] += v;
                row.push(format_num(v));
            }
            out_rows.push(row);
        }

        let g_count = group_order.len();
        if config.add_total_row && !out_rows.is_empty() {
            let mut total_row = vec!["合计".to_string()];
            for t in col_totals {
                total_row.push(format_num(t));
            }
            out_rows.push(total_row);
        }

        return Ok((headers, out_rows, g_count));
    }

    // Simple single-dimension group aggregation
    let val_idx_opt = config
        .value_column
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .and_then(|v| table.headers.iter().position(|h| h == v));

    let mut groups: HashMap<String, Vec<String>> = HashMap::new();
    for row in &table.rows {
        let g = row
            .get(group_idx)
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .unwrap_or("未分类")
            .to_string();
        let v = val_idx_opt
            .and_then(|vi| row.get(vi))
            .cloned()
            .unwrap_or_default();
        groups.entry(g).or_default().push(v);
    }

    let mut keys: Vec<String> = groups.keys().cloned().collect();
    keys.sort();
    let metric_header = match config.agg {
        AggFunc::Count => "行数计数".to_string(),
        AggFunc::DistinctCount => format!(
            "{}（去重计数）",
            config.value_column.as_deref().unwrap_or("值")
        ),
        AggFunc::Sum => format!("{}（求和）", config.value_column.as_deref().unwrap_or("数值")),
        AggFunc::Avg => format!("{}（均值）", config.value_column.as_deref().unwrap_or("数值")),
        AggFunc::Min => format!("{}（最小值）", config.value_column.as_deref().unwrap_or("数值")),
        AggFunc::Max => format!("{}（最大值）", config.value_column.as_deref().unwrap_or("数值")),
    };

    let headers = vec![config.group_by_column.clone(), metric_header];
    let mut out_rows = Vec::with_capacity(keys.len() + 1);
    let mut grand_sum = 0.0f64;

    for k in &keys {
        let vals = &groups[k];
        let metric_val = match config.agg {
            AggFunc::Count => vals.len() as f64,
            AggFunc::DistinctCount => vals
                .iter()
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .collect::<HashSet<_>>()
                .len() as f64,
            AggFunc::Sum => vals
                .iter()
                .filter_map(|s| s.trim().replace(',', "").parse::<f64>().ok())
                .sum(),
            AggFunc::Avg => {
                let nums: Vec<f64> = vals
                    .iter()
                    .filter_map(|s| s.trim().replace(',', "").parse::<f64>().ok())
                    .collect();
                if nums.is_empty() {
                    0.0
                } else {
                    nums.iter().sum::<f64>() / nums.len() as f64
                }
            }
            AggFunc::Min => vals
                .iter()
                .filter_map(|s| s.trim().replace(',', "").parse::<f64>().ok())
                .fold(f64::INFINITY, f64::min),
            AggFunc::Max => vals
                .iter()
                .filter_map(|s| s.trim().replace(',', "").parse::<f64>().ok())
                .fold(f64::NEG_INFINITY, f64::max),
        };
        let clean_v = if metric_val.is_finite() { metric_val } else { 0.0 };
        grand_sum += clean_v;
        out_rows.push(vec![k.clone(), format_num(clean_v)]);
    }

    let g_count = keys.len();
    if config.add_total_row && !out_rows.is_empty() && matches!(config.agg, AggFunc::Count | AggFunc::Sum) {
        out_rows.push(vec!["合计".to_string(), format_num(grand_sum)]);
    }

    Ok((headers, out_rows, g_count))
}

pub fn preview_summarize<R: Read + Seek>(
    reader: R,
    file_name: &str,
    input_opts: &InputOptions,
    config: &SummarizeConfig,
) -> CoreResult<SummarizePreviewResult> {
    let table = read_table_source(reader, file_name, input_opts, None)?;
    let (headers, rows, group_count) = compute_summary(table, config)?;
    Ok(SummarizePreviewResult {
        headers,
        rows,
        group_count,
    })
}

pub fn execute_summarize<R, F>(
    reader: R,
    file_name: &str,
    input_opts: &InputOptions,
    config: &SummarizeConfig,
    output_dir: &Path,
    task_id: &str,
    cancel: Option<&AtomicBool>,
    mut on_progress: F,
) -> CoreResult<TaskResult>
where
    R: Read + Seek,
    F: FnMut(ProgressUpdate),
{
    let start = Instant::now();
    let table = read_table_source(reader, file_name, input_opts, cancel)?;
    let (headers, rows, group_count) = compute_summary(table, config)?;
    let out_rows_count = rows.len();

    fs::create_dir_all(output_dir)?;
    let stem = sanitize_filename(&config.output_name);
    let (out_file, bytes) = match config.output_format {
        OutputFormat::Xlsx => (
            format!("{stem}.xlsx"),
            build_xlsx_bytes(&[("分组汇总".to_string(), headers, rows)], &config.excel_style)?,
        ),
        OutputFormat::Csv | OutputFormat::Txt => {
            let ext = if config.output_format == OutputFormat::Txt {
                "txt"
            } else {
                "csv"
            };
            (
                format!("{stem}.{ext}"),
                build_csv_bytes(&headers, &rows, &config.csv_options)?,
            )
        }
    };

    let full_path = output_dir.join(&out_file);
    fs::write(&full_path, bytes)?;
    on_progress(ProgressUpdate {
        task_id: task_id.to_string(),
        phase: "done".to_string(),
        processed: out_rows_count,
        total: Some(out_rows_count),
        percent: 100.0,
        message: "汇总完成".to_string(),
    });

    Ok(TaskResult {
        output_path: full_path.to_string_lossy().into_owned(),
        is_zip: false,
        generated_files: vec![out_file],
        total_rows: out_rows_count,
        group_count,
        elapsed_ms: start.elapsed().as_millis() as u64,
        summary: format!("汇总完成：共 {group_count} 个分组"),
    })
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;

    use super::*;

    #[test]
    fn validates_cn_id_checksum() {
        // Real valid checksum example: 11010519491231002X
        assert!(validate_cn_id_card("11010519491231002X").is_ok());
        assert!(validate_cn_id_card("110105194912310021").is_err());
        assert!(validate_cn_id_card("12345").is_err());
    }

    #[test]
    fn explodes_and_pivots_delimited_tags() {
        let csv_data = "部门,姓名,标签\n一组,张三,\"A,B,C\"\n一组,李四,\"B,C\"\n二组,王五,A\n";
        let cfg = SummarizeConfig {
            group_by_column: "部门".into(),
            pivot_column: Some("标签".into()),
            explode_delimiter: Some(",".into()),
            value_column: None,
            agg: AggFunc::Count,
            add_total_row: true,
            output_format: OutputFormat::Xlsx,
            output_name: "分组统计".into(),
            excel_style: ExcelStyleOptions::default(),
            csv_options: CsvWriteOptions::default(),
        };

        let res = preview_summarize(
            Cursor::new(csv_data.as_bytes()),
            "tags.csv",
            &InputOptions::default(),
            &cfg,
        )
        .unwrap();

        assert_eq!(res.group_count, 2);
        assert_eq!(res.headers, vec!["部门", "A", "B", "C"]);
        assert_eq!(res.rows[0], vec!["一组", "1", "2", "2"]);
        assert_eq!(res.rows[1], vec!["二组", "1", "0", "0"]);
        assert_eq!(res.rows[2], vec!["合计", "2", "2", "2"]);
    }

    #[test]
    fn previews_validate_for_all_three_export_modes() {
        let csv_data = "姓名,手机号\n张三,13800138000\n李四,12345\n王五,13900139000\n";
        let rules = vec![ValidationRule {
            column_name: "手机号".into(),
            kind: ValidationRuleKind::CnPhone,
        }];

        let inv = preview_validate(
            Cursor::new(csv_data.as_bytes()),
            "users.csv",
            &InputOptions::default(),
            &rules,
            ValidationExportMode::InvalidOnly,
            20,
        )
        .unwrap();
        assert_eq!(inv.total_rows, 3);
        assert_eq!(inv.valid_rows, 2);
        assert_eq!(inv.invalid_rows, 1);
        assert_eq!(inv.export_mode, ValidationExportMode::InvalidOnly);
        assert_eq!(inv.export_headers, vec!["姓名", "手机号", "错误原因"]);
        assert_eq!(inv.export_total_rows, 1);
        assert_eq!(inv.export_rows[0][0], "李四");

        let valid = preview_validate(
            Cursor::new(csv_data.as_bytes()),
            "users.csv",
            &InputOptions::default(),
            &rules,
            ValidationExportMode::ValidOnly,
            20,
        )
        .unwrap();
        assert_eq!(valid.export_headers, vec!["姓名", "手机号"]);
        assert_eq!(valid.export_total_rows, 2);
        assert_eq!(valid.export_rows.len(), 2);
        assert_eq!(valid.invalid_sample_rows.len(), 1);

        let all = preview_validate(
            Cursor::new(csv_data.as_bytes()),
            "users.csv",
            &InputOptions::default(),
            &rules,
            ValidationExportMode::AllWithStatus,
            20,
        )
        .unwrap();
        assert_eq!(all.export_headers, vec!["姓名", "手机号", "校验状态", "错误原因"]);
        assert_eq!(all.export_total_rows, 3);
        assert_eq!(all.export_rows[0][2], "通过");
        assert_eq!(all.export_rows[1][2], "异常");
    }
}
