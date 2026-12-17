---
id: project-architecture
revision: 21
summary: "Fastify全栈入口、宣传首页、登录、数据连接与部署"
primary: module
confidence: inferred
sourceDoc: ".Knowledge/stock-docs/项目架构终稿.md"
---
# 项目架构

Node.js 24 在一个 Fastify 应用中提供公开宣传首页、React 工作台、API 和预览资源。

## 核心规则

- `src/index.ts` 启动监听和关闭流程；`src/app.ts` 装配工具、身份、路由、静态文件与预览网关。
- `src/hooks/tools/index.ts` 挂载 `logging`、`redis`、`mysql`、`runtimeConfig`；连接失败和关闭时释放资源。
- 身份由本地账号、GitHub OAuth 或签名临时访客提供，业务统一使用 `request.getUser()`；账号命名空间、PKCE/Redis回调和访客留存见[请求身份](../stock-docs/项目架构终稿.md#请求身份与接口响应)。GitHub与访客的AI任务必须绑定本人的模型凭据。
- `/api/d2c` 统一注册工作区、团队、会话、凭据、文件、预览、版本和插件接口；页面来自 `dist/public`。上传解析器由 `uploadRoutes` 在上传模块作用域注册一次，限制单文件大小和表单部分数量。
- `connectMysql()` 仅认证与注册模型；`npm run db:init` 由 Docker 和 Compose 在应用启动前执行。按库持有 MySQL 命名锁，依实际结构创建表、补齐可空或有默认值的普通列及索引，兼容旧版 figma 枚举。升级失败阻止启动，已完成的 DDL 在重试时跳过，不自动删列或搬迁正文。部署细节见[数据库升级](../../docs/sql/README.md)。
- `project.config.json` 是运行配置入口，配置修改需要重启。详细字段见 `project-config`。
- 默认Compose部署应用、MySQL、Redis；compose.external.yaml只部署应用，运行配置接入外部服务。compose.build-proxy.yaml只传构建代理，不继承到运行环境。
- 应用镜像用于部署整个服务；预览使用本机固定 Node/Vite 子进程和 Chromium。前端镜像构建的Node堆上限为4GiB，只作用于构建阶段；单机部署需预留构建内存。应用编译、图片工具和预览浏览器分别构建缓存层，失败重试复用已完成步骤。
- 函数使用 JSDoc；近距离引用可用相对路径，跨模块可用 `@/`，省略后缀由 tsx/esbuild 解析。

## 边界

本地执行与主进程共享账号和机器资源；浏览器预览仍执行 iframe sandbox、CSP 与资源校验。日志和响应使用明确字段投影，凭据与任意原始异常不能直接上报。

## 适用场景

项目架构、Fastify、前后端一体、登录、Pino、MySQL、Redis、部署、启动、建表。

## 详细资料

[项目架构终稿](../stock-docs/项目架构终稿.md)

## 数据库错误日志

`common/databaseDiagnostics.ts`沿cause/parent/original有界提取固定数据库错误码、数值错误号与合法SQLState，HTTP访问日志和后台执行共用该安全投影。错误正文、SQL、绑定值、密钥及堆栈保持私有；预览工具的数据库失败保留工具归属。大字段查询的读取策略见[工作区主题](d2c-workspace-foundation.md#大字段排序与数据库诊断)。

## 自动部署

- 分支和PR由GitHub Actions检查；main且配置部署变量后自动发布。独立部署密钥仅允许固定命令，指纹核验、服务端锁和最新main比对保护发布顺序。
- 精确归档源码与校验的CI产物统一组装，运行依赖指纹绑定实际镜像；切换前保存独立回滚标签，模板检查失败不激活，健康失败恢复上一镜像。配方、依赖和额外构建文件参与失效，私有配置与数据卷保留。详见[部署指南](../../docs/deployment/自动部署.md)。
- src/paths.ts按模块定位固定模板、静态页面和预览资源，支持src/dist及异地cwd；用户数据和私有配置仍按各自配置解释。

## 宣传首页与工作台

- 普通根路径使用独立静态宣传页，提供在线工作台、本地PixelPrint仓库和开源PixelPrintService仓库入口；不读取个人凭据或发起生成。
- 根路径的历史业务查询继续使用SPA入口，深路径工作台、作品与分享保持原行为；API身份和资源权限独立保护。默认登录回跳为/workbench，显式合法站内路径继续保留。
- 页面资源随Vite public目录构建，只有固定静态链接与原生锚点/详情交互；展示版本选择与能力边界，不承诺固定还原率或耗时。

## 网页图标与首页导航

宣传首页与工作台共用/assets/pixelprint-mark.svg。工作台左上图标链接根首页；离开仍检查忙碌与未保存编辑，确认后执行一次整页导航。两版仓库入口继续使用各自公开GitHub地址。

## 首页与用户指南表达

- 首页首屏说明Figma链接、页面生成、预览和源码下载，提供开始生成与使用指南入口；示意图保留流程示意标识。
- 修改示例分别覆盖主题替换、点击滑动与源码交付，明确视觉保留和实际效果验收；首页使用固定链接与响应式样式。
- 用户操作集中在`docs/使用指南.md`，包含凭据、空间、会话、过程与恢复、编辑、版本、广场及执行诊断；截图不包含凭据值。
- 公版指南以pp.lantao.work实拍界面为准，说明GitHub/访客/本地账号入口、个人模型连接、公共协作与副本保存边界；截图只取自公开实例。

## 社区CLI入口

[PixelPrintCLI](https://github.com/double-coding-lab/PixelPrintCLI)独立仓库提供终端客户端，浏览器授权沿本站GitHub、本地或访客身份。专用Bearer与本人凭据仍由服务端核对；流程和安全边界见[社区CLI](community-cli.md)。

## CI离线测试配置

依赖项目配置模块的离线测试先导入test/helpers/projectFixture，在系统模块求值前用公开示例构造独立临时配置并于测试结束清理。CI全新检出不提供部署方project.config.json或真实密钥；模型流、编码和超时测试也遵守该入口。可将PIXELPRINT_CONFIG指向不存在的路径运行同一完整测试命令，确认本机私有配置不能掩盖缺失夹具。生产启动仍严格校验真实配置，测试修复不放宽运行时规则。

## CLI与Figma插件首页表达

首页以网页、CLI、Figma插件三个入口介绍同一平台工作区，区分本地Skill和平台执行；命令使用社区包@double-coding/pixelprint-cli，指南指向docs/CLI与Figma插件.md。插件按开发插件方式导入，沿用本人模型和Figma凭据；首页仅展示社区已提供的平台与目标，不混入内网Pencil或公司授权文案。

插件图集复用docs中原始演示截图，内网分别展示Figma连接与Pencil生成，社区展示Figma连接和生成。图片在本站assets提供，预留尺寸并懒加载；等高窗口预览长图，点击打开完整原图，标明示例数据，不以演示图声称真实生成完成。

## 首页更新日志

- 根目录`CHANGELOG.md`按日期倒序记录用户可理解的主要功能和体验变化；相关提交合并为事件，日期使用代码提交日期，各仓仅记录自身能力，不作为部署上线时间。
- 首页顶部导航与“查看更新日志”区域链接本站`/changelog.html`；Vite通过`scripts/changelog.mjs`在构建时从根日志生成静态页面，监听构建跟踪同一文件。页面提供返回首页和回到顶部，支持窄屏阅读。
- 日志渲染仅接受标题、说明、日期与事件列表，文本先转义后呈现加粗；正文与样式均为本站静态资源，无需账号或业务接口。维护时更新根日志并重新构建即可。

## 首页帮助入口

首页顶部导航只保留“使用指南”帮助入口，正文继续提供流程说明及使用指南链接；站内更新日志与工作台入口独立保留。

## CI缓存与镜像层复用

- GitHub Actions将npm缓存固定到工作区`.npm`，根、预览模板、浏览器和插件锁文件共同参与缓存键；安装完成后清理`.npm/_cacache/tmp`内Git临时工作区，保留下载内容与索引。仅CI执行，软链接父目录不向外遍历。
- Dockerfile的runtime-deps阶段按各自锁文件分层安装根、模板和浏览器依赖，并在复制业务源码前准备Pillow、系统库与浏览器。builder负责编译，runtime从依赖阶段组装源码和dist；业务改动可复用未变的依赖层。
- 浏览器安装和capture显式选择锁定Playwright对应的Headless Shell，保留FFmpeg、中文字体、动态库检查及截图验收；Pillow和npm下载缓存、apt索引在安装层内清理。
- 默认Docker输入和服务端发布覆盖均排除npm缓存、根文档、测试及本地Agent目录；运行依赖、平台模板、源码及dist保留。运行指纹包含字体校验脚本，环境准备变化触发重建。
- Docker缓存依赖构建节点保留相应层；新节点或锁文件变化仍需安装。缓存与真实浏览器回归不代替Linux镜像构建和发布耗时验收，仓库上传异常独立排查。
