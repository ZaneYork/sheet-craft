use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::sync::atomic::{AtomicBool, Ordering};

use crate::error::{CoreError, CoreResult};
use crate::io::encoding::{decode_bytes, detect_encoding};
use crate::io::header;
use crate::io::text_guard::build_column_meta;
use crate::model::{FileFormat, FileInspection, InputOptions, TableData, TablePreview};

const SAMPLE_BYTES: usize = 64 * 1024;
const CANDIDATE_DELIMITERS: [char; 4] = ['|', ',', '\t', ';'];
const RAW_PREVIEW_COLS: usize = 50;

/// Sniff the most plausible delimiter for a single line.
pub fn sniff_delimiter(line: &str) -> (char, usize) {
    let mut best = (',', 1usize);
    for &delim in &CANDIDATE_DELIMITERS {
        let count = line.matches(delim).count() + 1;
        if count > best.1 {
            best = (delim, count);
        }
    }
    best
}

fn parse_single_line(line: &str, delimiter: char) -> Vec<String> {
    let mut reader = csv::ReaderBuilder::new()
        .has_headers(false)
        .delimiter(delimiter as u8)
        .flexible(true)
        .from_reader(line.as_bytes());

    if let Some(Ok(record)) = reader.records().next() {
        record.iter().map(|s| s.to_string()).collect()
    } else {
        line.split(delimiter).map(|s| s.to_string()).collect()
    }
}

/// 解析表头区块（与 Excel 共用同一套自动识别规则），返回表头起始行与层数。
/// 先用“最像表格的那一行”猜分隔符预解析，仅用于推断表头区块，最终列名仍用真实分隔符重建。
fn plan_csv_header(lines: &[String], options: &InputOptions) -> header::HeaderLayout {
    let pre_delim = options.delimiter.unwrap_or_else(|| {
        lines
            .iter()
            .filter(|line| !line.trim().is_empty())
            .map(|line| sniff_delimiter(line))
            .max_by_key(|(_, cols)| *cols)
            .map(|(delim, _)| delim)
            .unwrap_or(',')
    });

    let parsed: Vec<Vec<String>> = lines
        .iter()
        .map(|line| {
            if line.trim().is_empty() {
                Vec::new()
            } else {
                // 兼容“表头用逗号、数据用竖线”等混合分隔符 CSV：当主分隔符无法拆开某一行时，
                // 回退到该行自身嗅探出的分隔符，避免把真实表头误判为整行合并的大标题。
                let line_delim = if options.delimiter.is_none() && !line.contains(pre_delim) {
                    let (d, cols) = sniff_delimiter(line);
                    if cols > 1 { d } else { pre_delim }
                } else {
                    pre_delim
                };
                parse_single_line(line, line_delim)
            }
        })
        .collect();
    let width = parsed.iter().map(|row| row.len()).max().unwrap_or(0);

    header::resolve_header_layout(&parsed, width, options, true)
}

/// Count non-empty lines quickly via raw byte scanning (supports UTF-8/GB18030/ASCII).
fn count_lines_fast<R: Read + Seek>(reader: &mut R) -> CoreResult<usize> {
    reader.seek(SeekFrom::Start(0))?;
    let mut buf = vec![0u8; 256 * 1024];
    let mut newlines = 0usize;
    let mut total_bytes = 0usize;
    let mut last_byte = 0u8;

    loop {
        let n = reader.read(&mut buf)?;
        if n == 0 {
            break;
        }
        total_bytes += n;
        newlines += buf[..n].iter().filter(|&&b| b == b'\n').count();
        last_byte = buf[n - 1];
    }

    if total_bytes == 0 {
        return Ok(0);
    }
    Ok(if last_byte == b'\n' { newlines } else { newlines + 1 })
}

