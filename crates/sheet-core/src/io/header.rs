//! 表头区块解析：支持“大标题行 + 多级分组表头”的自动识别与列名拍平。
//!
//! 典型的中文报表结构：
//! ```text
//! 2026 年度销售台账            <- 标题行（整行合并，应跳过）
//! 订单信息 |          | 客户信息 |          <- 分组行（合并单元格）
//! 订单号   | 下单日期 | 金额     | 姓名     | 电话   <- 叶子表头行
//! ```
//! 解析结果：表头 = 分组行 + 叶子行，列名拍平为 `订单信息/订单号` 这类形式。

use std::collections::{HashMap, HashSet};

use crate::model::{InputOptions, TableData};

/// 自动识别时最多把多少行当作表头（分组层级上限）
pub const MAX_HEADER_ROWS: usize = 3;

/// 自动表头识别向后扫描的最大行数（跳过报表标题、元信息行等）
pub const AUTO_SCAN_ROWS: usize = 15;

/// 提供给前端“点选表头行”的原始前导预览行数
pub const RAW_PREVIEW_ROWS: usize = 15;

const METADATA_PREFIXES: &[&str] = &[
    "制表人",
    "制表日期",
    "导出日期",
    "导出时间",
    "打印日期",
    "打印时间",
    "统计周期",
    "统计时间",
    "统计日期",
    "报告日期",
    "数据截至",
    "截止日期",
    "填表人",
    "审核人",
    "复核人",
    "编制人",
    "生成时间",
    "查询条件",
    "筛选条件",
];

/// 表头区块：从第 `start` 行开始，连续 `count` 行属于表头（`count == 0` 表示无表头）
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HeaderLayout {
    pub start: usize,
    pub count: usize,
}

impl HeaderLayout {
    /// 第一条数据行的下标
    pub fn first_data_row(&self) -> usize {
        self.start + self.count
    }

    pub fn is_multi_row(&self) -> bool {
        self.count > 1
    }
}

fn distinct_non_empty(row: &[String]) -> usize {
    let mut seen: Vec<&str> = Vec::new();
    for cell in row {
        let value = cell.trim();
        if !value.is_empty() && !seen.iter().any(|existing| *existing == value) {
            seen.push(value);
        }
    }
    seen.len()
}

fn is_kv_metadata_cell(cell: &str) -> bool {
    let trimmed = cell.trim();
    if trimmed.is_empty() {
        return false;
    }
    if let Some((k, v)) = trimmed.split_once('：').or_else(|| trimmed.split_once(':')) {
        let key = k.trim();
        let val = v.trim();
        if key.is_empty() || val.is_empty() {
            return false;
        }
        // 避免把 URL 或纯数字时间（如 12:30）误判为键值元信息
        if key.eq_ignore_ascii_case("http")
            || key.eq_ignore_ascii_case("https")
            || key.chars().all(|c| c.is_ascii_digit())
        {
            return false;
        }
        return true;
    }
    METADATA_PREFIXES
        .iter()
        .any(|prefix| trimmed.starts_with(prefix))
}

/// 判断一行是否像中文报表的元信息行（如 `制表人：张三 | 导出日期: 2026-01-01 | 单位：元`）
pub fn looks_like_metadata_row(row: &[String]) -> bool {
    let mut non_empty = 0usize;
    let mut meta_count = 0usize;
    for cell in row {
        let trimmed = cell.trim();
        if trimmed.is_empty() {
            continue;
        }
        non_empty += 1;
        if is_kv_metadata_cell(trimmed) {
            meta_count += 1;
        }
    }
    non_empty > 0 && meta_count == non_empty
}

/// 叶子表头行的判定门槛：列名基本铺满整行（约 2/3 以上）
fn leaf_threshold(width: usize) -> usize {
    ((width * 2 + 2) / 3).max(2)
}

