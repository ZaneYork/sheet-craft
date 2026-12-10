#!/usr/bin/env bash
set -euo pipefail

# 使用固定密钥为 Android APK 签名。
#
# 为什么必须固定：Android 只允许“签名相同且 versionCode 不降低”的 APK 覆盖安装，
# 一旦每次构建都新生成密钥，用户每次升级都会遇到“应用未安装/签名冲突”，
# 只能先卸载旧版本——这正是本脚本要杜绝的情况。
#
# 用法：
#   bash scripts/android-sign.sh <raw.apk> <out.apk>
#
# 密钥来源（按优先级）：
#   1. 环境变量 ANDROID_KEYSTORE_BASE64（CI secrets，base64 编码的 keystore）
#   2. 环境变量 ANDROID_KEYSTORE_PATH
#   3. ~/.config/sheetcraft/android-signing/sheetcraft-release.keystore
#   4. <repo>/src-tauri/android-signing/sheetcraft-release.keystore
# 密码来源：ANDROID_STORE_PASSWORD / ANDROID_KEY_PASSWORD，缺省时读取
#           keystore 同目录下的 <keystore>.password 文件。
#
# 脚本不会生成临时密钥：找不到密钥就直接失败，避免再次产生无法覆盖安装的 APK。

RAW_APK="${1:?用法: android-sign.sh <raw.apk> <out.apk>}"
OUT_APK="${2:?用法: android-sign.sh <raw.apk> <out.apk>}"

if [ ! -f "$RAW_APK" ]; then
  echo "❌ 原始 APK 不存在：$RAW_APK" >&2
  exit 1
fi

BUILD_TOOLS_VERSION="${ANDROID_BUILD_TOOLS_VERSION:-34.0.0}"
SDK_ROOT="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}"

find_tool() {
  local name="$1"
  if [ -n "$SDK_ROOT" ] && [ -x "$SDK_ROOT/build-tools/${BUILD_TOOLS_VERSION}/${name}" ]; then
    echo "$SDK_ROOT/build-tools/${BUILD_TOOLS_VERSION}/${name}"
    return 0
  fi
  command -v "$name" 2>/dev/null && return 0
  return 1
}

APKSIGNER="$(find_tool apksigner || true)"
ZIPALIGN="$(find_tool zipalign || true)"
if [ -z "$APKSIGNER" ] || [ -z "$ZIPALIGN" ]; then
  echo "❌ 找不到 apksigner / zipalign，请检查 Android SDK build-tools ${BUILD_TOOLS_VERSION}" >&2
  exit 1
fi

TMP_KEYSTORE=""
cleanup() {
  if [ -n "$TMP_KEYSTORE" ] && [ -f "$TMP_KEYSTORE" ]; then
    rm -f "$TMP_KEYSTORE"
  fi
}
trap cleanup EXIT

KEYSTORE_PATH="${ANDROID_KEYSTORE_PATH:-}"
if [ -n "${ANDROID_KEYSTORE_BASE64:-}" ]; then
  TMP_KEYSTORE="$(mktemp -t sheetcraft-keystore.XXXXXX)"
  printf '%s' "$ANDROID_KEYSTORE_BASE64" | base64 -d > "$TMP_KEYSTORE"
  KEYSTORE_PATH="$TMP_KEYSTORE"
fi

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
if [ -z "$KEYSTORE_PATH" ]; then
  for candidate in \
    "$HOME/.config/sheetcraft/android-signing/sheetcraft-release.keystore" \
    "$REPO_ROOT/src-tauri/android-signing/sheetcraft-release.keystore"; do
    if [ -f "$candidate" ]; then
      KEYSTORE_PATH="$candidate"
      break
    fi
  done
fi

if [ -z "$KEYSTORE_PATH" ] || [ ! -f "$KEYSTORE_PATH" ]; then
  cat >&2 <<'MSG'
❌ 未找到 Android 发布签名密钥，已中止签名。

   请配置以下任意一种方式（切勿使用随机生成的临时密钥，否则用户无法覆盖升级）：
   1) CI：在仓库 Secrets 中设置 ANDROID_KEYSTORE_BASE64 / ANDROID_KEY_ALIAS /
      ANDROID_STORE_PASSWORD / ANDROID_KEY_PASSWORD
   2) 本地：把 release.keystore 放到 ~/.config/sheetcraft/android-signing/，
      并在同目录放置 sheetcraft-release.keystore.password（storepass 与 keypass 相同）
MSG
  exit 1
fi

ALIAS="${ANDROID_KEY_ALIAS:-sheetcraft}"
STORE_PASS="${ANDROID_STORE_PASSWORD:-}"
KEY_PASS="${ANDROID_KEY_PASSWORD:-$STORE_PASS}"

PASSWORD_FILE="${ANDROID_KEYSTORE_PASSWORD_FILE:-${KEYSTORE_PATH}.password}"
if [ -z "$STORE_PASS" ] && [ -f "$PASSWORD_FILE" ]; then
  STORE_PASS="$(tr -d '\r\n' < "$PASSWORD_FILE")"
fi
if [ -z "$KEY_PASS" ]; then
  KEY_PASS="$STORE_PASS"
fi

if [ -z "$STORE_PASS" ]; then
  echo "❌ 缺少 keystore 密码：请设置 ANDROID_STORE_PASSWORD 或放置 ${PASSWORD_FILE}" >&2
  exit 1
fi

ALIGNED_APK="$(mktemp -t sheetcraft-aligned.XXXXXX).apk"
trap 'rm -f "$ALIGNED_APK"; cleanup' EXIT

echo "→ zipalign: $RAW_APK"
"$ZIPALIGN" -f 4 "$RAW_APK" "$ALIGNED_APK"

echo "→ apksigner: $OUT_APK"
"$APKSIGNER" sign \
  --ks "$KEYSTORE_PATH" \
  --ks-key-alias "$ALIAS" \
  --ks-pass "pass:${STORE_PASS}" \
  --key-pass "pass:${KEY_PASS}" \
  --out "$OUT_APK" \
  "$ALIGNED_APK"

# 校验签名并输出证书指纹，便于确认整条发布链使用同一把密钥
VERIFY_OUT="$("$APKSIGNER" verify --print-certs "$OUT_APK")"
echo "$VERIFY_OUT" | grep -E "certificate DN|certificate SHA-256 digest" || true

ACTUAL_FINGERPRINT="$(echo "$VERIFY_OUT" \
  | sed -n 's/.*certificate SHA-256 digest: *//p' \
  | head -n 1 \
  | tr -d ':' \
  | tr '[:lower:]' '[:upper:]')"

EXPECTED_FINGERPRINT_FILE="$REPO_ROOT/scripts/android-signing-cert.sha256"
if [ -n "$ACTUAL_FINGERPRINT" ] && [ -f "$EXPECTED_FINGERPRINT_FILE" ]; then
  EXPECTED_FINGERPRINT="$(tr -d ':\r\n ' < "$EXPECTED_FINGERPRINT_FILE" | tr '[:lower:]' '[:upper:]')"
  if [ -n "$EXPECTED_FINGERPRINT" ] && [ "$ACTUAL_FINGERPRINT" != "$EXPECTED_FINGERPRINT" ]; then
    echo "❌ APK 签名证书与预期不一致，用户将无法覆盖安装：" >&2
    echo "   期望: $EXPECTED_FINGERPRINT" >&2
    echo "   实际: $ACTUAL_FINGERPRINT" >&2
    exit 1
  fi
fi

echo "✅ 签名完成：$OUT_APK"
