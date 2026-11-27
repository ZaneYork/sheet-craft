import React from "react";
import { FileSpreadsheet, X } from "lucide-react";
import { MODULES } from "@/components/LayoutShell";
import { extractFileName } from "@/lib/tauri";
import type { ModuleId } from "@/types/sheet";

interface QuickActionModalProps {
  files: string[];
  onSelectModule: (moduleId: ModuleId) => void;
  onClose: () => void;
}

export const QuickActionModal: React.FC<QuickActionModalProps> = ({
  files,
  onSelectModule,
  onClose,
}) => {
  if (files.length === 0) return null;

  const isMulti = files.length > 1;
  const firstName = extractFileName(files[0]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div
        className="fixed inset-0 bg-black/40 backdrop-blur-[1.5px]"
        onClick={onClose}
      />
      <div className="relative z-10 w-full max-w-md rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] shadow-2xl overflow-hidden">
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-[var(--border-subtle)]">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-[var(--accent-soft)] text-indigo-600 dark:text-indigo-400 shrink-0">
              <FileSpreadsheet className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h2 className="text-[14px] font-semibold leading-tight">
                选择处理方式
              </h2>
              <p className="text-[11.5px] text-[var(--text-muted)] truncate">
                {isMulti
                  ? `已收到 ${files.length} 个表格文件（${firstName} 等）`
                  : firstName}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-[var(--text-muted)] hover:bg-[var(--bg-hover)] cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-4 grid grid-cols-2 gap-2">
          {MODULES.map((mod) => {
            const Icon = mod.icon;
            const highlight = isMulti && mod.id === "merge";
            return (
              <button
                key={mod.id}
                type="button"
                onClick={() => onSelectModule(mod.id)}
                className={`p-3 rounded-xl border text-left transition-all cursor-pointer ${
                  highlight
                    ? "border-indigo-500 bg-[var(--accent-soft)]"
                    : "border-[var(--border-subtle)] bg-[var(--bg-canvas)] hover:border-indigo-500/60 hover:bg-[var(--bg-hover)]"
                }`}
              >
                <div className="flex items-center gap-2 text-[13px] font-semibold text-[var(--text-primary)]">
                  <Icon className="w-4 h-4 text-indigo-500 shrink-0" />
                  <span>{mod.label}</span>
                </div>
                <p className="mt-1 text-[11px] text-[var(--text-muted)] line-clamp-2 leading-snug">
                  {mod.id === "merge" && isMulti
                    ? `将全部 ${files.length} 个文件直接加入合并队列`
                    : mod.description}
                </p>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
};
