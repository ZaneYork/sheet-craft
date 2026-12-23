use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{Read, Seek};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;

use serde::{Deserialize, Serialize};

use crate::error::{CoreError, CoreResult};
use crate::io::csv_reader::inspect_and_read_csv;
use crate::io::excel_reader::inspect_and_read_excel_sheets;
use crate::io::header;
use crate::io::reader::{read_sheets_source, resolve_format};
use crate::io::writer::{build_csv_bytes, build_xlsx_bytes, sanitize_filename};
use crate::model::{
    CsvWriteOptions, ExcelStyleOptions, InputOptions, OutputFormat, ProgressUpdate, SheetInfo,
    TableData, TaskResult, default_true,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HeaderAlignment {
    Union,
    Intersection,
    Positional,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MergeOutputMode {
    SingleSheet,
    MultiSheet,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeConfig {
    pub alignment: HeaderAlignment,
    pub output_mode: MergeOutputMode,
    #[serde(default = "default_xlsx")]
    pub output_format: OutputFormat,
    #[serde(default)]
    pub all_sheets: bool,
    #[serde(default)]
    pub add_source_file_col: bool,
    #[serde(default)]
    pub add_source_sheet_col: bool,
    #[serde(default = "default_true")]
    pub skip_empty_rows: bool,
    #[serde(default = "default_merged_name")]
    pub output_name: String,
    #[serde(default)]
    pub column_aliases: HashMap<String, String>,
    #[serde(default)]
    pub excel_style: ExcelStyleOptions,
    #[serde(default)]
    pub csv_options: CsvWriteOptions,
}

fn default_xlsx() -> OutputFormat {
    OutputFormat::Xlsx
}

fn default_merged_name() -> String {
    "合并结果".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeSourceHeaderReport {
    pub file_name: String,
    pub sheet_name: Option<String>,
    pub headers: Vec<String>,
    pub missing_from_union: Vec<String>,
    pub row_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeHeaderReport {
    pub all_identical: bool,
    pub union_headers: Vec<String>,
    pub common_headers: Vec<String>,
    pub total_rows: usize,
    pub sources: Vec<MergeSourceHeaderReport>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergePreviewSheet {
    pub label: String,
    pub headers: Vec<String>,
    pub rows: Vec<Vec<String>>,
    pub total_rows: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeFileMeta {
    pub file_name: String,
    pub sheets: Vec<SheetInfo>,
    pub selected_sheets: Vec<String>,
    pub detected_header_row: usize,
    pub detected_header_count: usize,
    pub raw_rows: Vec<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergePreviewResult {
    pub mode: MergeOutputMode,
    /// 单表模式下的合并结果列名 / 前 N 行
    pub headers: Vec<String>,
    pub rows: Vec<Vec<String>>,
    pub total_rows: usize,
    pub preview_limit: usize,
    pub source_count: usize,
    #[serde(default)]
    pub output_file_name: String,
    /// 多 Sheet 模式下各来源的前 N 行
    pub sheets: Vec<MergePreviewSheet>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeInspection {
    pub report: MergeHeaderReport,
    pub preview: MergePreviewResult,
    #[serde(default)]
    pub files: Vec<MergeFileMeta>,
}

pub struct MergeInputItem<R: Read + Seek> {
    pub reader: R,
    pub file_name: String,
    pub options: InputOptions,
    pub selected_sheets: Option<Vec<String>>,
}

fn apply_column_aliases(loaded: &mut [(String, TableData)], aliases: &HashMap<String, String>) {
    if aliases.is_empty() {
        return;
    }
    for (_, table) in loaded.iter_mut() {
        let mut changed = false;
        let mapped: Vec<String> = table
            .headers
            .iter()
            .map(|h| {
                if let Some(target) = aliases
                    .get(h)
                    .map(|s| s.trim())
                    .filter(|s| !s.is_empty())
                {
                    if target != h {
                        changed = true;
                    }
                    target.to_string()
                } else {
                    h.clone()
                }
            })
            .collect();
        if changed {
            table.headers = header::dedupe_headers(mapped);
        }
    }
}

fn merge_output_file_name(config: &MergeConfig) -> String {
    let out_stem = sanitize_filename(&config.output_name);
    match config.output_mode {
        MergeOutputMode::MultiSheet => format!("{out_stem}.xlsx"),
        MergeOutputMode::SingleSheet => match config.output_format {
            OutputFormat::Xlsx => format!("{out_stem}.xlsx"),
            OutputFormat::Csv => format!("{out_stem}.csv"),
            OutputFormat::Txt => format!("{out_stem}.txt"),
        },
    }
}

/// Read every source (and every selected sheet) into memory, preserving order.
fn load_merge_sources<R: Read + Seek>(
    sources: Vec<MergeInputItem<R>>,
    all_sheets: bool,
    cancel: Option<&AtomicBool>,
) -> CoreResult<Vec<(String, TableData)>> {
    let mut loaded: Vec<(String, TableData)> = Vec::new();
    for item in sources {
        if let Some(flag) = cancel {
            if flag.load(Ordering::Relaxed) {
                return Err(CoreError::Cancelled);
            }
        }
        let sheets = read_sheets_source(
            item.reader,
            &item.file_name,
            &item.options,
            item.selected_sheets.as_deref(),
            all_sheets,
            cancel,
        )?;
        for t in sheets {
            loaded.push((item.file_name.clone(), t));
        }
    }
    Ok(loaded)
}

/// Read every source once while also capturing per-file sheet metadata and raw leading rows.
fn load_merge_sources_with_meta<R: Read + Seek>(
    sources: Vec<MergeInputItem<R>>,
    all_sheets: bool,
    cancel: Option<&AtomicBool>,
) -> CoreResult<(Vec<(String, TableData)>, Vec<MergeFileMeta>)> {
    let mut loaded: Vec<(String, TableData)> = Vec::new();
    let mut files: Vec<MergeFileMeta> = Vec::with_capacity(sources.len());

    for mut item in sources {
        if let Some(flag) = cancel {
            if flag.load(Ordering::Relaxed) {
                return Err(CoreError::Cancelled);
            }
        }
        let format = resolve_format(&mut item.reader, &item.file_name)?;
        if format.is_excel() {
            let bundle = inspect_and_read_excel_sheets(
                item.reader,
                format,
                &item.options,
                item.selected_sheets.as_deref(),
                all_sheets,
                cancel,
            )?;
            files.push(MergeFileMeta {
                file_name: item.file_name.clone(),
                sheets: bundle.sheets,
                selected_sheets: bundle.selected_sheets,
                detected_header_row: bundle.detected_header_row,
                detected_header_count: bundle.detected_header_count,
                raw_rows: bundle.raw_rows,
            });
            for t in bundle.tables {
                loaded.push((item.file_name.clone(), t));
            }
        } else {
            let bundle = inspect_and_read_csv(item.reader, &item.options, cancel)?;
            files.push(MergeFileMeta {
                file_name: item.file_name.clone(),
                sheets: Vec::new(),
                selected_sheets: Vec::new(),
                detected_header_row: bundle.detected_header_row,
                detected_header_count: bundle.detected_header_count,
                raw_rows: bundle.raw_rows,
            });
            loaded.push((item.file_name.clone(), bundle.table));
        }
    }

    Ok((loaded, files))
}

fn build_header_report(loaded: &[(String, TableData)]) -> MergeHeaderReport {
    let mut union_headers: Vec<String> = Vec::new();
    let mut union_set: HashSet<String> = HashSet::new();
    for (_, t) in loaded {
        for h in &t.headers {
            if union_set.insert(h.clone()) {
                union_headers.push(h.clone());
            }
        }
    }

    let first_headers = &loaded[0].1.headers;
    let all_identical = loaded.iter().all(|(_, t)| &t.headers == first_headers);

    let common_headers: Vec<String> = union_headers
        .iter()
        .filter(|h| loaded.iter().all(|(_, t)| t.headers.iter().any(|x| x == *h)))
        .cloned()
        .collect();

    let mut total_rows = 0usize;
    let mut reports = Vec::with_capacity(loaded.len());
    for (file_name, t) in loaded {
        total_rows += t.rows.len();
        let present: HashSet<&str> = t.headers.iter().map(|s| s.as_str()).collect();
        let missing: Vec<String> = union_headers
            .iter()
            .filter(|h| !present.contains(h.as_str()))
            .cloned()
            .collect();
        reports.push(MergeSourceHeaderReport {
            file_name: file_name.clone(),
            sheet_name: t.sheet_name.clone(),
            headers: t.headers.clone(),
            missing_from_union: missing,
            row_count: t.rows.len(),
        });
    }

    MergeHeaderReport {
        all_identical,
        union_headers,
        common_headers,
        total_rows,
        sources: reports,
    }
}

/// Inspect headers across multiple files/sheets to produce a live Header Health Check report.
pub fn inspect_merge_sources<R: Read + Seek>(
    sources: Vec<MergeInputItem<R>>,
    all_sheets: bool,
) -> CoreResult<MergeHeaderReport> {
    let loaded = load_merge_sources(sources, all_sheets, None)?;
    if loaded.is_empty() {
        return Err(CoreError::InvalidConfig("请至少选择一个待合并文件".to_string()));
    }
    Ok(build_header_report(&loaded))
}

/// Inspect headers and build the merge preview in a single read pass.
pub fn inspect_and_preview_merge<R: Read + Seek>(
    sources: Vec<MergeInputItem<R>>,
    config: &MergeConfig,
    preview_limit: usize,
) -> CoreResult<MergeInspection> {
    let total_inputs = sources.len();
    if total_inputs == 0 {
        return Err(CoreError::InvalidConfig("请至少选择一个待合并文件".to_string()));
    }
    let (mut loaded, files) = load_merge_sources_with_meta(sources, config.all_sheets, None)?;
    if loaded.is_empty() {
        return Err(CoreError::InvalidConfig(
            "没有读取到可合并的表格数据".to_string(),
        ));
    }

    apply_column_aliases(&mut loaded, &config.column_aliases);
    let report = build_header_report(&loaded);
    let preview = build_merge_preview(&loaded, config, preview_limit)?;
    Ok(MergeInspection {
        report,
        preview,
        files,
    })
}

fn compute_base_headers(
    loaded: &[(String, TableData)],
    alignment: HeaderAlignment,
) -> CoreResult<Vec<String>> {
    match alignment {
        HeaderAlignment::Union => {
            let mut union = Vec::new();
            let mut seen = HashSet::new();
            for (_, t) in loaded {
                for h in &t.headers {
                    if seen.insert(h.clone()) {
                        union.push(h.clone());
                    }
                }
            }
            Ok(union)
        }
        HeaderAlignment::Intersection => {
            let mut common = Vec::new();
            let mut seen = HashSet::new();
            for h in &loaded[0].1.headers {
                if seen.insert(h.clone())
                    && loaded.iter().all(|(_, t)| t.headers.iter().any(|x| x == h))
                {
                    common.push(h.clone());
                }
            }
            if common.is_empty() {
                return Err(CoreError::InvalidConfig(
                    "所选表格没有共同列名，无法按交集对齐，请改用「并集对齐」或「按位置拼接」"
                        .to_string(),
                ));
            }
            Ok(common)
        }
        HeaderAlignment::Positional => {
            let max_cols = loaded.iter().map(|(_, t)| t.headers.len()).max().unwrap_or(0);
            let mut hdrs = loaded[0].1.headers.clone();
            for i in hdrs.len()..max_cols {
                hdrs.push(format!("列_{}", i + 1));
            }
            Ok(hdrs)
        }
    }
}

fn build_final_headers(base_headers: &[String], config: &MergeConfig) -> Vec<String> {
    let mut final_headers = Vec::new();
    if config.add_source_file_col {
        final_headers.push("来源文件".to_string());
    }
    if config.add_source_sheet_col {
        final_headers.push("来源工作表".to_string());
    }
    final_headers.extend(base_headers.iter().cloned());
    final_headers
}

fn column_map(
    table: &TableData,
    base_headers: &[String],
    alignment: HeaderAlignment,
) -> Vec<Option<usize>> {
    match alignment {
        HeaderAlignment::Positional => (0..base_headers.len()).map(Some).collect(),
        HeaderAlignment::Union | HeaderAlignment::Intersection => base_headers
            .iter()
            .map(|h| table.headers.iter().position(|x| x == h))
            .collect(),
    }
}

fn mapped_row(
    row: &[String],
    file_name: &str,
    sheet_label: &str,
    col_map: &[Option<usize>],
    config: &MergeConfig,
) -> Vec<String> {
    let mut out_row = Vec::with_capacity(col_map.len() + 2);
    if config.add_source_file_col {
        out_row.push(file_name.to_string());
    }
    if config.add_source_sheet_col {
        out_row.push(sheet_label.to_string());
    }
    for pos_opt in col_map {
        out_row.push(
            pos_opt
                .and_then(|pos| row.get(pos))
                .cloned()
                .unwrap_or_default(),
        );
    }
    out_row
}

fn sheet_label(file_name: &str, sheet_name: Option<&str>, total_inputs: usize) -> String {
    match sheet_name {
        Some(sn) if total_inputs == 1 => sn.to_string(),
        Some(sn) => {
            let base = Path::new(file_name)
                .file_stem()
                .map(|s| s.to_string_lossy().into_owned())
                .unwrap_or(file_name.to_string());
            format!("{base}_{sn}")
        }
        None => Path::new(file_name)
            .file_stem()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or(file_name.to_string()),
    }
}

fn filtered_rows<'a>(table: &'a TableData, skip_empty_rows: bool) -> Vec<&'a Vec<String>> {
    table
        .rows
        .iter()
        .filter(|row| !skip_empty_rows || row.iter().any(|c| !c.trim().is_empty()))
        .collect()
}

/// Build the merge preview (first N rows) without touching the filesystem.
fn build_merge_preview(
    loaded: &[(String, TableData)],
    config: &MergeConfig,
    preview_limit: usize,
) -> CoreResult<MergePreviewResult> {
    let limit = preview_limit.max(1);
    let source_count = loaded.len();
    let total_inputs = source_count;

    let mut per_source: Vec<MergePreviewSheet> = Vec::with_capacity(source_count);
    for (file_name, table) in loaded {
        let rows = filtered_rows(table, config.skip_empty_rows);
        let total_rows = rows.len();
        let preview_rows: Vec<Vec<String>> = rows.into_iter().take(limit).cloned().collect();
        per_source.push(MergePreviewSheet {
            label: sheet_label(file_name, table.sheet_name.as_deref(), total_inputs),
            headers: table.headers.clone(),
            rows: preview_rows,
            total_rows,
        });
    }

    let output_file_name = merge_output_file_name(config);
    match config.output_mode {
        MergeOutputMode::MultiSheet => {
            let total_rows: usize = per_source.iter().map(|s| s.total_rows).sum();
            let first = per_source.first();
            Ok(MergePreviewResult {
                mode: MergeOutputMode::MultiSheet,
                headers: first.map(|s| s.headers.clone()).unwrap_or_default(),
                rows: first.map(|s| s.rows.clone()).unwrap_or_default(),
                total_rows,
                preview_limit: limit,
                source_count,
                output_file_name,
                sheets: per_source,
            })
        }
        MergeOutputMode::SingleSheet => {
            let base_headers = compute_base_headers(loaded, config.alignment)?;
            let headers = build_final_headers(&base_headers, config);

            let mut rows: Vec<Vec<String>> = Vec::new();
            let mut total_rows = 0usize;
            for (file_name, table) in loaded {
                let col_map = column_map(table, &base_headers, config.alignment);
                let sheet = table.sheet_name.as_deref().unwrap_or("");
                for row in filtered_rows(table, config.skip_empty_rows) {
                    total_rows += 1;
                    if rows.len() < limit {
                        rows.push(mapped_row(row, file_name, sheet, &col_map, config));
                    }
                }
            }

            Ok(MergePreviewResult {
                mode: MergeOutputMode::SingleSheet,
                headers,
                rows,
                total_rows,
                preview_limit: limit,
                source_count,
                output_file_name,
                sheets: per_source,
            })
        }
    }
}

/// Merge preview without writing any file (used by the UI to show the result layout live).
pub fn preview_merge<R: Read + Seek>(
    sources: Vec<MergeInputItem<R>>,
    config: &MergeConfig,
    preview_limit: usize,
) -> CoreResult<MergePreviewResult> {
    if sources.is_empty() {
        return Err(CoreError::InvalidConfig("请至少选择一个待合并文件".to_string()));
    }
    let mut loaded = load_merge_sources(sources, config.all_sheets, None)?;
    if loaded.is_empty() {
        return Err(CoreError::InvalidConfig(
            "没有读取到可合并的表格数据".to_string(),
        ));
    }
    apply_column_aliases(&mut loaded, &config.column_aliases);
    build_merge_preview(&loaded, config, preview_limit)
}

/// Merge multiple files and/or sheets into a single Excel/CSV file (or multi-sheet Excel).
pub fn execute_merge<R, F>(
    sources: Vec<MergeInputItem<R>>,
    config: &MergeConfig,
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
    let total_inputs = sources.len();
    if total_inputs == 0 {
        return Err(CoreError::InvalidConfig("请至少选择一个待合并文件".to_string()));
    }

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

    let mut loaded: Vec<(String, TableData)> = Vec::new();
    for (idx, item) in sources.into_iter().enumerate() {
        if let Some(flag) = cancel {
            if flag.load(Ordering::Relaxed) {
                return Err(CoreError::Cancelled);
            }
        }
        report(
            "reading",
            idx,
            Some(total_inputs),
            format!("正在读取 ({}/{}) {}", idx + 1, total_inputs, item.file_name),
        );
        let sheets = read_sheets_source(
            item.reader,
            &item.file_name,
            &item.options,
            item.selected_sheets.as_deref(),
            config.all_sheets,
            cancel,
        )?;
        for t in sheets {
            loaded.push((item.file_name.clone(), t));
        }
    }

    if loaded.is_empty() {
        return Err(CoreError::InvalidConfig("没有读取到可合并的表格数据".to_string()));
    }

    apply_column_aliases(&mut loaded, &config.column_aliases);
    fs::create_dir_all(output_dir)?;
    let out_stem = sanitize_filename(&config.output_name);

    match config.output_mode {
        MergeOutputMode::MultiSheet => {
            let mut sheets_out = Vec::with_capacity(loaded.len());
            let mut total_rows = 0usize;

            for (file_name, table) in loaded {
                let mut rows = table.rows;
                if config.skip_empty_rows {
                    rows.retain(|r| r.iter().any(|c| !c.trim().is_empty()));
                }
                total_rows += rows.len();
                let label = sheet_label(&file_name, table.sheet_name.as_deref(), total_inputs);
                sheets_out.push((label, table.headers, rows));
            }

            let out_file = format!("{out_stem}.xlsx");
            let full_path = output_dir.join(&out_file);
            let bytes = build_xlsx_bytes(&sheets_out, &config.excel_style)?;
            fs::write(&full_path, bytes)?;

            report("done", total_rows, Some(total_rows), "合并完成".to_string());
            Ok(TaskResult {
                output_path: full_path.to_string_lossy().into_owned(),
                is_zip: false,
                generated_files: vec![out_file],
                total_rows,
                group_count: sheets_out.len(),
                elapsed_ms: start.elapsed().as_millis() as u64,
                summary: format!(
                    "已汇集 {} 个来源为多工作表 Excel，共 {} 行",
                    sheets_out.len(),
                    total_rows
                ),
            })
        }
        MergeOutputMode::SingleSheet => {
            let base_headers = compute_base_headers(&loaded, config.alignment)?;
            let final_headers = build_final_headers(&base_headers, config);

            let source_count = loaded.len();
            let mut merged_rows: Vec<Vec<String>> = Vec::new();

            for (file_name, table) in loaded {
                let sheet_label = table.sheet_name.clone().unwrap_or_default();
                let col_map = column_map(&table, &base_headers, config.alignment);

                for (r_idx, row) in table.rows.iter().enumerate() {
                    if let Some(flag) = cancel {
                        if r_idx % 2048 == 0 && flag.load(Ordering::Relaxed) {
                            return Err(CoreError::Cancelled);
                        }
                    }
                    if config.skip_empty_rows && row.iter().all(|c| c.trim().is_empty()) {
                        continue;
                    }
                    merged_rows.push(mapped_row(
                        row,
                        &file_name,
                        &sheet_label,
                        &col_map,
                        config,
                    ));
                }
            }

            let total_rows = merged_rows.len();
            report(
                "writing",
                total_rows,
                Some(total_rows),
                format!("正在写出合并结果（{total_rows} 行）…"),
            );

            let (out_file, bytes) = match config.output_format {
                OutputFormat::Xlsx => (
                    format!("{out_stem}.xlsx"),
                    build_xlsx_bytes(
                        &[("合并结果".to_string(), final_headers, merged_rows)],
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
                        format!("{out_stem}.{ext}"),
                        build_csv_bytes(&final_headers, &merged_rows, &config.csv_options)?,
                    )
                }
            };

            let full_path = output_dir.join(&out_file);
            fs::write(&full_path, bytes)?;
            report("done", total_rows, Some(total_rows), "合并完成".to_string());

            Ok(TaskResult {
                output_path: full_path.to_string_lossy().into_owned(),
                is_zip: false,
                generated_files: vec![out_file],
                total_rows,
                group_count: source_count,
                elapsed_ms: start.elapsed().as_millis() as u64,
                summary: format!("已将 {source_count} 个来源合并为 1 张表，共 {total_rows} 行"),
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
    fn inspects_and_merges_mismatched_headers_by_union() {
        let csv_a = "姓名,金额\n张三,100\n";
        let csv_b = "金额,姓名,备注\n200,李四,补缴\n";

        let report = inspect_merge_sources(
            vec![
                MergeInputItem {
                    reader: Cursor::new(csv_a.as_bytes()),
                    file_name: "a.csv".to_string(),
                    options: InputOptions::default(),
                    selected_sheets: None,
                },
                MergeInputItem {
                    reader: Cursor::new(csv_b.as_bytes()),
                    file_name: "b.csv".to_string(),
                    options: InputOptions::default(),
                    selected_sheets: None,
                },
            ],
            false,
        )
        .unwrap();

        assert!(!report.all_identical);
        assert_eq!(report.union_headers, vec!["姓名", "金额", "备注"]);
        assert_eq!(report.common_headers, vec!["姓名", "金额"]);

        let dir = tempdir().unwrap();
        let cfg = MergeConfig {
            alignment: HeaderAlignment::Union,
            output_mode: MergeOutputMode::SingleSheet,
            output_format: OutputFormat::Xlsx,
            all_sheets: false,
            add_source_file_col: true,
            add_source_sheet_col: false,
            skip_empty_rows: true,
            output_name: "月度汇总".to_string(),
            column_aliases: HashMap::new(),
            excel_style: ExcelStyleOptions::default(),
            csv_options: CsvWriteOptions::default(),
        };

        let res = execute_merge(
            vec![
                MergeInputItem {
                    reader: Cursor::new(csv_a.as_bytes()),
                    file_name: "a.csv".to_string(),
                    options: InputOptions::default(),
                    selected_sheets: None,
                },
                MergeInputItem {
                    reader: Cursor::new(csv_b.as_bytes()),
                    file_name: "b.csv".to_string(),
                    options: InputOptions::default(),
                    selected_sheets: None,
                },
            ],
            &cfg,
            dir.path(),
            "m1",
            None,
            |_| {},
        )
        .unwrap();

        assert_eq!(res.total_rows, 2);
        let preview = preview_path(Path::new(&res.output_path), &InputOptions::default()).unwrap();
        assert_eq!(preview.columns[0].name, "来源文件");
        assert_eq!(preview.rows[0], vec!["a.csv", "张三", "100", ""]);
        assert_eq!(preview.rows[1], vec!["b.csv", "李四", "200", "补缴"]);
    }

    #[test]
    fn skips_leading_rows_per_source_when_inspecting_and_merging() {
        // 首行不是表头：顶部留有标题行与导出说明行
        let csv_with_preamble = "某某公司流水明细\n导出时间：2026-12-01\n姓名,金额\n张三,100\n";
        let csv_plain = "姓名,金额\n李四,200\n";

        let skip_two = InputOptions {
            header_row_index: 2,
            ..InputOptions::default()
        };
        let plain = InputOptions::default();

        let report = inspect_merge_sources(
            vec![
                MergeInputItem {
                    reader: Cursor::new(csv_with_preamble.as_bytes()),
                    file_name: "带标题.csv".to_string(),
                    options: skip_two.clone(),
                    selected_sheets: None,
                },
                MergeInputItem {
                    reader: Cursor::new(csv_plain.as_bytes()),
                    file_name: "普通.csv".to_string(),
                    options: plain.clone(),
                    selected_sheets: None,
                },
            ],
            false,
        )
        .unwrap();

        assert!(report.all_identical);
        assert_eq!(report.union_headers, vec!["姓名", "金额"]);
        assert_eq!(report.total_rows, 2);

        let dir = tempdir().unwrap();
        let cfg = MergeConfig {
            alignment: HeaderAlignment::Union,
            output_mode: MergeOutputMode::SingleSheet,
            output_format: OutputFormat::Xlsx,
            all_sheets: false,
            add_source_file_col: false,
            add_source_sheet_col: false,
            skip_empty_rows: true,
            output_name: "跳过行合并".to_string(),
            column_aliases: HashMap::new(),
            excel_style: ExcelStyleOptions::default(),
            csv_options: CsvWriteOptions::default(),
        };

        let res = execute_merge(
            vec![
                MergeInputItem {
                    reader: Cursor::new(csv_with_preamble.as_bytes()),
                    file_name: "带标题.csv".to_string(),
                    options: skip_two,
                    selected_sheets: None,
                },
                MergeInputItem {
                    reader: Cursor::new(csv_plain.as_bytes()),
                    file_name: "普通.csv".to_string(),
                    options: plain,
                    selected_sheets: None,
                },
            ],
            &cfg,
            dir.path(),
            "m2",
            None,
            |_| {},
        )
        .unwrap();

        assert_eq!(res.total_rows, 2);
        let preview = preview_path(Path::new(&res.output_path), &InputOptions::default()).unwrap();
        assert_eq!(preview.columns[0].name, "姓名");
        assert_eq!(preview.columns[1].name, "金额");
        assert_eq!(preview.rows[0], vec!["张三", "100"]);
        assert_eq!(preview.rows[1], vec!["李四", "200"]);
    }

    #[test]
    fn inspects_and_previews_multi_level_headers() {
        // 两级表头：分组行 + 叶子行（分组为合并单元格，仅左上角有值）
        let csv_a = "订单信息,,,客户信息,\n订单号,下单日期,金额,姓名,电话\nSO001,2026-01-03,1200,张三,138\n";
        let csv_b = "订单信息,,,客户信息,\n订单号,下单日期,金额,姓名,电话\nSO002,2026-01-04,800,李四,139\n";
        let options = InputOptions {
            header_row_count: 2,
            ..InputOptions::default()
        };

        let cfg = MergeConfig {
            alignment: HeaderAlignment::Union,
            output_mode: MergeOutputMode::SingleSheet,
            output_format: OutputFormat::Xlsx,
            all_sheets: false,
            add_source_file_col: false,
            add_source_sheet_col: false,
            skip_empty_rows: true,
            output_name: "多级表头合并".to_string(),
            column_aliases: HashMap::new(),
            excel_style: ExcelStyleOptions::default(),
            csv_options: CsvWriteOptions::default(),
        };

        let inspection = inspect_and_preview_merge(
            vec![
                MergeInputItem {
                    reader: Cursor::new(csv_a.as_bytes()),
                    file_name: "a.csv".to_string(),
                    options: options.clone(),
                    selected_sheets: None,
                },
                MergeInputItem {
                    reader: Cursor::new(csv_b.as_bytes()),
                    file_name: "b.csv".to_string(),
                    options,
                    selected_sheets: None,
                },
            ],
            &cfg,
            10,
        )
        .unwrap();

        let expected = vec![
            "订单信息/订单号",
            "订单信息/下单日期",
            "订单信息/金额",
            "客户信息/姓名",
            "客户信息/电话",
        ];
        assert!(inspection.report.all_identical);
        assert_eq!(inspection.report.union_headers, expected);
        assert_eq!(inspection.report.total_rows, 2);

        assert_eq!(inspection.preview.headers, expected);
        assert_eq!(inspection.preview.rows.len(), 2);
        assert_eq!(inspection.preview.rows[0][0], "SO001");
        assert_eq!(inspection.preview.rows[1][3], "李四");
        assert_eq!(inspection.preview.mode, MergeOutputMode::SingleSheet);

        // 真正执行合并时也应输出拍平后的列名
        let dir = tempdir().unwrap();
        let res = execute_merge(
            vec![
                MergeInputItem {
                    reader: Cursor::new(csv_a.as_bytes()),
                    file_name: "a.csv".to_string(),
                    options: InputOptions {
                        header_row_count: 2,
                        ..InputOptions::default()
                    },
                    selected_sheets: None,
                },
                MergeInputItem {
                    reader: Cursor::new(csv_b.as_bytes()),
                    file_name: "b.csv".to_string(),
                    options: InputOptions {
                        header_row_count: 2,
                        ..InputOptions::default()
                    },
                    selected_sheets: None,
                },
            ],
            &cfg,
            dir.path(),
            "m3",
            None,
            |_| {},
        )
        .unwrap();
        assert_eq!(res.total_rows, 2);
        let written =
            preview_path(Path::new(&res.output_path), &InputOptions::default()).unwrap();
        assert_eq!(written.columns[0].name, "订单信息/订单号");
        assert_eq!(written.columns[4].name, "客户信息/电话");
    }

    #[test]
    fn accepts_frontend_config_payload_and_returns_preview() {
        // 与前端 buildConfig() 发送的 JSON 保持一致，防止字段名/缺省值漂移
        let config_json = r#"{
            "alignment": "union",
            "outputMode": "single_sheet",
            "outputFormat": "xlsx",
            "allSheets": false,
            "addSourceFileCol": false,
            "addSourceSheetCol": false,
            "skipEmptyRows": true,
            "outputName": "合并结果",
            "excelStyle": {"withHeader": true, "freezeHeader": true, "autoColWidth": true, "textGuard": true},
            "csvOptions": {"withHeader": true, "encoding": "UTF-8-BOM", "delimiter": ","}
        }"#;
        let config: MergeConfig = serde_json::from_str(config_json).unwrap();

        let options_json = r#"{
            "sheetName": null,
            "hasHeader": true,
            "headerRowIndex": 0,
            "headerRowCount": 0,
            "encoding": null,
            "delimiter": null,
            "previewLimit": 150
        }"#;
        let options: InputOptions = serde_json::from_str(options_json).unwrap();
        assert_eq!(options.header_row_count, 0);

        let csv = "订单信息,,,客户信息,\n订单号,下单日期,金额,姓名,电话\nSO001,2026-01-03,1200,张三,138\n";
        let inspection = inspect_and_preview_merge(
            vec![MergeInputItem {
                reader: Cursor::new(csv.as_bytes()),
                file_name: "a.csv".to_string(),
                options,
                selected_sheets: None,
            }],
            &config,
            50,
        )
        .unwrap();

        assert_eq!(inspection.preview.headers.len(), 5);
        assert_eq!(inspection.preview.rows.len(), 1);
        assert_eq!(inspection.preview.total_rows, 1);
        assert_eq!(inspection.preview.output_file_name, "合并结果.xlsx");
        assert_eq!(inspection.files.len(), 1);
        assert_eq!(inspection.files[0].detected_header_count, 2);
        assert!(!inspection.files[0].raw_rows.is_empty());
    }

    #[test]
    fn applies_column_aliases_and_populates_file_meta_for_merge() {
        let csv_a = "姓名,应收金额\n张三,100\n";
        let csv_b = "姓名,金额\n李四,200\n";

        let mut aliases = HashMap::new();
        aliases.insert("应收金额".to_string(), "金额".to_string());

        let cfg = MergeConfig {
            alignment: HeaderAlignment::Union,
            output_mode: MergeOutputMode::SingleSheet,
            output_format: OutputFormat::Xlsx,
            all_sheets: false,
            add_source_file_col: false,
            add_source_sheet_col: false,
            skip_empty_rows: true,
            output_name: "别名合并".to_string(),
            column_aliases: aliases,
            excel_style: ExcelStyleOptions::default(),
            csv_options: CsvWriteOptions::default(),
        };

        let inspection = inspect_and_preview_merge(
            vec![
                MergeInputItem {
                    reader: Cursor::new(csv_a.as_bytes()),
                    file_name: "a.csv".to_string(),
                    options: InputOptions::default(),
                    selected_sheets: None,
                },
                MergeInputItem {
                    reader: Cursor::new(csv_b.as_bytes()),
                    file_name: "b.csv".to_string(),
                    options: InputOptions::default(),
                    selected_sheets: None,
                },
            ],
            &cfg,
            20,
        )
        .unwrap();

        assert!(inspection.report.all_identical);
        assert_eq!(inspection.report.union_headers, vec!["姓名", "金额"]);
        assert_eq!(inspection.preview.headers, vec!["姓名", "金额"]);
        assert_eq!(inspection.preview.rows[0], vec!["张三", "100"]);
        assert_eq!(inspection.preview.rows[1], vec!["李四", "200"]);
        assert_eq!(inspection.preview.output_file_name, "别名合并.xlsx");
        assert_eq!(inspection.files.len(), 2);
        assert_eq!(inspection.files[0].file_name, "a.csv");
        assert_eq!(inspection.files[0].sheets.len(), 0);
        assert_eq!(inspection.files[0].raw_rows[0], vec!["姓名", "应收金额"]);

        let dir = tempdir().unwrap();
        let res = execute_merge(
            vec![
                MergeInputItem {
                    reader: Cursor::new(csv_a.as_bytes()),
                    file_name: "a.csv".to_string(),
                    options: InputOptions::default(),
                    selected_sheets: None,
                },
                MergeInputItem {
                    reader: Cursor::new(csv_b.as_bytes()),
                    file_name: "b.csv".to_string(),
                    options: InputOptions::default(),
                    selected_sheets: None,
                },
            ],
            &cfg,
            dir.path(),
            "alias_m",
            None,
            |_| {},
        )
        .unwrap();
        let written =
            preview_path(Path::new(&res.output_path), &InputOptions::default()).unwrap();
        assert_eq!(
            written.columns.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(),
            vec!["姓名", "金额"]
        );
        assert_eq!(written.rows.len(), 2);
    }
}
