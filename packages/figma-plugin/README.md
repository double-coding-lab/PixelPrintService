# PixelPrint Figma 插件

从 Figma 选中一个页面画板或节点，使用自己的 PixelPrint 账号发起 H5 / React Native 生成，查看进度并打开在线会话。

默认连接 [PixelPrint 社区版](https://pp.lantao.work/)。此目录是可独立安装依赖和构建的 Figma 插件包，源码、图标及构建脚本都在本目录。

## 构建与导入

使用 Node.js 24：

```bash
cd packages/figma-plugin
npm ci
npm run check
```

在 Figma 的开发插件菜单中创建自己的插件，将 Figma 分配的数字 ID 填入 `plugin.config.json` 的 `figmaPluginId`，重新执行 `npm run build`，再从开发插件菜单导入 `dist/manifest.json`。构建生成 `code.js`、`ui.html`、`manifest.json`；`dist/` 和依赖目录由 Git 忽略。

构建成功不等于已发布至 Figma 社区。商店发布需由插件账号所有者通过 Figma 完成。

## 使用

1. 打开 Figma 文件并选择一个画板或节点，运行插件。
2. 点击“登录 PixelPrint”，在外部浏览器使用平台支持的 GitHub、访客或本地账号登录，确认授权，然后返回插件。授权页面与 CLI 共用，明确显示“CLI / Figma 插件”。
3. 点击“打开平台配置凭据”，在工作台保存本人的 Figma Token。使用个人模型时，另填本人的模型地址、名称和 API Key。返回插件刷新凭据状态，在“生成模型”中选择个人模型或账号有权使用的平台模型。插件只读取可选项和凭据状态，生成前会重新核验。模型失效时请刷新后重新选择。
4. 若 Figma 没有提供当前文件标识，粘贴当前稿件链接并确认属于当前文件；链接中的节点会被当前选中节点覆盖。
5. 选择 H5 或 React Native，填写补充需求并生成。会话保存到本人对应目标的默认 CLI 工作区；点击在线链接查看预览、继续对话或下载源码。

关闭插件只退出进度查看，任务仍在服务器执行。再次打开、登录后，可以重新连接上次会话。插件本地只保存稿件链接、生成目标及上次会话标识；登录授权只保留在本次内存中。

## 自部署平台

修改 `plugin.config.json` 中的 `platformOrigin` 为自己的 **HTTPS 根地址**，然后重新构建、重新导入插件。清单只允许连接这一来源，登录、个人凭据和上次会话均使用该平台。切换来源后首次启动应登录对应账号，历史会话入口按来源校验。

服务端需包含本仓的 Figma 插件跨源适配。插件复用社区 CLI 的 verifier 绑定浏览器授权，以及既有工作区、会话和时间线接口；不需要注册额外 OAuth App。跨源业务访问只接受浏览器授权的客户端 Bearer，禁用 Cookie，并限定为凭据状态与授权模型查询、默认工作区、创建会话和读取进度。其他写接口保持原有权限边界。

生成写请求不会自动重发。若提交时发生网络超时，请先打开平台检查会话列表，避免手动重复创建。选区名称、规则反馈及失败诊断只以文本展示，不执行返回的内容。此包的验证采用离线 API、Figma 宿主替身和浏览器模拟，不消耗用户模型额度。

## 验证

`npm run check` 执行离线客户端与宿主沙箱测试并构建。仓库维护者可在主项目安装 `preview-browser` 依赖后执行真实浏览器模拟：

```bash
PIXELPRINT_PLUGIN_BROWSER=/path/to/chromium npm test
```

独立检出此目录时，可用 `PIXELPRINT_PLAYWRIGHT_MODULE=file:///path/to/playwright-core/index.mjs` 指向已安装的 Playwright 模块。浏览器测试使用本地隔离 iframe 和离线响应，覆盖授权、个人凭据、生成、进度、来源隔离及窄屏布局。
