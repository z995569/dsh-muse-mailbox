# Muse Mailbox — DeepSeek Harness 本地文件信箱插件

`0.5.0-preview.2` · Node.js `>=22` · Windows / DSH Desktop

`@muse-local/dsh-muse-mailbox` 是 DeepSeek Harness（DSH）的本地插件：外部 Muse 程序用本地 JSON 文件投递任务，插件在运行中的 DSH profile 中执行，并把结果写回 `outbox`。本版保留任务级执行选项、实时选项清单、归档会话过滤与脱敏设置页，并新增**只清理 Muse 自己旧终态任务产物的预览 + 显式确认功能**。**Muse 任务默认工作模式、模型、权限模式只保存在“Muse 信箱”自己的设置页**，仅作用于此后由信箱派发的 Session，显式任务参数仍优先；不修改 DSH 原生模型设置界面或全局默认模型。插件不设置 token/时间/输出量软止损、单任务默认预设或总超时。

> **安全边界**：这是一个面向本机可信调用方的本地文件信箱，不是公网或多租户服务。开启审批/提问转发后，能写入信箱目录的程序可以批准工具操作或回答问题；只应在受信任的本机账户下使用，并限制目录 ACL。安装、配置与停用方法见 [docs/install-and-rollback.md](docs/install-and-rollback.md)。

## 快速开始

1. 安装 DSH Desktop（需要支持 bundle 与 `settings.section` 的版本）以及 Node.js 22 或更高版本。本包没有第三方运行时依赖，无需 `npm install`。
2. 将本目录解压到固定位置，在 DSH 的 **插件 → 添加插件** 中选择这个目录。DSH 会通过包内的 `cordis.patch.yml` 注册插件。
3. 打开 **设置 → Muse 信箱**。首次运行是安全只读模式：只有心跳和零模型调用的 `status` 开启；需要由你显式开启 `create`、`followup`、`cancel`、`history` 或转发能力并保存。
4. 在设置页选择或新建默认工作区，按需设置 Muse 自己的任务默认工作模式、模型、权限模式和 `mailboxRoot`。默认信箱目录是 `D:/Muse-DSH-Bridge`，没有 D 盘时请先在 `cordis.patch.yml` 或设置页中改成本机可写绝对路径。
5. 外部程序按下方“任务格式”把 JSON 原子投递到 `<mailboxRoot>/inbox/`，再到 `outbox/<taskId>.result.json` 取结果。可以先投递一个符合下方 schema 的 `status` 任务验证链路，它不会调用模型。

自检可运行：

```sh
npm test
```

## 1. 运行方式与 UI

