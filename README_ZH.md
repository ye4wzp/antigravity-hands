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
    <a href="./README.md">English</a> · <strong>简体中文</strong> · <a href="./CHANGELOG.md">更新日志</a> · <a href="./docs/ARCHITECTURE.md">架构设计</a> · <a href="./SECURITY.md">安全说明</a>
  </p>
</div>

<p align="center">
  <img src="https://raw.githubusercontent.com/ye4wzp/antigravity-hands/main/docs/media/hero-showcase.png" alt="Antigravity Hands v0.7.4 实机三联展示：70ms GPU 实时预览 Live Console（0.0% 空闲 CPU）、macOS 备忘录 4.47 秒中文无损写入与 78 编号标注、计算器 100% 后台无抢焦 AXPress" width="100%" />
  <br />
  <sub>macOS 实机效果（<code>v0.7.4</code>）：左侧为 Antigravity.app 原生 <b>Hands Live Console</b> 实时预览侧边栏（<b>70 ms</b> GPU 抓帧 · <b>0.0%</b> 空闲 CPU）；中间为单条 <code>hands_script</code> 冷启动备忘录 + 中文无损写入 + 78 个 Set-of-Marks 标注（全程 <b>4.47 秒</b>）；右侧为计算器 <code>128 × 64 = 8192</code> 全程 <b>100% 后台 AXPress</b>（鼠标 0 像素移动，总耗时 <b>2.86 秒</b>）。</sub>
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

## 实机性能基准（Apple Silicon · macOS 15.8 · `v0.8.0`）

| 实机任务 | 传统截图类 MCP | Antigravity Hands（`v0.8.0`） |
| :--- | :--- | :--- |
| **后台无抢焦多应用操控**（文本编辑 + 计算器 + Chrome 同脚本） | 每一步都切前台、抢鼠标、打断你干活 | **`2.03 秒`（12 步）** 同时操作 3 个后台窗口 · **`0` 次抢焦 · 鼠标 `0 px` 移动**（Chrome 按钮点击 + `480px` 精确滚动 + 中文输入 + 文本编辑 + 计算器） |
| **GPU 实时预览流**（`960px` JPEG · 连续 120 帧） | 命令行落盘 PNG（1–3 秒/帧），内存泄漏 | **`70 ms` 中位数**（65–75ms，**提速 39×**）· **`~102 MB` 稳态内存**（较 `1.49 GB` **降 93%**） |
| **驱动空载占用**（MCP + Sidecar 待机） | 常驻高耗电轮询 | **`0.0% CPU` · `21 MB` 内存**（按需挂载 Esc/鼠标监听，较 `7.8% CPU / 408–955 MB` 归零） |
| **Chrome 网页 DOM 批量 AX 观测**（89 节点） | 偶发 `ax=0` 掉回 3–4 秒慢速 OCR | **`87 ms` 中位数**（80–121ms，`AXEnhancedUserInterface` 主动唤醒 DOM 树） |
| **前台防误敲守卫**（`focus_mismatch`） | 没切前台直接把网址/回车敲进聊天框 | **`0.2 ms` 极速核验**；显式前台回退未切到目标窗口时立即中止 |
| **系统计算器 `128 × 64 = 8192`**（8 键 + 验算 + SoM） | 8–10 轮对话，全程抢占鼠标 | **`2.86 秒`** 单脚本一次完成 · **100% 后台 `AXPress`**（11–31ms/键，鼠标纹丝不动） |
| **macOS 备忘录 200 节点观测 + 冷启动中文写入** | 中文系统找不到应用 / 输入法乱码 | **`552 ms`** 批量 AX（**提速 5.4×**）· **`4.47 秒`** 全程单脚本 + 78 编号标注 |
| **Cloudflare + Dynadot 跨站 DNS/SSL 实战** | React 按钮空点 / 误触急停 | **`80 / 80` 全部成功（100%）**，`0` 次误触发急停，驱动总执行仅 **`11.33 秒`** |

<sub>*实测口径：Apple Silicon macOS 15.8.2 · Node v24.12 实机测得 `macos-swift v0.8.0` 驱动耗时（不含大模型思考时间）。后台无抢焦测试在同一条 12 步 `hands_script` 内并行操控后台「文本编辑」（中英+Emoji 🚀）、后台「计算器」（`42`）和后台 Google Chrome（DOM 按钮点击、`480px` div 滚动、`453px` PageDown、中文输入 `后台中文测试888`），全程前台保持 `Antigravity` 不变、物理鼠标偏移 `(0, 0)`。*</sub>

---

## 核心特性（`v0.8.0`）

<p align="center">
  <img src="https://raw.githubusercontent.com/ye4wzp/antigravity-hands/main/docs/media/demo-walkthrough.gif" alt="Antigravity Hands 实时演示：70ms GPU 实时预览 Sidecar、87ms Chrome AX 唤醒、78 编号标注、后台无抢焦操控与实测基准对比" width="92%" />
</p>

