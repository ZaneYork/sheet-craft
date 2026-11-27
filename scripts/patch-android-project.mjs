#!/usr/bin/env node
/**
 * Patches the Tauri-generated Android project (`src-tauri/gen/android`) to:
 * 1. Register Android Intent filters (ACTION_VIEW, ACTION_SEND, ACTION_SEND_MULTIPLE)
 *    for spreadsheet files (.xlsx / .xls / .xlsb / .ods / .csv / .txt) in AndroidManifest.xml.
 * 2. Install SheetCraft's custom MainActivity.kt with Intent URI handling & WebView JS bridge.
 *
 * Idempotent: safe to run repeatedly after `npx tauri android init`.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

const customGenDir = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.join(repoRoot, "src-tauri", "gen", "android");

const manifestPath = path.join(
  customGenDir,
  "app",
  "src",
  "main",
  "AndroidManifest.xml"
);
const mainActivityDest = path.join(
  customGenDir,
  "app",
  "src",
  "main",
  "java",
  "cn",
  "zaneyork",
  "sheetcraft",
  "MainActivity.kt"
);
const mainActivitySrc = path.join(
  repoRoot,
  "src-tauri",
  "android-overrides",
  "MainActivity.kt"
);

const START_MARKER = "<!-- SHEETCRAFT_INTENT_FILTERS_START -->";
const END_MARKER = "<!-- SHEETCRAFT_INTENT_FILTERS_END -->";

const SPREADSHEET_MIME_TYPES = [
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-excel",
  "application/vnd.ms-excel.sheet.binary.macroEnabled.12",
  "application/vnd.oasis.opendocument.spreadsheet",
  "text/csv",
  "text/comma-separated-values",
  "application/csv",
  "text/tab-separated-values",
  "text/plain",
];

const EXTENSION_PATTERNS = [
  ".*\\.xlsx",
  ".*\\.XLSX",
  ".*\\.xls",
  ".*\\.XLS",
  ".*\\.xlsb",
  ".*\\.XLSB",
  ".*\\.ods",
  ".*\\.ODS",
  ".*\\.csv",
  ".*\\.CSV",
  ".*\\.txt",
  ".*\\.TXT",
];

function buildIntentFiltersXml() {
  const mimeTags = SPREADSHEET_MIME_TYPES.map(
    (m) => `                <data android:mimeType="${m}" />`
  ).join("\n");

  const extTags = EXTENSION_PATTERNS.map(
    (p) => `                <data android:pathPattern="${p}" />`
  ).join("\n");

  return `            ${START_MARKER}
            <!-- Open spreadsheet files via "Open With" (ACTION_VIEW) -->
            <intent-filter>
                <action android:name="android.intent.action.VIEW" />
                <category android:name="android.intent.category.DEFAULT" />
                <category android:name="android.intent.category.BROWSABLE" />
                <data android:scheme="content" />
                <data android:scheme="file" />
${mimeTags}
            </intent-filter>
            <!-- Fallback VIEW filter for apps sending application/octet-stream with spreadsheet extension -->
            <intent-filter>
                <action android:name="android.intent.action.VIEW" />
                <category android:name="android.intent.category.DEFAULT" />
                <category android:name="android.intent.category.BROWSABLE" />
                <data android:scheme="content" />
                <data android:scheme="file" />
                <data android:host="*" />
                <data android:mimeType="application/octet-stream" />
${extTags}
            </intent-filter>
            <!-- Share a single spreadsheet file to SheetCraft (ACTION_SEND) -->
            <intent-filter>
                <action android:name="android.intent.action.SEND" />
                <category android:name="android.intent.category.DEFAULT" />
${mimeTags}
                <data android:mimeType="application/octet-stream" />
            </intent-filter>
            <!-- Share multiple spreadsheet files directly into Merge queue (ACTION_SEND_MULTIPLE) -->
            <intent-filter>
                <action android:name="android.intent.action.SEND_MULTIPLE" />
                <category android:name="android.intent.category.DEFAULT" />
${mimeTags}
                <data android:mimeType="application/octet-stream" />
            </intent-filter>
            ${END_MARKER}`;
}

function patchManifest() {
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`AndroidManifest.xml not found at: ${manifestPath}`);
  }
  let xml = fs.readFileSync(manifestPath, "utf8");

  // Strip any previous SheetCraft block so patching is idempotent
  const stripRe = new RegExp(
    `\\s*${START_MARKER}[\\s\\S]*?${END_MARKER}`,
    "g"
  );
  xml = xml.replace(stripRe, "");

  // Ensure MainActivity has singleTask launchMode
  xml = xml.replace(
    /(<activity\b[^>]*android:name="\.MainActivity"[^>]*?)>/s,
    (full, opening) => {
      if (opening.includes("android:launchMode=")) return full;
      return `${opening}\n            android:launchMode="singleTask">`;
    }
  );

  // Insert intent filters right before MainActivity's closing </activity>
  const activityRe =
    /(<activity\b[^>]*android:name="\.MainActivity"[\s\S]*?)(\s*<\/activity>)/;
  if (!activityRe.test(xml)) {
    throw new Error(
      `Could not locate .MainActivity block in ${manifestPath}`
    );
  }

  xml = xml.replace(
    activityRe,
    `$1\n${buildIntentFiltersXml()}$2`
  );

  fs.writeFileSync(manifestPath, xml, "utf8");
  console.log(`[patch-android] Patched Intent filters in ${manifestPath}`);
}

function installMainActivity() {
  if (!fs.existsSync(mainActivitySrc)) {
    throw new Error(`MainActivity.kt template not found at: ${mainActivitySrc}`);
  }
  fs.mkdirSync(path.dirname(mainActivityDest), { recursive: true });
  fs.copyFileSync(mainActivitySrc, mainActivityDest);
  console.log(`[patch-android] Installed MainActivity.kt -> ${mainActivityDest}`);
}

patchManifest();
installMainActivity();
