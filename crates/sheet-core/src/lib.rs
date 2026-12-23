pub mod error;
pub mod io;
pub mod model;
pub mod ops;

pub use error::{CoreError, CoreResult};
pub use io::reader::{preview_path, preview_source, read_sheets_source, read_table_source};
pub use model::*;
pub use ops::clean::{
    CaseMode, CleanConfig, CleanPreviewResult, CleanStep, DedupMode, FilterOp, MaskPreset,
    apply_clean_steps, execute_clean, preview_clean,
};
pub use ops::convert::{
    ConvertConfig, ConvertPreviewResult, ConvertPreviewSheet, execute_convert, preview_convert,
};
pub use ops::date_parse::DateGranularity;
pub use ops::merge::{
    HeaderAlignment, MergeConfig, MergeFileMeta, MergeHeaderReport, MergeInspection,
    MergeInputItem, MergeOutputMode, MergePreviewResult, MergePreviewSheet,
    MergeSourceHeaderReport, execute_merge, inspect_and_preview_merge, inspect_merge_sources,
    preview_merge,
};
pub use ops::reconcile::{
    AmountCompareRule, ReconcileConfig, ReconcilePreFilter, ReconcilePreviewTable,
    ReconcileSummary, execute_reconcile, preview_reconcile,
};
pub use ops::split::{
    SplitConfig, SplitDryRunResult, SplitGroupSummary, SplitMode, SplitOutputTarget,
    SplitPreviewGroup, SplitPreviewResult, dry_run_split, execute_split, preview_split,
};
pub use ops::validate::{
    AggFunc, SummarizeConfig, SummarizePreviewResult, ValidateConfig, ValidatePreviewResult,
    ValidationExportMode, ValidationRule, ValidationRuleKind, execute_summarize, execute_validate,
    preview_summarize, preview_validate, validate_cn_id_card,
};