/// 自动识别：先找到“真正的表头行”（列名基本铺满），再向上收集分组行，
/// 明显的整行合并标题 / 空白占位行 / 报表元信息行不并入表头。
fn auto_layout(rows: &[Vec<String>], width: usize, base: usize) -> HeaderLayout {
    let base = base.min(rows.len());
    let scan_end = (base + AUTO_SCAN_ROWS).min(rows.len());

    // 基于前导扫描窗口计算有效列宽，避免表格深处偶发的宽行抬高门槛
    let scanned_width = rows[base..scan_end]
        .iter()
        .map(|row| {
            row.iter()
                .rposition(|c| !c.trim().is_empty())
                .map(|i| i + 1)
                .unwrap_or(0)
        })
        .max()
        .unwrap_or(0);
    let effective_width = if scanned_width > 0 {
        scanned_width
    } else {
        width
    };
    let threshold = leaf_threshold(effective_width);

    let mut leaf = None;
    for (idx, row) in rows.iter().enumerate().take(scan_end).skip(base) {
        if looks_like_metadata_row(row) {
            continue;
        }
        if distinct_non_empty(row) >= threshold {
            leaf = Some(idx);
            break;
        }
    }

    let Some(leaf) = leaf else {
        // 找不到铺满的表头行（如单列表格）：退化为 base 起首个非空行
        let first_non_empty = rows
            .iter()
            .enumerate()
            .take(scan_end)
            .skip(base)
            .find(|(_, row)| row.iter().any(|c| !c.trim().is_empty()))
            .map(|(idx, _)| idx)
            .unwrap_or(base);
        return HeaderLayout {
            start: first_non_empty,
            count: 1,
        };
    };

    if leaf == base {
        return HeaderLayout { start: base, count: 1 };
    }

    let mut start = leaf;
    let mut upper = 0usize;
    let mut idx = leaf;
    while idx > base && upper < MAX_HEADER_ROWS - 1 {
        idx -= 1;
        if distinct_non_empty(&rows[idx]) <= 1 || looks_like_metadata_row(&rows[idx]) {
            // 整行合并的大标题 / 空白行 / 报表元信息行，不并入表头
            break;
        }
        start = idx;
        upper += 1;
    }

    HeaderLayout {
        start,
        count: leaf - start + 1,
    }
}

/// 生成面向用户的表头自动识别提示语
pub fn format_header_notice(
    auto_detected: bool,
    base: usize,
    layout: HeaderLayout,
) -> Option<String> {
    if !auto_detected {
        return None;
    }
    let skipped = layout.start.saturating_sub(base);
    if skipped > 0 && layout.count > 1 {
        Some(format!(
            "已自动跳过前 {skipped} 行，识别为 {} 级表头",
            layout.count
        ))
    } else if skipped > 0 {
        Some(format!("已自动跳过前 {skipped} 行标题"))
    } else if layout.count > 1 {
        Some(format!("已自动识别为 {} 级表头", layout.count))
    } else {
        None
    }
}

/// 解析表头区块。
///
/// - `header_row_count >= 1`：按用户显式指定的层数取行
/// - `header_row_count == 0` 且 `allow_auto`：自动跳过标题行并推断层级
/// - 关闭自动识别（如 CSV）时退化为单行表头
pub fn resolve_header_layout(
    rows: &[Vec<String>],
    width: usize,
    options: &InputOptions,
    allow_auto: bool,
) -> HeaderLayout {
    let base = options.header_row_index.min(rows.len());

    if !options.has_header {
        return HeaderLayout { start: base, count: 0 };
    }

    if options.header_row_count >= 1 {
        let available = rows.len().saturating_sub(base);
        let count = options.header_row_count.min(available.max(1));
        return HeaderLayout { start: base, count };
    }

    if allow_auto {
        auto_layout(rows, width, base)
    } else {
        let available = rows.len().saturating_sub(base);
        HeaderLayout {
            start: base,
            count: available.max(1).min(1),
        }
    }
}

