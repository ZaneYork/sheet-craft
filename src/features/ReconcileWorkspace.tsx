import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  FileSpreadsheet,
  FolderOpen,
  GitCompare,
  Layers,
  Plus,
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
import { SheetSelectorPopover } from "@/components/SheetSelectorPopover";
import { HeaderAdjustPopover } from "@/components/HeaderAdjustPopover";
import {
  OutputPreviewBanner,
  type PreviewOutputItem,
  type PreviewViewTab,
} from "@/components/OutputPreviewBanner";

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
  headerRowCount: 0,
  previewLimit: 150,
  sheetName: null,
  selectedSheets: null,
  includeSheetCol: false,
  encoding: null,
  delimiter: null,
};

type PreviewView = "output" | "main" | "secondary";
type OutputSheetId = "overview" | "matched" | "diff" | "only_main" | "only_secondary";

interface ExtraKeyPair {
  id: string;
  main: string;
  sec: string;
}

const KEY_TOKEN_CJK = [
  "身份证",
  "证件",
  "订单",
  "单号",
  "工号",
  "学号",
  "编号",
  "编码",
  "手机号",
  "电话",
  "账号",
  "卡号",
];
const KEY_TOKEN_EN_RE = /(^|[^a-z])(id|code|no)([^a-z]|$)/i;

const KEY_SEMANTIC_GROUPS: string[][] = [
  ["身份证", "证件号码", "证件号", "证件", "idcard", "id_card", "idno"],
  ["订单编号", "订单号", "订单", "单号", "流水号", "交易号", "order", "trade"],
  ["工号", "员工号", "员工编号", "employee"],
  ["学号", "学生编号", "student"],
  ["手机号", "手机", "联系电话", "电话", "phone", "mobile", "tel"],
  ["账号", "账户", "卡号", "account", "card"],
  ["编号", "编码", "code", "no"],
  ["客户姓名", "姓名", "名字", "name"],
];

const AMOUNT_TOKENS_CJK = ["金额", "应收", "实收", "实缴", "合计", "总额", "总计", "费用", "款项"];
const AMOUNT_TOKENS_EN_RE = /(^|[^a-z])(amount|total|price|fee|sum)([^a-z]|$)/i;

function normalizeColName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, "");
}

function isKeyTokenMatch(name: string): boolean {
  const lower = normalizeColName(name);
  if (!lower) return false;
  if (KEY_TOKEN_CJK.some((t) => lower.includes(t))) return true;
  return KEY_TOKEN_EN_RE.test(name);
}

function keyGroupIndex(name: string): number {
  const lower = normalizeColName(name);
  if (!lower) return -1;
  return KEY_SEMANTIC_GROUPS.findIndex((tokens) =>
    tokens.some((t) => lower.includes(t))
  );
}

function isAmountTokenMatch(name: string): boolean {
  const lower = normalizeColName(name);
  if (!lower) return false;
  if (AMOUNT_TOKENS_CJK.some((t) => lower.includes(t))) return true;
  return AMOUNT_TOKENS_EN_RE.test(name);
}

function recommendKeyPair(
  mainCols: ColumnMeta[],
  secCols: ColumnMeta[]
): { main: string; sec: string } {
  const mainFallback =
    mainCols.find((c) => c.inferredType === "id_like")?.name ??
    mainCols[0]?.name ??
    "";
  const secFallback =
    secCols.find((c) => c.inferredType === "id_like")?.name ??
    secCols[0]?.name ??
    "";

  if (mainCols.length === 0 || secCols.length === 0) {
    return { main: mainFallback, sec: secFallback };
  }

  const secByNorm = new Map<string, ColumnMeta>();
  for (const sc of secCols) {
    const key = normalizeColName(sc.name);
    if (!secByNorm.has(key)) secByNorm.set(key, sc);
  }

  // 1. Exact shared column name that is id_like or matches common key tokens
  for (const mc of mainCols) {
    const sc = secByNorm.get(normalizeColName(mc.name));
    if (
      sc &&
      (mc.inferredType === "id_like" ||
        sc.inferredType === "id_like" ||
        isKeyTokenMatch(mc.name))
    ) {
      return { main: mc.name, sec: sc.name };
    }
  }

  // 2. Any exact shared column name
  for (const mc of mainCols) {
    const sc = secByNorm.get(normalizeColName(mc.name));
    if (sc) {
      return { main: mc.name, sec: sc.name };
    }
  }

  // 3. Semantic fuzzy pair in the same key group
  for (let g = 0; g < KEY_SEMANTIC_GROUPS.length; g += 1) {
    const mMatch = mainCols.find((c) => keyGroupIndex(c.name) === g);
    const sMatch = secCols.find((c) => keyGroupIndex(c.name) === g);
    if (mMatch && sMatch) {
      return { main: mMatch.name, sec: sMatch.name };
    }
  }

  // 4. Fallback to id_like column or first column
  return { main: mainFallback, sec: secFallback };
}

