import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  FileSpreadsheet,
  FolderOpen,
  GitCompare,
  RefreshCw,
  SlidersHorizontal,
  Table2,
  X,
} from "lucide-react";
import type {
  ColumnMeta,
  InputOptions,
  LoadedFileState,
  PlatformInfo,
  ProgressUpdate,
  ReconcileConfig,
  ReconcileSummary,
  TaskResult,
} from "@/types/sheet";
import {
  cancelTask,
  executeReconcile,
  isTauriRuntime,
  listenTaskProgress,
  pickTableFiles,
  previewFile,
  previewReconcile,
} from "@/lib/tauri";
import { DataPreviewTable } from "@/components/DataPreviewTable";
import { ExecutionFooter } from "@/components/ExecutionFooter";

interface ReconcileWorkspaceProps {
  defaultMainFile: LoadedFileState | null;
  platform: PlatformInfo;
  appliedPreset?: Record<string, unknown> | null;
  onSavePreset: (name: string, config: Record<string, unknown>) => void;
  onNotify: (msg: string, isError?: boolean) => void;
}

const DEFAULT_OPTS: InputOptions = {
  hasHeader: true,
  headerRowIndex: 0,
  headerRowCount: 1,
  previewLimit: 100,
  sheetName: null,
  encoding: null,
  delimiter: null,
};

type ResultTab = "matched" | "diff" | "only_main" | "only_secondary";