/// 清洗单个表头单元格：去除首尾空白（含全角空格），将内嵌换行/制表符规范化
/// （前后均为 ASCII 字母或数字时用单个空格连接，否则直接拼接），并折叠连续空格。
pub fn clean_header_cell(raw: &str) -> String {
    let trimmed = raw.trim_matches(|c: char| c.is_whitespace() || c == '\u{3000}');
    if trimmed.is_empty() {
        return String::new();
    }

    let chars: Vec<char> = trimmed.chars().collect();
    let mut out = String::with_capacity(trimmed.len());
    let mut i = 0usize;

    while i < chars.len() {
        let ch = chars[i];
        if matches!(ch, '\r' | '\n' | '\t') {
            let prev = out.chars().last();
            while i < chars.len()
                && (matches!(chars[i], '\r' | '\n' | '\t')
                    || chars[i] == ' '
                    || chars[i] == '\u{3000}')
            {
                i += 1;
            }
            let next = chars.get(i).copied();
            if let (Some(p), Some(n)) = (prev, next) {
                if p.is_ascii_alphanumeric() && n.is_ascii_alphanumeric() {
                    if !out.ends_with(' ') {
                        out.push(' ');
                    }
                }
            }
            continue;
        }

        if ch == ' ' || ch == '\u{3000}' {
            while i < chars.len() && (chars[i] == ' ' || chars[i] == '\u{3000}') {
                i += 1;
            }
            // 若紧接着换行/制表符，交给换行分支统一决定是否保留空格
            if i < chars.len() && matches!(chars[i], '\r' | '\n' | '\t') {
                continue;
            }
            if !out.is_empty() && !out.ends_with(' ') {
                out.push(' ');
            }
            continue;
        }

        out.push(ch);
        i += 1;
    }

    out.trim_matches(' ').to_string()
}

/// 把多行表头拍平成单行列名：上层分组名（合并单元格留空处自动向右沿用）+ 叶子列名。
pub fn build_headers(header_rows: &[Vec<String>], width: usize) -> Vec<String> {
    let width = width
        .max(header_rows.iter().map(|r| r.len()).max().unwrap_or(0))
        .max(1);

    if header_rows.is_empty() {
        return (0..width).map(|i| format!("列_{}", i + 1)).collect();
    }

    let (leaf, upper_rows) = header_rows.split_last().expect("header rows not empty");

    // 上层分组行：合并单元格只有左上角有值，向右沿用上一个非空值
    let filled_upper: Vec<Vec<String>> = upper_rows
        .iter()
        .map(|row| {
            let mut carry = String::new();
            let mut out = Vec::with_capacity(width);
            for col in 0..width {
                let value = row
                    .get(col)
                    .map(|s| clean_header_cell(s))
                    .unwrap_or_default();
                if !value.is_empty() {
                    carry = value.clone();
                }
                out.push(if value.is_empty() {
                    carry.clone()
                } else {
                    value
                });
            }
            out
        })
        .collect();

    let mut names: Vec<String> = Vec::with_capacity(width);
    for col in 0..width {
        let leaf_value = leaf
            .get(col)
            .map(|s| clean_header_cell(s))
            .unwrap_or_default();
        let mut parts: Vec<String> = Vec::new();
        for row in &filled_upper {
            let value = row.get(col).map(|s| s.as_str()).unwrap_or("");
            if value.is_empty() {
                continue;
            }
            if parts.last().map(|last| last == value).unwrap_or(false) {
                continue;
            }
            parts.push(value.to_string());
        }
        if !leaf_value.is_empty() && !parts.iter().any(|p| p == &leaf_value) {
            parts.push(leaf_value);
        }
        if parts.is_empty() {
            names.push(format!("列_{}", col + 1));
        } else {
            names.push(parts.join("/"));
        }
    }

    dedupe_headers(names)
}

