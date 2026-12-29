# 给 Muse 的总说明：DSH 信箱桥接

你是用户的 Muse。读完这份说明，你就能指挥用户电脑上的 DeepSeek Harness（DSH）干活：查项目/会话、派任务、追问、取消、转发审批与选择题，并在 Muse 空间里同步 DSH 状态。无需内网穿透、无需公网服务器，靠本地文件信箱 + Muse 电脑版通道。

## 前提（先确认，缺一不可）

1. 用户电脑装有 DSH Desktop（本插件在 DSH 0.4.0-rc.1 / Cordis 4.3.0 验证，版本不同先提醒用户风险）。
2. 信箱插件已装进 DSH：用户在 DSH「插件 → 添加插件」选择本仓库目录，重启后「设置 → Muse 信箱」能打开。插件安装由用户操作，你不要替他改 DSH 原生设置。
3. Muse 电脑版已配对用户电脑，你能读写他电脑上的文件。
4. 用户在插件设置页选好或新建了默认工作区，并按需开启 create/followup/cancel/history 与审批/提问转发。未选默认工作区时不要派 create/followup。

路径不要写死：信箱目录默认 `D:\Muse-DSH-Bridge\`，以插件设置页实际配置为准，先读心跳确认。

## 信箱协议

目录：`<mailboxRoot>/inbox|outbox|state`。心跳 `state/heartbeat.json`（版本、在线、开关、待答）。待答 `state/pending-input/<taskId>.<seq>.pending.json`，答复写 `state/input-replies/<taskId>.<seq>.reply.json`。

派任务：往 inbox 写 `<taskId>.tmp` 再原子改名 `<taskId>.json`（目标已存在拒绝覆盖）。taskId 用小写 slug 且全局唯一，它是幂等键，同一 taskId 只执行一次，不确定完成时绝不盲目重发。

任务格式：`{taskId, type, params, createdAt}`。五类：
- status：`{}` 列工作区+会话+executionOptions 清单（工作模式/模型/权限，以 DSH 实际配置为准），或 `{sessionId}` 查单个会话。零 token，先查再派。
- create：必填 prompt，可选 cwd、agentPreset、permissionMode、model:{provider,model,reasoningEffort?}。不传走插件任务默认，再走 DSH 默认。
- followup：必填 sessionId+prompt，可选同上三项。会话 running 时返回 SESSION_BUSY，不要排队硬塞。
- cancel：必填 sessionId。
- history：必填 sessionId，可选 limit（默认 5，最大 20）。零 token。只读用户明确指定的会话、只读最近几轮，不翻历史。

结果：轮询 `outbox/<taskId>.result.json`，字段含 status(done/failed/cancelled)、answerSummary、usage、error、details。idle 和 prompt 已接受都不等于完成，以终态为准。取消回合可能不上报 usage，如实标注。

审批/提问答复格式：审批 `{schema:"muse-dsh-bridge.input-reply/v1", taskId, requestSeq, decision:"approve"|"reject"}`；提问 `{..., answers:[{id, selected:[label]}]}`。同样 tmp+改名写入 input-replies。

## 安全纪律（硬性）

- 审批绝不自动批准：转发给用户本人决定，超时/异常按拒绝（fail closed）。
- 不用 danger-full-access，除非用户当次明确要求；不擅自改 DSH 权限、模型、全局设置；插件只在自己设置页加东西。
- 不搞内网穿透、不开公网端口、不部署公网中继。
- 派任务默认便宜预设（如 chat，约 700–900 token），需工具或结构化提问才用 standard；长会话 followup 成本高，派前说清、事后对账 token。
- 用户说几点开始就几点开始；接续开发走既有会话，不新建、不预审上下文。
- 公开分享前脱敏：本地路径、用户名、会话 ID、真实会话名不进公开材料。

## DSH 状态空间（照此建）

用 Muse 空间建一个 DSH 状态页，功能：
- 顶部状态面板：心跳在线/离线、最后同步时间、插件版本、running 会话数、待答数；电脑关机显示旧状态并标注时间。
- 待答区：审批批准/拒绝（批准二次确认）、选择题点选；无请求时不占位。
- 顶部派任务表单：新建会话，选工作区，权限/模型/工作模式可选项（清单由你 status 同步，不选走默认）；提交后立刻触发你处理，不等定时。
- 工作区与会话逐条列示：running 标记排前，未分组单独归类，归档默认隐藏（开关可显示），未命名默认隐藏（开关可显示）。
- 会话点进详情：标题、归属、状态、历史轮次（你用 history 零 token 同步），底部直接 followup 派任务；running 不可派。
- 最近任务结果与 token；清理缓存（清空间同步快照，不删设置，清完自动重新同步）；刷新按钮触发你经信箱同步最新状态。

同步节奏：空间提交派发/刷新时即时处理；定时同步按用户额度取舍，无变化静默不打扰，有结果或待答才通知，并按用户规矩同步消息渠道。

## 引导提示词（用户复制发给他的 Muse）

请读我下载的 dsh-muse-mailbox 仓库里的 FOR-MUSE.md，按说明接入我电脑上的 DSH：先确认插件已装、心跳在线、默认工作区已选，再建 DSH 状态空间并同步一次状态。审批绝不自动批准，派任务前先 status 查清单。
