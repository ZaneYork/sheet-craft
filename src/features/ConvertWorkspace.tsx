import React, { useEffect, useRef, useState } from "react";
import {
  FileSpreadsheet,
  FileText,
  ShieldCheck,
  SlidersHorizontal,
  Table2,
} from "lucide-react";
import type {
  ConvertConfig,
  InputOptions,
  LoadedFileState,
  OutputFormat,
  PlatformInfo,
  ProgressUpdate,
  TaskResult,
  TextEncoding,
} from "@/types/sheet";
import {
  cancelTask,
  executeConvert,
  isTauriRuntime,
  listenTaskProgress,
} from "@/lib/tauri";
import { FileDropZone } from "@/components/FileDropZone";
import { FileContextBar } from "@/components/FileContextBar";
import { DataPreviewTable } from "@/components/DataPreviewTable";
import { ExecutionFooter } from "@/components/ExecutionFooter";

interface ConvertWorkspaceProps {
  file: LoadedFileState | null;
  platform: PlatformInfo;
  isDragging: boolean;
  loading: boolean;
  appliedPreset?: Record<string, unknown> | null;
  onPickFile: () => void;
  onClearFile: () => void;
  onChangeInputOptions: (patch: Partial<InputOptions>) => void;
  onSavePreset: (name: string, config: Record<string, unknown>) => void;
  onNotify: (msg: string, isError?: boolean) => void;
}

