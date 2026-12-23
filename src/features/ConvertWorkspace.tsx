import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  FileSpreadsheet,
  FileText,
  ShieldCheck,
  SlidersHorizontal,
  Table2,
} from "lucide-react";
import type {
  ColumnMeta,
  ConvertConfig,
  ConvertPreviewResult,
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
  formatDelimiterLabel,
  isTauriRuntime,
  listenTaskProgress,
  previewConvert,
} from "@/lib/tauri";
import { FileDropZone } from "@/components/FileDropZone";
import { FileContextBar } from "@/components/FileContextBar";
import { OutputPreviewBanner } from "@/components/OutputPreviewBanner";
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

  const [previewMode, setPreviewMode] = useState<"output" | "source">("output");
  const [textSubMode, setTextSubMode] = useState<"table" | "raw">("table");
  const [convertPreview, setConvertPreview] = useState<ConvertPreviewResult | null>(null);
  const [convertPreviewLoading, setConvertPreviewLoading] = useState(false);
  const [convertPreviewError, setConvertPreviewError] = useState<string | null>(null);
  const [activeSheetIdx, setActiveSheetIdx] = useState<number>(0);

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
    setActiveSheetIdx(0);
    setConvertPreview(null);
    setConvertPreviewError(null);
    if (!file) return;
    const fmt = file.preview.inspection.format;
    if (fmt === "csv" || fmt === "txt") {
      setTargetFormat("xlsx");
    } else {
      setTargetFormat("csv");
    }
  }, [file?.path]);

  const explicitSelectedSheets = useMemo(() => {
    if (
      file?.options.selectedSheets &&
      file.options.selectedSheets.length >= 2
    ) {
      return file.options.selectedSheets;
    }
    return null;
  }, [file?.options.selectedSheets]);

  // Auto-fetch conversion output preview (debounced 280ms, cancellation-guarded)
  useEffect(() => {
    if (!file || !isTauriRuntime()) {
      setConvertPreview(null);
      setConvertPreviewError(null);
      setConvertPreviewLoading(false);
      return;
    }

    let cancelled = false;
    const timer = window.setTimeout(() => {
      setConvertPreviewLoading(true);
      setConvertPreviewError(null);

      const cfg: ConvertConfig = {
        targetFormat,
        exportAllSheets: explicitSelectedSheets ? false : exportAllSheets,
        selectedSheets: explicitSelectedSheets,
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
      };

      previewConvert({
        path: file.path,
        displayName: file.preview.inspection.fileName,
        inputOptions: file.options,
        config: cfg,
        rowLimit: 50,
      })
        .then((res) => {
          if (cancelled) return;
          setConvertPreview(res);
          setConvertPreviewError(null);
        })
        .catch((err) => {
          if (cancelled) return;
          setConvertPreview(null);
          setConvertPreviewError(String(err));
        })
        .finally(() => {
          if (!cancelled) setConvertPreviewLoading(false);
        });
    }, 280);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    file,
    targetFormat,
    exportAllSheets,
    explicitSelectedSheets,
    packageZip,
    withHeader,
    freezeHeader,
    autoColWidth,
    textGuard,
    csvEncoding,
    csvDelimiter,
  ]);

  const safeSheetIdx =
    convertPreview && convertPreview.sheets.length > 0
      ? Math.min(activeSheetIdx, convertPreview.sheets.length - 1)
      : 0;
  const activePreviewSheet = convertPreview?.sheets[safeSheetIdx] ?? null;

  const activePreviewColumns: ColumnMeta[] = useMemo(() => {
    if (!activePreviewSheet) return [];
    const srcColumns = file?.preview.columns ?? [];
    return activePreviewSheet.headers.map((name, index) => ({
      index,
      name,
      inferredType:
        srcColumns.find((c) => c.name === name)?.inferredType ?? "text",
      nonEmptyCount: activePreviewSheet.rows.length,
      sampleValues: [],
    }));
  }, [activePreviewSheet, file?.preview.columns]);

  const outputBadges = useMemo(() => {
    const badges: string[] = [`.${targetFormat}`];
    if (targetFormat === "xlsx") {
      if (textGuard) badges.push("长数字文本保真");
      if (freezeHeader) badges.push("冻结首行");
    } else {
      badges.push(csvEncoding);
      badges.push(formatDelimiterLabel(csvDelimiter));
      badges.push(withHeader ? "含表头" : "无表头");
    }
    if (convertPreview?.isZip) badges.push("ZIP 打包");
    return badges;
  }, [
    targetFormat,
    textGuard,
    freezeHeader,
    csvEncoding,
    csvDelimiter,
    withHeader,
    convertPreview?.isZip,
  ]);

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
    exportAllSheets: explicitSelectedSheets ? false : exportAllSheets,
    selectedSheets: explicitSelectedSheets,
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
        allowMultiSheet={true}
        showIncludeSheetCol={false}
        rawRows={file.preview.rawRows}
        rawRowCount={file.preview.rawRowCount}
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
          <OutputPreviewBanner
            tabs={[
              {
                id: "output",
                label: "即将输出预览",
                badge: convertPreview
                  ? `${convertPreview.sheetCount} 表`
                  : undefined,
              },
              {
                id: "source",
                label: "源表数据",
                badge: file.preview.inspection.totalRows,
              },
            ]}
            activeTab={previewMode}
            onSelectTab={(id) => setPreviewMode(id as "output" | "source")}
            loading={previewMode === "output" && convertPreviewLoading}
            rightSlot={
              previewMode === "output" && targetFormat !== "xlsx" ? (
                <div className="inline-flex items-center p-0.5 rounded-md bg-[var(--bg-subtle)] border border-[var(--border-subtle)]">
                  <button
                    type="button"
                    onClick={() => setTextSubMode("table")}
                    className={`px-2 py-0.5 rounded text-[11px] font-medium transition-colors cursor-pointer ${
                      textSubMode === "table"
                        ? "bg-[var(--bg-surface)] text-indigo-600 dark:text-indigo-400 shadow-xs"
                        : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    表格视图
                  </button>
                  <button
                    type="button"
                    onClick={() => setTextSubMode("raw")}
                    className={`px-2 py-0.5 rounded text-[11px] font-medium transition-colors cursor-pointer ${
                      textSubMode === "raw"
                        ? "bg-[var(--bg-surface)] text-indigo-600 dark:text-indigo-400 shadow-xs"
                        : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    文本原文
                  </button>
                </div>
              ) : undefined
            }
            outputFileName={
              previewMode === "output"
                ? (convertPreview?.primaryOutputName ?? null)
                : null
            }
            summaryText={
              previewMode === "output" && convertPreview
                ? `共 ${convertPreview.sheetCount} 个输出表 · 合计 ${convertPreview.totalRows.toLocaleString()} 行`
                : null
            }
            badges={previewMode === "output" ? outputBadges : undefined}
            items={
              previewMode === "output" &&
              convertPreview &&
              convertPreview.sheets.length > 0
                ? convertPreview.sheets.map((s, idx) => ({
                    id: String(idx),
                    label: s.outputName,
                    count: s.totalRows,
                  }))
                : undefined
            }
            activeItemId={String(safeSheetIdx)}
            onSelectItem={(id) => setActiveSheetIdx(Number(id) || 0)}
          />

          {previewMode === "output" ? (
            convertPreviewError ? (
              <div className="flex-1 flex flex-col items-center justify-center p-6 text-center gap-2 bg-[var(--bg-surface)]">
                <AlertCircle className="w-6 h-6 text-rose-500" />
                <div className="text-[13px] font-medium text-rose-600 dark:text-rose-400">
                  转换预览计算失败
                </div>
                <div className="text-[12px] text-[var(--text-muted)] max-w-md break-words">
                  {convertPreviewError}
                </div>
              </div>
            ) : targetFormat !== "xlsx" &&
              textSubMode === "raw" &&
              activePreviewSheet &&
              activePreviewSheet.textPreview !== null ? (
              <div className="flex-1 min-h-0 flex flex-col bg-[var(--bg-surface)]">
                <div className="flex-1 min-h-0 overflow-auto overscroll-contain p-3">
                  <div className="font-mono text-[12px] leading-relaxed text-[var(--text-primary)] whitespace-pre">
                    {activePreviewSheet.textPreview
                      .split(/\r?\n/)
                      .map((line, lineIdx) => (
                        <div
                          key={lineIdx}
                          className="flex hover:bg-[var(--bg-hover)]/50 rounded-sm"
                        >
                          <span className="w-10 pr-3 text-right select-none text-[var(--text-muted)] tabular-nums shrink-0">
                            {lineIdx + 1}
                          </span>
                          <span className="flex-1">{line}</span>
                        </div>
                      ))}
                  </div>
                </div>
                <div className="h-8 px-3 border-t border-[var(--border-subtle)] bg-[var(--bg-canvas)] flex items-center justify-between text-[11px] text-[var(--text-muted)] shrink-0">
                  <span className="tabular-nums">
                    预览前 30 行 · 导出编码：{csvEncoding} · 分隔符：
                    {formatDelimiterLabel(csvDelimiter)}
                  </span>
                </div>
              </div>
            ) : activePreviewSheet ? (
              <DataPreviewTable
                columns={activePreviewColumns}
                rows={activePreviewSheet.rows}
                totalRows={activePreviewSheet.totalRows}
                truncated={
                  activePreviewSheet.totalRows > activePreviewSheet.rows.length
                }
                emptyText="当前工作表无可预览的数据行"
              />
            ) : (
              <DataPreviewTable
                columns={[]}
                rows={[]}
                totalRows={0}
                truncated={false}
                emptyText={
                  !isTauriRuntime()
                    ? "请在桌面端或本地服务环境中实时预览转换输出"
                    : "正在计算转换输出预览…"
                }
              />
            )
          ) : (
            <DataPreviewTable
              columns={file.preview.columns}
              rows={file.preview.rows}
              totalRows={file.preview.inspection.totalRows}
              truncated={file.preview.truncated}
              onSetHeaderRow={(idx) =>
                onChangeInputOptions({
                  hasHeader: true,
                  headerRowIndex:
                    file.preview.inspection.headerRowIndex +
                    (file.preview.inspection.hasHeader
                      ? file.preview.inspection.headerRowCount
                      : 0) +
                    idx,
                  headerRowCount: 1,
                })
              }
            />
          )}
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
              {isSourceExcel &&
                (explicitSelectedSheets ? (
                  <div className="rounded-lg border border-indigo-500/25 bg-[var(--accent-soft)]/50 px-2.5 py-2 text-[12px] text-indigo-700 dark:text-indigo-300">
                    已通过顶部工作表选择器选定{" "}
                    <span className="font-semibold tabular-nums">
                      {explicitSelectedSheets.length}
                    </span>{" "}
                    个工作表分别转换
                  </div>
                ) : (
                  hasMultipleSheets && (
                    <label className="flex items-center gap-2 text-[12.5px] text-[var(--text-secondary)] cursor-pointer">
                      <input
                        type="checkbox"
                        checked={exportAllSheets}
                        onChange={(e) => setExportAllSheets(e.target.checked)}
                        className="accent-indigo-600"
                      />
                      <span>
                        保留原工作簿全部 {file.preview.inspection.sheets.length} 个工作表
                      </span>
                    </label>
                  )
                ))}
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
                  <option value={"\t"} className="bg-[var(--bg-surface)]">制表符 (Tab)</option>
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

              {isSourceExcel &&
                (explicitSelectedSheets ? (
                  <div className="space-y-2 pt-1 border-t border-[var(--border-subtle)]">
                    <div className="rounded-lg border border-indigo-500/25 bg-[var(--accent-soft)]/50 px-2.5 py-2 text-[12px] text-indigo-700 dark:text-indigo-300">
                      已通过顶部工作表选择器选定{" "}
                      <span className="font-semibold tabular-nums">
                        {explicitSelectedSheets.length}
                      </span>{" "}
                      个工作表分别转换
                    </div>
                    <label className="flex items-center gap-2 text-[12.5px] text-[var(--text-secondary)] cursor-pointer">
                      <input
                        type="checkbox"
                        checked={packageZip}
                        onChange={(e) => setPackageZip(e.target.checked)}
                        className="accent-indigo-600"
                      />
                      <span>将多个导出文件打包为 .zip</span>
                    </label>
                  </div>
                ) : (
                  hasMultipleSheets && (
                    <div className="space-y-2 pt-1 border-t border-[var(--border-subtle)]">
                      <label className="flex items-center gap-2 text-[12.5px] text-[var(--text-secondary)] cursor-pointer">
                        <input
                          type="checkbox"
                          checked={exportAllSheets}
                          onChange={(e) => setExportAllSheets(e.target.checked)}
                          className="accent-indigo-600"
                        />
                        <span>
                          导出全部 {file.preview.inspection.sheets.length} 个工作表
                        </span>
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
                  )
                ))}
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
