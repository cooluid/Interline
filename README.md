# Interline 行间

用于浏览本地改动、编辑文本并提交推送的桌面应用。界面使用 TypeScript 和 CodeMirror 6，文件读写、目录监听和 Git 状态读取由 Tauri 2 的 Rust 后端处理。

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

用 ⌘O（Windows/Linux 为 Ctrl+O）打开文件夹。Git 项目默认打开改动树，普通文件夹默认打开全部文件。普通文件夹按 Git 的规则列出文件：包括 `.env`、`.github` 这类隐藏文件，遵守 `.gitignore`，不列出 `.git` 等版本库目录；超过 50,000 个文件时只列出前面一部分。改动对照比较工作区和当前提交；切换到「文件内容」后可以编辑 UTF-8 文本并用 ⌘S 或 Ctrl+S 保存。

超过 10 MB 的文件只显示提示，不载入编辑器。找不到 Git 时，仓库按普通文件夹打开并给出提示。macOS 上会依次查找 `PATH`、`/opt/homebrew/bin`、`/usr/local/bin`；只有安装了 Xcode 命令行工具时才使用 `/usr/bin/git`。Git 和它启动的程序（hooks、Git LFS、gpg）使用登录 shell 设置的 `PATH`，与新开的终端窗口一致，因此能找到 Homebrew、nvm、fnm 等安装的工具。

### Git 操作

- **提交**：在改动树里勾选要提交的文件（默认全选，空格键切换勾选；有冲突的文件和嵌套的 Git 仓库不能勾选），在侧栏底部填写提交信息，点「提交」或按 ⌘↩ / Ctrl+↩。提交的是勾选文件在磁盘上的当前内容；其他已暂存的内容保持不变。打开的文件有未保存的编辑时，会先询问是否保存。提交时 hooks 运行得太久，可以点「取消」。Git 操作进行中不能关闭窗口；提交、推送和拉取可以先取消。
- **拉取 / 推送**：侧栏底部的下箭头旁显示已知待拉取数，上箭头旁显示待推送数。计数以上次获取的远程状态为准。没有上游时，「发布分支」会推送到 `origin` 或唯一的远程仓库，并建立跟踪。未检出分支时两项操作均不可用。出现「已分叉」时，请先在终端合并或变基，再返回应用。拉取只做快进，进行中的推送和拉取可以取消。
- **放弃改动**：打开改动文件后，用标题栏的撤销按钮把它恢复到上次提交的内容。当前内容会先移到废纸篓（Windows 和 Linux 为回收站），误操作时可以从那里找回。有冲突的文件需要在终端处理。

推送和拉取使用系统里已配置的凭据（钥匙串、Git Credential Manager、ssh-agent）。应用不会弹出密码输入；需要输入密码或确认主机密钥时，操作会失败并给出提示，请先在终端完成一次配置。提交和推送会运行仓库的 hooks，与命令行一致。

### 模型设置与提交说明

在工作区标题旁点设置按钮，或使用 `⌘,`（Windows/Linux 为 `Ctrl+,`）。macOS 也可以从「Interline → 设置…」进入。选择 DeepSeek 或自定义 Chat Completions 兼容服务，填写模型名称和 API Key。自定义服务填写基础地址（例如 `https://example.com/v1`），应用会追加 `/chat/completions`。远端连接使用 HTTPS，本机回环地址支持 HTTP。

勾选文件，点击「生成说明」。首次可直接配置并生成。只有主动生成时，所选文件的磁盘差异才会从本机发往设置中显示的服务地址。空输入框会填入可编辑标题；已有文字时可选择「替换原文」或「忽略」。提交仍由「提交」按钮单独触发。网络失败或差异超过 96 KiB 时可继续手写。所选文件使用仓库本地定义的内容过滤器时会提示手写。

模型配置和 Key 一起保存在系统凭据库中（macOS 钥匙串、Windows 凭据管理器、Linux Secret Service）。Key 输入框留空可沿用同一服务地址的密钥，更换地址需输入对应的 Key，设置中可移除配置。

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
