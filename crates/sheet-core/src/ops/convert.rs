use std::collections::HashSet;
use std::fs;
use std::io::{Read, Seek};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;

use serde::{Deserialize, Serialize};

use crate::error::{CoreError, CoreResult};
use crate::io::reader::read_sheets_source;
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
    pub package_zip: bool,
    #[serde(default)]
    pub excel_style: ExcelStyleOptions,
    #[serde(default)]
    pub csv_options: CsvWriteOptions,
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
    let stem = Path::new(file_name)
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "converted".to_string());
    let safe_stem = sanitize_filename(&stem);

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
    let tables = read_sheets_source(
        reader,
        file_name,
        input_opts,
        None,
        config.export_all_sheets,
        cancel,
    )?;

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
                let sname = sanitize_filename(
                    t.sheet_name
                        .as_deref()
                        .unwrap_or(&format!("Sheet{}", idx + 1)),
                );
                let mut fname = format!("{safe_stem}_{sname}.{ext}");
                if !used.insert(fname.to_lowercase()) {
                    fname = format!("{safe_stem}_{sname}_{}.{ext}", idx + 1);
                    used.insert(fname.to_lowercase());
                }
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
}
