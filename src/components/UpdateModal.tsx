import React from "react";
import {
  AlertCircle,
  CheckCircle2,
  Download,
  ExternalLink,
  RefreshCw,
  Sparkles,
  X,
} from "lucide-react";
import { BrandMark } from "@/components/LayoutShell";
import { MarkdownView } from "@/components/MarkdownView";
import {
  GITHUB_RELEASES_URL,
  type UpdateCheckResult,
} from "@/lib/updater";
import { formatBytes, openExternalUrl } from "@/lib/tauri";

interface UpdateModalProps {
  open: boolean;
  appVersion: string;
  checking: boolean;
  info: UpdateCheckResult | null;
  error: string | null;
  onClose: () => void;
  onRecheck: () => void;
  onNotify: (msg: string, isError?: boolean) => void;
}

export const UpdateModal: React.FC<UpdateModalProps> = ({
  open,
  appVersion,
  checking,
  info,
  error,
  onClose,
  onRecheck,
  onNotify,
}) => {
  if (!open) return null;

  const handleOpenUrl = async (url: string) => {
    try {
      await openExternalUrl(url);
    } catch (err) {
      onNotify(String(err), true);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div
        className="fixed inset-0 bg-black/40 backdrop-blur-[1.5px]"
        onClick={onClose}
      />
      <div className="relative z-10 w-full max-w-md rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] shadow-2xl overflow-hidden">
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-[var(--border-subtle)]">
          <div className="flex items-center gap-2.5">
            <BrandMark className="h-7 w-7" />
            <div>
              <h2 className="text-[14px] font-semibold leading-tight">
                检查更新
              </h2>
              <p className="text-[11.5px] text-[var(--text-muted)] tabular-nums">
                SheetCraft 当前版本 v{appVersion}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-[var(--text-muted)] hover:bg-[var(--bg-hover)] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="p-5 space-y-4">
          {checking && (
            <div className="flex items-center gap-3 p-3.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[13px] text-[var(--text-secondary)]">
              <RefreshCw className="w-4 h-4 text-indigo-500 animate-spin shrink-0" />
              <span>正在连接 GitHub 检查最新版本…</span>
            </div>
          )}

          {!checking && error && (
            <div className="p-3.5 rounded-xl border border-amber-500/30 bg-amber-500/8 space-y-1.5">
              <div className="flex items-center gap-2 text-[13px] font-medium text-amber-700 dark:text-amber-300">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>未能自动获取版本信息</span>
              </div>
              <p className="text-[12px] text-[var(--text-secondary)] leading-relaxed">
                {error}
              </p>
            </div>
          )}

          {!checking && !error && info && (
            <>
              {info.hasUpdate ? (
                <div className="p-3.5 rounded-xl border border-indigo-500/30 bg-[var(--accent-soft)] space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 text-[13.5px] font-semibold text-indigo-700 dark:text-indigo-300">
                      <Sparkles className="w-4 h-4 shrink-0" />
                      <span>发现新版本 {info.tagName}</span>
                    </div>
                    {info.publishedAt && (
                      <span className="text-[11px] text-[var(--text-muted)] tabular-nums">
                        {info.publishedAt.slice(0, 10)}
                      </span>
                    )}
                  </div>
                  <p className="text-[12px] text-[var(--text-secondary)] tabular-nums">
                    当前 v{info.currentVersion} → 最新 v{info.latestVersion}
                  </p>
                </div>
              ) : (
                <div className="p-3.5 rounded-xl border border-emerald-500/30 bg-emerald-500/8 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-[13px] font-medium text-emerald-700 dark:text-emerald-300">
                    <CheckCircle2 className="w-4 h-4 shrink-0" />
                    <span>当前已是最新版本（{info.tagName}）</span>
                  </div>
                  {info.publishedAt && (
                    <span className="text-[11px] text-[var(--text-muted)] tabular-nums">
                      {info.publishedAt.slice(0, 10)}
                    </span>
                  )}
                </div>
              )}

              {/* Release Notes */}
              <div className="space-y-1.5">
                <div className="text-[11.5px] font-medium text-[var(--text-muted)]">
                  版本说明（{info.releaseName}）
                </div>
                <div className="max-h-56 overflow-y-auto overscroll-contain rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5">
                  <MarkdownView
                    content={info.releaseNotes}
                    onOpenLink={(url) => void handleOpenUrl(url)}
                  />
                </div>
              </div>

              {/* Direct Platform-Matched Asset Download */}
              {info.recommendedAsset && (
                <button
                  type="button"
                  onClick={() => void handleOpenUrl(info.recommendedAsset!.downloadUrl)}
                  className="w-full flex items-center justify-between gap-2 px-3.5 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white transition-colors cursor-pointer"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <Download className="w-4 h-4 shrink-0" />
                    <div className="text-left min-w-0">
                      <div className="text-[12.5px] font-semibold truncate">
                        下载适配当前系统的安装包
                      </div>
                      <div className="text-[11px] text-indigo-100/90 truncate tabular-nums">
                        {info.recommendedAsset.name} · {formatBytes(info.recommendedAsset.size)}
                      </div>
                    </div>
                  </div>
                  <ExternalLink className="w-3.5 h-3.5 shrink-0 opacity-85" />
                </button>
              )}
            </>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3 border-t border-[var(--border-subtle)] bg-[var(--bg-canvas)] flex flex-wrap items-center justify-between gap-2">
          <button
            type="button"
            disabled={checking}
            onClick={onRecheck}
            className="inline-flex items-center gap-1.5 h-8 px-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)] disabled:opacity-50 text-[12px] font-medium text-[var(--text-secondary)] cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${checking ? "animate-spin" : ""}`} />
            <span>重新检查</span>
          </button>

          <button
            type="button"
            onClick={() =>
              void handleOpenUrl(info?.releaseUrl || GITHUB_RELEASES_URL)
            }
            className="inline-flex items-center gap-1.5 h-8 px-3.5 rounded-lg bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)] border border-[var(--border-strong)] text-[12px] font-medium text-[var(--text-primary)] cursor-pointer"
          >
            <ExternalLink className="w-3.5 h-3.5 text-indigo-500" />
            <span>前往 GitHub 页面手动下载</span>
          </button>
        </div>
      </div>
    </div>
  );
};
