# Flow2Spec Knowledge Index

> **路径约定**：下文 **`.Knowledge/`**、**`manifest-routing.json`** 等路径均相对于**本仓库根目录**（即已运行 `flow2spec init` 的当前项目）。

本文件是 **人读导航**：主题说明、关联文档摘要、语义边界。  
**机读事实源** 以 `.Knowledge/manifest-routing.json` + `taskToTopicRules[].matcherPath` 指向的 `.Knowledge/matchers/*.json` 分片为准（不再使用 `.Knowledge/manifest-matchers.json`）。

---

## 推荐阅读顺序

1. `.Knowledge/manifest-routing.json`（任务路由、`topicPaths`、`topicDependencies`、`fallbackTopic`）
2. 按需：由 `matcherPath` 读取 `.Knowledge/matchers/<id>.json`（`includeAny` / `includeAll` 资格词、`excludeAny` / `excludeAll` 否决词）
3. 按需：本 `index.md`（主题语义与边界）
4. `.Knowledge/topics/<topic>.md`（执行约束与流程）
5. 按需：`.Knowledge/stock-docs/`、`.Knowledge/req-docs/`
6. 仍不足再下钻业务代码

---

## 主题一览

| 主题 | 路径 | 适用场景 | 关联文档（摘要） |
| --- | --- | --- | --- |
| implement-tech-design | `.Knowledge/topics/f2s-implement-tech-design.md` | 按技术方案实现代码 | 待补充：按实际任务提供技术方案 |
| f2s-doc-routing | `.Knowledge/topics/f2s-stock-docs-vs-req-docs.md` | stock-docs / req-docs 目录分工 | 无；目录分工见主题摘要 |
| fallback-triage | `.Knowledge/topics/f2s-fallback-triage.md` | 未命中或低置信度：分诊与澄清 | 无；分诊流程见主题摘要 |
| config-precheck | `.Knowledge/topics/f2s-config-precheck.md` | 执行 `f2s-*` 前读 `flow2spec.config.json` / 编排开关 | Codex 长文：仓库根 `.codex/topics/f2s-config-check.md`；[路由摘要](topics/f2s-config-precheck.md) |
| f2s-task | `.Knowledge/topics/f2s-task.md` | 变更追踪、`.task/` 任务清单与跨会话续作 | 长文：配置根 `rules/f2s-task.*`；Codex：`.codex/topics/f2s-task.md` |
| f2s-req-plan | `.Knowledge/topics/f2s-req-plan.md` | 需求/方案规划与实现；始终维护 `.task/` | 技能：`skills/f2s-req-plan/SKILL.md`；依赖 `f2s-task` |
| flow2spec-dsh-adapter | `.Knowledge/topics/flow2spec-dsh-adapter.md` | `flow2spec init dsh` 与 DeepSeek Harness 项目技能发现 | Flow2Spec 上游能力；本仓库入口见主题摘要 |

每主题保留 **1–3 条** 可点击摘要链接；全量路径对照写入 `.Knowledge/migration-report.md`（迁移场景）。  
其中 **`implement-tech-design`**、**`f2s-doc-routing`**、**`config-precheck`**、**`f2s-task`** 在 `topics/` 内为**路由摘要**；执行长文见配置根 **`rules/f2s-*.md(c)`**；使用 Codex 时见 **`.codex/AGENTS.md`**、**`.codex/topics/f2s-*.md`**（`f2s-config-check` 与 `AGENTS` 前置同源，按需打开）。**`f2s-knowledge-preflight`** 与 **`f2s-kb-feedback-closing`** 是普通问答首读 / 源码补答收口门禁，作为配置根规则 / Codex 专题长文生效，不写入 `topicPaths` 或 `taskToTopicRules`。

---

## 社区版业务主题

以下内容按当前社区版源码整理，已移除内部地址、账号、真实配置与历史运行记录。

