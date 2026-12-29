# 社区版 CLI 与 Figma 插件

除了[在线工作台](https://pp.lantao.work/workbench)，社区版还提供终端和 Figma 两个入口。任务都由所连接的 PixelPrint 服务执行，可在网页继续对话、查看预览及下载源码。

| 入口       | 获取位置                                                                                                             | 适合场景                                   |
| ---------- | -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| 社区 CLI   | [PixelPrintCLI 独立仓库](https://github.com/double-coding-lab/PixelPrintCLI)；npm 包 `@double-coding/pixelprint-cli` | 终端生成、续聊、查看进度和下载源码         |
| Figma 插件 | 本仓 [packages/figma-plugin](../packages/figma-plugin/README.md)                                                     | 在设计稿中选择节点，发起生成并打开在线会话 |

本页仅适用于社区版：支持 **H5 / React Native**，默认连接 `https://pp.lantao.work`；用户自行配置模型地址、模型名称、API Key 和 Figma Token。两种客户端与网页共用所登录账号的凭据及访问权限。

## Figma 插件：选择节点并生成

以下截图来自当前插件界面的本地运行，使用**示例选区和离线接口响应**，不包含真实用户数据，也不代表实际模型生成或 Figma 商店发布结果。

### 1. 构建并导入

准备 Node.js 24，在主项目根目录执行：

```bash
cd packages/figma-plugin
npm ci
```

在 Figma 开发插件菜单创建插件，将真实数字 ID 填入 `plugin.config.json` 的 `figmaPluginId`，再执行 `npm run check`。从 Figma 开发插件菜单导入生成的 `dist/manifest.json`。完整构建与发布要求见[插件说明](../packages/figma-plugin/README.md)。

### 2. 选区、登录和配置本人凭据

1. 在 Figma 画布选中一个页面画板或节点，运行插件，检查“设计选区”。
2. 点击“登录 PixelPrint”，在外部浏览器完成平台登录并确认授权，然后返回插件。支持部署方启用的 GitHub、访客或本地账号。
3. 点击“打开平台配置凭据”，在网页保存本人的模型连接和 Figma Token，再回插件“刷新凭据状态”。已在同一账号保存过时直接复用。
4. 能读取文件标识时，插件会自动填写选中节点的完整链接。否则，粘贴稿件链接并确认。提交时若选区已变化，请核对新选区再点生成。

![社区版 Figma 插件：读取选区、登录与个人凭据入口（演示）](assets/usage/public-figma-connect.png)

### 3. 生成、查看进度和打开会话

选择 H5 或 React Native，填写补充需求，点击“生成代码”。默认保存到本人对应目标的 CLI 工作区。也可在“保存位置”选择或创建团队和工作区。团队项目使用本人的个人模型，团队成员可访问生成的会话。点击“在 PixelPrint 打开会话”查看源码、预览、继续修改或下载。

如果提交后没有收到回执，请保留原来的账号、选区、保存位置、生成目标、模型和需求，再点击“生成代码”找回同一次任务。选择“另开新任务”会创建新的生成请求。

![社区版 Figma 插件：提交生成、进度与在线会话入口（演示）](assets/usage/public-figma-generate.png)

关闭插件不会停止后台任务。重新打开并登录后，可“重新连接”上次会话。登录授权仅保留在插件内存，模型和 Figma 密钥由平台加密保存。

## CLI：在终端生成和续聊

本机需要 Node.js 24。安装、登录并配置本人凭据：

```bash
npm install --global @double-coding/pixelprint-cli
pixelprint login
pixelprint credentials model --base-url https://your-model.example/v1 --model your-model
pixelprint credentials figma
pixelprint credentials status
```

凭据命令会隐藏输入密钥；也可在网页保存后复用。生成与后续操作示例：

```bash
pixelprint generate 'https://www.figma.com/design/FILE_KEY/demo?node-id=1-2' \
  --target h5 --prompt '实现按钮点击切换' --out ./generated-home
pixelprint sessions
pixelprint progress '<会话ID>' --watch
pixelprint chat '<会话ID>' '调整按钮颜色，保留布局和交互'
pixelprint pull '<会话ID>' --out ./generated-home-v2
```

- `--prompt` 是补充功能或交互需求；`--out` 指定生成成功后的源码下载目录，目录必须尚不存在。
- 创建会话后会输出在线地址和会话 ID。关闭终端只退出本机等待，可用 `sessions` 找回会话，再用 `progress` 查看进度。
- 工作区创建者可以在网页的 **工作区设置 → 工作区归属** 中将整个 CLI 工作区转给团队。已有会话随工作区共享。下次默认生成会复用或新建个人工作区，如需继续在团队生成，请用 `--workspace` 指定工作区。
- 支持团队命令的 CLI 可用 `pixelprint team list` 和 `pixelprint workspaces list --team <团队ID>` 查询目标。生成时可加 `--team <团队ID> --workspace <工作区ID>` 核对归属，也可用 `--team <团队ID> --new-workspace <名称>` 创建团队工作区。先升级服务端，再使用新版 CLI。
- 默认按目标复用个人 CLI 工作区，`--workspace` 或 `--new-workspace` 可选择其他有权工作区。完整参数见 `pixelprint <命令> --help` 及[CLI README](https://github.com/double-coding-lab/PixelPrintCLI#readme)。

## 连接自行部署的社区平台

CLI 使用 `pixelprint login --server https://your-pixelprint.example`；Figma 插件修改 `plugin.config.json` 的 `platformOrigin`，重新构建并导入。插件平台地址须为 HTTPS 根地址。

先部署包含客户端授权和插件跨源适配的服务版本。客户端复用现有服务和个人凭据，无需另外部署编译服务或注册客户端 OAuth 应用；启用 GitHub 登录时仍按[部署指南](deployment/部署与配置.md)配置站点自己的 GitHub OAuth App。不同平台的账号、授权和会话分别管理。

返回[使用指南](使用指南.md) · [文档目录](README.md)。