- **真正后台无抢焦事件投递（macOS `v0.8.1` 智能三层路由）**：原生 Cocoa/SwiftUI 与 Safari/WPS 的无障碍控件优先走 Tier-1 `AXPress`/`AXSetValue`；Chrome / Chromium / Electron / 原生应用坐标操作默认走 Tier-2 **窗口定向 `CGEventPostToPid`** + 独立 `privateState` 事件源（点击、双击、右键、拖拽、平滑滚轮、200+ 字长中文 100% 零丢字、`clear_first` 零抢焦清空与快捷键全部直投目标进程），**前台不抢焦、物理鼠标 `0 px` 位移、不碰剪贴板、并发晃鼠标不误触发急停**；针对 Qt（WPS/微信）与 WebKit（Safari）非 AX 操作自动切 Tier-3 前台回退并受 `focus_mismatch` 守卫保护，彻底杜绝静默丢点击。
- **Antigravity.app 原生实时预览驾驶舱（`Hands Live Console`）**：在 Antigravity 桌面端右侧辅助面板（Aux Pane）一键打开零依赖控制台——后台 GPU 静默抓帧（~70ms/帧，动作后 180ms 立即补刷，三级自适应 `0.8s / 2.2s / 5s` 节流，锁屏/熔断自动指数退避，像素去重双缓冲无闪烁）、**`● Live: ON / PAUSED`** 开关、Windows 列表一键 **`Watch`** 后台盯着任意窗口、**12 帧历史回放滑块**、**只读观察模式开关**、**应用作用域锁（App Scope Lock）** 与 **一键可视化急停**。仅监听 `127.0.0.1` 并对全部 `/api/*` 强制 Token 鉴权 + `Host`/`Origin` 校验 + 安全策略拦截。也可运行 `npx -y antigravity-hands sidecar --port 48120` 独立启动（未配置 `ANTIGRAVITY_SIDECAR_UI_TOKEN` 时自动生成随机 Token 并打印带 Token 的 URL）。
- **类 Codex `cua_repl` 持久化 JS 沙盒（`hands_script`）**：零依赖 `node:vm` 受限异步沙盒，支持 `if/for/while`、跨轮持久化 `state`、跨 realm 正则匹配与空间检索（`findBelow`/`findNear`/`isNearBottom`）、FIFO 串行队列与 `max_ops` 保护，把 10 轮来回压缩成 1 次脚本几秒跑完。
- **三层混合感知 + 浏览器 DOM 唤醒（专治 Chrome / 微信 / WPS / 飞书 / Electron）**：
  1. 优先通过批量 Mach IPC + `AXEnhancedUserInterface` 读取无障碍树（`@e1..@eN`，后台可读、不截屏）；
  2. 节点稀疏时自动触发**原生离线中英文 OCR** + 图标噪点清洗与按钮短词加权，合并为可点击的 `@m1..@mN`；
  3. 视觉场景支持 **`hands_screenshot(annotate: true)` Set-of-Marks 编号叠图**，看号点击零坐标换算。
- **零串味无损输入 & 企业级安全护栏**：
  - 后台模式用 `Unicode postToPid` 直接送达中英文（零剪贴板干扰）；显式前台/浏览器 Emoji 自动回退 **`changeCount` 防护无损剪贴板**（保存→粘贴→原样恢复），独立 `privateState` 事件源彻底清零修饰键残留；
  - 前台回退模式自带 `0.2ms` `focus_mismatch` 校验，杜绝把网址/回车误敲进 Antigravity 输入框；按需挂载监听实现 **`0.0%` 空闲 CPU**，默认拦截密码框、密码管理器与高危按钮；运行期隐私安全 JSONL 审计日志（7 天保留、8 类异常检测）可通过 `npx -y antigravity-hands report` 或 `hands_status` 查看。

---

## `hands_script` 代码示例

```js
// macOS 后台无抢焦工作流 —— 你继续在前台写代码或聊天，Agent 自己在后台操作 Chrome！
const obs = await hands.observe("Google Chrome");                    // 后台静默 AX + OCR 观测
await hands.click(obs.find("添加记录"));                              // 窗口定向后台点击（鼠标 0px 移动）
await hands.type("后台零抢焦测试", obs.find("名称"));                 // Unicode 直投进程（不碰剪贴板）
await hands.scroll(600, 420, -240, { repeat: 2 });                   // 后台平滑滚动
return await hands.screenshot({ app: "Google Chrome", annotate: true });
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
| **Windows** (x64) | `windows.exe` | `drivers/windows`（C# .NET 8 自包含单文件压缩、`PerMonitorV2`、`IncludeNativeLibrariesForSelfExtract`）— UIA 树与后台 `Invoke`/`Value`、`PrintWindow` + SoM 叠图、WinRT OCR、`SendInput` 原生 `repeat` + 无损粘贴、`WDA_EXCLUDEFROMCAPTURE` 隐身光晕 HUD、按需挂载 `WH_KEYBOARD_LL` `Esc`（过滤注入按键） |
| **Linux** (X11 / Wayland x64) | `linux-x64` | `drivers/linux`（Rust）— X11（`wmctrl`/`xdotool`/`xclip`/`import`）+ 原生 Wayland（`hyprctl`/`swaymsg` 整数 ID 聚焦、`wtype`/`ydotool`、`wl-copy`、`grim` 裁剪）+ 可选 AT-SPI2 快照桥接（坐标点击）+ `tesseract` 中英文 OCR + `SIGUSR1` 急停钩子 |

---

## 从源码编译（开发者）

```bash
git clone https://github.com/ye4wzp/antigravity-hands.git
cd antigravity-hands

npm install
npm run build:all          # 编译 TypeScript 核心 + 签名 macOS Swift 原生驱动
npm test                   # 运行单元测试、沙盒、Sidecar、持久化与 MCP 协议测试
node dist/cli.js install
node dist/cli.js doctor
```

## 文档与开源协议

- [系统架构设计](./docs/ARCHITECTURE.md) · [跨平台 Driver JSON-RPC 协议规范 (v1.0)](./docs/DRIVER_PROTOCOL.md) · [安全说明](./SECURITY.md) · [参与贡献指南](./CONTRIBUTING.md)
- 基于 [MIT](./LICENSE) 协议开源
