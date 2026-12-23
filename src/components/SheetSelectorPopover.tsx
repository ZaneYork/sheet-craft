import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, FileSpreadsheet, Layers } from "lucide-react";
import type { SheetInfo } from "@/types/sheet";

export interface SheetSelectorPopoverProps {
  sheets: SheetInfo[];
  activeSheet: string | null;
  selectedSheets?: string[] | null;
  includeSheetCol?: boolean;
  allowMultiSelect?: boolean;
  showIncludeSheetColOption?: boolean;
  compact?: boolean;
  disabled?: boolean;
  onChange: (patch: {
    sheetName?: string | null;
    selectedSheets?: string[] | null;
    includeSheetCol?: boolean;
  }) => void;
}

interface FloatingPos {
  top?: number;
  bottom?: number;
  left: number;
  width: number;
  isMobile: boolean;
}

export const SheetSelectorPopover: React.FC<SheetSelectorPopoverProps> = ({
  sheets,
  activeSheet,
  selectedSheets,
  includeSheetCol = false,
  allowMultiSelect = true,
  showIncludeSheetColOption = true,
  compact = false,
  disabled = false,
  onChange,
}) => {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<FloatingPos | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  const sheetNamesSet = useMemo(
    () => new Set(sheets.map((s) => s.name)),
    [sheets]
  );

  const effectiveSelected = useMemo(() => {
    if (sheets.length === 0) return [];
    if (selectedSheets && selectedSheets.length > 0) {
      const valid = selectedSheets.filter((name) => sheetNamesSet.has(name));
      if (valid.length > 0) return valid;
    }
    if (activeSheet && sheetNamesSet.has(activeSheet)) {
      return [activeSheet];
    }
    return [sheets[0].name];
  }, [sheets, sheetNamesSet, selectedSheets, activeSheet]);

  const isMultiSelected = effectiveSelected.length >= 2;
  const effectiveSelectedSet = useMemo(
    () => new Set(effectiveSelected),
    [effectiveSelected]
  );

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const isMobile = vw < 640;
    const width = isMobile
      ? Math.min(360, vw - 16)
      : Math.min(320, vw - 16);

    let left = isMobile ? Math.round((vw - width) / 2) : rect.left;
    left = Math.max(8, Math.min(left, vw - width - 8));

    const measuredHeight = popoverRef.current?.offsetHeight ?? 320;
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
  }, [open, updatePosition, effectiveSelected.length, sheets.length]);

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

  if (sheets.length === 0) return null;

  // Single sheet: non-interactive clean pill
  if (sheets.length === 1) {
    const only = sheets[0];
    return (
      <span
        className={`inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-[var(--text-secondary)] shrink-0 max-w-[200px] ${
          compact ? "h-6 px-1.5 text-[11px]" : "h-7 px-2 text-[11.5px]"
        }`}
        title={
          only.rowCount !== null
            ? `${only.name} (${only.rowCount.toLocaleString()} 行)`
            : only.name
        }
      >
        <FileSpreadsheet className="w-3 h-3 text-[var(--text-muted)] shrink-0" />
        <span className="truncate font-medium text-[var(--text-primary)]">
          {only.name}
        </span>
        {only.rowCount !== null && (
          <span className="text-[var(--text-muted)] tabular-nums shrink-0">
            ({only.rowCount.toLocaleString()})
          </span>
        )}
      </span>
    );
  }

  const handleToggleSheet = (name: string) => {
    const exists = effectiveSelectedSet.has(name);
    if (exists && effectiveSelected.length === 1) {
      // Prevent unchecking the last remaining sheet
      return;
    }
    const nextSet = new Set(effectiveSelected);
    if (exists) {
      nextSet.delete(name);
    } else {
      nextSet.add(name);
    }
    const next = sheets
      .map((s) => s.name)
      .filter((n) => nextSet.has(n));

    if (next.length === 1) {
      onChange({
        sheetName: next[0],
        selectedSheets: null,
        includeSheetCol: false,
      });
    } else if (next.length >= 2) {
      onChange({
        sheetName: next[0],
        selectedSheets: next,
      });
    }
  };

  const handleSelectSingleAndClose = (name: string) => {
    onChange({
      sheetName: name,
      selectedSheets: null,
      includeSheetCol: false,
    });
    setOpen(false);
  };

  const handleSelectAllNonEmpty = () => {
    const nonEmpty = sheets
      .filter((s) => (s.rowCount ?? 1) > 0 && (s.colCount ?? 1) > 0)
      .map((s) => s.name);
    if (nonEmpty.length === 0) return;
    if (nonEmpty.length === 1) {
      onChange({
        sheetName: nonEmpty[0],
        selectedSheets: null,
        includeSheetCol: false,
      });
    } else {
      onChange({
        selectedSheets: nonEmpty,
        sheetName: nonEmpty[0],
      });
    }
  };

  const handleKeepCurrentOnly = () => {
    const target =
      activeSheet && sheetNamesSet.has(activeSheet)
        ? activeSheet
        : effectiveSelected[0];
    onChange({
      sheetName: target,
      selectedSheets: null,
      includeSheetCol: false,
    });
  };

  const nonEmptyCount = sheets.filter(
    (s) => (s.rowCount ?? 1) > 0 && (s.colCount ?? 1) > 0
  ).length;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="listbox"
        aria-expanded={open}
        className={`inline-flex items-center gap-1 rounded-md border font-medium transition-colors shrink-0 ${
          compact ? "h-6 px-1.5 text-[11px]" : "h-7 px-2 text-[11.5px]"
        } ${
          disabled
            ? "opacity-50 cursor-not-allowed border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-[var(--text-muted)]"
            : isMultiSelected
              ? "cursor-pointer border-indigo-500/40 bg-[var(--accent-soft)] text-indigo-600 dark:text-indigo-400 hover:border-indigo-500/60"
              : "cursor-pointer border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
        }`}
        title={
          isMultiSelected
            ? `已选工作表：${effectiveSelected.join("、")}`
            : `当前工作表：${effectiveSelected[0]}`
        }
      >
        {isMultiSelected && <Layers className="w-3.5 h-3.5 shrink-0" />}
        <span className="truncate max-w-[160px] sm:max-w-[200px]">
          {isMultiSelected
            ? `工作表：已选 ${effectiveSelected.length}/${sheets.length}`
            : `工作表：${effectiveSelected[0]}`}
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
                zIndex: 999,
              }}
              className="rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] shadow-xl text-[12px] text-[var(--text-primary)] overflow-hidden"
            >
              {/* Popover Header */}
              <div className="px-3 py-2 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] flex items-center justify-between gap-2">
                <span className="font-medium text-[var(--text-secondary)] shrink-0">
                  工作表（共 {sheets.length} 个）
                </span>
                {allowMultiSelect && (
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      disabled={nonEmptyCount === 0}
                      onClick={handleSelectAllNonEmpty}
                      className="px-1.5 py-0.5 rounded text-[11px] font-medium text-indigo-600 dark:text-indigo-400 hover:bg-[var(--accent-soft)] disabled:opacity-40 disabled:cursor-not-allowed transition-colors cursor-pointer"
                    >
                      全选非空
                    </button>
                    {isMultiSelected && (
                      <button
                        type="button"
                        onClick={handleKeepCurrentOnly}
                        className="px-1.5 py-0.5 rounded text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition-colors cursor-pointer"
                      >
                        仅选当前
                      </button>
                    )}
                  </div>
                )}
              </div>

              {/* Sheet List */}
              <div className="max-h-[260px] overflow-y-auto py-1">
                {sheets.map((s) => {
                  const checked = effectiveSelectedSet.has(s.name);
                  const isEmpty =
                    s.rowCount !== null &&
                    s.colCount !== null &&
                    (s.rowCount === 0 || s.colCount === 0);
                  const isOnlyRemaining =
                    checked && effectiveSelected.length === 1;

                  return (
                    <div
                      key={s.name}
                      className={`flex items-center gap-2 px-2.5 py-1.5 transition-colors ${
                        checked
                          ? "bg-[var(--accent-soft)]/50"
                          : "hover:bg-[var(--bg-hover)]"
                      }`}
                    >
                      {allowMultiSelect && (
                        <button
                          type="button"
                          role="checkbox"
                          aria-checked={checked}
                          aria-label={`勾选工作表 ${s.name}`}
                          disabled={isOnlyRemaining}
                          onClick={(e) => {
                            e.stopPropagation();
                            handleToggleSheet(s.name);
                          }}
                          title={
                            isOnlyRemaining
                              ? "至少保留一个工作表"
                              : checked
                                ? "取消勾选"
                                : "加入多选"
                          }
                          className={`w-4 h-4 rounded border flex items-center justify-center shrink-0 transition-colors ${
                            checked
                              ? "bg-indigo-600 border-indigo-600 text-white"
                              : "border-[var(--border-strong)] bg-[var(--bg-surface)] hover:border-indigo-500"
                          } ${isOnlyRemaining ? "opacity-60 cursor-not-allowed" : "cursor-pointer"}`}
                        >
                          {checked && <Check className="w-3 h-3 stroke-[2.5]" />}
                        </button>
                      )}

                      <button
                        type="button"
                        onClick={() => handleSelectSingleAndClose(s.name)}
                        title={`仅选择「${s.name}」`}
                        className="flex-1 min-w-0 flex items-center justify-between gap-2 text-left cursor-pointer"
                      >
                        <span
                          className={`truncate ${
                            checked
                              ? "font-medium text-indigo-600 dark:text-indigo-400"
                              : "text-[var(--text-primary)]"
                          }`}
                        >
                          {s.name}
                        </span>
                        {s.rowCount !== null && s.colCount !== null && (
                          isEmpty ? (
                            <span className="px-1.5 py-0.5 rounded bg-[var(--bg-subtle)] text-[10px] text-[var(--text-muted)] shrink-0">
                              空表
                            </span>
                          ) : (
                            <span className="text-[11px] text-[var(--text-muted)] tabular-nums shrink-0">
                              {s.rowCount.toLocaleString()}×{s.colCount}
                            </span>
                          )
                        )}
                      </button>
                    </div>
                  );
                })}
              </div>

              {/* Footer */}
              {showIncludeSheetColOption && isMultiSelected && (
                <div className="px-3 py-2 border-t border-[var(--border-subtle)] bg-[var(--bg-canvas)]">
                  <label className="inline-flex items-center gap-2 cursor-pointer select-none text-[11.5px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]">
                    <input
                      type="checkbox"
                      checked={Boolean(includeSheetCol)}
                      onChange={(e) =>
                        onChange({ includeSheetCol: e.target.checked })
                      }
                      className="w-3.5 h-3.5 rounded accent-indigo-600 cursor-pointer"
                    />
                    <span>附加「来源工作表」列</span>
                  </label>
                </div>
              )}
            </div>
          </>,
          document.body
        )}
    </>
  );
};
