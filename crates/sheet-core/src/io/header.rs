//! 表头区块解析：支持“大标题行 + 多级分组表头”的自动识别与列名拍平。
//!
//! 典型的中文报表结构：
//! ```text
//! 2026 年度销售台账            <- 标题行（整行合并，应跳过）
//! 订单信息 |          | 客户信息 |          <- 分组行（合并单元格）
//! 订单号   | 下单日期 | 金额     | 姓名     | 电话   <- 叶子表头行
//! ```
//! 解析结果：表头 = 分组行 + 叶子行，列名拍平为 `订单信息/订单号` 这类形式。

use crate::model::InputOptions;

/// 自动识别时最多把多少行当作表头（分组层级上限）
pub const MAX_HEADER_ROWS: usize = 3;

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

/// 叶子表头行的判定门槛：列名基本铺满整行（约 2/3 以上）
fn leaf_threshold(width: usize) -> usize {
    ((width * 2 + 2) / 3).max(2)
}

/// 自动识别：先找到“真正的表头行”（列名基本铺满），再向上收集分组行，
/// 明显的整行合并标题 / 空白占位行不并入表头。
fn auto_layout(rows: &[Vec<String>], width: usize, base: usize) -> HeaderLayout {
    let base = base.min(rows.len());
    let threshold = leaf_threshold(width);
    let scan_end = (base + MAX_HEADER_ROWS + 2).min(rows.len());

    let mut leaf = None;
    for (idx, row) in rows.iter().enumerate().take(scan_end).skip(base) {
        if distinct_non_empty(row) >= threshold {
            leaf = Some(idx);
            break;
        }
    }

    let Some(leaf) = leaf else {
        // 找不到铺满的表头行（如单列表格）：退化为单行表头
        return HeaderLayout { start: base, count: 1 };
    };

    if leaf == base {
        return HeaderLayout { start: base, count: 1 };
    }

    let mut start = leaf;
    let mut upper = 0usize;
    let mut idx = leaf;
    while idx > base && upper < MAX_HEADER_ROWS - 1 {
        idx -= 1;
        if distinct_non_empty(&rows[idx]) <= 1 {
            // 整行合并的大标题 / 空白行，不并入表头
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
                let value = row.get(col).map(|s| s.trim()).unwrap_or("");
                if !value.is_empty() {
                    carry = value.to_string();
                }
                out.push(if value.is_empty() {
                    carry.clone()
                } else {
                    value.to_string()
                });
            }
            out
        })
        .collect();

    let mut names: Vec<String> = Vec::with_capacity(width);
    for col in 0..width {
        let leaf_value = leaf.get(col).map(|s| s.trim()).unwrap_or("");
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
        if !leaf_value.is_empty() && !parts.iter().any(|p| p == leaf_value) {
            parts.push(leaf_value.to_string());
        }
        if parts.is_empty() {
            names.push(format!("列_{}", col + 1));
        } else {
            names.push(parts.join("/"));
        }
    }

    dedupe_headers(names)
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
}
