use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};

use encoding_rs::{GB18030, UTF_16BE, UTF_16LE};
use rust_xlsxwriter::{Color, Format, FormatBorder, Workbook, Worksheet};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

use crate::error::{CoreError, CoreResult};
use crate::io::csv_reader::validate_delimiter;
use crate::io::text_guard::{sanitize_sheet_name, should_force_text};
use crate::model::{CsvWriteOptions, ExcelStyleOptions, TextEncoding};

/// Sanitize a filename stem so it is safe across Windows / macOS / Linux / Android.
pub fn sanitize_filename(raw: &str) -> String {
    let cleaned: String = raw
        .trim()
        .chars()
        .map(|ch| match ch {
            '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '_',
            c if c.is_control() => '_',
            c => c,
        })
        .collect();
    let trimmed = cleaned.trim_matches(['.', ' ']).to_string();
    if trimmed.is_empty() {
        "output".to_string()
    } else {
        trimmed.chars().take(120).collect()
    }
}

/// Visual display width approximation accounting for CJK double-width characters.
fn display_width(s: &str) -> f64 {
    let mut w = 0.0f64;
    for ch in s.chars() {
        if ch.is_ascii() {
            w += 1.05;
        } else {
            w += 2.15;
        }
    }
    w
}

/// Write headers and rows into a single `rust_xlsxwriter::Worksheet` with formatting & text fidelity guard.
pub fn write_xlsx_sheet(
    ws: &mut Worksheet,
    headers: &[String],
    rows: &[Vec<String>],
    style: &ExcelStyleOptions,
) -> CoreResult<()> {
    let header_fmt = Format::new()
        .set_bold()
        .set_background_color(Color::RGB(0xF3F4F6))
        .set_border_bottom(FormatBorder::Thin);
    let text_fmt = Format::new().set_num_format("@");

    let mut col_widths = vec![8.0f64; headers.len()];
    let mut current_row: u32 = 0;

    if style.with_header && !headers.is_empty() {
        for (c, h) in headers.iter().enumerate() {
            ws.write_string_with_format(0, c as u16, h, &header_fmt)
                .map_err(|e| CoreError::ExcelWrite(e.to_string()))?;
            if style.auto_col_width {
                col_widths[c] = col_widths[c].max(display_width(h) + 3.0);
            }
        }
        if style.freeze_header {
            ws.set_freeze_panes(1, 0)
                .map_err(|e| CoreError::ExcelWrite(e.to_string()))?;
        }
        current_row = 1;
    }

    for row in rows {
        for (c, val) in row.iter().enumerate() {
            if c >= col_widths.len() {
                col_widths.push(8.0);
            }
            if style.auto_col_width && !val.is_empty() {
                col_widths[c] = col_widths[c].max(display_width(val) + 2.5);
            }

            if val.is_empty() {
                continue;
            }

            if style.text_guard && should_force_text(val) {
                ws.write_string_with_format(current_row, c as u16, val, &text_fmt)
                    .map_err(|e| CoreError::ExcelWrite(e.to_string()))?;
            } else if let Ok(num) = val.parse::<f64>() {
                if num.is_finite() && !(val.len() > 1 && val.starts_with('0') && !val.starts_with("0.")) {
                    ws.write_number(current_row, c as u16, num)
                        .map_err(|e| CoreError::ExcelWrite(e.to_string()))?;
                } else {
                    ws.write_string(current_row, c as u16, val)
                        .map_err(|e| CoreError::ExcelWrite(e.to_string()))?;
                }
            } else {
                ws.write_string(current_row, c as u16, val)
                    .map_err(|e| CoreError::ExcelWrite(e.to_string()))?;
            }
        }
        current_row += 1;
    }

    if style.auto_col_width {
        for (c, width) in col_widths.into_iter().enumerate() {
            let clamped = width.clamp(8.0, 48.0);
            ws.set_column_width(c as u16, clamped)
                .map_err(|e| CoreError::ExcelWrite(e.to_string()))?;
        }
    }

    Ok(())
}

/// Serialize one or more named sheets into an `.xlsx` byte buffer.
pub fn build_xlsx_bytes(
    sheets: &[(String, Vec<String>, Vec<Vec<String>>)],
    style: &ExcelStyleOptions,
) -> CoreResult<Vec<u8>> {
    let mut wb = Workbook::new();
    let mut used_names = HashSet::new();

    for (raw_name, headers, rows) in sheets {
        let ws = wb.add_worksheet();
        let safe_name = sanitize_sheet_name(raw_name, &mut used_names);
        ws.set_name(&safe_name)
            .map_err(|e| CoreError::ExcelWrite(e.to_string()))?;
        write_xlsx_sheet(ws, headers, rows, style)?;
    }

    wb.save_to_buffer()
        .map_err(|e| CoreError::ExcelWrite(e.to_string()))
}

