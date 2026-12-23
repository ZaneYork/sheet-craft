import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  Plus,
  SlidersHorizontal,
  Table2,
  Trash2,
} from "lucide-react";
import type {
  CaseMode,
  CleanConfig,
  CleanPreviewResult,
  CleanStep,
  ColumnMeta,
  DedupMode,
  FilterOp,
  InputOptions,
  LoadedFileState,
  MaskPreset,
  OutputFormat,
  PlatformInfo,
  ProgressUpdate,
  TaskResult,
  TextEncoding,
} from "@/types/sheet";
import {
  cancelTask,
  executeClean,
  formatDelimiterLabel,
  isTauriRuntime,
  listenTaskProgress,
  previewClean,
} from "@/lib/tauri";
import { FileDropZone } from "@/components/FileDropZone";
import { FileContextBar } from "@/components/FileContextBar";
import { OutputPreviewBanner } from "@/components/OutputPreviewBanner";
import { DataPreviewTable } from "@/components/DataPreviewTable";
import { ExecutionFooter } from "@/components/ExecutionFooter";

interface StepItem {
  id: string;
  enabled: boolean;
  step: CleanStep;
}

interface CleanWorkspaceProps {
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

const STEP_LABELS: Record<CleanStep["type"], string> = {
  trim_whitespace: "去首尾空格",
  drop_empty_rows: "删空行",
  select_columns: "列裁剪",
  rename_column: "重命名列",
  add_seq_column: "加序号列",
  filter_rows: "条件筛选行",
  deduplicate: "去重 / 查重",
  mask_sensitive: "敏感信息脱敏",
  replace_text: "查找替换",
  change_case: "大小写转换",
};

export const CleanWorkspace: React.FC<CleanWorkspaceProps> = ({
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
  const [steps, setSteps] = useState<StepItem[]>([]);
  const [previewMode, setPreviewMode] = useState<"output" | "source">("source");
  const [outputFormat, setOutputFormat] = useState<OutputFormat>("xlsx");
  const [csvEncoding, setCsvEncoding] = useState<TextEncoding>("UTF-8-BOM");
  const [csvDelimiter, setCsvDelimiter] = useState<string>(",");
  const [outputName, setOutputName] = useState<string>("清洗结果");
  const [outputDir, setOutputDir] = useState<string | null>(null);

  const [cleanPreview, setCleanPreview] = useState<CleanPreviewResult | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<ProgressUpdate | null>(null);
  const [result, setResult] = useState<TaskResult | null>(null);
  const activeTaskIdRef = useRef<string | null>(null);

  const columns = file?.preview.columns ?? [];
  const firstCol = columns[0]?.name ?? "";
  const idCol =
    columns.find((c) => c.inferredType === "id_like")?.name ?? firstCol;

  useEffect(() => {
    if (!appliedPreset) return;
    if (Array.isArray(appliedPreset.steps)) {
      const restored: StepItem[] = (appliedPreset.steps as CleanStep[]).map((step, i) => ({
        id: `preset_step_${Date.now()}_${i}`,
        enabled: true,
        step,
      }));
      setSteps(restored);
      if (restored.length > 0) setPreviewMode("output");
    }
    if (appliedPreset.outputFormat === "xlsx" || appliedPreset.outputFormat === "csv" || appliedPreset.outputFormat === "txt") {
      setOutputFormat(appliedPreset.outputFormat);
    }
    if (typeof appliedPreset.csvEncoding === "string") {
      setCsvEncoding(appliedPreset.csvEncoding as TextEncoding);
    }
    if (typeof appliedPreset.csvDelimiter === "string") {
      setCsvDelimiter(appliedPreset.csvDelimiter);
    }
  }, [appliedPreset]);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    listenTaskProgress((u) => {
      if (u.taskId === activeTaskIdRef.current) setProgress(u);
    }).then((fn) => {
      unlisten = fn;
    });
    return () => unlisten?.();
  }, []);

  const activeSteps = useMemo(
    () => steps.filter((s) => s.enabled).map((s) => s.step),
    [steps]
  );

  useEffect(() => {
    setResult(null);
  }, [file?.path]);

