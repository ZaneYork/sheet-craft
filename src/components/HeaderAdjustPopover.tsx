import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { ChevronDown, Sparkles, TableProperties } from "lucide-react";
import type { InputOptions, TextEncoding } from "@/types/sheet";

export interface HeaderAdjustPopoverProps {
  options: InputOptions;
  detectedHeaderRow: number;
  detectedHeaderCount: number;
  headerNotice?: string | null;
  rawRows?: string[][];
  rawRowCount?: number;
  isDelimited?: boolean;
  detectedEncoding?: TextEncoding | null;
  detectedDelimiter?: string | null;
  compact?: boolean;
  disabled?: boolean;
  onChange: (patch: Partial<InputOptions>) => void;
}

interface FloatingPos {
  top?: number;
  bottom?: number;
  left: number;
  width: number;
  isMobile: boolean;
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

const HEADER_COUNT_OPTIONS = [
  { label: "自动", value: 0 },
  { label: "1行", value: 1 },
  { label: "2行", value: 2 },
  { label: "3行", value: 3 },
];

export const HeaderAdjustPopover: React.FC<HeaderAdjustPopoverProps> = ({
  options,
  detectedHeaderRow,
  detectedHeaderCount,
  headerNotice,
  rawRows,
  rawRowCount,
  isDelimited = false,
  detectedEncoding,
  detectedDelimiter,
  compact = false,
  disabled = false,
  onChange,
}) => {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<FloatingPos | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  const isAutoMode = options.hasHeader && options.headerRowCount === 0;
  const isManualMode = options.hasHeader && options.headerRowCount > 0;
  const isNoHeader = !options.hasHeader;

  const effectiveStart = !options.hasHeader
    ? options.headerRowIndex
    : isAutoMode
      ? detectedHeaderRow
      : options.headerRowIndex;

  const effectiveCount = !options.hasHeader
    ? 0
    : isAutoMode
      ? Math.max(1, detectedHeaderCount)
      : options.headerRowCount;

  const [startDraft, setStartDraft] = useState(String(effectiveStart + 1));

  useEffect(() => {
    setStartDraft(String(effectiveStart + 1));
  }, [effectiveStart]);

  const highlightTrigger =
    isAutoMode && (detectedHeaderRow > 0 || detectedHeaderCount > 1);

  const triggerLabel = useMemo(() => {
    if (isNoHeader) return "无表头";
    if (isAutoMode) {
      return `表头：自动 · 第${detectedHeaderRow + 1}行${
        detectedHeaderCount > 1 ? `(${detectedHeaderCount}级)` : ""
      }`;
    }
    return `表头：第${options.headerRowIndex + 1}行${
      options.headerRowCount > 1 ? `(${options.headerRowCount}级)` : ""
    }`;
  }, [
    isNoHeader,
    isAutoMode,
    detectedHeaderRow,
    detectedHeaderCount,
    options.headerRowIndex,
    options.headerRowCount,
  ]);

  const previewColCount = useMemo(() => {
    if (!rawRows || rawRows.length === 0) return 0;
    const maxLen = rawRows.reduce((max, row) => Math.max(max, row.length), 0);
    return Math.min(10, Math.max(1, maxLen));
  }, [rawRows]);

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const isMobile = vw < 640;
    const width = Math.min(580, Math.floor(vw * 0.94));

    let left = isMobile ? Math.round((vw - width) / 2) : rect.left;
    left = Math.max(8, Math.min(left, vw - width - 8));

    const measuredHeight = popoverRef.current?.offsetHeight ?? 420;
    const spaceBelow = vh - rect.bottom - 12;
    const spaceAbove = rect.top - 12;

    if (spaceBelow < measuredHeight && spaceAbove > spaceBelow) {
      setPos({
        bottom: Math.max(8, vh - rect.top + 6),
        left,
        width,
        isMobile,
      });
    } else {
      const maxTop = Math.max(8, vh - Math.min(measuredHeight, vh - 16) - 8);
      setPos({
        top: Math.max(8, Math.min(rect.bottom + 6, maxTop)),
        left,
        width,
        isMobile,
      });
    }
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
    const raf = window.requestAnimationFrame(updatePosition);
    return () => window.cancelAnimationFrame(raf);
  }, [open, updatePosition, rawRows?.length, options.hasHeader, options.headerRowCount, headerNotice]);

  useEffect(() => {
    if (!open) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
      }
    };

    const handlePointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        triggerRef.current?.contains(target) ||
        popoverRef.current?.contains(target)
      ) {
        return;
      }
      setOpen(false);
    };

    const handleScroll = (e: Event) => {
      if (popoverRef.current?.contains(e.target as Node)) return;
      updatePosition();
    };

    const handleResize = () => updatePosition();

    window.addEventListener("keydown", handleKeyDown);
    document.addEventListener("mousedown", handlePointerDown);
    window.addEventListener("scroll", handleScroll, true);
    window.addEventListener("resize", handleResize);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("mousedown", handlePointerDown);
      window.removeEventListener("scroll", handleScroll, true);
      window.removeEventListener("resize", handleResize);
    };
  }, [open, updatePosition]);

  const applyStartRowInput = (raw: string) => {
    setStartDraft(raw);
    const parsed = parseInt(raw, 10);
    if (Number.isNaN(parsed)) return;
    const clamped = Math.min(201, Math.max(1, parsed));
    onChange({
      hasHeader: true,
      headerRowIndex: clamped - 1,
      headerRowCount: options.headerRowCount === 0 ? 1 : options.headerRowCount,
    });
  };

  const commitStartDraft = () => {
    const parsed = parseInt(startDraft, 10);
    const clamped = Number.isNaN(parsed)
      ? effectiveStart + 1
      : Math.min(201, Math.max(1, parsed));
    setStartDraft(String(clamped));
    if (clamped - 1 !== effectiveStart || options.headerRowCount === 0) {
      onChange({
        hasHeader: true,
        headerRowIndex: clamped - 1,
        headerRowCount:
          options.headerRowCount === 0 ? 1 : options.headerRowCount,
      });
    }
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className={`inline-flex items-center gap-1 rounded-md border font-medium transition-colors shrink-0 ${
          compact ? "h-6 px-1.5 text-[11px]" : "h-7 px-2 text-[11.5px]"
        } ${
          disabled
            ? "opacity-50 cursor-not-allowed border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-[var(--text-muted)]"
            : highlightTrigger
              ? "cursor-pointer border-indigo-500/40 bg-[var(--accent-soft)] text-indigo-600 dark:text-indigo-400 hover:border-indigo-500/60"
              : "cursor-pointer border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
        }`}
        title={headerNotice ?? triggerLabel}
      >
        {highlightTrigger ? (
          <Sparkles className="w-3 h-3 shrink-0" />
        ) : (
          <TableProperties className="w-3 h-3 text-[var(--text-muted)] shrink-0" />
        )}
        <span className="truncate max-w-[190px] sm:max-w-[240px]">
          {triggerLabel}
        </span>
        <ChevronDown
          className={`w-3.5 h-3.5 opacity-70 shrink-0 transition-transform ${
            open ? "rotate-180" : ""
          }`}
        />
      </button>

      {open &&
        pos &&
        createPortal(
          <>
            {pos.isMobile && (
              <div
                className="fixed inset-0 z-[998] bg-black/20"
                onClick={() => setOpen(false)}
              />
            )}
            <div
              ref={popoverRef}
              style={{
                position: "fixed",
                top: pos.top,
                bottom: pos.bottom,
                left: pos.left,
                width: pos.width,
                maxHeight: "calc(100vh - 24px)",
                zIndex: 999,
              }}
              className="flex flex-col rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] shadow-xl text-[12px] text-[var(--text-primary)] overflow-hidden"
            >
              {/* Header + Mode Segmented Control */}
              <div className="px-3.5 py-2.5 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] flex flex-wrap items-center justify-between gap-2 shrink-0">
                <span className="font-semibold text-[12.5px] text-[var(--text-primary)]">
                  表头与读取调整
                </span>
                <div className="inline-flex items-center p-0.5 rounded-lg bg-[var(--bg-subtle)] border border-[var(--border-subtle)]">
                  <button
                    type="button"
                    onClick={() =>
                      onChange({
                        hasHeader: true,
                        headerRowIndex: 0,
                        headerRowCount: 0,
                      })
                    }
                    className={`px-2 py-1 rounded-md text-[11px] font-medium transition-colors cursor-pointer ${
                      isAutoMode
                        ? "bg-[var(--bg-surface)] text-indigo-600 dark:text-indigo-400 shadow-sm"
                        : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    智能自动
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      onChange({
                        hasHeader: true,
                        headerRowIndex: detectedHeaderRow,
                        headerRowCount: Math.max(1, detectedHeaderCount),
                      })
                    }
                    className={`px-2 py-1 rounded-md text-[11px] font-medium transition-colors cursor-pointer ${
                      isManualMode
                        ? "bg-[var(--bg-surface)] text-indigo-600 dark:text-indigo-400 shadow-sm"
                        : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    手动指定
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      onChange({
                        hasHeader: false,
                        headerRowCount: 0,
                      })
                    }
                    className={`px-2 py-1 rounded-md text-[11px] font-medium transition-colors cursor-pointer ${
                      isNoHeader
                        ? "bg-[var(--bg-surface)] text-indigo-600 dark:text-indigo-400 shadow-sm"
                        : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    无表头
                  </button>
                </div>
              </div>

              {/* Notice Strip in Auto Mode */}
              {headerNotice && isAutoMode && (
                <div className="px-3.5 py-2 border-b border-[var(--border-subtle)] bg-[var(--accent-soft)] text-indigo-700 dark:text-indigo-300 text-[11.5px] flex items-center gap-1.5 shrink-0">
                  <Sparkles className="w-3.5 h-3.5 shrink-0" />
                  <span>{headerNotice}</span>
                </div>
              )}

              {/* Controls Area */}
              {(options.hasHeader || isDelimited) && (
                <div className="px-3.5 py-2.5 border-b border-[var(--border-subtle)] space-y-2.5 shrink-0">
                  {options.hasHeader && (
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <label className="inline-flex items-center gap-1.5 text-[11.5px]">
                        <span className="text-[var(--text-secondary)]">起始行</span>
                        <input
                          type="number"
                          min={1}
                          max={201}
                          value={startDraft}
                          onChange={(e) => applyStartRowInput(e.target.value)}
                          onBlur={commitStartDraft}
                          className="w-14 h-7 px-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-center tabular-nums font-medium focus:outline-none focus:border-indigo-500"
                        />
                        <span className="text-[11px] text-[var(--text-muted)] tabular-nums">
                          (跳过前 {effectiveStart} 行)
                        </span>
                      </label>

                      <div className="inline-flex items-center gap-1.5">
                        <span className="text-[11.5px] text-[var(--text-secondary)]">
                          表头行数
                        </span>
                        <div className="inline-flex items-center p-0.5 rounded-md bg-[var(--bg-subtle)] border border-[var(--border-subtle)]">
                          {HEADER_COUNT_OPTIONS.map((opt) => {
                            const active = options.headerRowCount === opt.value;
                            return (
                              <button
                                key={opt.value}
                                type="button"
                                onClick={() => {
                                  if (opt.value === 0) {
                                    onChange({
                                      hasHeader: true,
                                      headerRowIndex: 0,
                                      headerRowCount: 0,
                                    });
                                  } else {
                                    onChange({
                                      hasHeader: true,
                                      headerRowIndex: effectiveStart,
                                      headerRowCount: opt.value,
                                    });
                                  }
                                }}
                                className={`px-2 py-0.5 rounded text-[11px] font-medium transition-colors cursor-pointer ${
                                  active
                                    ? "bg-[var(--bg-surface)] text-indigo-600 dark:text-indigo-400 shadow-sm"
                                    : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                                }`}
                              >
                                {opt.label}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    </div>
                  )}

                  {isDelimited && (
                    <div className="flex flex-wrap items-center gap-3">
                      <label className="inline-flex items-center gap-1.5 text-[11.5px]">
                        <span className="text-[var(--text-secondary)]">编码</span>
                        <select
                          value={
                            options.encoding ?? detectedEncoding ?? "UTF-8"
                          }
                          onChange={(e) =>
                            onChange({
                              encoding: e.target.value as TextEncoding,
                            })
                          }
                          className="h-7 px-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-primary)] font-medium focus:outline-none focus:border-indigo-500 cursor-pointer"
                        >
                          {ENCODINGS.map((enc) => (
                            <option
                              key={enc}
                              value={enc}
                              className="bg-[var(--bg-surface)]"
                            >
                              {enc}
                            </option>
                          ))}
                        </select>
                      </label>

                      <label className="inline-flex items-center gap-1.5 text-[11.5px]">
                        <span className="text-[var(--text-secondary)]">分隔符</span>
                        <select
                          value={
                            options.delimiter ?? detectedDelimiter ?? ","
                          }
                          onChange={(e) =>
                            onChange({ delimiter: e.target.value })
                          }
                          className="h-7 px-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-primary)] font-medium focus:outline-none focus:border-indigo-500 cursor-pointer"
                        >
                          {DELIMITERS.map((d) => (
                            <option
                              key={d.value}
                              value={d.value}
                              className="bg-[var(--bg-surface)]"
                            >
                              {d.label}
                            </option>
                          ))}
                        </select>
                      </label>
                    </div>
                  )}
                </div>
              )}

              {/* Visual Raw-Row Picker */}
              {rawRows && rawRows.length > 0 && (
                <div className="flex flex-col min-h-0">
                  <div className="px-3.5 py-1.5 bg-[var(--bg-subtle)]/60 border-b border-[var(--border-subtle)] text-[11px] text-[var(--text-secondary)] shrink-0">
                    原表前 {rawRows.length} 行
                    {rawRowCount && rawRowCount > rawRows.length
                      ? `（共 ${rawRowCount.toLocaleString()} 行）`
                      : ""}
                    {" · "}点击任意行设为表头起始行
                  </div>
                  <div className="max-h-[260px] overflow-auto">
                    <table className="w-full border-collapse text-[11px]">
                      <tbody>
                        {rawRows.map((row, rowIdx) => {
                          const isHeaderRow =
                            options.hasHeader &&
                            rowIdx >= effectiveStart &&
                            rowIdx < effectiveStart + effectiveCount;
                          const isSkipped = rowIdx < effectiveStart;
                          const isGroupHeader =
                            isHeaderRow &&
                            effectiveCount > 1 &&
                            rowIdx < effectiveStart + effectiveCount - 1;
                          const badgeText = isHeaderRow
                            ? isGroupHeader
                              ? "分组头"
                              : "表头"
                            : isSkipped
                              ? "跳过"
                              : "数据";

                          return (
                            <tr
                              key={rowIdx}
                              onClick={() =>
                                onChange({
                                  hasHeader: true,
                                  headerRowIndex: rowIdx,
                                  headerRowCount:
                                    options.headerRowCount === 0
                                      ? 1
                                      : options.headerRowCount,
                                })
                              }
                              className={`border-b border-[var(--border-subtle)]/70 cursor-pointer transition-colors ${
                                isHeaderRow
                                  ? "bg-[var(--accent-soft)] hover:bg-indigo-500/15"
                                  : isSkipped
                                    ? "bg-[var(--bg-subtle)]/70 text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
                                    : "hover:bg-[var(--bg-hover)]"
                              }`}
                            >
                              <td
                                className={`sticky left-0 z-10 px-2 py-1.5 w-8 text-center tabular-nums text-[var(--text-muted)] border-r border-[var(--border-subtle)] select-none ${
                                  isHeaderRow
                                    ? "bg-indigo-50 dark:bg-[#1e1f3a]"
                                    : isSkipped
                                      ? "bg-[var(--bg-subtle)]"
                                      : "bg-[var(--bg-surface)]"
                                }`}
                              >
                                {rowIdx + 1}
                              </td>
                              <td
                                className={`sticky left-8 z-10 px-1.5 py-1.5 w-14 border-r border-[var(--border-subtle)] select-none ${
                                  isHeaderRow
                                    ? "bg-indigo-50 dark:bg-[#1e1f3a]"
                                    : isSkipped
                                      ? "bg-[var(--bg-subtle)]"
                                      : "bg-[var(--bg-surface)]"
                                }`}
                              >
                                <span
                                  className={`inline-block px-1.5 py-0.5 rounded text-[10px] font-medium whitespace-nowrap ${
                                    isHeaderRow
                                      ? "bg-indigo-600 text-white"
                                      : isSkipped
                                        ? "bg-[var(--border-subtle)] text-[var(--text-muted)]"
                                        : "bg-[var(--bg-subtle)] text-[var(--text-secondary)]"
                                  }`}
                                >
                                  {badgeText}
                                </span>
                              </td>
                              {Array.from({ length: previewColCount }).map(
                                (_, colIdx) => {
                                  const cell = row[colIdx] ?? "";
                                  return (
                                    <td
                                      key={colIdx}
                                      title={cell || undefined}
                                      className={`px-2 py-1.5 max-w-[110px] truncate border-r border-[var(--border-subtle)]/40 ${
                                        isHeaderRow ? "font-medium" : ""
                                      }`}
                                    >
                                      {cell === "" ? (
                                        <span className="text-[var(--text-muted)]/40">
                                          —
                                        </span>
                                      ) : (
                                        cell
                                      )}
                                    </td>
                                  );
                                }
                              )}
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          </>,
          document.body
        )}
    </>
  );
};