/// Serialize headers and rows into encoded CSV/TXT bytes (supporting UTF-8-BOM, GB18030, UTF-16, etc.).
pub fn build_csv_bytes(
    headers: &[String],
    rows: &[Vec<String>],
    options: &CsvWriteOptions,
) -> CoreResult<Vec<u8>> {
    let delim = validate_delimiter(options.delimiter)?;
    let mut utf8_buf = Vec::new();
    {
        let mut wtr = csv::WriterBuilder::new()
            .delimiter(delim)
            .from_writer(&mut utf8_buf);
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

    let utf8_str = String::from_utf8_lossy(&utf8_buf);
    encode_text(&utf8_str, options.encoding)
}

pub fn encode_text(text: &str, encoding: TextEncoding) -> CoreResult<Vec<u8>> {
    match encoding {
        TextEncoding::Utf8 => Ok(text.as_bytes().to_vec()),
        TextEncoding::Utf8Bom => {
            let mut out = Vec::with_capacity(3 + text.len());
            out.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
            out.extend_from_slice(text.as_bytes());
            Ok(out)
        }
        TextEncoding::Gb18030 => {
            let (cow, _, _) = GB18030.encode(text);
            Ok(cow.into_owned())
        }
        TextEncoding::Utf16Le => {
            let (cow, _, _) = UTF_16LE.encode(text);
            let mut out = Vec::with_capacity(2 + cow.len());
            out.extend_from_slice(&[0xFF, 0xFE]);
            out.extend_from_slice(&cow);
            Ok(out)
        }
        TextEncoding::Utf16Be => {
            let (cow, _, _) = UTF_16BE.encode(text);
            let mut out = Vec::with_capacity(2 + cow.len());
            out.extend_from_slice(&[0xFE, 0xFF]);
            out.extend_from_slice(&cow);
            Ok(out)
        }
    }
}

/// Platform-friendly output destination: either a directory of files or a single ZIP archive.
pub enum OutputSink {
    Directory {
        dir: PathBuf,
        written: Vec<String>,
    },
    Zip {
        zip_path: PathBuf,
        writer: ZipWriter<BufWriter<File>>,
        written: Vec<String>,
    },
}

impl OutputSink {
    pub fn create_directory(dir: &Path) -> CoreResult<Self> {
        fs::create_dir_all(dir)?;
        Ok(Self::Directory {
            dir: dir.to_path_buf(),
            written: Vec::new(),
        })
    }

    pub fn create_zip(zip_path: &Path) -> CoreResult<Self> {
        if let Some(parent) = zip_path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent)?;
            }
        }
        let file = File::create(zip_path)?;
        let writer = ZipWriter::new(BufWriter::new(file));
        Ok(Self::Zip {
            zip_path: zip_path.to_path_buf(),
            writer,
            written: Vec::new(),
        })
    }

    pub fn write_entry(&mut self, relative_name: &str, bytes: &[u8]) -> CoreResult<()> {
        match self {
            Self::Directory { dir, written } => {
                let target = dir.join(relative_name);
                if let Some(parent) = target.parent() {
                    fs::create_dir_all(parent)?;
                }
                fs::write(&target, bytes)?;
                written.push(relative_name.to_string());
                Ok(())
            }
            Self::Zip {
                writer, written, ..
            } => {
                let opts = SimpleFileOptions::default()
                    .compression_method(CompressionMethod::Deflated);
                writer
                    .start_file(relative_name, opts)
                    .map_err(|e| CoreError::Io(std::io::Error::other(e.to_string())))?;
                writer.write_all(bytes)?;
                written.push(relative_name.to_string());
                Ok(())
            }
        }
    }

    pub fn finish(self) -> CoreResult<(String, bool, Vec<String>)> {
        match self {
            Self::Directory { dir, written } => {
                Ok((dir.to_string_lossy().into_owned(), false, written))
            }
            Self::Zip {
                zip_path,
                writer,
                written,
            } => {
                writer
                    .finish()
                    .map_err(|e| CoreError::Io(std::io::Error::other(e.to_string())))?;
                Ok((zip_path.to_string_lossy().into_owned(), true, written))
            }
        }
    }
}
