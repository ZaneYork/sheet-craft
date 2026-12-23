import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  FileSpreadsheet,
  Files,
  GitMerge,
  Plus,
  RefreshCw,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import type {
  ColumnMeta,
  HeaderAlignment,
  InputOptions,
  MergeConfig,
  MergeFileMeta,
  MergeHeaderReport,
  MergeOutputMode,
  MergePreviewResult,
  OutputFormat,
  PlatformInfo,
  ProgressUpdate,
  TaskResult,
  TextEncoding,
} from "@/types/sheet";
import {
  cancelTask,
  executeMerge,
  extractFileName,
  inspectMerge,
  isTauriRuntime,
  listenTaskProgress,
  pickTableFiles,
} from "@/lib/tauri";
import { FileDropZone } from "@/components/FileDropZone";
import { ExecutionFooter } from "@/components/ExecutionFooter";
import { DataPreviewTable } from "@/components/DataPreviewTable";
import { SheetSelectorPopover } from "@/components/SheetSelectorPopover";
import { HeaderAdjustPopover } from "@/components/HeaderAdjustPopover";
import {
  OutputPreviewBanner,
  type PreviewOutputItem,
} from "@/components/OutputPreviewBanner";

/** 最多允许跳过 200 行，避免误输入导致整表被吞掉 */
const MAX_SKIP_ROWS = 200;

const clampSkip = (value: number): number =>
  Math.max(0, Math.min(MAX_SKIP_ROWS, Math.trunc(Number.isFinite(value) ? value : 0)));

const ALIAS_SEMANTIC_GROUPS: string[][] = [
  ["姓名", "名称", "客户姓名", "员工姓名", "名字", "name"],
  ["身份证号", "身份证", "证件号码", "证件号", "证件", "idcard", "idno"],
  ["手机号", "手机", "联系电话", "电话", "手机号码", "phone", "mobile", "tel"],
  ["实收金额", "应收金额", "金额", "实收", "应收", "合计", "总额", "amount", "total"],
  ["订单编号", "订单号", "订单", "单号", "流水号", "order"],
  ["日期", "时间", "交易日期", "下单时间", "创建时间", "date", "time"],
];

interface AliasSuggestion {
  from: string;
  to: string;
}

function normalizeCol(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, "");
}

function semanticGroupOf(name: string): number {
  const norm = normalizeCol(name);
  if (!norm) return -1;
  return ALIAS_SEMANTIC_GROUPS.findIndex((tokens) =>
    tokens.some((t) => norm.includes(t))
  );
}

function computeAliasSuggestions(
  report: MergeHeaderReport | null,
  activeAliases: Record<string, string>
): AliasSuggestion[] {
  if (!report || report.allIdentical) return [];

  const commonSet = new Set(report.commonHeaders);
  const nonCommon = report.unionHeaders.filter((h) => !commonSet.has(h));
  if (nonCommon.length < 2) return [];

  // Count how many sources contain each column name
  const freq = new Map<string, number>();
  for (const h of nonCommon) {
    let count = 0;
    for (const s of report.sources) {
      if (s.headers.includes(h)) count += 1;
    }
    freq.set(h, count);
  }

  const pickCanonical = (a: string, b: string): [string, string] => {
    const fa = freq.get(a) ?? 0;
    const fb = freq.get(b) ?? 0;
    if (fa !== fb) {
      return fa > fb ? [b, a] : [a, b];
    }
    // Prefer shorter clean name if frequencies tie (e.g. 身份证号 vs 员工身份证号)
    if (a.length !== b.length) {
      return a.length > b.length ? [a, b] : [b, a];
    }
    return [b, a];
  };

  const suggestions: AliasSuggestion[] = [];
  const usedFrom = new Set<string>(Object.keys(activeAliases));
  const seenPair = new Set<string>();

  for (let i = 0; i < nonCommon.length; i += 1) {
    for (let j = i + 1; j < nonCommon.length; j += 1) {
      const a = nonCommon[i];
      const b = nonCommon[j];
      const na = normalizeCol(a);
      const nb = normalizeCol(b);
      if (!na || !nb || na === nb) continue;

      const ga = semanticGroupOf(a);
      const gb = semanticGroupOf(b);
      const sameGroup = ga >= 0 && ga === gb;
      const isSubstring =
        na.length >= 2 && nb.length >= 2 && (na.includes(nb) || nb.includes(na));

      if (!sameGroup && !isSubstring) continue;

      const [from, to] = pickCanonical(a, b);
      if (usedFrom.has(from) || from === to) continue;
      if (activeAliases[to] === from) continue;

      const pairKey = `${from}::${to}`;
      if (seenPair.has(pairKey)) continue;
      seenPair.add(pairKey);
      usedFrom.add(from);
      suggestions.push({ from, to });

      if (suggestions.length >= 6) return suggestions;
    }
  }

  return suggestions;
}

function isDelimitedPath(path: string): boolean {
  const name = extractFileName(path);
  return /\.(csv|txt)$/i.test(name) || /\.(csv|txt)$/i.test(path);
}

interface MergeWorkspaceProps {
  files: string[];
  platform: PlatformInfo;
  isDragging: boolean;
  appliedPreset?: Record<string, unknown> | null;
  onChangeFiles: (files: string[]) => void;
  onSavePreset: (name: string, config: Record<string, unknown>) => void;
  onNotify: (msg: string, isError?: boolean) => void;
}

