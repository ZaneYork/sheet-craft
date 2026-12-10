import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Archive,
  ChevronDown,
  ChevronRight,
  FileSpreadsheet,
  RefreshCw,
  SlidersHorizontal,
  Table2,
} from "lucide-react";
import type {
  DateGranularity,
  InputOptions,
  LoadedFileState,
  OutputFormat,
  PlatformInfo,
  ProgressUpdate,
  SplitConfig,
  SplitDryRunResult,
  SplitOutputTarget,
  TaskResult,
  TextEncoding,
} from "@/types/sheet";
import {
  cancelTask,
  dryRunSplit,
  executeSplit,
  isTauriRuntime,
  listenTaskProgress,
} from "@/lib/tauri";
import { FileDropZone } from "@/components/FileDropZone";
import { FileContextBar } from "@/components/FileContextBar";
import { DataPreviewTable } from "@/components/DataPreviewTable";
import { ExecutionFooter } from "@/components/ExecutionFooter";

type SplitModeKind = "rows" | "column" | "date";

interface SplitWorkspaceProps {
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

export const SplitWorkspace: React.FC<SplitWorkspaceProps> = ({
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
  const [mode, setMode] = useState<SplitModeKind>("column");
  const [rowsPerChunk, setRowsPerChunk] = useState<number>(50000);
  const [selectedColumn, setSelectedColumn] = useState<string>("");
  const [skipEmptyGroup, setSkipEmptyGroup] = useState<boolean>(false);
  const [dateColumn, setDateColumn] = useState<string>("");
  const [dateGranularity, setDateGranularity] = useState<DateGranularity>("month");
  const [customMonths, setCustomMonths] = useState<number>(1);
  const [outputTarget, setOutputTarget] = useState<SplitOutputTarget>("multi_sheet");
  const [outputFormat, setOutputFormat] = useState<OutputFormat>("xlsx");
  const [csvEncoding, setCsvEncoding] = useState<TextEncoding>("UTF-8-BOM");
  const [csvDelimiter, setCsvDelimiter] = useState<string>(",");
  const [packageZip, setPackageZip] = useState<boolean>(platform.defaultZipMultiFile);
  const [addSeqCol, setAddSeqCol] = useState<boolean>(false);
  const [freezeHeader, setFreezeHeader] = useState<boolean>(true);
  const [autoColWidth, setAutoColWidth] = useState<boolean>(true);
  const [textGuard, setTextGuard] = useState<boolean>(true);
  const [withHeader, setWithHeader] = useState<boolean>(true);
  const [sortGroups, setSortGroups] = useState<boolean>(true);
  const [nameTemplate, setNameTemplate] = useState<string>("{group}_{name}");
  const [showAdvanced, setShowAdvanced] = useState<boolean>(false);
  const [outputDir, setOutputDir] = useState<string | null>(null);

  // Full-file dry run & execution state
  const [exactDryRun, setExactDryRun] = useState<SplitDryRunResult | null>(null);
  const [dryRunLoading, setDryRunLoading] = useState(false);
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<ProgressUpdate | null>(null);
  const [result, setResult] = useState<TaskResult | null>(null);
  const activeTaskIdRef = useRef<string | null>(null);

  // Apply preset when triggered
  useEffect(() => {
    if (!appliedPreset) return;
    if (appliedPreset.mode === "rows" || appliedPreset.mode === "column" || appliedPreset.mode === "date") {
      setMode(appliedPreset.mode);
    }
    if (typeof appliedPreset.rowsPerChunk === "number") setRowsPerChunk(appliedPreset.rowsPerChunk);
    if (typeof appliedPreset.splitColumn === "string") setSelectedColumn(appliedPreset.splitColumn);
    if (typeof appliedPreset.dateColumn === "string") setDateColumn(appliedPreset.dateColumn);
    if (typeof appliedPreset.dateGranularity === "string") {
      setDateGranularity(appliedPreset.dateGranularity as DateGranularity);
    }
    if (typeof appliedPreset.customMonths === "number") setCustomMonths(appliedPreset.customMonths);
    if (appliedPreset.outputTarget === "multi_sheet" || appliedPreset.outputTarget === "multi_file") {
      setOutputTarget(appliedPreset.outputTarget);
    }
    if (appliedPreset.outputFormat === "xlsx" || appliedPreset.outputFormat === "csv" || appliedPreset.outputFormat === "txt") {
      setOutputFormat(appliedPreset.outputFormat);
    }
    if (typeof appliedPreset.packageZip === "boolean") setPackageZip(appliedPreset.packageZip);
    if (typeof appliedPreset.addSeqCol === "boolean") setAddSeqCol(appliedPreset.addSeqCol);
    if (typeof appliedPreset.freezeHeader === "boolean") setFreezeHeader(appliedPreset.freezeHeader);
    if (typeof appliedPreset.autoColWidth === "boolean") setAutoColWidth(appliedPreset.autoColWidth);
    if (typeof appliedPreset.nameTemplate === "string") setNameTemplate(appliedPreset.nameTemplate);
  }, [appliedPreset]);

  // Listen for live progress events
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    listenTaskProgress((u) => {
      if (u.taskId === activeTaskIdRef.current) {
        setProgress(u);
      }
    }).then((fn) => {
      unlisten = fn;
    });
    return () => unlisten?.();
  }, []);

