import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  BarChart3,
  CheckCircle2,
  Plus,
  ShieldAlert,
  SlidersHorizontal,
  Table2,
  Trash2,
} from "lucide-react";
import type {
  AggFunc,
  ColumnMeta,
  InputOptions,
  LoadedFileState,
  OutputFormat,
  PlatformInfo,
  ProgressUpdate,
  SummarizeConfig,
  SummarizePreviewResult,
  TaskResult,
  ValidateConfig,
  ValidatePreviewResult,
  ValidationExportMode,
  ValidationRule,
  ValidationRuleKind,
} from "@/types/sheet";
import {
  cancelTask,
  executeSummarize,
  executeValidate,
  isTauriRuntime,
  listenTaskProgress,
  previewSummarize,
  previewValidate,
} from "@/lib/tauri";
import { FileDropZone } from "@/components/FileDropZone";
import { FileContextBar } from "@/components/FileContextBar";
import { OutputPreviewBanner } from "@/components/OutputPreviewBanner";
import { DataPreviewTable } from "@/components/DataPreviewTable";
import { ExecutionFooter } from "@/components/ExecutionFooter";

interface ValidateWorkspaceProps {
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

export const ValidateWorkspace: React.FC<ValidateWorkspaceProps> = ({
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
  const [mobileTab, setMobileTab] = useState<"config" | "preview">("config");
  const [subMode, setSubMode] = useState<"validate" | "summarize">("validate");
  const [previewMode, setPreviewMode] = useState<"output" | "source">("source");

  // Validate state
  const [rules, setRules] = useState<ValidationRule[]>([]);
  const [exportMode, setExportMode] = useState<ValidationExportMode>("invalid_only");
  const [valPreview, setValPreview] = useState<ValidatePreviewResult | null>(null);
  const [valLoading, setValLoading] = useState(false);

  // Summarize state
  const [groupCol, setGroupCol] = useState<string>("");
  const [pivotCol, setPivotCol] = useState<string>("");
  const [explodeDelim, setExplodeDelim] = useState<string>(",");
  const [valueCol, setValueCol] = useState<string>("");
  const [agg, setAgg] = useState<AggFunc>("count");
  const [addTotalRow, setAddTotalRow] = useState<boolean>(true);
  const [sumPreview, setSumPreview] = useState<SummarizePreviewResult | null>(null);
  const [sumLoading, setSumLoading] = useState(false);

  // Shared export state
  const [outputFormat, setOutputFormat] = useState<OutputFormat>("xlsx");
  const [outputName, setOutputName] = useState<string>("结果导出");
  const [outputDir, setOutputDir] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<ProgressUpdate | null>(null);
  const [result, setResult] = useState<TaskResult | null>(null);
  const activeTaskIdRef = useRef<string | null>(null);

  const columns = file?.preview.columns ?? [];
  const firstCol = columns[0]?.name ?? "";
  const idCol = columns.find((c) => c.inferredType === "id_like")?.name ?? firstCol;
  const effGroupCol =
    groupCol && columns.some((c) => c.name === groupCol)
      ? groupCol
      : (columns.find((c) => c.inferredType === "text")?.name ?? firstCol);

  useEffect(() => {
    if (!appliedPreset) return;
    if (appliedPreset.subMode === "validate" || appliedPreset.subMode === "summarize") {
      setSubMode(appliedPreset.subMode);
      if (appliedPreset.subMode === "summarize") setPreviewMode("output");
    }
    if (Array.isArray(appliedPreset.rules)) {
      const nextRules = appliedPreset.rules as ValidationRule[];
      setRules(nextRules);
      if (nextRules.length > 0) setPreviewMode("output");
    }
    if (
      appliedPreset.exportMode === "invalid_only" ||
      appliedPreset.exportMode === "valid_only" ||
      appliedPreset.exportMode === "all_with_status"
    ) {
      setExportMode(appliedPreset.exportMode);
    }
    if (typeof appliedPreset.groupCol === "string") setGroupCol(appliedPreset.groupCol);
    if (typeof appliedPreset.pivotCol === "string") setPivotCol(appliedPreset.pivotCol);
    if (typeof appliedPreset.explodeDelim === "string") setExplodeDelim(appliedPreset.explodeDelim);
    if (typeof appliedPreset.agg === "string") setAgg(appliedPreset.agg as AggFunc);
    if (typeof appliedPreset.addTotalRow === "boolean") setAddTotalRow(appliedPreset.addTotalRow);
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

  useEffect(() => {
    setResult(null);
  }, [file?.path]);

  // Auto-run validation preview when rules or exportMode change (cancellation-guarded)
  useEffect(() => {
    if (subMode !== "validate" || !file || rules.length === 0 || !isTauriRuntime()) {
      setValPreview(null);
      setValLoading(false);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      setValLoading(true);
      previewValidate({
        path: file.path,
        displayName: file.preview.inspection.fileName,
        inputOptions: file.options,
        rules,
        exportMode,
        limit: 100,
      })
        .then((res) => {
          if (cancelled) return;
          setValPreview(res);
        })
        .catch((err) => {
          if (cancelled) return;
          onNotify(String(err), true);
        })
        .finally(() => {
          if (!cancelled) setValLoading(false);
        });
    }, 240);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [subMode, file, rules, exportMode, onNotify]);

  // Auto-run summarize preview when config changes (cancellation-guarded)
  useEffect(() => {
    if (subMode !== "summarize" || !file || !effGroupCol || !isTauriRuntime()) {
      setSumPreview(null);
      setSumLoading(false);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      setSumLoading(true);
      previewSummarize({
        path: file.path,
        displayName: file.preview.inspection.fileName,
        inputOptions: file.options,
        config: {
          groupByColumn: effGroupCol,
          pivotColumn: pivotCol || null,
          explodeDelimiter: pivotCol && explodeDelim ? explodeDelim : null,
          valueColumn: valueCol || null,
          agg,
          addTotalRow,
          outputFormat,
          outputName: outputName.trim() || "分组汇总",
          excelStyle: {
            withHeader: true,
            freezeHeader: true,
            autoColWidth: true,
            textGuard: true,
          },
          csvOptions: {
            withHeader: true,
            encoding: "UTF-8-BOM",
            delimiter: ",",
          },
        },
      })
        .then((res) => {
          if (cancelled) return;
          setSumPreview(res);
        })
        .catch((err) => {
          if (cancelled) return;
          onNotify(String(err), true);
        })
        .finally(() => {
          if (!cancelled) setSumLoading(false);
        });
    }, 240);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    subMode,
    file,
    effGroupCol,
    pivotCol,
    explodeDelim,
    valueCol,
    agg,
    addTotalRow,
    outputFormat,
    outputName,
    onNotify,
  ]);

  const addRule = (kind: ValidationRuleKind, col?: string) => {
    setRules((prev) => {
      if (prev.length === 0) setPreviewMode("output");
      return [
        ...prev,
        { columnName: col ?? (kind.type === "cn_id_card" ? idCol : firstCol), kind },
      ];
    });
  };

  const outputPreviewTable = useMemo(() => {
    if (subMode === "validate" && valPreview) {
      const cols: ColumnMeta[] = valPreview.exportHeaders.map((name, index) => ({
        index,
        name,
        inferredType:
          columns.find((c) => c.name === name)?.inferredType ?? "text",
        nonEmptyCount: valPreview.exportRows.length,
        sampleValues: [],
      }));
      const emptyText =
        exportMode === "invalid_only" && valPreview.invalidRows === 0
          ? "全部数据均通过校验，无异常记录"
          : exportMode === "valid_only" && valPreview.validRows === 0
            ? "无通过校验的合规记录"
            : "暂无可预览的输出数据行";
      return {
        columns: cols,
        rows: valPreview.exportRows,
        totalRows: valPreview.exportTotalRows,
        truncated: valPreview.exportTotalRows > valPreview.exportRows.length,
        emptyText,
      };
    }
    if (subMode === "summarize" && sumPreview) {
      const cols: ColumnMeta[] = sumPreview.headers.map((name, index) => ({
        index,
        name,
        inferredType: index === 0 ? "text" : "number",
        nonEmptyCount: sumPreview.rows.length,
        sampleValues: [],
      }));
      return {
        columns: cols,
        rows: sumPreview.rows,
        totalRows: sumPreview.rows.length,
        truncated: false,
        emptyText: "暂无分组汇总结果",
      };
    }
    return null;
  }, [subMode, valPreview, sumPreview, columns, exportMode]);

  if (!file) {
    return (
      <FileDropZone
        platform={platform}
        isDragging={isDragging}
        loading={loading}
        title="拖入要校验查错或分组汇总的表格"
        subtitle="内置 18 位身份证校验码精校、手机号/正则查错，以及多值展开交叉汇总（自动附合计行）"
        onPickFile={onPickFile}
      />
    );
  }

  const handleExecute = async () => {
    if (!isTauriRuntime()) {
      onNotify("请在 Tauri 应用中导出结果文件", true);
      return;
    }
    const taskId = `${subMode}_${Date.now()}`;
    activeTaskIdRef.current = taskId;
    setRunning(true);
    setResult(null);

    try {
      if (subMode === "validate") {
        if (rules.length === 0) {
          onNotify("请先添加至少一条校验规则", true);
          setRunning(false);
          return;
        }
        const cfg: ValidateConfig = {
          rules,
          exportMode,
          outputFormat,
          outputName: outputName.trim() || "校验结果",
          excelStyle: {
            withHeader: true,
            freezeHeader: true,
            autoColWidth: true,
            textGuard: true,
          },
          csvOptions: {
            withHeader: true,
            encoding: "UTF-8-BOM",
            delimiter: ",",
          },
        };
        const res = await executeValidate({
          taskId,
          path: file.path,
          displayName: file.preview.inspection.fileName,
          inputOptions: file.options,
          config: cfg,
          outputDir,
        });
        setResult(res);
        onNotify(res.summary);
      } else {
        const cfg: SummarizeConfig = {
          groupByColumn: effGroupCol,
          pivotColumn: pivotCol || null,
          explodeDelimiter: pivotCol && explodeDelim ? explodeDelim : null,
          valueColumn: valueCol || null,
          agg,
          addTotalRow,
          outputFormat,
          outputName: outputName.trim() || "分组汇总结果",
          excelStyle: {
            withHeader: true,
            freezeHeader: true,
            autoColWidth: true,
            textGuard: true,
          },
          csvOptions: {
            withHeader: true,
            encoding: "UTF-8-BOM",
            delimiter: ",",
          },
        };
        const res = await executeSummarize({
          taskId,
          path: file.path,
          displayName: file.preview.inspection.fileName,
          inputOptions: file.options,
          config: cfg,
          outputDir,
        });
        setResult(res);
        onNotify(res.summary);
      }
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

      {/* Mode Switcher Bar */}
      <div className="px-3.5 sm:px-4 py-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div className="inline-flex p-1 rounded-lg bg-[var(--bg-subtle)]">
          <button
            type="button"
            onClick={() => {
              setSubMode("validate");
              setOutputName("校验异常清单");
              if (rules.length === 0) setPreviewMode("source");
            }}
            className={`inline-flex items-center gap-1.5 h-7 px-3 rounded-md text-[12.5px] font-medium transition-all cursor-pointer ${
              subMode === "validate"
                ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
                : "text-[var(--text-secondary)]"
            }`}
          >
            <ShieldAlert className="w-3.5 h-3.5 text-rose-500" />
            <span>数据校验查错</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setSubMode("summarize");
              setOutputName("分组汇总统计");
              setPreviewMode("output");
            }}
            className={`inline-flex items-center gap-1.5 h-7 px-3 rounded-md text-[12.5px] font-medium transition-all cursor-pointer ${
              subMode === "summarize"
                ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
                : "text-[var(--text-secondary)]"
            }`}
          >
            <BarChart3 className="w-3.5 h-3.5 text-indigo-500" />
            <span>分组透视汇总</span>
          </button>
        </div>

        {subMode === "validate" && valPreview && (
          <div className="flex items-center gap-3 text-[12px] tabular-nums">
            <span className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400">
              <CheckCircle2 className="w-3.5 h-3.5" />
              通过 {valPreview.validRows.toLocaleString()}
            </span>
            <span className="inline-flex items-center gap-1 text-rose-600 dark:text-rose-400 font-medium">
              <AlertCircle className="w-3.5 h-3.5" />
              异常 {valPreview.invalidRows.toLocaleString()}
            </span>
          </div>
        )}
        {subMode === "summarize" && sumPreview && (
          <span className="text-[12px] text-[var(--text-muted)] tabular-nums">
            实时汇总预览 · 共 {sumPreview.groupCount} 个分组
          </span>
        )}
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
          <span>{subMode === "validate" ? `校验规则 (${rules.length})` : "汇总配置"}</span>
        </button>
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
          <span>结果预览</span>
        </button>
      </div>

      <div className="flex-1 flex flex-col lg:flex-row min-h-0 overflow-hidden">
        {/* Left: Live Result Preview */}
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
                badge:
                  subMode === "validate"
                    ? valPreview?.exportTotalRows
                    : sumPreview?.rows.length,
              },
              {
                id: "source",
                label: "源表数据",
                badge: file.preview.inspection.totalRows,
              },
            ]}
            activeTab={previewMode}
            onSelectTab={(id) => setPreviewMode(id as "output" | "source")}
            loading={
              previewMode === "output" &&
              (subMode === "validate" ? valLoading : sumLoading)
            }
            outputFileName={
              previewMode === "output"
                ? subMode === "validate"
                  ? `${outputName.trim() || "校验结果"}.${outputFormat}`
                  : `${outputName.trim() || "分组汇总结果"}.${outputFormat}`
                : null
            }
            summaryText={
              previewMode === "output"
                ? subMode === "validate"
                  ? valPreview
                    ? `${
                        exportMode === "invalid_only"
                          ? "仅导出异常行"
                          : exportMode === "valid_only"
                            ? "仅导出合规行"
                            : "导出全量（附状态与错误原因）"
                      } · 将写入 ${valPreview.exportTotalRows.toLocaleString()} 行（原表 ${valPreview.totalRows.toLocaleString()} 行：通过 ${valPreview.validRows.toLocaleString()} · 异常 ${valPreview.invalidRows.toLocaleString()}）`
                    : "尚未添加校验规则，请先在右侧添加规则"
                  : sumPreview
                    ? `共 ${sumPreview.groupCount.toLocaleString()} 个分组 · 将输出 ${sumPreview.rows.length.toLocaleString()} 行${addTotalRow ? "（含合计行）" : ""}`
                    : null
                : null
            }
            badges={previewMode === "output" ? [`.${outputFormat}`] : undefined}
          />
          {previewMode === "output" ? (
            outputPreviewTable ? (
              <DataPreviewTable
                columns={outputPreviewTable.columns}
                rows={outputPreviewTable.rows}
                totalRows={outputPreviewTable.totalRows}
                truncated={outputPreviewTable.truncated}
                emptyText={outputPreviewTable.emptyText}
              />
            ) : (
              <DataPreviewTable
                columns={[]}
                rows={[]}
                totalRows={0}
                truncated={false}
                emptyText={
                  subMode === "validate"
                    ? rules.length === 0
                      ? "请先在右侧添加至少一条校验规则，即可实时预览即将导出的结果"
                      : !isTauriRuntime()
                        ? "请在桌面端或本地服务环境中实时预览校验输出"
                        : "正在计算校验输出预览…"
                    : !isTauriRuntime()
                      ? "请在桌面端或本地服务环境中实时预览汇总结果"
                      : "正在计算分组汇总预览…"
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

        {/* Right: Rule / Summary Config */}
        <div
          className={`flex-1 lg:flex-none w-full lg:w-[390px] xl:w-[420px] min-h-0 h-full overflow-y-auto overscroll-contain bg-[var(--bg-canvas)] p-4 pb-8 space-y-4 ${
            mobileTab === "config" ? "block" : "hidden lg:block"
          }`}
        >
          {subMode === "validate" ? (
            <>
              <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 space-y-2.5">
                <div className="text-[12px] font-semibold text-[var(--text-secondary)]">
                  添加校验规则
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {(
                    [
                      { label: "18位身份证精校", kind: { type: "cn_id_card" as const } },
                      { label: "中国手机号", kind: { type: "cn_phone" as const } },
                      { label: "非空必填", kind: { type: "not_empty" as const } },
                      { label: "电子邮箱", kind: { type: "email" as const } },
                      {
                        label: "数值范围",
                        kind: { type: "number_range" as const, min: 0, max: null },
                      },
                      {
                        label: "自定义正则",
                        kind: { type: "regex" as const, pattern: "" },
                      },
                    ]
                  ).map((item) => (
                    <button
                      key={item.label}
                      type="button"
                      onClick={() => addRule(item.kind)}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] hover:border-indigo-500/50 hover:bg-[var(--accent-soft)] text-[12px] font-medium cursor-pointer"
                    >
                      <Plus className="w-3 h-3" />
                      <span>{item.label}</span>
                    </button>
                  ))}
                </div>
              </section>

              <div className="space-y-2">
                {rules.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-[var(--border-strong)] p-5 text-center text-[12.5px] text-[var(--text-muted)]">
                    点击上方按钮添加规则，左侧将自动筛出异常数据并给出错误原因
                  </div>
                ) : (
                  rules.map((r, idx) => (
                    <div
                      key={idx}
                      className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 space-y-2"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <select
                          value={r.columnName}
                          onChange={(e) =>
                            setRules((prev) =>
                              prev.map((x, i) =>
                                i === idx ? { ...x, columnName: e.target.value } : x
                              )
                            )
                          }
                          className="flex-1 h-8 px-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[12px]"
                        >
                          {columns.map((c) => (
                            <option key={c.index} value={c.name} className="bg-[var(--bg-surface)]">
                              列：{c.name}
                            </option>
                          ))}
                        </select>
                        <button
                          type="button"
                          onClick={() =>
                            setRules((prev) => prev.filter((_, i) => i !== idx))
                          }
                          className="p-1.5 rounded text-[var(--text-muted)] hover:text-rose-500 hover:bg-rose-500/10 cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                      <div className="text-[11.5px] text-[var(--text-muted)]">
                        规则：
                        {r.kind.type === "cn_id_card" && "18 位大陆身份证（格式 + 出生日期 + 校验码）"}
                        {r.kind.type === "cn_phone" && "11 位中国大陆手机号"}
                        {r.kind.type === "email" && "标准电子邮箱格式"}
                        {r.kind.type === "not_empty" && "单元格不能为空"}
                        {r.kind.type === "number_range" && "数值区间校验"}
                        {r.kind.type === "regex" && "自定义正则匹配"}
                      </div>
                      {r.kind.type === "regex" && (
                        <input
                          type="text"
                          placeholder="输入正则表达式…"
                          value={r.kind.pattern}
                          onChange={(e) =>
                            setRules((prev) =>
                              prev.map((x, i) =>
                                i === idx
                                  ? { ...x, kind: { type: "regex", pattern: e.target.value } }
                                  : x
                              )
                            )
                          }
                          className="w-full h-8 px-2.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[12px]"
                        />
                      )}
                      {r.kind.type === "number_range" && (
                        <div className="grid grid-cols-2 gap-2">
                          <input
                            type="number"
                            placeholder="最小值（可选）"
                            value={r.kind.min ?? ""}
                            onChange={(e) => {
                              const v = e.target.value === "" ? null : Number(e.target.value);
                              setRules((prev) =>
                                prev.map((x, i) =>
                                  i === idx && x.kind.type === "number_range"
                                    ? { ...x, kind: { ...x.kind, min: v } }
                                    : x
                                )
                              );
                            }}
                            className="h-8 px-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[12px] tabular-nums"
                          />
                          <input
                            type="number"
                            placeholder="最大值（可选）"
                            value={r.kind.max ?? ""}
                            onChange={(e) => {
                              const v = e.target.value === "" ? null : Number(e.target.value);
                              setRules((prev) =>
                                prev.map((x, i) =>
                                  i === idx && x.kind.type === "number_range"
                                    ? { ...x, kind: { ...x.kind, max: v } }
                                    : x
                                )
                              );
                            }}
                            className="h-8 px-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[12px] tabular-nums"
                          />
                        </div>
                      )}
                    </div>
                  ))
                )}
              </div>

              <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 space-y-2">
                <div className="text-[12px] font-semibold text-[var(--text-secondary)]">
                  导出内容
                </div>
                <select
                  value={exportMode}
                  onChange={(e) => setExportMode(e.target.value as ValidationExportMode)}
                  className="w-full h-9 px-2.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[12.5px]"
                >
                  <option value="invalid_only" className="bg-[var(--bg-surface)]">
                    仅导出异常行（附“错误原因”列）
                  </option>
                  <option value="valid_only" className="bg-[var(--bg-surface)]">
                    仅导出校验通过的合规行
                  </option>
                  <option value="all_with_status" className="bg-[var(--bg-surface)]">
                    导出全量数据（附“校验状态”与“错误原因”列）
                  </option>
                </select>
              </section>
            </>
          ) : (
            <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 space-y-3">
              <div className="text-[12px] font-semibold text-[var(--text-secondary)]">
                分组与多值交叉汇总配置
              </div>
              <div className="space-y-1">
                <label className="text-[12px] text-[var(--text-secondary)]">
                  行分组列（例如：部门 / 分类）
                </label>
                <select
                  value={effGroupCol}
                  onChange={(e) => setGroupCol(e.target.value)}
                  className="w-full h-9 px-2.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[13px]"
                >
                  {columns.map((c) => (
                    <option key={c.index} value={c.name} className="bg-[var(--bg-surface)]">
                      {c.name}
                    </option>
                  ))}
                </select>
              </div>

              <div className="space-y-1">
                <label className="text-[12px] text-[var(--text-secondary)]">
                  交叉透视列（可选，如：类别 / 标签）
                </label>
                <select
                  value={pivotCol}
                  onChange={(e) => setPivotCol(e.target.value)}
                  className="w-full h-9 px-2.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[13px]"
                >
                  <option value="" className="bg-[var(--bg-surface)]">不使用交叉列（单列统计）</option>
                  {columns.map((c) => (
                    <option key={c.index} value={c.name} className="bg-[var(--bg-surface)]">
                      {c.name}
                    </option>
                  ))}
                </select>
              </div>

              {pivotCol && (
                <div className="space-y-1">
                  <label className="text-[12px] text-[var(--text-secondary)]">
                    多值展开分隔符（如单元格为“A,B”则填 ,）
                  </label>
                  <input
                    type="text"
                    value={explodeDelim}
                    onChange={(e) => setExplodeDelim(e.target.value)}
                    placeholder="留空则不拆分多值"
                    className="w-full h-8 px-2.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[12.5px]"
                  />
                </div>
              )}

              <div className="grid grid-cols-2 gap-2">
                <div className="space-y-1">
                  <label className="text-[11.5px] text-[var(--text-muted)]">汇总方式</label>
                  <select
                    value={agg}
                    onChange={(e) => setAgg(e.target.value as AggFunc)}
                    className="w-full h-8 px-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[12px]"
                  >
                    <option value="count" className="bg-[var(--bg-surface)]">计数 (Count)</option>
                    <option value="sum" className="bg-[var(--bg-surface)]">求和 (Sum)</option>
                    {!pivotCol && (
                      <>
                        <option value="distinct_count" className="bg-[var(--bg-surface)]">去重计数</option>
                        <option value="avg" className="bg-[var(--bg-surface)]">平均值 (Avg)</option>
                        <option value="max" className="bg-[var(--bg-surface)]">最大值</option>
                        <option value="min" className="bg-[var(--bg-surface)]">最小值</option>
                      </>
                    )}
                  </select>
                </div>
                {agg !== "count" && (
                  <div className="space-y-1">
                    <label className="text-[11.5px] text-[var(--text-muted)]">统计数值列</label>
                    <select
                      value={valueCol || columns[0]?.name || ""}
                      onChange={(e) => setValueCol(e.target.value)}
                      className="w-full h-8 px-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[12px]"
                    >
                      {columns.map((c) => (
                        <option key={c.index} value={c.name} className="bg-[var(--bg-surface)]">
                          {c.name}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
              </div>

              <label className="flex items-center gap-2 text-[12.5px] text-[var(--text-secondary)] cursor-pointer">
                <input
                  type="checkbox"
                  checked={addTotalRow}
                  onChange={(e) => setAddTotalRow(e.target.checked)}
                  className="accent-indigo-600"
                />
                <span>在末尾自动添加“合计”行</span>
              </label>
            </section>
          )}

          {/* Export format */}
          <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 space-y-2">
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
              </select>
            </div>
          </section>
        </div>
      </div>

      <ExecutionFooter
        platform={platform}
        actionLabel={subMode === "validate" ? "导出校验结果" : "导出汇总表"}
        disabled={subMode === "validate" && rules.length === 0}
        running={running}
        progress={progress}
        result={result}
        outputDir={outputDir}
        onChangeOutputDir={setOutputDir}
        onSavePreset={() =>
          onSavePreset(
            subMode === "validate"
              ? `数据校验 (${rules.length} 条规则)`
              : `按「${effGroupCol}」分组汇总`,
            subMode === "validate"
              ? { subMode, rules, exportMode }
              : { subMode, groupCol: effGroupCol, pivotCol, explodeDelim, agg, addTotalRow }
          )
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
