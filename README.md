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

用 ⌘O（Windows/Linux 为 Ctrl+O）打开文件夹。Git 项目默认打开改动树，普通文件夹默认打开全部文件。普通文件夹按 Git 的规则列出文件：包括 `.env`、`.github` 这类隐藏文件，遵守 `.gitignore`，不列出 `.git` 等版本库目录；超过 50,000 个文件时只列出前面一部分。改动对照比较工作区和当前提交；切换到「文件内容」后可以编辑文本，并用 ⌘S 或 Ctrl+S 保存。

语法高亮按文件名识别语言，覆盖 CodeMirror 自带的约 150 种语言，包括 Go、Java、C/C++、C#、Kotlin、Swift、PHP、Ruby、Shell、SQL、YAML、TOML、XML、Vue、Dockerfile 等。每种语言在第一次打开相应文件时才加载。Makefile、`.env`、`.gitignore`、`.zshrc`、`*.conf`、`Cargo.lock`、`.jsonc`、`.svelte`、`.mdx` 这类文件按最接近的语言显示，Markdown 里的代码块按代码块标注的语言高亮。

文本编码会自动识别：UTF-8、带 BOM 的 UTF-8 和 UTF-16，以及 GBK、Big5、Shift_JIS、EUC-KR、Windows-1252 等旧编码。识别出的编码显示在状态栏右下角，保存时按原编码写回，BOM 也会保留。如果某个字符原编码装不下（例如在 GBK 文件里输入表情），会拒绝保存并指出是哪个字符。点击状态栏上的编码，可以换一种编码重新打开（识别错了，或者没有 BOM 的 UTF-16 文件被当成二进制时），也可以把文件转换为另一种编码后保存。只有解码后能原样写回的文件才按文本打开，所以保存不会改动没有编辑过的部分。

超过 10 MB 的文件只显示提示，不载入编辑器。找不到 Git 时，仓库按普通文件夹打开并给出提示。macOS 上会依次查找 `PATH`、`/opt/homebrew/bin`、`/usr/local/bin`；只有安装了 Xcode 命令行工具时才使用 `/usr/bin/git`。Git 和它启动的程序（hooks、Git LFS、gpg）使用登录 shell 设置的 `PATH`，与新开的终端窗口一致，因此能找到 Homebrew、nvm、fnm 等安装的工具。

### Git 操作

- **提交**：在改动树里勾选要提交的文件（默认全选，空格键切换勾选；有冲突的文件和嵌套的 Git 仓库不能勾选），在侧栏底部填写提交信息，点「提交」或按 ⌘↩ / Ctrl+↩。提交的是勾选文件在磁盘上的当前内容；其他已暂存的内容保持不变。打开的文件有未保存的编辑时，会先询问是否保存。提交时 hooks 运行得太久，可以点「取消」。Git 操作进行中不能关闭窗口；提交、推送和拉取可以先取消。
- **拉取 / 推送**：侧栏底部的下箭头旁显示已知待拉取数，上箭头旁显示待推送数。计数以上次获取的远程状态为准。没有上游时，「发布分支」会推送到 `origin` 或唯一的远程仓库，并建立跟踪。未检出分支时两项操作均不可用。出现「已分叉」时，请先在终端合并或变基，再返回应用。拉取只做快进，进行中的推送和拉取可以取消。
- **放弃改动**：打开改动文件后，用标题栏的撤销按钮把它恢复到上次提交的内容。当前内容会先移到废纸篓（Windows 和 Linux 为回收站），误操作时可以从那里找回。有冲突的文件需要在终端处理。

推送和拉取使用系统里已配置的凭据（钥匙串、Git Credential Manager、ssh-agent）。应用不会弹出密码输入；需要输入密码或确认主机密钥时，操作会失败并给出提示，请先在终端完成一次配置。提交和推送会运行仓库的 hooks，与命令行一致。

### 设置

在工作区标题旁点设置按钮，或使用 `⌘,`（Windows/Linux 为 `Ctrl+,`）。macOS 也可以从「Interline → 设置…」进入。设置窗口分为几栏，下次打开时停在上次看的那一栏。除了提交说明的模型配置要点「保存设置」，其他设置改了立即生效并保存。

- **通用**：界面语言，可选简体中文、English 或跟随系统。菜单栏和 Git 操作的提示也会跟着切换。
- **外观**：主题（跟随系统、浅色、深色），配色（纸张、石板、高对比度，每套都有浅色和深色），编辑器字号。
- **编辑器**：自动换行（也可以按 ⌥Z / Alt+Z 切换）和缩进宽度。缩进宽度决定 Tab 显示为几列；新加的缩进跟随文件已有的方式（Tab，或 2 个、4 个空格），没有缩进的文件才用这个宽度。
- **提交说明**：生成提交说明用的模型，见下一节。
- **关于**：版本号与许可证。