  const columns = file?.preview.columns ?? [];
  const effectiveSplitCol = useMemo(() => {
    if (selectedColumn && columns.some((c) => c.name === selectedColumn)) {
      return selectedColumn;
    }
    const textCol = columns.find((c) => c.inferredType === "text");
    return textCol?.name ?? columns[0]?.name ?? "";
  }, [selectedColumn, columns]);

  const effectiveDateCol = useMemo(() => {
    if (dateColumn && columns.some((c) => c.name === dateColumn)) {
      return dateColumn;
    }
    const dCol = columns.find((c) => c.inferredType === "date");
    return dCol?.name ?? columns[0]?.name ?? "";
  }, [dateColumn, columns]);

  // Reset result & exact dry-run when file changes or is cleared
  useEffect(() => {
    setResult(null);
  }, [file?.path]);

  // Reset exact dry-run when config or file changes
  useEffect(() => {
    setExactDryRun(null);
  }, [file?.path, mode, rowsPerChunk, effectiveSplitCol, effectiveDateCol, dateGranularity, customMonths, skipEmptyGroup, sortGroups]);

  const buildSplitConfig = (): SplitConfig => ({
    mode:
      mode === "rows"
        ? { type: "rows", max_rows: Math.max(1, rowsPerChunk) }
        : mode === "column"
          ? {
              type: "column",
              column_name: effectiveSplitCol,
              skip_empty: skipEmptyGroup,
              empty_label: "未分类",
            }
          : {
              type: "date",
              column_name: effectiveDateCol,
              granularity: dateGranularity,
              custom_months: customMonths,
              custom_format: null,
            },
    outputTarget,
    outputFormat,
    csvOptions: {
      withHeader,
      encoding: csvEncoding,
      delimiter: csvDelimiter,
    },
    excelStyle: {
      withHeader,
      freezeHeader,
      autoColWidth,
      textGuard,
    },
    packageZip,
    nameTemplate,
    addSeqCol,
    selectedColumns: null,
    sortGroups,
  });