/// 将多张表按列名并集对齐合并成一张表。
pub fn union_tables(mut tables: Vec<TableData>, include_sheet_col: bool) -> TableData {
    if tables.is_empty() {
        return TableData {
            headers: Vec::new(),
            rows: Vec::new(),
            sheet_name: None,
        };
    }
    if tables.len() == 1 && !include_sheet_col {
        return tables.pop().expect("len checked");
    }

    let mut union_headers: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for table in &tables {
        for h in &table.headers {
            if seen.insert(h.clone()) {
                union_headers.push(h.clone());
            }
        }
    }

    let prepend_sheet_col = include_sheet_col && !seen.contains("来源工作表");
    let mut headers = Vec::with_capacity(union_headers.len() + usize::from(prepend_sheet_col));
    if prepend_sheet_col {
        headers.push("来源工作表".to_string());
    }
    headers.extend(union_headers.iter().cloned());

    let total_rows: usize = tables.iter().map(|t| t.rows.len()).sum();
    let mut rows = Vec::with_capacity(total_rows);

    for table in tables {
        let sheet_label = table.sheet_name.unwrap_or_default();
        let pos_map: HashMap<&str, usize> = table
            .headers
            .iter()
            .enumerate()
            .map(|(i, h)| (h.as_str(), i))
            .collect();
        let col_indices: Vec<Option<usize>> = union_headers
            .iter()
            .map(|h| pos_map.get(h.as_str()).copied())
            .collect();

        for row in table.rows {
            let mut out = Vec::with_capacity(headers.len());
            if prepend_sheet_col {
                out.push(sheet_label.clone());
            }
            for idx_opt in &col_indices {
                out.push(
                    idx_opt
                        .and_then(|i| row.get(i))
                        .cloned()
                        .unwrap_or_default(),
                );
            }
            rows.push(out);
        }
    }

    TableData {
        headers,
        rows,
        sheet_name: None,
    }
}

