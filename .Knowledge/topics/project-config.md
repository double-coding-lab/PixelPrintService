---
id: project-config
revision: 16
summary: "本地配置字段、模型预算、存储与生效时机"
primary: config
confidence: inferred
---
# 项目配置

区分平台运行配置与工作区的业务配置，明确填写方式和重启边界。

## 核心规则

- `src/config/project.ts` 在启动时读取 `project.config.json`；`PIXELPRINT_CONFIG` 可指定其他文件，校验失败只报告字段路径。
- `npm run setup` 从公开示例生成随机会话/凭据密钥及账号，已有配置不覆盖；真实配置必须保持私有。
- `server`、`database`、`redis`、`auth`、`logging`、`storage`、`network` 和 `runtime` 对应独立职责。`auth.github`配置OAuth App，回调从server.publicUrl派生；`auth.guest`配置临时访客开关和固定时限，旧配置缺省关闭。详见[部署配置](../../docs/deployment/configuration.md#github-登录和访客)。
- `RuntimeConfig` 提供已加载的 `runtime`，不会自动订阅远程变更；配置修改后重启。
- `runtime.modelConfigs` 是模型列表，首项为默认模型；不是自动回退链。`contextBudgetTokens` 是单次上下文预算，`maxTurns` 是主/子模型与摘要共享的请求上限。
- `runTimeoutMs` 单位为毫秒；`concurrency` 控制单实例不同会话的并行轮次；`leaseMs` 必须大于 `heartbeatMs` 的两倍。
- `network.proxyUrl` 显式配置Figma与GitHub的运行代理，直连时留空；模型与存储使用各自客户端。compose.build-proxy.yaml仅配置构建下载，基础镜像拉取由Docker daemon/BuildKit管理；浏览器入站访问独立。外部主机白名单只写主机或通配后缀。
- 凭据密钥由 `runtime.d2c.secrets.activeKeyId/keys` 直接提供材料；模型和存储密钥只在服务端读取。
- 工作区可编辑的 `pp-d2c` 配置是业务数据，入库并按修订冻结，不因修改平台配置而覆盖。

## 边界

模型窗口、输出限制和价格由实际接入方决定，配置不会扩展供应商能力。样例值仅为示例；不要在文档、日志或仓库中保存真实密钥。

## 适用场景

project.config.json、配置填写、运行配置、modelConfigs、contextBudgetTokens、maxTurns、runTimeoutMs、密钥、代理、配置生效。

## 详细资料

[项目配置](../stock-docs/project-config.md)

## 文本写入上限

- 示例runtime.d2c.limits.textFileBytes为104857600（100MiB），用于源码及受控缓存的单文件文本写入；uploadBytes与模型上下文预算独立。
- 新实例通过setup继承示例值；已有project.config.json保持原配置，需要显式修改此字段并重启。应用限额不改写反向代理请求限额和数据库包大小。

## 单次模型请求超时

- 可选的 `runtime.d2c.modelTimeouts` 统一覆盖各模型的超时设置。省略该对象时使用 `runtime.modelConfigs` 中各项的配置。首包 `firstChunkTimeoutMs` 默认 45000 毫秒，总时长 `requestTimeoutMs` 默认 180000 毫秒，均接受 1000–600000 的整数。已有轮次按快照执行，整轮执行预算独立生效。

## 新建部署的正文外置默认值

- 示例及setup生成的runtime.d2c.contentStorage与checkpointStorage默认mode=external、schemaReady=true，阈值262144字节；setup分别生成独立32字节标准Base64正文密钥。
- 新建表由db:init或容器入口创建引用列。已有project.config.json不覆盖，省略存储块仍兼容旧库；已有数据库先补齐两阶段引用列再启用，不能仅复制新默认值。

## 个人模型凭据

- 顶栏“模型凭据”由本人填写Base URL、模型名称和API Token，整体按既有密钥加密为新修订；地址与模型名仅向本人回填，Token不回显或存入浏览器。地址支持HTTP(S)，禁止内嵌账号、查询参数、片段和控制字符；支持工具调用的服务由用户自行提供。
- 个人工作区支持按轮选择模型。未传选项的旧客户端保留原绑定逻辑，已启动轮次继续沿用执行快照。
- 团队工作区的新轮次按实际发起人选择最新active个人连接，不改创建者的session绑定；缺少本人连接则拒绝。回答、引导和恢复按原run固定身份及凭据，Worker加载再次核对归属，详见[公开团队与协作](d2c-team-collaboration.md#默认公开团队)。
- 个人连接可独立于管理员默认模型，执行先核对当前发起人、凭据ID、状态及快照连接；错误或失效明确拒绝，不能回退平台Key。旧的仅Token修订继续绑定原管理员连接，旧空绑定历史仍沿平台模型；当前默认连接改变时旧Token修订须重配。
- POST /credentials/model兼容旧token单字段调用，个人完整配置须同时提交baseUrl、modelName及token；新能力复用既有密文列和modelCredentialId，无新增迁移。旧版个人模型字段由 db:init 自动升级。回归见modelCredentials：真实HTTP密钥归属、跨用户、修订及连接校验。

## 自主部署配置

- 默认compose.yaml提供应用、MySQL、Redis和本地文件；compose.external.yaml只提供应用，可连接部署方已有数据库与缓存。S3兼容存储按需启用，OSS等需验证兼容接口；当前MySQL没有TLS证书字段，Redis使用单节点连接串。
- publicUrl须与浏览器访问来源、HTTPS和OAuth回调一致；通配证书与DNS解析分别配置。完整示例及维护步骤见[配置终稿](../stock-docs/project-config.md#部署组合与代理边界)。

## 自动部署配置

- Actions的DEPLOY_HOST/USER/PORT为部署变量，DEPLOY_SSH_KEY与DEPLOY_KNOWN_HOSTS保存在Secrets。服务器deploy.env选择Compose、实际Dockerfile和额外构建文件，git/build代理与应用运行代理分离。
- DEPLOY_BUILD_NO_PROXY为已验证可直连的软件源配置构建代理绕过，脚本传入大小写参数；默认镜像更新索引有限重试且失败即停，私有构建配方需同步遵守。额外普通构建输入保留原权限，公开CA证书须允许低权限下载用户读取；暂存目录保持私有，证书与签名校验保持启用。
- 未配置部署主机时仅检查，PR不部署；CI 用临时 MySQL 验证增量迁移，实际部署由应用容器先执行 db:init，升级前备份，回滚镜像保留已执行的结构变更。详见[自动部署](../../docs/deployment/自动部署.md)。

- CI浏览器依赖准备仅在临时Runner中停用未使用的packages.microsoft.com软件源，保留Ubuntu源和签名校验；服务端Git fetch按原DEPLOY_GIT_PROXY设置执行，明确的临时TLS/DNS/连接错误最多尝试三次，认证及其他错误立即停止。源码拉取全部失败时保留原应用，更新部署脚本须同步服务器受控安装副本。

## 按需生成字体

- runtime.d2c.fontFaces定义字体家族、字重、样式和公开HTTPS文件地址；省略时使用src/config/fontFaces.ts中的六款默认字体，显式空数组关闭自动注入。同身份重复声明及非法地址拒绝。
- 生成工具保存CSS/SCSS时按静态字体声明、字重与嵌套继承添加受平台标记的font-face，已有手写声明保留，移除用法或改字重后更新自动范围。未配置精确字重按CSS匹配顺序选择一款，独立字重选择器保留已用字体的继承候选。
- 注入后完整字节同时进入稳定存储和执行副本；edit_file回执使用最终摘要。JS内联、变量计算、跨文件继承与RN原生注册不作为该静态机制已覆盖的证明。
- 预览仅在font-src开放配置字体来源，截图只预取产物引用的目录URL，按限额和字体文件头检查后交隔离子进程；浏览器按精确URL提供预取内容，没有任意网络回退。字体失败保留缺失与错误，旧文件及版本保持原样。
- 配置示例、作用范围见[字体配置](../../docs/reference/字体配置.md)；回归fontFaces、fontFacesGateway覆盖真实生成写入/编辑摘要、字重筛选、CSP及预取边界。

## 工作台模型选择与偏好

- `GET /api/d2c/credentials/model/options` 返回当前用户标识与可用选项。选项仅含 `id`、`source` 和 `modelName`，按个人或平台区分同名模型。服务端在入队时校验可用范围和凭据归属，不接受客户端指定连接地址或密钥。
- 本地账号在个人工作区可选择平台模型或本人已配置的个人模型。GitHub、访客账号及团队工作区只能选择本人模型。选择失效时提示重选。
- 新建会话和发送消息可传 `modelId`。偏好按浏览器内的用户、工作区和会话隔离，仅保存选项标识，支持多标签页同步。恢复选择时只参考本人轮次。已排队的消息、引导和恢复继续使用原选择，凭据撤销后拒绝执行。
