# Antigravity Hands（反重力之手）

**为 Google Antigravity（反重力）打造的跨平台开源 Computer Use 插件与 MCP 服务，带来接近 Codex 的丝滑桌面操控体验。**

[English](./README.md) | 简体中文 | [更新日志](./CHANGELOG.md)

一套标准插件同时原生适配 **Antigravity 全形态**（`agy` CLI、Antigravity Desktop App、Antigravity IDE）与 **三大桌面平台**（macOS / Windows / Linux）。

<p align="center">
  <img src="https://raw.githubusercontent.com/ye4wzp/antigravity-hands/main/docs/media/som-demo.png" alt="macOS 计算器后台无抢焦操作与 Set-of-Marks 编号叠图实测效果" width="260" />
  <br />
  <sub>实机演示：系统「计算器」在后台通过 <code>AXPress</code> 无抢焦算完 <code>7 × 8 = 56</code>（鼠标纹丝不动），随后生成的 Set-of-Marks（<code>annotate: true</code>）编号叠图，且蓝色 HUD 光晕对截屏完全隐身。</sub>
</p>

---

## 核心特性（v0.6）

- **Antigravity.app 原生 Sidecar 实时控制台（`Hands Live Console`）**：在 Antigravity 桌面端右侧辅助面板（Aux Pane）直接打开离线零依赖的可视化控制台——实时 SSE 推送桌面画面与 Set-of-Marks 叠图、脉冲点击坐标指示器、每步耗时与后台占比时间线、窗口一键唤起/截图标注、以及**一键可视化急停（立即触发 `SIGUSR1` 隐藏 HUD 并中断正在运行的脚本循环）**。也可通过 `npx -y antigravity-hands sidecar --port 48120` 独立在浏览器打开。
- **类 Codex `cua_repl` 持久化 JS 沙盒（`hands_script`）**：内置零依赖 `node:vm` 受限异步沙盒，支持 `if/for/while`、跨轮持久化 `state`、FIFO 串行队列防竞态与 `max_ops` 保护；像「打开 WPS PPT → 连翻 30 页 → 读标题」一次脚本几秒跑完，不再一轮一轮盲试。
- **三层混合感知（专治微信 / WPS / 飞书 / Electron）**：
  1. 优先读系统无障碍树（`@e1..@eN`，不截屏、后台可读）；
  2. 节点稀疏时自动触发**原生离线中英文 OCR**（macOS Apple Vision / Windows WinRT / Linux Tesseract），去重合并为可点击的 `@m1..@mN`；
  3. 视觉场景支持 **`hands_screenshot(annotate: true)` Set-of-Marks 编号叠图**，模型看号点击、零坐标换算。
- **macOS 原生 `ScreenCaptureKit` 内存零落盘取帧**：直接内存拿 `CGImage`（保留 `screencapture -l` 自动兜底），搭配 0.2ms 全黑帧拦截（`window_not_visible`）与默认高效 JPEG 输出，速度翻倍、杜绝临时文件刷屏。
- **四步智能唤起 & 原生高速连发**：`hands_focus_app` 完整支持 `unhide → activate → 取消 Dock 最小化 + AXRaise → 重开/启动主窗口` 并直接返回最新 `window_id`；`key`/`scroll` 原生支持 `repeat` 高速连发（每步校验 `Esc` 急停）。
- **中文无损输入 & Codex 级人机共存**：
  - 中文/Emoji 走「备份原剪贴板 → 写入 → 粘贴 → 还原」，告别输入法串键乱码；
  - 被控窗口自动亮起**截屏不可见的蓝色呼吸光晕 + 悬浮状态条 + 点击涟漪**；
  - 随时按 **`Esc`** 或大幅移动鼠标即刻急停，Antigravity `Stop` 钩子通过 `SIGUSR1` 毫秒级隐藏 HUD 并释放修饰键；默认拦截密码框、密码管理器与中英文破坏性按钮（发送/删除/支付等）。

---

## `hands_script` 代码示例

```js
await hands.focus("WPS Office");
await hands.doubleClick({ app: "WPS Office", ocr_text: "OPC社区讲解_子非鱼讲解版.pptx" });
await hands.waitFor({ app: "WPS Office", ocr_text: "/38", timeout_ms: 8000 });
await hands.key("pagedown", { repeat: 29, delay_ms: 35 }); // 原生约 1 秒连翻完
await hands.wait(250);
const p30 = await hands.observe("WPS Office");
return { title: p30.window_title, lines: p30.lines.slice(0, 10) };
```

---

## 快速开始

### 一键零编译安装（macOS / Windows / Linux）

仅需 **Node.js 22+**，无需本地安装 Swift / .NET / Rust 编译器。安装器会自动从 GitHub Releases 下载并做 **SHA-256 校验**的对应平台原生驱动，并把完整自包含插件安装到 `~/.gemini/config/plugins/antigravity-hands`（一次覆盖 `agy` CLI / Desktop App / IDE）：

```bash
npx -y antigravity-hands install
npx -y antigravity-hands doctor
```

> 如仅需当前项目生效，可执行 `npx -y antigravity-hands install --workspace`。

在 **系统设置 → 隐私与安全性** 为宿主应用（**Terminal / iTerm / Antigravity**）开启 **辅助功能** 与 **录屏与系统录音** 权限，重启后即可在对话中直接输入：

```text
/antigravity-hands:computer-use 打开系统「备忘录」，新建一条测试笔记并写入今天的 3 条待办。
```

### 从源码编译（开发者）

```bash
git clone https://github.com/ye4wzp/antigravity-hands.git
cd antigravity-hands

npm install
npm run build:all          # 编译 TypeScript 核心 + 签名 macOS Swift 原生驱动
npm test                   # 运行单元测试、沙盒安全与 MCP 协议测试
node dist/cli.js install
node dist/cli.js doctor
```

---

## 平台支持矩阵

| 平台 | 底层驱动 | 状态 |
| :--- | :--- | :--- |
| **macOS** (ARM64 / x64) | `drivers/macos`（Swift） | **v0.5 完整版**（`ScreenCaptureKit` 内存取帧、AX 去重与后台操作、Vision 中英文 OCR、SoM 叠图、无损剪贴板、四步智能唤起、黑屏帧拦截、原生 `repeat`、多屏光晕 HUD + 点击涟漪、`Esc`/鼠标让权、`SIGUSR1` 实时钩子） |
| **Windows** (x64 / ARM64) | `drivers/windows`（C# .NET 8） | **v0.5 全协议实现 + CI 就绪**（UIA 树与后台 `Invoke`/`Value`、`PrintWindow` + SoM 叠图、WinRT OCR、`SendInput` 原生 `repeat` + 无损粘贴、`WDA_EXCLUDEFROMCAPTURE` 隐身光晕 HUD、`WH_KEYBOARD_LL` 全局 `Esc`） |
| **Linux** (X11 / Wayland) | `drivers/linux`（Rust） | **v0.5 实用版 + CI 就绪**（`wmctrl`/`xdotool` 窗口与原生 `repeat` 键鼠、无损 `xclip`/`wl-copy` 剪贴板、截屏与 `tesseract` 中英文 OCR） |

---

## 文档与贡献

- [系统架构设计](./docs/ARCHITECTURE.md)
- [跨平台 Driver JSON-RPC 协议规范 (v1.0)](./docs/DRIVER_PROTOCOL.md)
- [参与贡献指南](./CONTRIBUTING.md)

## 开源协议

[MIT](./LICENSE)
