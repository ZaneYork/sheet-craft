export type ModuleId =
  | "split"
  | "merge"
  | "convert"
  | "clean"
  | "reconcile"
  | "validate";

export type ThemeMode = "system" | "light" | "dark";

export type FileFormat = "xlsx" | "xls" | "xlsb" | "ods" | "csv" | "txt";

export type OutputFormat = "xlsx" | "csv" | "txt";

export type TextEncoding =
  | "UTF-8"
  | "UTF-8-BOM"
  | "GB18030"
  | "UTF-16LE"
  | "UTF-16BE";

export type ColumnType = "text" | "number" | "date" | "id_like" | "empty";

export interface ColumnMeta {
  index: number;
  name: string;
  inferredType: ColumnType;
  nonEmptyCount: number;
  sampleValues: string[];
}

export interface SheetInfo {
  name: string;
  rowCount: number | null;
  colCount: number | null;
}

export interface InputOptions {
  sheetName?: string | null;
  selectedSheets?: string[] | null;
  includeSheetCol?: boolean;
  hasHeader: boolean;
  headerRowIndex: number;
  /** 表头占据行数：1=单行，>=2=多级表头，0=自动识别 */
  headerRowCount: number;
  encoding?: TextEncoding | null;
  delimiter?: string | null;
  previewLimit: number;
}

export interface FileInspection {
  fileName: string;
  fileSize: number;
  format: FileFormat;
  sheets: SheetInfo[];
  activeSheet: string | null;
  activeSheets?: string[];
  detectedEncoding: TextEncoding | null;
  detectedDelimiter: string | null;
  headerDelimiter: string | null;
  totalRows: number;
  totalCols: number;
  hasHeader: boolean;
  headerRowIndex: number;
  headerRowCount: number;
  autoHeaderDetected?: boolean;
  headerNotice?: string | null;
}

export interface TablePreview {
  inspection: FileInspection;
  columns: ColumnMeta[];
  rows: string[][];
  truncated: boolean;
  rawRows?: string[][];
  rawRowCount?: number;
}

export interface PlatformInfo {
  os: string;
  arch?: string;
  isMobile: boolean;
  supportsDragDrop: boolean;
  defaultZipMultiFile: boolean;
}

export interface LaunchAction {
  module: ModuleId | null;
  pickAction: boolean;
  files: string[];
}

export interface ContextMenuStatus {
  supported: boolean;
  installed: boolean;
  platform: string;
  menuEntryLabel: string;
  subItems: string[];
  detail: string;
}

export interface PresetItem {
  id: string;
  name: string;
  module: ModuleId;
  description?: string | null;
  schemaVersion: number;
  createdAt: string;
  updatedAt: string;
  config: Record<string, unknown>;
}

export interface LoadedFileState {
  path: string;
  options: InputOptions;
  preview: TablePreview;
}

export interface ExcelStyleOptions {
  withHeader: boolean;
  freezeHeader: boolean;
  autoColWidth: boolean;
  textGuard: boolean;
}

export interface CsvWriteOptions {
  withHeader: boolean;
  encoding: TextEncoding;
  delimiter: string;
}

export interface ProgressUpdate {
  taskId: string;
  phase: string;
  processed: number;
  total: number | null;
  percent: number;
  message: string;
}

export interface TaskResult {
  outputPath: string;
  isZip: boolean;
  generatedFiles: string[];
  totalRows: number;
  groupCount: number;
  elapsedMs: number;
  summary: string;
}

export type DateGranularity = "year" | "quarter" | "month" | "custom_months";

export type SplitMode =
  | { type: "rows"; max_rows: number }
  | {
      type: "column";
      column_name: string;
      skip_empty: boolean;
      empty_label: string;
    }
  | {
      type: "date";
      column_name: string;
      granularity: DateGranularity;
      custom_months: number;
      custom_format?: string | null;
    };

export type SplitOutputTarget = "multi_sheet" | "multi_file";

export interface SplitConfig {
  mode: SplitMode;
  outputTarget: SplitOutputTarget;
  outputFormat: OutputFormat;
  csvOptions: CsvWriteOptions;
  excelStyle: ExcelStyleOptions;
  packageZip: boolean;
  nameTemplate: string;
  addSeqCol: boolean;
  selectedColumns?: string[] | null;
  sortGroups: boolean;
}

