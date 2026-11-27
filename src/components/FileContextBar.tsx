import React from "react";
import {
  AlertTriangle,
  FileSpreadsheet,
  FolderOpen,
  RefreshCw,
  X,
} from "lucide-react";
import type {
  FileInspection,
  InputOptions,
  TextEncoding,
} from "@/types/sheet";
import { formatBytes, formatDelimiterLabel } from "@/lib/tauri";

interface FileContextBarProps {
  inspection: FileInspection;
  options: InputOptions;
  loading?: boolean;
  onChangeOptions: (patch: Partial<InputOptions>) => void;
  onReplaceFile: () => void;
  onClearFile?: () => void;
}

const ENCODINGS: TextEncoding[] = [
  "UTF-8",
  "UTF-8-BOM",
  "GB18030",
  "UTF-16LE",
  "UTF-16BE",
];

const DELIMITERS: { label: string; value: string }[] = [
  { label: "逗号 (,)", value: "," },
  { label: "竖线 (|)", value: "|" },
  { label: "制表符 (Tab)", value: "\t" },
  { label: "分号 (;)", value: ";" },
];

export const FileContextBar: React.FC<FileContextBarProps> = ({
  inspection,
  options,
  loading = false,
  onChangeOptions,
  onReplaceFile,
  onClearFile,
}) => {
  const isDelimited = inspection.format === "csv" || inspection.format === "txt";

  return (
    <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-2 px-3.5 sm:px-4 py-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] shrink-0">
      {/* Row 1: File identity (+ compact replace & clear buttons on mobile) */}
      <div className="flex items-center justify-between gap-2 min-w-0">
        <div className="flex items-center gap-1.5 sm:gap-2 min-w-0">
          <FileSpreadsheet className="w-4 h-4 text-indigo-500 shrink-0" />
          <span className="text-[13px] font-medium truncate max-w-[130px] sm:max-w-[280px]">
            {inspection.fileName}
          </span>
          <span className="text-[11.5px] text-[var(--text-muted)] tabular-nums shrink-0">
            {formatBytes(inspection.fileSize)}
          </span>
          <span className="text-[var(--border-strong)] shrink-0">·</span>
          <span className="text-[11.5px] text-[var(--text-secondary)] tabular-nums shrink-0">
            {inspection.totalRows.toLocaleString()}行×{inspection.totalCols}列
          </span>
        </div>

        {/* Mobile inline replace & clear buttons */}
        <div className="lg:hidden flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={onReplaceFile}
            className="inline-flex items-center gap-1 h-7 px-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] hover:bg-[var(--bg-hover)] text-[11.5px] font-medium text-[var(--text-secondary)] shrink-0 cursor-pointer"
          >
            <FolderOpen className="w-3.5 h-3.5" />
            <span>更换</span>
          </button>
          {onClearFile && (
            <button
              type="button"
              onClick={onClearFile}
              title="清除已选文件"
              aria-label="清除已选文件"
              className="inline-flex items-center justify-center h-7 w-7 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] hover:bg-rose-500/10 hover:border-rose-500/30 text-[var(--text-muted)] hover:text-rose-500 transition-colors shrink-0 cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Row 2 (mobile) / Right (desktop): Horizontally scrollable compact pills */}
      <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-0.5 lg:pb-0">
        {/* Excel Sheet Selector */}
        {inspection.sheets.length > 0 && (
          <label className="inline-flex items-center gap-1 h-7 px-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-[11.5px] shrink-0">
            <span className="text-[var(--text-muted)]">工作表</span>
            <select
              value={inspection.activeSheet ?? ""}
              onChange={(e) => onChangeOptions({ sheetName: e.target.value })}
              className="bg-transparent text-[var(--text-primary)] font-medium focus:outline-none cursor-pointer max-w-[130px] sm:max-w-none"
            >
              {inspection.sheets.map((s) => (
                <option key={s.name} value={s.name} className="bg-[var(--bg-surface)]">
                  {s.name}
                  {s.rowCount !== null ? ` (${s.rowCount})` : ""}
                </option>
              ))}
            </select>
          </label>
        )}

        {/* Header toggle & row index */}
        <div className="inline-flex items-center gap-1.5 h-7 px-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-[11.5px] shrink-0">
          <button
            type="button"
            onClick={() => onChangeOptions({ hasHeader: !options.hasHeader })}
            className="font-medium text-[var(--text-primary)] hover:text-indigo-500 cursor-pointer"
          >
            {options.hasHeader ? "有表头" : "无表头"}
          </button>
          {options.hasHeader && (
            <>
              <span className="text-[var(--border-strong)]">|</span>
              <span className="text-[var(--text-muted)]">第</span>
              <input
                type="number"
                min={1}
                max={20}
                value={options.headerRowIndex + 1}
                onChange={(e) => {
                  const v = Math.max(1, Number(e.target.value) || 1);
                  onChangeOptions({ headerRowIndex: v - 1 });
                }}
                className="w-7 bg-transparent text-center tabular-nums font-medium focus:outline-none"
              />
              <span className="text-[var(--text-muted)]">行</span>
            </>
          )}
        </div>

        {/* CSV Encoding */}
        {isDelimited && (
          <label className="inline-flex items-center gap-1 h-7 px-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-[11.5px] shrink-0">
            <span className="text-[var(--text-muted)]">编码</span>
            <select
              value={options.encoding ?? inspection.detectedEncoding ?? "UTF-8"}
              onChange={(e) =>
                onChangeOptions({ encoding: e.target.value as TextEncoding })
              }
              className="bg-transparent text-[var(--text-primary)] font-medium focus:outline-none cursor-pointer"
            >
              {ENCODINGS.map((enc) => (
                <option key={enc} value={enc} className="bg-[var(--bg-surface)]">
                  {enc}
                </option>
              ))}
            </select>
          </label>
        )}

        {/* CSV Delimiter */}
        {isDelimited && (
          <label className="inline-flex items-center gap-1 h-7 px-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-[11.5px] shrink-0">
            <span className="text-[var(--text-muted)]">分隔</span>
            <select
              value={options.delimiter ?? inspection.detectedDelimiter ?? ","}
              onChange={(e) => onChangeOptions({ delimiter: e.target.value })}
              className="bg-transparent text-[var(--text-primary)] font-medium focus:outline-none cursor-pointer"
            >
              {DELIMITERS.map((d) => (
                <option key={d.value} value={d.value} className="bg-[var(--bg-surface)]">
                  {d.label}
                </option>
              ))}
            </select>
          </label>
        )}

        {/* Mixed header/body delimiter auto-repair notice */}
        {inspection.headerDelimiter && (
          <span
            className="inline-flex items-center gap-1 h-7 px-2 rounded-md bg-amber-500/10 text-amber-600 dark:text-amber-400 text-[11px] shrink-0"
            title={`检测到表头分隔符 (${formatDelimiterLabel(inspection.headerDelimiter)}) 与正文分隔符 (${formatDelimiterLabel(inspection.detectedDelimiter)}) 不一致，已自动兼容解析`}
          >
            <AlertTriangle className="w-3 h-3" />
            <span>已容错混用分隔符</span>
          </span>
        )}

        {loading && (
          <RefreshCw className="w-3.5 h-3.5 text-indigo-500 animate-spin mx-1 shrink-0" />
        )}

        {/* Desktop replace & clear buttons */}
        <button
          type="button"
          onClick={onReplaceFile}
          className="hidden lg:inline-flex items-center gap-1 h-7 px-2.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)] text-[11.5px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors shrink-0 cursor-pointer"
        >
          <FolderOpen className="w-3.5 h-3.5" />
          <span>更换文件</span>
        </button>
        {onClearFile && (
          <button
            type="button"
            onClick={onClearFile}
            title="清除已选文件，返回未选定状态"
            aria-label="清除已选文件"
            className="hidden lg:inline-flex items-center gap-1 h-7 px-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-rose-500/10 hover:border-rose-500/30 text-[11.5px] font-medium text-[var(--text-muted)] hover:text-rose-500 transition-colors shrink-0 cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
            <span>清除</span>
          </button>
        )}
      </div>
    </div>
  );
};