  // Instant sample-based dry-run estimate (upgraded when exactDryRun is computed)
  const dryRunDisplay = useMemo(() => {
    if (!file) return null;

    const targetLabel =
      outputTarget === "multi_sheet"
        ? "个工作表 (Sheet)"
        : packageZip
          ? "个文件（打包为 1 个 ZIP）"
          : `个 .${outputFormat} 文件`;

    if (exactDryRun) {
      return {
        isExact: true,
        summary: `全量精确预演：将生成 ${exactDryRun.groupCount} ${targetLabel}（共 ${exactDryRun.totalRows.toLocaleString()} 行）`,
        groups: exactDryRun.groups.slice(0, 6).map((g) => ({
          label: g.label,
          count: g.rowCount,
        })),
        extraCount: Math.max(0, exactDryRun.groupCount - 6),
      };
    }

    const { inspection, rows } = file.preview;
    if (mode === "rows") {
      const chunk = Math.max(1, rowsPerChunk);
      const count = Math.max(1, Math.ceil(inspection.totalRows / chunk));
      return {
        isExact: true,
        summary: `预计拆分为 ${count} ${targetLabel}（每份最多 ${chunk.toLocaleString()} 行）`,
        groups: Array.from({ length: Math.min(count, 4) }, (_, idx) => ({
          label: `第 ${idx + 1} 份`,
          count: idx === count - 1 ? inspection.totalRows - idx * chunk : chunk,
        })),
        extraCount: Math.max(0, count - 4),
      };
    }

    const colName = mode === "column" ? effectiveSplitCol : effectiveDateCol;
    const colMeta = columns.find((c) => c.name === colName);
    if (!colMeta) return null;

    const counts = new Map<string, number>();
    for (const row of rows) {
      const raw = (row[colMeta.index] ?? "").trim();
      if (!raw && mode === "column" && skipEmptyGroup) continue;
      let key = raw || "未分类";
      if (mode === "date" && key !== "未分类") {
        const compact = key.replace(/[/]/g, "-");
        if (dateGranularity === "year") key = compact.slice(0, 4);
        else if (dateGranularity === "quarter") {
          const y = compact.slice(0, 4);
          const m = Number(compact.slice(5, 7)) || 1;
          key = `${y}-Q${Math.ceil(m / 3)}`;
        } else {
          key = compact.length >= 7 ? compact.slice(0, 7) : compact.slice(0, 6);
        }
      }
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }

    const sorted = Array.from(counts.entries())
      .map(([label, count]) => ({ label, count }))
      .sort((a, b) => (sortGroups ? a.label.localeCompare(b.label) : b.count - a.count));

    return {
      isExact: !file.preview.truncated,
      summary: `${file.preview.truncated ? "基于样本估算：" : ""}预计产出 ${sorted.length} ${targetLabel}`,
      groups: sorted.slice(0, 6),
      extraCount: Math.max(0, sorted.length - 6),
    };
  }, [
    file,
    exactDryRun,
    mode,
    rowsPerChunk,
    effectiveSplitCol,
    effectiveDateCol,
    columns,
    dateGranularity,
    outputTarget,
    outputFormat,
    packageZip,
    skipEmptyGroup,
    sortGroups,
  ]);

  if (!file) {
    return (
      <FileDropZone
        platform={platform}
        isDragging={isDragging}
        loading={loading}
        onPickFile={onPickFile}
      />
    );
  }

  const handleExactDryRun = async () => {
    if (!isTauriRuntime()) {
      onNotify("请在桌面端或 Android 客户端中执行全量扫描");
      return;
    }
    setDryRunLoading(true);
    try {
      const res = await dryRunSplit(
        file.path,
        file.options,
        buildSplitConfig(),
        file.preview.inspection.fileName
      );
      setExactDryRun(res);
    } catch (err) {
      onNotify(String(err), true);
    } finally {
      setDryRunLoading(false);
    }
  };

