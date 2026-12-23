import { useCallback, useEffect, useState } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import type {
  ContextMenuStatus,
  InputOptions,
  LaunchAction,
  LoadedFileState,
  ModuleId,
  PlatformInfo,
  PresetItem,
  ThemeMode,
} from "@/types/sheet";
import {
  deletePreset,
  exportPresetsJson,
  getContextMenuStatus,
  getPlatformInfo,
  importPresetsJson,
  installContextMenu,
  isLocalWebRuntime,
  isNativeTauri,
  isTauriRuntime,
  listenLaunchActionReady,
  listPresets,
  pickTableFiles,
  previewFile,
  savePreset,
  takeAndroidIntentAction,
  takePendingLaunchAction,
  uninstallContextMenu,
  uploadLocalWebFile,
} from "@/lib/tauri";
import { LayoutShell } from "@/components/LayoutShell";
import { PresetDrawer } from "@/components/PresetDrawer";
import { UpdateModal } from "@/components/UpdateModal";
import { ContextMenuModal } from "@/components/ContextMenuModal";
import { QuickActionModal } from "@/components/QuickActionModal";
import {
  checkForUpdates,
  getCurrentAppVersion,
  type UpdateCheckResult,
} from "@/lib/updater";
import { SplitWorkspace } from "@/features/SplitWorkspace";
import { MergeWorkspace } from "@/features/MergeWorkspace";
import { ConvertWorkspace } from "@/features/ConvertWorkspace";
import { CleanWorkspace } from "@/features/CleanWorkspace";
import { ReconcileWorkspace } from "@/features/ReconcileWorkspace";
import { ValidateWorkspace } from "@/features/ValidateWorkspace";

const DEFAULT_OPTIONS: InputOptions = {
  hasHeader: true,
  headerRowIndex: 0,
  headerRowCount: 0,
  previewLimit: 150,
  sheetName: null,
  selectedSheets: null,
  includeSheetCol: false,
  encoding: null,
  delimiter: null,
};