| 主题 | 路径 | 适用场景 | 关联文档（摘要） |
| --- | --- | --- | --- |
| 项目架构 | [主题摘要](topics/project-architecture.md) | CI缓存清理与镜像依赖层复用、 Fastify全栈入口、宣传首页与单一帮助导航与更新日志与图文指南、GitHub与访客登录、日志、数据连接、单机、外接服务、自动部署与CI离线配置 | [实现终稿](stock-docs/项目架构终稿.md) |
| 项目配置、单次模型超时 | [主题摘要](topics/project-config.md) | 模型选择、模型偏好、公共超时配置、本地配置字段、个人独立模型连接与凭据、模型预算、存储、100MiB文本上限、构建/运行代理与生效时机、自动部署网络重试、构建代理绕过与软件源校验、按需生成字体与截图预取 | [实现终稿](stock-docs/project-config.md) |
| D2C 最近打开的会话、工作区与文件 | [主题摘要](topics/d2c-workspace-foundation.md) | 仓库会话共享、仓库按需授权、会话附件拖放与 ZIP 解压、按轮删除聊天记录、远端刷新、仓库切换分支、用量趋势、渠道汇总、任务明细、Lottie 动画导入与长期归档、设计稿用量、仓库按设计稿还原、仓库运行中编辑、增量切图、历史补切、凭据错误直达设置、仓库全屏对话与发送反馈、代码块复制、仓库会话 Markdown 回复、会话时间线暂停提示过滤、仓库分支与项目目录选择、文件路径映射、切图 WebP 分级编码、工作区、删除会话及取消任务、产物保留、代码存储与数据库大字段、加密正文外置与兼容迁移、排序与安全诊断、文件修订、节点缓存紧凑存储、模型字段精简、可见图层切图、静态图形自动合并切图、插画装饰字与父图复用、凭据、版本与图片目录映射只读查看、补切缓存路径兼容、Figma参数与子树、切图请求/响应诊断、进行中会话快捷入口、WebP派生只读独立目录、图片URL多路径别名与真实冲突反馈、WebP历史图片类型兼容、顶栏互斥与本地草稿、设计稿绑定恢复、凭据前置与多稿选择、轻量历史与按需详情、导出失败原因展示、配置摘要稳定排序与旧快照恢复、小图标三倍导出与倍率缓存 | [实现终稿](stock-docs/d2c-workspace-foundation.md) |
| Deep Agents 执行与恢复、子模型超时与有限重试、UI规则无进展交接与图片证据聚合 | [主题摘要](topics/deep-agents-execution.md) | 程序编排验收、补审预算、增量规则复用、验收结果判定、验收阶段模型消耗、画板范围、整页重扫、局部多状态、删除后长历史重建、浏览器诊断工具、建议点击、read_browser_diagnostics、request_click_test、排队选模、队列历史回放、HISTORY_INVALID、首包超时、模型成功率、缓存命中率、队列发现慢 SQL、规则耗时与重复纠偏、规则业务分类与视觉检查、内置规则命中统计、自动误报复核、模型摘要回写拦截、VECTOR 渐变与轮廓判断、模型循环、思考字段回传与旧会话缺失兼容、检查点大字段、过程数据回收、上传回读重试与恢复、历史归档、摘要复用与压缩空间、子Agent稳定ID恢复、失败交接、手动续作预算、自动恢复剩余额度与摘要批次诊断、按完成收取、修复截图复验与交互增量与版本计划复用、耗时收益验收、UI准入与编译反馈、子任务职责与用量诊断、会话错误统计、筛选计数与折叠明细、上下文读取去重与UI资料引导、报告单节点准入、真实交付核验与编辑版本回执、执行状态全量文件存储、分块与旧BLOB兼容、数据库底层异常与事务定位、可信区块校验范围、跨轮恢复链统计、等待回答暂停计时与历史源码精简、RN尺寸解析与扫描待判断交接、模型准备分段与安全收尾、同版本分页去重与固定资料章节目录、流式模型错误与透明请求边界、局部样式轻思考与历史设计回执复用、参考节点范围一致性与局部验收收口、任务独立计时、H5 背景定位和透明裁边 | [实现终稿](stock-docs/deep-agents-execution.md)、规则中心与自动流转 |
| 操作收纳与资源缩略图、在线编辑编译器预热、新改动编译与耗时、预览、截图与在线编辑 | [主题摘要](topics/d2c-preview-editing.md) | 复用已编译页面、恢复上次成功预览、截图资源就绪、验收截图、交互证据复用、浏览器采集耗时、参数草稿、场景静默注入、场景免刷新、固定底栏、整页截图、场景测试默认展开、元素引用短标签、预览自适应分栏、会话预览授权、预览链接失效、场景测试、自定义 URL 参数、点击目标失效、请求脱敏、并行请求、热更新、保留输入、预览诊断、受控点击、重置当前预览、预览分栏、编译复用、透明切图、元素遮挡检测、项目截图 WebP 展示与原图回退、编译时优先使用 WebP、本地Vite预览、设计基准重新生成、会话工具栏页面入口、会话版本默认首页入口、普通及全屏手机比例与横竖屏、重复打开的产物缓存复用、截图、元素审查与 RN 样式名查找、在线编辑与Redis兼容、临时构建诊断与按实际依赖链等待与缺依赖去重、轻量布局验收、预览缓存失效自动恢复、重建超时补试、票据续签、首帧交接与字色计算证据、锁文件精确匹配与图片误拦截 | [实现终稿](stock-docs/d2c-preview-editing.md) |
| 公开团队与共享权限 | [主题摘要](topics/d2c-team-collaboration.md) | 团队模型权限、个人模型隔离、成员添加与移除权限、共享工作区、操作者、凭据隔离与工作区归属标注、CLI 工作区转团队、团队创建衔接、创建人和元数据管理权限 | [实现终稿](stock-docs/d2c-team-collaboration.md) |
| 会话迁移 | `.Knowledge/topics/d2c-session-migration.md` | 会话操作菜单、仓库会话迁移、个人与CLI会话转团队、创建者迁移、版本归属、旧链接及权限复查 | [团队协作](stock-docs/d2c-team-collaboration.md) |

