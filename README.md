# Interline 行间

用于浏览本地改动和编辑文本的桌面应用。界面使用 TypeScript 和 CodeMirror 6，文件读写、目录监听和 Git 状态读取由 Tauri 2 的 Rust 后端处理。

## 开发

安装 Node.js 22.12 或以上版本、Rust、Git 和当前平台的 Tauri 桌面构建依赖。在项目根目录执行：

```sh
npm ci
npm run tauri dev
```

在 macOS 构建本机架构的应用：

```sh
npm run tauri build -- --bundles app
```

应用位于 `src-tauri/target/release/bundle/macos/Interline.app`。

## 使用

用 ⌘O（Windows/Linux 为 Ctrl+O）打开文件夹。Git 项目默认打开改动树，普通文件夹默认打开全部文件。改动对照比较工作区和当前提交；切换到「文件内容」后可以编辑 UTF-8 文本并用 ⌘S 或 Ctrl+S 保存。

## 维护

[文档与视图架构](docs/architecture.md) 说明工作文本、磁盘快照和 Git 原文各由谁持有，以及后台刷新如何处理未保存的修改。

首次运行界面回归测试时执行 `npx playwright install chromium`，随后使用 `npm test`。
