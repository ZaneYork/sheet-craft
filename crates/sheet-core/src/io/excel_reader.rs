use std::io::{BufReader, Cursor, Read, Seek, SeekFrom};
use std::sync::atomic::{AtomicBool, Ordering};

use calamine::{Data, Ods, Reader, Sheets, Xls, Xlsb, Xlsx, open_workbook_auto_from_rs};

use crate::error::{CoreError, CoreResult};
use crate::io::text_guard::build_column_meta;
use crate::model::{FileFormat, FileInspection, InputOptions, SheetInfo, TableData, TablePreview};

/// Format a calamine cell into a clean human-readable string without losing integer precision.
pub fn format_cell(cell: &Data) -> String {
    match cell {
        Data::Empty => String::new(),
        Data::String(s) => s.clone(),
        Data::Int(i) => i.to_string(),
        Data::Float(f) => {
            if f.is_finite() && f.fract() == 0.0 && f.abs() < 1e15 {
                format!("{:.0}", f)
            } else {
                // Trim noisy floating point representations cleanly
                let s = format!("{}", f);
                s
            }
        }
        Data::Bool(b) => if *b { "TRUE" } else { "FALSE" }.to_string(),
        Data::DateTime(dt) => {
            if let Some(naive) = dt.as_datetime() {
                if naive.time().format("%H:%M:%S").to_string() == "00:00:00" {
                    naive.format("%Y-%m-%d").to_string()
                } else {
                    naive.format("%Y-%m-%d %H:%M:%S").to_string()
                }
            } else {
                dt.as_f64().to_string()
            }
        }
        Data::DateTimeIso(s) => s.clone(),
        Data::DurationIso(s) => s.clone(),
        Data::Error(e) => format!("#{:?}", e),
    }
}

/// Inspect and preview an Excel/ODS workbook over any Read + Seek stream (works with Android SAF).
pub fn preview_excel<R: Read + Seek>(
    mut reader: R,
    file_name: &str,
    file_size: u64,
    format: FileFormat,
    options: &InputOptions,
) -> CoreResult<TablePreview> {
    reader.seek(SeekFrom::Start(0))?;
    let buf_reader = BufReader::new(reader);

    // Open directly by extension without extra buffering; fall back to auto-detection if extension lies.
    let direct_result: Result<Sheets<BufReader<R>>, (BufReader<R>, String)> = match format {
        FileFormat::Xlsx => match Xlsx::new(buf_reader) {
            Ok(wb) => Ok(Sheets::Xlsx(wb)),
            Err(e) => return Err(CoreError::ExcelRead(e.to_string())),
        },
        FileFormat::Xls => match Xls::new(buf_reader) {
            Ok(wb) => Ok(Sheets::Xls(wb)),
            Err(e) => return Err(CoreError::ExcelRead(e.to_string())),
        },
        FileFormat::Xlsb => match Xlsb::new(buf_reader) {
            Ok(wb) => Ok(Sheets::Xlsb(wb)),
            Err(e) => return Err(CoreError::ExcelRead(e.to_string())),
        },
        FileFormat::Ods => match Ods::new(buf_reader) {
            Ok(wb) => Ok(Sheets::Ods(wb)),
            Err(e) => return Err(CoreError::ExcelRead(e.to_string())),
        },
        _ => Err((buf_reader, "非 Excel 格式".to_string())),
    };

    match direct_result {
        Ok(mut workbook) => extract_excel_preview(&mut workbook, file_name, file_size, format, options),
        Err((mut br, _)) => {
            br.seek(SeekFrom::Start(0))?;
            let mut bytes = Vec::new();
            br.read_to_end(&mut bytes)?;
            let mut workbook = open_workbook_auto_from_rs(Cursor::new(bytes))
                .map_err(|e| CoreError::ExcelRead(e.to_string()))?;
            extract_excel_preview(&mut workbook, file_name, file_size, format, options)
        }
    }
}

