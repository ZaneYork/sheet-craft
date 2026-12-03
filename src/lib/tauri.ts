import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { open, save } from "@tauri-apps/plugin-dialog";
import type {
  CleanConfig,
  CleanPreviewResult,
  CleanStep,
  ContextMenuStatus,
  ConvertConfig,
  InputOptions,
  LaunchAction,
  MergeConfig,
  MergeHeaderReport,
  MergeSourceDto,
  PlatformInfo,
  PresetItem,
  ProgressUpdate,
  ReconcileConfig,
  ReconcileSummary,
  SplitConfig,
  SplitDryRunResult,
  SummarizeConfig,
  SummarizePreviewResult,
  TablePreview,
  TaskResult,
  ValidateConfig,
  ValidatePreviewResult,
  ValidationRule,
} from "@/types/sheet";

export const SUPPORTED_EXTENSIONS = ["xlsx", "xls", "xlsb", "ods", "csv", "txt"];

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export async function getPlatformInfo(): Promise<PlatformInfo> {
  if (!isTauriRuntime()) {
    const mobile =
      typeof navigator !== "undefined" && /Android|iPhone|iPad/i.test(navigator.userAgent);
    return {
      os: mobile ? "android" : "web-preview",
      arch: mobile ? "aarch64" : "x86_64",
      isMobile: mobile,
      supportsDragDrop: !mobile,
      defaultZipMultiFile: mobile,
    };
  }
  return invoke<PlatformInfo>("get_platform_info");
}

export async function takePendingLaunchAction(): Promise<LaunchAction | null> {
  if (!isTauriRuntime()) return null;
  return invoke<LaunchAction | null>("take_pending_launch_action");
}

export async function listenLaunchActionReady(
  handler: () => void
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => {};
  return listen("launch-action-ready", () => handler());
}

interface AndroidBridgeWindow extends Window {
  __SHEETCRAFT_ANDROID__?: {
    takePendingIntentFiles?: () => string;
  };
}

/** Pull any pending file(s) received via Android ACTION_VIEW / ACTION_SEND / ACTION_SEND_MULTIPLE Intent. */
export function takeAndroidIntentAction(): LaunchAction | null {
  if (typeof window === "undefined") return null;
  const bridge = (window as AndroidBridgeWindow).__SHEETCRAFT_ANDROID__;
  if (!bridge?.takePendingIntentFiles) return null;
  try {
    const raw = bridge.takePendingIntentFiles();
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { action?: string; files?: string[] };
    const files = Array.isArray(parsed.files)
      ? parsed.files.filter((f): f is string => typeof f === "string" && f.length > 0)
      : [];
    if (files.length === 0) return null;
    const isMulti = parsed.action === "send_multiple" || files.length > 1;
    return {
      module: isMulti ? "merge" : null,
      pickAction: !isMulti,
      files,
    };
  } catch {
    return null;
  }
}

export async function getContextMenuStatus(): Promise<ContextMenuStatus | null> {
  if (!isTauriRuntime()) return null;
  return invoke<ContextMenuStatus>("get_context_menu_status");
}

export async function installContextMenu(): Promise<ContextMenuStatus> {
  return invoke<ContextMenuStatus>("install_context_menu");
}

export async function uninstallContextMenu(): Promise<ContextMenuStatus> {
  return invoke<ContextMenuStatus>("uninstall_context_menu");
}

export async function pickTableFiles(multiple = false): Promise<string[]> {
  if (!isTauriRuntime()) {
    return [];
  }
  const selected = await open({
    multiple,
    directory: false,
    title: multiple ? "选择多个表格文件" : "选择表格文件",
    filters: [
      {
        name: "表格文件 (Excel / CSV / TXT)",
        extensions: SUPPORTED_EXTENSIONS,
      },
    ],
  });

  if (!selected) return [];
  return Array.isArray(selected) ? selected : [selected];
}

export async function pickOutputDir(): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  const selected = await open({
    multiple: false,
    directory: true,
    title: "选择输出文件夹",
  });
  return typeof selected === "string" ? selected : null;
}

export async function previewFile(
  path: string,
  options?: Partial<InputOptions>,
  displayName?: string
): Promise<TablePreview> {
  const fullOptions: InputOptions = {
    hasHeader: options?.hasHeader ?? true,
    headerRowIndex: options?.headerRowIndex ?? 0,
    previewLimit: options?.previewLimit ?? 150,
    sheetName: options?.sheetName ?? null,
    encoding: options?.encoding ?? null,
    delimiter: options?.delimiter ?? null,
  };

  if (!isTauriRuntime()) {
    throw new Error("请在桌面端或 Android 客户端中打开本地表格文件");
  }

  return invoke<TablePreview>("preview_file", {
    path,
    displayName: displayName ?? null,
    options: fullOptions,
  });
}

export async function dryRunSplit(
  path: string,
  inputOptions: InputOptions,
  config: SplitConfig,
  displayName?: string
): Promise<SplitDryRunResult> {
  return invoke<SplitDryRunResult>("dry_run_split_cmd", {
    path,
    displayName: displayName ?? null,
    inputOptions,
    config,
  });
}

