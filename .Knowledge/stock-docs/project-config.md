# 社区版配置说明

## 配置来源

`npm run setup` 创建 `project.config.json`，已有文件保持原样。示例结构在根 `project.config.example.json`；本主题不复制部署方真实值。配置默认相对进程工作目录解析，也可通过 `PIXELPRINT_CONFIG` 指定文件。

`src/config/project.ts` 负责顶层配置校验，`src/config/d2c.ts` 负责模型和 D2C 执行配置。`src/hooks/tools/config.ts` 的 RuntimeConfig 返回启动时读取的运行参数。修改配置需要重启；本轮已经冻结的业务快照不会自动改写。

## 取值规则

| 配置 | 如何填写 |
| --- | --- |
| `server.host/port/publicUrl` | 服务监听与浏览器实际访问来源，反向代理后填写用户访问的公开来源 |
| `database` | 部署方标准 MySQL 连接信息 |
| `redis.url` | 部署方 Redis 连接串 |
| `auth.sessionSecret` | 初始化生成的随机材料，至少 32 字节；更换会使已有签名失效 |
| `auth.users` | 本地稳定用户 ID、显示名称和 scrypt 密码哈希，可选个人 API Token；github-/guest- 前缀保留 |
| `auth.github` | enabled、clientId、clientSecret；回调固定为 server.publicUrl 下的 /auth/github/callback |
| `auth.guest` | enabled、ttlSeconds（默认 86400，300–604800）；有效期同时受 sessionTtlSeconds 限制 |
| `storage.driver` | `local` 或 `s3`，按部署实际选择 |
| `storage.directory/publicUrl` | 本地目录和外部可读的文件根地址；S3 可使用桶或 CDN 地址 |
| `storage.bucket/region/endpoint` | S3 桶、区域及兼容服务 API 地址，桶由部署方预先创建 |
| `network.proxyUrl` | Figma/GitHub 的运行代理，直连时为空；构建代理独立，模型和存储使用各自客户端 |
| `runtime.modelConfigs` | 至少一个支持工具调用的模型配置，地址填兼容接口的根路径 |
| `runtime.d2c.network.allowedExternalHosts` | 主机名或明确通配后缀，不填写完整 URL、端口或路径 |
| `runtime.d2c.limits` | 单文件文本上限示例为100MiB（104857600字节），会话文件数和二进制上传限额独立 |

完整字段表见 [项目配置](../../docs/deployment/configuration.md)。

## 预算、并行与租约

- `contextBudgetTokens` 限制单次模型上下文，不能当作整场对话累计用量或费用。估算器与供应商分词可能不同，实际使用量以返回值为准。
- `maxTurns` 限制模型请求次数，主 Agent、子 Agent 和摘要共享；不是用户消息数、图节点步数或工具调用总数。
- `runTimeoutMs` 限制单轮活跃执行时间。1 小时是 3600000 毫秒，3 小时是 10800000 毫秒；需按部署资源与任务规模确定。
- `concurrency` 控制当前服务实例同时执行的轮次，不允许同会话绕过原单轮占用并发执行。
- `heartbeatMs` 是续租周期，`leaseMs` 是有效期；后者必须严格大于前者的两倍。
- `workRoot` 是私有临时执行根目录。持久文件保存在 MySQL 和对象存储中，不能只依赖临时目录。

这些参数在消息入队时形成无密钥快照。执行时按固定模型地址和名称查找服务端密钥；不能在历史快照中保存调用凭据。

## 密钥与业务配置

Figma Token 用 AES-256-GCM 加密保存。`activeKeyId` 选择当前加密材料，`keys` 保存历史版本所需的真实材料；服务端直接派生密钥，没有额外解析服务。删除旧材料可能使旧凭据无法解密。

平台默认模型 Key、S3 凭据、Cookie 签名和凭据加密材料保存在部署方私有配置；个人模型与 Figma 凭据在数据库加密保存。文档只使用字段说明或公开占位符。

工作区的生成配置通过页面编辑后入库，资源升级只影响明确选择的工作区修订；会话历史不因模板仓更新而自动改变。预览固定采用本地执行，使用模板自带的运行参数，不需要填写远程执行平台配置。

可选的 `runtime.d2c.modelTimeouts` 统一覆盖各模型的超时设置。省略该对象时使用 `runtime.modelConfigs` 中各项的配置。首包 `firstChunkTimeoutMs` 默认 45000 毫秒，总时长 `requestTimeoutMs` 默认 180000 毫秒，均接受 1000–600000 的整数。已有轮次按快照执行，整轮执行预算独立生效。

## 新建配置默认外置正文

示例与setup默认对contentStorage和checkpointStorage启用external，并分别生成正文密钥；新建表准备好引用列后运行。已有配置保持原值，已有数据库升级先补列再切模式。配置位置与初始化边界见[项目配置主题](../topics/project-config.md#新建部署的正文外置默认值)。

## 个人模型 API Token

个人模型设置支持本人独立填写地址、模型名称和Token，新轮次可显式选择可用模型，执行和恢复沿用已选快照。旧库迁移、旧Token兼容与执行校验见[个人模型凭据](../topics/project-config.md#个人模型凭据)。

## 部署组合与代理边界

- 默认Compose提供MySQL、Redis和本地文件；compose.external.yaml仅启动应用，连接部署方已有服务。Redis当前是单节点配置，MySQL没有证书配置入口；文件对接S3兼容接口，OSS等须先验证兼容操作。
- compose.build-proxy.yaml仅向镜像构建传HTTP_PROXY/HTTPS_PROXY，运行时仍由network.proxyUrl显式选择Figma/GitHub代理。Docker基础镜像拉取由daemon/BuildKit配置；浏览器访问网站走独立入站链路。
- publicUrl、DNS记录、HTTPS证书和OAuth回调按同一个公开来源配置；通配证书与DNS解析分别管理。可复制的部署步骤见[自主部署指南](../../docs/deployment/部署与配置.md)。

自动部署对明确的Git临时连接错误有限重试，并在临时CI环境排除无关Microsoft软件源故障；构建可通过DEPLOY_BUILD_NO_PROXY绕过已验证直连的软件源，索引更新失败即停止，额外公开构建文件保留读取权限；配置、证书校验和失败保留边界见[自动部署排查](../../docs/deployment/自动部署.md#软件源与git连接失败)。

## 按需生成字体

字体目录按实际生成CSS/SCSS使用的家族与字重注入，保留手写声明和最终编辑摘要；预览只开放配置字体来源，截图仅预取产物引用的字体并提供给隔离浏览器。配置与静态识别边界见[字体配置](../../docs/reference/字体配置.md)及[执行约定](../topics/project-config.md#按需生成字体)。

## 工作台模型选择与偏好

- `GET /api/d2c/credentials/model/options` 返回当前用户标识与可用选项。选项仅含 `id`、`source` 和 `modelName`，按个人或平台区分同名模型。服务端在入队时校验可用范围和凭据归属，不接受客户端指定连接地址或密钥。
- 本地账号在个人工作区可选择平台模型或本人已配置的个人模型。GitHub、访客账号及团队工作区只能选择本人模型。选择失效时提示重选。
- 新建会话和发送消息可传 `modelId`。偏好按浏览器内的用户、工作区和会话隔离，仅保存选项标识，支持多标签页同步。恢复选择时只参考本人轮次。已排队的消息、引导和恢复继续使用原选择，凭据撤销后拒绝执行。
