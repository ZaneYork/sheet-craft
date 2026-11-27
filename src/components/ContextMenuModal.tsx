import React from "react";
import {
  CheckCircle2,
  ChevronRight,
  FolderCog,
  MousePointerClick,
  RefreshCw,
  Trash2,
  X,
} from "lucide-react";
import type { ContextMenuStatus } from "@/types/sheet";

interface ContextMenuModalProps {
  open: boolean;
  status: ContextMenuStatus | null;
  busy: boolean;
  onClose: () => void;
  onInstall: () => void;
  onUninstall: () => void;
}

export const ContextMenuModal: React.FC<ContextMenuModalProps> = ({
  open,
  status,
  busy,
  onClose,
  onInstall,
  onUninstall,
}) => {
  if (!open) return null;

  const entryLabel = status?.menuEntryLabel ?? "用 SheetCraft 处理";
  const subItems = status?.subItems ?? [
    "智能拆分",
    "智能合并（加入队列）",
    "格式转换",
    "清洗处理",
    "双表核对（作为主表）",
    "校验汇总",
  ];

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
            <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-[var(--accent-soft)] text-indigo-600 dark:text-indigo-400">
              <MousePointerClick className="w-4 h-4" />
            </div>
            <div>
              <h2 className="text-[14px] font-semibold leading-tight">
                桌面右键快捷菜单
              </h2>
              <p className="text-[11.5px] text-[var(--text-muted)]">
                单一主入口 + 6 大功能二级级联菜单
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
          {/* Status Banner */}
          <div
            className={`p-3 rounded-xl border flex items-center justify-between gap-2 ${
              status?.installed
                ? "border-emerald-500/30 bg-emerald-500/8"
                : "border-[var(--border-subtle)] bg-[var(--bg-canvas)]"
            }`}
          >
            <div className="flex items-center gap-2 text-[12.5px] font-medium">
              {status?.installed ? (
                <>
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                  <span className="text-emerald-700 dark:text-emerald-300">
                    已注册到系统右键菜单
                  </span>
                </>
              ) : (
                <>
                  <FolderCog className="w-4 h-4 text-[var(--text-muted)] shrink-0" />
                  <span className="text-[var(--text-secondary)]">
                    尚未注册桌面右键菜单
                  </span>
                </>
              )}
            </div>
            <span className="px-2 py-0.5 rounded-md text-[11px] bg-[var(--bg-subtle)] text-[var(--text-muted)] uppercase">
              {status?.platform ?? "DESKTOP"}
            </span>
          </div>

          {/* Cascading Menu Visual Preview */}
          <div className="space-y-1.5">
            <div className="text-[11.5px] font-medium text-[var(--text-muted)]">
              菜单结构预览（支持 .xlsx / .xls / .xlsb / .ods / .csv / .txt）
            </div>
            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3 space-y-2">
              <div className="flex items-center justify-between px-2.5 py-1.5 rounded-lg bg-[var(--accent-soft)] text-indigo-700 dark:text-indigo-300 text-[12.5px] font-medium">
                <span>{entryLabel}</span>
                <ChevronRight className="w-3.5 h-3.5 shrink-0" />
              </div>
              <div className="ml-4 pl-3 border-l border-[var(--border-strong)] space-y-1">
                {subItems.map((item) => (
                  <div
                    key={item}
                    className="px-2 py-1 rounded-md text-[12px] text-[var(--text-secondary)] bg-[var(--bg-surface)] border border-[var(--border-subtle)]/70"
                  >
                    {item}
                  </div>
                ))}
              </div>
            </div>
          </div>

          {status?.detail && (
            <p className="text-[11.5px] text-[var(--text-muted)] leading-relaxed">
              {status.detail}
            </p>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3 border-t border-[var(--border-subtle)] bg-[var(--bg-canvas)] flex flex-wrap items-center justify-between gap-2">
          {status?.installed ? (
            <button
              type="button"
              disabled={busy}
              onClick={onUninstall}
              className="inline-flex items-center gap-1.5 h-8 px-3 rounded-lg border border-rose-500/30 bg-rose-500/8 hover:bg-rose-500/15 text-rose-600 dark:text-rose-400 disabled:opacity-50 text-[12px] font-medium cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5" />
              <span>卸载菜单</span>
            </button>
          ) : (
            <span className="text-[11.5px] text-[var(--text-muted)]">
              仅写入当前用户配置，无需管理员权限
            </span>
          )}

          <button
            type="button"
            disabled={busy || (status !== null && !status.supported)}
            onClick={onInstall}
            className="inline-flex items-center gap-1.5 h-8 px-3.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white text-[12px] font-medium cursor-pointer"
          >
            {busy && <RefreshCw className="w-3.5 h-3.5 animate-spin" />}
            <span>{status?.installed ? "重新注册 / 更新路径" : "一键注册右键菜单"}</span>
          </button>
        </div>
      </div>
    </div>
  );
};