- 纯 ESM 本地包，无 npm 运行时依赖。`index.js` 注入 `sessionController`、`workspaceController`，可选接入 `agentPresets`、`modelController`、`permissionPresets`、`agents`，通过 Cordis `events` waterfall 仅在**本插件认领的活跃轮次**中接管审批/结构化提问。
- `lib/settings-store.js` 在 DSH home 写 `<DSH_HOME>/muse-mailbox/settings.json`（可用环境变量 `MUSE_MAILBOX_SETTINGS_FILE` **仅在启动时**覆盖路径）。设置是 DSH home 级的，不是 profile 内独立一份。未保存设置、文件不存在或损坏时，安全回退为**仅只读观测**：只启用心跳与零 token `status`；`create`、`followup`、`cancel`、`history` 与两类转发全部关闭，无默认工作区。设置页显示“安全只读”。只有显式保存 `enabled=false` 才停止观察循环。
- `client.js` 通过 DSH 的 `settings.section` 槽注册 **“Muse 信箱”** 设置页。写入经同源受保护 HTTP API，不直接开放任意文件访问。审批/提问到达提醒只在设置页内以 Toast 显示，仅轮询只读的未结提醒，只含类别/时间/序号等安全元数据，不读取或展示正文，不发系统通知、不新增网络端口。
- HTTP 路由挂载于 `/.dsh-muse-mailbox`：`GET /api/settings`、`GET /api/status`、`GET /api/workspaces`、`GET /api/reminders`、`GET /api/cache-cleanup/preview`；`POST /api/settings`、`POST /api/workspaces/select`、`POST /api/workspaces/new`、`POST /api/workspaces/existing`、`POST /api/cache-cleanup/apply`。请求须同源且经 DSH owner 保护、`no-store`、JSON 正文最大 65536 字节；写接口不提供 GET。`POST /api/settings` 可带 `expectedRevision`，过期写入返回 HTTP 409 `settings_conflict`。`/api/reminders` 只读，内存中的安全元数据在提醒开关关闭或请求结算后消失。`POST /api/cache-cleanup/apply` 必须带布尔 `confirm:true` 和刚预览得到的 64 位小写十六进制 `expectedPlanDigest`；计划变化返回 HTTP 409 `cache_plan_changed`，不会删除任何文件。
- 插件不自动安装、卸载或修改 DSH 权限、原生模型设置或全局默认模型。每个任务的有效选项优先级为：**任务显式传参 > “Muse 信箱”任务默认选项 > DSH 默认**；只作用于该任务的 Session，仍须由当前 DSH profile 允许。
- 安全日志 `lib/safe-log.js` 支持 `logLevel`：只记录事件名、有限安全元数据和经过 ANSI/凭证/令牌脱敏的文本，不记录 Prompt、回答、审批正文或密钥。

## 2. 安全设置与持久化

设置文件原子写入，带 schema、单调 `revision` 与更新时间；写入前校验完整候选设置，再实时应用。非法设置整体拒绝，不部分落地；损坏/错误 schema 文件原样保留，不被静默修改。旧设置文件中已移除的预算/预设/总超时字段会被忽略，不再重写。

| 字段 | 默认值 | 约束/作用 |
| --- | --- | --- |
| `enabled` | `true`（安全默认仅开启 `status`） | 信箱总开关。关闭时不读取或派发新任务，中止由信箱驱动且归本信箱的轮次；显式保存为 `false` 时完全惰性。 |
| `mailboxRoot` | `D:/Muse-DSH-Bridge` | 本机绝对路径；启用保存时验证可建可写。更改不会移动旧任务/结果，旧目录中运行中的任务仍按原目录收尾。 |
| `statusEnabled` | `true` | `status` 任务开关（零模型调用）；这是缺失/损坏设置回退时唯一开启的任务。 |
| `createEnabled` | `false` | `create` 新建会话并提交 Prompt；需可用默认工作区或显式 `cwd`。 |
| `followupEnabled` | `false` | `followup` 继续既有会话；需可用默认工作区作为准入，但不更改原会话所属工作区。 |
| `cancelEnabled` | `false` | `cancel` 取消运行中的 turn。 |
| `historyEnabled` | `false` | 只读 history 任务开关（零模型调用）。 |
| `hideArchivedSessions` | `true` | `status` 列表默认隐藏归档会话。归档判定直接使用 DSH 持久化 workspace baseline 的 `archivedSessionIds`；关闭后显示并逐条标 `archived:true`。显式按 `sessionId` 查询仍可读且带 `archived`。 |
| `answerSummaryMaxChars` | `1000` | 结果 `answerSummary` 最大 Unicode 码点数，16–100000。 |
| `approvalForwardEnabled` | `false` | 审批转发开关；关闭时不接管审批请求。 |
| `approvalTimeoutMs` | `600000` | 审批等待上限，50–3600000 ms；超时/异常/停止一律 `rejected`。 |
| `questionForwardEnabled` | `false` | 结构化提问转发开关；关闭时不接管提问请求。 |
| `questionTimeoutMs` | `600000` | 提问等待上限，50–3600000 ms；超时/异常/停止返回全部跳过。 |
| `defaultWorkspaceId` / `defaultWorkspacePath` | `null` | 必须成对保存；由设置页选择/新建/登记工作区后原子写入。 |
| `logLevel` | `"info"` | `off`/`error`/`warn`/`info`/`debug`；安全诊断级别。 |
| `approvalNotifyEnabled` | `false` | 可选：设置页内审批到达 Toast，只含安全元数据，显示约 8 秒。 |
| `questionNotifyEnabled` | `false` | 可选：设置页内结构化提问到达 Toast，只含安全元数据，显示约 8 秒。 |
| `taskDefaultAgentPreset` | `null` | Muse 自己的默认工作模式（Agent 预设 id）；`null` 表示跟随 DSH 默认。只影响此后信箱任务的 Session。 |
| `taskDefaultPermissionMode` | `null` | Muse 自己的默认权限模式 id；`null` 表示跟随 DSH 默认。回调显式 `task.params.permissionMode` 优先。 |
| `taskDefaultModel` | `null` | Muse 自己的默认 `{provider,model,reasoningEffort?}`；`null` 表示跟随 DSH 默认。通过 live Agent 的 `model.select` 只选择当前任务所用 Session 的模型，不写 DSH 全局模型配置。 |