/// Inspect and preview a CSV/TXT file over any Read + Seek stream.
pub fn preview_csv<R: Read + Seek>(
    mut reader: R,
    file_name: &str,
    file_size: u64,
    format: FileFormat,
    options: &InputOptions,
) -> CoreResult<TablePreview> {
    reader.seek(SeekFrom::Start(0))?;

    // 1. Sample bytes for encoding detection
    let mut sample = vec![0u8; SAMPLE_BYTES];
    let sample_n = reader.read(&mut sample)?;
    sample.truncate(sample_n);
    let encoding = options
        .encoding
        .unwrap_or_else(|| detect_encoding(&sample));

    // 2. Count total lines fast
    let raw_line_count = count_lines_fast(&mut reader)?;

    // 3. Read only needed lines for preview
    reader.seek(SeekFrom::Start(0))?;
    let mut buf_reader = BufReader::new(reader);
    let preview_limit = options.preview_limit.max(1);
    let lines_needed = (options.header_row_index
        + header::AUTO_SCAN_ROWS
        + header::MAX_HEADER_ROWS
        + preview_limit
        + 4)
    .max(header::RAW_PREVIEW_ROWS);

    let mut raw_lines: Vec<String> = Vec::with_capacity(lines_needed.min(512));
    let mut line_buf = Vec::new();
    while raw_lines.len() < lines_needed {
        line_buf.clear();
        let n = buf_reader.read_until(b'\n', &mut line_buf)?;
        if n == 0 {
            break;
        }
        let decoded = decode_bytes(&line_buf, encoding);
        let trimmed = decoded.trim_end_matches(&['\r', '\n'][..]).to_string();
        raw_lines.push(trimmed);
    }

    // 4. Sniff header & body delimiters (with legacy mixed-delimiter tolerance)
    //    先推断表头区块（支持多级表头自动识别），再用叶子表头行判断分隔符
    let layout = plan_csv_header(&raw_lines, options);
    let header_start = layout.start;
    let header_count = if options.has_header {
        layout.count.max(1)
    } else {
        0
    };
    let header_line = raw_lines
        .get(header_start + header_count.saturating_sub(1))
        .map(String::as_str)
        .unwrap_or("");
    let first_data_idx = if options.has_header {
        header_start + header_count
    } else {
        header_start
    };
    let first_data_line = raw_lines.get(first_data_idx).map(String::as_str);

    let (header_delim, body_delim) = if let Some(user_delim) = options.delimiter {
        // Respect user delimiter for body, still tolerate mismatched header if header lacks it
        if options.has_header && !header_line.is_empty() && !header_line.contains(user_delim) {
            let (sniffed_hdr, cols) = sniff_delimiter(header_line);
            if cols > 1 {
                (sniffed_hdr, user_delim)
            } else {
                (user_delim, user_delim)
            }
        } else {
            (user_delim, user_delim)
        }
    } else {
        let (hdr_delim, hdr_cols) = sniff_delimiter(header_line);
        if let Some(body_line) = first_data_line {
            let body_matches = body_line.matches(hdr_delim).count();
            if !body_line.is_empty() && (body_matches == 0 || (body_matches + 1) * 2 < hdr_cols) {
                let (b_delim, b_cols) = sniff_delimiter(body_line);
                if b_cols > 1 {
                    (hdr_delim, b_delim)
                } else {
                    (hdr_delim, hdr_delim)
                }
            } else {
                (hdr_delim, hdr_delim)
            }
        } else {
            (hdr_delim, hdr_delim)
        }
    };

    // 5. Parse preview rows
    let mut rows: Vec<Vec<String>> = Vec::new();
    let mut max_cols = 0usize;

    let mut headers: Vec<String> = if options.has_header && !header_line.is_empty() {
        let parsed_headers: Vec<Vec<String>> = (0..header_count)
            .filter_map(|offset| raw_lines.get(header_start + offset))
            .map(|line| parse_single_line(line, header_delim))
            .collect();
        max_cols = max_cols.max(parsed_headers.iter().map(|r| r.len()).max().unwrap_or(0));
        header::build_headers(&parsed_headers, max_cols)
    } else {
        Vec::new()
    };

    for line in raw_lines.iter().skip(first_data_idx).take(preview_limit) {
        if line.is_empty() {
            continue;
        }
        let parsed = parse_single_line(line, body_delim);
        max_cols = max_cols.max(parsed.len());
        rows.push(parsed);
    }

    if !options.has_header {
        headers = (0..max_cols).map(|i| format!("列_{}", i + 1)).collect();
    } else if headers.len() < max_cols {
        for i in headers.len()..max_cols {
            headers.push(format!("列_{}", i + 1));
        }
    }

    // Normalize preview row widths
    for row in &mut rows {
        if row.len() < headers.len() {
            row.resize(headers.len(), String::new());
        }
    }

    let total_data_rows = raw_line_count.saturating_sub(first_data_idx);
    let columns = build_column_meta(&headers, &rows);
    let truncated = total_data_rows > rows.len();
    let auto_header_detected = options.has_header && options.header_row_count == 0;
    let header_notice = header::format_header_notice(
        auto_header_detected,
        options.header_row_index,
        header::HeaderLayout {
            start: header_start,
            count: if options.has_header { header_count } else { 0 },
        },
    );
    let raw_rows: Vec<Vec<String>> = raw_lines
        .iter()
        .take(header::RAW_PREVIEW_ROWS)
        .map(|line| {
            if line.is_empty() {
                Vec::new()
            } else {
                parse_single_line(line, body_delim)
                    .into_iter()
                    .take(RAW_PREVIEW_COLS)
                    .collect()
            }
        })
        .collect();

    let inspection = FileInspection {
        file_name: file_name.to_string(),
        file_size,
        format,
        sheets: Vec::new(),
        active_sheet: None,
        active_sheets: Vec::new(),
        detected_encoding: Some(encoding),
        detected_delimiter: Some(body_delim),
        header_delimiter: if header_delim != body_delim {
            Some(header_delim)
        } else {
            None
        },
        total_rows: total_data_rows,
        total_cols: headers.len(),
        has_header: options.has_header,
        header_row_index: header_start,
        header_row_count: if options.has_header { header_count } else { 0 },
        auto_header_detected,
        header_notice,
    };

    Ok(TablePreview {
        inspection,
        columns,
        rows,
        truncated,
        raw_rows,
        raw_row_count: raw_line_count,
    })
}

