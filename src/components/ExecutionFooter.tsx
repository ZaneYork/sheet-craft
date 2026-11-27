import React from "react";
import {
  BookmarkPlus,
  CheckCircle2,
  Download,
  FolderOpen,
  Play,
  Square,
  X,
} from "lucide-react";
import type { PlatformInfo, ProgressUpdate, TaskResult } from "@/types/sheet";
import {
  extractFileName,
  openOutputLocation,
  pickOutputDir,
  saveExportFileAs,
} from "@/lib/tauri";

interface ExecutionFooterProps {
  platform: PlatformInfo;
  actionLabel: string;
  disabled?: boolean;
  running: boolean;
  progress: ProgressUpdate | null;
  result: TaskResult | null;
  outputDir: string | null;
  onChangeOutputDir: (dir: string | null) => void;
  onSavePreset?: () => void;
  onExecute: () => void;
  onCancel: () => void;
  onDismissResult: () => void;
}

export const ExecutionFooter: React.FC<ExecutionFooterProps> = ({
  platform,
  actionLabel,
  disabled = false,
  running,
  progress,
  result,
  outputDir,
  onChangeOutputDir,
  onSavePreset,
  onExecute,
  onCancel,
  onDismissResult,
}) => {
  const handleChooseDir = async () => {
    const dir = await pickOutputDir();
    if (dir) onChangeOutputDir(dir);
  };

  return (
    <div className="shrink-0 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] pb-safe">
      {/* Running Progress Bar */}
      {running && (
        <div className="px-4 py-2 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] space-y-1.5">
          <div className="flex items-center justify-between text-[12px]">
            <span className="font-medium text-indigo-600 dark:text-indigo-400 truncate">
              {progress?.message || "正在处理…"}
            </span>
            <span className="tabular-nums text-[var(--text-muted)] shrink-0 ml-2">
              {progress?.total
                ? `${progress.processed.toLocaleString()} / ${progress.total.toLocaleString()} (${Math.round(progress.percent)}%)`
                : progress?.processed
                  ? `已处理 ${progress.processed.toLocaleString()} 行`
                  : ""}
            </span>
          </div>
          <div className="h-1.5 w-full rounded-full bg-[var(--bg-subtle)] overflow-hidden">
            <div
              className="h-full bg-indigo-600 transition-all duration-150 rounded-full"
              style={{
                width: `${progress?.total ? Math.max(4, progress.percent) : 38}%`,
              }}
            />
          </div>
        </div>
      )}

      {/* Completed Result Banner */}
      {!running && result && (
        <div className="px-4 py-2.5 border-b border-emerald-500/25 bg-emerald-500/8 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
            <div className="min-w-0">
              <div className="text-[12.5px] font-medium text-[var(--text-primary)] truncate">
                {result.summary}
                <span className="ml-2 text-[11.5px] text-[var(--text-muted)] tabular-nums">
                  耗时 {result.elapsedMs < 1000 ? `${result.elapsedMs}ms` : `${(result.elapsedMs / 1000).toFixed(2)}s`}
                </span>
              </div>
              <div className="text-[11px] text-[var(--text-muted)] truncate">
                {result.outputPath}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {(result.isZip || result.generatedFiles.length === 1) && (
              <button
                type="button"
                onClick={() =>
                  void saveExportFileAs(
                    result.outputPath,
                    extractFileName(result.outputPath)
                  )
                }
                className="inline-flex items-center gap-1 h-7 px-2.5 rounded-md border border-emerald-600/40 bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)] text-emerald-700 dark:text-emerald-300 text-[12px] font-medium transition-colors cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                <span>另存为</span>
              </button>
            )}
            {!platform.isMobile && (
              <button
                type="button"
                onClick={() => void openOutputLocation(result.outputPath)}
                className="inline-flex items-center gap-1 h-7 px-2.5 rounded-md bg-emerald-600 hover:bg-emerald-500 text-white text-[12px] font-medium transition-colors cursor-pointer"
              >
                <FolderOpen className="w-3.5 h-3.5" />
                <span>打开输出位置</span>
              </button>
            )}
            <button
              type="button"
              onClick={onDismissResult}
              className="p-1 rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-hover)] cursor-pointer"
              title="关闭提示"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Bottom Action Bar */}
      <div className="px-4 py-2.5 flex items-center justify-between gap-3">
        {/* Output Directory Selector */}
        <div className="hidden sm:flex items-center gap-1.5 min-w-0 text-[12px] text-[var(--text-muted)]">
          <span className="shrink-0">输出：</span>
          {platform.isMobile ? (
            <span className="text-[var(--text-secondary)] truncate">
              应用导出目录（支持 ZIP 归档分享）
            </span>
          ) : (
            <>
              <span
                className="text-[var(--text-secondary)] truncate max-w-[260px] xl:max-w-[380px]"
                title={outputDir ?? "源文件同级新建时间戳目录（永不覆盖原文件）"}
              >
                {outputDir ?? "源文件同级新建时间戳目录（自动）"}
              </span>
              <button
                type="button"
                disabled={running}
                onClick={() => void handleChooseDir()}
                className="px-2 py-0.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] hover:bg-[var(--bg-hover)] text-[11.5px] text-[var(--text-secondary)] shrink-0 cursor-pointer"
              >
                更改
              </button>
              {outputDir && (
                <button
                  type="button"
                  disabled={running}
                  onClick={() => onChangeOutputDir(null)}
                  className="text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)] shrink-0 cursor-pointer"
                >
                  恢复自动
                </button>
              )}
            </>
          )}
        </div>

        <div className="flex items-center gap-2 ml-auto">
          {onSavePreset && (
            <button
              type="button"
              disabled={running}
              onClick={onSavePreset}
              className="inline-flex items-center gap-1.5 h-9 px-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] hover:bg-[var(--bg-hover)] text-[12.5px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors cursor-pointer disabled:opacity-50"
            >
              <BookmarkPlus className="w-4 h-4" />
              <span>存为预设</span>
            </button>
          )}

          {running ? (
            <button
              type="button"
              onClick={onCancel}
              className="inline-flex items-center gap-1.5 h-9 px-4 rounded-lg bg-rose-600 hover:bg-rose-500 text-white text-[13px] font-medium shadow-xs transition-colors cursor-pointer"
            >
              <Square className="w-3.5 h-3.5 fill-current" />
              <span>取消任务</span>
            </button>
          ) : (
            <button
              type="button"
              disabled={disabled}
              onClick={onExecute}
              className="inline-flex items-center gap-1.5 h-9 px-4 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white text-[13px] font-medium shadow-xs transition-colors cursor-pointer"
            >
              <Play className="w-3.5 h-3.5 fill-current" />
              <span>{actionLabel}</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
