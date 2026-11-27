<div align="center">
  <img src="https://raw.githubusercontent.com/ye4wzp/antigravity-hands/main/plugin/assets/logo.svg" alt="Antigravity Hands Logo" width="76" />
  <h1>Antigravity Hands（反重力之手）</h1>
  <p><strong>为 Google Antigravity 打造的跨平台开源 Computer Use 插件、MCP 服务与桌面端原生 Sidecar 控制台，带来接近 Codex 的丝滑桌面操控体验。</strong></p>
  <p>
    <a href="https://www.npmjs.com/package/antigravity-hands"><img src="https://img.shields.io/npm/v/antigravity-hands?color=0ea5e9&label=npm" alt="npm version" /></a>
    <a href="https://github.com/ye4wzp/antigravity-hands/releases/latest"><img src="https://img.shields.io/github/v/release/ye4wzp/antigravity-hands?color=6366f1&label=release" alt="GitHub release" /></a>
    <a href="https://github.com/ye4wzp/antigravity-hands/actions/workflows/ci.yml"><img src="https://github.com/ye4wzp/antigravity-hands/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
    <img src="https://img.shields.io/badge/platforms-macOS%20%7C%20Windows%20%7C%20Linux-1e293b" alt="Platforms" />
    <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT License" /></a>
  </p>
  <p>
    <a href="./README.md">English</a> · <strong>简体中文</strong> · <a href="./CHANGELOG.md">更新日志</a> · <a href="./docs/ARCHITECTURE.md">架构设计</a>
  </p>
</div>

<p align="center">
  <img src="https://raw.githubusercontent.com/ye4wzp/antigravity-hands/main/docs/media/hero-showcase.png" alt="Antigravity Hands 实机三联展示：Antigravity.app Live Console 控制台、macOS 备忘录 4.47 秒单脚本中文写入与 78 编号标注、计算器 100% 后台无抢焦 AXPress" width="100%" />
  <br />
  <sub>macOS 实机效果：左侧为 Antigravity.app 原生 <b>Hands Live Console</b> 侧边控制台；中间为单条 <code>hands_script</code> 冷启动备忘录 + 中文无损写入 + 78 个 Set-of-Marks 标注（全程 <b>4.47 秒</b>）；右侧为计算器 <code>128 × 64 = 8192</code> 全程 <b>100% 后台 AXPress</b>（鼠标 0 像素移动，总耗时 <b>2.86 秒</b>）。</sub>
</p>

---

一套标准插件原生打通 **Antigravity 全形态**（`agy` CLI、**Antigravity Desktop App**、**Antigravity IDE**）与 **三大桌面平台**（macOS ARM64/x64 · Windows x64 · Linux x64），并专门针对 **WPS Office / 微信 / 飞书 / 中文系统应用名 / 中文输入法** 做了深度适配。

## 一键零编译安装

仅需 **Node.js 22+**，无需本地安装 Xcode / Swift / .NET / Rust 编译器。安装器会自动从 GitHub Releases 下载并严格校验 **SHA-256** 的预编译原生驱动（内置 `curl` 自动吃代理兜底，兼容 Clash / Shadowrocket 等代理环境），并将完整自包含插件与 Sidecar 安装到 `~/.gemini/config/plugins/antigravity-hands`：

```bash
npx -y antigravity-hands install
npx -y antigravity-hands doctor
```

> 如仅需当前工作区生效，可执行 `npx -y antigravity-hands install --workspace`。

---

## 实机性能基准（Apple Silicon · macOS 15.8）

| 实机任务 | 传统截图类 MCP | Antigravity Hands（`v0.6.2`） |
| :--- | :--- | :--- |
| **系统计算器 `128 × 64 = 8192`**（8 键 + 验算 + SoM） | 8–10 轮对话，全程抢占鼠标 | **`2.86 秒`** 单脚本一次完成 · **100% 后台 `AXPress`**（11–31ms/键，鼠标纹丝不动） |
| **macOS 备忘录无障碍观测**（200 节点大窗口） | 截 PNG + 视觉模型来回解析 | **`552 ms`**（批量 `AXUIElementCopyMultipleAttributeValues` IPC，**提速 5.4 倍**） |
| **英文名 `"Notes"` 冷启动「备忘录」+ 写中文 + 78 编号标注** | 中文系统找不到应用 / 输入法乱码 | **`4.47 秒`** 单脚本零报错直达，中英文应用名互通、中文无损粘贴 |
| **WPS 38 页 PPT 翻到第 30 页并读取标题** | 10+ 轮滚屏截屏猜测（45 秒+） | **1 次 `hands_script` 几秒直达**（原生 `pagedown` 高速连发） |

<sub>*实测口径：Apple Silicon macOS 15.8.2 · Node v24.12，记录 `hands_script` 工具内壁钟执行时间（不含模型思考耗时）；5.4× 提速为同一 200 节点 macOS「备忘录」窗口下 `v0.6.1` 串行 AX IPC（2,744–3,005 ms）与 `v0.6.2+` 批量 `AXUIElementCopyMultipleAttributeValues`（552 ms）实机对照。*</sub>

---

## 核心特性（`v0.7`）

<p align="center">
  <img src="https://raw.githubusercontent.com/ye4wzp/antigravity-hands/main/docs/media/demo-walkthrough.gif" alt="Antigravity Hands v0.7 动态演示：冷启动备忘录、552ms 批量无障碍观测、78 编号标注、计算器 100% 后台 AXPress 与 Live Console 驾驶舱" width="92%" />
</p>