`status`/`history` 不依赖默认工作区。**未配置可用默认工作区时，`create`（未显式给 cwd）和 `followup` 均明确拒绝**，不会猜未分组目录或自动迁移旧会话。转发默认关闭；开启后持有信箱目录写权限的本地调用方可以批准工具操作或回答问题，因此只对可信本地用户开放该目录。**不提供自动批准或自动选答案**，等待超时不可设为无限。

### 2.1 任务级执行选项

- **没有自动止损或插件默认预设**：`defaultAgentPreset`、`tokenSoftLimit`、`tokenOutputCharGuard`、`tokenTimeGuardMs` 与 `turnTimeoutMs` 已从设置、校验、服务、客户端和清单中移除。省略任务选项且未设置 Muse 任务默认时，不向 DSH 发送对应选项，由用户实际配置解析。任务运行多久由 DSH 会话决定；插件只观察并回报终态和可得的真实 usage。RPC 确认超时与审批/提问输入等待上限不是单任务总运行超时。
- **位置修正与优先级**：任务显式 `agentPreset`/`permissionMode`/`model` 优先于“Muse 信箱”的 `taskDefaultAgentPreset`/`taskDefaultPermissionMode`/`taskDefaultModel`，后者优先于 DSH 默认。解析结果写入记录。默认值和新选择只用于该任务的 Session；插件绝不调用会改写 DSH 全局偏好的 `sessionController.selectModel`。原生 DSH 模型设置页不注入任何 Muse 控件。
- **应用顺序**：创建时有效 `agentPreset` 直接进 `sessionController.create`；之后有效 `model` 经 live `agents.get(sessionId).model.select(selected)`（仅 Session 级）、`permissionMode` 经 `permissionPresets.setPreset`，顺序为预设→模型→权限，然后才提交 Prompt。`followup` 的有效预设先 `agentPresets.select(agent, preset)`。任一步失败都不提交 Prompt并返回结构化错误；无有效选项时对选择 API 零调用。
- **真实回执**：`details.executionOptions = {requested, defaults, effective, sources, applied}`；`requested` 仅任务显式传入，`defaults` 仅 Muse 设置，`sources` 逐项标 `task`/`settings`。`applied.agentPreset` 优先取 create 返回值或 select 返回 id，`applied.model` 为已提交给 Session 的 provider/model/reasoningEffort，`applied.permissionMode` 优先取 DSH 实际回传；兼容或测试替身不返回字段时才回退请求值。
- **失败码**：`AGENT_PRESET_UNAVAILABLE`、`AGENT_UNAVAILABLE`、`AGENT_PRESET_LOCKED`（DSH `agent-preset/locked`）、`AGENT_PRESET_APPLY_FAILED`、`MODEL_SELECTION_UNAVAILABLE`、`MODEL_SELECTION_FAILED`、`PERMISSION_MODE_UNAVAILABLE`、`PERMISSION_MODE_APPLY_FAILED`。失败结果 `details.phase="execution-options"`、`promptAccepted=false`、无新模型回合。模型失败不会回退到其他模型。
- **权限/安全**：可选项来自 DSH 当前真实配置，可能包含高权限如 `danger-full-access`。插件仅转发显式可信选择，不自动升权、不做跨 profile 的固定保证；调用方在分派前应查询并选择最小权限。模型/预设/权限清单不含凭据或内部错误详情。

