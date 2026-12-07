# 发布与自动更新

推送 `v*` 标签后，GitHub Actions 构建 macOS 通用版应用（Apple 芯片和 Intel 都能用）。应用用 Developer ID 签名并经 Apple 公证，与更新清单一起放进一个**草稿** Release。草稿发布之后，已安装的应用才会看到这个新版本。

## 自动更新怎么工作

- 应用启动约 20 秒后检查一次，之后每 6 小时检查一次。检查请求的是 `https://github.com/cooluid/Interline/releases/latest/download/latest.json`，这个地址指向最新一个已发布（不是草稿或预发布）的 Release。
- 发现新版本就在后台下载，用 `tauri.conf.json` 里的公钥核对签名，然后替换磁盘上的应用。正在运行的应用不受影响；状态栏右下角出现「重启以更新」。
- 点「重启以更新」，就像退出应用：有未保存的编辑会先询问，Git 操作进行中不能关闭。有窗口留下，就不重启。不点也没关系，下次启动就是新版本。
- 「设置 → 通用 → 自动更新」可以关掉后台检查。「设置 → 关于」和菜单「Interline → 检查更新…」可以随时手动检查，这两处也会显示下载进度和失败原因。开发版本（`tauri dev`）不检查更新。
- 签名里带着版本号（`requireSignedVersion`）。有人篡改清单，把旧版本的安装包标成新版本号，应用也会拒绝，不会被降级。
- 应用在 `/Applications` 里、当前用户又没有写权限时，macOS 会请求管理员密码来替换应用。

更新要求 Release 能匿名下载，所以 GitHub 仓库得是公开的。仓库是私有的话，需要把 `latest.json` 和安装包放到其他公开地址，再改 `plugins.updater.endpoints`。

## 一次性准备

### 1. 更新签名密钥

在终端运行。命令会让你设一个密码：

```sh
npm run tauri signer generate -- -w ~/.tauri/interline.key
```

公钥（`~/.tauri/interline.key.pub` 的内容）填进 `src-tauri/tauri.conf.json` 的 `plugins.updater.pubkey` 并提交。私钥和密码放进密码管理器备份：**丢了私钥，已安装的应用就再也收不到更新**，只能让用户手动下载新版。

### 2. Developer ID 证书

需要 Apple Developer Program 的账户持有人（Account Holder）身份，个人账号就是。

1. Xcode → 设置 → Accounts，选中账号，点「Manage Certificates…」，点左下角的「+」，选「Developer ID Application」。
2. 打开「钥匙串访问」→「登录」→「我的证书」，找到「Developer ID Application: 你的名字 (TEAMID)」。右键选「导出」，存成 `.p12`，设一个导出密码。
3. 在终端把它转成一行文本，复制到剪贴板：

   ```sh
   base64 -i ~/Desktop/DeveloperID.p12 | pbcopy
   ```

### 3. 公证用的 App 专用密码

在 [account.apple.com](https://account.apple.com) →「登录与安全」→「App 专用密码」里生成一个。Team ID 是 [developer.apple.com/account](https://developer.apple.com/account) →「会员资格详细信息」里的 10 位字符。

### 4. GitHub Secrets

打开仓库的 Settings → Secrets and variables → Actions，添加：

| 名称                                 | 内容                                                          |
| ------------------------------------ | ------------------------------------------------------------- |
| `APPLE_CERTIFICATE`                  | 第 2 步复制的 base64 文本                                     |
| `APPLE_CERTIFICATE_PASSWORD`         | `.p12` 的导出密码                                             |
| `APPLE_SIGNING_IDENTITY`             | 证书全名，例如 `Developer ID Application: Your Name (TEAMID)` |
| `APPLE_ID`                           | Apple 账号的邮箱                                              |
| `APPLE_PASSWORD`                     | 第 3 步的 App 专用密码                                        |
| `APPLE_TEAM_ID`                      | Team ID                                                       |
| `TAURI_SIGNING_PRIVATE_KEY`          | `~/.tauri/interline.key` 文件的内容                           |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | 第 1 步设的密码                                               |

配好后，可以在 Actions → Release → Run workflow 手动运行一次。手动运行只构建、签名、公证并检查，不建 Release，结果可以在这次运行的 Artifacts 里下载。

## 每次发布

```sh
npm run bump -- 0.2.0
git commit -am "Release 0.2.0"
git tag v0.2.0
git push origin main v0.2.0
```

`bump` 会同时改 `package.json`、`package-lock.json`、`Cargo.toml` 和 `Cargo.lock`，并拒绝不比当前版本新的版本号。工作流大约 10 到 20 分钟，主要花在编译两种架构和等待公证上。完成后，Releases 页面会多一个草稿，附件有：

- `Interline_0.2.0_universal.dmg`：给新用户下载安装。
- `Interline_0.2.0_universal.app.tar.gz` 和 `.sig`：给自动更新用。
- `latest.json`：更新清单。

在草稿里补充更新说明，再点「Publish release」。已安装的应用最迟 6 小时内会发现新版本。

工作流会挡住这些错误：标签和 `package.json` 的版本不一致；应用没有用 Developer ID 签名，或公证票据没有附上；更新包的签名和 `tauri.conf.json` 里的公钥不是一对，或签名里没有正确的版本号（`scripts/update-manifest.mjs`）。

## 签名带来的变化

- 本机的 `npm run tauri build` 照旧用临时签名（`tauri.macos.conf.json` 里的 `"-"`），不生成更新包，也不需要私钥。只有工作流在 `--config src-tauri/tauri.release.conf.json` 时生成更新包。
- 正式版用 Developer ID 签名，钥匙串按「同一开发者、同一应用」识别它，所以更新以后读取模型配置不会再请求授权。但从临时签名的版本换到第一个正式版时，还是要授权一次。
- 0.1.6 及更早的版本里没有更新功能，需要手动下载第一个正式版安装一次。