- **Antigravity.app 原生 Sidecar 驾驶舱（`Hands Live Console`）**：在 Antigravity 桌面端右侧辅助面板（Aux Pane）一键打开离线零依赖控制台——实时 SSE 推送桌面画面与 Set-of-Marks 叠图、**12 帧历史回放滑块**、**只读观察模式开关**、**应用作用域锁（App Scope Lock）**、后台无抢焦占比时间线、窗口一键唤起/截图标注，以及**一键可视化急停（立即发 `SIGUSR1` 隐藏 HUD 并中止正在执行的脚本循环）**。也可运行 `npx -y antigravity-hands sidecar --port 48120` 在浏览器独立打开。
- **类 Codex `cua_repl` 持久化 JS 沙盒（`hands_script`）**：零依赖 `node:vm` 受限异步沙盒，支持 `if/for/while`、跨轮持久化 `state`、FIFO 串行队列防竞态与 `max_ops` 保护，把 10 轮来回压缩成 1 次脚本几秒跑完。
- **三层混合感知 + 5.4× 批量无障碍提速（专治微信 / WPS / 飞书 / Electron）**：
  1. 优先通过批量 Mach IPC 读取系统无障碍树（`@e1..@eN`，后台可读、不截屏）；
  2. 节点稀疏时自动触发**原生离线中英文 OCR**（Apple Vision / Windows WinRT / Linux Tesseract），去重合并为可点击的 `@m1..@mN`；
  3. 视觉场景支持 **`hands_screenshot(annotate: true)` Set-of-Marks 编号叠图**，看号点击零坐标换算。
- **macOS `ScreenCaptureKit` 内存零落盘取帧 + 中英文应用名互通**：直接内存取帧（保留 `screencapture -l` 兜底）、0.2ms 黑屏帧拦截、支持 `"Notes"` ↔ `"备忘录"` / `"Calculator"` ↔ `"计算器"` / `"WeChat"` ↔ `"微信"` 等中英文双向冷启动与四步智能唤起。
- **中文无损输入 & Codex 级安全护栏**：
  - 中文/Emoji 走「备份原剪贴板 → 写入 → 粘贴 → 还原」，彻底告别输入法串键；
  - 被控窗口自动亮起**截屏完全不可见的蓝色呼吸光晕 + 点击涟漪**；
  - 默认拦截密码框、密码管理器（1Password / 钥匙串 / Bitwarden）与中英文高危按钮（发送/删除/支付等），按 **`Esc`** 或移动鼠标随时急停。

---

## `hands_script` 代码示例

```js
await hands.focus("Notes");                                       // 英文名直接冷启动中文「备忘录」
const obs = await hands.observe("备忘录");                         // 200 节点批量 AX 观测 ~552ms
await hands.key(["cmd", "n"]);
await hands.type("v0.6.2 提速验收\n1. 中英文应用名零报错唤起\n2. 批量无障碍观测实测提速");
return await hands.screenshot({ app: "备忘录", annotate: true });  // 实时同步 78 编号叠图到 Live Console
```

### 开启 macOS 系统权限

在 **系统设置 → 隐私与安全性** 为宿主应用（**Terminal / iTerm / Antigravity**）开启：
1. **辅助功能**
2. **录屏与系统录音**

重启一次 Antigravity / 终端后即可在对话中直接输入：

```text
/antigravity-hands:computer-use 打开系统「计算器」，全程后台不抢鼠标算完 128 × 64，并把 Set-of-Marks 叠图同步到 Hands Live Console。
```

---

## 平台支持矩阵

| 平台 | 预编译驱动 | 底层驱动实现 |
| :--- | :--- | :--- |
| **macOS** (ARM64 / x64) | `macos-arm64` · `macos-x64` | `drivers/macos`（Swift）— `ScreenCaptureKit` 多屏异形 DPI 内存取帧、批量 AX IPC + 后台操作、中英文应用名互通、Vision 中英文 OCR、SoM 叠图、无损剪贴板、四步智能唤起、黑屏帧拦截、原生 `repeat`、多屏跟随光晕 HUD + 点击涟漪、`Esc`/鼠标让权、`SIGUSR1` 实时钩子 |
| **Windows** (x64) | `windows.exe` | `drivers/windows`（C# .NET 8 单文件压缩瘦身）— UIA 树与后台 `Invoke`/`Value`、`PrintWindow` + SoM 叠图、WinRT OCR、`SendInput` 原生 `repeat` + 无损粘贴、`WDA_EXCLUDEFROMCAPTURE` 隐身光晕 HUD、`WH_KEYBOARD_LL` 全局 `Esc` |
| **Linux** (X11 / Wayland x64) | `linux-x64` | `drivers/linux`（Rust）— X11（`wmctrl`/`xdotool`/`xclip`/`import`）+ 原生 Wayland（`hyprctl`/`swaymsg`/`wtype`/`ydotool`/`wl-copy`/`grim`）+ 可选 AT-SPI2 无障碍桥接 + `tesseract` 中英文 OCR |

---

## 从源码编译（开发者）

```bash
git clone https://github.com/ye4wzp/antigravity-hands.git
cd antigravity-hands

npm install
npm run build:all          # 编译 TypeScript 核心 + 签名 macOS Swift 原生驱动
npm test                   # 运行 20 项单元测试、沙盒、Sidecar 与 MCP 协议测试
node dist/cli.js install
node dist/cli.js doctor
```

## 文档与开源协议

- [系统架构设计](./docs/ARCHITECTURE.md) · [跨平台 Driver JSON-RPC 协议规范 (v1.0)](./docs/DRIVER_PROTOCOL.md) · [参与贡献指南](./CONTRIBUTING.md)
- 基于 [MIT](./LICENSE) 协议开源
