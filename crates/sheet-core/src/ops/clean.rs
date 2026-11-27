use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{Read, Seek};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;

use regex::Regex;
use serde::{Deserialize, Serialize};

use crate::error::{CoreError, CoreResult};
use crate::io::reader::read_table_source;
use crate::io::writer::{build_csv_bytes, build_xlsx_bytes, sanitize_filename};
use crate::model::{
    CsvWriteOptions, ExcelStyleOptions, InputOptions, OutputFormat, ProgressUpdate, TableData,
    TaskResult,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FilterOp {
    Equals,
    NotEquals,
    Contains,
    NotContains,
    StartsWith,
    IsEmpty,
    NotEmpty,
    Regex,
    GreaterThan,
    LessThan,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DedupMode {
    KeepFirst,
    KeepLast,
    OnlyDuplicates,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MaskPreset {
    IdCard,
    Phone,
    Name,
    BankCard,
    Email,
    Custom,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CaseMode {
    Upper,
    Lower,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum CleanStep {
    TrimWhitespace {
        columns: Option<Vec<String>>,
    },
    DropEmptyRows {
        columns: Option<Vec<String>>,
    },
    SelectColumns {
        columns: Vec<String>,
    },
    RenameColumn {
        from: String,
        to: String,
    },
    AddSeqColumn {
        column_name: String,
    },
    FilterRows {
        column_name: String,
        op: FilterOp,
        value: String,
        #[serde(default)]
        case_sensitive: bool,
    },
    Deduplicate {
        columns: Vec<String>,
        mode: DedupMode,
    },
    MaskSensitive {
        column_name: String,
        preset: MaskPreset,
        custom_start: Option<usize>,
        custom_end: Option<isize>,
    },
    ReplaceText {
        column_name: Option<String>,
        pattern: String,
        replacement: String,
        #[serde(default)]
        use_regex: bool,
    },
    ChangeCase {
        column_name: String,
        mode: CaseMode,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanConfig {
    pub steps: Vec<CleanStep>,
    #[serde(default = "default_xlsx")]
    pub output_format: OutputFormat,
    #[serde(default)]
    pub excel_style: ExcelStyleOptions,
    #[serde(default)]
    pub csv_options: CsvWriteOptions,
    #[serde(default = "default_clean_name")]
    pub output_name: String,
}

fn default_xlsx() -> OutputFormat {
    OutputFormat::Xlsx
}

fn default_clean_name() -> String {
    "清洗结果".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanPreviewResult {
    pub headers: Vec<String>,
    pub rows: Vec<Vec<String>>,
    pub original_rows: usize,
    pub result_rows: usize,
    pub truncated: bool,
}

fn mask_chars_range(s: &str, start: usize, end: isize, mask_char: char) -> String {
    let chars: Vec<char> = s.chars().collect();
    let len = chars.len();
    if len == 0 {
        return String::new();
    }
    let resolved_end = if end <= 0 {
        (len as isize + end).clamp(0, len as isize) as usize
    } else {
        (end as usize).min(len)
    };
    let resolved_start = start.min(resolved_end);
    let mut out = String::with_capacity(s.len());
    for (i, ch) in chars.into_iter().enumerate() {
        if i >= resolved_start && i < resolved_end {
            out.push(mask_char);
        } else {
            out.push(ch);
        }
    }
    out
}

fn apply_mask(value: &str, preset: MaskPreset, custom_start: Option<usize>, custom_end: Option<isize>) -> String {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    match preset {
        MaskPreset::IdCard => mask_chars_range(trimmed, 1, -4, '*'),
        MaskPreset::Phone => mask_chars_range(trimmed, 3, 7, '*'),
        MaskPreset::Name => {
            if trimmed.chars().count() <= 1 {
                "*".to_string()
            } else {
                mask_chars_range(trimmed, 1, 0, '*')
            }
        }
        MaskPreset::BankCard => mask_chars_range(trimmed, 4, -4, '*'),
        MaskPreset::Email => {
            if let Some((local, domain)) = trimmed.split_once('@') {
                let masked_local = if local.chars().count() <= 2 {
                    mask_chars_range(local, 1, 0, '*')
                } else {
                    mask_chars_range(local, 2, 0, '*')
                };
                format!("{masked_local}@{domain}")
            } else {
                mask_chars_range(trimmed, 2, -2, '*')
            }
        }
        MaskPreset::Custom => {
            mask_chars_range(trimmed, custom_start.unwrap_or(0), custom_end.unwrap_or(0), '*')
        }
    }
}

fn resolve_col_indices(headers: &[String], cols: Option<&[String]>) -> Vec<usize> {
    match cols {
        Some(list) if !list.is_empty() => list
            .iter()
            .filter_map(|name| headers.iter().position(|h| h == name))
            .collect(),
        _ => (0..headers.len()).collect(),
    }
}

/// Apply an ordered list of cleaning steps to an in-memory `TableData`.
pub fn apply_clean_steps(
    mut table: TableData,
    steps: &[CleanStep],
    cancel: Option<&AtomicBool>,
) -> CoreResult<TableData> {
    for step in steps {
        if let Some(flag) = cancel {
            if flag.load(Ordering::Relaxed) {
                return Err(CoreError::Cancelled);
            }
        }

        match step {
            CleanStep::TrimWhitespace { columns } => {
                let idxs = resolve_col_indices(&table.headers, columns.as_deref());
                for row in &mut table.rows {
                    for &ci in &idxs {
                        if let Some(cell) = row.get_mut(ci) {
                            let trimmed = cell.trim();
                            if trimmed.len() != cell.len() {
                                *cell = trimmed.to_string();
                            }
                        }
                    }
                }
            }
            CleanStep::DropEmptyRows { columns } => {
                if let Some(cols) = columns.as_deref().filter(|c| !c.is_empty()) {
                    let idxs = resolve_col_indices(&table.headers, Some(cols));
                    if !idxs.is_empty() {
                        table.rows.retain(|row| {
                            idxs.iter()
                                .all(|&ci| !row.get(ci).map(|s| s.trim()).unwrap_or("").is_empty())
                        });
                    }
                } else {
                    table
                        .rows
                        .retain(|row| row.iter().any(|c| !c.trim().is_empty()));
                }
            }
            CleanStep::SelectColumns { columns } => {
                let idxs = resolve_col_indices(&table.headers, Some(columns));
                if !idxs.is_empty() {
                    let new_headers: Vec<String> =
                        idxs.iter().map(|&i| table.headers[i].clone()).collect();
                    let new_rows: Vec<Vec<String>> = table
                        .rows
                        .into_iter()
                        .map(|r| {
                            idxs.iter()
                                .map(|&i| r.get(i).cloned().unwrap_or_default())
                                .collect()
                        })
                        .collect();
                    table.headers = new_headers;
                    table.rows = new_rows;
                }
            }
            CleanStep::RenameColumn { from, to } => {
                if !to.trim().is_empty() {
                    if let Some(h) = table.headers.iter_mut().find(|h| *h == from) {
                        *h = to.trim().to_string();
                    }
                }
            }
            CleanStep::AddSeqColumn { column_name } => {
                let name = if column_name.trim().is_empty() {
                    "序号".to_string()
                } else {
                    column_name.trim().to_string()
                };
                table.headers.insert(0, name);
                for (i, row) in table.rows.iter_mut().enumerate() {
                    row.insert(0, (i + 1).to_string());
                }
            }
            CleanStep::FilterRows {
                column_name,
                op,
                value,
                case_sensitive,
            } => {
                if let Some(ci) = table.headers.iter().position(|h| h == column_name) {
                    let compiled_re = if *op == FilterOp::Regex {
                        Some(
                            Regex::new(value).map_err(|e| {
                                CoreError::InvalidConfig(format!("筛选正则表达式无效：{e}"))
                            })?,
                        )
                    } else {
                        None
                    };
                    let target_num = value.trim().parse::<f64>().ok();
                    let cmp_val = if *case_sensitive {
                        value.clone()
                    } else {
                        value.to_lowercase()
                    };

                    table.rows.retain(|row| {
                        let raw = row.get(ci).map(|s| s.as_str()).unwrap_or("");
                        let cell = if *case_sensitive {
                            raw.to_string()
                        } else {
                            raw.to_lowercase()
                        };
                        match op {
                            FilterOp::Equals => cell.trim() == cmp_val.trim(),
                            FilterOp::NotEquals => cell.trim() != cmp_val.trim(),
                            FilterOp::Contains => cell.contains(&cmp_val),
                            FilterOp::NotContains => !cell.contains(&cmp_val),
                            FilterOp::StartsWith => cell.starts_with(&cmp_val),
                            FilterOp::IsEmpty => raw.trim().is_empty(),
                            FilterOp::NotEmpty => !raw.trim().is_empty(),
                            FilterOp::Regex => {
                                compiled_re.as_ref().is_some_and(|re| re.is_match(raw))
                            }
                            FilterOp::GreaterThan => match (raw.trim().parse::<f64>().ok(), target_num) {
                                (Some(a), Some(b)) => a > b,
                                _ => false,
                            },
                            FilterOp::LessThan => match (raw.trim().parse::<f64>().ok(), target_num) {
                                (Some(a), Some(b)) => a < b,
                                _ => false,
                            },
                        }
                    });
                }
            }
            CleanStep::Deduplicate { columns, mode } => {
                let idxs = resolve_col_indices(&table.headers, Some(columns));
                if !idxs.is_empty() {
                    let make_key = |row: &[String]| -> String {
                        idxs.iter()
                            .map(|&i| row.get(i).map(|s| s.trim()).unwrap_or(""))
                            .collect::<Vec<_>>()
                            .join("\u{1F}")
                    };

                    match mode {
                        DedupMode::KeepFirst => {
                            let mut seen = HashSet::new();
                            table.rows.retain(|row| seen.insert(make_key(row)));
                        }
                        DedupMode::KeepLast => {
                            let mut seen = HashSet::new();
                            let mut kept = Vec::new();
                            for row in table.rows.into_iter().rev() {
                                if seen.insert(make_key(&row)) {
                                    kept.push(row);
                                }
                            }
                            kept.reverse();
                            table.rows = kept;
                        }
                        DedupMode::OnlyDuplicates => {
                            let mut counts: HashMap<String, usize> = HashMap::new();
                            for row in &table.rows {
                                *counts.entry(make_key(row)).or_insert(0) += 1;
                            }
                            let mut dups: Vec<(String, Vec<String>)> = table
                                .rows
                                .into_iter()
                                .filter_map(|row| {
                                    let k = make_key(&row);
                                    if counts.get(&k).copied().unwrap_or(0) > 1 {
                                        Some((k, row))
                                    } else {
                                        None
                                    }
                                })
                                .collect();
                            dups.sort_by(|a, b| a.0.cmp(&b.0));
                            table.rows = dups.into_iter().map(|(_, r)| r).collect();
                        }
                    }
                }
            }
            CleanStep::MaskSensitive {
                column_name,
                preset,
                custom_start,
                custom_end,
            } => {
                if let Some(ci) = table.headers.iter().position(|h| h == column_name) {
                    for row in &mut table.rows {
                        if let Some(cell) = row.get_mut(ci) {
                            *cell = apply_mask(cell, *preset, *custom_start, *custom_end);
                        }
                    }
                }
            }
            CleanStep::ReplaceText {
                column_name,
                pattern,
                replacement,
                use_regex,
            } => {
                if !pattern.is_empty() {
                    let idxs = match column_name.as_deref().filter(|s| !s.is_empty()) {
                        Some(col) => resolve_col_indices(&table.headers, Some(&[col.to_string()])),
                        None => (0..table.headers.len()).collect(),
                    };
                    if *use_regex {
                        let re = Regex::new(pattern).map_err(|e| {
                            CoreError::InvalidConfig(format!("替换正则表达式无效：{e}"))
                        })?;
                        for row in &mut table.rows {
                            for &ci in &idxs {
                                if let Some(cell) = row.get_mut(ci) {
                                    *cell = re.replace_all(cell, replacement.as_str()).into_owned();
                                }
                            }
                        }
                    } else {
                        for row in &mut table.rows {
                            for &ci in &idxs {
                                if let Some(cell) = row.get_mut(ci) {
                                    if cell.contains(pattern.as_str()) {
                                        *cell = cell.replace(pattern.as_str(), replacement.as_str());
                                    }
                                }
                            }
                        }
                    }
                }
            }
            CleanStep::ChangeCase { column_name, mode } => {
                if let Some(ci) = table.headers.iter().position(|h| h == column_name) {
                    for row in &mut table.rows {
                        if let Some(cell) = row.get_mut(ci) {
                            *cell = match mode {
                                CaseMode::Upper => cell.to_uppercase(),
                                CaseMode::Lower => cell.to_lowercase(),
                            };
                        }
                    }
                }
            }
        }
    }

    Ok(table)
}

/// Preview the result of applying cleaning steps to a source file.
pub fn preview_clean<R: Read + Seek>(
    reader: R,
    file_name: &str,
    input_opts: &InputOptions,
    steps: &[CleanStep],
    limit: usize,
) -> CoreResult<CleanPreviewResult> {
    let table = read_table_source(reader, file_name, input_opts, None)?;
    let original_rows = table.rows.len();
    let cleaned = apply_clean_steps(table, steps, None)?;
    let result_rows = cleaned.rows.len();
    let cap = limit.max(1);
    let truncated = result_rows > cap;
    let rows = cleaned.rows.into_iter().take(cap).collect();

    Ok(CleanPreviewResult {
        headers: cleaned.headers,
        rows,
        original_rows,
        result_rows,
        truncated,
    })
}

/// Execute cleaning pipeline and write output file.
pub fn execute_clean<R, F>(
    reader: R,
    file_name: &str,
    input_opts: &InputOptions,
    config: &CleanConfig,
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

    report("reading", 0, None, "正在读取源数据…".to_string());
    let table = read_table_source(reader, file_name, input_opts, cancel)?;
    let orig_count = table.rows.len();

    report(
        "cleaning",
        0,
        Some(orig_count),
        format!("正在执行 {} 个清洗步骤…", config.steps.len()),
    );
    let cleaned = apply_clean_steps(table, &config.steps, cancel)?;
    let out_count = cleaned.rows.len();

    fs::create_dir_all(output_dir)?;
    let stem = sanitize_filename(&config.output_name);

    report("writing", out_count, Some(out_count), "正在写出清洗结果…".to_string());
    let (out_file, bytes) = match config.output_format {
        OutputFormat::Xlsx => (
            format!("{stem}.xlsx"),
            build_xlsx_bytes(
                &[("清洗结果".to_string(), cleaned.headers, cleaned.rows)],
                &config.excel_style,
            )?,
        ),
        OutputFormat::Csv | OutputFormat::Txt => {
            let ext = if config.output_format == OutputFormat::Txt {
                "txt"
            } else {
                "csv"
            };
            (
                format!("{stem}.{ext}"),
                build_csv_bytes(&cleaned.headers, &cleaned.rows, &config.csv_options)?,
            )
        }
    };

    let full_path = output_dir.join(&out_file);
    fs::write(&full_path, bytes)?;
    report("done", out_count, Some(out_count), "清洗完成".to_string());

    Ok(TaskResult {
        output_path: full_path.to_string_lossy().into_owned(),
        is_zip: false,
        generated_files: vec![out_file],
        total_rows: out_count,
        group_count: 1,
        elapsed_ms: start.elapsed().as_millis() as u64,
        summary: format!(
            "清洗完成：原始 {orig_count} 行 → 输出 {out_count} 行（执行 {} 步）",
            config.steps.len()
        ),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn masks_sensitive_fields_and_finds_duplicates() {
        let table = TableData {
            headers: vec!["姓名".into(), "证件号".into(), "手机号".into()],
            rows: vec![
                vec![" 张三 ".into(), "11010519491231002x".into(), "13800138000".into()],
                vec!["李四".into(), "000000200001010001".into(), "13900139000".into()],
                vec!["张三".into(), "000000200001010002".into(), "13700137000".into()],
            ],
            sheet_name: None,
        };

        let steps = vec![
            CleanStep::TrimWhitespace { columns: None },
            CleanStep::ChangeCase {
                column_name: "证件号".into(),
                mode: CaseMode::Upper,
            },
            CleanStep::Deduplicate {
                columns: vec!["姓名".into()],
                mode: DedupMode::OnlyDuplicates,
            },
            CleanStep::MaskSensitive {
                column_name: "证件号".into(),
                preset: MaskPreset::IdCard,
                custom_start: None,
                custom_end: None,
            },
            CleanStep::MaskSensitive {
                column_name: "手机号".into(),
                preset: MaskPreset::Phone,
                custom_start: None,
                custom_end: None,
            },
        ];

        let out = apply_clean_steps(table, &steps, None).unwrap();
        assert_eq!(out.rows.len(), 2);
        assert_eq!(out.rows[0][0], "张三");
        assert_eq!(out.rows[0][1], "1*************002X");
        assert_eq!(out.rows[0][2], "138****8000");
    }
}
