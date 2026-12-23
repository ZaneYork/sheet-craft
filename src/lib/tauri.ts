import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { open, save } from "@tauri-apps/plugin-dialog";
import type {
  CleanConfig,
  CleanPreviewResult,
  CleanStep,
  ContextMenuStatus,
  ConvertConfig,
  ConvertPreviewResult,
  InputOptions,
  LaunchAction,
  MergeConfig,
  MergeInspection,
  MergeSourceDto,
  PlatformInfo,
  PresetItem,
  ProgressUpdate,
  ReconcileConfig,
  ReconcileSummary,
  SplitConfig,
  SplitDryRunResult,
  SplitPreviewResult,
  SummarizeConfig,
  SummarizePreviewResult,
  TablePreview,
  TaskResult,
  ValidateConfig,
  ValidatePreviewResult,
  ValidationExportMode,
  ValidationRule,
} from "@/types/sheet";

export const SUPPORTED_EXTENSIONS = ["xlsx", "xls", "xlsb", "ods", "csv", "txt"];

export interface LocalWebRuntimeConfig {
  token: string;
  version: string;
  os: string;
  arch: string;
}

interface SheetCraftWindow extends Window {
  __SHEETCRAFT_LOCAL_WEB__?: LocalWebRuntimeConfig;
  __SHEETCRAFT_ANDROID__?: {
    takePendingIntentFiles?: () => string;
  };
}

export function isNativeTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export function getLocalWebConfig(): LocalWebRuntimeConfig | null {
  if (typeof window === "undefined") return null;
  return (window as SheetCraftWindow).__SHEETCRAFT_LOCAL_WEB__ ?? null;
}

export function isLocalWebRuntime(): boolean {
  return getLocalWebConfig() !== null;
}

/** True when either Tauri IPC or Linux Local-Web HTTP backend is active. */
export function isTauriRuntime(): boolean {
  return isNativeTauri() || isLocalWebRuntime();
}

export function hasDesktopBackend(): boolean {
  return isTauriRuntime();
}

let sharedEventSource: EventSource | null = null;
let pagehideRegistered = false;

function ensureLocalWebEventSource(): EventSource | null {
  const cfg = getLocalWebConfig();
  if (!cfg) return null;
  if (!sharedEventSource) {
    sharedEventSource = new EventSource(
      `/api/events?token=${encodeURIComponent(cfg.token)}`
    );
  }
  if (!pagehideRegistered && typeof window !== "undefined") {
    pagehideRegistered = true;
    window.addEventListener("pagehide", () => {
      try {
        navigator.sendBeacon(
          `/api/client-bye?token=${encodeURIComponent(cfg.token)}`
        );
      } catch {
        // ignore
      }
    });
  }
  return sharedEventSource;
}

