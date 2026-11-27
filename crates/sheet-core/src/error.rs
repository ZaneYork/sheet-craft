use thiserror::Error;

pub type CoreResult<T> = Result<T, CoreError>;

#[derive(Debug, Error)]
pub enum CoreError {
    #[error("文件读写失败：{0}")]
    Io(#[from] std::io::Error),

    #[error("不支持的文件格式：{0}")]
    UnsupportedFormat(String),

    #[error("Excel 解析失败：{0}")]
    ExcelRead(String),

    #[error("Excel 写入失败：{0}")]
    ExcelWrite(String),

    #[error("CSV 解析失败：{0}")]
    Csv(String),

    #[error("工作表不存在：{0}")]
    SheetNotFound(String),

    #[error("参数配置无效：{0}")]
    InvalidConfig(String),

    #[error("任务已被用户取消")]
    Cancelled,
}