export const MergeWorkspace: React.FC<MergeWorkspaceProps> = ({
  files,
  platform,
  isDragging,
  appliedPreset,
  onChangeFiles,
  onSavePreset,
  onNotify,
}) => {
  const [mobileTab, setMobileTab] = useState<"files" | "config">("files");
  const [allSheets, setAllSheets] = useState<boolean>(false);
  const [alignment, setAlignment] = useState<HeaderAlignment>("union");
  const [outputMode, setOutputMode] = useState<MergeOutputMode>("single_sheet");
  const [outputFormat, setOutputFormat] = useState<OutputFormat>("xlsx");
  const [csvEncoding, setCsvEncoding] = useState<TextEncoding>("UTF-8-BOM");
  const [csvDelimiter, setCsvDelimiter] = useState<string>(",");
  const [addSourceFileCol, setAddSourceFileCol] = useState<boolean>(false);
  const [addSourceSheetCol, setAddSourceSheetCol] = useState<boolean>(false);
  const [skipEmptyRows, setSkipEmptyRows] = useState<boolean>(true);
  const [skipRows, setSkipRows] = useState<number>(0);
  const [headerRows, setHeaderRows] = useState<number>(0);

  // Per-file input override maps
  const [fileSkipRows, setFileSkipRows] = useState<Record<string, number>>({});
  const [fileSelectedSheets, setFileSelectedSheets] = useState<
    Record<string, string[] | null>
  >({});
  const [fileHeaderRows, setFileHeaderRows] = useState<Record<string, number>>({});
  const [fileHasHeader, setFileHasHeader] = useState<Record<string, boolean>>({});
  const [fileEncoding, setFileEncoding] = useState<
    Record<string, TextEncoding | null>
  >({});
  const [fileDelimiter, setFileDelimiter] = useState<Record<string, string | null>>(
    {}
  );

  // Synonymous column mapping
  const [columnAliases, setColumnAliases] = useState<Record<string, string>>({});
  const [aliasFromDraft, setAliasFromDraft] = useState<string>("");
  const [aliasToDraft, setAliasToDraft] = useState<string>("");

  const [fileMetas, setFileMetas] = useState<MergeFileMeta[]>([]);
  const [preview, setPreview] = useState<MergePreviewResult | null>(null);
  const [previewSheetIndex, setPreviewSheetIndex] = useState<number>(0);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [outputName, setOutputName] = useState<string>("合并结果");
  const [outputDir, setOutputDir] = useState<string | null>(null);

  const [report, setReport] = useState<MergeHeaderReport | null>(null);
  const [inspecting, setInspecting] = useState(false);
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<ProgressUpdate | null>(null);
  const [result, setResult] = useState<TaskResult | null>(null);

  const activeTaskIdRef = useRef<string | null>(null);
  const inspectReqRef = useRef<number>(0);

  useEffect(() => {
    if (!appliedPreset) return;
    if (
      appliedPreset.alignment === "union" ||
      appliedPreset.alignment === "intersection" ||
      appliedPreset.alignment === "positional"
    ) {
      setAlignment(appliedPreset.alignment);
    }
    if (
      appliedPreset.outputMode === "single_sheet" ||
      appliedPreset.outputMode === "multi_sheet"
    ) {
      setOutputMode(appliedPreset.outputMode);
    }
    if (
      appliedPreset.outputFormat === "xlsx" ||
      appliedPreset.outputFormat === "csv" ||
      appliedPreset.outputFormat === "txt"
    ) {
      setOutputFormat(appliedPreset.outputFormat);
    }
    if (typeof appliedPreset.allSheets === "boolean") {
      setAllSheets(appliedPreset.allSheets);
    }
    if (typeof appliedPreset.addSourceFileCol === "boolean") {
      setAddSourceFileCol(appliedPreset.addSourceFileCol);
    }
    if (typeof appliedPreset.addSourceSheetCol === "boolean") {
      setAddSourceSheetCol(appliedPreset.addSourceSheetCol);
    }
    if (typeof appliedPreset.skipEmptyRows === "boolean") {
      setSkipEmptyRows(appliedPreset.skipEmptyRows);
    }
    if (typeof appliedPreset.skipRows === "number") {
      setSkipRows(clampSkip(appliedPreset.skipRows));
      setFileSkipRows({});
    }
    if (
      typeof appliedPreset.headerRows === "number" &&
      [0, 1, 2, 3].includes(appliedPreset.headerRows)
    ) {
      setHeaderRows(appliedPreset.headerRows);
    }
    if (
      appliedPreset.columnAliases &&
      typeof appliedPreset.columnAliases === "object" &&
      !Array.isArray(appliedPreset.columnAliases)
    ) {
      const next: Record<string, string> = {};
      for (const [k, v] of Object.entries(
        appliedPreset.columnAliases as Record<string, unknown>
      )) {
        if (typeof v === "string" && k.trim() && v.trim() && k !== v) {
          next[k] = v.trim();
        }
      }
      setColumnAliases(next);
    }
  }, [appliedPreset]);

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

  /** 单个文件实际生效的跳过行数：单独设置优先，否则跟随全局 */
  const skipFor = (path: string) => fileSkipRows[path] ?? skipRows;

  const sourceOptions = (path: string): InputOptions => ({
    sheetName: null,
    selectedSheets: fileSelectedSheets[path] ?? null,
    hasHeader: fileHasHeader[path] ?? true,
    headerRowIndex: skipFor(path),
    headerRowCount: fileHeaderRows[path] ?? headerRows,
    encoding: fileEncoding[path] ?? null,
    delimiter: fileDelimiter[path] ?? null,
    previewLimit: 150,
  });

  const buildSources = () =>
    files.map((p) => ({
      path: p,
      displayName: extractFileName(p),
      selectedSheets: fileSelectedSheets[p] ?? null,
      options: sourceOptions(p),
    }));

  const cleanedAliases = useMemo(() => {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(columnAliases)) {
      const trimmedTo = v.trim();
      if (k.trim() && trimmedTo && k !== trimmedTo) {
        out[k] = trimmedTo;
      }
    }
    return out;
  }, [columnAliases]);

  const buildConfig = (): MergeConfig => ({
    alignment,
    outputMode,
    outputFormat,
    allSheets,
    addSourceFileCol,
    addSourceSheetCol,
    skipEmptyRows,
    outputName: outputName.trim() || "合并结果",
    columnAliases: cleanedAliases,
    excelStyle: {
      withHeader: true,
      freezeHeader: true,
      autoColWidth: true,
      textGuard: true,
    },
    csvOptions: {
      withHeader: true,
      encoding: csvEncoding,
      delimiter: csvDelimiter,
    },
  });

  // Automatically run Header Health Check + live preview whenever inputs or overrides change
  useEffect(() => {
    if (files.length === 0) {
      setReport(null);
      setPreview(null);
      setFileMetas([]);
      setPreviewError(null);
      setResult(null);
      setInspecting(false);
      return;
    }
    if (!isTauriRuntime()) {
      setReport(null);
      setPreview(null);
      setFileMetas([]);
      setInspecting(false);
      return;
    }

    let cancelled = false;
    const reqId = ++inspectReqRef.current;
    setInspecting(true);

    const timer = window.setTimeout(() => {
      inspectMerge({
        sources: buildSources(),
        config: buildConfig(),
        previewLimit: 50,
      })
        .then((inspection) => {
          if (cancelled || reqId !== inspectReqRef.current) return;
          setReport(inspection.report);
          setPreview(inspection.preview);
          setFileMetas(inspection.files ?? []);
          setPreviewError(null);
        })
        .catch((err) => {
          if (cancelled || reqId !== inspectReqRef.current) return;
          setReport(null);
          setPreview(null);
          setPreviewError(String(err));
        })
        .finally(() => {
          if (!cancelled && reqId === inspectReqRef.current) {
            setInspecting(false);
          }
        });
    }, 300);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    files,
    allSheets,
    skipRows,
    headerRows,
    fileSkipRows,
    fileSelectedSheets,
    fileHeaderRows,
    fileHasHeader,
    fileEncoding,
    fileDelimiter,
    columnAliases,
    alignment,
    outputMode,
    outputFormat,
    outputName,
    skipEmptyRows,
    addSourceFileCol,
    addSourceSheetCol,
  ]);

  const handleAddFiles = async () => {
    if (!isTauriRuntime()) {
      onNotify("请在 Tauri 桌面端或 Android 端选择多个本地文件进行合并", true);
      return;
    }
    try {
      const picked = await pickTableFiles(true);
      if (picked.length > 0) {
        const merged = [...files];
        for (const p of picked) {
          if (!merged.includes(p)) merged.push(p);
        }
        onChangeFiles(merged);
      }
    } catch (err) {
      onNotify(String(err), true);
    }
  };

  const cleanupFileOverrides = (path: string) => {
    setFileSkipRows((prev) => {
      if (prev[path] === undefined) return prev;
      const next = { ...prev };
      delete next[path];
      return next;
    });
    setFileSelectedSheets((prev) => {
      if (prev[path] === undefined) return prev;
      const next = { ...prev };
      delete next[path];
      return next;
    });
    setFileHeaderRows((prev) => {
      if (prev[path] === undefined) return prev;
      const next = { ...prev };
      delete next[path];
      return next;
    });
    setFileHasHeader((prev) => {
      if (prev[path] === undefined) return prev;
      const next = { ...prev };
      delete next[path];
      return next;
    });
    setFileEncoding((prev) => {
      if (prev[path] === undefined) return prev;
      const next = { ...prev };
      delete next[path];
      return next;
    });
    setFileDelimiter((prev) => {
      if (prev[path] === undefined) return prev;
      const next = { ...prev };
      delete next[path];
      return next;
    });
  };

  const clearAllOverrides = () => {
    setFileSkipRows({});
    setFileSelectedSheets({});
    setFileHeaderRows({});
    setFileHasHeader({});
    setFileEncoding({});
    setFileDelimiter({});
  };

  const moveItem = (index: number, delta: -1 | 1) => {
    const next = [...files];
    const target = index + delta;
    if (target < 0 || target >= next.length) return;
    [next[index], next[target]] = [next[target], next[index]];
    onChangeFiles(next);
  };

  const removeItem = (index: number) => {
    const target = files[index];
    onChangeFiles(files.filter((_, i) => i !== index));
    cleanupFileOverrides(target);
  };

  const clearFiles = () => {
    onChangeFiles([]);
    clearAllOverrides();
    setColumnAliases({});
    setFileMetas([]);
  };

  const setFileSkip = (path: string, raw: number) => {
    const value = clampSkip(raw);
    setFileSkipRows((prev) => {
      const next = { ...prev };
      if (value === skipRows) delete next[path];
      else next[path] = value;
      return next;
    });
  };

  const handleFileHeaderPatch = (path: string, patch: Partial<InputOptions>) => {
    if (patch.hasHeader !== undefined) {
      setFileHasHeader((prev) => {
        const next = { ...prev };
        if (patch.hasHeader === true) delete next[path];
        else next[path] = false;
        return next;
      });
    }
    if (patch.headerRowIndex !== undefined) {
      setFileSkip(path, patch.headerRowIndex);
    }
    if (patch.headerRowCount !== undefined) {
      setFileHeaderRows((prev) => {
        const next = { ...prev };
        if (patch.headerRowCount === headerRows) delete next[path];
        else next[path] = patch.headerRowCount!;
        return next;
      });
    }
    if (patch.encoding !== undefined) {
      setFileEncoding((prev) => {
        const next = { ...prev };
        if (!patch.encoding) delete next[path];
        else next[path] = patch.encoding;
        return next;
      });
    }
    if (patch.delimiter !== undefined) {
      setFileDelimiter((prev) => {
        const next = { ...prev };
        if (!patch.delimiter) delete next[path];
        else next[path] = patch.delimiter;
        return next;
      });
    }
  };

  const handleFileSheetPatch = (
    path: string,
    patch: { sheetName?: string | null; selectedSheets?: string[] | null }
  ) => {
    setFileSelectedSheets((prev) => {
      const next = { ...prev };
      if (patch.selectedSheets && patch.selectedSheets.length > 0) {
        next[path] = patch.selectedSheets;
      } else if (patch.sheetName) {
        next[path] = [patch.sheetName];
      } else {
        delete next[path];
      }
      return next;
    });
  };

  const hasPerFileOverride = (path: string): boolean =>
    fileSkipRows[path] !== undefined ||
    fileSelectedSheets[path] !== undefined ||
    fileHeaderRows[path] !== undefined ||
    fileHasHeader[path] !== undefined ||
    fileEncoding[path] !== undefined ||
    fileDelimiter[path] !== undefined;

  const overrideCount = files.filter(hasPerFileOverride).length;

  const aliasSuggestions = useMemo(
    () => computeAliasSuggestions(report, columnAliases),
    [report, columnAliases]
  );

  const handleAddAlias = (from: string, to: string) => {
    const f = from.trim();
    const t = to.trim();
    if (!f || !t || f === t) {
      onNotify("请选择不同的原列名与目标列名", true);
      return;
    }
    setColumnAliases((prev) => ({ ...prev, [f]: t }));
    setAliasFromDraft("");
    setAliasToDraft("");
  };

  const handleRemoveAlias = (from: string) => {
    setColumnAliases((prev) => {
      if (prev[from] === undefined) return prev;
      const next = { ...prev };
      delete next[from];
      return next;
    });
  };

  const previewSheet =
    preview?.mode === "multi_sheet" && preview.sheets.length > 0
      ? preview.sheets[Math.min(previewSheetIndex, preview.sheets.length - 1)]
      : null;
  const previewHeaders = previewSheet ? previewSheet.headers : preview?.headers ?? [];
  const previewRows = previewSheet ? previewSheet.rows : preview?.rows ?? [];
  const previewTotalRows = previewSheet
    ? previewSheet.totalRows
    : preview?.totalRows ?? 0;

  const previewColumns: ColumnMeta[] = useMemo(
    () =>
      previewHeaders.map((name, index) => ({
        index,
        name,
        inferredType: "text" as const,
        nonEmptyCount: previewRows.filter(
          (row) => (row[index] ?? "").trim().length > 0
        ).length,
        sampleValues: [],
      })),
    [previewHeaders, previewRows]
  );

  const previewBannerItems: PreviewOutputItem[] | undefined = useMemo(() => {
    if (preview?.mode !== "multi_sheet" || preview.sheets.length === 0) {
      return undefined;
    }
    return preview.sheets.map((s, idx) => ({
      id: String(idx),
      label: s.label,
      count: s.totalRows,
    }));
  }, [preview]);

  const effectiveOutputFileName = useMemo(() => {
    if (preview?.outputFileName) return preview.outputFileName;
    const stem = outputName.trim() || "合并结果";
    const ext = outputMode === "multi_sheet" ? "xlsx" : outputFormat;
    return `${stem}.${ext}`;
  }, [preview?.outputFileName, outputName, outputMode, outputFormat]);

  const previewBadges = useMemo(() => {
    const badges: string[] = [
      outputMode === "single_sheet" ? "单表合并" : "多 Sheet 汇集",
      outputMode === "multi_sheet" ? ".xlsx" : `.${outputFormat}`,
    ];
    if (outputMode === "single_sheet") {
      badges.push(
        alignment === "union"
          ? "并集对齐"
          : alignment === "intersection"
            ? "交集对齐"
            : "按位置"
      );
    }
    return badges;
  }, [outputMode, outputFormat, alignment]);

  const handleExecute = async () => {
    if (files.length === 0) return;
    if (!isTauriRuntime()) {
      onNotify("请在 Tauri 应用中执行实际合并", true);
      return;
    }
    const taskId = `merge_${Date.now()}`;
    activeTaskIdRef.current = taskId;
    setRunning(true);
    setResult(null);
    setProgress({
      taskId,
      phase: "reading",
      processed: 0,
      total: files.length,
      percent: 0,
      message: "正在读取待合并文件…",
    });
    try {
      const res = await executeMerge({
        taskId,
        sources: buildSources(),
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
      onNotify("正在取消合并任务…");
    }
  };

  const showAliasSection =
    Boolean(report && !report.allIdentical) ||
    Object.keys(columnAliases).length > 0;

  const candidateHeaders = report?.unionHeaders ?? [];

  if (files.length === 0) {
    return (
      <FileDropZone
        platform={platform}
        isDragging={isDragging}
        multiple
        title={
          platform.supportsDragDrop
            ? "拖入多个表格文件合并，或点击多选"
            : "点击选择多个待合并的表格文件"
        }
        subtitle="支持 .xlsx / .xls / .csv / .txt 混合合并，自动检查表头差异并对齐列"
        onPickFile={() => void handleAddFiles()}
      />
    );
  }

  return (
    <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
      {/* Mobile Tab Switcher (< lg) */}
      <div className="lg:hidden flex items-center gap-1 p-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] shrink-0">
        <button
          type="button"
          onClick={() => setMobileTab("files")}
          className={`flex-1 inline-flex items-center justify-center gap-1.5 h-9 rounded-lg text-[13px] font-medium transition-colors ${
            mobileTab === "files"
              ? "bg-[var(--accent-soft)] text-indigo-600 dark:text-indigo-400"
              : "text-[var(--text-secondary)]"
          }`}
        >
          <Files className="w-4 h-4" />
          <span>文件与体检 ({files.length})</span>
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
          <span>合并设置</span>
        </button>
      </div>

      <div className="flex-1 flex flex-col lg:flex-row min-h-0 overflow-hidden">
        {/* Left: File Queue, Header Health Check & Output Preview */}
        <div
          className={`flex-1 min-w-0 min-h-0 h-full overflow-y-auto overscroll-contain p-4 pb-8 space-y-4 lg:border-r border-[var(--border-subtle)] bg-[var(--bg-canvas)] ${
            mobileTab === "files" ? "block" : "hidden lg:block"
          }`}
        >
          {/* File Queue Header */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-[13.5px] font-semibold">
                待合并队列（{files.length} 个文件）
              </h2>
              <p className="text-[11.5px] text-[var(--text-muted)]">
                按下方顺序合并；可为每个文件单独选择工作表、调整表头行/编码与分隔符，支持调整顺序
              </p>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void handleAddFiles()}
                className="inline-flex items-center gap-1 h-8 px-2.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-[12px] font-medium cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>添加文件</span>
              </button>
              <button
                type="button"
                onClick={clearFiles}
                className="h-8 px-2.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)] text-[12px] text-[var(--text-secondary)] cursor-pointer"
              >
                清空
              </button>
            </div>
          </div>

          {/* Per-File Queue Cards */}
          <div className="space-y-1.5">
            {files.map((fp, idx) => {
              const displayName = extractFileName(fp);
              const candidateMeta = fileMetas[idx];
              const meta =
                candidateMeta && candidateMeta.fileName === displayName
                  ? candidateMeta
                  : undefined;
              const isDelimited = isDelimitedPath(fp);
              const effOpts = sourceOptions(fp);
              const isOverridden = hasPerFileOverride(fp);
              const isSheetOverridden = fileSelectedSheets[fp] !== undefined;
              const activeSheetForPopover =
                meta?.selectedSheets[0] ?? meta?.sheets[0]?.name ?? null;
              const selectedSheetsForPopover =
                fileSelectedSheets[fp] ??
                (meta && meta.selectedSheets.length > 0
                  ? meta.selectedSheets
                  : null);

              return (
                <div
                  key={fp}
                  className={`flex flex-col gap-2 px-3 py-2.5 rounded-xl border bg-[var(--bg-surface)] transition-colors ${
                    isOverridden
                      ? "border-indigo-500/35"
                      : "border-[var(--border-subtle)]"
                  }`}
                >
                  {/* Top Row: Index + Name + Actions */}
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <span className="w-5 text-center text-[11.5px] text-[var(--text-muted)] tabular-nums shrink-0">
                        {idx + 1}
                      </span>
                      <FileSpreadsheet className="w-4 h-4 text-indigo-500 shrink-0" />
                      <div className="min-w-0">
                        <div className="text-[13px] font-medium truncate">
                          {extractFileName(fp)}
                        </div>
                        <div className="text-[11px] text-[var(--text-muted)] truncate">
                          {fp}
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center gap-0.5 shrink-0">
                      <button
                        type="button"
                        disabled={idx === 0}
                        onClick={() => moveItem(idx, -1)}
                        className="p-1.5 rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-hover)] disabled:opacity-30 cursor-pointer"
                        title="上移"
                      >
                        <ArrowUp className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        disabled={idx === files.length - 1}
                        onClick={() => moveItem(idx, 1)}
                        className="p-1.5 rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-hover)] disabled:opacity-30 cursor-pointer"
                        title="下移"
                      >
                        <ArrowDown className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => removeItem(idx)}
                        className="p-1.5 rounded-md text-[var(--text-muted)] hover:text-rose-500 hover:bg-rose-500/10 cursor-pointer"
                        title="移除"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>

                  {/* Bottom Inline Controls Row: SheetSelector + HeaderAdjust */}
                  <div className="flex flex-wrap items-center gap-1.5 pl-7">
                    {meta && meta.sheets.length > 0 && (
                      <div className="inline-flex items-center gap-1.5">
                        <SheetSelectorPopover
                          compact
                          allowMultiSelect
                          showIncludeSheetColOption={false}
                          sheets={meta.sheets}
                          activeSheet={activeSheetForPopover}
                          selectedSheets={selectedSheetsForPopover}
                          onChange={(patch) => handleFileSheetPatch(fp, patch)}
                        />
                        {isSheetOverridden ? (
                          <button
                            type="button"
                            onClick={() =>
                              setFileSelectedSheets((prev) => {
                                const next = { ...prev };
                                delete next[fp];
                                return next;
                              })
                            }
                            className="text-[10.5px] text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
                            title="恢复跟随右侧「读取全部工作表」全局设置"
                          >
                            已自选·恢复全局
                          </button>
                        ) : (
                          meta.sheets.length > 1 && (
                            <span className="text-[10.5px] text-[var(--text-muted)]">
                              {allSheets ? "跟随全局(全选)" : "跟随全局(首表)"}
                            </span>
                          )
                        )}
                      </div>
                    )}

                    <HeaderAdjustPopover
                      compact
                      options={effOpts}
                      detectedHeaderRow={meta?.detectedHeaderRow ?? skipFor(fp)}
                      detectedHeaderCount={
                        meta?.detectedHeaderCount ?? (headerRows || 1)
                      }
                      rawRows={meta?.rawRows}
                      isDelimited={isDelimited}
                      onChange={(patch) => handleFileHeaderPatch(fp, patch)}
                    />

                    {isOverridden && (
                      <button
                        type="button"
                        onClick={() => cleanupFileOverrides(fp)}
                        className="ml-auto text-[10.5px] text-[var(--text-muted)] hover:text-indigo-600 dark:hover:text-indigo-400 hover:underline cursor-pointer"
                      >
                        重置此文件
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {/* Live Header Health Check Card */}
          <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-[13px] font-semibold">
                {inspecting ? (
                  <RefreshCw className="w-4 h-4 text-indigo-500 animate-spin" />
                ) : report?.allIdentical ? (
                  <CheckCircle2 className="w-4 h-4 text-emerald-500" />
                ) : (
                  <AlertTriangle className="w-4 h-4 text-amber-500" />
                )}
                <span>表头一致性体检</span>
              </div>
              {report && (
                <span className="text-[11.5px] text-[var(--text-muted)] tabular-nums">
                  共 {report.sources.length} 张表 · 合计{" "}
                  {report.totalRows.toLocaleString()} 行
                </span>
              )}
            </div>

            {report && (
              <>
                {report.unionHeaders.length === 0 && (
                  <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-2.5 py-2 text-[12px] text-rose-700 dark:text-rose-300 space-y-1">
                    <div className="font-medium">没有识别到任何列</div>
                    <div className="leading-snug">
                      常见原因：工作表为空、表头行落在数据之外，或前几行是标题/说明行。可在队列卡片或右侧调整「表头识别」后自动重新体检。
                    </div>
                  </div>
                )}
                {report.allIdentical ? (
                  <p className="text-[12.5px] text-emerald-700 dark:text-emerald-400">
                    所有来源表头完全一致（共 {report.unionHeaders.length} 列），可直接安全合并。
                  </p>
                ) : (
                  <div className="space-y-2">
                    <p className="text-[12.5px] text-amber-700 dark:text-amber-400">
                      检测到部分来源表头不一致：并集共 {report.unionHeaders.length} 列，共同列{" "}
                      {report.commonHeaders.length} 列。建议在下方归并同义列名，或右侧选用「按列名并集对齐」避免串列。
                    </p>
                    <div className="space-y-1.5 max-h-48 overflow-y-auto">
                      {report.sources.map((src, i) => (
                        <div
                          key={`${src.fileName}-${src.sheetName ?? i}`}
                          className="px-2.5 py-2 rounded-lg bg-[var(--bg-canvas)] border border-[var(--border-subtle)] text-[12px]"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-medium truncate">
                              {src.fileName}
                              {src.sheetName ? ` / ${src.sheetName}` : ""}
                            </span>
                            <span className="text-[11px] text-[var(--text-muted)] tabular-nums shrink-0">
                              {src.rowCount.toLocaleString()} 行 · {src.headers.length} 列
                            </span>
                          </div>
                          {src.missingFromUnion.length > 0 && (
                            <div className="mt-1 text-[11px] text-amber-600 dark:text-amber-400">
                              缺少列：{src.missingFromUnion.join("、")}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                <div className="flex flex-wrap gap-1 pt-1">
                  {report.unionHeaders.slice(0, 18).map((h) => {
                    const isCommon = report.commonHeaders.includes(h);
                    return (
                      <span
                        key={h}
                        className={`px-2 py-0.5 rounded text-[11px] border ${
                          isCommon
                            ? "bg-[var(--bg-subtle)] border-[var(--border-subtle)] text-[var(--text-secondary)]"
                            : "bg-amber-500/10 border-amber-500/30 text-amber-700 dark:text-amber-300"
                        }`}
                      >
                        {h}
                      </span>
                    );
                  })}
                  {report.unionHeaders.length > 18 && (
                    <span className="text-[11px] text-[var(--text-muted)] px-1">
                      +{report.unionHeaders.length - 18} 列
                    </span>
                  )}
                </div>
              </>
            )}

            {/* Synonymous Column Alignment (shown only when headers differ or aliases exist) */}
            {showAliasSection && (
              <div className="pt-3 mt-1 border-t border-[var(--border-subtle)] space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-[12px] font-semibold text-[var(--text-secondary)]">
                    <GitMerge className="w-3.5 h-3.5 text-indigo-500" />
                    <span>同义列名归并</span>
                  </div>
                  {Object.keys(columnAliases).length > 0 && (
                    <button
                      type="button"
                      onClick={() => setColumnAliases({})}
                      className="text-[11px] text-[var(--text-muted)] hover:text-rose-500 cursor-pointer"
                    >
                      清空全部归并
                    </button>
                  )}
                </div>

                {/* Smart 1-click Suggestions */}
                {aliasSuggestions.length > 0 && (
                  <div className="space-y-1">
                    <div className="inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)]">
                      <Sparkles className="w-3 h-3 text-indigo-500" />
                      <span>智能推荐（点击一键归并）</span>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {aliasSuggestions.map((s) => (
                        <button
                          key={`${s.from}->${s.to}`}
                          type="button"
                          onClick={() => handleAddAlias(s.from, s.to)}
                          className="inline-flex items-center gap-1 h-6 px-2 rounded-md border border-indigo-500/35 bg-[var(--accent-soft)] text-indigo-600 dark:text-indigo-400 hover:border-indigo-500/60 text-[11px] font-medium cursor-pointer transition-colors"
                        >
                          <span>
                            归并「{s.from}」→「{s.to}」
                          </span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {/* Active Aliases Chips */}
                {Object.keys(columnAliases).length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {Object.entries(columnAliases).map(([from, to]) => (
                      <span
                        key={from}
                        className="inline-flex items-center gap-1 h-6 pl-2 pr-1 rounded-md border border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 text-[11px] font-medium"
                      >
                        <span>
                          {from} → {to}
                        </span>
                        <button
                          type="button"
                          onClick={() => handleRemoveAlias(from)}
                          title={`取消归并「${from}」`}
                          aria-label={`取消归并「${from}」`}
                          className="inline-flex items-center justify-center w-4 h-4 rounded hover:bg-emerald-500/20 cursor-pointer"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      </span>
                    ))}
                  </div>
                )}

                {/* Manual Add Row */}
                <div className="flex flex-wrap items-center gap-1.5 text-[11.5px]">
                  <span className="text-[var(--text-muted)] shrink-0">将</span>
                  <select
                    value={aliasFromDraft}
                    onChange={(e) => setAliasFromDraft(e.target.value)}
                    className="flex-1 min-w-[110px] h-7 px-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[11.5px]"
                  >
                    <option value="" className="bg-[var(--bg-surface)]">
                      选择原列名…
                    </option>
                    {candidateHeaders
                      .filter((h) => !columnAliases[h])
                      .map((h) => (
                        <option key={h} value={h} className="bg-[var(--bg-surface)]">
                          {h}
                        </option>
                      ))}
                  </select>
                  <span className="text-[var(--text-muted)] shrink-0">归并到</span>
                  <input
                    type="text"
                    list="merge-alias-targets"
                    value={aliasToDraft}
                    onChange={(e) => setAliasToDraft(e.target.value)}
                    placeholder="选择或输入目标列名"
                    className="flex-1 min-w-[120px] h-7 px-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[11.5px] focus:outline-none focus:border-indigo-500"
                  />
                  <datalist id="merge-alias-targets">
                    {candidateHeaders
                      .filter((h) => h !== aliasFromDraft)
                      .map((h) => (
                        <option key={h} value={h} />
                      ))}
                  </datalist>
                  <button
                    type="button"
                    disabled={
                      !aliasFromDraft ||
                      !aliasToDraft.trim() ||
                      aliasFromDraft === aliasToDraft.trim()
                    }
                    onClick={() => handleAddAlias(aliasFromDraft, aliasToDraft)}
                    className="inline-flex items-center gap-0.5 h-7 px-2.5 rounded-md bg-indigo-600 hover:bg-indigo-500 text-white text-[11.5px] font-medium disabled:opacity-40 cursor-pointer shrink-0"
                  >
                    <Plus className="w-3 h-3" />
                    <span>添加</span>
                  </button>
                </div>
              </div>
            )}
          </section>

          {/* Enhanced Output Preview Panel */}
          <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden">
            <OutputPreviewBanner
              tabs={[
                {
                  id: "output",
                  label: "合并输出预览",
                  badge: preview ? previewTotalRows : undefined,
                },
              ]}
              activeTab="output"
              onSelectTab={() => {}}
              loading={inspecting}
              outputFileName={effectiveOutputFileName}
              summaryText={
                preview && previewHeaders.length > 0
                  ? `共 ${previewTotalRows.toLocaleString()} 行 · ${previewHeaders.length} 列 · 来自 ${
                      preview.sourceCount ?? files.length
                    } 个来源`
                  : null
              }
              badges={previewBadges}
              items={previewBannerItems}
              activeItemId={String(
                Math.min(
                  previewSheetIndex,
                  Math.max(0, (preview?.sheets.length ?? 1) - 1)
                )
              )}
              onSelectItem={(id) => setPreviewSheetIndex(Number(id) || 0)}
            />

            <div className="h-[320px]">
              {previewError ? (
                <div className="h-full flex items-center justify-center px-6 text-center">
                  <div className="text-[12px] text-rose-600 dark:text-rose-400 leading-relaxed">
                    读取失败：{previewError}
                  </div>
                </div>
              ) : preview && previewHeaders.length > 0 ? (
                <DataPreviewTable
                  columns={previewColumns}
                  rows={previewRows}
                  totalRows={previewTotalRows}
                  truncated={previewTotalRows > previewRows.length}
                  emptyText="暂无可预览的数据"
                />
              ) : (
                <div className="h-full flex items-center justify-center text-[12px] text-[var(--text-muted)]">
                  {inspecting ? "正在解析表头并生成预览…" : "暂无可预览的数据"}
                </div>
              )}
            </div>
          </section>
        </div>

        {/* Right: Merge Configuration */}
        <div
          className={`flex-1 lg:flex-none w-full lg:w-[390px] xl:w-[420px] min-h-0 h-full overflow-y-auto overscroll-contain bg-[var(--bg-canvas)] p-4 pb-8 space-y-4 ${
            mobileTab === "config" ? "block" : "hidden lg:block"
          }`}
        >
          <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 space-y-3">
            <div className="text-[12px] font-semibold text-[var(--text-secondary)]">
              合并方式
            </div>
            <div className="grid grid-cols-2 gap-2">
              {(
                [
                  { id: "single_sheet", title: "合为一张表", desc: "所有行纵向拼接" },
                  { id: "multi_sheet", title: "汇集为多 Sheet", desc: "每来源独立分表" },
                ] as const
              ).map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setOutputMode(item.id)}
                  className={`p-2.5 rounded-lg border text-left transition-all cursor-pointer ${
                    outputMode === item.id
                      ? "border-indigo-500 bg-[var(--accent-soft)]"
                      : "border-[var(--border-subtle)] hover:bg-[var(--bg-hover)]"
                  }`}
                >
                  <div className="text-[12.5px] font-medium">{item.title}</div>
                  <div className="text-[11px] text-[var(--text-muted)] mt-0.5">
                    {item.desc}
                  </div>
                </button>
              ))}
            </div>

            {outputMode === "single_sheet" && (
              <div className="space-y-1.5 pt-1">
                <div className="text-[12px] text-[var(--text-secondary)]">
                  表头对齐策略
                </div>
                {(
                  [
                    {
                      id: "union",
                      title: "按列名并集对齐（推荐）",
                      desc: "保留全部列，缺失单元格自动留空",
                    },
                    {
                      id: "intersection",
                      title: "仅保留共同列（交集）",
                      desc: "只输出所有文件都存在的列",
                    },
                    {
                      id: "positional",
                      title: "按列位置顺序拼接",
                      desc: "忽略列名差异，按第 1、2、3…列直接拼",
                    },
                  ] as const
                ).map((a) => (
                  <label
                    key={a.id}
                    className={`flex items-start gap-2.5 p-2 rounded-lg border cursor-pointer transition-colors ${
                      alignment === a.id
                        ? "border-indigo-500/60 bg-[var(--accent-soft)]/60"
                        : "border-[var(--border-subtle)] hover:bg-[var(--bg-hover)]"
                    }`}
                  >
                    <input
                      type="radio"
                      name="merge-align"
                      checked={alignment === a.id}
                      onChange={() => setAlignment(a.id)}
                      className="mt-0.5 accent-indigo-600"
                    />
                    <div>
                      <div className="text-[12.5px] font-medium">{a.title}</div>
                      <div className="text-[11px] text-[var(--text-muted)]">{a.desc}</div>
                    </div>
                  </label>
                ))}
              </div>
            )}
          </section>

          <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 space-y-2.5">
            <div className="text-[12px] font-semibold text-[var(--text-secondary)]">
              来源与输出设置
            </div>
            <div className="space-y-1">
              <label className="block text-[12px] text-[var(--text-secondary)]">
                输出文件名
              </label>
              <input
                type="text"
                value={outputName}
                onChange={(e) => setOutputName(e.target.value)}
                className="w-full h-9 px-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[13px] focus:outline-none focus:border-indigo-500"
              />
            </div>

            <div className="pt-2 border-t border-[var(--border-subtle)] space-y-2">
              <div className="text-[12px] text-[var(--text-secondary)]">全局表头识别</div>
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-[12px] text-[var(--text-secondary)]">跳过开头行数</div>
                  <div className="text-[11px] text-[var(--text-muted)] leading-snug">
                    顶部有标题、单位说明等占位行时使用；0 表示首行开始找表头
                  </div>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <input
                    type="number"
                    min={0}
                    max={MAX_SKIP_ROWS}
                    value={skipRows}
                    onChange={(e) => setSkipRows(clampSkip(Number(e.target.value)))}
                    className="w-14 h-8 px-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-center tabular-nums text-[12.5px] focus:outline-none focus:border-indigo-500"
                  />
                  <span className="text-[11.5px] text-[var(--text-muted)]">行</span>
                </div>
              </div>
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-[12px] text-[var(--text-secondary)]">表头行数</div>
                  <div className="text-[11px] text-[var(--text-muted)] leading-snug">
                    多级表头选 2 行及以上，列名会自动拍平为「分组/子列」
                  </div>
                </div>
                <select
                  value={headerRows}
                  onChange={(e) => setHeaderRows(Number(e.target.value))}
                  className="h-8 px-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[12px] shrink-0"
                >
                  <option value={0} className="bg-[var(--bg-surface)]">自动识别</option>
                  <option value={1} className="bg-[var(--bg-surface)]">1 行</option>
                  <option value={2} className="bg-[var(--bg-surface)]">2 行</option>
                  <option value={3} className="bg-[var(--bg-surface)]">3 行</option>
                </select>
              </div>
              <div className="text-[11px] text-[var(--text-muted)] leading-snug">
                全局设置作用于全部文件；个别文件不同时可在左侧队列卡片上单独调整工作表、表头与编码。
              </div>
              {overrideCount > 0 && (
                <button
                  type="button"
                  onClick={clearAllOverrides}
                  className="text-[11px] text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
                >
                  已有 {overrideCount} 个文件存在单独覆盖设置，点击全部恢复为全局值
                </button>
              )}
            </div>

            {outputMode === "single_sheet" && (
              <div className="grid grid-cols-2 gap-2">
                <select
                  value={outputFormat}
                  onChange={(e) => setOutputFormat(e.target.value as OutputFormat)}
                  className="h-8 px-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[12px]"
                >
                  <option value="xlsx" className="bg-[var(--bg-surface)]">输出 .xlsx</option>
                  <option value="csv" className="bg-[var(--bg-surface)]">输出 .csv</option>
                  <option value="txt" className="bg-[var(--bg-surface)]">输出 .txt</option>
                </select>
                {outputFormat !== "xlsx" && (
                  <select
                    value={csvEncoding}
                    onChange={(e) => setCsvEncoding(e.target.value as TextEncoding)}
                    className="h-8 px-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[12px]"
                  >
                    <option value="UTF-8-BOM" className="bg-[var(--bg-surface)]">UTF-8 BOM</option>
                    <option value="UTF-8" className="bg-[var(--bg-surface)]">UTF-8</option>
                    <option value="GB18030" className="bg-[var(--bg-surface)]">GB18030</option>
                  </select>
                )}
              </div>
            )}

            {outputMode === "single_sheet" && outputFormat !== "xlsx" && (
              <select
                value={csvDelimiter}
                onChange={(e) => setCsvDelimiter(e.target.value)}
                className="w-full h-8 px-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[12px]"
              >
                <option value="," className="bg-[var(--bg-surface)]">分隔符：逗号 (,)</option>
                <option value="|" className="bg-[var(--bg-surface)]">分隔符：竖线 (|)</option>
                <option value={"\t"} className="bg-[var(--bg-surface)]">分隔符：Tab</option>
              </select>
            )}

            <div className="space-y-2 pt-1">
              <label className="flex items-center gap-2 text-[12px] text-[var(--text-secondary)] cursor-pointer">
                <input
                  type="checkbox"
                  checked={allSheets}
                  onChange={(e) => setAllSheets(e.target.checked)}
                  className="accent-indigo-600"
                />
                <span>读取每个 Excel 工作簿内的全部工作表</span>
              </label>
              <label className="flex items-center gap-2 text-[12px] text-[var(--text-secondary)] cursor-pointer">
                <input
                  type="checkbox"
                  checked={skipEmptyRows}
                  onChange={(e) => setSkipEmptyRows(e.target.checked)}
                  className="accent-indigo-600"
                />
                <span>自动跳过全空行</span>
              </label>
              {outputMode === "single_sheet" && (
                <>
                  <label className="flex items-center gap-2 text-[12px] text-[var(--text-secondary)] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={addSourceFileCol}
                      onChange={(e) => setAddSourceFileCol(e.target.checked)}
                      className="accent-indigo-600"
                    />
                    <span>新增“来源文件”追踪列</span>
                  </label>
                  <label className="flex items-center gap-2 text-[12px] text-[var(--text-secondary)] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={addSourceSheetCol}
                      onChange={(e) => setAddSourceSheetCol(e.target.checked)}
                      className="accent-indigo-600"
                    />
                    <span>新增“来源工作表”追踪列</span>
                  </label>
                </>
              )}
            </div>
          </section>
        </div>
      </div>

      <ExecutionFooter
        platform={platform}
        actionLabel={`开始合并 (${files.length} 个文件)`}
        running={running}
        progress={progress}
        result={result}
        outputDir={outputDir}
        onChangeOutputDir={setOutputDir}
        onSavePreset={() =>
          onSavePreset(
            `合并方案 (${outputMode === "single_sheet" ? "单表" : "多Sheet"})`,
            {
              alignment,
              outputMode,
              outputFormat,
              allSheets,
              addSourceFileCol,
              addSourceSheetCol,
              skipEmptyRows,
              skipRows,
              headerRows,
              columnAliases: cleanedAliases,
            }
          )
        }
        onExecute={() => void handleExecute()}
        onCancel={() => void handleCancel()}
        onDismissResult={() => setResult(null)}
      />
    </div>
  );
};