| 社区客户端 | [主题摘要](topics/community-cli.md) | 插件重复生成、生成回执、选择团队、团队工作区、--team、插件选模、Figma 模型列表、独立CLI与Figma插件包、浏览器授权、个人模型与Figma凭据、生成续聊、目标工作区隔离、转团队后的默认工作区复用、会话检索与源码下载 | [实现终稿](stock-docs/community-cli_终稿.md) |

同步范围与脱敏约定见 [知识库说明](README.md)。

---

## 命中与执行（与统一入口一致）

- **路由**：`taskToTopicRules` 给出任务 → 主题集合；**关键词**在 matcher 分片(`includeAny` / `includeAll` 资格门 + `excludeAny` / `excludeAll` 否决门；否决优先于 `task` 精确命中)。
- **依赖**：命中主主题前，按 `topicDependencies` 先读依赖主题。
- **兜底**：`fallbackTopic` 指向分诊主题（如 `fallback-triage`），仅低置信度上下文，**不得**当作最终命中直接改代码。
- **执行链**：`match → expand → verify → act`；`expand` 须含依赖展开，并保留次高候选做校验。
- **全量补检索**：仅当无命中、候选分差过小、缺口检查失败，或用户明确要求「全量检查」时允许跨 matcher 补检索。

---

## 目录职责

| 目录 | 职责 |
| --- | --- |
| `topics/` | 专题规则与执行流程 |
| `matchers/` | matcher 分片（`matcherPath` 指向） |
| `stock-docs/` | 存量沉淀（架构、终稿等） |
| `req-docs/` | 需求与技术方案（驱动实现） |
| `template/` | 终稿与方案模版 |

路由清单由 `f2s-*` 技能链路维护，不依赖额外 CLI 子命令。

---

## 常见缺口怎么处理（与统一入口一致）

| 情况 | 你怎么做 |
| --- | --- |
| 有文档但没配到（1a） | 维护侧：`f2s-kb-build` / `f2s-kb-sync` / `f2s-kb-add` 补路由与 matcher 词表(`includeAny` / `includeAll` / `excludeAny` / `excludeAll`)。执行侧：分诊主题澄清任务类型，**不**用全仓扫替代 manifest。 |
| 配到了但不够（1b） | 走依赖与次高候选 → `verify` 点名缺哪篇文档；仍缺则向用户要路径或补 `req-docs`。 |
| 库里没有（2） | 承认缺口 → 代码下钻或请用户补需求/方案文档。 |
| 反复读 manifest 费 token（2a） | 同一任务线内 routing 只当快照；只读命中项的单个 matcher；不遍历整个 `matchers/` 目录枚举；`index.md` 勿与 routing 循环互刷。 |

**说明**：「路由/知识已更新」指 `f2s-*`（如 `f2s-kb-build`、`f2s-kb-sync`、`f2s-kb-add`、`f2s-kb-fix` 等）产出或手改 `manifest-routing` / `matchers` 分片；**`flow2spec init` 不撰写业务文档**，以模板补齐与配置根落盘为主，勿与知识库内容更新混为一谈。

| 会话广场与个人作品 | `.Knowledge/topics/d2c-session-plaza.md` | 分支选模、版本分支模型、分支头像、继承历史折叠、分支目标工作区、分支续聊与本人凭据、登录用户公开浏览、隔离编辑、广场下的个人作品与内嵌编辑、左右卡片与最新成功轮次截图与设计稿兜底封面、历史通用类型封面兼容、创建时间与保存记录删除与来源会话跳转；旧个人会话发布兼容、代码预览并排编辑、对话抽屉与用量、运行截图封面、路径导航与作品来源、用量查询与子任务按需读取、RN预览链接复制 | [能力说明](stock-docs/D2C会话广场与个人作品_终稿.md)、[三表迁移](../docs/sql/session-plaza-migration.sql) |