  // Real-time Rust preview whenever active steps change! (cancellation-guarded)
  useEffect(() => {
    if (!file || activeSteps.length === 0 || !isTauriRuntime()) {
      setCleanPreview(null);
      setPreviewLoading(false);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      setPreviewLoading(true);
      previewClean({
        path: file.path,
        displayName: file.preview.inspection.fileName,
        inputOptions: file.options,
        steps: activeSteps,
        limit: 150,
      })
        .then((res) => {
          if (cancelled) return;
          setCleanPreview(res);
        })
        .catch((err) => {
          if (cancelled) return;
          onNotify(`预览计算失败：${String(err)}`, true);
        })
        .finally(() => {
          if (!cancelled) setPreviewLoading(false);
        });
    }, 260);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [file, activeSteps, onNotify]);

  const addStep = (kind: CleanStep["type"]) => {
    const id = `step_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    let step: CleanStep;
    switch (kind) {
      case "trim_whitespace":
        step = { type: "trim_whitespace", columns: null };
        break;
      case "drop_empty_rows":
        step = { type: "drop_empty_rows", columns: null };
        break;
      case "add_seq_column":
        step = { type: "add_seq_column", column_name: "序号" };
        break;
      case "rename_column":
        step = { type: "rename_column", from: firstCol, to: firstCol };
        break;
      case "select_columns":
        step = { type: "select_columns", columns: columns.map((c) => c.name) };
        break;
      case "filter_rows":
        step = {
          type: "filter_rows",
          column_name: firstCol,
          op: "contains",
          value: "",
          case_sensitive: false,
        };
        break;
      case "deduplicate":
        step = {
          type: "deduplicate",
          columns: [firstCol],
          mode: "keep_first",
        };
        break;
      case "mask_sensitive":
        step = {
          type: "mask_sensitive",
          column_name: idCol,
          preset: "id_card",
          custom_start: 1,
          custom_end: -4,
        };
        break;
      case "replace_text":
        step = {
          type: "replace_text",
          column_name: null,
          pattern: "",
          replacement: "",
          use_regex: false,
        };
        break;
      case "change_case":
        step = { type: "change_case", column_name: idCol, mode: "upper" };
        break;
    }
    setSteps((prev) => {
      if (prev.length === 0) setPreviewMode("output");
      return [...prev, { id, enabled: true, step }];
    });
  };

  const updateStep = (id: string, nextStep: CleanStep) => {
    setSteps((prev) => prev.map((s) => (s.id === id ? { ...s, step: nextStep } : s)));
  };

  const toggleStep = (id: string) => {
    setSteps((prev) =>
      prev.map((s) => (s.id === id ? { ...s, enabled: !s.enabled } : s))
    );
  };

  const moveStep = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= steps.length) return;
    const next = [...steps];
    [next[index], next[target]] = [next[target], next[index]];
    setSteps(next);
  };

  const removeStep = (id: string) => {
    setSteps((prev) => prev.filter((s) => s.id !== id));
  };

  const previewColumns: ColumnMeta[] = useMemo(() => {
    if (!cleanPreview) return columns;
    return cleanPreview.headers.map((name, index) => ({
      index,
      name,
      inferredType:
        columns.find((c) => c.name === name)?.inferredType ?? "text",
      nonEmptyCount: cleanPreview.rows.length,
      sampleValues: [],
    }));
  }, [cleanPreview, columns]);

  if (!file) {
    return (
      <FileDropZone
        platform={platform}
        isDragging={isDragging}
        loading={loading}
        title="拖入需要清洗、脱敏或查重的表格"
        subtitle="支持积木式组合多个清洗动作，每一步实时刷新预览效果"
        onPickFile={onPickFile}
      />
    );
  }

  const handleExecute = async () => {
    if (!isTauriRuntime()) {
      onNotify("请在 Tauri 应用中执行实际清洗导出", true);
      return;
    }
    if (activeSteps.length === 0) {
      onNotify("请先至少添加一个启用的清洗步骤", true);
      return;
    }
    const taskId = `clean_${Date.now()}`;
    activeTaskIdRef.current = taskId;
    setRunning(true);
    setResult(null);

    const config: CleanConfig = {
      steps: activeSteps,
      outputFormat,
      outputName: outputName.trim() || "清洗结果",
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
    };

    try {
      const res = await executeClean({
        taskId,
        path: file.path,
        displayName: file.preview.inspection.fileName,
        inputOptions: file.options,
        config,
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

  return (
    <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
      <FileContextBar
        inspection={file.preview.inspection}
        options={file.options}
        loading={loading}
        rawRows={file.preview.rawRows}
        rawRowCount={file.preview.rawRowCount}
        onChangeOptions={onChangeInputOptions}
        onReplaceFile={onPickFile}
        onClearFile={onClearFile}
      />

      {/* Mobile Tab Switcher */}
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
          <span>实时预览</span>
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
          <span>清洗步骤 ({activeSteps.length})</span>
        </button>
      </div>

      <div className="flex-1 flex flex-col lg:flex-row min-h-0 overflow-hidden">
        {/* Left: Live Transformed Preview */}
        <div
          className={`flex-1 min-w-0 min-h-0 h-full lg:border-r border-[var(--border-subtle)] ${
            mobileTab === "preview" ? "flex flex-col" : "hidden lg:flex lg:flex-col"
          }`}
        >
          <OutputPreviewBanner
            tabs={[
              {
                id: "output",
                label: "清洗输出预览",
                badge: cleanPreview
                  ? cleanPreview.resultRows
                  : file.preview.inspection.totalRows,
              },
              {
                id: "source",
                label: "源表数据",
                badge: file.preview.inspection.totalRows,
              },
            ]}
            activeTab={previewMode}
            onSelectTab={(id) => setPreviewMode(id as "output" | "source")}
            loading={previewMode === "output" && previewLoading}
            outputFileName={
              previewMode === "output"
                ? `${outputName.trim() || "清洗结果"}.${outputFormat}`
                : null
            }
            summaryText={
              previewMode === "output"
                ? cleanPreview
                  ? (() => {
                      const delta =
                        cleanPreview.resultRows - cleanPreview.originalRows;
                      const deltaText =
                        delta === 0
                          ? "行数不变"
                          : delta > 0
                            ? `+${delta.toLocaleString()} 行`
                            : `${delta.toLocaleString()} 行`;
                      return `原始 ${cleanPreview.originalRows.toLocaleString()} 行 → 输出 ${cleanPreview.resultRows.toLocaleString()} 行（${deltaText}）· ${columns.length} 列 → ${cleanPreview.headers.length} 列`;
                    })()
                  : "尚未添加清洗步骤，当前按原表结构预览"
                : null
            }
            badges={
              previewMode === "output"
                ? [
                    `.${outputFormat}`,
                    ...(outputFormat !== "xlsx"
                      ? [csvEncoding, formatDelimiterLabel(csvDelimiter)]
                      : []),
                    ...(activeSteps.length > 0
                      ? [`已应用 ${activeSteps.length} 步`]
                      : []),
                  ]
                : undefined
            }
          />
          {previewMode === "output" ? (
            <DataPreviewTable
              columns={previewColumns}
              rows={cleanPreview ? cleanPreview.rows : file.preview.rows}
              totalRows={
                cleanPreview
                  ? cleanPreview.resultRows
                  : file.preview.inspection.totalRows
              }
              truncated={
                cleanPreview ? cleanPreview.truncated : file.preview.truncated
              }
              emptyText="当前清洗条件过滤后无剩余数据行"
            />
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

        {/* Right: Composable Step Stack */}
        <div
          className={`flex-1 lg:flex-none w-full lg:w-[410px] xl:w-[440px] min-h-0 h-full overflow-y-auto overscroll-contain bg-[var(--bg-canvas)] p-4 pb-8 space-y-4 ${
            mobileTab === "config" ? "block" : "hidden lg:block"
          }`}
        >
          {/* Quick Add Chips */}
          <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 space-y-2.5">
            <div className="text-[12px] font-semibold text-[var(--text-secondary)]">
              添加清洗步骤（按顺序执行，实时生效）
            </div>
            <div className="flex flex-wrap gap-1.5">
              {(
                [
                  "trim_whitespace",
                  "drop_empty_rows",
                  "mask_sensitive",
                  "deduplicate",
                  "filter_rows",
                  "replace_text",
                  "change_case",
                  "select_columns",
                  "rename_column",
                  "add_seq_column",
                ] as const
              ).map((kind) => (
                <button
                  key={kind}
                  type="button"
                  onClick={() => addStep(kind)}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] hover:border-indigo-500/50 hover:bg-[var(--accent-soft)] text-[12px] font-medium text-[var(--text-secondary)] hover:text-indigo-600 dark:hover:text-indigo-400 transition-colors cursor-pointer"
                >
                  <Plus className="w-3 h-3" />
                  <span>{STEP_LABELS[kind]}</span>
                </button>
              ))}
            </div>
          </section>

          {/* Active Pipeline Steps */}
          <div className="space-y-2.5">
            {steps.length === 0 ? (
              <div className="rounded-xl border border-dashed border-[var(--border-strong)] p-6 text-center text-[12.5px] text-[var(--text-muted)]">
                点击上方按钮组合清洗步骤，例如：
                <br />
                「去首尾空格」→「敏感信息脱敏」→「按指定列去重 / 查重」
              </div>
            ) : (
              steps.map((item, idx) => {
                const st = item.step;
                return (
                  <div
                    key={item.id}
                    className={`rounded-xl border bg-[var(--bg-surface)] p-3 space-y-2.5 transition-opacity ${
                      item.enabled
                        ? "border-[var(--border-subtle)]"
                        : "border-[var(--border-subtle)]/50 opacity-55"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <label className="inline-flex items-center gap-2 text-[12.5px] font-semibold cursor-pointer">
                        <input
                          type="checkbox"
                          checked={item.enabled}
                          onChange={() => toggleStep(item.id)}
                          className="accent-indigo-600"
                        />
                        <span className="tabular-nums text-[var(--text-muted)]">
                          {idx + 1}.
                        </span>
                        <span>{STEP_LABELS[st.type]}</span>
                      </label>
                      <div className="flex items-center gap-0.5">
                        <button
                          type="button"
                          disabled={idx === 0}
                          onClick={() => moveStep(idx, -1)}
                          className="p-1 rounded text-[var(--text-muted)] hover:bg-[var(--bg-hover)] disabled:opacity-30 cursor-pointer"
                        >
                          <ArrowUp className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          disabled={idx === steps.length - 1}
                          onClick={() => moveStep(idx, 1)}
                          className="p-1 rounded text-[var(--text-muted)] hover:bg-[var(--bg-hover)] disabled:opacity-30 cursor-pointer"
                        >
                          <ArrowDown className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => removeStep(item.id)}
                          className="p-1 rounded text-[var(--text-muted)] hover:text-rose-500 hover:bg-rose-500/10 cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>

                    {/* Step-specific inline editor */}
                    {st.type === "mask_sensitive" && (
                      <div className="grid grid-cols-2 gap-2">
                        <select
                          value={st.column_name}
                          onChange={(e) =>
                            updateStep(item.id, { ...st, column_name: e.target.value })
                          }
                          className="h-8 px-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[12px]"
                        >
                          {columns.map((c) => (
                            <option key={c.index} value={c.name} className="bg-[var(--bg-surface)]">
                              {c.name}
                            </option>
                          ))}
                        </select>
                        <select
                          value={st.preset}
                          onChange={(e) =>
                            updateStep(item.id, {
                              ...st,
                              preset: e.target.value as MaskPreset,
                            })
                          }
                          className="h-8 px-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[12px]"
                        >
                          <option value="id_card" className="bg-[var(--bg-surface)]">身份证（留首1尾4）</option>
                          <option value="phone" className="bg-[var(--bg-surface)]">手机号（中间4位*）</option>
                          <option value="name" className="bg-[var(--bg-surface)]">姓名（仅留姓氏）</option>
                          <option value="bank_card" className="bg-[var(--bg-surface)]">银行卡（留首4尾4）</option>
                          <option value="email" className="bg-[var(--bg-surface)]">邮箱脱敏</option>
                        </select>
                      </div>
                    )}

                    {st.type === "deduplicate" && (
                      <div className="grid grid-cols-2 gap-2">
                        <select
                          value={st.columns[0] ?? firstCol}
                          onChange={(e) =>
                            updateStep(item.id, { ...st, columns: [e.target.value] })
                          }
                          className="h-8 px-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[12px]"
                        >
                          {columns.map((c) => (
                            <option key={c.index} value={c.name} className="bg-[var(--bg-surface)]">
                              依据：{c.name}
                            </option>
                          ))}
                        </select>
                        <select
                          value={st.mode}
                          onChange={(e) =>
                            updateStep(item.id, { ...st, mode: e.target.value as DedupMode })
                          }
                          className="h-8 px-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[12px]"
                        >
                          <option value="keep_first" className="bg-[var(--bg-surface)]">去重（保留首条）</option>
                          <option value="keep_last" className="bg-[var(--bg-surface)]">去重（保留末条）</option>
                          <option value="only_duplicates" className="bg-[var(--bg-surface)]">仅提取重复记录</option>
                        </select>
                      </div>
                    )}

                    {st.type === "filter_rows" && (
                      <div className="space-y-1.5">
                        <div className="grid grid-cols-2 gap-2">
                          <select
                            value={st.column_name}
                            onChange={(e) =>
                              updateStep(item.id, { ...st, column_name: e.target.value })
                            }
                            className="h-8 px-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[12px]"
                          >
                            {columns.map((c) => (
                              <option key={c.index} value={c.name} className="bg-[var(--bg-surface)]">
                                {c.name}
                              </option>
                            ))}
                          </select>
                          <select
                            value={st.op}
                            onChange={(e) =>
                              updateStep(item.id, { ...st, op: e.target.value as FilterOp })
                            }
                            className="h-8 px-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[12px]"
                          >
                            <option value="contains" className="bg-[var(--bg-surface)]">包含</option>
                            <option value="not_contains" className="bg-[var(--bg-surface)]">不包含</option>
                            <option value="equals" className="bg-[var(--bg-surface)]">等于</option>
                            <option value="not_equals" className="bg-[var(--bg-surface)]">不等于</option>
                            <option value="not_empty" className="bg-[var(--bg-surface)]">非空</option>
                            <option value="is_empty" className="bg-[var(--bg-surface)]">为空</option>
                            <option value="greater_than" className="bg-[var(--bg-surface)]">数值大于</option>
                            <option value="less_than" className="bg-[var(--bg-surface)]">数值小于</option>
                            <option value="regex" className="bg-[var(--bg-surface)]">正则匹配</option>
                          </select>
                        </div>
                        {st.op !== "is_empty" && st.op !== "not_empty" && (
                          <input
                            type="text"
                            placeholder="匹配值…"
                            value={st.value}
                            onChange={(e) =>
                              updateStep(item.id, { ...st, value: e.target.value })
                            }
                            className="w-full h-8 px-2.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[12px]"
                          />
                        )}
                      </div>
                    )}

                    {st.type === "replace_text" && (
                      <div className="space-y-1.5">
                        <div className="grid grid-cols-2 gap-2">
                          <select
                            value={st.column_name ?? ""}
                            onChange={(e) =>
                              updateStep(item.id, {
                                ...st,
                                column_name: e.target.value || null,
                              })
                            }
                            className="h-8 px-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[12px]"
                          >
                            <option value="" className="bg-[var(--bg-surface)]">全部列</option>
                            {columns.map((c) => (
                              <option key={c.index} value={c.name} className="bg-[var(--bg-surface)]">
                                {c.name}
                              </option>
                            ))}
                          </select>
                          <label className="inline-flex items-center gap-1.5 text-[12px] text-[var(--text-secondary)]">
                            <input
                              type="checkbox"
                              checked={Boolean(st.use_regex)}
                              onChange={(e) =>
                                updateStep(item.id, { ...st, use_regex: e.target.checked })
                              }
                              className="accent-indigo-600"
                            />
                            <span>使用正则</span>
                          </label>
                        </div>
                        <div className="grid grid-cols-2 gap-2">
                          <input
                            type="text"
                            placeholder="查找内容"
                            value={st.pattern}
                            onChange={(e) =>
                              updateStep(item.id, { ...st, pattern: e.target.value })
                            }
                            className="h-8 px-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[12px]"
                          />
                          <input
                            type="text"
                            placeholder="替换为"
                            value={st.replacement}
                            onChange={(e) =>
                              updateStep(item.id, { ...st, replacement: e.target.value })
                            }
                            className="h-8 px-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[12px]"
                          />
                        </div>
                      </div>
                    )}

                    {st.type === "change_case" && (
                      <div className="grid grid-cols-2 gap-2">
                        <select
                          value={st.column_name}
                          onChange={(e) =>
                            updateStep(item.id, { ...st, column_name: e.target.value })
                          }
                          className="h-8 px-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[12px]"
                        >
                          {columns.map((c) => (
                            <option key={c.index} value={c.name} className="bg-[var(--bg-surface)]">
                              {c.name}
                            </option>
                          ))}
                        </select>
                        <select
                          value={st.mode}
                          onChange={(e) =>
                            updateStep(item.id, { ...st, mode: e.target.value as CaseMode })
                          }
                          className="h-8 px-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[12px]"
                        >
                          <option value="upper" className="bg-[var(--bg-surface)]">全部转大写 (x→X)</option>
                          <option value="lower" className="bg-[var(--bg-surface)]">全部转小写</option>
                        </select>
                      </div>
                    )}

                    {st.type === "rename_column" && (
                      <div className="grid grid-cols-2 gap-2">
                        <select
                          value={st.from}
                          onChange={(e) =>
                            updateStep(item.id, { ...st, from: e.target.value })
                          }
                          className="h-8 px-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[12px]"
                        >
                          {columns.map((c) => (
                            <option key={c.index} value={c.name} className="bg-[var(--bg-surface)]">
                              {c.name}
                            </option>
                          ))}
                        </select>
                        <input
                          type="text"
                          placeholder="新列名"
                          value={st.to}
                          onChange={(e) =>
                            updateStep(item.id, { ...st, to: e.target.value })
                          }
                          className="h-8 px-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[12px]"
                        />
                      </div>
                    )}

                    {st.type === "select_columns" && (
                      <div className="flex flex-wrap gap-1.5">
                        {columns.map((c) => {
                          const checked = st.columns.includes(c.name);
                          return (
                            <button
                              key={c.index}
                              type="button"
                              onClick={() => {
                                const nextCols = checked
                                  ? st.columns.filter((x) => x !== c.name)
                                  : [...st.columns, c.name];
                                if (nextCols.length > 0) {
                                  updateStep(item.id, { ...st, columns: nextCols });
                                }
                              }}
                              className={`px-2 py-0.5 rounded-md text-[11.5px] border transition-colors cursor-pointer ${
                                checked
                                  ? "border-indigo-500/60 bg-[var(--accent-soft)] text-indigo-600 dark:text-indigo-400"
                                  : "border-[var(--border-subtle)] text-[var(--text-muted)] line-through"
                              }`}
                            >
                              {c.name}
                            </button>
                          );
                        })}
                      </div>
                    )}

                    {st.type === "add_seq_column" && (
                      <input
                        type="text"
                        value={st.column_name}
                        onChange={(e) =>
                          updateStep(item.id, { ...st, column_name: e.target.value })
                        }
                        placeholder="序号列名"
                        className="w-full h-8 px-2.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[12px]"
                      />
                    )}

                    {(st.type === "trim_whitespace" || st.type === "drop_empty_rows") && (
                      <div className="text-[11.5px] text-[var(--text-muted)]">
                        作用于全表所有列（自动去除空白单元格 / 全空行）
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>

          {/* Output Settings */}
          <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 space-y-2.5">
            <div className="text-[12px] font-semibold text-[var(--text-secondary)]">
              导出设置
            </div>
            <div className="grid grid-cols-3 gap-2">
              <input
                type="text"
                value={outputName}
                onChange={(e) => setOutputName(e.target.value)}
                placeholder="输出文件名"
                className="col-span-2 h-8 px-2.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[12.5px]"
              />
              <select
                value={outputFormat}
                onChange={(e) => setOutputFormat(e.target.value as OutputFormat)}
                className="h-8 px-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[12px]"
              >
                <option value="xlsx" className="bg-[var(--bg-surface)]">.xlsx</option>
                <option value="csv" className="bg-[var(--bg-surface)]">.csv</option>
                <option value="txt" className="bg-[var(--bg-surface)]">.txt</option>
              </select>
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
                  <option value={"\t"} className="bg-[var(--bg-surface)]">分隔符：Tab</option>
                  <option value=";" className="bg-[var(--bg-surface)]">分隔符：分号 (;)</option>
                </select>
              </div>
            )}
          </section>
        </div>
      </div>

      <ExecutionFooter
        platform={platform}
        actionLabel={`执行清洗 (${activeSteps.length} 步)`}
        disabled={activeSteps.length === 0}
        running={running}
        progress={progress}
        result={result}
        outputDir={outputDir}
        onChangeOutputDir={setOutputDir}
        onSavePreset={() =>
          onSavePreset(`清洗方案 (${activeSteps.length} 步)`, {
            steps: activeSteps,
            outputFormat,
            csvEncoding,
            csvDelimiter,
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