export async function executeSplit(params: {
  taskId: string;
  path: string;
  displayName?: string;
  inputOptions: InputOptions;
  config: SplitConfig;
  outputDir?: string | null;
}): Promise<TaskResult> {
  return invoke<TaskResult>("execute_split_cmd", {
    taskId: params.taskId,
    path: params.path,
    displayName: params.displayName ?? null,
    inputOptions: params.inputOptions,
    config: params.config,
    outputDir: params.outputDir ?? null,
  });
}

export async function inspectMerge(
  sources: MergeSourceDto[],
  allSheets: boolean
): Promise<MergeHeaderReport> {
  return invoke<MergeHeaderReport>("inspect_merge_cmd", {
    sources,
    allSheets,
  });
}

export async function executeMerge(params: {
  taskId: string;
  sources: MergeSourceDto[];
  config: MergeConfig;
  outputDir?: string | null;
}): Promise<TaskResult> {
  return invoke<TaskResult>("execute_merge_cmd", {
    taskId: params.taskId,
    sources: params.sources,
    config: params.config,
    outputDir: params.outputDir ?? null,
  });
}

export async function executeConvert(params: {
  taskId: string;
  path: string;
  displayName?: string;
  inputOptions: InputOptions;
  config: ConvertConfig;
  outputDir?: string | null;
}): Promise<TaskResult> {
  return invoke<TaskResult>("execute_convert_cmd", {
    taskId: params.taskId,
    path: params.path,
    displayName: params.displayName ?? null,
    inputOptions: params.inputOptions,
    config: params.config,
    outputDir: params.outputDir ?? null,
  });
}

export async function previewClean(params: {
  path: string;
  displayName?: string;
  inputOptions: InputOptions;
  steps: CleanStep[];
  limit?: number;
}): Promise<CleanPreviewResult> {
  return invoke<CleanPreviewResult>("preview_clean_cmd", {
    path: params.path,
    displayName: params.displayName ?? null,
    inputOptions: params.inputOptions,
    steps: params.steps,
    limit: params.limit ?? 150,
  });
}

export async function executeClean(params: {
  taskId: string;
  path: string;
  displayName?: string;
  inputOptions: InputOptions;
  config: CleanConfig;
  outputDir?: string | null;
}): Promise<TaskResult> {
  return invoke<TaskResult>("execute_clean_cmd", {
    taskId: params.taskId,
    path: params.path,
    displayName: params.displayName ?? null,
    inputOptions: params.inputOptions,
    config: params.config,
    outputDir: params.outputDir ?? null,
  });
}

export async function previewReconcile(params: {
  mainPath: string;
  mainDisplayName?: string;
  mainOptions: InputOptions;
  secondaryPath: string;
  secondaryDisplayName?: string;
  secondaryOptions: InputOptions;
  config: ReconcileConfig;
  limit?: number;
}): Promise<ReconcileSummary> {
  return invoke<ReconcileSummary>("preview_reconcile_cmd", {
    mainPath: params.mainPath,
    mainDisplayName: params.mainDisplayName ?? null,
    mainOptions: params.mainOptions,
    secondaryPath: params.secondaryPath,
    secondaryDisplayName: params.secondaryDisplayName ?? null,
    secondaryOptions: params.secondaryOptions,
    config: params.config,
    limit: params.limit ?? 100,
  });
}

export async function executeReconcile(params: {
  taskId: string;
  mainPath: string;
  mainDisplayName?: string;
  mainOptions: InputOptions;
  secondaryPath: string;
  secondaryDisplayName?: string;
  secondaryOptions: InputOptions;
  config: ReconcileConfig;
  outputDir?: string | null;
}): Promise<TaskResult> {
  return invoke<TaskResult>("execute_reconcile_cmd", {
    taskId: params.taskId,
    mainPath: params.mainPath,
    mainDisplayName: params.mainDisplayName ?? null,
    mainOptions: params.mainOptions,
    secondaryPath: params.secondaryPath,
    secondaryDisplayName: params.secondaryDisplayName ?? null,
    secondaryOptions: params.secondaryOptions,
    config: params.config,
    outputDir: params.outputDir ?? null,
  });
}

export async function previewValidate(params: {
  path: string;
  displayName?: string;
  inputOptions: InputOptions;
  rules: ValidationRule[];
  limit?: number;
}): Promise<ValidatePreviewResult> {
  return invoke<ValidatePreviewResult>("preview_validate_cmd", {
    path: params.path,
    displayName: params.displayName ?? null,
    inputOptions: params.inputOptions,
    rules: params.rules,
    limit: params.limit ?? 100,
  });
}

export async function executeValidate(params: {
  taskId: string;
  path: string;
  displayName?: string;
  inputOptions: InputOptions;
  config: ValidateConfig;
  outputDir?: string | null;
}): Promise<TaskResult> {
  return invoke<TaskResult>("execute_validate_cmd", {
    taskId: params.taskId,
    path: params.path,
    displayName: params.displayName ?? null,
    inputOptions: params.inputOptions,
    config: params.config,
    outputDir: params.outputDir ?? null,
  });
}