/// Ensure delimiter char is valid ASCII single-byte delimiter for csv crate.
pub fn validate_delimiter(delim: char) -> CoreResult<u8> {
    if delim.is_ascii() {
        Ok(delim as u8)
    } else {
        Err(CoreError::InvalidConfig(format!(
            "分隔符 '{}' 不是有效的 ASCII 字符",
            delim
        )))
    }
}

/// Stream a CSV/TXT file row-by-row with low constant memory and cancellation checks.
pub fn stream_csv_rows<R, S, FH, FR>(
    mut reader: R,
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
    reader.seek(SeekFrom::Start(0))?;
    let mut sample = vec![0u8; SAMPLE_BYTES];
    let sample_n = reader.read(&mut sample)?;
    sample.truncate(sample_n);
    let encoding = options
        .encoding
        .unwrap_or_else(|| detect_encoding(&sample));

    // Peek header & first data line for delimiter detection
    reader.seek(SeekFrom::Start(0))?;
    let mut peek_reader = BufReader::new(&mut reader);
    let mut peek_lines = Vec::new();
    let peek_needed = (options.header_row_index
        + header::AUTO_SCAN_ROWS
        + header::MAX_HEADER_ROWS
        + 4)
    .max(header::RAW_PREVIEW_ROWS);
    let mut line_buf = Vec::new();
    while peek_lines.len() < peek_needed {
        line_buf.clear();
        let n = peek_reader.read_until(b'\n', &mut line_buf)?;
        if n == 0 {
            break;
        }
        let decoded = decode_bytes(&line_buf, encoding);
        peek_lines.push(decoded.trim_end_matches(&['\r', '\n'][..]).to_string());
    }

    // 先推断表头区块（支持多级表头自动识别），再用叶子表头行（最后一行）判断分隔符
    let layout = plan_csv_header(&peek_lines, options);
    let header_start = layout.start;
    let header_count = if options.has_header {
        layout.count.max(1)
    } else {
        0
    };
    let header_line = peek_lines
        .get(header_start + header_count.saturating_sub(1))
        .map(String::as_str)
        .unwrap_or("");
    let first_data_idx = if options.has_header {
        header_start + header_count
    } else {
        header_start
    };
    let first_data_line = peek_lines.get(first_data_idx).map(String::as_str);

    let (header_delim, body_delim) = if let Some(user_delim) = options.delimiter {
        if options.has_header && !header_line.is_empty() && !header_line.contains(user_delim) {
            let (sniffed_hdr, cols) = sniff_delimiter(header_line);
            if cols > 1 {
                (sniffed_hdr, user_delim)
            } else {
                (user_delim, user_delim)
            }
        } else {
            (user_delim, user_delim)
        }
    } else {
        let (hdr_delim, hdr_cols) = sniff_delimiter(header_line);
        if let Some(body_line) = first_data_line {
            let body_matches = body_line.matches(hdr_delim).count();
            if !body_line.is_empty() && (body_matches == 0 || (body_matches + 1) * 2 < hdr_cols) {
                let (b_delim, b_cols) = sniff_delimiter(body_line);
                if b_cols > 1 {
                    (hdr_delim, b_delim)
                } else {
                    (hdr_delim, hdr_delim)
                }
            } else {
                (hdr_delim, hdr_delim)
            }
        } else {
            (hdr_delim, hdr_delim)
        }
    };

    let headers: Vec<String> = if options.has_header && !header_line.is_empty() {
        let parsed_headers: Vec<Vec<String>> = (0..header_count)
            .filter_map(|offset| peek_lines.get(header_start + offset))
            .map(|line| parse_single_line(line, header_delim))
            .collect();
        let width = parsed_headers.iter().map(|r| r.len()).max().unwrap_or(0);
        header::build_headers(&parsed_headers, width)
    } else {
        let col_count = first_data_line
            .map(|l| parse_single_line(l, body_delim).len())
            .unwrap_or(0);
        (0..col_count).map(|i| format!("列_{}", i + 1)).collect()
    };

    let expected_cols = headers.len();
    let header_state = on_headers(headers)?;

    // Stream full file from start
    reader.seek(SeekFrom::Start(0))?;
    let mut buf_reader = BufReader::with_capacity(256 * 1024, reader);
    let mut raw_idx = 0usize;
    let mut emitted = 0usize;
    line_buf.clear();

    loop {
        if let Some(flag) = cancel {
            if emitted % 1024 == 0 && flag.load(Ordering::Relaxed) {
                return Err(CoreError::Cancelled);
            }
        }
        line_buf.clear();
        let n = buf_reader.read_until(b'\n', &mut line_buf)?;
        if n == 0 {
            break;
        }
        let current_idx = raw_idx;
        raw_idx += 1;
        if current_idx < first_data_idx {
            continue;
        }
        let decoded = decode_bytes(&line_buf, encoding);
        let trimmed = decoded.trim_end_matches(&['\r', '\n'][..]);
        if trimmed.is_empty() {
            continue;
        }
        let mut parsed = parse_single_line(trimmed, body_delim);
        if parsed.len() < expected_cols {
            parsed.resize(expected_cols, String::new());
        }
        on_row(&header_state, parsed)?;
        emitted += 1;
    }

    Ok((header_state, emitted))
}