export interface SplitGroupSummary {
  label: string;
  rowCount: number;
}

export interface SplitDryRunResult {
  totalRows: number;
  groupCount: number;
  groups: SplitGroupSummary[];
  truncatedGroups: number;
}

export interface SplitPreviewGroup {
  label: string;
  outputName: string;
  rowCount: number;
  rows: string[][];
}

export interface SplitPreviewResult {
  totalRows: number;
  groupCount: number;
  headers: string[];
  outputSummary: string;
  primaryOutputName: string;
  groups: SplitPreviewGroup[];
  truncatedGroups: number;
}

export type HeaderAlignment = "union" | "intersection" | "positional";
export type MergeOutputMode = "single_sheet" | "multi_sheet";

export interface MergeSourceDto {
  path: string;
  displayName?: string | null;
  options?: InputOptions | null;
  selectedSheets?: string[] | null;
}

export interface MergeConfig {
  alignment: HeaderAlignment;
  outputMode: MergeOutputMode;
  outputFormat: OutputFormat;
  allSheets: boolean;
  addSourceFileCol: boolean;
  addSourceSheetCol: boolean;
  skipEmptyRows: boolean;
  outputName: string;
  columnAliases?: Record<string, string>;
  excelStyle: ExcelStyleOptions;
  csvOptions: CsvWriteOptions;
}

export interface MergeSourceHeaderReport {
  fileName: string;
  sheetName: string | null;
  headers: string[];
  missingFromUnion: string[];
  rowCount: number;
}

export interface MergeHeaderReport {
  allIdentical: boolean;
  unionHeaders: string[];
  commonHeaders: string[];
  totalRows: number;
  sources: MergeSourceHeaderReport[];
}

export interface MergePreviewSheet {
  label: string;
  headers: string[];
  rows: string[][];
  totalRows: number;
}

export interface MergeFileMeta {
  fileName: string;
  sheets: SheetInfo[];
  selectedSheets: string[];
  detectedHeaderRow: number;
  detectedHeaderCount: number;
  rawRows: string[][];
}

export interface MergePreviewResult {
  mode: MergeOutputMode;
  headers: string[];
  rows: string[][];
  totalRows: number;
  previewLimit: number;
  sourceCount: number;
  outputFileName?: string;
  sheets: MergePreviewSheet[];
}

export interface MergeInspection {
  report: MergeHeaderReport;
  preview: MergePreviewResult;
  files?: MergeFileMeta[];
}

export interface ConvertConfig {
  targetFormat: OutputFormat;
  exportAllSheets: boolean;
  selectedSheets?: string[] | null;
  packageZip: boolean;
  excelStyle: ExcelStyleOptions;
  csvOptions: CsvWriteOptions;
}

export interface ConvertPreviewSheet {
  sourceSheet: string | null;
  outputName: string;
  headers: string[];
  rows: string[][];
  totalRows: number;
  textPreview: string | null;
}

export interface ConvertPreviewResult {
  targetFormat: OutputFormat;
  isZip: boolean;
  primaryOutputName: string;
  outputFiles: string[];
  totalRows: number;
  sheetCount: number;
  sheets: ConvertPreviewSheet[];
}

// ==================== M3: Clean ====================

export type FilterOp =
  | "equals"
  | "not_equals"
  | "contains"
  | "not_contains"
  | "starts_with"
  | "is_empty"
  | "not_empty"
  | "regex"
  | "greater_than"
  | "less_than";

export type DedupMode = "keep_first" | "keep_last" | "only_duplicates";
export type MaskPreset = "id_card" | "phone" | "name" | "bank_card" | "email" | "custom";
export type CaseMode = "upper" | "lower";

