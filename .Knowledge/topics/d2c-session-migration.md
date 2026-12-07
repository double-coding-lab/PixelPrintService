---
id: d2c-session-migration
revision: 0
summary: "会话迁移、CLI会话共享及迁移后权限与数据保留"
primary: feature
confidence: inferred
---
# 会话迁移

将本人空闲会话从个人或团队工作区迁移到另一个可创建会话的工作区，保留 WEB CLI 工作区。执行前须读取依赖主题 `d2c-team-collaboration` 与 `d2c-workspace-foundation`。

## 适用场景

会话迁移、迁移到工作区、个人会话转团队、CLI会话共享。

## 权限与事务

- POST `/sessions/:id/migrate` 接收 `workspaceId` 与 `expectedWorkspaceId`；身份来自当前登录用户，只有有来源访问权的会话创建者可提交，目标沿现有工作区创建权限检查。
- 两工作区按标识排序加锁，再锁会话、轮次、队列及版本；事务中复查来源、创建者、目标就绪状态与目标类型配置。来源变化返回冲突，失败整体回滚。
- `activeRunId`、未终结轮次、等待回答、中断待续、待发送消息或保存中版本均阻止迁移；中断轮次须先明确结束。同工作区空闲提交保持原数据。
- 只切换会话及关联版本的工作区归属；保留会话、文件、附件、时间线、检查点、Run、冻结配置、资源修订、预览及下载对象的原标识。其他会话与工作区保持原样，无需数据迁移或新配置。

## 迁移后行为

- 会话ID保持，旧深链接按当前会话授权读取后规范到新工作区路径；原成员失权时拒绝访问，目标成员沿当前团队权限读取、续聊、编辑、预览及下载。
- 续聊新任务使用目标工作区资源及实际发起人的凭据；历史快照与已保存版本保持原内容。自动版本来源及版本导航随新归属更新，私有预览票据每次读取复查当前权限。
- 迁移弹窗展示个人/团队目标及访问范围变更，写请求前复用未保存编辑的离开保护；请求失败保留选择和草稿，重复点击不产生并发迁移。
- 已公开作品及已下载内容保持既有生命周期，迁移不承担撤回公开内容的职责。

## 实现与回归

`session/migration.ts`、`session.ts`、`SessionMigration`、`SessionPanel` 和 `main`；回归为 `sessionMigration`、`sessionMigrationRoutes` 与 `sessionMigrationBrowser`。离线事务替身验证服务集成与回滚，不宣称完成真实MySQL并发或线上模型生成验收。

## 详细资料

[团队协作](../stock-docs/d2c-team-collaboration.md)
