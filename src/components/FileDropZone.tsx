import React from "react";
import { FileSpreadsheet, FolderOpen, UploadCloud } from "lucide-react";
import type { PlatformInfo } from "@/types/sheet";

interface FileDropZoneProps {
  platform: PlatformInfo;
  isDragging?: boolean;
  loading?: boolean;
  multiple?: boolean;
  title?: string;
  subtitle?: string;
  onPickFile: () => void;
}

export const FileDropZone: React.FC<FileDropZoneProps> = ({
  platform,
  isDragging = false,
  loading = false,
  multiple = false,
  title,
  subtitle,
  onPickFile,
}) => {
  const defaultTitle = platform.supportsDragDrop
    ? multiple
      ? "拖入多个表格文件，或点击选择"
      : "拖入表格文件到这里，或点击选择"
    : multiple
      ? "点击选择多个表格文件"
      : "点击选择设备中的表格文件";

  const defaultSubtitle =
    subtitle ??
    "支持 Excel (.xlsx / .xls / .xlsb / .ods) 与文本表格 (.csv / .txt)，自动识别中文编码与分隔符";

  return (
    <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain">
      <div className="min-h-full flex items-center justify-center p-4 sm:p-8">
        <div className="w-full max-w-xl">
          <button
            type="button"
            disabled={loading}
            onClick={onPickFile}
            className={`group w-full rounded-2xl border border-dashed p-8 sm:p-12 text-center transition-all cursor-pointer focus:outline-none focus:ring-2 focus:ring-indigo-500/40 ${
              isDragging
                ? "border-indigo-500 bg-[var(--accent-soft)] scale-[1.01]"
                : "border-[var(--border-strong)] bg-[var(--bg-surface)] hover:border-indigo-500/60 hover:bg-[var(--bg-hover)]/40"
            }`}
          >
            <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-xl bg-[var(--bg-subtle)] text-indigo-600 dark:text-indigo-400 group-hover:scale-105 transition-transform">
              {platform.supportsDragDrop ? (
                <UploadCloud className="w-6 h-6" />
              ) : (
                <FolderOpen className="w-6 h-6" />
              )}
            </div>

            <h2 className="text-[15px] sm:text-[16px] font-semibold text-[var(--text-primary)] mb-1.5">
              {loading ? "正在解析文件结构…" : (title ?? defaultTitle)}
            </h2>
            <p className="text-[12.5px] text-[var(--text-secondary)] max-w-md mx-auto leading-relaxed">
              {defaultSubtitle}
            </p>

            <div className="mt-5 flex flex-wrap items-center justify-center gap-1.5">
              {["XLSX", "XLS", "XLSB", "ODS", "CSV", "TXT"].map((fmt) => (
                <span
                  key={fmt}
                  className="px-2 py-0.5 rounded-md text-[11px] font-medium bg-[var(--bg-subtle)] text-[var(--text-secondary)] border border-[var(--border-subtle)]"
                >
                  .{fmt.toLowerCase()}
                </span>
              ))}
            </div>
          </button>

          <div className="mt-6 grid grid-cols-1 sm:grid-cols-3 gap-2.5 text-left">
            {[
              {
                title: "长数字文本保真",
                desc: "自动保护身份证与银行卡号，杜绝科学计数法截断",
              },
              {
                title: "智能编码与分隔符",
                desc: "自动识别 GB18030 / UTF-8 与 | / , / Tab 分隔",
              },
              {
                title: "全本地离线处理",
                desc: "Rust 流式引擎本地运算，数据不上传云端",
              },
            ].map((tip) => (
              <div
                key={tip.title}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3"
              >
                <div className="flex items-center gap-1.5 text-[12px] font-medium text-[var(--text-primary)] mb-1">
                  <FileSpreadsheet className="w-3.5 h-3.5 text-indigo-500 shrink-0" />
                  <span>{tip.title}</span>
                </div>
                <p className="text-[11.5px] text-[var(--text-muted)] leading-snug">
                  {tip.desc}
                </p>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
};
