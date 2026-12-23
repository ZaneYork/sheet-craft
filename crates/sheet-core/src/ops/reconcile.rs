use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{Read, Seek};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;

use serde::{Deserialize, Serialize};

use crate::error::{CoreError, CoreResult};
use crate::io::reader::read_table_source;
use crate::io::writer::{build_xlsx_bytes, sanitize_filename};
use crate::model::{
    ExcelStyleOptions, InputOptions, ProgressUpdate, TableData, TaskResult, default_true,
};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReconcilePreFilter {
    pub column_name: String,
    pub value: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AmountCompareRule {
    pub main_column: String,
    pub secondary_column: String,
    #[serde(default = "default_tolerance")]
    pub tolerance: f64,
}

fn default_tolerance() -> f64 {
    0.01
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReconcileConfig {
    pub main_key_columns: Vec<String>,
    pub secondary_key_columns: Vec<String>,
    #[serde(default = "default_true")]
    pub trim_keys: bool,
    #[serde(default = "default_true")]
    pub ignore_case: bool,
    pub main_filter: Option<ReconcilePreFilter>,
    pub secondary_filter: Option<ReconcilePreFilter>,
    #[serde(default)]
    pub append_columns: Vec<String>,
    #[serde(default = "default_true")]
    pub add_status_column: bool,
    pub amount_compare: Option<AmountCompareRule>,
    #[serde(default = "default_true")]
    pub include_matched_sheet: bool,
    #[serde(default = "default_true")]
    pub include_only_main_sheet: bool,
    #[serde(default = "default_true")]
    pub include_only_secondary_sheet: bool,
    #[serde(default = "default_true")]
    pub include_diff_sheet: bool,
    #[serde(default = "default_reconcile_name")]
    pub output_name: String,
    #[serde(default)]
    pub excel_style: ExcelStyleOptions,
}

fn default_reconcile_name() -> String {
    "双表核对报告".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReconcilePreviewTable {
    pub headers: Vec<String>,
    pub rows: Vec<Vec<String>>,
    pub total_rows: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReconcileSummary {
    pub main_rows: usize,
    pub secondary_rows: usize,
    pub matched_count: usize,
    pub only_main_count: usize,
    pub only_secondary_count: usize,
    pub diff_count: usize,
    #[serde(default)]
    pub output_file_name: String,
    #[serde(default)]
    pub output_sheets: Vec<String>,
    #[serde(default)]
    pub summary_rows: Vec<Vec<String>>,
    pub matched_preview: ReconcilePreviewTable,
    pub only_main_preview: ReconcilePreviewTable,
    pub only_secondary_preview: ReconcilePreviewTable,
    pub diff_preview: ReconcilePreviewTable,
}

fn build_reconcile_summary_rows(comp: &ComputedReconcile) -> Vec<Vec<String>> {
    vec![
        vec!["主表有效行数".into(), comp.main_rows.to_string()],
        vec!["副表有效行数".into(), comp.secondary_rows.to_string()],
        vec!["已匹配行数".into(), comp.matched_count.to_string()],
        vec![
            "仅主表存在（未匹配）".into(),
            comp.only_main_rows.len().to_string(),
        ],
        vec![
            "仅副表存在（多余记录）".into(),
            comp.only_secondary_rows.len().to_string(),
        ],
        vec!["金额/数值差异异常".into(), comp.diff_rows.len().to_string()],
    ]
}

fn build_reconcile_output_sheets(config: &ReconcileConfig) -> Vec<String> {
    let mut names = vec!["核对总览".to_string()];
    if config.include_matched_sheet {
        names.push("关联核对结果".to_string());
    }
    if config.include_diff_sheet && config.amount_compare.is_some() {
        names.push("金额差异异常".to_string());
    }
    if config.include_only_main_sheet {
        names.push("仅主表存在".to_string());
    }
    if config.include_only_secondary_sheet {
        names.push("仅副表存在".to_string());
    }
    names
}

struct ComputedReconcile {
    main_rows: usize,
    secondary_rows: usize,
    matched_count: usize,
    matched_headers: Vec<String>,
    matched_rows: Vec<Vec<String>>,
    only_main_headers: Vec<String>,
    only_main_rows: Vec<Vec<String>>,
    only_secondary_headers: Vec<String>,
    only_secondary_rows: Vec<Vec<String>>,
    diff_headers: Vec<String>,
    diff_rows: Vec<Vec<String>>,
}

fn filter_table(mut table: TableData, pre: Option<&ReconcilePreFilter>) -> TableData {
    if let Some(f) = pre {
        if !f.column_name.trim().is_empty() && !f.value.trim().is_empty() {
            if let Some(ci) = table.headers.iter().position(|h| h == &f.column_name) {
                let target = f.value.trim();
                table
                    .rows
                    .retain(|r| r.get(ci).map(|s| s.trim()).unwrap_or("") == target);
            }
        }
    }
    table
}

fn build_key(row: &[String], idxs: &[usize], trim: bool, ignore_case: bool) -> String {
    idxs.iter()
        .map(|&i| {
            let mut s = row.get(i).map(|v| v.as_str()).unwrap_or("");
            if trim {
                s = s.trim();
            }
            if ignore_case {
                s.to_uppercase()
            } else {
                s.to_string()
            }
        })
        .collect::<Vec<_>>()
        .join("\u{1F}")
}

fn parse_amount(raw: &str) -> Option<f64> {
    let cleaned = raw
        .trim()
        .replace([',', '¥', '￥', '$', ' '], "");
    cleaned.parse::<f64>().ok().filter(|v| v.is_finite())
}

fn compute_reconcile(
    main_raw: TableData,
    secondary_raw: TableData,
    config: &ReconcileConfig,
    cancel: Option<&AtomicBool>,
) -> CoreResult<ComputedReconcile> {
    if config.main_key_columns.is_empty() || config.secondary_key_columns.is_empty() {
        return Err(CoreError::InvalidConfig(
            "请为主表和副表分别选择至少一个匹配键列".to_string(),
        ));
    }
    if config.main_key_columns.len() != config.secondary_key_columns.len() {
        return Err(CoreError::InvalidConfig(
            "主表和副表的匹配键列数量必须一致".to_string(),
        ));
    }

    let main_table = filter_table(main_raw, config.main_filter.as_ref());
    let sec_table = filter_table(secondary_raw, config.secondary_filter.as_ref());

    let main_key_idxs: Vec<usize> = config
        .main_key_columns
        .iter()
        .map(|name| {
            main_table
                .headers
                .iter()
                .position(|h| h == name)
                .ok_or_else(|| CoreError::InvalidConfig(format!("主表缺少匹配列「{name}」")))
        })
        .collect::<CoreResult<_>>()?;

    let sec_key_idxs: Vec<usize> = config
        .secondary_key_columns
        .iter()
        .map(|name| {
            sec_table
                .headers
                .iter()
                .position(|h| h == name)
                .ok_or_else(|| CoreError::InvalidConfig(format!("副表缺少匹配列「{name}」")))
        })
        .collect::<CoreResult<_>>()?;

    // Index secondary rows by normalized key
    let mut sec_index: HashMap<String, Vec<usize>> = HashMap::new();
    for (idx, row) in sec_table.rows.iter().enumerate() {
        let key = build_key(row, &sec_key_idxs, config.trim_keys, config.ignore_case);
        if !key.is_empty() {
            sec_index.entry(key).or_default().push(idx);
        }
    }

    // Resolve append columns
    let append_idxs: Vec<(String, usize)> = config
        .append_columns
        .iter()
        .filter_map(|name| {
            sec_table
                .headers
                .iter()
                .position(|h| h == name)
                .map(|i| (name.clone(), i))
        })
        .collect();

    // Resolve optional amount compare columns
    let amount_pair = if let Some(rule) = &config.amount_compare {
        let m_i = main_table
            .headers
            .iter()
            .position(|h| h == &rule.main_column)
            .ok_or_else(|| {
                CoreError::InvalidConfig(format!("主表缺少比对列「{}」", rule.main_column))
            })?;
        let s_i = sec_table
            .headers
            .iter()
            .position(|h| h == &rule.secondary_column)
            .ok_or_else(|| {
                CoreError::InvalidConfig(format!("副表缺少比对列「{}」", rule.secondary_column))
            })?;
        Some((m_i, s_i, rule.main_column.clone(), rule.secondary_column.clone(), rule.tolerance.abs()))
    } else {
        None
    };

    let mut matched_headers = main_table.headers.clone();
    if config.add_status_column {
        matched_headers.push("匹配状态".to_string());
    }
    for (col_name, _) in &append_idxs {
        let final_name = if matched_headers.iter().any(|h| h == col_name) {
            format!("副表_{col_name}")
        } else {
            col_name.clone()
        };
        matched_headers.push(final_name);
    }

    let mut diff_headers = main_table.headers.clone();
    if let Some((_, _, _, ref s_col, _)) = amount_pair {
        diff_headers.push(format!("副表_{s_col}"));
        diff_headers.push("差额(副表-主表)".to_string());
        diff_headers.push("差异说明".to_string());
    }

    let mut matched_rows = Vec::with_capacity(main_table.rows.len());
    let mut only_main_rows = Vec::new();
    let mut diff_rows = Vec::new();
    let mut matched_sec_indices: HashSet<usize> = HashSet::new();
    let mut matched_count = 0usize;

    for (r_idx, m_row) in main_table.rows.iter().enumerate() {
        if let Some(flag) = cancel {
            if r_idx % 2048 == 0 && flag.load(Ordering::Relaxed) {
                return Err(CoreError::Cancelled);
            }
        }
        let key = build_key(m_row, &main_key_idxs, config.trim_keys, config.ignore_case);
        let hit = if key.is_empty() {
            None
        } else {
            sec_index.get(&key)
        };

        let mut out_row = m_row.clone();
        if let Some(sec_rows_idx) = hit {
            matched_count += 1;
            for &si in sec_rows_idx {
                matched_sec_indices.insert(si);
            }
            let first_sec = &sec_table.rows[sec_rows_idx[0]];
            if config.add_status_column {
                out_row.push("已匹配".to_string());
            }
            for (_, s_col_idx) in &append_idxs {
                out_row.push(first_sec.get(*s_col_idx).cloned().unwrap_or_default());
            }

            if let Some((m_ci, s_ci, _, _, tol)) = &amount_pair {
                let m_raw = m_row.get(*m_ci).map(|s| s.as_str()).unwrap_or("");
                let m_num = parse_amount(m_raw);

                // If secondary has multiple transactions for same key, sum them cleanly
                let mut sec_sum = 0.0f64;
                let mut sec_valid = true;
                let mut sec_raw_joined = Vec::new();
                for &si in sec_rows_idx {
                    let s_raw = sec_table.rows[si].get(*s_ci).map(|s| s.as_str()).unwrap_or("");
                    sec_raw_joined.push(s_raw.trim().to_string());
                    if let Some(v) = parse_amount(s_raw) {
                        sec_sum += v;
                    } else {
                        sec_valid = false;
                    }
                }

                let (is_diff, diff_str, reason) = match (m_num, sec_valid) {
                    (Some(mv), true) => {
                        let d = sec_sum - mv;
                        if d.abs() > *tol {
                            (
                                true,
                                format!("{d:.2}"),
                                if d > 0.0 {
                                    "实缴高于应收（多缴）".to_string()
                                } else {
                                    "实缴低于应收（少缴）".to_string()
                                },
                            )
                        } else {
                            (false, String::new(), String::new())
                        }
                    }
                    _ => (
                        true,
                        "".to_string(),
                        "金额字段无法解析为数字".to_string(),
                    ),
                };

                if is_diff {
                    let mut d_row = m_row.clone();
                    d_row.push(if sec_valid {
                        format!("{sec_sum:.2}")
                    } else {
                        sec_raw_joined.join(" + ")
                    });
                    d_row.push(diff_str);
                    d_row.push(reason);
                    diff_rows.push(d_row);
                }
            }
        } else {
            if config.add_status_column {
                out_row.push("未匹配".to_string());
            }
            for _ in &append_idxs {
                out_row.push(String::new());
            }
            only_main_rows.push(m_row.clone());
        }

        matched_rows.push(out_row);
    }

    let only_secondary_rows: Vec<Vec<String>> = sec_table
        .rows
        .iter()
        .enumerate()
        .filter(|(i, _)| !matched_sec_indices.contains(i))
        .map(|(_, r)| r.clone())
        .collect();

    Ok(ComputedReconcile {
        main_rows: main_table.rows.len(),
        secondary_rows: sec_table.rows.len(),
        matched_count,
        matched_headers,
        matched_rows,
        only_main_headers: main_table.headers,
        only_main_rows,
        only_secondary_headers: sec_table.headers,
        only_secondary_rows,
        diff_headers,
        diff_rows,
    })
}

/// Run a live reconciliation preview and stats dashboard.
pub fn preview_reconcile<R1: Read + Seek, R2: Read + Seek>(
    main_reader: R1,
    main_name: &str,
    main_opts: &InputOptions,
    sec_reader: R2,
    sec_name: &str,
    sec_opts: &InputOptions,
    config: &ReconcileConfig,
    limit: usize,
) -> CoreResult<ReconcileSummary> {
    let main_table = read_table_source(main_reader, main_name, main_opts, None)?;
    let sec_table = read_table_source(sec_reader, sec_name, sec_opts, None)?;
    let comp = compute_reconcile(main_table, sec_table, config, None)?;
    let cap = limit.max(1);

    let output_file_name = format!("{}.xlsx", sanitize_filename(&config.output_name));
    let output_sheets = build_reconcile_output_sheets(config);
    let summary_rows = build_reconcile_summary_rows(&comp);

    Ok(ReconcileSummary {
        main_rows: comp.main_rows,
        secondary_rows: comp.secondary_rows,
        matched_count: comp.matched_count,
        only_main_count: comp.only_main_rows.len(),
        only_secondary_count: comp.only_secondary_rows.len(),
        diff_count: comp.diff_rows.len(),
        output_file_name,
        output_sheets,
        summary_rows,
        matched_preview: ReconcilePreviewTable {
            total_rows: comp.matched_rows.len(),
            headers: comp.matched_headers,
            rows: comp.matched_rows.into_iter().take(cap).collect(),
        },
        only_main_preview: ReconcilePreviewTable {
            total_rows: comp.only_main_rows.len(),
            headers: comp.only_main_headers,
            rows: comp.only_main_rows.into_iter().take(cap).collect(),
        },
        only_secondary_preview: ReconcilePreviewTable {
            total_rows: comp.only_secondary_rows.len(),
            headers: comp.only_secondary_headers,
            rows: comp.only_secondary_rows.into_iter().take(cap).collect(),
        },
        diff_preview: ReconcilePreviewTable {
            total_rows: comp.diff_rows.len(),
            headers: comp.diff_headers,
            rows: comp.diff_rows.into_iter().take(cap).collect(),
        },
    })
}

/// Execute reconciliation and export a multi-sheet Excel report.
pub fn execute_reconcile<R1, R2, F>(
    main_reader: R1,
    main_name: &str,
    main_opts: &InputOptions,
    sec_reader: R2,
    sec_name: &str,
    sec_opts: &InputOptions,
    config: &ReconcileConfig,
    output_dir: &Path,
    task_id: &str,
    cancel: Option<&AtomicBool>,
    mut on_progress: F,
) -> CoreResult<TaskResult>
where
    R1: Read + Seek,
    R2: Read + Seek,
    F: FnMut(ProgressUpdate),
{
    let start = Instant::now();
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

    report("reading", 0, None, "正在读取主表与副表…".to_string());
    let main_table = read_table_source(main_reader, main_name, main_opts, cancel)?;
    let sec_table = read_table_source(sec_reader, sec_name, sec_opts, cancel)?;

    report("reconciling", 0, Some(main_table.rows.len()), "正在进行键值匹配与差额核对…".to_string());
    let comp = compute_reconcile(main_table, sec_table, config, cancel)?;

    let mut sheets: Vec<(String, Vec<String>, Vec<Vec<String>>)> = Vec::new();
    // Always add a crisp overview summary sheet first
    let summary_rows = build_reconcile_summary_rows(&comp);
    sheets.push(("核对总览".to_string(), vec!["统计项".into(), "数量".into()], summary_rows));

    if config.include_matched_sheet {
        sheets.push(("关联核对结果".to_string(), comp.matched_headers, comp.matched_rows));
    }
    if config.include_diff_sheet && config.amount_compare.is_some() {
        sheets.push(("金额差异异常".to_string(), comp.diff_headers, comp.diff_rows));
    }
    if config.include_only_main_sheet {
        sheets.push(("仅主表存在".to_string(), comp.only_main_headers, comp.only_main_rows));
    }
    if config.include_only_secondary_sheet {
        sheets.push(("仅副表存在".to_string(), comp.only_secondary_headers, comp.only_secondary_rows));
    }

    fs::create_dir_all(output_dir)?;
    let out_file = format!("{}.xlsx", sanitize_filename(&config.output_name));
    let full_path = output_dir.join(&out_file);

    report("writing", comp.main_rows, Some(comp.main_rows), "正在写出核对报告…".to_string());
    let bytes = build_xlsx_bytes(&sheets, &config.excel_style)?;
    fs::write(&full_path, bytes)?;
    report("done", comp.main_rows, Some(comp.main_rows), "核对完成".to_string());

    Ok(TaskResult {
        output_path: full_path.to_string_lossy().into_owned(),
        is_zip: false,
        generated_files: vec![out_file],
        total_rows: comp.main_rows,
        group_count: sheets.len(),
        elapsed_ms: start.elapsed().as_millis() as u64,
        summary: format!(
            "核对完成：已匹配 {} / {}，差异异常 {} 条，仅副表 {} 条",
            comp.matched_count,
            comp.main_rows,
            sheets.iter().find(|s| s.0 == "金额差异异常").map(|s| s.2.len()).unwrap_or(0),
            sheets.iter().find(|s| s.0 == "仅副表存在").map(|s| s.2.len()).unwrap_or(0)
        ),
    })
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;

    use tempfile::tempdir;

    use super::*;

    #[test]
    fn reconciles_main_and_secondary_tables_with_amount_diff() {
        let main_csv = "编号,姓名,应收金额\nuid001x,张三,300\nuid002,李四,300\nuid003,王五,300\n";
        let sec_csv = "业务类别,客户编号,实收金额\n项目A,UID001X,300.00\n项目A,UID002,250.00\n项目A,UID999,300.00\n项目B,UID003,300.00\n";

        let cfg = ReconcileConfig {
            main_key_columns: vec!["编号".into()],
            secondary_key_columns: vec!["客户编号".into()],
            trim_keys: true,
            ignore_case: true,
            main_filter: None,
            secondary_filter: Some(ReconcilePreFilter {
                column_name: "业务类别".into(),
                value: "项目A".into(),
            }),
            append_columns: vec!["实收金额".into()],
            add_status_column: true,
            amount_compare: Some(AmountCompareRule {
                main_column: "应收金额".into(),
                secondary_column: "实收金额".into(),
                tolerance: 0.01,
            }),
            include_matched_sheet: true,
            include_only_main_sheet: true,
            include_only_secondary_sheet: true,
            include_diff_sheet: true,
            output_name: "对账报告".into(),
            excel_style: ExcelStyleOptions::default(),
        };

        let summary = preview_reconcile(
            Cursor::new(main_csv.as_bytes()),
            "清单.csv",
            &InputOptions::default(),
            Cursor::new(sec_csv.as_bytes()),
            "流水.csv",
            &InputOptions::default(),
            &cfg,
            50,
        )
        .unwrap();

        assert_eq!(summary.matched_count, 2); // 张三 & 李四 matched
        assert_eq!(summary.only_main_count, 1); // 王五 unmatched (other product filtered out)
        assert_eq!(summary.only_secondary_count, 1); // 999999 extra transaction
        assert_eq!(summary.diff_count, 1); // 李四 paid 250 vs 300

        let dir = tempdir().unwrap();
        let res = execute_reconcile(
            Cursor::new(main_csv.as_bytes()),
            "清单.csv",
            &InputOptions::default(),
            Cursor::new(sec_csv.as_bytes()),
            "流水.csv",
            &InputOptions::default(),
            &cfg,
            dir.path(),
            "r1",
            None,
            |_| {},
        )
        .unwrap();
        assert!(Path::new(&res.output_path).exists());
        assert_eq!(res.group_count, 5);
        assert_eq!(summary.output_file_name, "对账报告.xlsx");
        assert_eq!(
            summary.output_sheets,
            vec!["核对总览", "关联核对结果", "金额差异异常", "仅主表存在", "仅副表存在"]
        );
        assert_eq!(summary.summary_rows.len(), 6);
    }

    #[test]
    fn reconciles_multi_sheet_main_and_secondary() {
        use rust_xlsxwriter::Workbook;

        let mut main_wb = Workbook::new();
        for (sheet, id, name) in [("一月", "U1", "张三"), ("二月", "U2", "李四")] {
            let ws = main_wb.add_worksheet();
            ws.set_name(sheet).unwrap();
            ws.write_string(0, 0, "编号").unwrap();
            ws.write_string(0, 1, "姓名").unwrap();
            ws.write_string(1, 0, id).unwrap();
            ws.write_string(1, 1, name).unwrap();
        }
        let main_bytes = main_wb.save_to_buffer().unwrap();

        let mut sec_wb = Workbook::new();
        for (sheet, id) in [("A", "U1"), ("B", "U3")] {
            let ws = sec_wb.add_worksheet();
            ws.set_name(sheet).unwrap();
            ws.write_string(0, 0, "编号").unwrap();
            ws.write_string(1, 0, id).unwrap();
        }
        let sec_bytes = sec_wb.save_to_buffer().unwrap();

        let cfg = ReconcileConfig {
            main_key_columns: vec!["编号".into()],
            secondary_key_columns: vec!["编号".into()],
            trim_keys: true,
            ignore_case: true,
            main_filter: None,
            secondary_filter: None,
            append_columns: vec![],
            add_status_column: true,
            amount_compare: None,
            include_matched_sheet: true,
            include_only_main_sheet: true,
            include_only_secondary_sheet: true,
            include_diff_sheet: true,
            output_name: "多表核对".into(),
            excel_style: ExcelStyleOptions::default(),
        };

        let summary = preview_reconcile(
            Cursor::new(main_bytes),
            "main.xlsx",
            &InputOptions {
                selected_sheets: Some(vec!["一月".into(), "二月".into()]),
                ..InputOptions::default()
            },
            Cursor::new(sec_bytes),
            "sec.xlsx",
            &InputOptions {
                selected_sheets: Some(vec!["A".into(), "B".into()]),
                ..InputOptions::default()
            },
            &cfg,
            50,
        )
        .unwrap();

        assert_eq!(summary.main_rows, 2);
        assert_eq!(summary.secondary_rows, 2);
        assert_eq!(summary.matched_count, 1);
        assert_eq!(summary.only_main_count, 1);
        assert_eq!(summary.only_secondary_count, 1);
        assert_eq!(
            summary.output_sheets,
            vec!["核对总览", "关联核对结果", "仅主表存在", "仅副表存在"]
        );
    }
}