export function App() {
  const [activeModule, setActiveModule] = useState<ModuleId>("split");
  const [theme, setTheme] = useState<ThemeMode>(() => {
    const saved = localStorage.getItem("sheetcraft_theme");
    return saved === "light" || saved === "dark" || saved === "system"
      ? saved
      : "system";
  });
  const [platform, setPlatform] = useState<PlatformInfo>({
    os: "macos",
    isMobile: false,
    supportsDragDrop: true,
    defaultZipMultiFile: false,
  });

  const [file, setFile] = useState<LoadedFileState | null>(null);
  const [mergeFiles, setMergeFiles] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [presets, setPresets] = useState<PresetItem[]>([]);
  const [appliedPreset, setAppliedPreset] = useState<PresetItem | null>(null);
  const [presetDrawerOpen, setPresetDrawerOpen] = useState(false);
  const [appVersion, setAppVersion] = useState("0.1.8");
  const [updateModalOpen, setUpdateModalOpen] = useState(false);
  const [updateChecking, setUpdateChecking] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<UpdateCheckResult | null>(null);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const [contextMenuOpen, setContextMenuOpen] = useState(false);
  const [contextMenuStatus, setContextMenuStatus] = useState<ContextMenuStatus | null>(null);
  const [contextMenuBusy, setContextMenuBusy] = useState(false);
  const [quickActionFiles, setQuickActionFiles] = useState<string[]>([]);
  const [toast, setToast] = useState<{ text: string; isError?: boolean } | null>(null);

  const showToast = useCallback((text: string, isError = false) => {
    setToast({ text, isError });
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 3500);
    return () => window.clearTimeout(timer);
  }, [toast]);

  // Apply light / dark / system theme
  useEffect(() => {
    localStorage.setItem("sheetcraft_theme", theme);
    const root = document.documentElement;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");

    const apply = () => {
      const dark = theme === "dark" || (theme === "system" && mq.matches);
      root.classList.toggle("dark", dark);
    };

    apply();
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, [theme]);

  const runUpdateCheck = useCallback(
    async (osName: string, archName = "", silent = false) => {
      setUpdateChecking(true);
      setUpdateError(null);
      try {
        const res = await checkForUpdates(osName, archName);
        setUpdateInfo(res);
        setAppVersion(res.currentVersion);
        if (!silent && !res.hasUpdate) {
          showToast(`当前已是最新版本 (v${res.currentVersion})`);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!silent) {
          setUpdateError(msg);
        }
      } finally {
        setUpdateChecking(false);
      }
    },
    [showToast]
  );

  useEffect(() => {
    getCurrentAppVersion().then(setAppVersion).catch(() => {});
    listPresets().then(setPresets).catch(() => {});
    getContextMenuStatus().then(setContextMenuStatus).catch(() => {});
    let silentTimer: number | undefined;
    getPlatformInfo()
      .then((info) => {
        setPlatform(info);
        // Gentle non-blocking background update check 2.5s after launch
        silentTimer = window.setTimeout(() => {
          void runUpdateCheck(info.os, info.arch ?? "", true);
        }, 2500);
      })
      .catch(() => {});
    return () => {
      if (silentTimer) window.clearTimeout(silentTimer);
    };
  }, [runUpdateCheck]);

  const loadPath = useCallback(
    async (path: string, customOptions?: Partial<InputOptions>) => {
      setLoading(true);
      try {
        const mergedOptions: InputOptions = customOptions
          ? {
              ...DEFAULT_OPTIONS,
              ...customOptions,
            }
          : { ...DEFAULT_OPTIONS };
        const preview = await previewFile(path, mergedOptions);
        setFile({
          path,
          options: {
            ...mergedOptions,
            headerRowIndex: mergedOptions.headerRowIndex,
            headerRowCount: mergedOptions.headerRowCount,
            selectedSheets: mergedOptions.selectedSheets ?? null,
            includeSheetCol: Boolean(mergedOptions.includeSheetCol),
            sheetName: preview.inspection.activeSheet,
            encoding: mergedOptions.encoding ?? preview.inspection.detectedEncoding,
            delimiter: mergedOptions.delimiter ?? preview.inspection.detectedDelimiter,
          },
          preview,
        });
      } catch (err) {
        showToast(String(err), true);
      } finally {
        setLoading(false);
      }
    },
    [showToast]
  );

  // Desktop native Tauri drag-and-drop listener
  useEffect(() => {
    if (!isNativeTauri() || !platform.supportsDragDrop) return;
    let unlisten: (() => void) | undefined;

    getCurrentWebview()
      .onDragDropEvent((event) => {
        if (event.payload.type === "enter" || event.payload.type === "over") {
          setIsDragging(true);
        } else if (event.payload.type === "leave") {
          setIsDragging(false);
        } else if (event.payload.type === "drop") {
          setIsDragging(false);
          const dropped = event.payload.paths;
          if (dropped.length === 0) return;

          if (activeModule === "merge") {
            setMergeFiles((prev) => {
              const next = [...prev];
              for (const p of dropped) {
                if (!next.includes(p)) next.push(p);
              }
              return next;
            });
          } else {
            void loadPath(dropped[0]);
          }
        }
      })
      .then((fn) => {
        unlisten = fn;
      })
      .catch(() => {});

    return () => {
      unlisten?.();
    };
  }, [platform.supportsDragDrop, activeModule, loadPath]);

  // Linux local-web mode HTML5 drag-and-drop (streams dropped files to localhost temp dir)
  useEffect(() => {
    if (!isLocalWebRuntime() || !platform.supportsDragDrop) return;

    const onDragOver = (e: DragEvent) => {
      e.preventDefault();
      setIsDragging(true);
    };
    const onDragLeave = (e: DragEvent) => {
      if (e.relatedTarget === null) {
        setIsDragging(false);
      }
    };
    const onDrop = (e: DragEvent) => {
      e.preventDefault();
      setIsDragging(false);
      const files = Array.from(e.dataTransfer?.files ?? []);
      if (files.length === 0) return;
      void (async () => {
        try {
          setLoading(true);
          if (activeModule === "merge") {
            const uploadedPaths: string[] = [];
            for (const f of files) {
              const res = await uploadLocalWebFile(f);
              uploadedPaths.push(res.path);
            }
            setMergeFiles((prev) => {
              const next = [...prev];
              for (const p of uploadedPaths) {
                if (!next.includes(p)) next.push(p);
              }
              return next;
            });
          } else {
            const res = await uploadLocalWebFile(files[0]);
            await loadPath(res.path);
          }
        } catch (err) {
          showToast(`拖入文件失败：${String(err)}`, true);
        } finally {
          setLoading(false);
        }
      })();
    };

    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("drop", onDrop);
    return () => {
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("drop", onDrop);
    };
  }, [platform.supportsDragDrop, activeModule, loadPath, showToast]);

  const handlePickFile = useCallback(async () => {
    if (!isTauriRuntime()) {
      showToast("请在桌面端或 Android 客户端中选择本地表格文件", true);
      return;
    }
    try {
      const files = await pickTableFiles(false);
      if (files.length > 0) {
        await loadPath(files[0]);
      }
    } catch (err) {
      showToast(`打开文件选择器失败：${String(err)}`, true);
    }
  }, [loadPath, showToast]);

  const handleClearFile = useCallback(() => {
    setFile(null);
  }, []);

  const applyLaunchAction = useCallback(
    (action: LaunchAction | null) => {
      if (!action) return;
      const { module: targetModule, pickAction, files: incoming } = action;

      // Explicit module from desktop cascading context menu or Android multi-file share
      if (targetModule) {
        setActiveModule(targetModule);
        if (targetModule === "merge" && incoming.length > 0) {
          setMergeFiles((prev) => {
            const next = [...prev];
            for (const f of incoming) {
              if (!next.includes(f)) next.push(f);
            }
            return next;
          });
          showToast(`已将 ${incoming.length} 个文件加入智能合并队列`);
        } else if (incoming.length > 0) {
          void loadPath(incoming[0]);
        }
        return;
      }

      if (incoming.length === 0) return;

      // Multi-file launch without explicit module: go straight to Merge unless pickAction requested
      if (incoming.length > 1 && !pickAction) {
        setActiveModule("merge");
        setMergeFiles((prev) => {
          const next = [...prev];
          for (const f of incoming) {
            if (!next.includes(f)) next.push(f);
          }
          return next;
        });
        showToast(`已导入 ${incoming.length} 个文件至智能合并队列`);
        return;
      }

      // Single-entry quick action (macOS Finder Quick Action / Open With / Android Intent)
      if (pickAction) {
        setQuickActionFiles(incoming);
        return;
      }

      void loadPath(incoming[0]);
    },
    [loadPath, showToast]
  );

  // Consume startup & runtime launch actions (Desktop CLI / Single-Instance / macOS Opened / Android Intent)
  useEffect(() => {
    const consumeDesktop = () => {
      void takePendingLaunchAction()
        .then(applyLaunchAction)
        .catch(() => {});
    };

    const consumeAndroid = () => {
      const intentAction = takeAndroidIntentAction();
      if (intentAction) {
        applyLaunchAction(intentAction);
      }
    };

    consumeDesktop();
    consumeAndroid();

    let unlisten: (() => void) | undefined;
    listenLaunchActionReady(consumeDesktop)
      .then((fn) => {
        unlisten = fn;
      })
      .catch(() => {});

    window.addEventListener("sheetcraft-android-intent", consumeAndroid);
    return () => {
      unlisten?.();
      window.removeEventListener("sheetcraft-android-intent", consumeAndroid);
    };
  }, [applyLaunchAction]);

  const handleSelectQuickActionModule = (modId: ModuleId) => {
    const filesToOpen = quickActionFiles;
    setQuickActionFiles([]);
    setActiveModule(modId);
    if (modId === "merge") {
      setMergeFiles((prev) => {
        const next = [...prev];
        for (const f of filesToOpen) {
          if (!next.includes(f)) next.push(f);
        }
        return next;
      });
      showToast(`已将 ${filesToOpen.length} 个文件加入智能合并队列`);
    } else if (filesToOpen.length > 0) {
      void loadPath(filesToOpen[0]);
    }
  };

  const handleOpenContextMenuModal = () => {
    setContextMenuOpen(true);
    getContextMenuStatus().then(setContextMenuStatus).catch(() => {});
  };

  const handleInstallContextMenu = async () => {
    setContextMenuBusy(true);
    try {
      const next = await installContextMenu();
      setContextMenuStatus(next);
      showToast("已成功注册桌面右键快捷菜单");
    } catch (err) {
      showToast(String(err), true);
    } finally {
      setContextMenuBusy(false);
    }
  };

  const handleUninstallContextMenu = async () => {
    setContextMenuBusy(true);
    try {
      const next = await uninstallContextMenu();
      setContextMenuStatus(next);
      showToast("已卸载桌面右键快捷菜单");
    } catch (err) {
      showToast(String(err), true);
    } finally {
      setContextMenuBusy(false);
    }
  };

  const handleChangeInputOptions = useCallback(
    (patch: Partial<InputOptions>) => {
      if (!file) return;
      const nextOptions: InputOptions = {
        ...file.options,
        ...patch,
      };
      if ("selectedSheets" in patch) {
        nextOptions.selectedSheets = patch.selectedSheets ?? null;
      }
      void loadPath(file.path, nextOptions);
    },
    [file, loadPath]
  );

  const handleCycleTheme = () => {
    setTheme((prev) =>
      prev === "system" ? "light" : prev === "light" ? "dark" : "system"
    );
  };

  const handleSavePreset = async (
    name: string,
    config: Record<string, unknown>
  ) => {
    const now = new Date().toISOString();
    const item: PresetItem = {
      id: `preset_${Date.now()}`,
      name,
      module: activeModule,
      description: `适用于 ${file?.preview.inspection.fileName ?? "通用表格"}`,
      schemaVersion: 1,
      createdAt: now,
      updatedAt: now,
      config,
    };
    try {
      const next = await savePreset(item);
      setPresets(next);
      showToast(`已保存预设「${name}」`);
    } catch (err) {
      showToast(`保存预设失败：${String(err)}`, true);
    }
  };

  const handleDeletePreset = async (id: string) => {
    try {
      const next = await deletePreset(id);
      setPresets(next);
      showToast("已删除预设");
    } catch (err) {
      showToast(String(err), true);
    }
  };

  const handleApplyPreset = (preset: PresetItem) => {
    setActiveModule(preset.module);
    setAppliedPreset({ ...preset, config: { ...preset.config } });
    showToast(`已应用预设「${preset.name}」`);
  };

  const handleImportPresets = async () => {
    if (!isTauriRuntime()) {
      showToast("请在 Tauri 应用中导入 JSON 预设文件", true);
      return;
    }
    try {
      const next = await importPresetsJson();
      if (next) {
        setPresets(next);
        showToast(`已导入预设方案（当前共 ${next.length} 个）`);
      }
    } catch (err) {
      showToast(String(err), true);
    }
  };

  const handleExportPresets = async () => {
    if (!isTauriRuntime()) {
      showToast("请在 Tauri 应用中导出 JSON 预设文件", true);
      return;
    }
    try {
      const count = await exportPresetsJson();
      if (count !== null) {
        showToast(`已导出 ${count} 个预设方案为 JSON`);
      }
    } catch (err) {
      showToast(String(err), true);
    }
  };

  const handleOpenUpdates = () => {
    setUpdateModalOpen(true);
    if (!updateInfo && !updateChecking) {
      void runUpdateCheck(platform.os, platform.arch ?? "", false);
    }
  };

  return (
    <LayoutShell
      activeModule={activeModule}
      onSelectModule={setActiveModule}
      theme={theme}
      onCycleTheme={handleCycleTheme}
      presetCount={presets.length}
      onOpenPresets={() => setPresetDrawerOpen(true)}
      contextMenuInstalled={Boolean(contextMenuStatus?.installed)}
      onOpenContextMenu={handleOpenContextMenuModal}
      appVersion={appVersion}
      hasUpdate={Boolean(updateInfo?.hasUpdate)}
      onOpenUpdates={handleOpenUpdates}
      platform={platform}
    >
      {activeModule === "split" && (
        <SplitWorkspace
          file={file}
          platform={platform}
          isDragging={isDragging}
          loading={loading}
          appliedPreset={appliedPreset?.module === "split" ? appliedPreset.config : null}
          onPickFile={() => void handlePickFile()}
          onClearFile={handleClearFile}
          onChangeInputOptions={handleChangeInputOptions}
          onSavePreset={(name, cfg) => void handleSavePreset(name, cfg)}
          onNotify={showToast}
        />
      )}

      {activeModule === "merge" && (
        <MergeWorkspace
          files={mergeFiles}
          platform={platform}
          isDragging={isDragging}
          appliedPreset={appliedPreset?.module === "merge" ? appliedPreset.config : null}
          onChangeFiles={setMergeFiles}
          onSavePreset={(name, cfg) => void handleSavePreset(name, cfg)}
          onNotify={showToast}
        />
      )}

      {activeModule === "convert" && (
        <ConvertWorkspace
          file={file}
          platform={platform}
          isDragging={isDragging}
          loading={loading}
          appliedPreset={appliedPreset?.module === "convert" ? appliedPreset.config : null}
          onPickFile={() => void handlePickFile()}
          onClearFile={handleClearFile}
          onChangeInputOptions={handleChangeInputOptions}
          onSavePreset={(name, cfg) => void handleSavePreset(name, cfg)}
          onNotify={showToast}
        />
      )}

      {activeModule === "clean" && (
        <CleanWorkspace
          file={file}
          platform={platform}
          isDragging={isDragging}
          loading={loading}
          appliedPreset={appliedPreset?.module === "clean" ? appliedPreset.config : null}
          onPickFile={() => void handlePickFile()}
          onClearFile={handleClearFile}
          onChangeInputOptions={handleChangeInputOptions}
          onSavePreset={(name, cfg) => void handleSavePreset(name, cfg)}
          onNotify={showToast}
        />
      )}

      {activeModule === "reconcile" && (
        <ReconcileWorkspace
          defaultMainFile={file}
          platform={platform}
          appliedPreset={appliedPreset?.module === "reconcile" ? appliedPreset.config : null}
          onSavePreset={(name, cfg) => void handleSavePreset(name, cfg)}
          onNotify={showToast}
        />
      )}

      {activeModule === "validate" && (
        <ValidateWorkspace
          file={file}
          platform={platform}
          isDragging={isDragging}
          loading={loading}
          appliedPreset={appliedPreset?.module === "validate" ? appliedPreset.config : null}
          onPickFile={() => void handlePickFile()}
          onClearFile={handleClearFile}
          onChangeInputOptions={handleChangeInputOptions}
          onSavePreset={(name, cfg) => void handleSavePreset(name, cfg)}
          onNotify={showToast}
        />
      )}

      <PresetDrawer
        open={presetDrawerOpen}
        presets={presets}
        activeModule={activeModule}
        onClose={() => setPresetDrawerOpen(false)}
        onApplyPreset={handleApplyPreset}
        onDeletePreset={(id) => void handleDeletePreset(id)}
        onImportPresets={() => void handleImportPresets()}
        onExportPresets={() => void handleExportPresets()}
      />

      <UpdateModal
        open={updateModalOpen}
        appVersion={appVersion}
        checking={updateChecking}
        info={updateInfo}
        error={updateError}
        onClose={() => setUpdateModalOpen(false)}
        onRecheck={() => void runUpdateCheck(platform.os, platform.arch ?? "", false)}
        onNotify={showToast}
      />

      <ContextMenuModal
        open={contextMenuOpen}
        status={contextMenuStatus}
        busy={contextMenuBusy}
        onClose={() => setContextMenuOpen(false)}
        onInstall={() => void handleInstallContextMenu()}
        onUninstall={() => void handleUninstallContextMenu()}
      />

      <QuickActionModal
        files={quickActionFiles}
        onSelectModule={handleSelectQuickActionModule}
        onClose={() => setQuickActionFiles([])}
      />

      {toast && (
        <div className="fixed bottom-16 left-1/2 -translate-x-1/2 z-50 px-3.5 py-2 rounded-lg text-[12.5px] font-medium shadow-lg border transition-all bg-[var(--bg-surface)] border-[var(--border-strong)] text-[var(--text-primary)] max-w-[90vw] truncate">
          <span className={toast.isError ? "text-rose-500" : ""}>{toast.text}</span>
        </div>
      )}
    </LayoutShell>
  );
}

export default App;