### 2.2 终态任务缓存清理

- 设置页的“终态任务缓存清理”卡片只读取并显示可清理规模、文件类型/状态和受保护项；不自动执行，不启用新定时器，不调用模型。`cache-cleanup.js` 不接触 DSH 的会话、模型、权限、工作区或原生设置。
- 清理只针对 Muse 信箱自己的**终态**任务：`outbox/<taskId>.result.json`、`state/results/` 的注册副本，以及 `state/records/` 中的终端记录。`inbox`、不是终态的 record/result、等待中的审批或提问文件、归档输入、heartbeat、设置、audit、真实项目和会话数据都不在可删清单内。
- 预览是只读快照，返回 `planDigest`、总数/字节、`byStatus` 和 `protected`。存在不可读 record 或关键目录时整批拒绝；缺失证据、重复 claim、无效副本或正本/outbox/记录身份不一致的组不作为可清理对象。服务端执行时重新扫描并核对 digest，只允许以当前预览的精确计划继续；任一计划变化返回 `cache_plan_changed`，零删除。
- 实际删除前再次核对每个目标的 size/mtime，不符则保留该文件并在回执中报告失败，不把部分删除伪报为完全成功。结果 schema 为 `muse-dsh-bridge.cache-cleanup.result/v1`，仅返回统计与安全错误码；写脱敏 audit。预览本身不写文件。
- **不可恢复警告**：清理会移除结果与幂等/终端记录，删除后同一个 `taskId` 的重复投递可能被当作新任务而再次执行。该动作只适合本地可信操作者在已确认不再需要旧结果时人工确认；不会自动清理，也不应把真实 live 邮箱当作试验数据。

## 3. 默认工作区与管理 API

“Muse 信箱”设置页可选择已有 DSH 工作区、登记一个已存在的目录，或新建目录并注册。注册会写入当前 DSH profile 的真实工作区记录；建议先在测试 profile 中确认，再在常用 profile 使用。

- 只接受本机**绝对路径**；文本拒绝空值、控制字符、尾随点/空格、路径分隔符名及 Windows 保留/设备名等；不把用户文本拼成 shell 命令。
- 新建目录只能建在 DSH 工作区允许的父目录之内，名称必须是单段且不等于 `.`/`..`；已存在的路径/文件不覆盖。重复新建同名目录复用已注册工作区，不产生重复记录。
- 登记已有目录解析真实路径，不改目录内容。设置保存与新注册相互补偿：注册成功但设置持久化/应用失败时移除刚建立的注册；只有本次新建且仍为空的目录才尝试删除，已有目录及旧注册绝不误删。
- 错误分类：目录不存在 `path_not_found`；不是目录 `not_directory`；无权限 `permission_denied`；非法名称 `invalid_workspace_name`/`invalid_parent_directory`；DSH 拒绝或异常 `registration_failed`；根不可用 `mailbox_root_unusable`。
- **显式 `cwd`**：create 收到已存在绝对目录时，先 `workspaceController.create({path})` get-or-register，再只用返回的 `workspaceId` 调 `sessionController.create`（DSH 的 create 同时给 workspaceId+cwd 或仅给 cwd 均不会按期望归组）。失败的注册不创建 session；session create 失败时只回滚本次确实新建的注册。结果 record 的 `workspaceAssignment` 记录 explicit/default、workspaceId/path、requestedCwd、是否新建。

## 4. 信箱目录布局

