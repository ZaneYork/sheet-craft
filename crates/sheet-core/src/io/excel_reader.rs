use std::io::{BufReader, Cursor, Read, Seek, SeekFrom};
use std::sync::atomic::{AtomicBool, Ordering};

use calamine::{Data, Ods, Reader, Sheets, Xls, Xlsb, Xlsx, open_workbook_auto_from_rs};

use crate::error::{CoreError, CoreResult};
use crate::io::header;
use crate::io::text_guard::build_column_meta;
use crate::model::{FileFormat, FileInspection, InputOptions, SheetInfo, TableData, TablePreview};

const RAW_PREVIEW_COLS: usize = 50;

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

    // Collect sheet metadata and remember the first non-empty sheet, so a cover sheet
    // (封面/说明页) never makes the preview look like an empty table.
    let mut sheets = Vec::with_capacity(sheet_names.len());
    let mut first_non_empty: Option<String> = None;
    let mut first_table_like: Option<String> = None;

    for name in &sheet_names {
        if let Ok(range) = workbook.worksheet_range(name) {
            let (h, w) = range.get_size();
            if first_non_empty.is_none() && h > 0 && w > 0 {
                first_non_empty = Some(name.clone());
            }
            // 封面/说明页通常只有 1 列文字，优先回退到真正像表格的工作表
            if first_table_like.is_none() && h > 0 && w >= 2 {
                first_table_like = Some(name.clone());
            }
            sheets.push(SheetInfo {
                name: name.clone(),
                row_count: Some(h),
                col_count: Some(w),
            });
        } else {
            sheets.push(SheetInfo {
                name: name.clone(),
                row_count: None,
                col_count: None,
            });
        }
    }

    let chosen_sheets: Vec<String> = match options
        .selected_sheets
        .as_deref()
        .filter(|s| !s.is_empty())
    {
        Some(sel) => {
            let matched: Vec<String> = sel
                .iter()
                .filter(|name| sheet_names.iter().any(|existing| existing == *name))
                .cloned()
                .collect();
            if matched.is_empty() {
                return Err(CoreError::InvalidConfig(
                    "所选工作表在当前文件中不存在".to_string(),
                ));
            }
            matched
        }
        None => {
            let target_sheet = match &options.sheet_name {
                Some(name) if sheet_names.iter().any(|s| s == name) => name.clone(),
                Some(name) => return Err(CoreError::SheetNotFound(name.clone())),
                None => first_table_like
                    .or(first_non_empty)
                    .unwrap_or_else(|| sheet_names[0].clone()),
            };
            vec![target_sheet]
        }
    };

    let preview_limit = options.preview_limit.max(1);
    let lead_needed = (options.header_row_index
        + header::AUTO_SCAN_ROWS
        + header::MAX_HEADER_ROWS
        + 2)
    .max(header::RAW_PREVIEW_ROWS);
    let auto_header_detected = options.has_header && options.header_row_count == 0;

    if chosen_sheets.len() >= 2 {
        let mut tables: Vec<TableData> = Vec::with_capacity(chosen_sheets.len());
        let mut used_sheets: Vec<String> = Vec::with_capacity(chosen_sheets.len());
        let mut empty_sheets: Vec<String> = Vec::new();
        let mut raw_rows: Vec<Vec<String>> = Vec::new();
        let mut raw_row_count = 0usize;
        let mut first_layout = header::HeaderLayout {
            start: options.header_row_index,
            count: usize::from(options.has_header),
        };

        for sheet_name in &chosen_sheets {
            let range = workbook
                .worksheet_range(sheet_name)
                .map_err(|e| CoreError::ExcelRead(e.to_string()))?;
            let (height, width) = range.get_size();
            if height == 0 || width == 0 {
                empty_sheets.push(sheet_name.clone());
                continue;
            }

            let lead_rows: Vec<Vec<String>> = range
                .rows()
                .take(lead_needed.min(height))
                .map(|row| row.iter().map(format_cell).collect())
                .collect();
            let layout = header::resolve_header_layout(&lead_rows, width, options, true);
            if used_sheets.is_empty() {
                raw_rows = lead_rows
                    .iter()
                    .take(header::RAW_PREVIEW_ROWS)
                    .map(|row| row.iter().take(RAW_PREVIEW_COLS).cloned().collect())
                    .collect();
                raw_row_count = height;
                first_layout = layout;
            }

            let first_data_idx = if options.has_header {
                layout.first_data_row()
            } else {
                layout.start
            };

            let mut sheet_headers: Vec<String> = if options.has_header {
                let start = layout.start.min(lead_rows.len());
                let end = (layout.start + layout.count).min(lead_rows.len());
                header::build_headers(&lead_rows[start..end], width)
            } else {
                (0..width).map(|i| format!("列_{}", i + 1)).collect()
            };
            if sheet_headers.len() < width {
                for i in sheet_headers.len()..width {
                    sheet_headers.push(format!("列_{}", i + 1));
                }
            }

            let mut sheet_rows = Vec::with_capacity(height.saturating_sub(first_data_idx));
            for row in range.rows().skip(first_data_idx) {
                let mut cells: Vec<String> = row.iter().map(format_cell).collect();
                if cells.len() < sheet_headers.len() {
                    cells.resize(sheet_headers.len(), String::new());
                }
                sheet_rows.push(cells);
            }

            used_sheets.push(sheet_name.clone());
            tables.push(TableData {
                headers: sheet_headers,
                rows: sheet_rows,
                sheet_name: Some(sheet_name.clone()),
            });
        }

        if tables.is_empty() {
            let detail = if empty_sheets.is_empty() {
                "所选工作表均为空表（没有任何数据），请检查文件内容或工作表选择".to_string()
            } else {
                format!(
                    "工作表「{}」为空表（没有任何数据），请检查文件内容或工作表选择",
                    empty_sheets.join("」「")
                )
            };
            return Err(CoreError::EmptyData(detail));
        }

        let combined = header::union_tables(tables, options.include_sheet_col);
        let total_data_rows = combined.rows.len();
        let total_cols = combined.headers.len();
        let headers = combined.headers;
        let rows: Vec<Vec<String>> = combined.rows.into_iter().take(preview_limit).collect();
        let columns = build_column_meta(&headers, &rows);
        let truncated = total_data_rows > rows.len();
        let header_notice = if used_sheets.len() >= 2 {
            Some(format!(
                "已按列名并集对齐合并 {} 个工作表（共 {} 列）",
                used_sheets.len(),
                total_cols
            ))
        } else {
            header::format_header_notice(auto_header_detected, options.header_row_index, first_layout)
        };

        let inspection = FileInspection {
            file_name: file_name.to_string(),
            file_size,
            format,
            sheets,
            active_sheet: used_sheets.first().cloned(),
            active_sheets: used_sheets,
            detected_encoding: None,
            detected_delimiter: None,
            header_delimiter: None,
            total_rows: total_data_rows,
            total_cols,
            has_header: options.has_header,
            header_row_index: first_layout.start,
            header_row_count: first_layout.count,
            auto_header_detected,
            header_notice,
        };

        return Ok(TablePreview {
            inspection,
            columns,
            rows,
            truncated,
            raw_rows,
            raw_row_count,
        });
    }

    let target_sheet = chosen_sheets.into_iter().next().unwrap();
    let range = workbook
        .worksheet_range(&target_sheet)
        .map_err(|e| CoreError::ExcelRead(e.to_string()))?;
    let (height, width) = range.get_size();
    let is_empty_sheet = height == 0 || width == 0;

    // Materialize the leading rows to detect single / multi-level headers and capture raw preview rows
    let lead_rows: Vec<Vec<String>> = if is_empty_sheet {
        Vec::new()
    } else {
        range
            .rows()
            .take(lead_needed.min(height))
            .map(|row| row.iter().map(format_cell).collect())
            .collect()
    };

    let raw_rows: Vec<Vec<String>> = lead_rows
        .iter()
        .take(header::RAW_PREVIEW_ROWS)
        .map(|row| row.iter().take(RAW_PREVIEW_COLS).cloned().collect())
        .collect();
    let raw_row_count = height;

    let layout = header::resolve_header_layout(&lead_rows, width, options, true);
    let first_data_idx = if options.has_header {
        layout.first_data_row()
    } else {
        layout.start
    };

    let mut headers: Vec<String> = if is_empty_sheet {
        Vec::new()
    } else if options.has_header {
        let start = layout.start.min(lead_rows.len());
        let end = (layout.start + layout.count).min(lead_rows.len());
        header::build_headers(&lead_rows[start..end], width)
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

    if options.include_sheet_col && !is_empty_sheet {
        let combined = header::union_tables(
            vec![TableData {
                headers,
                rows,
                sheet_name: Some(target_sheet.clone()),
            }],
            true,
        );
        headers = combined.headers;
        rows = combined.rows;
    }

    let total_data_rows = height.saturating_sub(first_data_idx);
    let columns = build_column_meta(&headers, &rows);
    let truncated = total_data_rows > rows.len();
    let header_notice = if is_empty_sheet {
        None
    } else {
        header::format_header_notice(auto_header_detected, options.header_row_index, layout)
    };

    let inspection = FileInspection {
        file_name: file_name.to_string(),
        file_size,
        format,
        sheets,
        active_sheet: Some(target_sheet.clone()),
        active_sheets: vec![target_sheet],
        detected_encoding: None,
        detected_delimiter: None,
        header_delimiter: None,
        total_rows: total_data_rows,
        total_cols: headers.len(),
        has_header: options.has_header,
        header_row_index: layout.start,
        header_row_count: layout.count,
        auto_header_detected,
        header_notice,
    };

    Ok(TablePreview {
        inspection,
        columns,
        rows,
        truncated,
        raw_rows,
        raw_row_count,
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

/// Bundle returned by `inspect_and_read_excel_sheets` so merge inspection only opens a workbook once.
pub struct ExcelReadBundle {
    pub sheets: Vec<SheetInfo>,
    pub selected_sheets: Vec<String>,
    pub detected_header_row: usize,
    pub detected_header_count: usize,
    pub raw_rows: Vec<Vec<String>>,
    pub tables: Vec<TableData>,
}

/// Open an Excel/ODS workbook once to collect sheet metadata, raw leading rows, detected header info,
/// and read all selected sheets.
pub fn inspect_and_read_excel_sheets<R: Read + Seek>(
    reader: R,
    format: FileFormat,
    options: &InputOptions,
    selected_sheets: Option<&[String]>,
    all_sheets: bool,
    cancel: Option<&AtomicBool>,
) -> CoreResult<ExcelReadBundle> {
    let mut workbook = open_sheets(reader, format)?;
    let sheet_names = workbook.sheet_names().to_vec();
    if sheet_names.is_empty() {
        return Err(CoreError::ExcelRead("工作簿中没有找到任何工作表".to_string()));
    }

    let mut sheets = Vec::with_capacity(sheet_names.len());
    let mut first_non_empty: Option<String> = None;
    let mut first_table_like: Option<String> = None;

    for name in &sheet_names {
        if let Ok(range) = workbook.worksheet_range(name) {
            let (h, w) = range.get_size();
            if first_non_empty.is_none() && h > 0 && w > 0 {
                first_non_empty = Some(name.clone());
            }
            if first_table_like.is_none() && h > 0 && w >= 2 {
                first_table_like = Some(name.clone());
            }
            sheets.push(SheetInfo {
                name: name.clone(),
                row_count: Some(h),
                col_count: Some(w),
            });
        } else {
            sheets.push(SheetInfo {
                name: name.clone(),
                row_count: None,
                col_count: None,
            });
        }
    }

    // 显式指定优先级：参数勾选的工作表 > options.selected_sheets > options.sheet_name > 全部 > 自动挑选首个有数据的表
    let explicit_sel = selected_sheets
        .filter(|s| !s.is_empty())
        .or_else(|| options.selected_sheets.as_deref().filter(|s| !s.is_empty()));

    let pinned: Option<Vec<String>> = if let Some(sel) = explicit_sel {
        let matched: Vec<String> = sel
            .iter()
            .filter(|name| sheet_names.iter().any(|existing| existing == *name))
            .cloned()
            .collect();
        if matched.is_empty() {
            return Err(CoreError::InvalidConfig(
                "所选工作表在当前文件中不存在".to_string(),
            ));
        }
        Some(matched)
    } else if !all_sheets {
        match &options.sheet_name {
            Some(name) => {
                if !sheet_names.iter().any(|s| s == name) {
                    return Err(CoreError::SheetNotFound(name.clone()));
                }
                Some(vec![name.clone()])
            }
            None => None,
        }
    } else {
        None
    };

    let single_first_sheet = pinned.is_none() && !all_sheets;
    let candidates: Vec<String> = match pinned {
        Some(list) => list,
        None if single_first_sheet => first_table_like
            .or(first_non_empty)
            .into_iter()
            .collect(),
        None => sheet_names.clone(),
    };

    let lead_needed = (options.header_row_index
        + header::AUTO_SCAN_ROWS
        + header::MAX_HEADER_ROWS
        + 2)
    .max(header::RAW_PREVIEW_ROWS);

    let mut tables = Vec::with_capacity(candidates.len());
    let mut used_sheets = Vec::with_capacity(candidates.len());
    let mut empty_sheets: Vec<String> = Vec::new();
    let mut raw_rows: Vec<Vec<String>> = Vec::new();
    let mut detected_header_row = options.header_row_index;
    let mut detected_header_count = usize::from(options.has_header);

    for sheet_name in candidates {
        if let Some(flag) = cancel {
            if flag.load(Ordering::Relaxed) {
                return Err(CoreError::Cancelled);
            }
        }
        let range = workbook
            .worksheet_range(&sheet_name)
            .map_err(|e| CoreError::ExcelRead(e.to_string()))?;
        let (height, width) = range.get_size();

        // 空工作表（封面页、隐藏的空模板页）不计入结果，避免出现 0 行的“空表”
        if height == 0 || width == 0 {
            empty_sheets.push(sheet_name);
            continue;
        }

        let lead_rows: Vec<Vec<String>> = range
            .rows()
            .take(lead_needed.min(height))
            .map(|row| row.iter().map(format_cell).collect())
            .collect();
        let layout = header::resolve_header_layout(&lead_rows, width, options, true);
        if used_sheets.is_empty() {
            raw_rows = lead_rows
                .iter()
                .take(header::RAW_PREVIEW_ROWS)
                .map(|row| row.iter().take(RAW_PREVIEW_COLS).cloned().collect())
                .collect();
            detected_header_row = layout.start;
            detected_header_count = layout.count;
        }

        let first_data_idx = if options.has_header {
            layout.first_data_row()
        } else {
            layout.start
        };

        let mut headers: Vec<String> = if options.has_header {
            let start = layout.start.min(lead_rows.len());
            let end = (layout.start + layout.count).min(lead_rows.len());
            header::build_headers(&lead_rows[start..end], width)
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

        used_sheets.push(sheet_name.clone());
        tables.push(TableData {
            headers,
            rows,
            sheet_name: Some(sheet_name),
        });

        if single_first_sheet {
            break;
        }
    }

    if tables.is_empty() {
        let detail = if empty_sheets.is_empty() {
            "所有工作表均为空表（没有任何数据），请检查文件内容或工作表选择".to_string()
        } else {
            format!(
                "工作表「{}」为空表（没有任何数据），请检查文件内容或工作表选择",
                empty_sheets.join("」「")
            )
        };
        return Err(CoreError::EmptyData(detail));
    }

    Ok(ExcelReadBundle {
        sheets,
        selected_sheets: used_sheets,
        detected_header_row,
        detected_header_count,
        raw_rows,
        tables,
    })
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
    inspect_and_read_excel_sheets(reader, format, options, selected_sheets, all_sheets, cancel)
        .map(|b| b.tables)
}

/// Read a single target sheet (or union of `options.selected_sheets`) from an Excel/ODS workbook stream.
pub fn read_excel_table<R: Read + Seek>(
    reader: R,
    format: FileFormat,
    options: &InputOptions,
    cancel: Option<&AtomicBool>,
) -> CoreResult<TableData> {
    if let Some(list) = options
        .selected_sheets
        .as_deref()
        .filter(|s| !s.is_empty())
    {
        let tables = read_excel_sheets(reader, format, options, Some(list), false, cancel)?;
        return Ok(header::union_tables(tables, options.include_sheet_col));
    }
    let tables = read_excel_sheets(reader, format, options, None, false, cancel)?;
    Ok(header::union_tables(tables, options.include_sheet_col))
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

    fn multi_level_workbook() -> Vec<u8> {
        use rust_xlsxwriter::Format;

        let mut wb = Workbook::new();
        let ws = wb.add_worksheet();
        let bold = Format::new().set_bold();
        // 顶层分组（合并单元格）
        ws.merge_range(0, 0, 0, 2, "订单信息", &bold).unwrap();
        ws.merge_range(0, 3, 0, 4, "客户信息", &bold).unwrap();
        // 叶子表头
        for (col, name) in ["订单号", "下单日期", "金额", "姓名", "电话"]
            .iter()
            .enumerate()
        {
            ws.write_string(1, col as u16, *name).unwrap();
        }
        // 数据行
        for (row, values) in [
            ["SO001", "2026-01-03", "1200", "张三", "13800000001"],
            ["SO002", "2026-01-04", "800", "李四", "13800000002"],
        ]
        .iter()
        .enumerate()
        {
            for (col, value) in values.iter().enumerate() {
                ws.write_string((row + 2) as u32, col as u16, *value)
                    .unwrap();
            }
        }

        wb.save_to_buffer().unwrap()
    }

    #[test]
    fn auto_flattens_multi_level_merged_headers() {
        let bytes = multi_level_workbook();
        let size = bytes.len() as u64;
        let options = InputOptions {
            header_row_count: 0,
            ..InputOptions::default()
        };

        let preview = preview_excel(
            Cursor::new(bytes),
            "多级表头.xlsx",
            size,
            FileFormat::Xlsx,
            &options,
        )
        .unwrap();

        assert_eq!(preview.inspection.header_row_count, 2);
        assert_eq!(preview.inspection.total_rows, 2);
        let names: Vec<&str> = preview.columns.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(
            names,
            vec![
                "订单信息/订单号",
                "订单信息/下单日期",
                "订单信息/金额",
                "客户信息/姓名",
                "客户信息/电话"
            ]
        );
        assert_eq!(preview.rows[0][3], "张三");
    }

    #[test]
    fn explicit_two_header_rows_are_honoured() {
        let bytes = multi_level_workbook();
        let size = bytes.len() as u64;
        let options = InputOptions {
            header_row_count: 2,
            ..InputOptions::default()
        };

        let preview = preview_excel(
            Cursor::new(bytes),
            "多级表头.xlsx",
            size,
            FileFormat::Xlsx,
            &options,
        )
        .unwrap();

        assert!(preview.columns[0].name.contains("订单号"));
        assert_eq!(preview.rows.len(), 2);
    }

    #[test]
    fn falls_back_to_first_non_empty_sheet() {
        let mut wb = Workbook::new();
        // 第一个工作表留空（封面页），数据在第二个工作表
        wb.add_worksheet().set_name("封面").unwrap();
        let data = wb.add_worksheet();
        data.set_name("明细").unwrap();
        data.write_string(0, 0, "姓名").unwrap();
        data.write_string(0, 1, "金额").unwrap();
        data.write_string(1, 0, "张三").unwrap();
        data.write_number(1, 1, 100.0).unwrap();

        let bytes = wb.save_to_buffer().unwrap();
        let size = bytes.len() as u64;
        let options = InputOptions {
            header_row_count: 0,
            ..InputOptions::default()
        };

        let preview = preview_excel(
            Cursor::new(bytes),
            "封面页.xlsx",
            size,
            FileFormat::Xlsx,
            &options,
        )
        .unwrap();

        assert_eq!(preview.inspection.active_sheet.as_deref(), Some("明细"));
        assert_eq!(preview.inspection.total_rows, 1);
        assert_eq!(preview.columns[0].name, "姓名");
    }

    #[test]
    fn all_empty_sheets_report_clear_error() {
        let mut wb = Workbook::new();
        wb.add_worksheet().set_name("空白页").unwrap();
        let bytes = wb.save_to_buffer().unwrap();

        let err = read_excel_sheets(
            Cursor::new(bytes),
            FileFormat::Xlsx,
            &InputOptions::default(),
            None,
            false,
            None,
        )
        .unwrap_err();
        let message = err.to_string();
        assert!(message.contains("为空表"), "unexpected message: {message}");
    }

    #[test]
    fn previews_and_reads_multi_sheet_union_with_raw_rows() {
        let mut wb = Workbook::new();
        let s1 = wb.add_worksheet();
        s1.set_name("一月").unwrap();
        s1.write_string(0, 0, "姓名").unwrap();
        s1.write_string(0, 1, "金额").unwrap();
        s1.write_string(1, 0, "张三").unwrap();
        s1.write_number(1, 1, 100.0).unwrap();

        let s2 = wb.add_worksheet();
        s2.set_name("二月").unwrap();
        s2.write_string(0, 0, "金额").unwrap();
        s2.write_string(0, 1, "备注").unwrap();
        s2.write_string(0, 2, "姓名").unwrap();
        s2.write_number(1, 0, 200.0).unwrap();
        s2.write_string(1, 1, "奖金").unwrap();
        s2.write_string(1, 2, "李四").unwrap();

        let bytes = wb.save_to_buffer().unwrap();
        let size = bytes.len() as u64;
        let opts = InputOptions {
            selected_sheets: Some(vec!["一月".into(), "二月".into()]),
            include_sheet_col: true,
            ..InputOptions::default()
        };

        let preview = preview_excel(
            Cursor::new(bytes.clone()),
            "月度.xlsx",
            size,
            FileFormat::Xlsx,
            &opts,
        )
        .unwrap();
        assert_eq!(preview.inspection.active_sheets, vec!["一月", "二月"]);
        assert_eq!(preview.inspection.total_rows, 2);
        assert_eq!(preview.inspection.total_cols, 4);
        assert_eq!(
            preview.columns.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(),
            vec!["来源工作表", "姓名", "金额", "备注"]
        );
        assert_eq!(preview.rows[0], vec!["一月", "张三", "100", ""]);
        assert_eq!(preview.rows[1], vec!["二月", "李四", "200", "奖金"]);
        assert!(preview.inspection.header_notice.as_deref().unwrap_or("").contains("2 个工作表"));
        assert_eq!(preview.raw_row_count, 2);
        assert_eq!(preview.raw_rows[0], vec!["姓名", "金额"]);

        let table = read_excel_table(Cursor::new(bytes), FileFormat::Xlsx, &opts, None).unwrap();
        assert_eq!(table.headers, vec!["来源工作表", "姓名", "金额", "备注"]);
        assert_eq!(table.rows.len(), 2);
        assert_eq!(table.rows[1], vec!["二月", "李四", "200", "奖金"]);
    }
}
