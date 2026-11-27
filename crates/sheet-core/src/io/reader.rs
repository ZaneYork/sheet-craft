use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use std::sync::atomic::AtomicBool;

use crate::error::{CoreError, CoreResult};
use crate::io::csv_reader::{preview_csv, read_csv_table, stream_csv_rows};
use crate::io::excel_reader::{preview_excel, read_excel_sheets, read_excel_table};
use crate::model::{FileFormat, InputOptions, TableData, TablePreview};

/// Detect spreadsheet format from stream magic bytes and (for ZIP containers) internal entries.
/// Always rewinds `reader` back to position 0 before returning.
pub fn detect_format_from_stream<R: Read + Seek>(
    reader: &mut R,
) -> CoreResult<Option<FileFormat>> {
    reader.seek(SeekFrom::Start(0))?;
    let mut header = [0u8; 8];
    let n = reader.read(&mut header)?;
    reader.seek(SeekFrom::Start(0))?;

    if n == 0 {
        return Ok(None);
    }

    // ZIP container: .xlsx / .xlsb / .ods
    if n >= 4 && (&header[..4] == b"PK\x03\x04" || &header[..4] == b"PK\x05\x06") {
        let detected = {
            let archive = zip::ZipArchive::new(&mut *reader)
                .map_err(|e| CoreError::ExcelRead(format!("无法读取压缩表格结构：{e}")))?;
            let mut has_xlsb = false;
            let mut has_xlsx = false;
            let mut has_ods = false;
            for i in 0..archive.len() {
                if let Some(Ok(name)) = archive.name_for_index(i) {
                    let name = name.as_ref();
                    if name == "xl/workbook.bin" {
                        has_xlsb = true;
                        break;
                    } else if name == "xl/workbook.xml" || name.starts_with("xl/") {
                        has_xlsx = true;
                    } else if name == "content.xml" || name == "mimetype" {
                        has_ods = true;
                    }
                }
            }
            if has_xlsb {
                Some(FileFormat::Xlsb)
            } else if has_xlsx {
                Some(FileFormat::Xlsx)
            } else if has_ods {
                Some(FileFormat::Ods)
            } else {
                None
            }
        };
        reader.seek(SeekFrom::Start(0))?;
        return Ok(detected);
    }

    // OLE2 Compound Binary File: legacy .xls
    if n >= 8 && header == [0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1] {
        return Ok(Some(FileFormat::Xls));
    }

    // Reject common non-spreadsheet binary formats explicitly
    if (n >= 4 && &header[..4] == b"%PDF")
        || (n >= 4 && &header[..4] == b"\x89PNG")
        || (n >= 3 && &header[..3] == b"\xFF\xD8\xFF")
        || (n >= 4 && &header[..4] == b"GIF8")
        || (n >= 4 && &header[..4] == b"\x7FELF")
    {
        return Ok(None);
    }

    // Sample up to 4 KiB to check whether stream is plain text (CSV/TXT)
    let mut sample = vec![0u8; 4096];
    let sample_len = reader.read(&mut sample)?;
    reader.seek(SeekFrom::Start(0))?;
    let sample = &sample[..sample_len];

    // UTF-16 BOM is valid delimited text
    if sample.len() >= 2
        && (sample.starts_with(&[0xFF, 0xFE]) || sample.starts_with(&[0xFE, 0xFF]))
    {
        return Ok(Some(FileFormat::Csv));
    }

    // Reject binary streams with excessive NUL bytes
    let nul_count = sample.iter().filter(|&&b| b == 0).count();
    if nul_count > 0 && nul_count * 20 > sample.len() {
        return Ok(None);
    }

    Ok(Some(FileFormat::Csv))
}

/// Resolve file format by sniffing magic bytes first and falling back to filename extension.
/// Handles extensionless Android SAF content:// URIs as well as misnamed files on desktop.
pub fn resolve_format<R: Read + Seek>(reader: &mut R, file_name: &str) -> CoreResult<FileFormat> {
    let by_name = FileFormat::from_filename(file_name);
    match detect_format_from_stream(reader)? {
        Some(fmt) if fmt.is_excel() => Ok(fmt),
        Some(FileFormat::Csv) => match by_name {
            Some(FileFormat::Txt) => Ok(FileFormat::Txt),
            _ => Ok(FileFormat::Csv),
        },
        _ => by_name.ok_or_else(|| CoreError::UnsupportedFormat(file_name.to_string())),
    }
}