真实/默认根为 `D:/Muse-DSH-Bridge`（设置页可改）。外部程序应先写同目录 `.` 开头的临时文件，再原子重命名到最终路径。

```text
<mailboxRoot>/
  inbox/                         外部投递的任务 JSON；处理后移入 archive
  outbox/<taskId>.result.json    最终结果（原子发布）
  state/
    heartbeat.json               心跳（插件运行期间）
    pending-input/<taskId>.<seq>.pending.json   等待外部答复的审批/提问脱敏快照
    input-replies/<taskId>.<seq>.reply.json     外部回复（处理后删除）
    input-history/<taskId>.<seq>.json           每次请求结局
    records/task-<sha>.json      幂等/阶段记录（内部，不要手改）
    results/                      结果规范副本（可清理终态副本）
    archive/                      已处理输入（受保护，不清理）
    audit.ndjson                  异常/重复投递审计（可能不存在）
```

## 5. 任务格式

请求为 UTF-8 JSON 对象，必需 `taskId`（`^[a-z0-9][a-z0-9_-]{0,95}$`）、`type`、`params`、`createdAt`（ISO-8601 字符串或 epoch ms）。未知字段由协议检查。以 `taskId` 为幂等键（内部 SHA-256 映射），同一 `taskId` 最多执行一次；重复任务只补发结果，不重复调用模型。运行中重启把未终态任务记为 `failed/PROCESS_INTERRUPTED`，不自动重试。只支持单 live 宿主使用同一 mailbox。

| `type` | `params` | 行为 |
| --- | --- | --- |
| `status` | `{}` 或 `{sessionId}` | 只读列工作区/会话（按 `hideArchivedSessions` 过滤并标 `archived`）或读某会话 state/archived；同时返回真实 DSH 可用 `agentPresets`/`models`/`permissionModes`。不调模型、不唤醒冷会话。 |
| `create` | `prompt`（非空≤`maxPromptChars`）；可选 `cwd` 绝对路径、`mode`（`queue` 默认/`steer`）、`agentPreset`、`permissionMode`、`model:{provider,model,reasoningEffort?}` | 观察者先挂载；解析“显式 > Muse 任务默认 > DSH 默认”，应用有效执行选项后才只提交一次 Prompt。无 `cwd` 用默认工作区 workspaceId；显式 `cwd` get-or-register 后按 workspaceId 归组；缺省用 DSH 或 Muse 自己设置中的任务默认。 |
| `followup` | `sessionId`、`prompt`；可选 `mode`、`agentPreset`、`permissionMode`、`model:{provider,model,reasoningEffort?}` | 仅在 state 非 running 且 queue 为空时提交，否则 `SESSION_BUSY`；不改工作区。有效选项（显式优先，其次 Muse 默认）在 prompt 前只对该 Session 应用，失败不 prompt；三者都未配置时零选择调用。 |
| `cancel` | `sessionId` | 只取消运行中 turn；不在运行时 `NOT_RUNNING`，不伪造成功。 |
| `history` | `sessionId`；可选 `rounds`（默认5，1–20）、`maxCharsPerRound`（默认1200，100–2000） | **只读**最近指定轮数的人类/模型可见对话摘要；不唤醒会话、不提交 Prompt、不使用模型、不读账户账单。 |

`maxPromptChars` 默认 100000。`status`/`cancel`/`history` 接受非空 `sessionId` 字符串，不强制 UUID 形式；有效性以 DSH SessionController 为准。执行选项由 `lib/execution-options.js` 校验：agentPreset/permissionMode 为带界非空字符串；model 仅保证 provider、model 必需与可选 reasoningEffort 的有界文本形状，未知键（如 headers/apiKey）拒绝。实际是否可用由 DSH 选择接口判定。

### 5.1 `status` 的实时选项清单