export const ConvertWorkspace: React.FC<ConvertWorkspaceProps> = ({
  file,
  platform,
  isDragging,
  loading,
  appliedPreset,
  onPickFile,
  onClearFile,
  onChangeInputOptions,
  onSavePreset,
  onNotify,
}) => {
  const [mobileTab, setMobileTab] = useState<"preview" | "config">("preview");
  const [targetFormat, setTargetFormat] = useState<OutputFormat>("csv");
  const [exportAllSheets, setExportAllSheets] = useState<boolean>(false);
  const [packageZip, setPackageZip] = useState<boolean>(platform.defaultZipMultiFile);
  const [csvEncoding, setCsvEncoding] = useState<TextEncoding>("UTF-8-BOM");
  const [csvDelimiter, setCsvDelimiter] = useState<string>(",");
  const [withHeader, setWithHeader] = useState<boolean>(true);
  const [freezeHeader, setFreezeHeader] = useState<boolean>(true);
  const [autoColWidth, setAutoColWidth] = useState<boolean>(true);
  const [textGuard, setTextGuard] = useState<boolean>(true);
  const [outputDir, setOutputDir] = useState<string | null>(null);

  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<ProgressUpdate | null>(null);
  const [result, setResult] = useState<TaskResult | null>(null);
  const activeTaskIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (!appliedPreset) return;
    if (appliedPreset.targetFormat === "xlsx" || appliedPreset.targetFormat === "csv" || appliedPreset.targetFormat === "txt") {
      setTargetFormat(appliedPreset.targetFormat);
    }
    if (typeof appliedPreset.exportAllSheets === "boolean") setExportAllSheets(appliedPreset.exportAllSheets);
    if (typeof appliedPreset.packageZip === "boolean") setPackageZip(appliedPreset.packageZip);
    if (typeof appliedPreset.csvEncoding === "string") setCsvEncoding(appliedPreset.csvEncoding as TextEncoding);
    if (typeof appliedPreset.csvDelimiter === "string") setCsvDelimiter(appliedPreset.csvDelimiter);
    if (typeof appliedPreset.withHeader === "boolean") setWithHeader(appliedPreset.withHeader);
    if (typeof appliedPreset.textGuard === "boolean") setTextGuard(appliedPreset.textGuard);
  }, [appliedPreset]);

  // Smart default target format: Excel -> CSV, CSV/TXT -> XLSX
  useEffect(() => {
    setResult(null);
    if (!file) return;
    const fmt = file.preview.inspection.format;
    if (fmt === "csv" || fmt === "txt") {
      setTargetFormat("xlsx");
    } else {
      setTargetFormat("csv");
    }
  }, [file?.path]);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    listenTaskProgress((u) => {
      if (u.taskId === activeTaskIdRef.current) setProgress(u);
    }).then((fn) => {
      unlisten = fn;
    });
    return () => unlisten?.();
  }, []);

  if (!file) {
    return (
      <FileDropZone
        platform={platform}
        isDragging={isDragging}
        loading={loading}
        title="拖入要转换的 Excel 或 CSV / TXT 文件"
        subtitle="一键解决乱码（UTF-8 BOM / GB18030）、分隔符互换（, / | / Tab）以及身份证科学计数法问题"
        onPickFile={onPickFile}
      />
    );
  }

  const isSourceExcel = file.preview.inspection.sheets.length > 0;
  const hasMultipleSheets = file.preview.inspection.sheets.length > 1;

  const buildConfig = (): ConvertConfig => ({
    targetFormat,
    exportAllSheets,
    packageZip,
    excelStyle: {
      withHeader,
      freezeHeader,
      autoColWidth,
      textGuard,
    },
    csvOptions: {
      withHeader,
      encoding: csvEncoding,
      delimiter: csvDelimiter,
    },
  });

  const handleExecute = async () => {
    if (!isTauriRuntime()) {
      onNotify("请在 Tauri 应用中执行实际格式转换", true);
      return;
    }
    const taskId = `convert_${Date.now()}`;
    activeTaskIdRef.current = taskId;
    setRunning(true);
    setResult(null);
    setProgress({
      taskId,
      phase: "starting",
      processed: 0,
      total: file.preview.inspection.totalRows,
      percent: 0,
      message: "正在转换文件…",
    });

    try {
      const res = await executeConvert({
        taskId,
        path: file.path,
        displayName: file.preview.inspection.fileName,
        inputOptions: file.options,
        config: buildConfig(),
        outputDir,
      });
      setResult(res);
      onNotify(res.summary);
    } catch (err) {
      onNotify(String(err), true);
    } finally {
      setRunning(false);
      activeTaskIdRef.current = null;
    }
  };

  const handleCancel = async () => {
    if (activeTaskIdRef.current) {
      await cancelTask(activeTaskIdRef.current);
      onNotify("正在取消转换任务…");
    }
  };

  return (
    <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
      <FileContextBar
        inspection={file.preview.inspection}
        options={file.options}
        loading={loading}
        onChangeOptions={onChangeInputOptions}
        onReplaceFile={onPickFile}
        onClearFile={onClearFile}
      />

      {/* Mobile Tab Bar */}
      <div className="lg:hidden flex items-center gap-1 p-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] shrink-0">
        <button
          type="button"
          onClick={() => setMobileTab("preview")}
          className={`flex-1 inline-flex items-center justify-center gap-1.5 h-9 rounded-lg text-[13px] font-medium ${
            mobileTab === "preview"
              ? "bg-[var(--accent-soft)] text-indigo-600 dark:text-indigo-400"
              : "text-[var(--text-secondary)]"
          }`}
        >
          <Table2 className="w-4 h-4" />
          <span>数据预览</span>
        </button>
        <button
          type="button"
          onClick={() => setMobileTab("config")}
          className={`flex-1 inline-flex items-center justify-center gap-1.5 h-9 rounded-lg text-[13px] font-medium ${
            mobileTab === "config"
              ? "bg-[var(--accent-soft)] text-indigo-600 dark:text-indigo-400"
              : "text-[var(--text-secondary)]"
          }`}
        >
          <SlidersHorizontal className="w-4 h-4" />
          <span>转换设置</span>
        </button>
      </div>

      <div className="flex-1 flex flex-col lg:flex-row min-h-0 overflow-hidden">
        <div
          className={`flex-1 min-w-0 min-h-0 h-full lg:border-r border-[var(--border-subtle)] ${
            mobileTab === "preview" ? "flex flex-col" : "hidden lg:flex lg:flex-col"
          }`}
        >
          <DataPreviewTable
            columns={file.preview.columns}
            rows={file.preview.rows}
            totalRows={file.preview.inspection.totalRows}
            truncated={file.preview.truncated}
          />
        </div>

        <div
          className={`flex-1 lg:flex-none w-full lg:w-[390px] xl:w-[420px] min-h-0 h-full overflow-y-auto overscroll-contain bg-[var(--bg-canvas)] p-4 pb-8 space-y-4 ${
            mobileTab === "config" ? "block" : "hidden lg:block"
          }`}
        >
          {/* Target Format */}
          <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 space-y-3">
            <div className="text-[12px] font-semibold text-[var(--text-secondary)]">
              目标格式
            </div>
            <div className="grid grid-cols-3 gap-2">
              {(
                [
                  { id: "xlsx", label: ".xlsx", sub: "Excel 工作簿", icon: FileSpreadsheet },
                  { id: "csv", label: ".csv", sub: "通用逗号表", icon: FileText },
                  { id: "txt", label: ".txt", sub: "自定义文本", icon: FileText },
                ] as const
              ).map((opt) => {
                const Icon = opt.icon;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setTargetFormat(opt.id)}
                    className={`p-2.5 rounded-lg border text-left transition-all cursor-pointer ${
                      targetFormat === opt.id
                        ? "border-indigo-500 bg-[var(--accent-soft)]"
                        : "border-[var(--border-subtle)] hover:bg-[var(--bg-hover)]"
                    }`}
                  >
                    <div className="flex items-center gap-1 text-[13px] font-semibold">
                      <Icon className="w-3.5 h-3.5 text-indigo-500" />
                      <span>{opt.label}</span>
                    </div>
                    <div className="text-[11px] text-[var(--text-muted)] mt-0.5">
                      {opt.sub}
                    </div>
                  </button>
                );
              })}
            </div>
          </section>

          {/* Format Specific Options */}
          {targetFormat === "xlsx" ? (
            <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 space-y-2.5">
              <div className="text-[12px] font-semibold text-[var(--text-secondary)]">
                Excel 写出选项
              </div>
              <label className="flex items-center gap-2 text-[12.5px] text-[var(--text-secondary)] cursor-pointer">
                <input
                  type="checkbox"
                  checked={textGuard}
                  onChange={(e) => setTextGuard(e.target.checked)}
                  className="accent-indigo-600"
                />
                <span className="inline-flex items-center gap-1">
                  <ShieldCheck className="w-3.5 h-3.5 text-emerald-500" />
                  长数字文本保真（保护身份证/银行卡/前导零）
                </span>
              </label>
              <label className="flex items-center gap-2 text-[12.5px] text-[var(--text-secondary)] cursor-pointer">
                <input
                  type="checkbox"
                  checked={freezeHeader}
                  onChange={(e) => setFreezeHeader(e.target.checked)}
                  className="accent-indigo-600"
                />
                <span>冻结首行并加粗表头样式</span>
              </label>
              <label className="flex items-center gap-2 text-[12.5px] text-[var(--text-secondary)] cursor-pointer">
                <input
                  type="checkbox"
                  checked={autoColWidth}
                  onChange={(e) => setAutoColWidth(e.target.checked)}
                  className="accent-indigo-600"
                />
                <span>自动适应列宽</span>
              </label>
              {isSourceExcel && hasMultipleSheets && (
                <label className="flex items-center gap-2 text-[12.5px] text-[var(--text-secondary)] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={exportAllSheets}
                    onChange={(e) => setExportAllSheets(e.target.checked)}
                    className="accent-indigo-600"
                  />
                  <span>保留原工作簿全部 {file.preview.inspection.sheets.length} 个工作表</span>
                </label>
              )}
            </section>
          ) : (
            <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 space-y-3">
              <div className="text-[12px] font-semibold text-[var(--text-secondary)]">
                文本编码与分隔符
              </div>
              <div className="space-y-1">
                <label className="block text-[12px] text-[var(--text-secondary)]">
                  目标编码
                </label>
                <select
                  value={csvEncoding}
                  onChange={(e) => setCsvEncoding(e.target.value as TextEncoding)}
                  className="w-full h-9 px-2.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[13px]"
                >
                  <option value="UTF-8-BOM" className="bg-[var(--bg-surface)]">
                    UTF-8 with BOM（推荐：Excel 双击打开不乱码）
                  </option>
                  <option value="UTF-8" className="bg-[var(--bg-surface)]">
                    UTF-8（标准无 BOM，适合程序/数据库导入）
                  </option>
                  <option value="GB18030" className="bg-[var(--bg-surface)]">
                    GB18030（兼容传统政企/财务系统）
                  </option>
                  <option value="UTF-16LE" className="bg-[var(--bg-surface)]">
                    UTF-16 LE
                  </option>
                </select>
              </div>
              <div className="space-y-1">
                <label className="block text-[12px] text-[var(--text-secondary)]">
                  列分隔符
                </label>
                <select
                  value={csvDelimiter}
                  onChange={(e) => setCsvDelimiter(e.target.value)}
                  className="w-full h-9 px-2.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[13px]"
                >
                  <option value="," className="bg-[var(--bg-surface)]">逗号 (,)</option>
                  <option value="|" className="bg-[var(--bg-surface)]">竖线 (|)</option>
                  <option value="\t" className="bg-[var(--bg-surface)]">制表符 (Tab)</option>
                  <option value=";" className="bg-[var(--bg-surface)]">分号 (;)</option>
                </select>
              </div>

              <label className="flex items-center gap-2 text-[12.5px] text-[var(--text-secondary)] cursor-pointer">
                <input
                  type="checkbox"
                  checked={withHeader}
                  onChange={(e) => setWithHeader(e.target.checked)}
                  className="accent-indigo-600"
                />
                <span>输出表头行</span>
              </label>

              {isSourceExcel && hasMultipleSheets && (
                <div className="space-y-2 pt-1 border-t border-[var(--border-subtle)]">
                  <label className="flex items-center gap-2 text-[12.5px] text-[var(--text-secondary)] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={exportAllSheets}
                      onChange={(e) => setExportAllSheets(e.target.checked)}
                      className="accent-indigo-600"
                    />
                    <span>导出全部 {file.preview.inspection.sheets.length} 个工作表</span>
                  </label>
                  {exportAllSheets && (
                    <label className="flex items-center gap-2 text-[12.5px] text-[var(--text-secondary)] cursor-pointer">
                      <input
                        type="checkbox"
                        checked={packageZip}
                        onChange={(e) => setPackageZip(e.target.checked)}
                        className="accent-indigo-600"
                      />
                      <span>将多个导出文件打包为 .zip</span>
                    </label>
                  )}
                </div>
              )}
            </section>
          )}
        </div>
      </div>

      <ExecutionFooter
        platform={platform}
        actionLabel={`转换为 .${targetFormat}`}
        running={running}
        progress={progress}
        result={result}
        outputDir={outputDir}
        onChangeOutputDir={setOutputDir}
        onSavePreset={() =>
          onSavePreset(`转换为 .${targetFormat} (${csvEncoding})`, {
            targetFormat,
            exportAllSheets,
            packageZip,
            csvEncoding,
            csvDelimiter,
            withHeader,
            textGuard,
          })
        }
        onExecute={() => void handleExecute()}
        onCancel={() => void handleCancel()}
        onDismissResult={() => setResult(null)}
      />
    </div>
  );
};
