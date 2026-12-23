use std::collections::HashSet;
use std::fs;
use std::io::{Read, Seek};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;

use serde::{Deserialize, Serialize};

use crate::error::{CoreError, CoreResult};
use crate::io::csv_reader::validate_delimiter;
use crate::io::reader::read_sheets_source;
use crate::io::text_guard::sanitize_sheet_name;
use crate::io::writer::{OutputSink, build_csv_bytes, build_xlsx_bytes, sanitize_filename};
use crate::model::{
    CsvWriteOptions, ExcelStyleOptions, InputOptions, OutputFormat, ProgressUpdate, TaskResult,
};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConvertConfig {
    pub target_format: OutputFormat,
    #[serde(default)]
    pub export_all_sheets: bool,
    #[serde(default)]
    pub selected_sheets: Option<Vec<String>>,
    #[serde(default)]
    pub package_zip: bool,
    #[serde(default)]
    pub excel_style: ExcelStyleOptions,
    #[serde(default)]
    pub csv_options: CsvWriteOptions,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConvertPreviewSheet {
    pub source_sheet: Option<String>,
    pub output_name: String,
    pub headers: Vec<String>,
    pub rows: Vec<Vec<String>>,
    pub total_rows: usize,
    pub text_preview: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConvertPreviewResult {
    pub target_format: OutputFormat,
    pub is_zip: bool,
    pub primary_output_name: String,
    pub output_files: Vec<String>,
    pub total_rows: usize,
    pub sheet_count: usize,
    pub sheets: Vec<ConvertPreviewSheet>,
}

fn resolve_sheet_selection<'a>(
    input_opts: &'a InputOptions,
    config: &'a ConvertConfig,
) -> (Option<&'a [String]>, bool) {
    if let Some(sel) = config
        .selected_sheets
        .as_deref()
        .filter(|s| !s.is_empty())
    {
        (Some(sel), false)
    } else if config.export_all_sheets {
        (None, true)
    } else if let Some(sel) = input_opts
        .selected_sheets
        .as_deref()
        .filter(|s| !s.is_empty())
    {
        (Some(sel), false)
    } else {
        (None, false)
    }
}

fn file_stem_safe(file_name: &str) -> String {
    let stem = Path::new(file_name)
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "converted".to_string());
    sanitize_filename(&stem)
}

fn build_delimited_preview(
    headers: &[String],
    rows: &[Vec<String>],
    options: &CsvWriteOptions,
) -> CoreResult<String> {
    let delim = validate_delimiter(options.delimiter)?;
    let mut buf = Vec::new();
    {
        let mut wtr = csv::WriterBuilder::new()
            .delimiter(delim)
            .from_writer(&mut buf);
        if options.with_header && !headers.is_empty() {
            wtr.write_record(headers)
                .map_err(|e| CoreError::Csv(e.to_string()))?;
        }
        for row in rows {
            wtr.write_record(row)
                .map_err(|e| CoreError::Csv(e.to_string()))?;
        }
        wtr.flush().map_err(|e| CoreError::Csv(e.to_string()))?;
    }
    Ok(String::from_utf8_lossy(&buf).into_owned())
}

fn next_delimited_filename(
    safe_stem: &str,
    sheet_name: Option<&str>,
    idx: usize,
    ext: &str,
    used: &mut HashSet<String>,
) -> String {
    let fallback = format!("Sheet{}", idx + 1);
    let sname = sanitize_filename(sheet_name.unwrap_or(&fallback));
    let mut fname = format!("{safe_stem}_{sname}.{ext}");
    if !used.insert(fname.to_lowercase()) {
        fname = format!("{safe_stem}_{sname}_{}.{ext}", idx + 1);
        used.insert(fname.to_lowercase());
    }
    fname
}

