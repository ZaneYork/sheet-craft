use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FileFormat {
    Xlsx,
    Xls,
    Xlsb,
    Ods,
    Csv,
    Txt,
}

impl FileFormat {
    pub fn from_filename(file_name: &str) -> Option<Self> {
        let ext = file_name
            .rsplit('.')
            .next()
            .map(|s| s.to_ascii_lowercase())?;
        match ext.as_str() {
            "xlsx" | "xlsm" => Some(Self::Xlsx),
            "xls" => Some(Self::Xls),
            "xlsb" => Some(Self::Xlsb),
            "ods" => Some(Self::Ods),
            "csv" => Some(Self::Csv),
            "txt" | "tsv" | "dat" => Some(Self::Txt),
            _ => None,
        }
    }

    pub fn is_excel(self) -> bool {
        matches!(self, Self::Xlsx | Self::Xls | Self::Xlsb | Self::Ods)
    }

    pub fn is_delimited(self) -> bool {
        matches!(self, Self::Csv | Self::Txt)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum TextEncoding {
    #[serde(rename = "UTF-8")]
    Utf8,
    #[serde(rename = "UTF-8-BOM")]
    Utf8Bom,
    #[serde(rename = "GB18030")]
    Gb18030,
    #[serde(rename = "UTF-16LE")]
    Utf16Le,
    #[serde(rename = "UTF-16BE")]
    Utf16Be,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ColumnType {
    Text,
    Number,
    Date,
    IdLike,
    Empty,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ColumnMeta {
    pub index: usize,
    pub name: String,
    pub inferred_type: ColumnType,
    pub non_empty_count: usize,
    pub sample_values: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SheetInfo {
    pub name: String,
    pub row_count: Option<usize>,
    pub col_count: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InputOptions {
    pub sheet_name: Option<String>,
    #[serde(default)]
    pub selected_sheets: Option<Vec<String>>,
    #[serde(default)]
    pub include_sheet_col: bool,
    #[serde(default = "default_true")]
    pub has_header: bool,
    #[serde(default)]
    pub header_row_index: usize,
    /// 表头占据的行数：1 = 单行表头，>=2 = 多级表头（自动拍平列名），0 = 自动识别
    #[serde(default = "default_header_row_count")]
    pub header_row_count: usize,
    pub encoding: Option<TextEncoding>,
    pub delimiter: Option<char>,
    #[serde(default = "default_preview_limit")]
    pub preview_limit: usize,
}

pub fn default_true() -> bool {
    true
}

fn default_header_row_count() -> usize {
    0
}

fn default_preview_limit() -> usize {
    100
}

impl Default for InputOptions {
    fn default() -> Self {
        Self {
            sheet_name: None,
            selected_sheets: None,
            include_sheet_col: false,
            has_header: true,
            header_row_index: 0,
            header_row_count: 0,
            encoding: None,
            delimiter: None,
            preview_limit: 100,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileInspection {
    pub file_name: String,
    pub file_size: u64,
    pub format: FileFormat,
    pub sheets: Vec<SheetInfo>,
    pub active_sheet: Option<String>,
    #[serde(default)]
    pub active_sheets: Vec<String>,
    pub detected_encoding: Option<TextEncoding>,
    pub detected_delimiter: Option<char>,
    pub header_delimiter: Option<char>,
    pub total_rows: usize,
    pub total_cols: usize,
    pub has_header: bool,
    pub header_row_index: usize,
    /// 实际识别到的表头行数（多级表头 > 1）
    pub header_row_count: usize,
    #[serde(default)]
    pub auto_header_detected: bool,
    #[serde(default)]
    pub header_notice: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TablePreview {
    pub inspection: FileInspection,
    pub columns: Vec<ColumnMeta>,
    pub rows: Vec<Vec<String>>,
    pub truncated: bool,
    #[serde(default)]
    pub raw_rows: Vec<Vec<String>>,
    #[serde(default)]
    pub raw_row_count: usize,
}

/// Full in-memory table representation used by grouping/merge/analysis operations.
#[derive(Debug, Clone)]
pub struct TableData {
    pub headers: Vec<String>,
    pub rows: Vec<Vec<String>>,
    pub sheet_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PresetItem {
    pub id: String,
    pub name: String,
    pub module: String,
    pub description: Option<String>,
    pub schema_version: u32,
    pub created_at: String,
    pub updated_at: String,
    pub config: serde_json::Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProgressUpdate {
    pub task_id: String,
    pub phase: String,
    pub processed: usize,
    pub total: Option<usize>,
    pub percent: f32,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskResult {
    pub output_path: String,
    pub is_zip: bool,
    pub generated_files: Vec<String>,
    pub total_rows: usize,
    pub group_count: usize,
    pub elapsed_ms: u64,
    pub summary: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum OutputFormat {
    Xlsx,
    Csv,
    Txt,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExcelStyleOptions {
    #[serde(default = "default_true")]
    pub with_header: bool,
    #[serde(default = "default_true")]
    pub freeze_header: bool,
    #[serde(default = "default_true")]
    pub auto_col_width: bool,
    #[serde(default = "default_true")]
    pub text_guard: bool,
}

impl Default for ExcelStyleOptions {
    fn default() -> Self {
        Self {
            with_header: true,
            freeze_header: true,
            auto_col_width: true,
            text_guard: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CsvWriteOptions {
    #[serde(default = "default_true")]
    pub with_header: bool,
    #[serde(default = "default_csv_encoding")]
    pub encoding: TextEncoding,
    #[serde(default = "default_comma")]
    pub delimiter: char,
}

fn default_csv_encoding() -> TextEncoding {
    TextEncoding::Utf8Bom
}

fn default_comma() -> char {
    ','
}

impl Default for CsvWriteOptions {
    fn default() -> Self {
        Self {
            with_header: true,
            encoding: TextEncoding::Utf8Bom,
            delimiter: ',',
        }
    }
}