export type CleanStep =
  | { type: "trim_whitespace"; columns?: string[] | null }
  | { type: "drop_empty_rows"; columns?: string[] | null }
  | { type: "select_columns"; columns: string[] }
  | { type: "rename_column"; from: string; to: string }
  | { type: "add_seq_column"; column_name: string }
  | {
      type: "filter_rows";
      column_name: string;
      op: FilterOp;
      value: string;
      case_sensitive?: boolean;
    }
  | { type: "deduplicate"; columns: string[]; mode: DedupMode }
  | {
      type: "mask_sensitive";
      column_name: string;
      preset: MaskPreset;
      custom_start?: number | null;
      custom_end?: number | null;
    }
  | {
      type: "replace_text";
      column_name?: string | null;
      pattern: string;
      replacement: string;
      use_regex?: boolean;
    }
  | { type: "change_case"; column_name: string; mode: CaseMode };

export interface CleanConfig {
  steps: CleanStep[];
  outputFormat: OutputFormat;
  excelStyle: ExcelStyleOptions;
  csvOptions: CsvWriteOptions;
  outputName: string;
}

export interface CleanPreviewResult {
  headers: string[];
  rows: string[][];
  originalRows: number;
  resultRows: number;
  truncated: boolean;
}

// ==================== M3: Reconcile ====================

export interface ReconcilePreFilter {
  columnName: string;
  value: string;
}

export interface AmountCompareRule {
  mainColumn: string;
  secondaryColumn: string;
  tolerance: number;
}

export interface ReconcileConfig {
  mainKeyColumns: string[];
  secondaryKeyColumns: string[];
  trimKeys: boolean;
  ignoreCase: boolean;
  mainFilter?: ReconcilePreFilter | null;
  secondaryFilter?: ReconcilePreFilter | null;
  appendColumns: string[];
  addStatusColumn: boolean;
  amountCompare?: AmountCompareRule | null;
  includeMatchedSheet: boolean;
  includeOnlyMainSheet: boolean;
  includeOnlySecondarySheet: boolean;
  includeDiffSheet: boolean;
  outputName: string;
  excelStyle: ExcelStyleOptions;
}

export interface ReconcilePreviewTable {
  headers: string[];
  rows: string[][];
  totalRows: number;
}

export interface ReconcileSummary {
  mainRows: number;
  secondaryRows: number;
  matchedCount: number;
  onlyMainCount: number;
  onlySecondaryCount: number;
  diffCount: number;
  outputFileName?: string;
  outputSheets?: string[];
  summaryRows?: string[][];
  matchedPreview: ReconcilePreviewTable;
  onlyMainPreview: ReconcilePreviewTable;
  onlySecondaryPreview: ReconcilePreviewTable;
  diffPreview: ReconcilePreviewTable;
}

// ==================== M3: Validate & Summarize ====================

export type ValidationRuleKind =
  | { type: "cn_id_card" }
  | { type: "cn_phone" }
  | { type: "email" }
  | { type: "not_empty" }
  | { type: "number_range"; min?: number | null; max?: number | null }
  | { type: "allowed_values"; values: string[] }
  | { type: "regex"; pattern: string };

export interface ValidationRule {
  columnName: string;
  kind: ValidationRuleKind;
}

export type ValidationExportMode = "invalid_only" | "valid_only" | "all_with_status";

export interface ValidateConfig {
  rules: ValidationRule[];
  exportMode: ValidationExportMode;
  outputFormat: OutputFormat;
  outputName: string;
  excelStyle: ExcelStyleOptions;
  csvOptions: CsvWriteOptions;
}

export interface ValidatePreviewResult {
  totalRows: number;
  validRows: number;
  invalidRows: number;
  headers: string[];
  invalidSampleRows: string[][];
  exportMode: ValidationExportMode;
  exportHeaders: string[];
  exportRows: string[][];
  exportTotalRows: number;
}

export type AggFunc = "count" | "distinct_count" | "sum" | "avg" | "min" | "max";

export interface SummarizeConfig {
  groupByColumn: string;
  pivotColumn?: string | null;
  explodeDelimiter?: string | null;
  valueColumn?: string | null;
  agg: AggFunc;
  addTotalRow: boolean;
  outputFormat: OutputFormat;
  outputName: string;
  excelStyle: ExcelStyleOptions;
  csvOptions: CsvWriteOptions;
}

export interface SummarizePreviewResult {
  headers: string[];
  rows: string[][];
  groupCount: number;
}