/// Preview conversion output names, sheet/file layout, sample rows, and optional CSV/TXT text preview.
pub fn preview_convert<R: Read + Seek>(
    reader: R,
    file_name: &str,
    input_opts: &InputOptions,
    config: &ConvertConfig,
    row_limit: usize,
) -> CoreResult<ConvertPreviewResult> {
    let safe_stem = file_stem_safe(file_name);
    let (sel, all_sheets) = resolve_sheet_selection(input_opts, config);
    let tables = read_sheets_source(reader, file_name, input_opts, sel, all_sheets, None)?;
    if tables.is_empty() {
        return Err(CoreError::InvalidConfig("源文件中没有可转换的数据".to_string()));
    }

    let limit = row_limit.max(1);
    let total_rows: usize = tables.iter().map(|t| t.rows.len()).sum();
    let sheet_count = tables.len();

    match config.target_format {
        OutputFormat::Xlsx => {
            let primary_output_name = format!("{safe_stem}.xlsx");
            let mut used_sheet_names = HashSet::new();
            let sheets: Vec<ConvertPreviewSheet> = tables
                .into_iter()
                .enumerate()
                .map(|(i, t)| {
                    let row_total = t.rows.len();
                    let raw_name = t
                        .sheet_name
                        .clone()
                        .unwrap_or_else(|| format!("Sheet{}", i + 1));
                    let out_name = sanitize_sheet_name(&raw_name, &mut used_sheet_names);
                    let rows: Vec<Vec<String>> = t.rows.into_iter().take(limit).collect();
                    ConvertPreviewSheet {
                        source_sheet: t.sheet_name,
                        output_name: out_name,
                        headers: t.headers,
                        rows,
                        total_rows: row_total,
                        text_preview: None,
                    }
                })
                .collect();

            Ok(ConvertPreviewResult {
                target_format: OutputFormat::Xlsx,
                is_zip: false,
                output_files: vec![primary_output_name.clone()],
                primary_output_name,
                total_rows,
                sheet_count,
                sheets,
            })
        }
        OutputFormat::Csv | OutputFormat::Txt => {
            let ext = if config.target_format == OutputFormat::Txt {
                "txt"
            } else {
                "csv"
            };
            let single_direct = sheet_count == 1 && !config.package_zip;
            let is_zip = !single_direct && config.package_zip;
            let primary_output_name = if single_direct {
                format!("{safe_stem}.{ext}")
            } else if is_zip {
                format!("{safe_stem}_转换.zip")
            } else {
                format!("{sheet_count} 个 .{ext} 文件")
            };

            let mut used = HashSet::new();
            let mut output_files = Vec::with_capacity(sheet_count);
            let mut sheets = Vec::with_capacity(sheet_count);

            for (idx, t) in tables.into_iter().enumerate() {
                let fname = if single_direct {
                    format!("{safe_stem}.{ext}")
                } else {
                    next_delimited_filename(
                        &safe_stem,
                        t.sheet_name.as_deref(),
                        idx,
                        ext,
                        &mut used,
                    )
                };
                output_files.push(fname.clone());
                let row_total = t.rows.len();
                let preview_rows: Vec<Vec<String>> = t.rows.into_iter().take(limit).collect();
                let text_rows_len = preview_rows.len().min(30);
                let text_preview = Some(build_delimited_preview(
                    &t.headers,
                    &preview_rows[..text_rows_len],
                    &config.csv_options,
                )?);
                sheets.push(ConvertPreviewSheet {
                    source_sheet: t.sheet_name,
                    output_name: fname,
                    headers: t.headers,
                    rows: preview_rows,
                    total_rows: row_total,
                    text_preview,
                });
            }

            Ok(ConvertPreviewResult {
                target_format: config.target_format,
                is_zip,
                primary_output_name,
                output_files,
                total_rows,
                sheet_count,
                sheets,
            })
        }
    }
}