/// Bundle returned by `inspect_and_read_csv` so merge inspection only reads a CSV/TXT stream once.
pub struct CsvReadBundle {
    pub detected_header_row: usize,
    pub detected_header_count: usize,
    pub raw_rows: Vec<Vec<String>>,
    pub table: TableData,
}

/// Read an entire CSV/TXT stream and capture header-detection metadata + raw leading rows in one pass.
pub fn inspect_and_read_csv<R: Read + Seek>(
    mut reader: R,
    options: &InputOptions,
    cancel: Option<&AtomicBool>,
) -> CoreResult<CsvReadBundle> {
    reader.seek(SeekFrom::Start(0))?;
    let mut sample = vec![0u8; SAMPLE_BYTES];
    let sample_n = reader.read(&mut sample)?;
    sample.truncate(sample_n);
    let encoding = options
        .encoding
        .unwrap_or_else(|| detect_encoding(&sample));

    reader.seek(SeekFrom::Start(0))?;
    let mut peek_reader = BufReader::new(&mut reader);
    let mut peek_lines = Vec::new();
    let peek_needed = (options.header_row_index
        + header::AUTO_SCAN_ROWS
        + header::MAX_HEADER_ROWS
        + 4)
    .max(header::RAW_PREVIEW_ROWS);
    let mut line_buf = Vec::new();
    while peek_lines.len() < peek_needed {
        line_buf.clear();
        let n = peek_reader.read_until(b'\n', &mut line_buf)?;
        if n == 0 {
            break;
        }
        let decoded = decode_bytes(&line_buf, encoding);
        peek_lines.push(decoded.trim_end_matches(&['\r', '\n'][..]).to_string());
    }

    let layout = plan_csv_header(&peek_lines, options);
    let header_start = layout.start;
    let header_count = if options.has_header {
        layout.count.max(1)
    } else {
        0
    };
    let header_line = peek_lines
        .get(header_start + header_count.saturating_sub(1))
        .map(String::as_str)
        .unwrap_or("");
    let first_data_idx = if options.has_header {
        header_start + header_count
    } else {
        header_start
    };
    let first_data_line = peek_lines.get(first_data_idx).map(String::as_str);

    let (header_delim, body_delim) = if let Some(user_delim) = options.delimiter {
        if options.has_header && !header_line.is_empty() && !header_line.contains(user_delim) {
            let (sniffed_hdr, cols) = sniff_delimiter(header_line);
            if cols > 1 {
                (sniffed_hdr, user_delim)
            } else {
                (user_delim, user_delim)
            }
        } else {
            (user_delim, user_delim)
        }
    } else {
        let (hdr_delim, hdr_cols) = sniff_delimiter(header_line);
        if let Some(body_line) = first_data_line {
            let body_matches = body_line.matches(hdr_delim).count();
            if !body_line.is_empty() && (body_matches == 0 || (body_matches + 1) * 2 < hdr_cols) {
                let (b_delim, b_cols) = sniff_delimiter(body_line);
                if b_cols > 1 {
                    (hdr_delim, b_delim)
                } else {
                    (hdr_delim, hdr_delim)
                }
            } else {
                (hdr_delim, hdr_delim)
            }
        } else {
            (hdr_delim, hdr_delim)
        }
    };

    let raw_rows: Vec<Vec<String>> = peek_lines
        .iter()
        .take(header::RAW_PREVIEW_ROWS)
        .map(|line| {
            if line.is_empty() {
                Vec::new()
            } else {
                parse_single_line(line, body_delim)
                    .into_iter()
                    .take(RAW_PREVIEW_COLS)
                    .collect()
            }
        })
        .collect();

    let headers: Vec<String> = if options.has_header && !header_line.is_empty() {
        let parsed_headers: Vec<Vec<String>> = (0..header_count)
            .filter_map(|offset| peek_lines.get(header_start + offset))
            .map(|line| parse_single_line(line, header_delim))
            .collect();
        let width = parsed_headers.iter().map(|r| r.len()).max().unwrap_or(0);
        header::build_headers(&parsed_headers, width)
    } else {
        let col_count = first_data_line
            .map(|l| parse_single_line(l, body_delim).len())
            .unwrap_or(0);
        (0..col_count).map(|i| format!("列_{}", i + 1)).collect()
    };

    let expected_cols = headers.len();
    reader.seek(SeekFrom::Start(0))?;
    let mut buf_reader = BufReader::with_capacity(256 * 1024, reader);
    let mut raw_idx = 0usize;
    let mut rows = Vec::new();
    line_buf.clear();

    loop {
        if let Some(flag) = cancel {
            if rows.len() % 1024 == 0 && flag.load(Ordering::Relaxed) {
                return Err(CoreError::Cancelled);
            }
        }
        line_buf.clear();
        let n = buf_reader.read_until(b'\n', &mut line_buf)?;
        if n == 0 {
            break;
        }
        let current_idx = raw_idx;
        raw_idx += 1;
        if current_idx < first_data_idx {
            continue;
        }
        let decoded = decode_bytes(&line_buf, encoding);
        let trimmed = decoded.trim_end_matches(&['\r', '\n'][..]);
        if trimmed.is_empty() {
            continue;
        }
        let mut parsed = parse_single_line(trimmed, body_delim);
        if parsed.len() < expected_cols {
            parsed.resize(expected_cols, String::new());
        }
        rows.push(parsed);
    }

    Ok(CsvReadBundle {
        detected_header_row: header_start,
        detected_header_count: if options.has_header { header_count } else { 0 },
        raw_rows,
        table: TableData {
            headers,
            rows,
            sheet_name: None,
        },
    })
}

