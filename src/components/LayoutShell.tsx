import React, { useState } from "react";
import {
  ArrowLeftRight,
  Bookmark,
  CheckCircle2,
  DownloadCloud,
  GitCompare,
  Layers,
  Menu,
  Monitor,
  Moon,
  MousePointerClick,
  PanelLeftClose,
  PanelLeftOpen,
  Scissors,
  Sparkles,
  Sun,
  X,
} from "lucide-react";
import type { ModuleId, PlatformInfo, ThemeMode } from "@/types/sheet";

/** SheetCraft brand mark — mini version of src-tauri/icons/app-icon.svg */
export function BrandMark({ className = "h-7 w-7" }: { className?: string }) {
  const uid = React.useId().replace(/:/g, "");
  const bg = `sc-bg-${uid}`;
  const glow = `sc-glow-${uid}`;
  const tile = `sc-tile-${uid}`;
  const accent = `sc-accent-${uid}`;
  const body =
    "M512 100H700C860 100 924 164 924 324V700C924 860 860 924 700 924H324C164 924 100 860 100 700V324C100 164 164 100 324 100Z";
  return (
    <svg
      viewBox="100 100 824 824"
      className={`${className} shrink-0 drop-shadow-[0_1px_2px_rgba(30,27,75,0.35)]`}
      role="img"
      aria-label="SheetCraft"
    >
      <defs>
        <linearGradient id={bg} x1="180" y1="120" x2="844" y2="924" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#6E6BF7" />
          <stop offset="0.45" stopColor="#4F46E5" />
          <stop offset="1" stopColor="#27237A" />
        </linearGradient>
        <radialGradient id={glow} cx="260" cy="190" r="640" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#C4B5FD" stopOpacity="0.5" />
          <stop offset="1" stopColor="#A78BFA" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={tile} x1="0" y1="264" x2="0" y2="760" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#FFFFFF" />
          <stop offset="1" stopColor="#E0E7FF" />
        </linearGradient>
        <linearGradient id={accent} x1="552" y1="636" x2="790" y2="780" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#67E8F9" />
          <stop offset="0.55" stopColor="#818CF8" />
          <stop offset="1" stopColor="#D946EF" />
        </linearGradient>
      </defs>
      <path d={body} fill={`url(#${bg})`} />
      <path d={body} fill={`url(#${glow})`} />
      <g fill={`url(#${tile})`}>
        <rect x="252" y="264" width="520" height="136" rx="40" />
        <rect x="252" y="444" width="238" height="136" rx="40" fillOpacity="0.92" />
        <rect x="534" y="444" width="238" height="136" rx="40" fillOpacity="0.92" />
        <rect x="252" y="624" width="238" height="136" rx="40" />
      </g>
      <rect x="552" y="642" width="238" height="136" rx="40" fill={`url(#${accent})`} />
    </svg>
  );
}

export interface ModuleDef {
  id: ModuleId;
  label: string;
  shortLabel: string;
  description: string;
  icon: React.ComponentType<{ className?: string }>;
  badge?: string;
}

export const MODULES: ModuleDef[] = [
  {
    id: "split",
    label: "智能拆分",
    shortLabel: "拆分",
    description: "按行数、列值或日期拆分为多文件、多 Sheet 或 ZIP",
    icon: Scissors,
  },
  {
    id: "merge",
    label: "智能合并",
    shortLabel: "合并",
    description: "多文件与多 Sheet 合并，自动表头体检与对齐",
    icon: Layers,
  },
  {
    id: "convert",
    label: "格式转换",
    shortLabel: "转换",
    description: "Excel 与 CSV/TXT 互转，修复编码乱码与分隔符",
    icon: ArrowLeftRight,
  },
  {
    id: "clean",
    label: "清洗处理",
    shortLabel: "清洗",
    description: "列裁剪、筛选、查重去重、隐私脱敏与正则替换",
    icon: Sparkles,
  },
  {
    id: "reconcile",
    label: "双表核对",
    shortLabel: "核对",
    description: "可视化 VLOOKUP 关联补列、差异对账与异常提取",
    icon: GitCompare,
  },
  {
    id: "validate",
    label: "校验汇总",
    shortLabel: "校验",
    description: "身份证/手机/规则查错，以及多值展开分组汇总",
    icon: CheckCircle2,
  },
];