pub fn execute_convert<R, F>(
    reader: R,
    file_name: &str,
    input_opts: &InputOptions,
    config: &ConvertConfig,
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
    let safe_stem = file_stem_safe(file_name);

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

    report("reading", 0, None, format!("正在读取 {file_name}…"));
    let (sel, all_sheets) = resolve_sheet_selection(input_opts, config);
    let tables = read_sheets_source(reader, file_name, input_opts, sel, all_sheets, cancel)?;

    if tables.is_empty() {
        return Err(CoreError::InvalidConfig("源文件中没有可转换的数据".to_string()));
    }

    let total_rows: usize = tables.iter().map(|t| t.rows.len()).sum();
    let sheet_count = tables.len();

    match config.target_format {
        OutputFormat::Xlsx => {
            fs::create_dir_all(output_dir)?;
            let out_name = format!("{safe_stem}.xlsx");
            let full_path = output_dir.join(&out_name);
            let sheets: Vec<(String, Vec<String>, Vec<Vec<String>>)> = tables
                .into_iter()
                .enumerate()
                .map(|(i, t)| {
                    (
                        t.sheet_name.unwrap_or_else(|| format!("Sheet{}", i + 1)),
                        t.headers,
                        t.rows,
                    )
                })
                .collect();
            report("writing", 0, Some(total_rows), "正在写入 Excel 工作簿…".to_string());
            let bytes = build_xlsx_bytes(&sheets, &config.excel_style)?;
            fs::write(&full_path, bytes)?;
            report("done", total_rows, Some(total_rows), "转换完成".to_string());

            Ok(TaskResult {
                output_path: full_path.to_string_lossy().into_owned(),
                is_zip: false,
                generated_files: vec![out_name],
                total_rows,
                group_count: sheet_count,
                elapsed_ms: start.elapsed().as_millis() as u64,
                summary: format!("已转换为 Excel（{sheet_count} 个工作表，共 {total_rows} 行）"),
            })
        }
        OutputFormat::Csv | OutputFormat::Txt => {
            let ext = if config.target_format == OutputFormat::Txt {
                "txt"
            } else {
                "csv"
            };

            if sheet_count == 1 && !config.package_zip {
                fs::create_dir_all(output_dir)?;
                let t = &tables[0];
                let out_name = format!("{safe_stem}.{ext}");
                let full_path = output_dir.join(&out_name);
                let bytes = build_csv_bytes(&t.headers, &t.rows, &config.csv_options)?;
                fs::write(&full_path, bytes)?;
                report("done", total_rows, Some(total_rows), "转换完成".to_string());
                return Ok(TaskResult {
                    output_path: full_path.to_string_lossy().into_owned(),
                    is_zip: false,
                    generated_files: vec![out_name],
                    total_rows,
                    group_count: 1,
                    elapsed_ms: start.elapsed().as_millis() as u64,
                    summary: format!("已转换为 .{ext} 文件（共 {total_rows} 行）"),
                });
            }

            let mut sink = if config.package_zip {
                OutputSink::create_zip(&output_dir.join(format!("{safe_stem}_转换.zip")))?
            } else {
                OutputSink::create_directory(output_dir)?
            };

            let mut used = HashSet::new();
            let mut processed = 0usize;
            for (idx, t) in tables.into_iter().enumerate() {
                if let Some(flag) = cancel {
                    if flag.load(Ordering::Relaxed) {
                        return Err(CoreError::Cancelled);
                    }
                }
                let fname = next_delimited_filename(
                    &safe_stem,
                    t.sheet_name.as_deref(),
                    idx,
                    ext,
                    &mut used,
                );
                let bytes = build_csv_bytes(&t.headers, &t.rows, &config.csv_options)?;
                sink.write_entry(&fname, &bytes)?;
                processed += t.rows.len();
                report(
                    "writing",
                    processed,
                    Some(total_rows),
                    format!("已写出 {}/{sheet_count} ({fname})", idx + 1),
                );
            }

            let (out_path, is_zip, generated) = sink.finish()?;
            report("done", total_rows, Some(total_rows), "转换完成".to_string());
            Ok(TaskResult {
                output_path: out_path,
                is_zip,
                generated_files: generated,
                total_rows,
                group_count: sheet_count,
                elapsed_ms: start.elapsed().as_millis() as u64,
                summary: format!(
                    "已导出 {sheet_count} 个 .{ext} 文件{}，共 {total_rows} 行",
                    if is_zip { "并打包为 ZIP" } else { "" }
                ),
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;

    use encoding_rs::GB18030;
    use tempfile::tempdir;

    use super::*;
    use crate::model::TextEncoding;

    #[test]
    fn converts_gb18030_pipe_csv_to_xlsx_and_utf8_bom_csv() {
        let content = "姓名|证件号|金额\n张三|11010519491231002X|350.5\n";
        let (encoded, _, _) = GB18030.encode(content);
        let dir = tempdir().unwrap();

        let to_xlsx = ConvertConfig {
            target_format: OutputFormat::Xlsx,
            export_all_sheets: false,
            selected_sheets: None,
            package_zip: false,
            excel_style: ExcelStyleOptions::default(),
            csv_options: CsvWriteOptions::default(),
        };
        let res_xlsx = execute_convert(
            Cursor::new(encoded.as_ref()),
            "raw.txt",
            &InputOptions::default(),
            &to_xlsx,
            dir.path(),
            "c1",
            None,
            |_| {},
        )
        .unwrap();
        assert_eq!(res_xlsx.total_rows, 1);
        assert!(Path::new(&res_xlsx.output_path).exists());

        let to_csv = ConvertConfig {
            target_format: OutputFormat::Csv,
            export_all_sheets: false,
            selected_sheets: None,
            package_zip: false,
            excel_style: ExcelStyleOptions::default(),
            csv_options: CsvWriteOptions {
                with_header: true,
                encoding: TextEncoding::Utf8Bom,
                delimiter: ',',
            },
        };
        let res_csv = execute_convert(
            Cursor::new(encoded.as_ref()),
            "raw.txt",
            &InputOptions::default(),
            &to_csv,
            dir.path(),
            "c2",
            None,
            |_| {},
        )
        .unwrap();
        let written = fs::read(&res_csv.output_path).unwrap();
        assert!(written.starts_with(&[0xEF, 0xBB, 0xBF]));
        assert!(String::from_utf8_lossy(&written[3..]).contains("张三,11010519491231002X,350.5"));
    }

    #[test]
    fn previews_convert_selected_sheets_and_csv_text_preview() {
        use rust_xlsxwriter::Workbook;

        let mut wb = Workbook::new();
        for (name, val) in [("一月", "100"), ("二月", "200"), ("三月", "300")] {
            let ws = wb.add_worksheet();
            ws.set_name(name).unwrap();
            ws.write_string(0, 0, "姓名").unwrap();
            ws.write_string(0, 1, "金额").unwrap();
            ws.write_string(1, 0, "张三").unwrap();
            ws.write_string(1, 1, val).unwrap();
        }
        let bytes = wb.save_to_buffer().unwrap();

        let csv_cfg = ConvertConfig {
            target_format: OutputFormat::Csv,
            export_all_sheets: true,
            selected_sheets: Some(vec!["一月".into(), "三月".into()]),
            package_zip: true,
            excel_style: ExcelStyleOptions::default(),
            csv_options: CsvWriteOptions {
                with_header: true,
                encoding: TextEncoding::Utf8Bom,
                delimiter: ';',
            },
        };
        let prev = preview_convert(
            Cursor::new(bytes.clone()),
            "季度.xlsx",
            &InputOptions::default(),
            &csv_cfg,
            10,
        )
        .unwrap();
        assert!(prev.is_zip);
        assert_eq!(prev.primary_output_name, "季度_转换.zip");
        assert_eq!(prev.sheet_count, 2);
        assert_eq!(prev.output_files, vec!["季度_一月.csv", "季度_三月.csv"]);
        assert_eq!(
            prev.sheets[0].text_preview.as_deref(),
            Some("姓名;金额\n张三;100\n")
        );

        let xlsx_cfg = ConvertConfig {
            target_format: OutputFormat::Xlsx,
            export_all_sheets: false,
            selected_sheets: Some(vec!["二月".into()]),
            package_zip: false,
            excel_style: ExcelStyleOptions::default(),
            csv_options: CsvWriteOptions::default(),
        };
        let xlsx_prev = preview_convert(
            Cursor::new(bytes),
            "季度.xlsx",
            &InputOptions::default(),
            &xlsx_cfg,
            10,
        )
        .unwrap();
        assert_eq!(xlsx_prev.primary_output_name, "季度.xlsx");
        assert_eq!(xlsx_prev.sheet_count, 1);
        assert_eq!(xlsx_prev.sheets[0].output_name, "二月");
        assert!(xlsx_prev.sheets[0].text_preview.is_none());
    }
}