function recommendAmountPair(
  mainCols: ColumnMeta[],
  secCols: ColumnMeta[]
): { main: string; sec: string } {
  const mainNumFallback =
    mainCols.find((c) => isAmountTokenMatch(c.name))?.name ??
    mainCols.find((c) => c.inferredType === "number")?.name ??
    mainCols[0]?.name ??
    "";
  const secNumFallback =
    secCols.find((c) => isAmountTokenMatch(c.name))?.name ??
    secCols.find((c) => c.inferredType === "number")?.name ??
    secCols[0]?.name ??
    "";

  if (mainCols.length === 0 || secCols.length === 0) {
    return { main: mainNumFallback, sec: secNumFallback };
  }

  const secByNorm = new Map<string, ColumnMeta>();
  for (const sc of secCols) {
    const key = normalizeColName(sc.name);
    if (!secByNorm.has(key)) secByNorm.set(key, sc);
  }

  // 1. Exact shared amount column
  for (const mc of mainCols) {
    const sc = secByNorm.get(normalizeColName(mc.name));
    if (sc && isAmountTokenMatch(mc.name)) {
      return { main: mc.name, sec: sc.name };
    }
  }

  // 2. Both match amount tokens
  const mAmt = mainCols.find((c) => isAmountTokenMatch(c.name));
  const sAmt = secCols.find((c) => isAmountTokenMatch(c.name));
  if (mAmt && sAmt) {
    return { main: mAmt.name, sec: sAmt.name };
  }

  // 3. Exact shared numeric column
  for (const mc of mainCols) {
    const sc = secByNorm.get(normalizeColName(mc.name));
    if (sc && (mc.inferredType === "number" || sc.inferredType === "number")) {
      return { main: mc.name, sec: sc.name };
    }
  }

  return { main: mainNumFallback, sec: secNumFallback };
}

function sheetNameToId(sheetName: string): OutputSheetId | null {
  switch (sheetName) {
    case "核对总览":
      return "overview";
    case "关联核对结果":
      return "matched";
    case "金额差异异常":
      return "diff";
    case "仅主表存在":
      return "only_main";
    case "仅副表存在":
      return "only_secondary";
    default:
      return null;
  }
}