interface LayoutShellProps {
  activeModule: ModuleId;
  onSelectModule: (id: ModuleId) => void;
  theme: ThemeMode;
  onCycleTheme: () => void;
  presetCount: number;
  onOpenPresets: () => void;
  contextMenuInstalled?: boolean;
  onOpenContextMenu?: () => void;
  appVersion: string;
  hasUpdate: boolean;
  onOpenUpdates: () => void;
  platform: PlatformInfo;
  children: React.ReactNode;
}

export const LayoutShell: React.FC<LayoutShellProps> = ({
  activeModule,
  onSelectModule,
  theme,
  onCycleTheme,
  presetCount,
  onOpenPresets,
  contextMenuInstalled = false,
  onOpenContextMenu,
  appVersion,
  hasUpdate,
  onOpenUpdates,
  platform,
  children,
}) => {
  const [collapsed, setCollapsed] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const currentModule = MODULES.find((m) => m.id === activeModule) ?? MODULES[0];

  const ThemeIcon = theme === "light" ? Sun : theme === "dark" ? Moon : Monitor;
  const themeLabel =
    theme === "light" ? "浅色" : theme === "dark" ? "深色" : "跟随系统";

  const handleSelect = (id: ModuleId) => {
    onSelectModule(id);
    setMobileMenuOpen(false);
  };

  return (
    <div className="flex h-full w-full overflow-hidden bg-[var(--bg-canvas)] text-[var(--text-primary)]">
      {/* Desktop Sidebar */}
      <aside
        className={`hidden lg:flex flex-col border-r border-[var(--border-subtle)] bg-[var(--bg-surface)] transition-[width] duration-200 shrink-0 ${
          collapsed ? "w-[64px]" : "w-[224px]"
        }`}
      >
        {/* Brand Header */}
        <div className="flex h-13 items-center justify-between px-3.5 border-b border-[var(--border-subtle)]">
          <div className="flex items-center gap-2.5 min-w-0">
            <BrandMark className="h-7 w-7" />
            {!collapsed && (
              <div className="truncate">
                <div className="text-[13.5px] font-semibold tracking-tight leading-tight">
                  SheetCraft
                </div>
                <div className="text-[11px] text-[var(--text-muted)] leading-tight">
                  轻量表格处理工具
                </div>
              </div>
            )}
          </div>
          {!collapsed && (
            <button
              type="button"
              onClick={() => setCollapsed(true)}
              className="p-1 rounded-md text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors"
              title="收起侧边栏"
            >
              <PanelLeftClose className="w-4 h-4" />
            </button>
          )}
        </div>

        {/* Navigation Links */}
        <nav className="flex-1 overflow-y-auto px-2 py-3 space-y-0.5">
          {collapsed && (
            <button
              type="button"
              onClick={() => setCollapsed(false)}
              className="w-full flex items-center justify-center h-9 mb-2 rounded-lg text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors"
              title="展开侧边栏"
            >
              <PanelLeftOpen className="w-4 h-4" />
            </button>
          )}

          {MODULES.map((item) => {
            const Icon = item.icon;
            const isActive = item.id === activeModule;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => handleSelect(item.id)}
                title={collapsed ? item.label : undefined}
                className={`w-full flex items-center gap-2.5 rounded-lg text-[13px] font-medium transition-colors ${
                  collapsed ? "justify-center h-10 px-0" : "px-2.5 py-2"
                } ${
                  isActive
                    ? "bg-[var(--accent-soft)] text-indigo-600 dark:text-indigo-400"
                    : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Icon className="w-4 h-4 shrink-0" />
                {!collapsed && <span className="truncate">{item.label}</span>}
              </button>
            );
          })}
        </nav>

        {/* Bottom Actions */}
        <div className="border-t border-[var(--border-subtle)] p-2 space-y-1">
          <button
            type="button"
            onClick={onOpenPresets}
            title={collapsed ? "预设方案" : undefined}
            className={`w-full flex items-center gap-2.5 rounded-lg text-[13px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition-colors ${
              collapsed ? "justify-center h-9 px-0" : "px-2.5 py-2"
            }`}
          >
            <Bookmark className="w-4 h-4 shrink-0" />
            {!collapsed && (
              <>
                <span className="flex-1 text-left">预设方案</span>
                {presetCount > 0 && (
                  <span className="tabular-nums text-[11px] px-1.5 py-0.5 rounded-full bg-[var(--bg-subtle)] text-[var(--text-secondary)]">
                    {presetCount}
                  </span>
                )}
              </>
            )}
          </button>

          <button
            type="button"
            onClick={onCycleTheme}
            title={`切换主题（当前：${themeLabel}）`}
            className={`w-full flex items-center gap-2.5 rounded-lg text-[13px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition-colors ${
              collapsed ? "justify-center h-9 px-0" : "px-2.5 py-2"
            }`}
          >
            <ThemeIcon className="w-4 h-4 shrink-0" />
            {!collapsed && (
              <>
                <span className="flex-1 text-left">外观主题</span>
                <span className="text-[11px] text-[var(--text-muted)]">{themeLabel}</span>
              </>
            )}
          </button>

          {!platform.isMobile && onOpenContextMenu && (
            <button
              type="button"
              onClick={onOpenContextMenu}
              title={collapsed ? "桌面右键菜单" : undefined}
              className={`w-full flex items-center gap-2.5 rounded-lg text-[13px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition-colors cursor-pointer ${
                collapsed ? "justify-center h-9 px-0" : "px-2.5 py-2"
              }`}
            >
              <MousePointerClick className="w-4 h-4 shrink-0" />
              {!collapsed && (
                <>
                  <span className="flex-1 text-left">右键菜单</span>
                  <span
                    className={`text-[10.5px] px-1.5 py-0.5 rounded-full ${
                      contextMenuInstalled
                        ? "bg-emerald-500/12 text-emerald-600 dark:text-emerald-400"
                        : "text-[var(--text-muted)]"
                    }`}
                  >
                    {contextMenuInstalled ? "已启用" : "未启用"}
                  </span>
                </>
              )}
            </button>
          )}

          <button
            type="button"
            onClick={onOpenUpdates}
            title={collapsed ? `检查更新 (v${appVersion})` : undefined}
            className={`relative w-full flex items-center gap-2.5 rounded-lg text-[13px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition-colors cursor-pointer ${
              collapsed ? "justify-center h-9 px-0" : "px-2.5 py-2"
            }`}
          >
            <span className="relative shrink-0">
              <DownloadCloud className="w-4 h-4" />
              {hasUpdate && (
                <span className="absolute -top-0.5 -right-0.5 h-2 w-2 rounded-full bg-indigo-500 ring-2 ring-[var(--bg-surface)]" />
              )}
            </span>
            {!collapsed && (
              <>
                <span className="flex-1 text-left">检查更新</span>
                {hasUpdate ? (
                  <span className="text-[10.5px] font-medium px-1.5 py-0.5 rounded-full bg-indigo-600 text-white">
                    有新版
                  </span>
                ) : (
                  <span className="text-[11px] text-[var(--text-muted)] tabular-nums">
                    v{appVersion}
                  </span>
                )}
              </>
            )}
          </button>
        </div>
      </aside>

      {/* Main Content Area */}
      <div className="flex-1 flex flex-col min-w-0 h-full overflow-hidden">
        {/* Top Header Bar: pt-safe on outer wrapper so inner h-13 header is never squashed by Android status bar */}
        <div className="pt-safe border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] shrink-0">
          <header className="flex items-center justify-between h-13 px-3.5 sm:px-4">
            <div className="flex items-center gap-2 min-w-0">
              <button
                type="button"
                onClick={() => setMobileMenuOpen(true)}
                className="lg:hidden -ml-1.5 p-2 rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                aria-label="打开导航菜单"
              >
                <Menu className="w-5 h-5" />
              </button>
              <div className="flex items-center gap-2 min-w-0">
                <h1 className="text-[14.5px] sm:text-[14px] font-semibold tracking-tight truncate">
                  {currentModule.label}
                </h1>
                <span className="hidden sm:inline-block text-[12px] text-[var(--text-muted)] truncate">
                  {currentModule.description}
                </span>
              </div>
            </div>

            <div className="flex items-center gap-1 shrink-0">
              <span className="hidden md:inline-flex items-center px-2 py-0.5 rounded-md text-[11px] bg-[var(--bg-subtle)] text-[var(--text-muted)] border border-[var(--border-subtle)]">
                本地离线 · {platform.isMobile ? "移动模式" : platform.os.toUpperCase()}
              </span>
              <button
                type="button"
                onClick={onOpenPresets}
                className="lg:hidden inline-flex items-center gap-1 h-9 px-2.5 rounded-lg text-[12.5px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
              >
                <Bookmark className="w-4 h-4" />
                <span>预设</span>
              </button>
              <button
                type="button"
                onClick={onCycleTheme}
                className="lg:hidden inline-flex items-center justify-center h-9 w-9 rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                aria-label="切换主题"
              >
                <ThemeIcon className="w-4 h-4" />
              </button>
            </div>
          </header>
        </div>

        {/* Active Module Workspace */}
        <main className="flex-1 min-h-0 overflow-hidden flex flex-col">
          {children}
        </main>
      </div>

      {/* Mobile / Android Slide-Out Navigation Drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div
            className="fixed inset-0 bg-black/40 backdrop-blur-[1px]"
            onClick={() => setMobileMenuOpen(false)}
          />
          <div className="relative z-10 w-[264px] max-w-[82vw] h-full bg-[var(--bg-surface)] border-r border-[var(--border-subtle)] flex flex-col pt-safe pb-safe shadow-xl">
            <div className="flex items-center justify-between h-14 px-4 border-b border-[var(--border-subtle)]">
              <div className="flex items-center gap-2.5">
                <BrandMark className="h-7 w-7" />
                <div>
                  <div className="text-[14px] font-semibold leading-tight">SheetCraft</div>
                  <div className="text-[11px] text-[var(--text-muted)] leading-tight">
                    轻量表格处理工具
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setMobileMenuOpen(false)}
                className="p-2 rounded-lg text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <nav className="flex-1 overflow-y-auto p-2.5 space-y-1">
              {MODULES.map((item) => {
                const Icon = item.icon;
                const isActive = item.id === activeModule;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => handleSelect(item.id)}
                    className={`w-full flex items-center gap-3 px-3 min-h-[44px] rounded-xl text-[14px] font-medium transition-colors ${
                      isActive
                        ? "bg-[var(--accent-soft)] text-indigo-600 dark:text-indigo-400"
                        : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                    }`}
                  >
                    <Icon className="w-4 h-4 shrink-0" />
                    <div className="text-left">
                      <div>{item.label}</div>
                    </div>
                  </button>
                );
              })}
            </nav>
            <div className="border-t border-[var(--border-subtle)] p-2.5">
              <button
                type="button"
                onClick={() => {
                  setMobileMenuOpen(false);
                  onOpenUpdates();
                }}
                className="w-full flex items-center justify-between px-3 min-h-[44px] rounded-xl text-[13.5px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
              >
                <span className="inline-flex items-center gap-2.5">
                  <DownloadCloud className="w-4 h-4" />
                  <span>检查更新</span>
                </span>
                {hasUpdate ? (
                  <span className="text-[11px] px-2 py-0.5 rounded-full bg-indigo-600 text-white">
                    有新版
                  </span>
                ) : (
                  <span className="text-[11.5px] text-[var(--text-muted)] tabular-nums">
                    v{appVersion}
                  </span>
                )}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