export async function previewSummarize(params: {
  path: string;
  displayName?: string;
  inputOptions: InputOptions;
  config: SummarizeConfig;
}): Promise<SummarizePreviewResult> {
  return invoke<SummarizePreviewResult>("preview_summarize_cmd", {
    path: params.path,
    displayName: params.displayName ?? null,
    inputOptions: params.inputOptions,
    config: params.config,
  });
}

export async function executeSummarize(params: {
  taskId: string;
  path: string;
  displayName?: string;
  inputOptions: InputOptions;
  config: SummarizeConfig;
  outputDir?: string | null;
}): Promise<TaskResult> {
  return invoke<TaskResult>("execute_summarize_cmd", {
    taskId: params.taskId,
    path: params.path,
    displayName: params.displayName ?? null,
    inputOptions: params.inputOptions,
    config: params.config,
    outputDir: params.outputDir ?? null,
  });
}

export async function cancelTask(taskId: string): Promise<boolean> {
  if (!isTauriRuntime()) return false;
  return invoke<boolean>("cancel_task", { taskId });
}

export async function openOutputLocation(path: string): Promise<void> {
  if (!isTauriRuntime()) return;
  return invoke<void>("open_output_location", { path });
}

export async function openExternalUrl(url: string): Promise<void> {
  if (!isTauriRuntime()) {
    window.open(url, "_blank", "noopener,noreferrer");
    return;
  }
  return invoke<void>("open_external_url", { url });
}

export async function saveExportFileAs(
  sourcePath: string,
  defaultName: string
): Promise<boolean> {
  if (!isTauriRuntime()) return false;
  const ext = defaultName.split(".").pop()?.toLowerCase() || "xlsx";
  const target = await save({
    title: "另存为导出文件",
    defaultPath: defaultName,
    filters: [{ name: `导出文件 (.${ext})`, extensions: [ext] }],
  });
  if (!target) return false;
  await invoke<void>("copy_output_file_to", {
    sourcePath,
    targetPath: target,
  });
  return true;
}

export async function exportPresetsJson(): Promise<number | null> {
  if (!isTauriRuntime()) return null;
  const target = await save({
    title: "导出预设方案",
    defaultPath: "sheetcraft_presets.json",
    filters: [{ name: "JSON 预设文件", extensions: ["json"] }],
  });
  if (!target) return null;
  return invoke<number>("export_presets_to_path", { targetPath: target });
}

export async function importPresetsJson(): Promise<PresetItem[] | null> {
  if (!isTauriRuntime()) return null;
  const selected = await open({
    multiple: false,
    directory: false,
    title: "导入预设方案",
    filters: [{ name: "JSON 预设文件", extensions: ["json"] }],
  });
  if (!selected || Array.isArray(selected)) return null;
  return invoke<PresetItem[]>("import_presets_from_path", {
    sourcePath: selected,
  });
}

export async function listenTaskProgress(
  handler: (update: ProgressUpdate) => void
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) {
    return () => {};
  }
  return listen<ProgressUpdate>("task-progress", (ev) => handler(ev.payload));
}

export async function listPresets(): Promise<PresetItem[]> {
  if (!isTauriRuntime()) {
    try {
      const raw = localStorage.getItem("sheetcraft_presets");
      return raw ? (JSON.parse(raw) as PresetItem[]) : [];
    } catch {
      return [];
    }
  }
  return invoke<PresetItem[]>("list_presets");
}

export async function savePreset(preset: PresetItem): Promise<PresetItem[]> {
  if (!isTauriRuntime()) {
    const current = await listPresets();
    const next = [preset, ...current.filter((p) => p.id !== preset.id)];
    localStorage.setItem("sheetcraft_presets", JSON.stringify(next));
    return next;
  }
  return invoke<PresetItem[]>("save_preset", { preset });
}

export async function deletePreset(id: string): Promise<PresetItem[]> {
  if (!isTauriRuntime()) {
    const current = await listPresets();
    const next = current.filter((p) => p.id !== id);
    localStorage.setItem("sheetcraft_presets", JSON.stringify(next));
    return next;
  }
  return invoke<PresetItem[]>("delete_preset", { id });
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatDelimiterLabel(delim: string | null): string {
  if (!delim) return "自动";
  if (delim === "\t") return "Tab";
  if (delim === " ") return "空格";
  return delim;
}

export function extractFileName(path: string): string {
  let decoded = path;
  if (path.includes("://")) {
    try {
      decoded = decodeURIComponent(path);
    } catch {
      decoded = path;
    }
  }
  const parts = decoded.split(/[\\/]/);
  const tail = (parts[parts.length - 1] || decoded).trim();
  if (path.includes("://") && tail.includes(":")) {
    const afterColon = tail.slice(tail.lastIndexOf(":") + 1).trim();
    if (afterColon.includes(".") && !afterColon.startsWith(".")) {
      return afterColon;
    }
    if (afterColon) {
      return `表格_${afterColon}`;
    }
  }
  return tail || "表格文件";
}