function isDelimitedFormat(format: string): boolean {
  return format === "csv" || format === "txt";
}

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
  const [slotLoading, setSlotLoading] = useState<{ main: boolean; secondary: boolean }>({
    main: false,
    secondary: false,
  });

  const [mainKey, setMainKey] = useState<string>("");
  const [secKey, setSecKey] = useState<string>("");
  const [extraKeyPairs, setExtraKeyPairs] = useState<ExtraKeyPair[]>([]);
  const [trimKeys, setTrimKeys] = useState<boolean>(true);
  const [ignoreCase, setIgnoreCase] = useState<boolean>(true);

  // Optional main & secondary pre-filters
  const [enableMainFilter, setEnableMainFilter] = useState<boolean>(false);
  const [mainFilterCol, setMainFilterCol] = useState<string>("");
  const [mainFilterVal, setMainFilterVal] = useState<string>("");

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

  // Output sheet toggles
  const [includeMatchedSheet, setIncludeMatchedSheet] = useState<boolean>(true);
  const [includeDiffSheet, setIncludeDiffSheet] = useState<boolean>(true);
  const [includeOnlyMainSheet, setIncludeOnlyMainSheet] = useState<boolean>(true);
  const [includeOnlySecondarySheet, setIncludeOnlySecondarySheet] = useState<boolean>(true);

  const [outputName, setOutputName] = useState<string>("双表核对报告");
  const [outputDir, setOutputDir] = useState<string | null>(null);

  const [previewView, setPreviewView] = useState<PreviewView>("output");
  const [outputSheetId, setOutputSheetId] = useState<OutputSheetId>("overview");
  const [summary, setSummary] = useState<ReconcileSummary | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<ProgressUpdate | null>(null);
  const [result, setResult] = useState<TaskResult | null>(null);

  const activeTaskIdRef = useRef<string | null>(null);
  const previewReqRef = useRef<number>(0);
  const slotReqRef = useRef<{ main: number; secondary: number }>({
    main: 0,
    secondary: 0,
  });

  useEffect(() => {
    if (!appliedPreset) return;
    if (typeof appliedPreset.mainKey === "string") setMainKey(appliedPreset.mainKey);
    if (typeof appliedPreset.secKey === "string") setSecKey(appliedPreset.secKey);
    if (Array.isArray(appliedPreset.extraKeyPairs)) {
      const validPairs: ExtraKeyPair[] = [];
      for (const raw of appliedPreset.extraKeyPairs) {
        if (
          raw &&
          typeof raw === "object" &&
          typeof (raw as ExtraKeyPair).main === "string" &&
          typeof (raw as ExtraKeyPair).sec === "string"
        ) {
          validPairs.push({
            id: `preset_${validPairs.length}_${Date.now()}`,
            main: (raw as ExtraKeyPair).main,
            sec: (raw as ExtraKeyPair).sec,
          });
        }
      }
      setExtraKeyPairs(validPairs);
    }
    if (typeof appliedPreset.trimKeys === "boolean") setTrimKeys(appliedPreset.trimKeys);
    if (typeof appliedPreset.ignoreCase === "boolean") setIgnoreCase(appliedPreset.ignoreCase);
    if (typeof appliedPreset.enableAmountCompare === "boolean") {
      setEnableAmountCompare(appliedPreset.enableAmountCompare);
    }
    if (typeof appliedPreset.mainAmtCol === "string") setMainAmtCol(appliedPreset.mainAmtCol);
    if (typeof appliedPreset.secAmtCol === "string") setSecAmtCol(appliedPreset.secAmtCol);
    if (typeof appliedPreset.tolerance === "number") setTolerance(appliedPreset.tolerance);
    if (typeof appliedPreset.addStatusCol === "boolean") setAddStatusCol(appliedPreset.addStatusCol);
    if (Array.isArray(appliedPreset.appendCols)) {
      setAppendCols(appliedPreset.appendCols.filter((x): x is string => typeof x === "string"));
    }
    if (typeof appliedPreset.includeMatchedSheet === "boolean") {
      setIncludeMatchedSheet(appliedPreset.includeMatchedSheet);
    }
    if (typeof appliedPreset.includeDiffSheet === "boolean") {
      setIncludeDiffSheet(appliedPreset.includeDiffSheet);
    }
    if (typeof appliedPreset.includeOnlyMainSheet === "boolean") {
      setIncludeOnlyMainSheet(appliedPreset.includeOnlyMainSheet);
    }
    if (typeof appliedPreset.includeOnlySecondarySheet === "boolean") {
      setIncludeOnlySecondarySheet(appliedPreset.includeOnlySecondarySheet);
    }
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

  const recommendedKeys = useMemo(
    () => recommendKeyPair(mainCols, secCols),
    [mainCols, secCols]
  );

  const recommendedAmounts = useMemo(
    () => recommendAmountPair(mainCols, secCols),
    [mainCols, secCols]
  );

  const effMainKey =
    mainKey && mainCols.some((c) => c.name === mainKey)
      ? mainKey
      : recommendedKeys.main;

  const effSecKey =
    secKey && secCols.some((c) => c.name === secKey)
      ? secKey
      : recommendedKeys.sec;

  const effMainAmt =
    mainAmtCol && mainCols.some((c) => c.name === mainAmtCol)
      ? mainAmtCol
      : recommendedAmounts.main;

  const effSecAmt =
    secAmtCol && secCols.some((c) => c.name === secAmtCol)
      ? secAmtCol
      : recommendedAmounts.sec;

  const effMainFilterCol =
    mainFilterCol && mainCols.some((c) => c.name === mainFilterCol)
      ? mainFilterCol
      : mainCols[0]?.name ?? "";

  const effSecFilterCol =
    secFilterCol && secCols.some((c) => c.name === secFilterCol)
      ? secFilterCol
      : secCols[0]?.name ?? "";

  const buildConfig = useCallback((): ReconcileConfig => {
    const mainKeyColumns: string[] = [];
    const secondaryKeyColumns: string[] = [];

    if (effMainKey && effSecKey) {
      mainKeyColumns.push(effMainKey);
      secondaryKeyColumns.push(effSecKey);
    }

    for (const pair of extraKeyPairs) {
      if (
        pair.main &&
        pair.sec &&
        mainCols.some((c) => c.name === pair.main) &&
        secCols.some((c) => c.name === pair.sec)
      ) {
        mainKeyColumns.push(pair.main);
        secondaryKeyColumns.push(pair.sec);
      }
    }

    return {
      mainKeyColumns,
      secondaryKeyColumns,
      trimKeys,
      ignoreCase,
      mainFilter:
        enableMainFilter && effMainFilterCol && mainFilterVal.trim()
          ? { columnName: effMainFilterCol, value: mainFilterVal.trim() }
          : null,
      secondaryFilter:
        enableSecFilter && effSecFilterCol && secFilterVal.trim()
          ? { columnName: effSecFilterCol, value: secFilterVal.trim() }
          : null,
      appendColumns: appendCols.filter((c) => secCols.some((sc) => sc.name === c)),
      addStatusColumn: addStatusCol,
      amountCompare:
        enableAmountCompare && effMainAmt && effSecAmt
          ? {
              mainColumn: effMainAmt,
              secondaryColumn: effSecAmt,
              tolerance,
            }
          : null,
      includeMatchedSheet,
      includeOnlyMainSheet,
      includeOnlySecondarySheet,
      includeDiffSheet: enableAmountCompare && includeDiffSheet,
      outputName: outputName.trim() || "双表核对报告",
      excelStyle: {
        withHeader: true,
        freezeHeader: true,
        autoColWidth: true,
        textGuard: true,
      },
    };
  }, [
    effMainKey,
    effSecKey,
    extraKeyPairs,
    mainCols,
    secCols,
    trimKeys,
    ignoreCase,
    enableMainFilter,
    effMainFilterCol,
    mainFilterVal,
    enableSecFilter,
    effSecFilterCol,
    secFilterVal,
    appendCols,
    addStatusCol,
    enableAmountCompare,
    effMainAmt,
    effSecAmt,
    tolerance,
    includeMatchedSheet,
    includeOnlyMainSheet,
    includeOnlySecondarySheet,
    includeDiffSheet,
    outputName,
  ]);

  const runPreview = useCallback(
    async (silent = false) => {
      if (!mainFile || !secFile) {
        if (!silent) onNotify("请先同时导入主表和副表", true);
        return;
      }
      if (!effMainKey || !effSecKey || !isTauriRuntime()) return;
      const reqId = ++previewReqRef.current;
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
        if (reqId !== previewReqRef.current) return;
        setSummary(res);
        if (!silent) setMobileTab("result");
      } catch (err) {
        if (reqId !== previewReqRef.current) return;
        onNotify(String(err), true);
      } finally {
        if (reqId === previewReqRef.current) setPreviewing(false);
      }
    },
    [mainFile, secFile, effMainKey, effSecKey, buildConfig, onNotify]
  );

  // Auto-refresh reconcile preview (debounced 350ms) whenever inputs/config change
  useEffect(() => {
    if (!mainFile || !secFile || !effMainKey || !effSecKey || !isTauriRuntime()) {
      return;
    }
    const timer = window.setTimeout(() => {
      void runPreview(true);
    }, 350);
    return () => window.clearTimeout(timer);
  }, [mainFile, secFile, effMainKey, effSecKey, runPreview]);

  const pickForSlot = async (slot: "main" | "secondary") => {
    if (!isTauriRuntime()) {
      onNotify("请在 Tauri 应用中选择本地主表与副表进行核对", true);
      return;
    }
    try {
      const picked = await pickTableFiles(false);
      if (picked.length === 0) return;
      const reqId = ++slotReqRef.current[slot];
      setSlotLoading((prev) => ({ ...prev, [slot]: true }));
      const preview = await previewFile(picked[0], DEFAULT_OPTS);
      if (reqId !== slotReqRef.current[slot]) return;
      const state: LoadedFileState = {
        path: picked[0],
        options: {
          ...DEFAULT_OPTS,
          sheetName: preview.inspection.activeSheet,
          selectedSheets: null,
          includeSheetCol: false,
          encoding: preview.inspection.detectedEncoding,
          delimiter: preview.inspection.detectedDelimiter,
        },
        preview,
      };
      if (slot === "main") {
        setMainFile(state);
        setMainKey("");
        setMainAmtCol("");
        setMainFilterCol("");
        if (!secFile) setPreviewView("main");
        else setPreviewView("output");
      } else {
        setSecFile(state);
        setSecKey("");
        setSecAmtCol("");
        setSecFilterCol("");
        setAppendCols([]);
        if (!mainFile) setPreviewView("secondary");
        else setPreviewView("output");
      }
      setSummary(null);
      setResult(null);
    } catch (err) {
      onNotify(String(err), true);
    } finally {
      setSlotLoading((prev) => ({ ...prev, [slot]: false }));
    }
  };

  const loadOtherSheetFromMain = async () => {
    if (!mainFile || !isTauriRuntime()) return;
    const sheets = mainFile.preview.inspection.sheets;
    const active = mainFile.preview.inspection.activeSheet;
    const otherSheet =
      sheets.find(
        (s) =>
          s.name !== active &&
          (s.rowCount ?? 1) > 0 &&
          (s.colCount ?? 1) > 0
      )?.name ?? sheets.find((s) => s.name !== active)?.name;
    if (!otherSheet) return;

    const reqId = ++slotReqRef.current.secondary;
    setSlotLoading((prev) => ({ ...prev, secondary: true }));
    try {
      const nextOpts: InputOptions = {
        ...DEFAULT_OPTS,
        sheetName: otherSheet,
        selectedSheets: null,
        includeSheetCol: false,
        encoding: mainFile.preview.inspection.detectedEncoding,
        delimiter: mainFile.preview.inspection.detectedDelimiter,
      };
      const preview = await previewFile(
        mainFile.path,
        nextOpts,
        mainFile.preview.inspection.fileName
      );
      if (reqId !== slotReqRef.current.secondary) return;
      setSecFile({
        path: mainFile.path,
        options: {
          ...nextOpts,
          sheetName: preview.inspection.activeSheet ?? otherSheet,
          encoding: preview.inspection.detectedEncoding,
          delimiter: preview.inspection.detectedDelimiter,
        },
        preview,
      });
      setSecKey("");
      setSecAmtCol("");
      setSecFilterCol("");
      setAppendCols([]);
      setSummary(null);
      setResult(null);
      setPreviewView("output");
      onNotify(`已加载工作表「${otherSheet}」作为副表`);
    } catch (err) {
      onNotify(String(err), true);
    } finally {
      if (reqId === slotReqRef.current.secondary) {
        setSlotLoading((prev) => ({ ...prev, secondary: false }));
      }
    }
  };

  const updateSlotOptions = async (
    slot: "main" | "secondary",
    patch: Partial<InputOptions>
  ) => {
    const current = slot === "main" ? mainFile : secFile;
    if (!current || !isTauriRuntime()) return;
    const nextOptions: InputOptions = {
      ...current.options,
      ...patch,
    };
    const reqId = ++slotReqRef.current[slot];
    setSlotLoading((prev) => ({ ...prev, [slot]: true }));
    try {
      const preview = await previewFile(
        current.path,
        nextOptions,
        current.preview.inspection.fileName
      );
      if (reqId !== slotReqRef.current[slot]) return;
      const nextState: LoadedFileState = {
        path: current.path,
        options: {
          ...nextOptions,
          sheetName:
            patch.sheetName !== undefined
              ? preview.inspection.activeSheet
              : nextOptions.sheetName ?? preview.inspection.activeSheet,
          encoding: nextOptions.encoding ?? preview.inspection.detectedEncoding,
          delimiter: nextOptions.delimiter ?? preview.inspection.detectedDelimiter,
        },
        preview,
      };
      if (slot === "main") setMainFile(nextState);
      else setSecFile(nextState);
      setResult(null);
    } catch (err) {
      onNotify(String(err), true);
    } finally {
      if (reqId === slotReqRef.current[slot]) {
        setSlotLoading((prev) => ({ ...prev, [slot]: false }));
      }
    }
  };

  const clearSlot = (slot: "main" | "secondary") => {
    if (slot === "main") {
      setMainFile(null);
      setMainKey("");
      setMainAmtCol("");
      setMainFilterCol("");
      setExtraKeyPairs([]);
      if (secFile) setPreviewView("secondary");
    } else {
      setSecFile(null);
      setSecKey("");
      setSecAmtCol("");
      setSecFilterCol("");
      setAppendCols([]);
      setExtraKeyPairs([]);
      if (mainFile) setPreviewView("main");
    }
    setSummary(null);
    setResult(null);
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

  const effectiveView: PreviewView = useMemo(() => {
    if (previewView === "main" && mainFile) return "main";
    if (previewView === "secondary" && secFile) return "secondary";
    if (previewView === "output") {
      if (mainFile && secFile) return "output";
      if (mainFile) return "main";
      if (secFile) return "secondary";
    }
    return "output";
  }, [previewView, mainFile, secFile]);

  const fallbackOutputSheets = useMemo(() => {
    const names = ["核对总览"];
    if (includeMatchedSheet) names.push("关联核对结果");
    if (enableAmountCompare && includeDiffSheet) names.push("金额差异异常");
    if (includeOnlyMainSheet) names.push("仅主表存在");
    if (includeOnlySecondarySheet) names.push("仅副表存在");
    return names;
  }, [
    includeMatchedSheet,
    enableAmountCompare,
    includeDiffSheet,
    includeOnlyMainSheet,
    includeOnlySecondarySheet,
  ]);

  const outputSheetNames = summary?.outputSheets ?? fallbackOutputSheets;

  const manifestItems: PreviewOutputItem[] = useMemo(() => {
    if (!summary) return [];
    const items: PreviewOutputItem[] = [];
    for (const sheetName of outputSheetNames) {
      const id = sheetNameToId(sheetName);
      if (!id) continue;
      if (id === "overview") {
        items.push({ id, label: sheetName });
      } else if (id === "matched") {
        items.push({ id, label: sheetName, count: summary.matchedCount });
      } else if (id === "diff") {
        items.push({ id, label: sheetName, count: summary.diffCount });
      } else if (id === "only_main") {
        items.push({ id, label: sheetName, count: summary.onlyMainCount });
      } else if (id === "only_secondary") {
        items.push({ id, label: sheetName, count: summary.onlySecondaryCount });
      }
    }
    return items;
  }, [summary, outputSheetNames]);

  const effectiveOutputSheet: OutputSheetId = useMemo(() => {
    if (manifestItems.some((item) => item.id === outputSheetId)) {
      return outputSheetId;
    }
    return "overview";
  }, [manifestItems, outputSheetId]);

  const viewTabs: PreviewViewTab[] = useMemo(
    () => [
      { id: "output", label: "即将输出预览" },
      {
        id: "main",
        label: "主表预览",
        badge: mainFile?.preview.inspection.totalRows,
      },
      {
        id: "secondary",
        label: "副表预览",
        badge: secFile?.preview.inspection.totalRows,
      },
    ],
    [mainFile, secFile]
  );

  const activeDetailTable = useMemo(() => {
    if (!summary) return null;
    switch (effectiveOutputSheet) {
      case "matched":
        return summary.matchedPreview;
      case "diff":
        return summary.diffPreview;
      case "only_main":
        return summary.onlyMainPreview;
      case "only_secondary":
        return summary.onlySecondaryPreview;
      default:
        return null;
    }
  }, [summary, effectiveOutputSheet]);

  const activeDetailCols: ColumnMeta[] = useMemo(() => {
    if (!activeDetailTable) return [];
    return activeDetailTable.headers.map((name, index) => ({
      index,
      name,
      inferredType: "text",
      nonEmptyCount: activeDetailTable.rows.length,
      sampleValues: [],
    }));
  }, [activeDetailTable]);

  const overviewRows: string[][] = useMemo(() => {
    if (!summary) return [];
    if (summary.summaryRows && summary.summaryRows.length > 0) {
      return summary.summaryRows;
    }
    return [
      ["主表有效行数", String(summary.mainRows)],
      ["副表有效行数", String(summary.secondaryRows)],
      ["已匹配行数", String(summary.matchedCount)],
      ["仅主表存在（未匹配）", String(summary.onlyMainCount)],
      ["仅副表存在（多余记录）", String(summary.onlySecondaryCount)],
      ["金额/数值差异异常", String(summary.diffCount)],
    ];
  }, [summary]);

  const overviewEmptyText = (id: OutputSheetId) => {
    switch (id) {
      case "diff":
        return "没有检测到金额差异异常";
      case "only_main":
        return "主表记录已全部匹配";
      case "only_secondary":
        return "副表记录已全部匹配";
      default:
        return "暂无匹配记录";
    }
  };

  const canQuickLoadSameWorkbook =
    Boolean(mainFile && mainFile.preview.inspection.sheets.length >= 2) &&
    secFile === null;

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
  ).map(({ slot, label, data }) => {
    const isLoading = slotLoading[slot];
    const insp = data?.preview.inspection;

    return (
      <div
        key={slot}
        className="flex flex-col gap-2 px-3 py-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] lg:bg-[var(--bg-canvas)]"
      >
        <div className="flex items-center justify-between gap-2.5">
          <div className="flex items-center gap-2.5 min-w-0">
            {isLoading ? (
              <RefreshCw className="w-4 h-4 shrink-0 text-indigo-500 animate-spin" />
            ) : (
              <FileSpreadsheet
                className={`w-4 h-4 shrink-0 ${
                  data ? "text-indigo-500" : "text-[var(--text-muted)]"
                }`}
              />
            )}
            <div className="min-w-0">
              <div className="text-[11px] text-[var(--text-muted)]">{label}</div>
              <div className="text-[13px] font-medium truncate">
                {data ? data.preview.inspection.fileName : "未选择文件"}
              </div>
              {insp && (
                <div className="text-[11px] text-[var(--text-muted)] tabular-nums">
                  {insp.totalRows.toLocaleString()} 行 × {insp.totalCols} 列
                </div>
              )}
            </div>
          </div>

          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              disabled={isLoading}
              onClick={() => void pickForSlot(slot)}
              className="inline-flex items-center gap-1 h-8 px-2.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] lg:bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)] text-[12px] font-medium shrink-0 disabled:opacity-50 cursor-pointer"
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

        {/* Loaded file inline Sheet & Header controls */}
        {data && insp && (
          <div className="flex flex-wrap items-center gap-1.5 pt-1 border-t border-[var(--border-subtle)]/70">
            <SheetSelectorPopover
              compact
              allowMultiSelect
              showIncludeSheetColOption
              disabled={isLoading}
              sheets={insp.sheets}
              activeSheet={insp.activeSheet}
              selectedSheets={data.options.selectedSheets}
              includeSheetCol={data.options.includeSheetCol}
              onChange={(patch) => void updateSlotOptions(slot, patch)}
            />
            <HeaderAdjustPopover
              compact
              disabled={isLoading}
              options={data.options}
              detectedHeaderRow={insp.headerRowIndex}
              detectedHeaderCount={insp.headerRowCount}
              headerNotice={insp.headerNotice}
              rawRows={data.preview.rawRows}
              rawRowCount={data.preview.rawRowCount}
              isDelimited={isDelimitedFormat(insp.format)}
              detectedEncoding={insp.detectedEncoding}
              detectedDelimiter={insp.detectedDelimiter}
              onChange={(patch) => void updateSlotOptions(slot, patch)}
            />
          </div>
        )}

        {/* Quick same-workbook cross-sheet button in secondary slot */}
        {slot === "secondary" && canQuickLoadSameWorkbook && (
          <div className="pt-1 border-t border-[var(--border-subtle)]/70">
            <button
              type="button"
              disabled={isLoading}
              onClick={() => void loadOtherSheetFromMain()}
              className="inline-flex items-center gap-1.5 h-7 px-2.5 rounded-md border border-indigo-500/35 bg-[var(--accent-soft)] text-indigo-600 dark:text-indigo-400 hover:border-indigo-500/60 text-[11.5px] font-medium disabled:opacity-50 cursor-pointer transition-colors"
            >
              <Layers className="w-3.5 h-3.5 shrink-0" />
              <span>核对主表其他工作表</span>
            </button>
          </div>
        )}
      </div>
    );
  });

  const handleAddExtraKeyPair = () => {
    const unusedMain =
      mainCols.find(
        (c) => c.name !== effMainKey && !extraKeyPairs.some((p) => p.main === c.name)
      )?.name ?? mainCols[0]?.name ?? "";
    const unusedSec =
      secCols.find(
        (c) => c.name !== effSecKey && !extraKeyPairs.some((p) => p.sec === c.name)
      )?.name ?? secCols[0]?.name ?? "";
    setExtraKeyPairs((prev) => [
      ...prev,
      { id: `key_${Date.now()}_${prev.length}`, main: unusedMain, sec: unusedSec },
    ]);
  };

  const activeSourceFile =
    effectiveView === "main" ? mainFile : effectiveView === "secondary" ? secFile : null;

  const activeSourceCols = activeSourceFile?.preview.columns ?? [];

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
        {/* Left: OutputPreviewBanner + Stats Dashboard / Preview Tables */}
        <div
          className={`flex-1 min-w-0 min-h-0 h-full lg:border-r border-[var(--border-subtle)] bg-[var(--bg-canvas)] ${
            mobileTab === "result" ? "flex flex-col" : "hidden lg:flex lg:flex-col"
          }`}
        >
          <OutputPreviewBanner
            tabs={viewTabs}
            activeTab={effectiveView}
            onSelectTab={(id) => setPreviewView(id as PreviewView)}
            loading={previewing || slotLoading.main || slotLoading.secondary}
            outputFileName={
              effectiveView === "output" && summary
                ? summary.outputFileName ?? `${outputName.trim() || "双表核对报告"}.xlsx`
                : null
            }
            summaryText={
              effectiveView === "output" && summary
                ? `共 ${outputSheetNames.length} 个工作表 · 已匹配 ${summary.matchedCount.toLocaleString()} / ${summary.mainRows.toLocaleString()}`
                : null
            }
            items={effectiveView === "output" && summary ? manifestItems : undefined}
            activeItemId={effectiveOutputSheet}
            onSelectItem={(id) => setOutputSheetId(id as OutputSheetId)}
            rightSlot={
              mainFile && secFile ? (
                <button
                  type="button"
                  disabled={previewing || !effMainKey || !effSecKey}
                  onClick={() => void runPreview(false)}
                  title="刷新核对预演"
                  className="inline-flex items-center gap-1 h-7 px-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] hover:bg-[var(--bg-hover)] text-[11.5px] font-medium text-[var(--text-secondary)] disabled:opacity-40 cursor-pointer"
                >
                  <RefreshCw
                    className={`w-3 h-3 ${previewing ? "animate-spin" : ""}`}
                  />
                  <span className="hidden sm:inline">刷新预览</span>
                </button>
              ) : undefined
            }
          />

          {/* View Content */}
          {effectiveView === "output" ? (
            !summary ? (
              <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain">
                <div className="min-h-full flex flex-col items-center justify-center p-8 text-center">
                  <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-xl bg-[var(--bg-subtle)] text-indigo-500">
                    <GitCompare className="w-5 h-5" />
                  </div>
                  <h3 className="text-[14px] font-semibold mb-1">
                    {mainFile && secFile
                      ? previewing
                        ? "正在自动预演核对结果…"
                        : "文件已就绪，点击「立即预演核对」查看统计看板"
                      : "请先分别导入主表和副表"}
                  </h3>
                  <p className="text-[12.5px] text-[var(--text-muted)] max-w-md">
                    支持跨格式核对（例如主表 Excel 清单核对副表 GB18030 CSV 流水），也支持同工作簿跨工作表核对，一键输出匹配状态、金额差异与未匹配清单。
                  </p>
                  {mainFile && secFile && (
                    <button
                      type="button"
                      disabled={previewing || !effMainKey || !effSecKey}
                      onClick={() => void runPreview(false)}
                      className="mt-4 inline-flex items-center gap-1.5 h-9 px-4 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-[13px] font-medium disabled:opacity-50 cursor-pointer"
                    >
                      <RefreshCw
                        className={`w-3.5 h-3.5 ${previewing ? "animate-spin" : ""}`}
                      />
                      <span>立即预演核对</span>
                    </button>
                  )}
                </div>
              </div>
            ) : effectiveOutputSheet === "overview" ? (
              <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain p-4 space-y-4">
                {/* 4 Visual Stat Cards */}
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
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
                  ).map((card) => {
                    const included = manifestItems.some((item) => item.id === card.id);
                    return (
                      <button
                        key={card.id}
                        type="button"
                        onClick={() => {
                          if (included) {
                            setOutputSheetId(card.id);
                          } else {
                            onNotify(
                              card.id === "diff" && !enableAmountCompare
                                ? "启用「金额 / 数值差异核对」后可查看差异明细表"
                                : `当前已取消导出「${card.label}」工作表`
                            );
                          }
                        }}
                        className={`p-3 rounded-xl border text-left transition-all cursor-pointer ${
                          included
                            ? "border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-indigo-500/50 hover:bg-[var(--accent-soft)]/40"
                            : "border-[var(--border-subtle)]/70 bg-[var(--bg-subtle)]/50 opacity-75 hover:opacity-100"
                        }`}
                      >
                        <div className="flex items-center justify-between gap-1 text-[11px] text-[var(--text-muted)]">
                          <span>{card.label}</span>
                          {!included && (
                            <span className="text-[10px] px-1 py-0.5 rounded bg-[var(--bg-subtle)]">
                              未导出
                            </span>
                          )}
                        </div>
                        <div
                          className={`text-[20px] font-semibold tabular-nums mt-1 ${card.color}`}
                        >
                          {card.count.toLocaleString()}
                        </div>
                      </button>
                    );
                  })}
                </div>

                {/* Actual 2-column 核对总览 Table */}
                <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden">
                  <div className="px-3.5 py-2 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)]/60 flex items-center justify-between text-[12px]">
                    <span className="font-semibold text-[var(--text-secondary)]">
                      核对总览表（导出 Sheet 1）
                    </span>
                    <span className="text-[11px] text-[var(--text-muted)] tabular-nums">
                      共 {overviewRows.length} 项统计
                    </span>
                  </div>
                  <table className="w-full border-collapse text-[12.5px]">
                    <thead>
                      <tr className="border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-secondary)] text-[11.5px]">
                        <th className="py-2 px-3.5 text-left font-medium">统计项</th>
                        <th className="py-2 px-3.5 text-right font-medium w-36">数量</th>
                      </tr>
                    </thead>
                    <tbody>
                      {overviewRows.map((row, idx) => (
                        <tr
                          key={`${row[0] ?? idx}-${idx}`}
                          className="border-b last:border-b-0 border-[var(--border-subtle)]/70 hover:bg-[var(--bg-hover)]/50 transition-colors"
                        >
                          <td className="py-2 px-3.5 text-[var(--text-primary)]">
                            {row[0] ?? ""}
                          </td>
                          <td className="py-2 px-3.5 text-right font-medium tabular-nums text-[var(--text-primary)]">
                            {Number.isFinite(Number(row[1]))
                              ? Number(row[1]).toLocaleString()
                              : row[1] ?? ""}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </section>
              </div>
            ) : (
              activeDetailTable && (
                <div className="flex-1 min-h-0 flex flex-col">
                  <DataPreviewTable
                    columns={activeDetailCols}
                    rows={activeDetailTable.rows}
                    totalRows={activeDetailTable.totalRows}
                    truncated={activeDetailTable.totalRows > activeDetailTable.rows.length}
                    emptyText={overviewEmptyText(effectiveOutputSheet)}
                  />
                </div>
              )
            )
          ) : activeSourceFile ? (
            <div className="flex-1 min-h-0 flex flex-col">
              <DataPreviewTable
                columns={activeSourceCols}
                rows={activeSourceFile.preview.rows}
                totalRows={activeSourceFile.preview.inspection.totalRows}
                truncated={activeSourceFile.preview.truncated}
                selectedColumn={effectiveView === "main" ? effMainKey : effSecKey}
                onSelectColumn={(colName) => {
                  if (effectiveView === "main") {
                    setMainKey(colName);
                    onNotify(`已将「${colName}」设为主表匹配键`);
                  } else {
                    setSecKey(colName);
                    onNotify(`已将「${colName}」设为副表匹配键`);
                  }
                }}
                onSetHeaderRow={(idx) => {
                  const insp = activeSourceFile.preview.inspection;
                  const nextRow =
                    insp.headerRowIndex +
                    (insp.hasHeader ? insp.headerRowCount : 0) +
                    idx;
                  void updateSlotOptions(effectiveView, {
                    hasHeader: true,
                    headerRowIndex: nextRow,
                    headerRowCount: 1,
                  });
                  onNotify(
                    `已将${effectiveView === "main" ? "主表" : "副表"}第 ${
                      nextRow + 1
                    } 行设为表头`
                  );
                }}
              />
            </div>
          ) : (
            <div className="flex-1 min-h-0 flex items-center justify-center p-8 text-[12.5px] text-[var(--text-muted)]">
              请先加载{effectiveView === "main" ? "主表" : "副表"}文件
            </div>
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

          {/* Match Keys Section */}
          <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[12px] font-semibold text-[var(--text-secondary)]">
                匹配键配置（VLOOKUP 主键）
              </span>
              {mainCols.length > 0 && secCols.length > 0 && (
                <button
                  type="button"
                  onClick={handleAddExtraKeyPair}
                  className="inline-flex items-center gap-0.5 text-[11px] font-medium text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
                >
                  <Plus className="w-3 h-3" />
                  <span>添加联合匹配键</span>
                </button>
              )}
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <label className="text-[11.5px] text-[var(--text-muted)]">
                  主表匹配列
                </label>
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
                <label className="text-[11.5px] text-[var(--text-muted)]">
                  副表匹配列
                </label>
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

            {/* Extra Composite Key Pairs */}
            {extraKeyPairs.length > 0 && (
              <div className="space-y-1.5 pt-1 border-t border-[var(--border-subtle)]/70">
                <div className="text-[11px] text-[var(--text-muted)]">
                  附加联合匹配键（同时满足全部键才视为匹配）
                </div>
                {extraKeyPairs.map((pair) => (
                  <div key={pair.id} className="flex items-center gap-1.5">
                    <select
                      value={
                        mainCols.some((c) => c.name === pair.main)
                          ? pair.main
                          : mainCols[0]?.name ?? ""
                      }
                      onChange={(e) =>
                        setExtraKeyPairs((prev) =>
                          prev.map((p) =>
                            p.id === pair.id ? { ...p, main: e.target.value } : p
                          )
                        )
                      }
                      className="flex-1 min-w-0 h-7 px-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[11.5px]"
                    >
                      {mainCols.map((c) => (
                        <option
                          key={c.index}
                          value={c.name}
                          className="bg-[var(--bg-surface)]"
                        >
                          {c.name}
                        </option>
                      ))}
                    </select>
                    <span className="text-[11px] text-[var(--text-muted)] shrink-0">
                      ↔
                    </span>
                    <select
                      value={
                        secCols.some((c) => c.name === pair.sec)
                          ? pair.sec
                          : secCols[0]?.name ?? ""
                      }
                      onChange={(e) =>
                        setExtraKeyPairs((prev) =>
                          prev.map((p) =>
                            p.id === pair.id ? { ...p, sec: e.target.value } : p
                          )
                        )
                      }
                      className="flex-1 min-w-0 h-7 px-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[11.5px]"
                    >
                      {secCols.map((c) => (
                        <option
                          key={c.index}
                          value={c.name}
                          className="bg-[var(--bg-surface)]"
                        >
                          {c.name}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      onClick={() =>
                        setExtraKeyPairs((prev) =>
                          prev.filter((p) => p.id !== pair.id)
                        )
                      }
                      title="移除此联合键"
                      aria-label="移除此联合键"
                      className="inline-flex items-center justify-center w-7 h-7 rounded-md border border-[var(--border-subtle)] text-[var(--text-muted)] hover:text-rose-500 hover:border-rose-500/30 hover:bg-rose-500/10 shrink-0 cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}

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

          {/* Optional Main Pre-Filter */}
          <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 space-y-2.5">
            <label className="flex items-center gap-2 text-[12px] font-semibold text-[var(--text-secondary)] cursor-pointer">
              <input
                type="checkbox"
                checked={enableMainFilter}
                onChange={(e) => setEnableMainFilter(e.target.checked)}
                className="accent-indigo-600"
              />
              <span>主表前置筛选（如仅核对指定部门/批次）</span>
            </label>
            {enableMainFilter && (
              <div className="grid grid-cols-2 gap-2">
                <select
                  value={effMainFilterCol}
                  onChange={(e) => setMainFilterCol(e.target.value)}
                  className="h-8 px-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[12px]"
                >
                  {mainCols.map((c) => (
                    <option key={c.index} value={c.name} className="bg-[var(--bg-surface)]">
                      {c.name}
                    </option>
                  ))}
                </select>
                <input
                  type="text"
                  placeholder="等于值…"
                  value={mainFilterVal}
                  onChange={(e) => setMainFilterVal(e.target.value)}
                  className="h-8 px-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[12px]"
                />
              </div>
            )}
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
                  value={effSecFilterCol}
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

          {/* Output Sheet Inclusion Toggles */}
          <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 space-y-2">
            <div className="text-[12px] font-semibold text-[var(--text-secondary)]">
              导出报告包含的工作表
            </div>
            <div className="grid grid-cols-2 gap-2 text-[12px] text-[var(--text-secondary)]">
              <label className="inline-flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={includeMatchedSheet}
                  onChange={(e) => setIncludeMatchedSheet(e.target.checked)}
                  className="accent-indigo-600"
                />
                <span>关联核对结果</span>
              </label>
              <label
                className={`inline-flex items-center gap-1.5 ${
                  enableAmountCompare ? "cursor-pointer" : "opacity-55 cursor-not-allowed"
                }`}
                title={
                  enableAmountCompare
                    ? "包含金额差异异常工作表"
                    : "需先开启「金额 / 数值差异核对」"
                }
              >
                <input
                  type="checkbox"
                  checked={includeDiffSheet}
                  disabled={!enableAmountCompare}
                  onChange={(e) => setIncludeDiffSheet(e.target.checked)}
                  className="accent-indigo-600"
                />
                <span>金额差异异常</span>
              </label>
              <label className="inline-flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={includeOnlyMainSheet}
                  onChange={(e) => setIncludeOnlyMainSheet(e.target.checked)}
                  className="accent-indigo-600"
                />
                <span>仅主表存在</span>
              </label>
              <label className="inline-flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={includeOnlySecondarySheet}
                  onChange={(e) => setIncludeOnlySecondarySheet(e.target.checked)}
                  className="accent-indigo-600"
                />
                <span>仅副表存在</span>
              </label>
            </div>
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
              disabled={!mainFile || !secFile || !effMainKey || !effSecKey || previewing}
              onClick={() => void runPreview(false)}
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
            extraKeyPairs: extraKeyPairs.map(({ main, sec }) => ({ main, sec })),
            trimKeys,
            ignoreCase,
            enableAmountCompare,
            mainAmtCol: effMainAmt,
            secAmtCol: effSecAmt,
            tolerance,
            addStatusCol,
            appendCols,
            includeMatchedSheet,
            includeDiffSheet,
            includeOnlyMainSheet,
            includeOnlySecondarySheet,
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
