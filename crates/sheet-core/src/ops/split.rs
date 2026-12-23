use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{Read, Seek};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;

use chrono::Datelike;
use serde::{Deserialize, Serialize};

use crate::error::{CoreError, CoreResult};
use crate::io::reader::{read_table_source, stream_source_rows};
use crate::io::writer::{
    OutputSink, build_csv_bytes, build_xlsx_bytes, sanitize_filename,
};
use crate::io::text_guard::sanitize_sheet_name;
use crate::model::{
    CsvWriteOptions, ExcelStyleOptions, InputOptions, OutputFormat, ProgressUpdate, TaskResult,
    default_true,
};
use crate::ops::date_parse::{DateGranularity, date_bucket_label, parse_flexible_date};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum SplitMode {
    Rows {
        max_rows: usize,
    },
    Column {
        column_name: String,
        #[serde(default)]
        skip_empty: bool,
        #[serde(default = "default_empty_label")]
        empty_label: String,
    },
    Date {
        column_name: String,
        granularity: DateGranularity,
        #[serde(default = "default_one")]
        custom_months: u32,
        custom_format: Option<String>,
    },
}

fn default_empty_label() -> String {
    "未分类".to_string()
}

fn default_one() -> u32 {
    1
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SplitOutputTarget {
    MultiSheet,
    MultiFile,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SplitConfig {
    pub mode: SplitMode,
    pub output_target: SplitOutputTarget,
    #[serde(default = "default_xlsx")]
    pub output_format: OutputFormat,
    #[serde(default)]
    pub csv_options: CsvWriteOptions,
    #[serde(default)]
    pub excel_style: ExcelStyleOptions,
    #[serde(default)]
    pub package_zip: bool,
    #[serde(default = "default_name_template")]
    pub name_template: String,
    #[serde(default)]
    pub add_seq_col: bool,
    pub selected_columns: Option<Vec<String>>,
    #[serde(default = "default_true")]
    pub sort_groups: bool,
}

fn default_xlsx() -> OutputFormat {
    OutputFormat::Xlsx
}

fn default_name_template() -> String {
    "{group}_{name}".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SplitGroupSummary {
    pub label: String,
    pub row_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SplitDryRunResult {
    pub total_rows: usize,
    pub group_count: usize,
    pub groups: Vec<SplitGroupSummary>,
    pub truncated_groups: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SplitPreviewGroup {
    pub label: String,
    pub output_name: String,
    pub row_count: usize,
    pub rows: Vec<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SplitPreviewResult {
    pub total_rows: usize,
    pub group_count: usize,
    pub headers: Vec<String>,
    pub output_summary: String,
    pub primary_output_name: String,
    pub groups: Vec<SplitPreviewGroup>,
    pub truncated_groups: usize,
}

fn resolve_column_projection(
    headers: &[String],
    selected: Option<&[String]>,
    add_seq_col: bool,
) -> CoreResult<(Vec<usize>, Vec<String>)> {
    let indices: Vec<usize> = if let Some(sel) = selected.filter(|s| !s.is_empty()) {
        let mut idx = Vec::with_capacity(sel.len());
        for name in sel {
            if let Some(pos) = headers.iter().position(|h| h == name) {
                idx.push(pos);
            }
        }
        if idx.is_empty() {
            (0..headers.len()).collect()
        } else {
            idx
        }
    } else {
        (0..headers.len()).collect()
    };

    let mut out_headers = Vec::with_capacity(indices.len() + usize::from(add_seq_col));
    if add_seq_col {
        out_headers.push("序号".to_string());
    }
    for &i in &indices {
        out_headers.push(headers[i].clone());
    }
    Ok((indices, out_headers))
}

fn project_rows(rows: &[Vec<String>], indices: &[usize], add_seq_col: bool) -> Vec<Vec<String>> {
    rows.iter()
        .enumerate()
        .map(|(row_idx, r)| {
            let mut out = Vec::with_capacity(indices.len() + usize::from(add_seq_col));
            if add_seq_col {
                out.push((row_idx + 1).to_string());
            }
            for &col_i in indices {
                out.push(r.get(col_i).cloned().unwrap_or_default());
            }
            out
        })
        .collect()
}

fn render_filename(
    template: &str,
    base_name: &str,
    group_label: &str,
    index: usize,
    ext: &str,
    used: &mut HashSet<String>,
) -> String {
    let tpl = if template.trim().is_empty() {
        "{group}_{name}"
    } else {
        template.trim()
    };
    let rendered = tpl
        .replace("{group}", group_label)
        .replace("{name}", base_name)
        .replace("{index}", &format!("{:04}", index));
    let stem = sanitize_filename(&rendered);

    let candidate = format!("{stem}.{ext}");
    if used.insert(candidate.to_lowercase()) {
        return candidate;
    }
    let mut seq = 2usize;
    loop {
        let next = format!("{stem}_{seq}.{ext}");
        if used.insert(next.to_lowercase()) {
            return next;
        }
        seq += 1;
    }
}

fn file_stem(file_name: &str) -> String {
    Path::new(file_name)
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "output".to_string())
}

/// Compute an exact full-file dry-run summary for split configuration.
pub fn dry_run_split<R: Read + Seek>(
    reader: R,
    file_name: &str,
    input_opts: &InputOptions,
    config: &SplitConfig,
    cancel: Option<&AtomicBool>,
) -> CoreResult<SplitDryRunResult> {
    match &config.mode {
        SplitMode::Rows { max_rows } => {
            let chunk = (*max_rows).max(1);
            let mut total = 0usize;
            stream_source_rows(
                reader,
                file_name,
                input_opts,
                cancel,
                |_| Ok(()),
                |_, _| {
                    total += 1;
                    Ok(())
                },
            )?;
            let group_count = if total == 0 { 0 } else { total.div_ceil(chunk) };
            let mut groups = Vec::new();
            for i in 0..group_count.min(20) {
                let rows_in_part = if i + 1 == group_count {
                    total - i * chunk
                } else {
                    chunk
                };
                groups.push(SplitGroupSummary {
                    label: format!("第 {:04} 份", i + 1),
                    row_count: rows_in_part,
                });
            }
            Ok(SplitDryRunResult {
                total_rows: total,
                group_count,
                truncated_groups: group_count.saturating_sub(groups.len()),
                groups,
            })
        }
        SplitMode::Column {
            column_name,
            skip_empty,
            empty_label,
        } => {
            let mut counts: HashMap<String, usize> = HashMap::new();
            let mut order: Vec<String> = Vec::new();
            let mut total = 0usize;

            stream_source_rows(
                reader,
                file_name,
                input_opts,
                cancel,
                |headers| {
                    headers
                        .iter()
                        .position(|h| h == column_name)
                        .ok_or_else(|| {
                            CoreError::InvalidConfig(format!("拆分列「{column_name}」不存在"))
                        })
                },
                |&idx, row| {
                    let val = row.get(idx).map(|s| s.trim()).unwrap_or("");
                    if val.is_empty() && *skip_empty {
                        return Ok(());
                    }
                    let key = if val.is_empty() {
                        empty_label.clone()
                    } else {
                        val.to_string()
                    };
                    if !counts.contains_key(&key) {
                        order.push(key.clone());
                    }
                    *counts.entry(key).or_insert(0) += 1;
                    total += 1;
                    Ok(())
                },
            )?;

            if config.sort_groups {
                order.sort();
            }
            let group_count = order.len();
            let groups = order
                .into_iter()
                .take(20)
                .map(|k| SplitGroupSummary {
                    row_count: counts[&k],
                    label: k,
                })
                .collect::<Vec<_>>();

            Ok(SplitDryRunResult {
                total_rows: total,
                group_count,
                truncated_groups: group_count.saturating_sub(groups.len()),
                groups,
            })
        }
        SplitMode::Date {
            column_name,
            granularity,
            custom_months,
            custom_format,
        } => {
            let table = read_table_source(reader, file_name, input_opts, cancel)?;
            let col_idx = table
                .headers
                .iter()
                .position(|h| h == column_name)
                .ok_or_else(|| {
                    CoreError::InvalidConfig(format!("日期列「{column_name}」不存在"))
                })?;

            let parsed_dates: Vec<_> = table
                .rows
                .iter()
                .map(|r| {
                    r.get(col_idx)
                        .and_then(|v| parse_flexible_date(v, custom_format.as_deref()))
                })
                .collect();

            let anchor = parsed_dates
                .iter()
                .flatten()
                .map(|d| d.year() * 12 + (d.month() as i32 - 1))
                .min();

            let mut counts: HashMap<String, usize> = HashMap::new();
            for d_opt in parsed_dates {
                let key = match d_opt {
                    Some(d) => date_bucket_label(d, *granularity, *custom_months, anchor),
                    None => "无效日期".to_string(),
                };
                *counts.entry(key).or_insert(0) += 1;
            }
            let mut keys: Vec<String> = counts.keys().cloned().collect();
            keys.sort();
            let group_count = keys.len();
            let groups = keys
                .into_iter()
                .take(20)
                .map(|k| SplitGroupSummary {
                    row_count: counts[&k],
                    label: k,
                })
                .collect::<Vec<_>>();

            Ok(SplitDryRunResult {
                total_rows: table.rows.len(),
                group_count,
                truncated_groups: group_count.saturating_sub(groups.len()),
                groups,
            })
        }
    }
}

/// Compute an exact full-file split preview with exact output names and projected sample rows.
pub fn preview_split<R: Read + Seek>(
    reader: R,
    file_name: &str,
    input_opts: &InputOptions,
    config: &SplitConfig,
    max_groups: usize,
    rows_per_group: usize,
    cancel: Option<&AtomicBool>,
) -> CoreResult<SplitPreviewResult> {
    let g_cap = max_groups.max(1);
    let r_cap = rows_per_group.max(1);
    let stem = file_stem(file_name);
    let safe_stem = sanitize_filename(&stem);
    let ext = match config.output_format {
        OutputFormat::Xlsx => "xlsx",
        OutputFormat::Csv => "csv",
        OutputFormat::Txt => "txt",
    };

    let build_output_meta = |group_count: usize| -> (String, String) {
        match config.output_target {
            SplitOutputTarget::MultiSheet => {
                let name = format!("{safe_stem}_分表.xlsx");
                let summary = format!("将生成包含 {group_count} 个工作表的 Excel：{name}");
                (name, summary)
            }
            SplitOutputTarget::MultiFile if config.package_zip => {
                let name = format!("{safe_stem}_拆分.zip");
                let summary = format!("将生成 {group_count} 个 .{ext} 文件并打包为 {name}");
                (name, summary)
            }
            SplitOutputTarget::MultiFile => {
                let name = format!("{group_count} 个 .{ext} 文件");
                let summary = format!("将向输出文件夹写入 {group_count} 个 .{ext} 文件");
                (name, summary)
            }
        }
    };

    let compute_out_name = |raw_label: &str,
                            part_num: usize,
                            used_sheets: &mut HashSet<String>,
                            used_files: &mut HashSet<String>|
     -> String {
        match config.output_target {
            SplitOutputTarget::MultiSheet => sanitize_sheet_name(raw_label, used_sheets),
            SplitOutputTarget::MultiFile => render_filename(
                &config.name_template,
                &stem,
                raw_label,
                part_num,
                ext,
                used_files,
            ),
        }
    };

    match &config.mode {
        SplitMode::Rows { max_rows } => {
            let chunk = (*max_rows).max(1);
            let mut total = 0usize;
            let mut group_samples: Vec<Vec<Vec<String>>> = Vec::new();

            let ((_, out_headers), _) = stream_source_rows(
                reader,
                file_name,
                input_opts,
                cancel,
                |headers| {
                    resolve_column_projection(
                        &headers,
                        config.selected_columns.as_deref(),
                        config.add_seq_col,
                    )
                },
                |(col_indices, _), row| {
                    let group_idx = total / chunk;
                    let row_in_group = total % chunk;
                    total += 1;

                    if group_idx < g_cap && row_in_group < r_cap {
                        if group_samples.len() <= group_idx {
                            group_samples.resize_with(group_idx + 1, Vec::new);
                        }
                        let mut projected = Vec::with_capacity(
                            col_indices.len() + usize::from(config.add_seq_col),
                        );
                        if config.add_seq_col {
                            projected.push((row_in_group + 1).to_string());
                        }
                        for &ci in col_indices {
                            projected.push(row.get(ci).cloned().unwrap_or_default());
                        }
                        group_samples[group_idx].push(projected);
                    }
                    Ok(())
                },
            )?;

            let group_count = if total == 0 { 0 } else { total.div_ceil(chunk) };
            let mut used_sheets = HashSet::new();
            let mut used_files = HashSet::new();
            let mut groups = Vec::with_capacity(group_count.min(g_cap));

            for i in 0..group_count.min(g_cap) {
                let rows_in_part = if i + 1 == group_count {
                    total - i * chunk
                } else {
                    chunk
                };
                let label = format!("第 {:04} 份", i + 1);
                let out_token = match config.output_target {
                    SplitOutputTarget::MultiSheet => format!("Part_{:04}", i + 1),
                    SplitOutputTarget::MultiFile => format!("{:04}", i + 1),
                };
                let output_name =
                    compute_out_name(&out_token, i + 1, &mut used_sheets, &mut used_files);
                let rows = group_samples.get_mut(i).map(std::mem::take).unwrap_or_default();
                groups.push(SplitPreviewGroup {
                    label,
                    output_name,
                    row_count: rows_in_part,
                    rows,
                });
            }

            let (primary_output_name, output_summary) = build_output_meta(group_count);
            Ok(SplitPreviewResult {
                total_rows: total,
                group_count,
                headers: out_headers,
                output_summary,
                primary_output_name,
                truncated_groups: group_count.saturating_sub(groups.len()),
                groups,
            })
        }
        SplitMode::Column {
            column_name,
            skip_empty,
            empty_label,
        } => {
            let mut counts: HashMap<String, usize> = HashMap::new();
            let mut order: Vec<String> = Vec::new();
            let mut samples: HashMap<String, Vec<Vec<String>>> = HashMap::new();
            let mut total = 0usize;

            let ((_, _, out_headers), _) = stream_source_rows(
                reader,
                file_name,
                input_opts,
                cancel,
                |headers| {
                    let split_idx = headers
                        .iter()
                        .position(|h| h == column_name)
                        .ok_or_else(|| {
                            CoreError::InvalidConfig(format!("拆分列「{column_name}」不存在"))
                        })?;
                    let (col_indices, out_headers) = resolve_column_projection(
                        &headers,
                        config.selected_columns.as_deref(),
                        config.add_seq_col,
                    )?;
                    Ok((split_idx, col_indices, out_headers))
                },
                |(split_idx, col_indices, _), row| {
                    let val = row.get(*split_idx).map(|s| s.trim()).unwrap_or("");
                    if val.is_empty() && *skip_empty {
                        return Ok(());
                    }
                    let key = if val.is_empty() {
                        empty_label.clone()
                    } else {
                        val.to_string()
                    };
                    let entry = counts.entry(key.clone()).or_insert_with(|| {
                        order.push(key.clone());
                        0
                    });
                    *entry += 1;
                    let count_now = *entry;
                    total += 1;

                    let should_track = if samples.contains_key(&key) {
                        true
                    } else if samples.len() < g_cap {
                        true
                    } else if config.sort_groups {
                        if let Some(max_key) = samples.keys().max().cloned() {
                            if key < max_key {
                                samples.remove(&max_key);
                                true
                            } else {
                                false
                            }
                        } else {
                            false
                        }
                    } else {
                        false
                    };

                    if should_track && count_now <= r_cap {
                        let mut projected = Vec::with_capacity(
                            col_indices.len() + usize::from(config.add_seq_col),
                        );
                        if config.add_seq_col {
                            projected.push(count_now.to_string());
                        }
                        for &ci in col_indices {
                            projected.push(row.get(ci).cloned().unwrap_or_default());
                        }
                        samples.entry(key).or_default().push(projected);
                    }
                    Ok(())
                },
            )?;

            if config.sort_groups {
                order.sort();
            }
            let group_count = order.len();
            let mut used_sheets = HashSet::new();
            let mut used_files = HashSet::new();
            let groups: Vec<SplitPreviewGroup> = order
                .into_iter()
                .take(g_cap)
                .enumerate()
                .map(|(idx, k)| {
                    let output_name =
                        compute_out_name(&k, idx + 1, &mut used_sheets, &mut used_files);
                    let row_count = counts[&k];
                    let rows = samples.remove(&k).unwrap_or_default();
                    SplitPreviewGroup {
                        label: k,
                        output_name,
                        row_count,
                        rows,
                    }
                })
                .collect();

            let (primary_output_name, output_summary) = build_output_meta(group_count);
            Ok(SplitPreviewResult {
                total_rows: total,
                group_count,
                headers: out_headers,
                output_summary,
                primary_output_name,
                truncated_groups: group_count.saturating_sub(groups.len()),
                groups,
            })
        }
        SplitMode::Date {
            column_name,
            granularity,
            custom_months,
            custom_format,
        } => {
            let table = read_table_source(reader, file_name, input_opts, cancel)?;
            let col_idx = table
                .headers
                .iter()
                .position(|h| h == column_name)
                .ok_or_else(|| {
                    CoreError::InvalidConfig(format!("日期列「{column_name}」不存在"))
                })?;
            let (col_indices, out_headers) = resolve_column_projection(
                &table.headers,
                config.selected_columns.as_deref(),
                config.add_seq_col,
            )?;

            let parsed_dates: Vec<_> = table
                .rows
                .iter()
                .map(|r| {
                    r.get(col_idx)
                        .and_then(|v| parse_flexible_date(v, custom_format.as_deref()))
                })
                .collect();

            let anchor = parsed_dates
                .iter()
                .flatten()
                .map(|d| d.year() * 12 + (d.month() as i32 - 1))
                .min();

            let mut counts: HashMap<String, usize> = HashMap::new();
            let mut samples: HashMap<String, Vec<Vec<String>>> = HashMap::new();
            let total = table.rows.len();

            for (row, d_opt) in table.rows.into_iter().zip(parsed_dates.into_iter()) {
                let key = match d_opt {
                    Some(d) => date_bucket_label(d, *granularity, *custom_months, anchor),
                    None => "无效日期".to_string(),
                };
                let count_now = {
                    let c = counts.entry(key.clone()).or_insert(0);
                    *c += 1;
                    *c
                };
                if count_now <= r_cap {
                    let mut projected = Vec::with_capacity(
                        col_indices.len() + usize::from(config.add_seq_col),
                    );
                    if config.add_seq_col {
                        projected.push(count_now.to_string());
                    }
                    for &ci in &col_indices {
                        projected.push(row.get(ci).cloned().unwrap_or_default());
                    }
                    samples.entry(key).or_default().push(projected);
                }
            }

            let mut keys: Vec<String> = counts.keys().cloned().collect();
            keys.sort();
            let group_count = keys.len();
            let mut used_sheets = HashSet::new();
            let mut used_files = HashSet::new();
            let groups: Vec<SplitPreviewGroup> = keys
                .into_iter()
                .take(g_cap)
                .enumerate()
                .map(|(idx, k)| {
                    let output_name =
                        compute_out_name(&k, idx + 1, &mut used_sheets, &mut used_files);
                    let row_count = counts[&k];
                    let rows = samples.remove(&k).unwrap_or_default();
                    SplitPreviewGroup {
                        label: k,
                        output_name,
                        row_count,
                        rows,
                    }
                })
                .collect();

            let (primary_output_name, output_summary) = build_output_meta(group_count);
            Ok(SplitPreviewResult {
                total_rows: total,
                group_count,
                headers: out_headers,
                output_summary,
                primary_output_name,
                truncated_groups: group_count.saturating_sub(groups.len()),
                groups,
            })
        }
    }
}

/// Execute split task into target output directory (or single file / ZIP archive).
pub fn execute_split<R, F>(
    reader: R,
    file_name: &str,
    input_opts: &InputOptions,
    config: &SplitConfig,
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
    let stem = file_stem(file_name);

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

    // Fast low-memory streaming path: ByRows -> MultiFile!
    if let (SplitMode::Rows { max_rows }, SplitOutputTarget::MultiFile) =
        (&config.mode, config.output_target)
    {
        let chunk_size = (*max_rows).max(1);
        let ext = match config.output_format {
            OutputFormat::Xlsx => "xlsx",
            OutputFormat::Csv => "csv",
            OutputFormat::Txt => "txt",
        };
        let mut sink = if config.package_zip {
            let zip_path = output_dir.join(format!("{}_拆分.zip", sanitize_filename(&stem)));
            OutputSink::create_zip(&zip_path)?
        } else {
            OutputSink::create_directory(output_dir)?
        };

        let mut buffer: Vec<Vec<String>> = Vec::with_capacity(chunk_size.min(65536));
        let mut part_idx = 0usize;
        let mut total_written = 0usize;
        let mut used_names = HashSet::new();

        let flush_chunk = |part_num: usize,
                           rows: &[Vec<String>],
                           headers: &[String],
                           sink: &mut OutputSink,
                           used: &mut HashSet<String>|
         -> CoreResult<()> {
            let label = format!("{:04}", part_num);
            let out_name = render_filename(
                &config.name_template,
                &stem,
                &label,
                part_num,
                ext,
                used,
            );
            let bytes = match config.output_format {
                OutputFormat::Xlsx => {
                    build_xlsx_bytes(&[(format!("Part_{part_num}"), headers.to_vec(), rows.to_vec())], &config.excel_style)?
                }
                OutputFormat::Csv | OutputFormat::Txt => {
                    build_csv_bytes(headers, rows, &config.csv_options)?
                }
            };
            sink.write_entry(&out_name, &bytes)
        };

        report("reading", 0, None, "正在流式读取并分片写出…".to_string());

        let ((_, out_headers), _) = stream_source_rows(
            reader,
            file_name,
            input_opts,
            cancel,
            |headers| {
                resolve_column_projection(
                    &headers,
                    config.selected_columns.as_deref(),
                    config.add_seq_col,
                )
            },
            |(col_indices, out_headers), row| {
                let mut projected = Vec::with_capacity(col_indices.len() + usize::from(config.add_seq_col));
                if config.add_seq_col {
                    projected.push((buffer.len() + 1).to_string());
                }
                for &ci in col_indices {
                    projected.push(row.get(ci).cloned().unwrap_or_default());
                }
                buffer.push(projected);

                if buffer.len() >= chunk_size {
                    part_idx += 1;
                    flush_chunk(part_idx, &buffer, out_headers, &mut sink, &mut used_names)?;
                    total_written += buffer.len();
                    buffer.clear();
                    report(
                        "writing",
                        total_written,
                        None,
                        format!("已写出第 {part_idx} 份（累计 {total_written} 行）"),
                    );
                }
                Ok(())
            },
        )?;

        if !buffer.is_empty() {
            part_idx += 1;
            flush_chunk(part_idx, &buffer, &out_headers, &mut sink, &mut used_names)?;
            total_written += buffer.len();
            buffer.clear();
        }

        let (out_path, is_zip, generated) = sink.finish()?;
        report("done", total_written, Some(total_written), "拆分完成".to_string());
        return Ok(TaskResult {
            output_path: out_path,
            is_zip,
            group_count: part_idx,
            generated_files: generated,
            total_rows: total_written,
            elapsed_ms: start.elapsed().as_millis() as u64,
            summary: format!("已拆分为 {part_idx} 个文件，共 {total_written} 行"),
        });
    }

    // Grouped path (ByColumn / ByDate / MultiSheet)
    report("reading", 0, None, "正在读取源数据…".to_string());
    let table = read_table_source(reader, file_name, input_opts, cancel)?;
    let (col_indices, out_headers) = resolve_column_projection(
        &table.headers,
        config.selected_columns.as_deref(),
        config.add_seq_col,
    )?;

    let grouped: Vec<(String, Vec<Vec<String>>)> = match &config.mode {
        SplitMode::Rows { max_rows } => {
            let chunk = (*max_rows).max(1);
            table
                .rows
                .chunks(chunk)
                .enumerate()
                .map(|(i, slice)| {
                    (
                        format!("Part_{:04}", i + 1),
                        project_rows(slice, &col_indices, config.add_seq_col),
                    )
                })
                .collect()
        }
        SplitMode::Column {
            column_name,
            skip_empty,
            empty_label,
        } => {
            let col_idx = table
                .headers
                .iter()
                .position(|h| h == column_name)
                .ok_or_else(|| {
                    CoreError::InvalidConfig(format!("拆分列「{column_name}」不存在"))
                })?;

            let mut map: HashMap<String, Vec<Vec<String>>> = HashMap::new();
            let mut order: Vec<String> = Vec::new();
            for (idx, row) in table.rows.into_iter().enumerate() {
                if let Some(flag) = cancel {
                    if idx % 2048 == 0 && flag.load(Ordering::Relaxed) {
                        return Err(CoreError::Cancelled);
                    }
                }
                let raw = row.get(col_idx).map(|s| s.trim()).unwrap_or("");
                if raw.is_empty() && *skip_empty {
                    continue;
                }
                let key = if raw.is_empty() {
                    empty_label.clone()
                } else {
                    raw.to_string()
                };
                if !map.contains_key(&key) {
                    order.push(key.clone());
                }
                map.entry(key).or_default().push(row);
            }
            if config.sort_groups {
                order.sort();
            }
            order
                .into_iter()
                .map(|k| {
                    let rows = map.remove(&k).unwrap_or_default();
                    let projected = project_rows(&rows, &col_indices, config.add_seq_col);
                    (k, projected)
                })
                .collect()
        }
        SplitMode::Date {
            column_name,
            granularity,
            custom_months,
            custom_format,
        } => {
            let col_idx = table
                .headers
                .iter()
                .position(|h| h == column_name)
                .ok_or_else(|| {
                    CoreError::InvalidConfig(format!("日期列「{column_name}」不存在"))
                })?;

            let parsed: Vec<_> = table
                .rows
                .iter()
                .map(|r| {
                    r.get(col_idx)
                        .and_then(|v| parse_flexible_date(v, custom_format.as_deref()))
                })
                .collect();

            let anchor = parsed
                .iter()
                .flatten()
                .map(|d| d.year() * 12 + (d.month() as i32 - 1))
                .min();

            let mut map: HashMap<String, Vec<Vec<String>>> = HashMap::new();
            for (row, d_opt) in table.rows.into_iter().zip(parsed.into_iter()) {
                let key = match d_opt {
                    Some(d) => date_bucket_label(d, *granularity, *custom_months, anchor),
                    None => "无效日期".to_string(),
                };
                map.entry(key).or_default().push(row);
            }
            let mut keys: Vec<String> = map.keys().cloned().collect();
            keys.sort();
            keys.into_iter()
                .map(|k| {
                    let rows = map.remove(&k).unwrap_or_default();
                    let projected = project_rows(&rows, &col_indices, config.add_seq_col);
                    (k, projected)
                })
                .collect()
        }
    };

    if grouped.is_empty() {
        return Err(CoreError::InvalidConfig("没有可输出的数据行".to_string()));
    }

    let total_rows: usize = grouped.iter().map(|(_, r)| r.len()).sum();
    let group_count = grouped.len();

    match config.output_target {
        SplitOutputTarget::MultiSheet => {
            report(
                "writing",
                0,
                Some(total_rows),
                format!("正在写入 {group_count} 个工作表…"),
            );
            fs::create_dir_all(output_dir)?;
            let out_filename = format!("{}_分表.xlsx", sanitize_filename(&stem));
            let full_path = output_dir.join(&out_filename);

            let sheets: Vec<(String, Vec<String>, Vec<Vec<String>>)> = grouped
                .into_iter()
                .map(|(name, rows)| (name, out_headers.clone(), rows))
                .collect();
            let bytes = build_xlsx_bytes(&sheets, &config.excel_style)?;
            fs::write(&full_path, bytes)?;

            report("done", total_rows, Some(total_rows), "拆分完成".to_string());
            Ok(TaskResult {
                output_path: full_path.to_string_lossy().into_owned(),
                is_zip: false,
                generated_files: vec![out_filename],
                total_rows,
                group_count,
                elapsed_ms: start.elapsed().as_millis() as u64,
                summary: format!("已生成包含 {group_count} 个工作表的 Excel，共 {total_rows} 行"),
            })
        }
        SplitOutputTarget::MultiFile => {
            let ext = match config.output_format {
                OutputFormat::Xlsx => "xlsx",
                OutputFormat::Csv => "csv",
                OutputFormat::Txt => "txt",
            };
            let mut sink = if config.package_zip {
                let zip_path = output_dir.join(format!("{}_拆分.zip", sanitize_filename(&stem)));
                OutputSink::create_zip(&zip_path)?
            } else {
                OutputSink::create_directory(output_dir)?
            };

            let mut used_names = HashSet::new();
            let mut written_rows = 0usize;

            for (idx, (label, rows)) in grouped.into_iter().enumerate() {
                if let Some(flag) = cancel {
                    if flag.load(Ordering::Relaxed) {
                        return Err(CoreError::Cancelled);
                    }
                }
                let out_name = render_filename(
                    &config.name_template,
                    &stem,
                    &label,
                    idx + 1,
                    ext,
                    &mut used_names,
                );
                let bytes = match config.output_format {
                    OutputFormat::Xlsx => build_xlsx_bytes(
                        &[(label.clone(), out_headers.clone(), rows.clone())],
                        &config.excel_style,
                    )?,
                    OutputFormat::Csv | OutputFormat::Txt => {
                        build_csv_bytes(&out_headers, &rows, &config.csv_options)?
                    }
                };
                sink.write_entry(&out_name, &bytes)?;
                written_rows += rows.len();
                report(
                    "writing",
                    written_rows,
                    Some(total_rows),
                    format!("已写出 {}/{}（{}）", idx + 1, group_count, out_name),
                );
            }

            let (out_path, is_zip, generated) = sink.finish()?;
            report("done", total_rows, Some(total_rows), "拆分完成".to_string());
            Ok(TaskResult {
                output_path: out_path,
                is_zip,
                generated_files: generated,
                total_rows,
                group_count,
                elapsed_ms: start.elapsed().as_millis() as u64,
                summary: if is_zip {
                    format!("已将 {group_count} 个拆分文件打包为 ZIP，共 {total_rows} 行")
                } else {
                    format!("已拆分为 {group_count} 个文件，共 {total_rows} 行")
                },
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;

    use tempfile::tempdir;

    use super::*;
    use crate::io::reader::preview_path;

    #[test]
    fn splits_by_column_into_multisheet_and_zip() {
        let csv_data = "部门,姓名,证件号,日期\n研发部,张三,11010519491231002X,2025-02-14\n产品部,李四,000000200001010001,2025-03-01\n研发部,王五,000000200001010002,2025-02-20\n";
        let dir = tempdir().unwrap();

        let cfg = SplitConfig {
            mode: SplitMode::Column {
                column_name: "部门".to_string(),
                skip_empty: true,
                empty_label: "未分类".to_string(),
            },
            output_target: SplitOutputTarget::MultiSheet,
            output_format: OutputFormat::Xlsx,
            csv_options: CsvWriteOptions::default(),
            excel_style: ExcelStyleOptions::default(),
            package_zip: false,
            name_template: "{group}_{name}".to_string(),
            add_seq_col: true,
            selected_columns: Some(vec!["部门".to_string(), "姓名".to_string()]),
            sort_groups: true,
        };

        let res = execute_split(
            Cursor::new(csv_data.as_bytes()),
            "部门明细.csv",
            &InputOptions::default(),
            &cfg,
            dir.path(),
            "t1",
            None,
            |_| {},
        )
        .unwrap();

        assert_eq!(res.group_count, 2);
        assert_eq!(res.total_rows, 3);
        let preview = preview_path(Path::new(&res.output_path), &InputOptions::default()).unwrap();
        assert_eq!(preview.inspection.sheets.len(), 2);
        assert_eq!(preview.columns[0].name, "序号");
        assert_eq!(preview.rows.len(), 1);

        // Now test MultiFile + ZIP packaging
        let mut zip_cfg = cfg;
        zip_cfg.output_target = SplitOutputTarget::MultiFile;
        zip_cfg.package_zip = true;
        let zip_res = execute_split(
            Cursor::new(csv_data.as_bytes()),
            "部门明细.csv",
            &InputOptions::default(),
            &zip_cfg,
            dir.path(),
            "t2",
            None,
            |_| {},
        )
        .unwrap();

        assert!(zip_res.is_zip);
        assert_eq!(zip_res.generated_files.len(), 2);
        assert!(Path::new(&zip_res.output_path).exists());
    }

    #[test]
    fn previews_split_rows_column_and_date_with_exact_names_and_seq() {
        let csv_data = "部门,姓名,日期\n研发部,张三,2025-02-14\n产品部,李四,2025-03-01\n研发部,王五,2025-02-20\n";

        // Rows mode -> MultiFile + ZIP
        let rows_cfg = SplitConfig {
            mode: SplitMode::Rows { max_rows: 2 },
            output_target: SplitOutputTarget::MultiFile,
            output_format: OutputFormat::Csv,
            csv_options: CsvWriteOptions::default(),
            excel_style: ExcelStyleOptions::default(),
            package_zip: true,
            name_template: "{name}_{index}".to_string(),
            add_seq_col: true,
            selected_columns: Some(vec!["姓名".into()]),
            sort_groups: true,
        };
        let rows_prev = preview_split(
            Cursor::new(csv_data.as_bytes()),
            "员工.csv",
            &InputOptions::default(),
            &rows_cfg,
            10,
            10,
            None,
        )
        .unwrap();
        assert_eq!(rows_prev.total_rows, 3);
        assert_eq!(rows_prev.group_count, 2);
        assert_eq!(rows_prev.headers, vec!["序号", "姓名"]);
        assert_eq!(rows_prev.primary_output_name, "员工_拆分.zip");
        assert_eq!(rows_prev.groups[0].output_name, "员工_0001.csv");
        assert_eq!(rows_prev.groups[0].rows[0], vec!["1", "张三"]);
        assert_eq!(rows_prev.groups[1].rows[0], vec!["1", "王五"]);

        // Column mode -> MultiSheet
        let col_cfg = SplitConfig {
            mode: SplitMode::Column {
                column_name: "部门".into(),
                skip_empty: true,
                empty_label: "未分类".into(),
            },
            output_target: SplitOutputTarget::MultiSheet,
            output_format: OutputFormat::Xlsx,
            csv_options: CsvWriteOptions::default(),
            excel_style: ExcelStyleOptions::default(),
            package_zip: false,
            name_template: "{group}_{name}".to_string(),
            add_seq_col: true,
            selected_columns: None,
            sort_groups: true,
        };
        let col_prev = preview_split(
            Cursor::new(csv_data.as_bytes()),
            "员工.csv",
            &InputOptions::default(),
            &col_cfg,
            10,
            10,
            None,
        )
        .unwrap();
        assert_eq!(col_prev.primary_output_name, "员工_分表.xlsx");
        assert_eq!(col_prev.groups[0].label, "产品部");
        assert_eq!(col_prev.groups[0].output_name, "产品部");
        assert_eq!(col_prev.groups[1].label, "研发部");
        assert_eq!(col_prev.groups[1].row_count, 2);
        assert_eq!(col_prev.groups[1].rows[1][0], "2");

        // Date mode -> MultiFile
        let date_cfg = SplitConfig {
            mode: SplitMode::Date {
                column_name: "日期".into(),
                granularity: DateGranularity::Month,
                custom_months: 1,
                custom_format: None,
            },
            output_target: SplitOutputTarget::MultiFile,
            output_format: OutputFormat::Xlsx,
            csv_options: CsvWriteOptions::default(),
            excel_style: ExcelStyleOptions::default(),
            package_zip: false,
            name_template: "{group}_{name}".to_string(),
            add_seq_col: false,
            selected_columns: None,
            sort_groups: true,
        };
        let date_prev = preview_split(
            Cursor::new(csv_data.as_bytes()),
            "员工.csv",
            &InputOptions::default(),
            &date_cfg,
            10,
            10,
            None,
        )
        .unwrap();
        assert_eq!(date_prev.group_count, 2);
        assert_eq!(date_prev.groups[0].output_name, "2025-02_员工.xlsx");
        assert_eq!(date_prev.groups[0].row_count, 2);
        assert_eq!(date_prev.groups[1].output_name, "2025-03_员工.xlsx");
    }
}