/// Unified preview entry point over any `Read + Seek` stream (supports both desktop files and Android SAF handles).
pub fn preview_source<R: Read + Seek>(
    mut reader: R,
    file_name: &str,
    file_size: u64,
    options: &InputOptions,
) -> CoreResult<TablePreview> {
    let format = resolve_format(&mut reader, file_name)?;

    if format.is_excel() {
        preview_excel(reader, file_name, file_size, format, options)
    } else {
        preview_csv(reader, file_name, file_size, format, options)
    }
}

/// Convenience helper for local filesystem paths.
pub fn preview_path(path: &Path, options: &InputOptions) -> CoreResult<TablePreview> {
    let file = File::open(path)?;
    let file_size = file.metadata()?.len();
    let file_name = path
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "unknown".to_string());
    preview_source(file, &file_name, file_size, options)
}

/// Read a single table (active sheet for Excel, full table for CSV/TXT) into memory.
pub fn read_table_source<R: Read + Seek>(
    mut reader: R,
    file_name: &str,
    options: &InputOptions,
    cancel: Option<&AtomicBool>,
) -> CoreResult<TableData> {
    let format = resolve_format(&mut reader, file_name)?;

    if format.is_excel() {
        read_excel_table(reader, format, options, cancel)
    } else {
        read_csv_table(reader, options, cancel)
    }
}

/// Read all or selected sheets from a source (for CSV/TXT returns a single-element Vec).
pub fn read_sheets_source<R: Read + Seek>(
    mut reader: R,
    file_name: &str,
    options: &InputOptions,
    selected_sheets: Option<&[String]>,
    all_sheets: bool,
    cancel: Option<&AtomicBool>,
) -> CoreResult<Vec<TableData>> {
    let format = resolve_format(&mut reader, file_name)?;

    if format.is_excel() {
        read_excel_sheets(reader, format, options, selected_sheets, all_sheets, cancel)
    } else {
        Ok(vec![read_csv_table(reader, options, cancel)?])
    }
}

/// Stream rows from any supported source (true low-memory streaming for CSV/TXT).
pub fn stream_source_rows<R, S, FH, FR>(
    mut reader: R,
    file_name: &str,
    options: &InputOptions,
    cancel: Option<&AtomicBool>,
    on_headers: FH,
    mut on_row: FR,
) -> CoreResult<(S, usize)>
where
    R: Read + Seek,
    FH: FnOnce(Vec<String>) -> CoreResult<S>,
    FR: FnMut(&S, Vec<String>) -> CoreResult<()>,
{
    let format = resolve_format(&mut reader, file_name)?;

    if format.is_delimited() {
        stream_csv_rows(reader, options, cancel, on_headers, on_row)
    } else {
        let table = read_excel_table(reader, format, options, cancel)?;
        let state = on_headers(table.headers)?;
        let count = table.rows.len();
        for row in table.rows {
            on_row(&state, row)?;
        }
        Ok((state, count))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    use crate::io::writer::build_xlsx_bytes;
    use crate::model::ExcelStyleOptions;

    #[test]
    fn opens_extensionless_android_saf_xlsx_and_csv() {
        let xlsx = build_xlsx_bytes(
            &[(
                "Sheet1".to_string(),
                vec!["编号".to_string(), "名称".to_string()],
                vec![vec!["1".to_string(), "测试项目".to_string()]],
            )],
            &ExcelStyleOptions::default(),
        )
        .unwrap();

        let preview = preview_source(
            Cursor::new(xlsx.clone()),
            "3A100005798",
            xlsx.len() as u64,
            &InputOptions::default(),
        )
        .unwrap();
        assert_eq!(preview.inspection.format, FileFormat::Xlsx);
        assert_eq!(preview.inspection.total_rows, 1);
        assert_eq!(preview.columns[1].name, "名称");

        let csv_bytes = "编号,名称\n1,示例A\n2,示例B\n".as_bytes().to_vec();
        let csv_preview = preview_source(
            Cursor::new(csv_bytes.clone()),
            "表格_100005798",
            csv_bytes.len() as u64,
            &InputOptions::default(),
        )
        .unwrap();
        assert_eq!(csv_preview.inspection.format, FileFormat::Csv);
        assert_eq!(csv_preview.inspection.total_rows, 2);
    }

    #[test]
    fn rejects_non_spreadsheet_binary_stream() {
        let png = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR".to_vec();
        let res = preview_source(
            Cursor::new(png.clone()),
            "3A100005798",
            png.len() as u64,
            &InputOptions::default(),
        );
        assert!(matches!(res, Err(CoreError::UnsupportedFormat(_))));
    }
}
