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

超过 10 MB 的文件只显示提示，不载入编辑器。找不到 Git 时，仓库按普通文件夹打开并给出提示。macOS 上会依次查找 `PATH`、`/opt/homebrew/bin`、`/usr/local/bin`；只有安装了 Xcode 命令行工具时才使用 `/usr/bin/git`。

## 检查与测试

| 命令                                         | 内容                                      |
| -------------------------------------------- | ----------------------------------------- |
| `npm run lint`                               | Prettier 格式检查和 TypeScript 类型检查   |
| `npm run format`                             | 按 Prettier 格式化                        |
| `npm test`                                   | Playwright 界面回归测试（使用模拟的后端） |
| `cd src-tauri && cargo fmt --check`          | Rust 格式检查                             |
| `cd src-tauri && cargo clippy --all-targets` | Rust 静态检查                             |
| `cd src-tauri && cargo test`                 | Rust 单元测试                             |

首次运行界面测试前执行 `npm run test:setup` 下载 Chromium。已经装有 Google Chrome 时，也可以用 `PLAYWRIGHT_CHANNEL=chrome npm test` 直接使用它。Rust 编译需要先有 `dist/`，首次请运行一次 `npm run build`。

每次推送和拉取请求都会在 GitHub Actions 上运行以上检查，Rust 部分覆盖 Linux、macOS 和 Windows。

## 版本

版本号以 `package.json` 为准，`tauri.conf.json` 直接引用它。`src-tauri/Cargo.toml` 需要手动保持一致，`npm run check:version` 会检查两者是否相同。

## 维护

[文档与视图架构](docs/architecture.md) 说明各模块持有的状态、后台刷新如何处理未保存的修改，以及打开不受信任仓库时的防护。

## 许可证

[MIT](LICENSE)
