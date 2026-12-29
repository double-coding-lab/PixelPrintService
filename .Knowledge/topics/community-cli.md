---
id: community-cli
revision: 12
summary: "社区客户端授权、独立CLI与Figma插件包"
primary: feature
confidence: inferred
---
# 社区版远程 CLI

在终端通过公开服务API执行D2C，定位浏览器授权、本人凭据与源码交付边界。执行前须先读依赖主题 `d2c-workspace-foundation` 和 `project-config`。

## 适用场景

CLI、命令行、终端生成、浏览器授权、credentials、个人模型及Figma配置。

## 核心流程

1. 独立仓库[PixelPrintCLI](https://github.com/double-coding-lab/PixelPrintCLI)提供Node.js24+ npm包，提供login、logout、credentials、team、workspaces、generate、chat、progress、pull；默认服务为公开实例，可用server选择自部署来源。本地只运行客户端，生成和预览仍在服务器。
2. login生成随机verifier与SHA256 challenge；服务端返回同站授权地址及独立pollKey。浏览器沿GitHub、本地账号或访客登录并明确确认当前账号，GET不能授权；CLI经原verifier轮询一次领取专用Bearer。
3. 授权请求使用既有Redis保存五分钟，确认与领取原子执行、跨实例共享。确认绑定浏览器Cookie和nonce并核对同源。CLI令牌使用独立签名域及aud/站点来源，浏览器Cookie不能作为CLI授权；到期不超过原浏览器身份，访客不续期。
4. credentials model同时提交baseUrl、modelName及token，figma提交token；密钥仅隐藏输入或显式token-stdin，不接受argv明文。沿现有本人加密凭据接口保存，不写本机配置、不回显。status只投影安全状态。
5. generate支持h5/rn；先检查本人模型与Figma，再在个人或指定有权工作区创建会话。首条initialMessage同事务入队，避免重复启动。个人会话与共享轮次的模型修订沿平台原规则，不借用他人或平台Key。
6. chat区分新消息、等待问题回答及resume；progress按序补读和SSE重连；pull冻结或复用版本，校验ZIP路径/类型/体积后写入不存在的新目录。Ctrl+C只退出本机等待，后台任务继续。

## 边界与验证

- 本机配置使用社区独立目录、文件600和目录700，登录授权按来源隔离。HTTP只允许HTTPS或本机回环HTTP，禁止带凭据跨站重定向，写请求不自动重发。日志和错误隐藏授权及提交密钥。
- 原本地API Token可沿已有方式用于自动化；不等于模型API Key或Figma Token。CLI logout只删除所选来源的本机授权；浏览器或CLI已领取授权按原有效期失效。
- 服务端授权需要配套发布及既有Redis，无新增表或OAuth App。CLI独立CI执行测试、打包与独立安装；版本标签触发GitHub Release及安装包校验和，npm发布按独立仓库NPM_PUBLISH_ENABLED与NPM_TOKEN显式启用。服务仓只验证授权及业务API，不下载或导入CLI源码。
- 入口：`src/hooks/http/cliAuth.ts`、`cliIdentity.ts`、`identity.ts`；客户端入口在独立CLI仓库 `lib/main.mjs`；登录和凭据身份不能由请求参数声明。

## 详细资料

[CLI授权与交付](../stock-docs/community-cli_终稿.md)

CLI发布版本、标签校验及npm配置见[独立仓库发布管理](https://github.com/double-coding-lab/PixelPrintCLI/blob/main/docs/发布管理.md)。CLI与服务API分别发版，已有个人凭据、登录期限及服务端权限约定保持。

## CLI 会话检索与聊天过程

- `sessions` 与 `sessions --active` 默认查询全部有权工作区中的排队、执行、等待回答和停止中会话；`sessions --all` 查询相同权限范围内全部状态会话，两个筛选参数互斥。
- 默认端点 `GET /api/d2c/sessions/active` 保持；全部会话使用 `GET /api/d2c/sessions`，分页 `page/pageSize`，返回顶层 `rows/total`；列表只投影安全元数据，排除已删除数据及无权工作区。
- `progress <会话ID> --verbose` 按序补读公开聊天与工具阶段；加 `--watch` 继续跟随。完整子 Agent 记录和截图通过会话在线地址查看；客户端不读私有检查点或工具原始正文。

## 按目标复用默认工作区

- h5 → WEB CLI 工作区、rn → RN CLI 工作区；生成客户端在默认工作区请求中提交 target。
- 服务端按规范化身份与目标派生稳定 ID，唯一索引仲裁并发；重命名继续复用。新旧 CLI 工作区均允许创建者转入团队，禁止删除。CLI 和 Figma 插件默认生成时跳过已转团队和已删除的工作区，复用或新建个人工作区。并发创建冲突时回读并校验归属，其他创建者占用时拒绝复用。显式 workspace/new-workspace 沿原权限选择。
- 省略 target 的旧客户端沿用原 CLI 工作区；历史工作区及会话保留，不按目标迁移。新 CLI 在创建会话前核对响应 cliTarget，缺失或不符即中止并提示升级。全部服务实例先升级，再发布 CLI；服务端回滚也须保留目标协议。
- 公仓只开放 h5/rn，xtaro 请求由接口及 CLI 拒绝。

## Figma 社区插件包

- `packages/figma-plugin` 是公仓内可独立安装和构建的 Figma 包，默认连接公开实例，支持 H5/RN。能读取文件标识时，单选自动生成含 node-id 的只读链接，取消或多选清空。无法读取文件标识时手填并确认链接。提交前复核文件与节点，选区变化时停止提交并提示用户。
- 登录复用 CLI 的 challenge/verifier 浏览器授权，GitHub、访客和本地身份沿平台现有开关；插件只在内存保留 Bearer。本人模型连接及 Figma Token 在平台设置，插件读取配置状态与可用模型选项。
- `figmaPluginCors.ts` 为 Figma 的 opaque origin 和官方来源开放准确路径及 GET/POST 预检；真实业务请求必须无 Cookie 且携带有效浏览器授权客户端令牌。服务端请求级标记只为该范围放行写标记检查，其他修改、凭据正文、删除与审批保持原边界。
- 生成使用个人或所选团队的工作区和会话接口，首条消息同事务入队，写入不自动重发；进度按时间线游标补读并排空终态分页。关闭插件不停止任务，偏好保存平台来源、稿件链接、目标、上次会话标识以及待确认请求的指纹和标识，来源变化时忽略旧偏好。
- 包内构建只生成 Figma 清单、宿主脚本和内联 UI；网络清单按配置限定为单一 HTTPS 平台。依赖锁定公开 npm 源，CI 独立安装、测试和构建。导入需维护者填写真实 Figma 插件 ID，构建验证不代表商店发布。
- 使用与配置见 `packages/figma-plugin/README.md`；回归入口 `test/figmaPluginCors.test.ts` 与包内测试，真实付费模型及商店安装验收由账号所有者执行。

## Figma 插件生成前选模

- 插件与工作台共享[模型选项](project-config.md#工作台模型选择与偏好)。生成 H5 或 RN 前检查所选模型是否仍可用，提交选项标识，并在新会话中保留该轮的模型来源。连接信息留在服务端。

## 选择生成位置与找回生成回执

Figma 插件可分页列出并新建团队或工作区。默认按 H5 或 RN 复用个人工作区，切换身份后需重新选择。团队项目使用本人的个人模型。列表和创建接口仅对已有插件授权范围放行相应的 GET 和 POST，请求仍须通过身份、成员和写入权限检查。显式传入 `teamId` 时，创建会话的事务会核对工作区归属，空值表示个人。

提交超时后，保留原账号、选区、生成位置、目标、模型和补充需求再提交。插件在本地最多保存八组待确认的请求标识和指纹。服务端按用户和请求标识生成稳定的 UUID，通过首轮摘要识别同一请求。内容冲突、会话已删除或权限失效时不得创建替代任务。收到成功回执后再次提交或选择「另开新任务」会使用新标识。创建团队或工作区超时应先刷新列表。

独立 CLI 提供 `team list/create` 和 `workspaces list/create`。生成时 `--team` 必须搭配 `--workspace` 或 `--new-workspace`。创建者将默认工作区转入团队后，默认生成继续选择个人工作区。先升级服务端，再更新 CLI 和插件。回归见 `test/figmaGeneration.test.ts`、`test/figmaPluginCors.test.ts` 及插件的客户端与界面测试。