```json
{
  "status": "done",
  "usage": {"status": "not_applicable"},
  "details": {
    "executionOptions": {
      "agentPresets": {"available": true, "default": "standard", "items": [{"id": "standard", "isDefault": true}, {"id": "chat", "isDefault": false}]},
      "models": {"available": true, "default": {"provider": "deepseek-account", "model": "deepseek-flash"}, "providers": [{"provider": "deepseek-account", "name": "DeepSeek Account", "models": [{"id": "deepseek-flash", "name": "DeepSeek-V4.1-Flash"}]}]},
      "permissionModes": {"available": true, "default": "read-only", "items": [{"id": "read-only", "name": "read-only", "isDefault": true}]}
    },
    "listOutput": {"totalSessions": 4, "hideArchivedSessions": true, "hiddenArchivedSessions": 1, "sessions": [{"sessionId": "session-…", "archived": false, "workspaceId": "…", "cwd": "…"}]}
  }
}
```

- 真实宿主中 agentPresets 来自 `agentPresets.remoteExportList()`，模型来自 `modelController.catalog()`，权限模式来自 `permissionPresets.catalog()`（其真实选项字段为 `id/name`）。所有投影仅白名单元数据：预设 id/name/description/isDefault；模型 provider/name/models(id,name,description,badge,reasoning)；权限模式 id/name/description/isDefault。格式异常/重复/不可用的条目忽略或按组件返回 `{available:false,error:{code,message}}`，不泄露底层异常和凭据。
- 每次 `status` 都调用真实只读目录。无 `sessionId` 时返回 `details.listOutput` 和 `details.executionOptions`；带 `sessionId` 时返回 `details.state`、`details.archived`（若可判定）及同一清单。不调用 prompt/create/cancel/select/set。模型、预设和权限清单只是查询时快照，实际应用仍以 DSH 回执为准。
- 归档来自 DSH `WorkspaceController.list()` baseline 的 `archivedSessionIds` 和 `workspaces[].sessionIds`；插件不自行推断“标题/时间”为归档，不修改归档状态。默认隐藏时从返回 sessions 中省略归档项并计 hiddenArchivedSessions；关闭隐藏时原样列出且加 `archived` 布尔值；显式查归档会话仍返回只读 state，running 应为 false。

### 5.2 只读 history 的返回与边界

`history` 返回 `status:"done"`（已完成的被动读取）或结构化 `failed`。成功结果 `usage` 为 `{status:"not_applicable"}`，`details.history`：

```json
{
  "schema": "muse-mailbox.history/v1",
  "sessionId": "session-…",
  "requestedRounds": 5,
  "returnedRounds": 2,
  "maxCharsPerRound": 1200,
  "outcome": "ok",
  "sessionState": "idle",
  "rounds": [
    {
      "question": "…可见用户文本…", "answer": "…可见助手文本…",
      "questionSeq": 1, "answerSeq": 2, "questionTruncated": false, "answerTruncated": false,
      "turnId": 1, "status": "completed", "completed": true, "interrupted": false,
      "assistant": { "messageCount": 2, "visibleMessageCount": 1, "switchCount": 1, "attemptCount": 0, "messages": [], "attempts": [] },
      "requestCount": 1,
      "requests": [{ "seq": 3, "reason": "initial", "provider": "deepseek-account", "model": "deepseek-flash", "maxTokens": 256000, "reasoningEffort": "high", "contextSeq": 4, "contextWindow": 1048576 }],
      "usage": { "status": "recorded", "reportCount": 1, "inputTokens": 100, "outputTokens": 20, "totalTokens": 120, "reports": [] },
      "turnEnd": { "seq": 7, "turn": 1, "kind": "completed", "detailKind": null },
      "metadataTruncated": false
    }
  ],
  "hasMore": false,
  "truncated": false,
  "metadataTruncated": false,
  "summaryChars": 37,
  "limits": { "maxRounds": 20, "maxCharsPerRound": 1200, "maxTotalChars": 6000, "hardMaxTotalChars": 40000 },
  "readMethod": "sessionController.events"
}
```

