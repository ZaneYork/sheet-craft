import { getVersion } from "@tauri-apps/api/app";
import { getLocalWebConfig, isNativeTauri } from "@/lib/tauri";

export const GITHUB_REPO = "ZaneYork/sheet-craft";
export const GITHUB_RELEASES_URL = `https://github.com/${GITHUB_REPO}/releases`;
const GITHUB_LATEST_API = `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`;

export interface ReleaseAsset {
  name: string;
  size: number;
  downloadUrl: string;
}

export interface UpdateCheckResult {
  currentVersion: string;
  latestVersion: string;
  tagName: string;
  releaseName: string;
  releaseNotes: string;
  releaseUrl: string;
  publishedAt: string | null;
  hasUpdate: boolean;
  assets: ReleaseAsset[];
  recommendedAsset: ReleaseAsset | null;
}

export async function getCurrentAppVersion(): Promise<string> {
  const localWeb = getLocalWebConfig();
  if (localWeb?.version) {
    return localWeb.version;
  }
  if (!isNativeTauri()) {
    return "0.1.7";
  }
  try {
    return await getVersion();
  } catch {
    return "0.1.7";
  }
}

/** Compare two SemVer strings (e.g. "v0.2.0" vs "0.1.0"). Returns >0 if a > b, <0 if a < b, 0 if equal. */
export function compareSemver(a: string, b: string): number {
  const clean = (v: string) => v.trim().replace(/^v/i, "").split("-")[0];
  const pa = clean(a).split(".").map((n) => parseInt(n, 10) || 0);
  const pb = clean(b).split(".").map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const va = pa[i] ?? 0;
    const vb = pb[i] ?? 0;
    if (va !== vb) return va - vb;
  }
  return 0;
}

function matchesArchTag(name: string, tags: string[]): boolean {
  const lower = name.toLowerCase();
  return tags.some((tag) => lower.includes(tag));
}

function pickByExtensions(
  assets: ReleaseAsset[],
  exts: string[]
): ReleaseAsset | null {
  for (const ext of exts) {
    const found = assets.find((a) => a.name.toLowerCase().endsWith(ext));
    if (found) return found;
  }
  return null;
}

export function pickRecommendedAsset(
  assets: ReleaseAsset[],
  os: string,
  arch = ""
): ReleaseAsset | null {
  const lower = (s: string) => s.toLowerCase();
  const normalizedArch = lower(arch);
  const isArm64 = normalizedArch === "aarch64" || normalizedArch === "arm64";
  const isX64 =
    normalizedArch === "x86_64" ||
    normalizedArch === "x64" ||
    normalizedArch === "amd64";

  if (os === "android") {
    return assets.find((a) => lower(a.name).endsWith(".apk")) ?? null;
  }
  if (os === "windows") {
    const exts = ["-setup.exe", ".msi", ".exe"];
    if (isArm64) {
      return (
        pickByExtensions(
          assets.filter((a) => matchesArchTag(a.name, ["arm64", "aarch64"])),
          exts
        ) ?? pickByExtensions(assets, exts)
      );
    }
    if (isX64) {
      return (
        pickByExtensions(
          assets.filter((a) => matchesArchTag(a.name, ["x64", "x86_64", "amd64"])),
          exts
        ) ?? pickByExtensions(assets, exts)
      );
    }
    return pickByExtensions(assets, exts);
  }
  if (os === "macos") {
    const dmgs = assets.filter((a) => lower(a.name).endsWith(".dmg"));
    if (isX64) {
      return (
        dmgs.find((a) => matchesArchTag(a.name, ["x64", "x86_64"])) ??
        dmgs.find((a) => lower(a.name).includes("universal")) ??
        dmgs.find((a) => !matchesArchTag(a.name, ["aarch64", "arm64"])) ??
        dmgs[0] ??
        null
      );
    }
    return (
      dmgs.find((a) => matchesArchTag(a.name, ["aarch64", "arm64"])) ??
      dmgs.find((a) => lower(a.name).includes("universal")) ??
      dmgs[0] ??
      null
    );
  }
  if (os === "linux") {
    const exts = [".deb", ".rpm", ".tar.gz", ".appimage"];
    if (isArm64) {
      return (
        pickByExtensions(
          assets.filter((a) => matchesArchTag(a.name, ["aarch64", "arm64"])),
          exts
        ) ?? pickByExtensions(assets, exts)
      );
    }
    if (isX64) {
      return (
        pickByExtensions(
          assets.filter((a) => matchesArchTag(a.name, ["amd64", "x86_64", "x64"])),
          exts
        ) ?? pickByExtensions(assets, exts)
      );
    }
    return pickByExtensions(assets, exts);
  }
  return null;
}

export async function checkForUpdates(
  os: string,
  arch = ""
): Promise<UpdateCheckResult> {
  const currentVersion = await getCurrentAppVersion();
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 10_000);

  try {
    const res = await fetch(GITHUB_LATEST_API, {
      headers: {
        Accept: "application/vnd.github+json",
      },
      signal: controller.signal,
    });

    if (!res.ok) {
      if (res.status === 404) {
        throw new Error("GitHub 仓库尚无已发布的正式版本");
      }
      if (res.status === 403) {
        throw new Error("GitHub API 请求频率受限，请稍后重试或前往页面手动查看");
      }
      throw new Error(`检查更新失败（HTTP ${res.status}）`);
    }

    const data = (await res.json()) as {
      tag_name?: string;
      name?: string;
      body?: string;
      html_url?: string;
      published_at?: string;
      assets?: Array<{
        name?: string;
        size?: number;
        browser_download_url?: string;
      }>;
    };

    const tagName = data.tag_name ?? `v${currentVersion}`;
    const latestVersion = tagName.replace(/^v/i, "");
    const assets: ReleaseAsset[] = (data.assets ?? [])
      .filter((a) => a.name && a.browser_download_url)
      .map((a) => ({
        name: a.name!,
        size: a.size ?? 0,
        downloadUrl: a.browser_download_url!,
      }));

    return {
      currentVersion,
      latestVersion,
      tagName,
      releaseName: data.name || `SheetCraft ${tagName}`,
      releaseNotes: data.body?.trim() || "暂无更新日志",
      releaseUrl: data.html_url || GITHUB_RELEASES_URL,
      publishedAt: data.published_at ?? null,
      hasUpdate: compareSemver(latestVersion, currentVersion) > 0,
      assets,
      recommendedAsset: pickRecommendedAsset(assets, os, arch),
    };
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") {
      throw new Error("连接 GitHub 超时，请检查网络或直接打开页面手动查看");
    }
    throw err;
  } finally {
    window.clearTimeout(timeout);
  }
}