/// 列名去重：重复列名会让按列名对齐时串列，重复项追加 `_2`、`_3`…
pub fn dedupe_headers(mut names: Vec<String>) -> Vec<String> {
    let mut used: Vec<String> = Vec::with_capacity(names.len());
    for index in 0..names.len() {
        let base = names[index].clone();
        let mut candidate = base.clone();
        let mut suffix = 2usize;
        while used.iter().any(|existing| existing == &candidate) {
            candidate = format!("{base}_{suffix}");
            suffix += 1;
        }
        used.push(candidate.clone());
        names[index] = candidate;
    }
    names
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rows(values: &[&[&str]]) -> Vec<Vec<String>> {
        values
            .iter()
            .map(|row| row.iter().map(|c| c.to_string()).collect())
            .collect()
    }

    #[test]
    fn detects_two_level_header_with_merged_groups() {
        let data = rows(&[
            &["订单信息", "", "", "客户信息", ""],
            &["订单号", "下单日期", "金额", "姓名", "电话"],
            &["SO001", "2026-01-03", "1200", "张三", "138"],
        ]);
        let auto = InputOptions {
            header_row_count: 0,
            ..InputOptions::default()
        };
        let layout = resolve_header_layout(&data, 5, &auto, true);
        assert_eq!(layout.start, 0);
        assert_eq!(layout.count, 2);
        assert_eq!(layout.first_data_row(), 2);

        let headers = build_headers(&data[layout.start..layout.first_data_row()], 5);
        assert_eq!(
            headers,
            vec![
                "订单信息/订单号",
                "订单信息/下单日期",
                "订单信息/金额",
                "客户信息/姓名",
                "客户信息/电话"
            ]
        );
    }

    #[test]
    fn skips_full_width_title_row() {
        let data = rows(&[
            &["2026 年度销售台账", "", "", "", ""],
            &["订单信息", "", "", "客户信息", ""],
            &["订单号", "下单日期", "金额", "姓名", "电话"],
            &["SO001", "2026-01-03", "1200", "张三", "138"],
        ]);
        let auto = InputOptions {
            header_row_count: 0,
            ..InputOptions::default()
        };
        let layout = resolve_header_layout(&data, 5, &auto, true);
        assert_eq!(layout.start, 1);
        assert_eq!(layout.count, 2);
        assert_eq!(layout.first_data_row(), 3);
    }

    #[test]
    fn keeps_single_row_header_untouched() {
        let data = rows(&[
            &["姓名", "金额", "备注"],
            &["张三", "100", "首付"],
        ]);
        let layout = resolve_header_layout(&data, 3, &InputOptions::default(), true);
        assert_eq!(layout.start, 0);
        assert_eq!(layout.count, 1);
        let headers = build_headers(&data[..1], 3);
        assert_eq!(headers, vec!["姓名", "金额", "备注"]);
    }

    #[test]
    fn explicit_header_rows_win_over_auto_detection() {
        let data = rows(&[
            &["姓名", "金额"],
            &["张三", "100"],
        ]);
        let options = InputOptions {
            header_row_count: 2,
            ..InputOptions::default()
        };
        let layout = resolve_header_layout(&data, 2, &options, true);
        assert_eq!(layout.count, 2);
        assert_eq!(layout.first_data_row(), 2);
    }

    #[test]
    fn dedupes_repeated_column_names() {
        let headers = build_headers(&[vec!["金额".into(), "金额".into(), "".into()]], 3);
        assert_eq!(headers, vec!["金额", "金额_2", "列_3"]);
    }

    #[test]
    fn skips_four_plus_preamble_and_metadata_rows() {
        let data = rows(&[
            &["2026 年度财务报表", "", "", ""],
            &["", "", "", ""],
            &["制表人：张三", "导出日期: 2026-06-01", "统计周期：2026Q1", "单位：元"],
            &["打印时间：2026-06-02 10:00", "", "", ""],
            &["订单号", "客户", "金额", "状态"],
            &["SO001", "Acme", "1200", "已支付"],
        ]);
        let auto = InputOptions::default();
        assert_eq!(auto.header_row_count, 0);
        let layout = resolve_header_layout(&data, 4, &auto, true);
        assert_eq!(layout.start, 4);
        assert_eq!(layout.count, 1);
        assert_eq!(
            format_header_notice(true, 0, layout).as_deref(),
            Some("已自动跳过前 4 行标题")
        );
    }

    #[test]
    fn stops_before_metadata_row_when_collecting_multi_level_headers() {
        let data = rows(&[
            &["制表人：李四", "导出日期：2026-05-01", "单位：元", ""],
            &["订单信息", "", "客户信息", ""],
            &["订单号", "金额", "姓名", "电话"],
            &["SO001", "500", "张三", "138"],
        ]);
        let layout = resolve_header_layout(&data, 4, &InputOptions::default(), true);
        assert_eq!(layout.start, 1);
        assert_eq!(layout.count, 2);
        assert_eq!(
            format_header_notice(true, 0, layout).as_deref(),
            Some("已自动跳过前 1 行，识别为 2 级表头")
        );
    }

    #[test]
    fn uses_leading_window_width_and_single_column_fallback() {
        let data = rows(&[
            &["姓名", "部门", "金额"],
            &["张三", "研发", "100"],
        ]);
        // 即使传入被深处宽行污染的 width = 12，仍应基于前导窗口识别第 0 行
        let layout = resolve_header_layout(&data, 12, &InputOptions::default(), true);
        assert_eq!(layout.start, 0);
        assert_eq!(layout.count, 1);

        let single_col = rows(&[&[""], &["编号"], &["A001"]]);
        let sc_layout = resolve_header_layout(&single_col, 1, &InputOptions::default(), true);
        assert_eq!(sc_layout.start, 1);
        assert_eq!(sc_layout.count, 1);
    }

    #[test]
    fn cleans_embedded_newlines_and_spaces_in_headers() {
        assert_eq!(clean_header_cell("身份证\n号码"), "身份证号码");
        assert_eq!(clean_header_cell("身份证\r\n号码"), "身份证号码");
        assert_eq!(clean_header_cell("Order\nID"), "Order ID");
        assert_eq!(clean_header_cell("Order  \r\n  ID"), "Order ID");
        assert_eq!(clean_header_cell("\u{3000}金额\t(元)\u{3000}"), "金额(元)");
        assert_eq!(clean_header_cell("Total   Amount"), "Total Amount");
    }

    #[test]
    fn unions_tables_with_and_without_sheet_col() {
        let t1 = TableData {
            headers: vec!["姓名".into(), "金额".into()],
            rows: vec![vec!["张三".into(), "100".into()]],
            sheet_name: Some("一月".into()),
        };
        let t2 = TableData {
            headers: vec!["金额".into(), "备注".into(), "姓名".into()],
            rows: vec![vec!["200".into(), "补缴".into(), "李四".into()]],
            sheet_name: Some("二月".into()),
        };
        let combined = union_tables(vec![t1, t2], true);
        assert_eq!(combined.headers, vec!["来源工作表", "姓名", "金额", "备注"]);
        assert_eq!(combined.rows[0], vec!["一月", "张三", "100", ""]);
        assert_eq!(combined.rows[1], vec!["二月", "李四", "200", "补缴"]);
    }
}