- 通过公开 `SessionController.events` 只读分页读持久事件，最多回看 12 页、每页 64 条；每轮只收可见人类提问/回答文本。工具调用/结果、system/injected、reasoning/thinking、stream chunk 与密钥类内容不返回。`outcome`：`running`（会话在运行，返回已持久化的最近对话）、`empty`、`ok`；`sessionState` 为 `idle`/`running`/`unknown`。
- 每回合只投影**已落盘**元数据：`status` 为 `completed`（明确 turn/end）、`interrupted`（interrupted 或 aborted/cancelled/interrupted 终态）、`ended`（其他终态）或 `unknown`（未读到终态，不推断完成）；`completed`/`interrupted` 为严格布尔。`turnEnd` 只含 seq、turn、原因 kind/detailKind。`assistant` 含消息计数、switchCount、attempt 数及白名单逐条记录；reasoning/tool-only 消息计数但不成为 `answer`。`requestCount`/`requests` 来自 `request/header` 并关联紧随 `request/context`，只取 reason/provider/model/maxTokens/reasoningEffort/contextWindow 等，不返回工具定义、system prompt 或正文。
- `usage.status:"recorded"` 只在读到持久 usage 数值时出现：`reportCount` 是 reports 数，顶层 tokens 是已有 reports 对应字段求和（没报告字段不补零），`reports` 是白名单原始值。无记录为 `{"status":"unavailable"}`，不推导 reasoning token 或服务端账单。history 任务顶层 `usage` 仍为 `not_applicable`（读取本身零模型调用），二者不可混淆。
- 每个文本按 `maxCharsPerRound` 截断并以 `…` 标注，`questionTruncated`/`answerTruncated`/`truncated` 明确；正文硬上限 40000 字符。`requests`、`assistant.messages`、`assistant.attempts`、`usage.reports` 每回合每类最多 64 条，超出用回合和顶层 `metadataTruncated:true` 明示；计数和 usage 合计不受显示上限影响。
- 错误：不存在 `HISTORY_NOT_FOUND`；非法参数 `HISTORY_INVALID_REQUEST`；不可用/异常 `HISTORY_UNAVAILABLE`/`HISTORY_INVALID_RESPONSE`/`HISTORY_FAILED`；取消/超时 `HISTORY_ABORTED`/`HISTORY_TIMEOUT`。均写结构化结果，不让异常逃逸到宿主。只对明确提供的 `sessionId` 读一次，不提供全会话导出。

## 6. 结果与转发协议

结果 schema `muse-dsh-bridge.result/v1`，字段 `taskId/type/sessionId/status/answerSummary/usage/error/details/createdAt/startedAt/completedAt`；`status` 为 `done|cancelled|failed`。`answerSummary` 来自持久 `assistant/message` 可见 text，按 `answerSummaryMaxChars` 截断；`cancelled` 来自 user aborted 或显式 cancel 产生的持久终态。**没有自动 token/时间/输出量取消或总超时**，因此没有 `details.tokenBudget`/`details.timeoutCancel`/`TURN_TIMEOUT` 路径。`usage` 优先汇总持久记录，其次 stream 已观察到的提供方 usage，都没有时才是 `unavailable`；未报告时不伪报 0，不把字符或时间当 token。带显式选项时 `details.executionOptions` 为 `{requested, applied}`；`status` 的 `details.executionOptions` 则是实时选项清单。

本版 `TurnObserver` 仍收集 `assistant-stream` usage chunk、终止消息/终态用于准确汇报与取消收尾，但不会据此主动停止任何回合。Durable assistant usage 在跨 attempt/消息时按既有规则汇总，stream 仅补足未落盘时信息；真实用量以 `usage.status/source` 明示证据级别。

审批/提问转发只在插件认领的活跃回合作效，其他人工会话 `next()` 放行。等待时写 pending 快照（审批：`toolName/callId/reason/displayReason`；提问：脱敏问题与选项），外部回 `state/input-replies/…`：

