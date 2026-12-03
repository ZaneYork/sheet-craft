#!/usr/bin/env bash
set -euo pipefail

# Build zero-dependency Linux packages (.deb, .rpm, .tar.gz) from a statically linked
# musl SheetCraft binary (`crates/sheet-linux-web`).
#
# Usage:
#   bash scripts/package-linux.sh <binary_path> <version> <arch: x86_64|x64|aarch64|arm64> <out_dir>

if [ "$#" -lt 4 ]; then
  echo "Usage: $0 <binary_path> <version> <arch: x86_64|x64|aarch64|arm64> <out_dir>" >&2
  exit 1
fi

BIN_PATH="$1"
VERSION="${2#v}"
ARCH="$3"
OUT_DIR="$4"

case "$ARCH" in
  x86_64|amd64|x64)
    DEB_ARCH="amd64"
    RPM_TARGET="x86_64"
    OUT_ARCH="x64"
    ;;
  aarch64|arm64)
    DEB_ARCH="arm64"
    RPM_TARGET="aarch64"
    OUT_ARCH="arm64"
    ;;
  *)
    echo "Unsupported architecture: $ARCH" >&2
    exit 1
    ;;
esac

if [ ! -f "$BIN_PATH" ]; then
  echo "Binary not found: $BIN_PATH" >&2
  exit 1
fi

REPO_ROOT="$(pwd)"
ABS_BIN="$(cd "$(dirname "$BIN_PATH")" && pwd)/$(basename "$BIN_PATH")"

mkdir -p "$OUT_DIR"
WORK_DIR="$(mktemp -d)"
trap 'rm -rf "$WORK_DIR"' EXIT

APP_ID="cn.zaneyork.sheetcraft"
MIME_TYPES="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet;application/vnd.ms-excel;application/vnd.ms-excel.sheet.binary.macroEnabled.12;application/vnd.oasis.opendocument.spreadsheet;text/csv;text/tab-separated-values;text/plain;"

DESKTOP_FILE="$WORK_DIR/${APP_ID}.desktop"
cat > "$DESKTOP_FILE" <<EOF
[Desktop Entry]
Type=Application
Name=SheetCraft
GenericName=离线表格处理工具
Comment=跨平台离线表格处理工具（拆分、合并、转换、清洗、双表核对、校验汇总）
Exec=/usr/bin/sheet-craft --pick-action %F
Icon=${APP_ID}
Terminal=false
Categories=Office;Spreadsheet;Utility;
MimeType=${MIME_TYPES}
StartupWMClass=${APP_ID}
EOF

# ----------------------------------------------------------------------------
# 1. Build zero-dependency .deb package
# ----------------------------------------------------------------------------
if command -v dpkg-deb >/dev/null 2>&1; then
  DEB_ROOT="$WORK_DIR/deb-pkg"
  mkdir -p \
    "$DEB_ROOT/DEBIAN" \
    "$DEB_ROOT/usr/bin" \
    "$DEB_ROOT/usr/share/applications" \
    "$DEB_ROOT/usr/share/icons/hicolor/32x32/apps" \
    "$DEB_ROOT/usr/share/icons/hicolor/128x128/apps" \
    "$DEB_ROOT/usr/share/icons/hicolor/256x256/apps"

  install -m 0755 "$BIN_PATH" "$DEB_ROOT/usr/bin/sheet-craft"
  install -m 0644 "$DESKTOP_FILE" "$DEB_ROOT/usr/share/applications/${APP_ID}.desktop"
  install -m 0644 "src-tauri/icons/32x32.png" "$DEB_ROOT/usr/share/icons/hicolor/32x32/apps/${APP_ID}.png"
  install -m 0644 "src-tauri/icons/128x128.png" "$DEB_ROOT/usr/share/icons/hicolor/128x128/apps/${APP_ID}.png"
  install -m 0644 "src-tauri/icons/128x128@2x.png" "$DEB_ROOT/usr/share/icons/hicolor/256x256/apps/${APP_ID}.png"

  INSTALLED_SIZE=$(du -sk "$DEB_ROOT/usr" | awk '{print $1}')

  cat > "$DEB_ROOT/DEBIAN/control" <<EOF
Package: sheet-craft
Version: ${VERSION}
Section: utils
Priority: optional
Architecture: ${DEB_ARCH}
Installed-Size: ${INSTALLED_SIZE}
Recommends: xdg-utils, zenity | kdialog
Maintainer: ZaneYork <https://github.com/ZaneYork/sheet-craft>
Homepage: https://github.com/ZaneYork/sheet-craft
Description: SheetCraft 离线表格处理工具
 静态链接零依赖 Linux 桌面版，支持统信 UOS、银河麒麟及各类主流 Linux 发行版，
 无需高版本 glibc 与 WebKitGTK 依赖。
EOF

  cat > "$DEB_ROOT/DEBIAN/postinst" <<'EOF'
#!/bin/sh
set -e
if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database -q /usr/share/applications || true
fi
if command -v gtk-update-icon-cache >/dev/null 2>&1; then
  gtk-update-icon-cache -q -t -f /usr/share/icons/hicolor || true
fi
exit 0
EOF
  chmod 0755 "$DEB_ROOT/DEBIAN/postinst"

  DEB_OUT="$OUT_DIR/SheetCraft_${VERSION}_linux_${OUT_ARCH}.deb"
  dpkg-deb --build --root-owner-group "$DEB_ROOT" "$DEB_OUT"
  echo "Built DEB: $DEB_OUT"
fi