### 模型设置与提交说明

在设置的「提交说明」一栏选择 DeepSeek 或自定义 Chat Completions 兼容服务，填写模型名称和 API Key。自定义服务填写基础地址（例如 `https://example.com/v1`），应用会追加 `/chat/completions`。远端连接使用 HTTPS，本机回环地址支持 HTTP。

勾选文件，点击「生成说明」。首次可直接配置并生成。生成的标题使用当前的界面语言：中文界面写中文标题，英文界面写英文标题。只有主动生成时，所选文件的磁盘差异才会从本机发往设置中显示的服务地址。空输入框会填入可编辑标题；已有文字时可选择「替换原文」或「忽略」。提交仍由「提交」按钮单独触发。网络失败或差异超过 96 KiB 时可继续手写。所选文件使用仓库本地定义的内容过滤器时会提示手写。

模型配置和 Key 一起保存在系统凭据库中（macOS 钥匙串、Windows 凭据管理器、Linux Secret Service）。服务商、地址和模型名不是机密，另存一份在应用的配置目录里。打开设置时只读这一份，不访问凭据库，只有生成说明或保存新 Key 时才会访问。在 macOS 上，每次重新构建出的应用，第一次访问钥匙串时系统都会请求授权。Key 输入框留空可沿用同一服务地址的密钥，更换地址需输入对应的 Key，设置中可移除配置。

### 编辑快捷键

编辑器的快捷键与 VS Code 一致。「文件内容」和「改动对照」两个视图都能查找和跳转；改动对照是只读的，不能替换或修改。

按 ⌘P（Windows/Linux 为 Ctrl+P）可以按文件名快速打开文件：字母按顺序出现即可匹配，文件名开头、单词开头和连续的字母排在前面。还没输入时，先列出最近打开的文件，再列出有改动的文件。打开后，文件树会定位到这个文件；如果它不在改动列表里，侧栏会切到「全部文件」。

| 操作                     | macOS                  | Windows / Linux             |
| ------------------------ | ---------------------- | --------------------------- |
| 快速打开文件             | ⌘P                     | Ctrl+P                      |
| 查找                     | ⌘F                     | Ctrl+F                      |
| 替换                     | ⌥⌘F                    | Ctrl+H                      |
| 下一处 / 上一处          | ⌘G / ⇧⌘G，或 ↩ / ⇧↩    | F3 / Shift+F3，或 Enter     |
| 选中下一处相同内容       | ⌘D                     | Ctrl+D                      |
| 选中所有相同内容         | ⇧⌘L                    | Ctrl+Shift+L                |
| 跳转到行                 | ⌃G                     | Ctrl+G                      |
| 选中整行                 | ⌘L                     | Ctrl+L                      |
| 上移 / 下移行            | ⌥↑ / ⌥↓                | Alt+↑ / Alt+↓               |
| 向上 / 向下复制行        | ⇧⌥↑ / ⇧⌥↓              | Shift+Alt+↑ / Shift+Alt+↓   |
| 删除行                   | ⇧⌘K                    | Ctrl+Shift+K                |
| 在下方插入一行           | ⌘↩                     | Ctrl+Enter                  |
| 缩进 / 取消缩进          | ⌘] / ⌘[，或 Tab / ⇧Tab | Ctrl+] / Ctrl+[             |
| 切换行注释 / 块注释      | ⌘/ / ⇧⌥A               | Ctrl+/ / Shift+Alt+A        |
| 跳到匹配的括号           | ⇧⌘\                    | Ctrl+Shift+\                |
| 在上方 / 下方添加光标    | ⌥⌘↑ / ⌥⌘↓              | Ctrl+Alt+↑ / Ctrl+Alt+↓     |
| 添加光标 / 按列选择      | ⌥ 单击 / ⇧⌥ 拖动       | Alt 单击 / Shift+Alt 拖动   |
| 折叠 / 展开              | ⌥⌘[ / ⌥⌘]              | Ctrl+Shift+[ / Ctrl+Shift+] |
| 全部折叠 / 全部展开      | ⌃⌥[ / ⌃⌥]              | Ctrl+Alt+[ / Ctrl+Alt+]     |
| 自动换行（所有文件共用） | ⌥Z                     | Alt+Z                       |
| 撤销 / 重做              | ⌘Z / ⇧⌘Z               | Ctrl+Z / Ctrl+Y             |

焦点在文件树上时，⌘F 或 Ctrl+F 也会打开当前文件的查找。输入括号和引号时会自动补上另一半。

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