```json
{"schema":"muse-dsh-bridge.input-reply/v1","taskId":"…","requestSeq":1,"decision":"approve"}
{"schema":"muse-dsh-bridge.input-reply/v1","taskId":"…","requestSeq":1,"answers":[{"id":"e5_choice","selected":["方案乙"]}]}
```

审批 `decision` 只接受 `approve`→`allowed-once`、`reject`→`rejected`。提问必须按原问题 id 逐项回答、选项只来自原始 label；单选恰一项，多选规范化，不允许自填。超时、非法/重复冲突、AbortSignal、停止均为 `rejected` 或每题 `selected:[]` 的 `skippedAnswers`，fail-closed。`seq` 本轮从 1 递增，轮次开始与终态释放认领；未结请求在结束时以 `aborted` 归档，不重挂别会话。回复/快照/历史以可信本机 ACL 为边界，明文保存、不加密签名，不填密钥。

## 7. 验证与已知边界

- `npm test` 使用 Node 内置测试运行器，覆盖协议、原子持久化与安全默认、并发 revision、任务开关、幂等/重启恢复、工作区注册与补偿、只读 history、审批/提问转发、执行选项与任务默认、归档过滤，以及终态缓存清理的只读预览、证据校验、变化拒删、显式确认和同源 API 检查。当前版本共 105 项测试。
- 本包是 preview 版本，运行于本机 DSH profile；不同 DSH 版本的内部 Selector/Controller 接口可能变化。升级 DSH 后请先在测试 profile 中确认插件、设置页和任务链仍然正常，再升级常用 profile。不要在载有真实项目或不可替代数据的 profile 中直接做清理实验。
- 已知限制：单邮箱建议只由一个 live DSH 宿主使用，无跨进程锁；同一会话的并发任务由调用方串行化；转发只覆盖本插件认领的回合；UI 通过 DSH owner 保护的本地 HTTP 接口工作，不是公网管理面板；提醒不是系统通知或可靠离线告警。没有自动预算、提供商侧硬限流或自动续跑；`danger-full-access` 等高权限必须由可信调用方显式选择并自行承担后果。任务生命周期由 DSH 会话规则或显式 cancel 决定。

## 8. 源码索引

- `index.js`：插件入口、必需/可选服务注入与生命周期；`client.js`：仅注册“Muse 信箱”设置页 UI（任务默认选项、日志/提醒/隐藏归档等），不修改原生模型设置。
- `lib/settings-store.js`：校验/安全默认/原子版本文件；`lib/settings-center.js`：保存事务、revision 乐观并发、实时应用/回滚、工作区注册补偿；`lib/settings-api.js`：同源受保护 HTTP；`lib/settings-gates.js`：逐任务门控。
- `lib/execution-options.js`：任务级选择形状验证 + 真实 DSH 预设/模型/权限清单安全投影；`lib/safe-log.js`：级别过滤、有限字段与凭证脱敏日志。
- `lib/mailbox-service.js`：任务调度、显式 cwd 注册归组、任务默认解析与 Session 本地模型/权限/预设应用、回执、status 归档过滤、无自动止损的终态观察与结果；`lib/turn-observer.js`：durable/stream usage 与终态观察（仅报告）。
- `lib/cache-cleanup.js`：终态任务产物只读规划、证据交叉校验、digest、二次 pin 删除与安全回执；只由设置页预览/显式确认路由调用。
- `lib/workspace-manager.js`：路径校验、注册新建/复用/错误分类与补偿；`lib/conversation-history.js`：只读事件分页、可见文本提取、密钥 redact 与截断；`lib/protocol.js`、`lib/config.js`、`lib/atomic-json.js`、`lib/input-forwarding.js`：任务/配置/原子写/审批提问转发。
- `cordis.patch.yml`：bundle 初始配置（`mailboxRoot` 等）；真正的启用与持久设置由 DSH home 的设置文件和设置页管理。安装、首次配置与停用方法见 [docs/install-and-rollback.md](docs/install-and-rollback.md)。
