import React from "react";
import { FileCheck2, RefreshCw } from "lucide-react";

export interface PreviewViewTab {
  id: string;
  label: string;
  badge?: string | number;
}

export interface PreviewOutputItem {
  id: string;
  label: string;
  count?: number;
}

export interface OutputPreviewBannerProps {
  tabs: PreviewViewTab[];
  activeTab: string;
  onSelectTab: (id: string) => void;
  loading?: boolean;
  outputFileName?: string | null;
  summaryText?: string | null;
  badges?: string[];
  rightSlot?: React.ReactNode;
  items?: PreviewOutputItem[];
  activeItemId?: string;
  onSelectItem?: (id: string) => void;
}

export const OutputPreviewBanner: React.FC<OutputPreviewBannerProps> = ({
  tabs,
  activeTab,
  onSelectTab,
  loading = false,
  outputFileName,
  summaryText,
  badges,
  rightSlot,
  items,
  activeItemId,
  onSelectItem,
}) => {
  const showManifest = Boolean(
    outputFileName ||
      summaryText ||
      (badges && badges.length > 0) ||
      (items && items.length > 0)
  );

  return (
    <div className="shrink-0">
      {/* Row 1: Segmented View Tabs + Loading + Right Slot */}
      <div className="px-3 py-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <div className="inline-flex items-center p-0.5 rounded-lg bg-[var(--bg-subtle)] border border-[var(--border-subtle)] overflow-x-auto no-scrollbar max-w-full">
            {tabs.map((tab) => {
              const isActive = tab.id === activeTab;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => onSelectTab(tab.id)}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[12px] font-medium whitespace-nowrap transition-colors cursor-pointer shrink-0 ${
                    isActive
                      ? "bg-[var(--bg-surface)] text-indigo-600 dark:text-indigo-400 shadow-sm"
                      : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  <span>{tab.label}</span>
                  {tab.badge !== undefined && tab.badge !== "" && (
                    <span
                      className={`px-1.5 py-0.5 rounded-full text-[10px] tabular-nums leading-none ${
                        isActive
                          ? "bg-[var(--accent-soft)] text-indigo-600 dark:text-indigo-400"
                          : "bg-[var(--border-subtle)]/80 text-[var(--text-muted)]"
                      }`}
                    >
                      {typeof tab.badge === "number"
                        ? tab.badge.toLocaleString()
                        : tab.badge}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
          {loading && (
            <RefreshCw className="w-3.5 h-3.5 text-indigo-500 animate-spin shrink-0" />
          )}
        </div>

        {rightSlot && (
          <div className="flex items-center gap-2 shrink-0">{rightSlot}</div>
        )}
      </div>

      {/* Row 2: Output Manifest Strip */}
      {showManifest && (
        <div className="px-3 py-1.5 border-b border-[var(--border-subtle)] bg-[var(--accent-soft)]/45 space-y-1.5">
          {(outputFileName || summaryText || (badges && badges.length > 0)) && (
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11.5px] text-[var(--text-secondary)]">
              <FileCheck2 className="w-3.5 h-3.5 text-indigo-500 shrink-0" />
              {outputFileName && (
                <span className="font-semibold text-[var(--text-primary)] truncate max-w-full sm:max-w-[320px]">
                  {outputFileName}
                </span>
              )}
              {summaryText && (
                <span className="text-[var(--text-secondary)]">{summaryText}</span>
              )}
              {badges &&
                badges.length > 0 &&
                badges.map((badge, idx) => (
                  <span
                    key={`${badge}-${idx}`}
                    className="inline-flex items-center px-1.5 py-0.5 rounded bg-[var(--bg-surface)]/80 border border-[var(--border-subtle)] text-[10.5px] font-medium text-[var(--text-secondary)] shrink-0"
                  >
                    {badge}
                  </span>
                ))}
            </div>
          )}

          {items && items.length > 0 && (
            <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-0.5">
              {items.map((item) => {
                const isActive = item.id === activeItemId;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => onSelectItem?.(item.id)}
                    className={`inline-flex items-center gap-1.5 h-6 px-2 rounded-md border text-[11px] font-medium whitespace-nowrap transition-colors shrink-0 ${
                      onSelectItem ? "cursor-pointer" : "cursor-default"
                    } ${
                      isActive
                        ? "border-indigo-500/50 bg-[var(--bg-surface)] text-indigo-600 dark:text-indigo-400 shadow-xs"
                        : "border-[var(--border-subtle)] bg-[var(--bg-surface)]/60 text-[var(--text-secondary)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    <span className="max-w-[160px] truncate">{item.label}</span>
                    {item.count !== undefined && (
                      <span
                        className={`tabular-nums text-[10px] ${
                          isActive
                            ? "text-indigo-500 dark:text-indigo-400"
                            : "text-[var(--text-muted)]"
                        }`}
                      >
                        {item.count.toLocaleString()}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
