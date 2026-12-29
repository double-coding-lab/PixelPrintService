# 社区CLI授权与源码交付

核对日期：2026-12-01。

CLI已迁入[独立仓库PixelPrintCLI](https://github.com/double-coding-lab/PixelPrintCLI)，自行安装、测试和发布。具体安装、参数、模型和Figma设置见[CLI使用说明](https://github.com/double-coding-lab/PixelPrintCLI#readme)。

## 授权与身份

- `/api/cli/auth/start`接受challenge，返回同站确认地址和pollKey；`/api/cli/auth/poll`校验原verifier后一次领取专用授权。
- `/auth/cli`先沿已有浏览器登录，再明确显示当前账号供确认；POST复核Cookie、nonce和来源。Redis保存五分钟请求，原子操作避免重复确认或重复领取，重启后可继续。
- CLI签名带独立用途及站点来源，保留本地账号实时存在性、GitHub/访客开关及原身份到期，关闭身份提供方或更换签名密钥会使相关授权失效。
- CLI授权不提供超出该用户的工作区、会话、凭据和下载权限；既有浏览器与本地API Token行为保持。

## 个人密钥与任务

模型、Figma仍由现有凭据服务加密为本人修订。CLI只从隐藏输入或标准输入接收，不写入登录配置；服务端错误和JSON输出同样不得带密钥。已绑定会话和恢复保持原凭据修订。

生成只支持公仓H5/RN，先检查本人凭据。首条需求在创建会话的事务内入队；续聊、恢复、等待回答与源码冻结分别使用原API，客户端退出不取消服务器任务。

## 验证入口

客户端在独立仓库执行`npm run check`与`npm run pack:check`，版本标签生成GitHub Release、tarball和SHA256校验和；npm自动发布按仓库配置启用。服务端独立执行授权、身份、凭据归属及首条消息HTTP回归，不依赖CLI检出；未调用真实付费模型或读取用户Figma设计稿。

完整规则见[社区CLI主题](../topics/community-cli.md)。

会话列表默认查询所有有权工作区中的进行中会话，`sessions --all` 包含全部状态。聊天过程使用 `progress <会话ID> --verbose`，可加 `--watch` 跟随；完整子 Agent 记录和截图沿会话在线地址查看。

默认生成只选择个人工作区。原创建者转移整个工作区后，历史会话与团队共享。CLI 和 Figma 插件下次默认生成会跳过已转团队的工作区，复用或新建个人工作区。

默认工作区映射为 h5 → WEB CLI 工作区、rn → RN CLI 工作区。默认请求传 target，身份和目标共同决定稳定工作区；省略 target 兼容原工作区。历史会话保留，显式工作区参数沿原规则覆盖。服务端先发布，CLI 后升级；无需迁移表结构。

## Figma 插件包

`packages/figma-plugin` 提供 Figma 选区到社区版 H5/RN 生成与进度入口。与 CLI 共用浏览器确认授权和本人凭据，使用限定路径的无 Cookie 跨源适配；安装、独立构建、自部署来源、导入及商店发布边界见[插件使用说明](../../packages/figma-plugin/README.md)。CI 另外检查插件依赖、测试和构建；Figma 插件 ID 由账号所有者填写。

## Figma 插件生成前选模

- 插件与工作台共享[模型选项](../topics/project-config.md#工作台模型选择与偏好)。生成 H5 或 RN 前检查所选模型是否仍可用，提交选项标识，并在新会话中保留该轮的模型来源。连接信息留在服务端。

## 选择生成位置与找回生成回执

Figma 插件可分页列出并新建团队或工作区。默认按 H5 或 RN 复用个人工作区，切换身份后需重新选择。团队项目使用本人的个人模型。列表和创建接口仅对已有插件授权范围放行相应的 GET 和 POST，请求仍须通过身份、成员和写入权限检查。显式传入 `teamId` 时，创建会话的事务会核对工作区归属，空值表示个人。

提交超时后，保留原账号、选区、生成位置、目标、模型和补充需求再提交。插件在本地最多保存八组待确认的请求标识和指纹。服务端按用户和请求标识生成稳定的 UUID，通过首轮摘要识别同一请求。内容冲突、会话已删除或权限失效时不得创建替代任务。收到成功回执后再次提交或选择「另开新任务」会使用新标识。创建团队或工作区超时应先刷新列表。

独立 CLI 提供 `team list/create` 和 `workspaces list/create`。生成时 `--team` 必须搭配 `--workspace` 或 `--new-workspace`。创建者将默认工作区转入团队后，默认生成继续选择个人工作区。先升级服务端，再更新 CLI 和插件。回归见 `test/figmaGeneration.test.ts`、`test/figmaPluginCors.test.ts` 及插件的客户端与界面测试。