fn extract_excel_preview<RS: Read + Seek>(
    workbook: &mut Sheets<RS>,
    file_name: &str,
    file_size: u64,
    format: FileFormat,
    options: &InputOptions,
) -> CoreResult<TablePreview> {

    let sheet_names = workbook.sheet_names().to_vec();
    if sheet_names.is_empty() {
        return Err(CoreError::ExcelRead("工作簿中没有找到任何工作表".to_string()));
    }

    let target_sheet = match &options.sheet_name {
        Some(name) if sheet_names.iter().any(|s| s == name) => name.clone(),
        Some(name) => return Err(CoreError::SheetNotFound(name.clone())),
        None => sheet_names[0].clone(),
    };

    // Collect sheet metadata
    let mut sheets = Vec::with_capacity(sheet_names.len());
    let mut active_range = None;

    for name in &sheet_names {
        if let Ok(range) = workbook.worksheet_range(name) {
            let (h, w) = range.get_size();
            sheets.push(SheetInfo {
                name: name.clone(),
                row_count: Some(h),
                col_count: Some(w),
            });
            if name == &target_sheet {
                active_range = Some(range);
            }
        } else {
            sheets.push(SheetInfo {
                name: name.clone(),
                row_count: None,
                col_count: None,
            });
        }
    }

    let range = active_range.ok_or_else(|| CoreError::SheetNotFound(target_sheet.clone()))?;
    let (height, width) = range.get_size();
    let preview_limit = options.preview_limit.max(1);

    let first_data_idx = if options.has_header {
        options.header_row_index + 1
    } else {
        options.header_row_index
    };

    let mut headers: Vec<String> = if options.has_header && options.header_row_index < height {
        range
            .rows()
            .nth(options.header_row_index)
            .map(|r| {
                r.iter()
                    .enumerate()
                    .map(|(i, c)| {
                        let text = format_cell(c);
                        let trimmed = text.trim();
                        if trimmed.is_empty() {
                            format!("列_{}", i + 1)
                        } else {
                            trimmed.to_string()
                        }
                    })
                    .collect()
            })
            .unwrap_or_default()
    } else {
        (0..width).map(|i| format!("列_{}", i + 1)).collect()
    };

    let mut rows: Vec<Vec<String>> = Vec::with_capacity(preview_limit.min(height));
    for row in range.rows().skip(first_data_idx).take(preview_limit) {
        let mut cells: Vec<String> = row.iter().map(format_cell).collect();
        if cells.len() < headers.len() {
            cells.resize(headers.len(), String::new());
        }
        rows.push(cells);
    }

    if headers.len() < width {
        for i in headers.len()..width {
            headers.push(format!("列_{}", i + 1));
        }
    }

    let total_data_rows = height.saturating_sub(first_data_idx);
    let columns = build_column_meta(&headers, &rows);
    let truncated = total_data_rows > rows.len();

    let inspection = FileInspection {
        file_name: file_name.to_string(),
        file_size,
        format,
        sheets,
        active_sheet: Some(target_sheet),
        detected_encoding: None,
        detected_delimiter: None,
        header_delimiter: None,
        total_rows: total_data_rows,
        total_cols: headers.len(),
        has_header: options.has_header,
        header_row_index: options.header_row_index,
    };

    Ok(TablePreview {
        inspection,
        columns,
        rows,
        truncated,
    })
}

fn open_sheets<R: Read + Seek>(
    mut reader: R,
    format: FileFormat,
) -> CoreResult<Sheets<BufReader<R>>> {
    reader.seek(SeekFrom::Start(0))?;
    let buf_reader = BufReader::new(reader);
    match format {
        FileFormat::Xlsx => Xlsx::new(buf_reader)
            .map(Sheets::Xlsx)
            .map_err(|e| CoreError::ExcelRead(e.to_string())),
        FileFormat::Xls => Xls::new(buf_reader)
            .map(Sheets::Xls)
            .map_err(|e| CoreError::ExcelRead(e.to_string())),
        FileFormat::Xlsb => Xlsb::new(buf_reader)
            .map(Sheets::Xlsb)
            .map_err(|e| CoreError::ExcelRead(e.to_string())),
        FileFormat::Ods => Ods::new(buf_reader)
            .map(Sheets::Ods)
            .map_err(|e| CoreError::ExcelRead(e.to_string())),
        _ => Err(CoreError::UnsupportedFormat("非 Excel 工作簿格式".to_string())),
    }
}