/// Read an entire CSV/TXT stream into a `TableData`.
pub fn read_csv_table<R: Read + Seek>(
    reader: R,
    options: &InputOptions,
    cancel: Option<&AtomicBool>,
) -> CoreResult<TableData> {
    let mut rows = Vec::new();

    let (headers, _) = stream_csv_rows(
        reader,
        options,
        cancel,
        |h| Ok(h),
        |_, r| {
            rows.push(r);
            Ok(())
        },
    )?;

    Ok(TableData {
        headers,
        rows,
        sheet_name: None,
    })
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;

    use encoding_rs::GB18030;

    use super::*;
    use crate::model::TextEncoding;

    #[test]
    fn previews_gb18030_pipe_csv_and_mixed_delimiters() {
        let content = "姓名,证件号,金额\n张三|11010519491231002X|120.5\n李四|000000200001010001|88.0\n";
        let (encoded, _, _) = GB18030.encode(content);
        let cursor = Cursor::new(encoded.into_owned());

        let preview = preview_csv(
            cursor,
            "流水.csv",
            content.len() as u64,
            FileFormat::Csv,
            &InputOptions::default(),
        )
        .unwrap();

        assert_eq!(preview.inspection.detected_encoding, Some(TextEncoding::Gb18030));
        assert_eq!(preview.inspection.detected_delimiter, Some('|'));
        assert_eq!(preview.inspection.header_delimiter, Some(','));
        assert_eq!(preview.inspection.total_rows, 2);
        assert_eq!(preview.columns.len(), 3);
        assert_eq!(preview.columns[0].name, "姓名");
        assert_eq!(preview.rows[0][1], "11010519491231002X");
        assert!(preview.inspection.auto_header_detected);
        assert_eq!(preview.raw_row_count, 3);
        assert_eq!(preview.raw_rows.len(), 3);
        assert_eq!(preview.raw_rows[1], vec!["张三", "11010519491231002X", "120.5"]);
    }

    #[test]
    fn auto_skips_preamble_and_populates_header_notice_in_csv() {
        let content = "2026 年度汇总\n\n制表人：张三,导出日期：2026-01-01,\n姓名,部门,金额\n张三,研发,100\n";
        let preview = preview_csv(
            Cursor::new(content.as_bytes()),
            "report.csv",
            content.len() as u64,
            FileFormat::Csv,
            &InputOptions::default(),
        )
        .unwrap();

        assert_eq!(preview.inspection.header_row_index, 3);
        assert_eq!(preview.inspection.header_row_count, 1);
        assert_eq!(preview.inspection.total_rows, 1);
        assert_eq!(preview.columns.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), vec!["姓名", "部门", "金额"]);
        assert_eq!(
            preview.inspection.header_notice.as_deref(),
            Some("已自动跳过前 3 行标题")
        );
        assert_eq!(preview.raw_row_count, 5);
    }
}