export const ReconcileWorkspace: React.FC<ReconcileWorkspaceProps> = ({
  defaultMainFile,
  platform,
  appliedPreset,
  onSavePreset,
  onNotify,
}) => {
  const [mobileTab, setMobileTab] = useState<"config" | "result">("config");
  const [mainFile, setMainFile] = useState<LoadedFileState | null>(defaultMainFile);
  const [secFile, setSecFile] = useState<LoadedFileState | null>(null);

  const [mainKey, setMainKey] = useState<string>("");
  const [secKey, setSecKey] = useState<string>("");
  const [trimKeys, setTrimKeys] = useState<boolean>(true);
  const [ignoreCase, setIgnoreCase] = useState<boolean>(true);

  // Optional secondary pre-filter (e.g., 产品名称 == xxx)
  const [enableSecFilter, setEnableSecFilter] = useState<boolean>(false);
  const [secFilterCol, setSecFilterCol] = useState<string>("");
  const [secFilterVal, setSecFilterVal] = useState<string>("");

  // Append VLOOKUP columns
  const [appendCols, setAppendCols] = useState<string[]>([]);
  const [addStatusCol, setAddStatusCol] = useState<boolean>(true);

  // Optional Amount/Numeric comparison
  const [enableAmountCompare, setEnableAmountCompare] = useState<boolean>(false);
  const [mainAmtCol, setMainAmtCol] = useState<string>("");
  const [secAmtCol, setSecAmtCol] = useState<string>("");
  const [tolerance, setTolerance] = useState<number>(0.01);

  const [outputName, setOutputName] = useState<string>("双表核对报告");
  const [outputDir, setOutputDir] = useState<string | null>(null);

  const [summary, setSummary] = useState<ReconcileSummary | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [activeTab, setActiveTab] = useState<ResultTab>("matched");
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<ProgressUpdate | null>(null);
  const [result, setResult] = useState<TaskResult | null>(null);
  const activeTaskIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (!appliedPreset) return;
    if (typeof appliedPreset.mainKey === "string") setMainKey(appliedPreset.mainKey);
    if (typeof appliedPreset.secKey === "string") setSecKey(appliedPreset.secKey);
    if (typeof appliedPreset.enableAmountCompare === "boolean") {
      setEnableAmountCompare(appliedPreset.enableAmountCompare);
    }
    if (typeof appliedPreset.mainAmtCol === "string") setMainAmtCol(appliedPreset.mainAmtCol);
    if (typeof appliedPreset.secAmtCol === "string") setSecAmtCol(appliedPreset.secAmtCol);
    if (typeof appliedPreset.tolerance === "number") setTolerance(appliedPreset.tolerance);
  }, [appliedPreset]);

  const prevDefaultMainPathRef = useRef<string | null>(defaultMainFile?.path ?? null);

  useEffect(() => {
    const nextPath = defaultMainFile?.path ?? null;
    if (nextPath !== prevDefaultMainPathRef.current) {
      prevDefaultMainPathRef.current = nextPath;
      if (defaultMainFile && !mainFile) {
        setMainFile(defaultMainFile);
      }
    }
  }, [defaultMainFile, mainFile]);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    listenTaskProgress((u) => {
      if (u.taskId === activeTaskIdRef.current) setProgress(u);
    }).then((fn) => {
      unlisten = fn;
    });
    return () => unlisten?.();
  }, []);

  const mainCols = mainFile?.preview.columns ?? [];
  const secCols = secFile?.preview.columns ?? [];

  const effMainKey =
    mainKey && mainCols.some((c) => c.name === mainKey)
      ? mainKey
      : (mainCols.find((c) => c.inferredType === "id_like")?.name ??
        mainCols[0]?.name ??
        "");

  const effSecKey =
    secKey && secCols.some((c) => c.name === secKey)
      ? secKey
      : (secCols.find((c) => c.inferredType === "id_like")?.name ??
        secCols[0]?.name ??
        "");

  const effMainAmt =
    mainAmtCol && mainCols.some((c) => c.name === mainAmtCol)
      ? mainAmtCol
      : (mainCols.find((c) => c.inferredType === "number")?.name ??
        mainCols[0]?.name ??
        "");

  const effSecAmt =
    secAmtCol && secCols.some((c) => c.name === secAmtCol)
      ? secAmtCol
      : (secCols.find((c) => c.inferredType === "number")?.name ??
        secCols[0]?.name ??
        "");

  const pickForSlot = async (slot: "main" | "secondary") => {
    if (!isTauriRuntime()) {
      onNotify("请在 Tauri 应用中选择本地主表与副表进行核对", true);
      return;
    }
    try {
      const picked = await pickTableFiles(false);
      if (picked.length === 0) return;
      const preview = await previewFile(picked[0], DEFAULT_OPTS);
      const state: LoadedFileState = {
        path: picked[0],
        options: {
          ...DEFAULT_OPTS,
          sheetName: preview.inspection.activeSheet,
          encoding: preview.inspection.detectedEncoding,
          delimiter: preview.inspection.detectedDelimiter,
        },
        preview,
      };
      if (slot === "main") setMainFile(state);
      else setSecFile(state);
      setSummary(null);
    } catch (err) {
      onNotify(String(err), true);
    }
  };

  const clearSlot = (slot: "main" | "secondary") => {
    if (slot === "main") {
      setMainFile(null);
      setMainKey("");
      setMainAmtCol("");
    } else {
      setSecFile(null);
      setSecKey("");
      setSecAmtCol("");
      setSecFilterCol("");
      setAppendCols([]);
    }
    setSummary(null);
    setResult(null);
  };

  const buildConfig = (): ReconcileConfig => ({
    mainKeyColumns: effMainKey ? [effMainKey] : [],
    secondaryKeyColumns: effSecKey ? [effSecKey] : [],
    trimKeys,
    ignoreCase,
    mainFilter: null,
    secondaryFilter:
      enableSecFilter && secFilterCol && secFilterVal.trim()
        ? { columnName: secFilterCol, value: secFilterVal.trim() }
        : null,
    appendColumns: appendCols,
    addStatusColumn: addStatusCol,
    amountCompare:
      enableAmountCompare && effMainAmt && effSecAmt
        ? {
            mainColumn: effMainAmt,
            secondaryColumn: effSecAmt,
            tolerance,
          }
        : null,
    includeMatchedSheet: true,
    includeOnlyMainSheet: true,
    includeOnlySecondarySheet: true,
    includeDiffSheet: enableAmountCompare,
    outputName: outputName.trim() || "双表核对报告",
    excelStyle: {
      withHeader: true,
      freezeHeader: true,
      autoColWidth: true,
      textGuard: true,
    },
  });

  const handleRunPreview = async () => {
    if (!mainFile || !secFile) {
      onNotify("请先同时导入主表和副表", true);
      return;
    }
    if (!isTauriRuntime()) return;
    setPreviewing(true);
    try {
      const res = await previewReconcile({
        mainPath: mainFile.path,
        mainDisplayName: mainFile.preview.inspection.fileName,
        mainOptions: mainFile.options,
        secondaryPath: secFile.path,
        secondaryDisplayName: secFile.preview.inspection.fileName,
        secondaryOptions: secFile.options,
        config: buildConfig(),
        limit: 100,
      });
      setSummary(res);
      setMobileTab("result");
    } catch (err) {
      onNotify(String(err), true);
    } finally {
      setPreviewing(false);
    }
  };

  const handleExecute = async () => {
    if (!mainFile || !secFile) return;
    if (!isTauriRuntime()) {
      onNotify("请在 Tauri 应用中导出核对报告", true);
      return;
    }
    const taskId = `reconcile_${Date.now()}`;
    activeTaskIdRef.current = taskId;
    setRunning(true);
    setResult(null);
    try {
      const res = await executeReconcile({
        taskId,
        mainPath: mainFile.path,
        mainDisplayName: mainFile.preview.inspection.fileName,
        mainOptions: mainFile.options,
        secondaryPath: secFile.path,
        secondaryDisplayName: secFile.preview.inspection.fileName,
        secondaryOptions: secFile.options,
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

  const activeTable = useMemo(() => {
    if (!summary) return null;
    switch (activeTab) {
      case "matched":
        return summary.matchedPreview;
      case "diff":
        return summary.diffPreview;
      case "only_main":
        return summary.onlyMainPreview;
      case "only_secondary":
        return summary.onlySecondaryPreview;
    }
  }, [summary, activeTab]);

  const activeCols: ColumnMeta[] = useMemo(() => {
    if (!activeTable) return [];
    return activeTable.headers.map((name, index) => ({
      index,
      name,
      inferredType: "text",
      nonEmptyCount: activeTable.rows.length,
      sampleValues: [],
    }));
  }, [activeTable]);

  const dualFileSlotCards = (
    [
      {
        slot: "main" as const,
        label: "主表（基准清单 / 表 A）",
        data: mainFile,
      },
      {
        slot: "secondary" as const,
        label: "副表（核对流水 / 表 B）",
        data: secFile,
      },
    ]
  ).map(({ slot, label, data }) => (
    <div
      key={slot}
      className="flex items-center justify-between gap-2.5 px-3 py-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] lg:bg-[var(--bg-canvas)]"
    >
      <div className="flex items-center gap-2.5 min-w-0">
        <FileSpreadsheet
          className={`w-4 h-4 shrink-0 ${
            data ? "text-indigo-500" : "text-[var(--text-muted)]"
          }`}
        />
        <div className="min-w-0">
          <div className="text-[11px] text-[var(--text-muted)]">{label}</div>
          <div className="text-[13px] font-medium truncate">
            {data ? data.preview.inspection.fileName : "未选择文件"}
          </div>
          {data && (
            <div className="text-[11px] text-[var(--text-muted)] tabular-nums">
              {data.preview.inspection.totalRows.toLocaleString()} 行 ×{" "}
              {data.preview.inspection.totalCols} 列
            </div>
          )}
        </div>
      </div>
      <div className="flex items-center gap-1 shrink-0">
        <button
          type="button"
          onClick={() => void pickForSlot(slot)}
          className="inline-flex items-center gap-1 h-8 px-2.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] lg:bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)] text-[12px] font-medium shrink-0 cursor-pointer"
        >
          <FolderOpen className="w-3.5 h-3.5" />
          <span>{data ? "更换" : "选择"}</span>
        </button>
        {data && (
          <button
            type="button"
            onClick={() => clearSlot(slot)}
            title={`清除${slot === "main" ? "主表" : "副表"}`}
            aria-label={`清除${slot === "main" ? "主表" : "副表"}`}
            className="inline-flex items-center justify-center h-8 w-8 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] lg:bg-[var(--bg-surface)] hover:bg-rose-500/10 hover:border-rose-500/30 text-[var(--text-muted)] hover:text-rose-500 transition-colors shrink-0 cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        )}
      </div>
    </div>
  ));

  return (
    <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
      {/* Desktop Top Dual File Slots */}
      <div className="hidden lg:grid grid-cols-2 gap-3 p-3.5 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] shrink-0">
        {dualFileSlotCards}
      </div>

      {/* Mobile Tab Switcher (< lg) */}
      <div className="lg:hidden flex items-center gap-1 p-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] shrink-0">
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
          <span>文件与规则</span>
        </button>
        <button
          type="button"
          onClick={() => setMobileTab("result")}
          className={`flex-1 inline-flex items-center justify-center gap-1.5 h-9 rounded-lg text-[13px] font-medium transition-colors ${
            mobileTab === "result"
              ? "bg-[var(--accent-soft)] text-indigo-600 dark:text-indigo-400"
              : "text-[var(--text-secondary)]"
          }`}
        >
          <Table2 className="w-4 h-4" />
          <span>核对结果{summary ? ` (${summary.matchedCount})` : ""}</span>
        </button>
      </div>

      {/* Main Content */}
      <div className="flex-1 flex flex-col lg:flex-row min-h-0 overflow-hidden">
        {/* Left: Stats Dashboard & Result Table Preview */}
        <div
          className={`flex-1 min-w-0 min-h-0 h-full lg:border-r border-[var(--border-subtle)] bg-[var(--bg-canvas)] ${
            mobileTab === "result" ? "flex flex-col" : "hidden lg:flex lg:flex-col"
          }`}
        >
          {!summary ? (
            <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain">
              <div className="min-h-full flex flex-col items-center justify-center p-8 text-center">
                <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-xl bg-[var(--bg-subtle)] text-indigo-500">
                  <GitCompare className="w-5 h-5" />
                </div>
                <h3 className="text-[14px] font-semibold mb-1">
                  {mainFile && secFile
                    ? "文件已就绪，点击「立即预演核对」查看统计看板"
                    : "请先分别导入主表和副表"}
                </h3>
                <p className="text-[12.5px] text-[var(--text-muted)] max-w-md">
                  支持跨格式核对（例如主表 Excel 清单核对副表 GB18030 CSV 流水），一键输出匹配状态、金额差异与未匹配清单。
                </p>
                {mainFile && secFile && (
                  <button
                    type="button"
                    disabled={previewing}
                    onClick={() => void handleRunPreview()}
                    className="mt-4 inline-flex items-center gap-1.5 h-9 px-4 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-[13px] font-medium cursor-pointer"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${previewing ? "animate-spin" : ""}`} />
                    <span>立即预演核对</span>
                  </button>
                )}
              </div>
            </div>
          ) : (
            <>
              {/* 4 Stat Tabs */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 p-3 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] shrink-0">
                {(
                  [
                    {
                      id: "matched" as const,
                      label: "已匹配",
                      count: summary.matchedCount,
                      color: "text-emerald-600 dark:text-emerald-400",
                    },
                    {
                      id: "diff" as const,
                      label: "金额差异异常",
                      count: summary.diffCount,
                      color: "text-rose-600 dark:text-rose-400",
                    },
                    {
                      id: "only_main" as const,
                      label: "仅主表存在",
                      count: summary.onlyMainCount,
                      color: "text-amber-600 dark:text-amber-400",
                    },
                    {
                      id: "only_secondary" as const,
                      label: "仅副表存在",
                      count: summary.onlySecondaryCount,
                      color: "text-sky-600 dark:text-sky-400",
                    },
                  ]
                ).map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setActiveTab(tab.id)}
                    className={`p-2.5 rounded-xl border text-left transition-all cursor-pointer ${
                      activeTab === tab.id
                        ? "border-indigo-500 bg-[var(--accent-soft)]"
                        : "border-[var(--border-subtle)] bg-[var(--bg-canvas)] hover:bg-[var(--bg-hover)]"
                    }`}
                  >
                    <div className="text-[11px] text-[var(--text-muted)]">{tab.label}</div>
                    <div className={`text-[18px] font-semibold tabular-nums mt-0.5 ${tab.color}`}>
                      {tab.count.toLocaleString()}
                    </div>
                  </button>
                ))}
              </div>

              {activeTable && (
                <div className="flex-1 min-h-0 flex flex-col">
                  <DataPreviewTable
                    columns={activeCols}
                    rows={activeTable.rows}
                    totalRows={activeTable.totalRows}
                    truncated={activeTable.totalRows > activeTable.rows.length}
                  />
                </div>
              )}
            </>
          )}
        </div>

        {/* Right: Matching & Diff Rules */}
        <div
          className={`flex-1 lg:flex-none w-full lg:w-[390px] xl:w-[420px] min-h-0 h-full overflow-y-auto overscroll-contain bg-[var(--bg-canvas)] p-4 pb-8 space-y-4 ${
            mobileTab === "config" ? "block" : "hidden lg:block"
          }`}
        >
          {/* Mobile Dual File Slots live inside scrollable config pane for maximum vertical space */}
          <div className="lg:hidden space-y-2.5">{dualFileSlotCards}</div>
          <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 space-y-3">
            <div className="text-[12px] font-semibold text-[var(--text-secondary)]">
              匹配键配置（VLOOKUP 主键）
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <label className="text-[11.5px] text-[var(--text-muted)]">主表匹配列</label>
                <select
                  value={effMainKey}
                  onChange={(e) => setMainKey(e.target.value)}
                  className="w-full h-8 px-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[12px]"
                >
                  {mainCols.map((c) => (
                    <option key={c.index} value={c.name} className="bg-[var(--bg-surface)]">
                      {c.name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="space-y-1">
                <label className="text-[11.5px] text-[var(--text-muted)]">副表匹配列</label>
                <select
                  value={effSecKey}
                  onChange={(e) => setSecKey(e.target.value)}
                  className="w-full h-8 px-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[12px]"
                >
                  {secCols.map((c) => (
                    <option key={c.index} value={c.name} className="bg-[var(--bg-surface)]">
                      {c.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <div className="flex items-center gap-4 text-[12px] text-[var(--text-secondary)]">
              <label className="inline-flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={trimKeys}
                  onChange={(e) => setTrimKeys(e.target.checked)}
                  className="accent-indigo-600"
                />
                <span>忽略首尾空格</span>
              </label>
              <label className="inline-flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={ignoreCase}
                  onChange={(e) => setIgnoreCase(e.target.checked)}
                  className="accent-indigo-600"
                />
                <span>忽略大小写 (x=X)</span>
              </label>
            </div>
          </section>

          {/* Optional Secondary Pre-Filter */}
          <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 space-y-2.5">
            <label className="flex items-center gap-2 text-[12px] font-semibold text-[var(--text-secondary)] cursor-pointer">
              <input
                type="checkbox"
                checked={enableSecFilter}
                onChange={(e) => setEnableSecFilter(e.target.checked)}
                className="accent-indigo-600"
              />
              <span>副表前置筛选（如仅核对指定产品流水）</span>
            </label>
            {enableSecFilter && (
              <div className="grid grid-cols-2 gap-2">
                <select
                  value={secFilterCol || secCols[0]?.name || ""}
                  onChange={(e) => setSecFilterCol(e.target.value)}
                  className="h-8 px-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[12px]"
                >
                  {secCols.map((c) => (
                    <option key={c.index} value={c.name} className="bg-[var(--bg-surface)]">
                      {c.name}
                    </option>
                  ))}
                </select>
                <input
                  type="text"
                  placeholder="等于值…"
                  value={secFilterVal}
                  onChange={(e) => setSecFilterVal(e.target.value)}
                  className="h-8 px-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[12px]"
                />
              </div>
            )}
          </section>

          {/* VLOOKUP Append Columns */}
          {secCols.length > 0 && (
            <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="text-[12px] font-semibold text-[var(--text-secondary)]">
                  关联带入列（从副表补列到主表）
                </span>
                <label className="inline-flex items-center gap-1 text-[11.5px] text-[var(--text-muted)] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={addStatusCol}
                    onChange={(e) => setAddStatusCol(e.target.checked)}
                    className="accent-indigo-600"
                  />
                  <span>附“匹配状态”</span>
                </label>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {secCols.map((c) => {
                  const selected = appendCols.includes(c.name);
                  return (
                    <button
                      key={c.index}
                      type="button"
                      onClick={() =>
                        setAppendCols((prev) =>
                          selected ? prev.filter((x) => x !== c.name) : [...prev, c.name]
                        )
                      }
                      className={`px-2 py-0.5 rounded-md text-[11.5px] border transition-colors cursor-pointer ${
                        selected
                          ? "border-indigo-500/60 bg-[var(--accent-soft)] text-indigo-600 dark:text-indigo-400"
                          : "border-[var(--border-subtle)] text-[var(--text-secondary)]"
                      }`}
                    >
                      {c.name}
                    </button>
                  );
                })}
              </div>
            </section>
          )}

          {/* Amount / Numeric Diff Compare */}
          <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 space-y-2.5">
            <label className="flex items-center gap-2 text-[12px] font-semibold text-[var(--text-secondary)] cursor-pointer">
              <input
                type="checkbox"
                checked={enableAmountCompare}
                onChange={(e) => setEnableAmountCompare(e.target.checked)}
                className="accent-indigo-600"
              />
              <span>金额 / 数值差异核对（自动汇总同键多笔流水）</span>
            </label>
            {enableAmountCompare && (
              <div className="space-y-2">
                <div className="grid grid-cols-2 gap-2">
                  <select
                    value={effMainAmt}
                    onChange={(e) => setMainAmtCol(e.target.value)}
                    className="h-8 px-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[12px]"
                  >
                    {mainCols.map((c) => (
                      <option key={c.index} value={c.name} className="bg-[var(--bg-surface)]">
                        主：{c.name}
                      </option>
                    ))}
                  </select>
                  <select
                    value={effSecAmt}
                    onChange={(e) => setSecAmtCol(e.target.value)}
                    className="h-8 px-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[12px]"
                  >
                    {secCols.map((c) => (
                      <option key={c.index} value={c.name} className="bg-[var(--bg-surface)]">
                        副：{c.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="flex items-center justify-between text-[12px]">
                  <span className="text-[var(--text-muted)]">允许容差（±）</span>
                  <input
                    type="number"
                    step={0.01}
                    min={0}
                    value={tolerance}
                    onChange={(e) => setTolerance(Math.max(0, Number(e.target.value) || 0))}
                    className="w-24 h-7 px-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-right tabular-nums"
                  />
                </div>
              </div>
            )}
          </section>

          <div className="flex items-center justify-between gap-2">
            <input
              type="text"
              value={outputName}
              onChange={(e) => setOutputName(e.target.value)}
              placeholder="报告文件名"
              className="flex-1 h-9 px-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[12.5px]"
            />
            <button
              type="button"
              disabled={!mainFile || !secFile || previewing}
              onClick={() => void handleRunPreview()}
              className="inline-flex items-center gap-1.5 h-9 px-3 rounded-lg border border-indigo-500/40 bg-[var(--accent-soft)] text-indigo-600 dark:text-indigo-400 text-[12.5px] font-medium disabled:opacity-40 cursor-pointer shrink-0"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${previewing ? "animate-spin" : ""}`} />
              <span>预演统计</span>
            </button>
          </div>
        </div>
      </div>

      <ExecutionFooter
        platform={platform}
        actionLabel="导出多 Sheet 核对报告"
        disabled={!mainFile || !secFile || !effMainKey || !effSecKey}
        running={running}
        progress={progress}
        result={result}
        outputDir={outputDir}
        onChangeOutputDir={setOutputDir}
        onSavePreset={() =>
          onSavePreset(`双表核对 (${effMainKey} ↔ ${effSecKey})`, {
            mainKey: effMainKey,
            secKey: effSecKey,
            enableAmountCompare,
            mainAmtCol: effMainAmt,
            secAmtCol: effSecAmt,
            tolerance,
          })
        }
        onExecute={() => void handleExecute()}
        onCancel={() => {
          if (activeTaskIdRef.current) void cancelTask(activeTaskIdRef.current);
        }}
        onDismissResult={() => setResult(null)}
      />
    </div>
  );
};