  const handleExecute = async () => {
    if (!isTauriRuntime()) {
      onNotify("请在 Tauri 桌面端或 Android 端运行实际文件写入", true);
      return;
    }
    const taskId = `split_${Date.now()}`;
    activeTaskIdRef.current = taskId;
    setRunning(true);
    setResult(null);
    setProgress({
      taskId,
      phase: "starting",
      processed: 0,
      total: file.preview.inspection.totalRows,
      percent: 0,
      message: "正在启动拆分任务…",
    });

    try {
      const res = await executeSplit({
        taskId,
        path: file.path,
        displayName: file.preview.inspection.fileName,
        inputOptions: file.options,
        config: buildSplitConfig(),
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
      onNotify("正在取消拆分任务…");
    }
  };

  const handleSelectColumnFromTable = (colName: string) => {
    if (mode === "date") {
      setDateColumn(colName);
    } else {
      setMode("column");
      setSelectedColumn(colName);
    }
    onNotify(`已选定「${colName}」作为拆分依据列`);
  };

  const handleSaveCurrentPreset = () => {
    const presetName =
      mode === "rows"
        ? `按 ${rowsPerChunk} 行拆分`
        : mode === "column"
          ? `按「${effectiveSplitCol}」拆分`
          : `按「${effectiveDateCol}」日期拆分`;
    onSavePreset(presetName, {
      mode,
      rowsPerChunk,
      splitColumn: effectiveSplitCol,
      dateColumn: effectiveDateCol,
      dateGranularity,
      customMonths,
      outputTarget,
      outputFormat,
      packageZip,
      addSeqCol,
      freezeHeader,
      autoColWidth,
      nameTemplate,
    });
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

      {/* Mobile Segmented Switcher (< lg) */}
      <div className="lg:hidden flex items-center gap-1 p-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] shrink-0">
        <button
          type="button"
          onClick={() => setMobileTab("preview")}
          className={`flex-1 inline-flex items-center justify-center gap-1.5 h-9 rounded-lg text-[13px] font-medium transition-colors ${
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
          className={`flex-1 inline-flex items-center justify-center gap-1.5 h-9 rounded-lg text-[13px] font-medium transition-colors ${
            mobileTab === "config"
              ? "bg-[var(--accent-soft)] text-indigo-600 dark:text-indigo-400"
              : "text-[var(--text-secondary)]"
          }`}
        >
          <SlidersHorizontal className="w-4 h-4" />
          <span>拆分规则</span>
        </button>
      </div>

      {/* Main Split Workspace */}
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
            selectedColumn={
              mode === "column"
                ? effectiveSplitCol
                : mode === "date"
                  ? effectiveDateCol
                  : null
            }
            onSelectColumn={handleSelectColumnFromTable}
            onSetHeaderRow={(idx) =>
              onChangeInputOptions({
                hasHeader: true,
                headerRowIndex: file.options.headerRowIndex + idx + 1,
                headerRowCount: 1,
              })
            }
          />
        </div>

        <div
          className={`flex-1 lg:flex-none w-full lg:w-[390px] xl:w-[420px] min-h-0 h-full overflow-y-auto overscroll-contain bg-[var(--bg-canvas)] p-4 pb-8 space-y-4 ${
            mobileTab === "config" ? "block" : "hidden lg:block"
          }`}
        >
          {/* Split Mode */}
          <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 space-y-3">
            <div className="text-[12px] font-semibold text-[var(--text-secondary)]">
              拆分方式
            </div>
            <div className="grid grid-cols-3 gap-1 p-1 rounded-lg bg-[var(--bg-subtle)]">
              {(
                [
                  { id: "column", label: "按列值" },
                  { id: "rows", label: "按行数" },
                  { id: "date", label: "按日期" },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setMode(opt.id)}
                  className={`h-8 rounded-md text-[12.5px] font-medium transition-all cursor-pointer ${
                    mode === opt.id
                      ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
                      : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            {mode === "rows" && (
              <div className="space-y-1.5">
                <label className="block text-[12px] text-[var(--text-secondary)]">
                  每份最大行数（大文件流式分片，极低内存）
                </label>
                <input
                  type="number"
                  min={1}
                  step={1000}
                  value={rowsPerChunk}
                  onChange={(e) =>
                    setRowsPerChunk(Math.max(1, Number(e.target.value) || 1))
                  }
                  className="w-full h-9 px-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[13px] tabular-nums focus:outline-none focus:border-indigo-500"
                />
              </div>
            )}

            {mode === "column" && (
              <div className="space-y-2">
                <div className="space-y-1">
                  <div className="flex items-center justify-between">
                    <label className="text-[12px] text-[var(--text-secondary)]">
                      拆分依据列
                    </label>
                    <span className="text-[11px] text-[var(--text-muted)]">
                      可点击左侧表头快选
                    </span>
                  </div>
                  <select
                    value={effectiveSplitCol}
                    onChange={(e) => setSelectedColumn(e.target.value)}
                    className="w-full h-9 px-2.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[13px] focus:outline-none focus:border-indigo-500 cursor-pointer"
                  >
                    {columns.map((c) => (
                      <option key={c.index} value={c.name} className="bg-[var(--bg-surface)]">
                        {c.name}
                      </option>
                    ))}
                  </select>
                </div>
                <label className="flex items-center gap-2 text-[12px] text-[var(--text-secondary)] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={skipEmptyGroup}
                    onChange={(e) => setSkipEmptyGroup(e.target.checked)}
                    className="accent-indigo-600"
                  />
                  <span>忽略该列为空的行（不勾选则归入“未分类”）</span>
                </label>
              </div>
            )}

            {mode === "date" && (
              <div className="space-y-2.5">
                <div className="space-y-1">
                  <label className="block text-[12px] text-[var(--text-secondary)]">
                    日期列（自动识别 YYYY-MM-DD / YYYYMMDD / Excel 日期）
                  </label>
                  <select
                    value={effectiveDateCol}
                    onChange={(e) => setDateColumn(e.target.value)}
                    className="w-full h-9 px-2.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[13px] focus:outline-none focus:border-indigo-500 cursor-pointer"
                  >
                    {columns.map((c) => (
                      <option key={c.index} value={c.name} className="bg-[var(--bg-surface)]">
                        {c.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <select
                    value={dateGranularity}
                    onChange={(e) =>
                      setDateGranularity(e.target.value as DateGranularity)
                    }
                    className="h-9 px-2.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[12.5px] focus:outline-none focus:border-indigo-500 cursor-pointer"
                  >
                    <option value="month" className="bg-[var(--bg-surface)]">按月拆分</option>
                    <option value="quarter" className="bg-[var(--bg-surface)]">按季度拆分</option>
                    <option value="year" className="bg-[var(--bg-surface)]">按年拆分</option>
                    <option value="custom_months" className="bg-[var(--bg-surface)]">按每 N 个月</option>
                  </select>
                  {dateGranularity === "custom_months" && (
                    <input
                      type="number"
                      min={1}
                      max={12}
                      value={customMonths}
                      onChange={(e) =>
                        setCustomMonths(Math.min(12, Math.max(1, Number(e.target.value) || 1)))
                      }
                      className="h-9 px-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[13px] tabular-nums focus:outline-none focus:border-indigo-500"
                    />
                  )}
                </div>
              </div>
            )}
          </section>

          {/* Output Target */}
          <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 space-y-3">
            <div className="text-[12px] font-semibold text-[var(--text-secondary)]">
              输出形态
            </div>

            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setOutputTarget("multi_sheet")}
                className={`p-2.5 rounded-lg border text-left transition-all cursor-pointer ${
                  outputTarget === "multi_sheet"
                    ? "border-indigo-500 bg-[var(--accent-soft)]"
                    : "border-[var(--border-subtle)] hover:bg-[var(--bg-hover)]"
                }`}
              >
                <div className="flex items-center gap-1.5 text-[12.5px] font-medium">
                  <FileSpreadsheet className="w-3.5 h-3.5 text-indigo-500" />
                  <span>单文件多 Sheet</span>
                </div>
                <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                  合在一个 .xlsx 内分表
                </div>
              </button>

              <button
                type="button"
                onClick={() => setOutputTarget("multi_file")}
                className={`p-2.5 rounded-lg border text-left transition-all cursor-pointer ${
                  outputTarget === "multi_file"
                    ? "border-indigo-500 bg-[var(--accent-soft)]"
                    : "border-[var(--border-subtle)] hover:bg-[var(--bg-hover)]"
                }`}
              >
                <div className="flex items-center gap-1.5 text-[12.5px] font-medium">
                  <Archive className="w-3.5 h-3.5 text-indigo-500" />
                  <span>多个独立文件</span>
                </div>
                <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                  每组一个文件（可 ZIP）
                </div>
              </button>
            </div>

            {outputTarget === "multi_file" && (
              <div className="space-y-2 pt-1">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <span className="text-[12px] text-[var(--text-secondary)]">格式</span>
                    <select
                      value={outputFormat}
                      onChange={(e) => setOutputFormat(e.target.value as OutputFormat)}
                      className="h-7 px-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[12px]"
                    >
                      <option value="xlsx" className="bg-[var(--bg-surface)]">.xlsx</option>
                      <option value="csv" className="bg-[var(--bg-surface)]">.csv</option>
                      <option value="txt" className="bg-[var(--bg-surface)]">.txt</option>
                    </select>
                  </div>

                  <label className="inline-flex items-center gap-1.5 text-[12px] text-[var(--text-secondary)] cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={packageZip}
                      onChange={(e) => setPackageZip(e.target.checked)}
                      className="accent-indigo-600 rounded"
                    />
                    <span>打包为 .zip</span>
                  </label>
                </div>

                {outputFormat !== "xlsx" && (
                  <div className="grid grid-cols-2 gap-2">
                    <select
                      value={csvEncoding}
                      onChange={(e) => setCsvEncoding(e.target.value as TextEncoding)}
                      className="h-8 px-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[12px]"
                    >
                      <option value="UTF-8-BOM" className="bg-[var(--bg-surface)]">UTF-8 BOM (Excel 推荐)</option>
                      <option value="UTF-8" className="bg-[var(--bg-surface)]">UTF-8</option>
                      <option value="GB18030" className="bg-[var(--bg-surface)]">GB18030</option>
                    </select>
                    <select
                      value={csvDelimiter}
                      onChange={(e) => setCsvDelimiter(e.target.value)}
                      className="h-8 px-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[12px]"
                    >
                      <option value="," className="bg-[var(--bg-surface)]">分隔符：逗号 (,)</option>
                      <option value="|" className="bg-[var(--bg-surface)]">分隔符：竖线 (|)</option>
                      <option value="\t" className="bg-[var(--bg-surface)]">分隔符：Tab</option>
                      <option value=";" className="bg-[var(--bg-surface)]">分隔符：分号 (;)</option>
                    </select>
                  </div>
                )}
              </div>
            )}
          </section>

          {/* Live Dry-Run Preview Card */}
          {dryRunDisplay && (
            <section className="rounded-xl border border-indigo-500/25 bg-[var(--accent-soft)]/50 p-3.5 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-[12px] font-semibold text-indigo-700 dark:text-indigo-300">
                  实时预演
                </span>
                {!dryRunDisplay.isExact && (
                  <button
                    type="button"
                    disabled={dryRunLoading}
                    onClick={() => void handleExactDryRun()}
                    className="inline-flex items-center gap-1 text-[11px] font-medium text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
                  >
                    <RefreshCw className={`w-3 h-3 ${dryRunLoading ? "animate-spin" : ""}`} />
                    <span>精确扫描全量</span>
                  </button>
                )}
              </div>
              <p className="text-[12.5px] font-medium text-[var(--text-primary)] tabular-nums">
                {dryRunDisplay.summary}
              </p>
              <div className="flex flex-wrap gap-1.5 pt-0.5">
                {dryRunDisplay.groups.map((g) => (
                  <span
                    key={g.label}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-[11.5px] tabular-nums"
                  >
                    <span className="truncate max-w-[110px]">{g.label}</span>
                    <span className="text-[var(--text-muted)]">{g.count}行</span>
                  </span>
                ))}
                {dryRunDisplay.extraCount > 0 && (
                  <span className="px-2 py-0.5 text-[11.5px] text-[var(--text-muted)] tabular-nums">
                    +{dryRunDisplay.extraCount} 组…
                  </span>
                )}
              </div>
            </section>
          )}

          {/* Collapsible Advanced Options */}
          <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden">
            <button
              type="button"
              onClick={() => setShowAdvanced(!showAdvanced)}
              className="w-full flex items-center justify-between px-3.5 py-2.5 text-[12px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer"
            >
              <span>高级选项（命名模板 / 样式 / 序号列）</span>
              {showAdvanced ? (
                <ChevronDown className="w-4 h-4" />
              ) : (
                <ChevronRight className="w-4 h-4" />
              )}
            </button>
            {showAdvanced && (
              <div className="px-3.5 pb-3.5 pt-1 space-y-2.5 border-t border-[var(--border-subtle)]">
                <div className="space-y-1">
                  <label className="block text-[11.5px] text-[var(--text-muted)]">
                    文件名模板（支持 {"{group}"} / {"{name}"} / {"{index}"}）
                  </label>
                  <input
                    type="text"
                    value={nameTemplate}
                    onChange={(e) => setNameTemplate(e.target.value)}
                    className="w-full h-8 px-2.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[12.5px] focus:outline-none focus:border-indigo-500"
                  />
                </div>
                <label className="flex items-center gap-2 text-[12px] text-[var(--text-secondary)] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={withHeader}
                    onChange={(e) => setWithHeader(e.target.checked)}
                    className="accent-indigo-600"
                  />
                  <span>输出表头行</span>
                </label>
                <label className="flex items-center gap-2 text-[12px] text-[var(--text-secondary)] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={addSeqCol}
                    onChange={(e) => setAddSeqCol(e.target.checked)}
                    className="accent-indigo-600"
                  />
                  <span>各分组重新生成“序号”列（从 1 开始）</span>
                </label>
                <label className="flex items-center gap-2 text-[12px] text-[var(--text-secondary)] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={sortGroups}
                    onChange={(e) => setSortGroups(e.target.checked)}
                    className="accent-indigo-600"
                  />
                  <span>按分组名称字母/拼音排序</span>
                </label>
                <label className="flex items-center gap-2 text-[12px] text-[var(--text-secondary)] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={freezeHeader}
                    onChange={(e) => setFreezeHeader(e.target.checked)}
                    className="accent-indigo-600"
                  />
                  <span>导出 Excel 时冻结首行并加粗表头</span>
                </label>
                <label className="flex items-center gap-2 text-[12px] text-[var(--text-secondary)] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={autoColWidth}
                    onChange={(e) => setAutoColWidth(e.target.checked)}
                    className="accent-indigo-600"
                  />
                  <span>自动调整列宽（兼容中英文）</span>
                </label>
                <label className="flex items-center gap-2 text-[12px] text-[var(--text-secondary)] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={textGuard}
                    onChange={(e) => setTextGuard(e.target.checked)}
                    className="accent-indigo-600"
                  />
                  <span>长数字文本保真护盾（身份证/银行卡不截断）</span>
                </label>
              </div>
            )}
          </section>
        </div>
      </div>

      <ExecutionFooter
        platform={platform}
        actionLabel="开始拆分"
        running={running}
        progress={progress}
        result={result}
        outputDir={outputDir}
        onChangeOutputDir={setOutputDir}
        onSavePreset={handleSaveCurrentPreset}
        onExecute={() => void handleExecute()}
        onCancel={() => void handleCancel()}
        onDismissResult={() => setResult(null)}
      />
    </div>
  );
};