# ----------------------------------------------------------------------------
# 2. Build zero-dependency .rpm package (AutoReqProv: no)
# ----------------------------------------------------------------------------
if command -v rpmbuild >/dev/null 2>&1; then
  RPM_TOP="$WORK_DIR/rpmbuild"
  mkdir -p "$RPM_TOP"/{BUILD,RPMS,SOURCES,SPECS,SRPMS}

  SPEC_FILE="$RPM_TOP/SPECS/sheet-craft.spec"
  cat > "$SPEC_FILE" <<EOF
Name:           sheet-craft
Version:        ${VERSION}
Release:        1
Summary:        SheetCraft 离线表格处理工具
License:        GPL-3.0
URL:            https://github.com/ZaneYork/sheet-craft
AutoReqProv:    no
%define _build_id_links none
%define debug_package %{nil}

%description
静态链接零依赖 Linux 桌面版，支持统信 UOS、银河麒麟、openEuler 及各类主流 Linux 发行版，
无需高版本 glibc 与 WebKitGTK 依赖。

%install
mkdir -p %{buildroot}/usr/bin
mkdir -p %{buildroot}/usr/share/applications
mkdir -p %{buildroot}/usr/share/icons/hicolor/32x32/apps
mkdir -p %{buildroot}/usr/share/icons/hicolor/128x128/apps
mkdir -p %{buildroot}/usr/share/icons/hicolor/256x256/apps
install -m 0755 "${ABS_BIN}" %{buildroot}/usr/bin/sheet-craft
install -m 0644 "${DESKTOP_FILE}" %{buildroot}/usr/share/applications/${APP_ID}.desktop
install -m 0644 "${REPO_ROOT}/src-tauri/icons/32x32.png" %{buildroot}/usr/share/icons/hicolor/32x32/apps/${APP_ID}.png
install -m 0644 "${REPO_ROOT}/src-tauri/icons/128x128.png" %{buildroot}/usr/share/icons/hicolor/128x128/apps/${APP_ID}.png
install -m 0644 "${REPO_ROOT}/src-tauri/icons/128x128@2x.png" %{buildroot}/usr/share/icons/hicolor/256x256/apps/${APP_ID}.png

%files
/usr/bin/sheet-craft
/usr/share/applications/${APP_ID}.desktop
/usr/share/icons/hicolor/32x32/apps/${APP_ID}.png
/usr/share/icons/hicolor/128x128/apps/${APP_ID}.png
/usr/share/icons/hicolor/256x256/apps/${APP_ID}.png
EOF

  rpmbuild --define "_topdir $RPM_TOP" --target "$RPM_TARGET" -bb "$SPEC_FILE"
  RPM_BUILT="$(find "$RPM_TOP/RPMS" -name '*.rpm' | head -n 1)"
  if [ -n "$RPM_BUILT" ]; then
    RPM_OUT="$OUT_DIR/SheetCraft_${VERSION}_linux_${OUT_ARCH}.rpm"
    cp "$RPM_BUILT" "$RPM_OUT"
    echo "Built RPM: $RPM_OUT"
  fi
fi

# ----------------------------------------------------------------------------
# 3. Build portable zero-dependency .tar.gz archive
# ----------------------------------------------------------------------------
TAR_NAME="SheetCraft_${VERSION}_linux_${OUT_ARCH}"
TAR_ROOT="$WORK_DIR/$TAR_NAME"
mkdir -p "$TAR_ROOT"
install -m 0755 "$BIN_PATH" "$TAR_ROOT/sheet-craft"
install -m 0644 "src-tauri/icons/128x128@2x.png" "$TAR_ROOT/sheet-craft.png"

cat > "$TAR_ROOT/install-desktop.sh" <<'EOF'
#!/usr/bin/env sh
set -eu
DIR="$(cd "$(dirname "$0")" && pwd)"
APP_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
ICON_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/icons/hicolor/256x256/apps"
mkdir -p "$APP_DIR" "$ICON_DIR"
cp "$DIR/sheet-craft.png" "$ICON_DIR/cn.zaneyork.sheetcraft.png"
cat > "$APP_DIR/cn.zaneyork.sheetcraft.desktop" <<DESKTOP
[Desktop Entry]
Type=Application
Name=SheetCraft
Comment=跨平台离线表格处理工具
Exec="$DIR/sheet-craft" --pick-action %F
Icon=cn.zaneyork.sheetcraft
Terminal=false
Categories=Office;Spreadsheet;Utility;
MimeType=application/vnd.openxmlformats-officedocument.spreadsheetml.sheet;application/vnd.ms-excel;application/vnd.ms-excel.sheet.binary.macroEnabled.12;application/vnd.oasis.opendocument.spreadsheet;text/csv;text/tab-separated-values;text/plain;
DESKTOP
echo "已为当前用户安装 SheetCraft 桌面图标：$APP_DIR/cn.zaneyork.sheetcraft.desktop"
EOF
chmod 0755 "$TAR_ROOT/install-desktop.sh"

cat > "$TAR_ROOT/README.txt" <<EOF
SheetCraft ${VERSION} (Linux ${OUT_ARCH} 静态绿色便携版)

特性：
- 纯静态 musl 编译，零 glibc / WebKitGTK / GTK3 依赖，通吃统信 UOS 20/25、银河麒麟 V10/V11、openEuler、Ubuntu、Debian 等所有 Linux 发行版。
- 直接运行 ./sheet-craft 即可自动以独立应用窗口启动，关闭窗口后自动退出软件本体。
- 如需在应用菜单创建快捷方式（无需 root），可运行：./install-desktop.sh
EOF

TAR_OUT="$OUT_DIR/${TAR_NAME}.tar.gz"
tar -C "$WORK_DIR" -czf "$TAR_OUT" "$TAR_NAME"
echo "Built TAR.GZ: $TAR_OUT"
