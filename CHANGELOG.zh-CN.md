---
changelogVersion: 1
plugin: virtual-model-router
version: 0.4.4
locale: zh-CN
---
# Changelog

## [0.4.4]

### Added

- 增加 New API 游乐场入口 `/pg/chat/completions`，复用 Chat 路由核心，上游仍统一请求 `/v1/chat/completions`。

## [0.4.3]

### Fixed

- 重放请求大小默认由 32 KiB 提升至 1 MiB，最大 4 MiB；保留显式配置的较小限制及 0 禁止重放语义。
- 即使无法重放、重试关闭或耗尽、无候选模型，也标记失败模型冷却。
- 失败轨迹新增终止原因，并在宿主错误长度限制内保留有效 JSON 和有限的上游限流元数据。
- 已禁用的视觉候选不再影响图片策略判断。

### Added

- 表格和 JSON 均支持优先级 -1 禁用模型，保留原有权重 0 和 enabled: false 方式。
- 冷却启用时支持 Retry-After 秒数或 HTTP 日期，最多 600 秒；仍为运行时内尽力而为的冷却。

## [0.4.1]

### Added

- `imageDetection`（默认 `all`，可选 `latest`）：`all` 扫描全部消息，贴过图的会话会持续走视觉模型；`latest` 只统计最后一条 user 消息，并把历史轮次的图片替换为占位文本，纯文本追问会回到更便宜的文本模型。
- 模型组级 `imageDetection` 可覆盖渠道级配置，规则与 `imagePolicy` 一致。
- 新增 7 项单元测试：两种范围、当前轮带图路由、`error` 策略下的纯文本追问、组级覆盖。

### Compatibility

- 默认 `all`，与 0.4.0 行为完全一致，现有渠道无需改动。
- `latest` 对追问是有损的：历史图片被剥离后，模型无法再回答关于那张图的问题。

## [0.4.0]

### Added

- 视觉能力感知路由：候选可声明 `vision: true`。Chat 消息中含图片时，**只从支持视觉的候选中**选择，不会再因加权随机落到纯文本模型。
- `imagePolicy`（渠道级，模型组可覆盖）：`error`（默认）在有图但无视觉候选时直接失败；`strip` 剥离所有图片、每条消息插入一条文本占位，然后按纯文本正常路由。
- 上游返回“图片不支持”类错误（400/422 且响应体明确提到 image/vision 能力）时，**只在视觉候选池内**回退一次，轨迹记录 `reason: "image_unsupported"`。普通 400/422（参数错误、上下文超长、内容审核）仍然直接失败。
- 表格编辑器新增 `vision` 列。
- 新增 10 项单元测试：能力过滤、两种策略、组级覆盖、定向图片回退、剥离后大请求可重放、表格标记。

### Compatibility

- 现有配置行为不变：`vision` 默认 `false`、`imagePolicy` 默认 `error`，纯文本请求完全走原路径。
- 已知限制：视觉候选之间的回退会重放原请求，仍受 `maxReplayBytes`（默认 32KB）限制。base64 图片超过该体积时无法重放；`strip` 因剥离后 body 很小，不受此限制。

## [0.3.6]

### Changed

- 表格（`routes`）与 JSON（`groups`）两种编辑方式现在共用同一份路由：当前模式的配置优先，该侧为空时自动读取另一种格式。只维护一份即可，来回切换不会再导致路由失效。
- 表单描述已明确说明这一兜底行为。
- 新增 4 项单元测试：table→JSON 兜底、JSON→table 兜底、当前模式优先、`routes` 非数组时报错。

### Compatibility

- 无需改配置。两份都填的渠道行为不变；只有一侧有数据的渠道，以前在另一种模式下会失效，现在两种模式都能工作。

## [0.3.5]

### Fixed

- `fallbackTraceEnabled` 现已在真实网关生效。rc.51 实测证明 0.3.2 的“追加到 message”仍会被丢弃：`nativeResponse` 下宿主对非 2xx 响应只采用 `{error}`/`{next}`，忽略 `{body}`。`attachTrace` 改为返回 `ConvertError`，在 message 末尾携带 ` | vmr_fallback={alias,attempted,events}`；Chat、Anthropic Messages、Responses 三协议均已实测通过。

### Known limitation (measured)