/// Read one or multiple sheets from an Excel/ODS workbook stream.
pub fn read_excel_sheets<R: Read + Seek>(
    reader: R,
    format: FileFormat,
    options: &InputOptions,
    selected_sheets: Option<&[String]>,
    all_sheets: bool,
    cancel: Option<&AtomicBool>,
) -> CoreResult<Vec<TableData>> {
    let mut workbook = open_sheets(reader, format)?;
    let sheet_names = workbook.sheet_names().to_vec();
    if sheet_names.is_empty() {
        return Err(CoreError::ExcelRead("工作簿中没有找到任何工作表".to_string()));
    }

    let targets: Vec<String> = if let Some(sel) = selected_sheets {
        sel.iter()
            .filter(|s| sheet_names.iter().any(|existing| existing == *s))
            .cloned()
            .collect()
    } else if all_sheets {
        sheet_names
    } else if let Some(ref name) = options.sheet_name {
        if sheet_names.iter().any(|s| s == name) {
            vec![name.clone()]
        } else {
            return Err(CoreError::SheetNotFound(name.clone()));
        }
    } else {
        vec![sheet_names[0].clone()]
    };

    let mut tables = Vec::with_capacity(targets.len());
    let first_data_idx = if options.has_header {
        options.header_row_index + 1
    } else {
        options.header_row_index
    };

    for sheet_name in targets {
        if let Some(flag) = cancel {
            if flag.load(Ordering::Relaxed) {
                return Err(CoreError::Cancelled);
            }
        }
        let range = workbook
            .worksheet_range(&sheet_name)
            .map_err(|e| CoreError::ExcelRead(e.to_string()))?;
        let (height, width) = range.get_size();

        let mut headers: Vec<String> = if options.has_header && options.header_row_index < height {
            range
                .rows()
                .nth(options.header_row_index)
                .map(|r| {
                    r.iter()
                        .enumerate()
                        .map(|(i, c)| {
                            let text = format_cell(c);
                            let trimmed = text.trim();
                            if trimmed.is_empty() {
                                format!("列_{}", i + 1)
                            } else {
                                trimmed.to_string()
                            }
                        })
                        .collect()
                })
                .unwrap_or_default()
        } else {
            (0..width).map(|i| format!("列_{}", i + 1)).collect()
        };

        if headers.len() < width {
            for i in headers.len()..width {
                headers.push(format!("列_{}", i + 1));
            }
        }

        let mut rows = Vec::with_capacity(height.saturating_sub(first_data_idx));
        for (idx, row) in range.rows().skip(first_data_idx).enumerate() {
            if let Some(flag) = cancel {
                if idx % 2048 == 0 && flag.load(Ordering::Relaxed) {
                    return Err(CoreError::Cancelled);
                }
            }
            let mut cells: Vec<String> = row.iter().map(format_cell).collect();
            if cells.len() < headers.len() {
                cells.resize(headers.len(), String::new());
            }
            rows.push(cells);
        }

        tables.push(TableData {
            headers,
            rows,
            sheet_name: Some(sheet_name),
        });
    }

    Ok(tables)
}

/// Read a single target sheet from an Excel/ODS workbook stream.
pub fn read_excel_table<R: Read + Seek>(
    reader: R,
    format: FileFormat,
    options: &InputOptions,
    cancel: Option<&AtomicBool>,
) -> CoreResult<TableData> {
    let mut tables = read_excel_sheets(reader, format, options, None, false, cancel)?;
    tables
        .pop()
        .ok_or_else(|| CoreError::ExcelRead("未读取到有效工作表数据".to_string()))
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;

    use rust_xlsxwriter::Workbook;

    use super::*;
    use crate::model::ColumnType;

    #[test]
    fn previews_xlsx_from_memory_stream() {
        let mut wb = Workbook::new();
        let ws = wb.add_worksheet();
        ws.set_name("明细表").unwrap();
        ws.write_string(0, 0, "部门").unwrap();
        ws.write_string(0, 1, "姓名").unwrap();
        ws.write_string(0, 2, "证件号").unwrap();
        ws.write_string(0, 3, "金额").unwrap();

        ws.write_string(1, 0, "研发部").unwrap();
        ws.write_string(1, 1, "张三").unwrap();
        ws.write_string(1, 2, "11010519491231002X").unwrap();
        ws.write_number(1, 3, 350.0).unwrap();

        let bytes = wb.save_to_buffer().unwrap();
        let size = bytes.len() as u64;
        let preview = preview_excel(
            Cursor::new(bytes),
            "test.xlsx",
            size,
            FileFormat::Xlsx,
            &InputOptions::default(),
        )
        .unwrap();

        assert_eq!(preview.inspection.active_sheet.as_deref(), Some("明细表"));
        assert_eq!(preview.inspection.total_rows, 1);
        assert_eq!(preview.columns[2].inferred_type, ColumnType::IdLike);
        assert_eq!(preview.rows[0][3], "350");
    }
}