async function localWebInvoke<T>(
  cmd: string,
  args: Record<string, unknown> = {}
): Promise<T> {
  const cfg = getLocalWebConfig();
  if (!cfg) {
    throw new Error("本地后端服务未连接");
  }
  const res = await fetch(`/api/invoke/${encodeURIComponent(cmd)}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-SheetCraft-Token": cfg.token,
    },
    body: JSON.stringify(args),
  });
  const text = await res.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }
  if (!res.ok) {
    const errMsg =
      typeof parsed === "object" &&
      parsed !== null &&
      "error" in parsed &&
      typeof (parsed as { error: unknown }).error === "string"
        ? (parsed as { error: string }).error
        : `请求失败 (HTTP ${res.status})`;
    throw new Error(errMsg);
  }
  return parsed as T;
}

async function callBackend<T>(
  cmd: string,
  args: Record<string, unknown> = {}
): Promise<T> {
  if (isNativeTauri()) {
    return invoke<T>(cmd, args);
  }
  if (isLocalWebRuntime()) {
    return localWebInvoke<T>(cmd, args);
  }
  throw new Error("请在桌面端或 Android 客户端中使用该功能");
}

export async function uploadLocalWebFile(
  file: File
): Promise<{ path: string; displayName: string }> {
  const cfg = getLocalWebConfig();
  if (!cfg) {
    throw new Error("本地后端服务未连接");
  }
  const res = await fetch("/api/upload", {
    method: "POST",
    headers: {
      "X-SheetCraft-Token": cfg.token,
      "X-File-Name": encodeURIComponent(file.name),
      "Content-Type": "application/octet-stream",
    },
    body: file,
  });
  const data = (await res.json()) as {
    path?: string;
    displayName?: string;
    error?: string;
  };
  if (!res.ok || !data.path) {
    throw new Error(data.error || `文件传输失败 (HTTP ${res.status})`);
  }
  return {
    path: data.path,
    displayName: data.displayName || file.name,
  };
}

function pickBrowserFilesFallback(
  multiple: boolean,
  extensions: string[]
): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = multiple;
    if (extensions.length > 0) {
      input.accept = extensions.map((e) => `.${e}`).join(",");
    }
    input.onchange = () => {
      resolve(Array.from(input.files ?? []));
    };
    input.oncancel = () => resolve([]);
    input.click();
  });
}

export async function getPlatformInfo(): Promise<PlatformInfo> {
  if (!hasDesktopBackend()) {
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
  if (isLocalWebRuntime()) {
    ensureLocalWebEventSource();
  }
  return callBackend<PlatformInfo>("get_platform_info");
}

export async function takePendingLaunchAction(): Promise<LaunchAction | null> {
  if (!hasDesktopBackend()) return null;
  return callBackend<LaunchAction | null>("take_pending_launch_action");
}

export async function listenLaunchActionReady(
  handler: () => void
): Promise<UnlistenFn> {
  if (isNativeTauri()) {
    return listen("launch-action-ready", () => handler());
  }
  const es = ensureLocalWebEventSource();
  if (!es) return () => {};
  const listener = () => handler();
  es.addEventListener("launch-action-ready", listener);
  return () => {
    es.removeEventListener("launch-action-ready", listener);
  };
}

/** Pull any pending file(s) received via Android ACTION_VIEW / ACTION_SEND / ACTION_SEND_MULTIPLE Intent. */
export function takeAndroidIntentAction(): LaunchAction | null {
  if (typeof window === "undefined") return null;
  const bridge = (window as SheetCraftWindow).__SHEETCRAFT_ANDROID__;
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
  if (!hasDesktopBackend()) return null;
  return callBackend<ContextMenuStatus>("get_context_menu_status");
}

export async function installContextMenu(): Promise<ContextMenuStatus> {
  return callBackend<ContextMenuStatus>("install_context_menu");
}

export async function uninstallContextMenu(): Promise<ContextMenuStatus> {
  return callBackend<ContextMenuStatus>("uninstall_context_menu");
}

export async function pickTableFiles(multiple = false): Promise<string[]> {
  if (isNativeTauri()) {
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

  if (isLocalWebRuntime()) {
    try {
      return await localWebInvoke<string[]>("pick_open_files", {
        title: multiple ? "选择多个表格文件" : "选择表格文件",
        multiple,
        filterName: "表格文件 (Excel / CSV / TXT)",
        extensions: SUPPORTED_EXTENSIONS,
      });
    } catch (err) {
      if (String(err).includes("NO_NATIVE_DIALOG")) {
        const picked = await pickBrowserFilesFallback(multiple, SUPPORTED_EXTENSIONS);
        const paths: string[] = [];
        for (const f of picked) {
          const uploaded = await uploadLocalWebFile(f);
          paths.push(uploaded.path);
        }
        return paths;
      }
      throw err;
    }
  }

  return [];
}

export async function pickOutputDir(): Promise<string | null> {
  if (isNativeTauri()) {
    const selected = await open({
      multiple: false,
      directory: true,
      title: "选择输出文件夹",
    });
    return typeof selected === "string" ? selected : null;
  }
  if (isLocalWebRuntime()) {
    return localWebInvoke<string | null>("pick_directory", {
      title: "选择输出文件夹",
    });
  }
  return null;
}

export async function previewFile(
  path: string,
  options?: Partial<InputOptions>,
  displayName?: string
): Promise<TablePreview> {
  const fullOptions: InputOptions = {
    hasHeader: options?.hasHeader ?? true,
    headerRowIndex: options?.headerRowIndex ?? 0,
    headerRowCount: options?.headerRowCount ?? 0,
    previewLimit: options?.previewLimit ?? 150,
    sheetName: options?.sheetName ?? null,
    selectedSheets: options?.selectedSheets ?? null,
    includeSheetCol: options?.includeSheetCol ?? false,
    encoding: options?.encoding ?? null,
    delimiter: options?.delimiter ?? null,
  };

  if (!hasDesktopBackend()) {
    throw new Error("请在桌面端或 Android 客户端中打开本地表格文件");
  }

  return callBackend<TablePreview>("preview_file", {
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
  return callBackend<SplitDryRunResult>("dry_run_split_cmd", {
    path,
    displayName: displayName ?? null,
    inputOptions,
    config,
  });
}

export async function previewSplit(params: {
  path: string;
  displayName?: string;
  inputOptions: InputOptions;
  config: SplitConfig;
  maxGroups?: number;
  rowsPerGroup?: number;
}): Promise<SplitPreviewResult> {
  return callBackend<SplitPreviewResult>("preview_split_cmd", {
    path: params.path,
    displayName: params.displayName ?? null,
    inputOptions: params.inputOptions,
    config: params.config,
    maxGroups: params.maxGroups ?? 12,
    rowsPerGroup: params.rowsPerGroup ?? 20,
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
  return callBackend<TaskResult>("execute_split_cmd", {
    taskId: params.taskId,
    path: params.path,
    displayName: params.displayName ?? null,
    inputOptions: params.inputOptions,
    config: params.config,
    outputDir: params.outputDir ?? null,
  });
}

export async function inspectMerge(params: {
  sources: MergeSourceDto[];
  config: MergeConfig;
  previewLimit?: number;
}): Promise<MergeInspection> {
  return callBackend<MergeInspection>("inspect_merge_cmd", {
    sources: params.sources,
    config: params.config,
    previewLimit: params.previewLimit ?? 50,
  });
}

export async function executeMerge(params: {
  taskId: string;
  sources: MergeSourceDto[];
  config: MergeConfig;
  outputDir?: string | null;
}): Promise<TaskResult> {
  return callBackend<TaskResult>("execute_merge_cmd", {
    taskId: params.taskId,
    sources: params.sources,
    config: params.config,
    outputDir: params.outputDir ?? null,
  });
}

export async function previewConvert(params: {
  path: string;
  displayName?: string;
  inputOptions: InputOptions;
  config: ConvertConfig;
  rowLimit?: number;
}): Promise<ConvertPreviewResult> {
  return callBackend<ConvertPreviewResult>("preview_convert_cmd", {
    path: params.path,
    displayName: params.displayName ?? null,
    inputOptions: params.inputOptions,
    config: params.config,
    rowLimit: params.rowLimit ?? 50,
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
  return callBackend<TaskResult>("execute_convert_cmd", {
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
  return callBackend<CleanPreviewResult>("preview_clean_cmd", {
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
  return callBackend<TaskResult>("execute_clean_cmd", {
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
  return callBackend<ReconcileSummary>("preview_reconcile_cmd", {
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
  return callBackend<TaskResult>("execute_reconcile_cmd", {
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
  exportMode?: ValidationExportMode;
  limit?: number;
}): Promise<ValidatePreviewResult> {
  return callBackend<ValidatePreviewResult>("preview_validate_cmd", {
    path: params.path,
    displayName: params.displayName ?? null,
    inputOptions: params.inputOptions,
    rules: params.rules,
    exportMode: params.exportMode ?? "invalid_only",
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
  return callBackend<TaskResult>("execute_validate_cmd", {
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
  return callBackend<SummarizePreviewResult>("preview_summarize_cmd", {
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
  return callBackend<TaskResult>("execute_summarize_cmd", {
    taskId: params.taskId,
    path: params.path,
    displayName: params.displayName ?? null,
    inputOptions: params.inputOptions,
    config: params.config,
    outputDir: params.outputDir ?? null,
  });
}

export async function cancelTask(taskId: string): Promise<boolean> {
  if (!hasDesktopBackend()) return false;
  return callBackend<boolean>("cancel_task", { taskId });
}

export async function openOutputLocation(path: string): Promise<void> {
  if (!hasDesktopBackend()) return;
  return callBackend<void>("open_output_location", { path });
}

export async function openExternalUrl(url: string): Promise<void> {
  if (!hasDesktopBackend()) {
    window.open(url, "_blank", "noopener,noreferrer");
    return;
  }
  return callBackend<void>("open_external_url", { url });
}

export async function saveExportFileAs(
  sourcePath: string,
  defaultName: string
): Promise<boolean> {
  const ext = defaultName.split(".").pop()?.toLowerCase() || "xlsx";
  let target: string | null = null;

  if (isNativeTauri()) {
    target = await save({
      title: "另存为导出文件",
      defaultPath: defaultName,
      filters: [{ name: `导出文件 (.${ext})`, extensions: [ext] }],
    });
  } else if (isLocalWebRuntime()) {
    target = await localWebInvoke<string | null>("pick_save_file", {
      title: "另存为导出文件",
      defaultName,
      extensions: [ext],
    });
  }

  if (!target) return false;
  await callBackend<void>("copy_output_file_to", {
    sourcePath,
    targetPath: target,
  });
  return true;
}

export async function exportPresetsJson(): Promise<number | null> {
  let target: string | null = null;
  if (isNativeTauri()) {
    target = await save({
      title: "导出预设方案",
      defaultPath: "sheetcraft_presets.json",
      filters: [{ name: "JSON 预设文件", extensions: ["json"] }],
    });
  } else if (isLocalWebRuntime()) {
    target = await localWebInvoke<string | null>("pick_save_file", {
      title: "导出预设方案",
      defaultName: "sheetcraft_presets.json",
      extensions: ["json"],
    });
  }
  if (!target) return null;
  return callBackend<number>("export_presets_to_path", { targetPath: target });
}

export async function importPresetsJson(): Promise<PresetItem[] | null> {
  let sourcePath: string | null = null;
  if (isNativeTauri()) {
    const selected = await open({
      multiple: false,
      directory: false,
      title: "导入预设方案",
      filters: [{ name: "JSON 预设文件", extensions: ["json"] }],
    });
    if (typeof selected === "string") {
      sourcePath = selected;
    }
  } else if (isLocalWebRuntime()) {
    try {
      const selected = await localWebInvoke<string[]>("pick_open_files", {
        title: "导入预设方案",
        multiple: false,
        filterName: "JSON 预设文件",
        extensions: ["json"],
      });
      sourcePath = selected[0] ?? null;
    } catch (err) {
      if (String(err).includes("NO_NATIVE_DIALOG")) {
        const picked = await pickBrowserFilesFallback(false, ["json"]);
        if (picked[0]) {
          const uploaded = await uploadLocalWebFile(picked[0]);
          sourcePath = uploaded.path;
        }
      } else {
        throw err;
      }
    }
  }
  if (!sourcePath) return null;
  return callBackend<PresetItem[]>("import_presets_from_path", {
    sourcePath,
  });
}

export async function listenTaskProgress(
  handler: (update: ProgressUpdate) => void
): Promise<UnlistenFn> {
  if (isNativeTauri()) {
    return listen<ProgressUpdate>("task-progress", (ev) => handler(ev.payload));
  }
  const es = ensureLocalWebEventSource();
  if (!es) return () => {};
  const listener = (ev: MessageEvent) => {
    try {
      handler(JSON.parse(ev.data) as ProgressUpdate);
    } catch {
      // ignore malformed progress event
    }
  };
  es.addEventListener("task-progress", listener);
  return () => {
    es.removeEventListener("task-progress", listener);
  };
}

export async function listPresets(): Promise<PresetItem[]> {
  if (!hasDesktopBackend()) {
    try {
      const raw = localStorage.getItem("sheetcraft_presets");
      return raw ? (JSON.parse(raw) as PresetItem[]) : [];
    } catch {
      return [];
    }
  }
  return callBackend<PresetItem[]>("list_presets");
}

export async function savePreset(preset: PresetItem): Promise<PresetItem[]> {
  if (!hasDesktopBackend()) {
    const current = await listPresets();
    const next = [preset, ...current.filter((p) => p.id !== preset.id)];
    localStorage.setItem("sheetcraft_presets", JSON.stringify(next));
    return next;
  }
  return callBackend<PresetItem[]>("save_preset", { preset });
}

export async function deletePreset(id: string): Promise<PresetItem[]> {
  if (!hasDesktopBackend()) {
    const current = await listPresets();
    const next = current.filter((p) => p.id !== id);
    localStorage.setItem("sheetcraft_presets", JSON.stringify(next));
    return next;
  }
  return callBackend<PresetItem[]>("delete_preset", { id });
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
