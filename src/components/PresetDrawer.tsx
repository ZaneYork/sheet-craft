import React from "react";
import { Bookmark, Download, Trash2, Upload, X } from "lucide-react";
import type { ModuleId, PresetItem } from "@/types/sheet";
import { MODULES } from "@/components/LayoutShell";

interface PresetDrawerProps {
  open: boolean;
  presets: PresetItem[];
  activeModule: ModuleId;
  onClose: () => void;
  onApplyPreset: (preset: PresetItem) => void;
  onDeletePreset: (id: string) => void;
  onImportPresets: () => void;
  onExportPresets: () => void;
}

export const PresetDrawer: React.FC<PresetDrawerProps> = ({
  open,
  presets,
  activeModule,
  onClose,
  onApplyPreset,
  onDeletePreset,
  onImportPresets,
  onExportPresets,
}) => {
  if (!open) return null;

  const moduleLabel = (id: ModuleId) =>
    MODULES.find((m) => m.id === id)?.label ?? id;

  return (
    <div className="fixed inset-0 z-50 flex justify-end">
      <div
        className="fixed inset-0 bg-black/35 backdrop-blur-[1px]"
        onClick={onClose}
      />
      <div className="relative z-10 w-full max-w-sm h-full bg-[var(--bg-surface)] border-l border-[var(--border-subtle)] flex flex-col pt-safe pb-safe shadow-2xl">
        <div className="flex items-center justify-between h-13 px-4 border-b border-[var(--border-subtle)]">
          <div className="flex items-center gap-2">
            <Bookmark className="w-4 h-4 text-indigo-500" />
            <h2 className="text-[14px] font-semibold">预设方案</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-[var(--text-muted)] hover:bg-[var(--bg-hover)] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-3 space-y-2">
          {presets.length === 0 ? (
            <div className="py-16 text-center px-6">
              <div className="mx-auto mb-3 flex h-10 w-10 items-center justify-center rounded-xl bg-[var(--bg-subtle)] text-[var(--text-muted)]">
                <Bookmark className="w-5 h-5" />
              </div>
              <p className="text-[13px] font-medium text-[var(--text-primary)] mb-1">
                暂无保存的预设
              </p>
              <p className="text-[12px] text-[var(--text-muted)] leading-relaxed">
                在任意模块配置好规则后，点击底部的“存为预设”，即可一键复用到未来的新表格，也可导入同事分享的 JSON 预设。
              </p>
            </div>
          ) : (
            presets.map((preset) => {
              const isCurrent = preset.module === activeModule;
              return (
                <div
                  key={preset.id}
                  className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3 hover:border-indigo-500/40 transition-colors"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="text-[13px] font-medium truncate">
                          {preset.name}
                        </span>
                        <span
                          className={`px-1.5 py-0.5 rounded text-[10.5px] font-medium shrink-0 ${
                            isCurrent
                              ? "bg-[var(--accent-soft)] text-indigo-600 dark:text-indigo-400"
                              : "bg-[var(--bg-subtle)] text-[var(--text-muted)]"
                          }`}
                        >
                          {moduleLabel(preset.module)}
                        </span>
                      </div>
                      {preset.description && (
                        <p className="mt-1 text-[11.5px] text-[var(--text-muted)] line-clamp-2">
                          {preset.description}
                        </p>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={() => onDeletePreset(preset.id)}
                      className="p-1.5 rounded-md text-[var(--text-muted)] hover:text-rose-500 hover:bg-rose-500/10 transition-colors cursor-pointer"
                      title="删除预设"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                  <div className="mt-2.5 flex items-center justify-between">
                    <span className="text-[11px] text-[var(--text-muted)] tabular-nums">
                      {preset.updatedAt.slice(0, 10)}
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        onApplyPreset(preset);
                        onClose();
                      }}
                      className="px-2.5 py-1 rounded-md text-[11.5px] font-medium bg-indigo-600 text-white hover:bg-indigo-500 transition-colors cursor-pointer"
                    >
                      应用此方案
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* Footer: Import / Export JSON */}
        <div className="p-3 border-t border-[var(--border-subtle)] grid grid-cols-2 gap-2">
          <button
            type="button"
            onClick={onImportPresets}
            className="inline-flex items-center justify-center gap-1.5 h-9 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] hover:bg-[var(--bg-hover)] text-[12px] font-medium text-[var(--text-secondary)] cursor-pointer"
          >
            <Upload className="w-3.5 h-3.5" />
            <span>导入 JSON</span>
          </button>
          <button
            type="button"
            disabled={presets.length === 0}
            onClick={onExportPresets}
            className="inline-flex items-center justify-center gap-1.5 h-9 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] hover:bg-[var(--bg-hover)] disabled:opacity-40 text-[12px] font-medium text-[var(--text-secondary)] cursor-pointer"
          >
            <Download className="w-3.5 h-3.5" />
            <span>导出分享</span>
          </button>
        </div>
      </div>
    </div>
  );
};
