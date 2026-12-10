# SheetCraft

> 轻量、离线、高性能的跨平台通用表格处理工具（Windows / Linux / macOS / Android）

基于 **Tauri 2 + 纯 Rust 核心引擎（`sheet-core`）+ React / Tailwind CSS** 构建，支持 Excel（`.xlsx` / `.xls` / `.xlsb` / `.ods`）与文本表格（`.csv` / `.txt`）。

## 六大核心模块

1. **智能拆分**：按行数（低内存流式分片）/ 按列值 / 按日期（年/季/月/每 N 月，自动识别常见日期与 Excel 序列号），支持输出为单文件多 Sheet、多个独立文件或一键打包 `.zip`，执行前提供实时预演。
2. **智能合并**：多文件 / 多 Sheet 混合合并，内置**表头一致性体检**，支持按列名并集对齐 / 交集 / 按位置拼接，支持**跳过开头 N 行**（统一设置并支持逐文件单独调整，应对报表顶部标题、单位说明等占位行），支持单表与多 Sheet 两种输出及来源追踪列。
3. **格式转换**：Excel ↔ CSV/TXT 双向转换，默认提供 `UTF-8 BOM` 防 Excel 中文乱码、分隔符互换（`,` / `|` / `Tab` / `;`）与长数字文本保真护盾。
4. **清洗处理**：积木式 10 种清洗动作自由组合并实时预览（去首尾空格、删空行、列裁剪、重命名、加序号、多条件筛选、去重/提取重复记录、身份证/手机号/姓名/银行卡/邮箱脱敏、查找替换、大小写转换）。
5. **双表核对**：可视化 VLOOKUP 关联补列与财务对账，支持副表前置筛选、多笔流水汇总与容差比对，提供 4 维统计看板并一键导出多 Sheet 核对报告。
6. **校验汇总**：内置 18 位大陆身份证校验码精校、手机号/邮箱/非空/数值范围/正则查错，以及支持**多值单元格按分隔符展开**的交叉透视汇总（自动附加合计行）。

另附 **预设方案系统**（全 6 大模块规则保存、一键回填与 JSON 导入导出分享）、**桌面端右键级联菜单**（单一入口「用 SheetCraft 处理」展开 6 大功能二级菜单，支持一键注册/卸载，无需管理员权限）与 **Android 系统 Intent 集成**（支持微信/文件管理器「打开方式」与单/多文件「分享给 SheetCraft」）。

---

## 本地开发与多端打包

### 前置依赖
- Rust（推荐 1.85+，纯 Rust 零 C 依赖）
- Node.js 20+

### 桌面端（Windows / macOS / Linux）

```bash
# 安装前端依赖
npm install

# 桌面开发模式（热重载）
npm run tauri dev

# 运行纯 Rust 核心单元测试
cargo test --workspace

# 桌面端 Release 打包（当前主机架构）
npm run tauri build

# macOS 交叉/指定架构打包（需先 rustup target add x86_64-apple-darwin aarch64-apple-darwin）
npm run tauri:build:mac-arm64
npm run tauri:build:mac-intel
npm run tauri:build:mac-universal
```

> Linux 构建（含 `x86_64` 与 `aarch64`）需安装系统 WebKitGTK 依赖（如 Ubuntu：`libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf xdg-utils`）；在 ARM64 Linux 主机（或 GitHub Actions `ubuntu-22.04-arm`）上执行 `npm run tauri build` 即可生成 `aarch64.AppImage` / `arm64.deb` / `aarch64.rpm`。

### Android 端打包

需预先安装 Android SDK / NDK（配置 `ANDROID_HOME`、`NDK_HOME` 与 `JAVA_HOME`）并添加 Rust Android target：

```bash
rustup target add aarch64-linux-android armv7-linux-androideabi x86_64-linux-android

# 首次初始化 Android 工程（生成 src-tauri/gen/android）
npm run tauri android init

# 注入 Android Intent 过滤规则与 MainActivity 桥接
node scripts/patch-android-project.mjs

# 构建 Android APK / AAB
npm run tauri android build
```

---

## 📄 开源协议

本项目采用 [GNU General Public License v3.0 (GPL-3.0)](LICENSE) 开源协议。

---

## ⚡ 给小氖喵充点电

如果 **SheetCraft** 帮你在繁琐的表格海洋里省下了宝贵的摸鱼时间，欢迎随手投喂一点小鱼干——所有赞赏都将专款专用于给本项目的头号码农 **小氖喵 🐱**（Google Neon）续费充能，让它继续精神抖擞地写 Rust、画界面、卷新功能！

<table>
  <tr>
    <td align="center" valign="top" width="50%">
      <img src="docs/assets/wechat.png" width="220" alt="微信赞赏码" /><br />
      <sub><b>微信投喂</b></sub>
    </td>
    <td align="center" valign="top" width="50%">
      <img src="docs/assets/alipay.png" width="220" alt="支付宝收款码" /><br />
      <sub><b>支付宝充能</b></sub>
    </td>
  </tr>
</table>
