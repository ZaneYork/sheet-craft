import React, { useRef } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Calendar, Hash, ShieldCheck, Type } from "lucide-react";
import type { ColumnMeta, ColumnType } from "@/types/sheet";

interface DataPreviewTableProps {
  columns: ColumnMeta[];
  rows: string[][];
  totalRows: number;
  truncated: boolean;
  selectedColumn?: string | null;
  emptyText?: string;
  onSelectColumn?: (colName: string) => void;
  onSetHeaderRow?: (rowIndexInPreview: number) => void;
}

const COL_WIDTH = 152;
const ROW_INDEX_WIDTH = 52;
const ROW_HEIGHT = 34;

function ColumnTypeBadge({ type }: { type: ColumnType }) {
  switch (type) {
    case "id_like":
      return (
        <span
          className="inline-flex items-center text-emerald-600 dark:text-emerald-400"
          title="长数字/证件号：已启用文本保真护盾"
        >
          <ShieldCheck className="w-3.5 h-3.5" />
        </span>
      );
    case "number":
      return (
        <span className="text-[var(--text-muted)]" title="数值列">
          <Hash className="w-3 h-3" />
        </span>
      );
    case "date":
      return (
        <span className="text-sky-600 dark:text-sky-400" title="日期列">
          <Calendar className="w-3 h-3" />
        </span>
      );
    default:
      return (
        <span className="text-[var(--text-muted)]" title="文本列">
          <Type className="w-3 h-3" />
        </span>
      );
  }
}

export const DataPreviewTable: React.FC<DataPreviewTableProps> = ({
  columns,
  rows,
  totalRows,
  truncated,
  selectedColumn,
  emptyText,
  onSelectColumn,
  onSetHeaderRow,
}) => {
  const scrollParentRef = useRef<HTMLDivElement>(null);

  const rowVirtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollParentRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 12,
  });

  const totalWidth = ROW_INDEX_WIDTH + columns.length * COL_WIDTH;
  const footerHints = [
    onSelectColumn ? "点击表头快速选列" : null,
    onSetHeaderRow ? "双击行号设为表头" : null,
  ].filter(Boolean);

  return (
    <div className="flex flex-col h-full min-h-0 bg-[var(--bg-surface)]">
      {/* Scrollable virtual table container */}
      <div
        ref={scrollParentRef}
        className="flex-1 min-h-0 overflow-auto overscroll-contain relative"
      >
        <div style={{ width: `${Math.max(totalWidth, 100)}px`, minWidth: "100%" }}>
          {/* Sticky Header Row */}
          <div className="sticky top-0 z-20 flex border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-[12px] font-medium text-[var(--text-secondary)]">
            <div
              style={{ width: ROW_INDEX_WIDTH }}
              className="sticky left-0 z-30 shrink-0 h-9 px-2 flex items-center justify-center border-r border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-[11px] text-[var(--text-muted)] tabular-nums"
            >
              #
            </div>
            {columns.map((col) => {
              const isSelected = selectedColumn === col.name;
              return (
                <button
                  key={col.index}
                  type="button"
                  onClick={() => onSelectColumn?.(col.name)}
                  style={{ width: COL_WIDTH }}
                  title={`${onSelectColumn ? `点击选中列「${col.name}」` : col.name}${
                    col.sampleValues.length > 0
                      ? `\n样本：${col.sampleValues.slice(0, 3).join("、")}`
                      : ""
                  }`}
                  className={`shrink-0 h-9 px-2.5 flex items-center justify-between gap-1.5 border-r border-[var(--border-subtle)] text-left transition-colors ${
                    onSelectColumn ? "cursor-pointer" : "cursor-default"
                  } ${
                    isSelected
                      ? "bg-[var(--accent-soft)] text-indigo-600 dark:text-indigo-400"
                      : onSelectColumn
                        ? "hover:bg-[var(--bg-hover)] text-[var(--text-primary)]"
                        : "text-[var(--text-primary)]"
                  }`}
                >
                  <span className="truncate font-medium">{col.name}</span>
                  <ColumnTypeBadge type={col.inferredType} />
                </button>
              );
            })}
          </div>

          {/* Virtualized Rows or Empty State */}
          {rows.length === 0 ? (
            <div className="py-16 px-4 flex items-center justify-center text-[12.5px] text-[var(--text-muted)]">
              {emptyText ?? "暂无可预览的数据行"}
            </div>
          ) : (
            <div
              style={{
                height: `${rowVirtualizer.getTotalSize()}px`,
                position: "relative",
              }}
            >
              {rowVirtualizer.getVirtualItems().map((virtualRow) => {
                const row = rows[virtualRow.index];
                return (
                  <div
                    key={virtualRow.index}
                    style={{
                      position: "absolute",
                      top: 0,
                      left: 0,
                      width: "100%",
                      height: `${virtualRow.size}px`,
                      transform: `translateY(${virtualRow.start}px)`,
                    }}
                    className="flex border-b border-[var(--border-subtle)]/70 hover:bg-[var(--bg-hover)]/60 text-[12.5px] transition-colors"
                  >
                    <div
                      style={{ width: ROW_INDEX_WIDTH }}
                      onDoubleClick={
                        onSetHeaderRow
                          ? () => onSetHeaderRow(virtualRow.index)
                          : undefined
                      }
                      title={
                        onSetHeaderRow ? "双击此行号将其设为表头行" : undefined
                      }
                      className={`sticky left-0 z-10 shrink-0 px-2 flex items-center justify-center border-r border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px] text-[var(--text-muted)] tabular-nums select-none ${
                        onSetHeaderRow ? "cursor-pointer" : ""
                      }`}
                    >
                      {virtualRow.index + 1}
                    </div>
                    {columns.map((col) => {
                      const cellVal = row[col.index] ?? "";
                      const isSelected = selectedColumn === col.name;
                      const isNumericLike =
                        col.inferredType === "number" ||
                        col.inferredType === "id_like" ||
                        col.inferredType === "date";
                      return (
                        <div
                          key={col.index}
                          style={{ width: COL_WIDTH }}
                          title={cellVal}
                          className={`shrink-0 px-2.5 flex items-center border-r border-[var(--border-subtle)]/50 truncate ${
                            isNumericLike ? "tabular-nums" : ""
                          } ${isSelected ? "bg-[var(--accent-soft)]/50" : ""}`}
                        >
                          {cellVal === "" ? (
                            <span className="text-[var(--text-muted)]/40 text-[11px]">—</span>
                          ) : (
                            <span className="truncate">{cellVal}</span>
                          )}
                        </div>
                      );
                    })}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Preview Footer Status */}
      <div className="h-8 px-3 border-t border-[var(--border-subtle)] bg-[var(--bg-canvas)] flex items-center justify-between text-[11px] text-[var(--text-muted)] shrink-0">
        <span className="tabular-nums">
          预览前 {rows.length.toLocaleString()} 行
          {truncated ? `（共 ${totalRows.toLocaleString()} 行，执行时流式处理全量）` : "（已展示全量）"}
        </span>
        {footerHints.length > 0 && (
          <span className="hidden sm:inline">{footerHints.join(" · ")}</span>
        )}
      </div>
    </div>
  );
};