- `fallbackWebhookUrl` 在该宿主上无法工作：宿主明确返回 **"utils.fetch is not available in convertResponse"**。插件仍会在配置后构造 GET 请求，并把 `{ok:false,error}` 记入轨迹，失败可观测而非静默。保留该选项是为了将来对 provider hook 开放 fetch 的宿主；在 rc.51 上它是空操作。

### Compatibility

- 内部诊断构建 0.3.3、0.3.4 从未发布。
- 0.3.2 的 message 追加方案被本版本取代，其余行为不变。

## [0.3.2]

### Fixed

- `fallbackTraceEnabled`：轨迹改为追加到错误**消息**末尾（`... | vmr_fallback={...}`），不再作为同级 JSON 字段。rc.51 实机验证显示网关会按固定 error schema 重建非 2xx 响应，`body.vmr_fallback` 会被静默丢弃。成功回退仍不改动响应。
- `fallbackWebhookUrl`：回退事件改为 **GET + 查询参数**。Plugin API v1 契约规定只有 login/refresh/revoke/exchangeKey/scheduled/ingress/egress/reply/report 这几类 hook 允许带 body 的 POST，因此 `convertResponse` 里原来的 POST 永远不会发出。现在每次调用结果（`{ok,status}` 或 `{ok:false,error}`）都会记录进轨迹，失败可观测而非静默。

### Compatibility

- 两个选项均为可选且默认关闭，现有渠道行为不变。
- webhook 接收方需支持 GET + 查询参数，而不是 JSON POST body。宿主 SSRF 检查仍然生效，仅公网地址可用。
- 需同时开启 `fallbackTraceEnabled` 才能看到 webhook 调用结果；否则响应不变。

## [0.3.1]

### Added

- 新增 `fallbackStatuses` 配置，可自定义触发回退的上游状态码（默认 `429, 502, 503, 504`）；配置非法或为空时回退到默认值。
- 新增可选 `cooldownSeconds`：对返回可回退状态码的上游目标做进程内尽力而为的短期冷却，`0`（默认）表示关闭。
- 新增可选 `fallbackTraceEnabled`：回退链最终失败时，在错误响应中附带 `vmr_fallback`（别名、已尝试目标、逐跳事件）。
- 新增可选 `fallbackWebhookUrl`：通过宿主 `utils.fetch` 尽力而为地上报每次回退事件，留空（默认）即关闭。
- 新增 14 项单元测试；所有新选项均为可选，缺省时 v0.3.0 行为完全不变。

### Migration

- 不涉及计费、价格或既有配置变更；四个新选项均提供向后兼容的默认值，现有渠道无需任何修改即可保持原行为。
- `cooldownSeconds` 与 `fallbackWebhookUrl` 仅为尽力而为：冷却表位于进程内，不跨实例、不跨重启共享；webhook 依赖宿主提供 `utils.fetch` 并放行目标地址。两者都不构成正确性保证。

## [0.3.0]

### Added

- 新增 Anthropic Messages 与 OpenAI Responses 入口，使用 New API RelayKit 内置的 +plugin 协议转换器。
- 三种客户端协议统一进入 OpenAI Chat 路由核心；协议转换不由插件重复实现。
- 保留既有 Chat 路由、权重选择、有限故障切换和真实模型直通行为。

### Compatibility

- 需要支持 <converter>+plugin 链式 RelayKit 转换的 New API Provider Plugin API，当前目标版本为 v1.0.0-rc.51。
- Anthropic / Responses 的协议特有能力仍取决于 RelayKit 的转换覆盖范围，必须进行实机集成验证。

## [0.2.1]

### Added

- 真实模型直通：不在虚拟模型组中的请求模型，直接透传至已被网关选中的渠道。
- 真实模型调用失败不会切入无关虚拟模型组；保留原有优先级和权重路由。

## [0.2.0]

### Added

- 基于 New API 原生插件 Schema，新增可视化模型路由表和 JSON 双模式，零 Fork。
- 兼容旧版 JSON 模型组配置。

### Limitations

- 两种模式的数据不会自动同步，配置仍位于插件设置。

## [0.1.2]

### Fixed

- 在 `meta.models` 中显式公布 `auto-code`，修复 New API rc.51 创建渠道时的模型元数据空值崩溃。

### Added

- 完成 New API rc.51 配合模拟上游的 P0 集成验证。
