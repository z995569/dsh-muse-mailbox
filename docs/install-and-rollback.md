# 安装、首次配置与停用

适用于 `@muse-local/dsh-muse-mailbox@0.5.0-preview.2`。这是 preview 版本地 DSH Desktop 插件，当前仅针对 Windows 验证。

## 1. 环境与文件

- 已安装可加载插件 bundle 的 DeepSeek Harness Desktop；运行插件不需要单独启动 Node 服务。
- Node.js `>=22` 仅用于运行测试；插件没有第三方运行时依赖，无需执行 `npm install`。
- 将发布包解压到一个固定、仅本机账户可写的目录。不要直接放在 `inbox`、`outbox`、DSH profile 的 `node_modules` 或临时目录内。

```text
dsh-muse-mailbox/
  index.js             Host 入口：控制器、服务与生命周期
  client.js            设置页注册：仅“Muse 信箱”
  lib/                 协议、持久化、服务与安全清理实现
  test/                Node 内置测试运行器测试（含零依赖测试替身）
  docs/                安装与使用文档
  cordis.patch.yml     DSH bundle 与初始插件配置
  package.json         包元数据、导出与测试脚本
```

## 2. 安装

1. 打开 DSH Desktop 的 **插件 → 添加插件**，选择解压后的 `dsh-muse-mailbox` 目录，让 DSH 的插件管理器登记并加载 bundle。不要手工修改 DSH profile 的 `package.json` 或 `cordis.patch.yml`。
2. 重启或刷新后，在 **设置** 左侧看到 **Muse 信箱** 即表示设置页已加载。不同 DSH 版本、其他系统或手工启动的宿主可能不同，本包不保证跨版本 ABI 兼容。
3. 如果机器没有 `D:` 盘，在添加插件前把 `cordis.patch.yml` 中的 `mailboxRoot` 改为本机可写绝对路径，例如 `C:/Users/<you>/Muse-DSH-Bridge`；也可以先安装后在 Muse 信箱设置页修改并保存。插件不会迁移旧目录中已有的任务。

## 3. 首次配置

首次安装或设置文件缺失时是**安全只读模式**：

- 只启用心跳（heartbeat）和零模型调用的 `status`。
- `create`、`followup`、`cancel`、`history`、审批转发、提问转发关闭；没有默认工作区。
- 要启用其他能力，须在 **设置 → Muse 信箱** 明确选择、保存并配置默认工作区。`create`/`followup` 未配置可用默认工作区（或 `create` 未显式给 `cwd`）会被拒绝。
- 可选的“Muse 任务默认选项”只保存在 Muse 信箱自己的设置中，只影响之后的信箱任务 Session；任务显式传参优先。它不写 DSH 原生设置，也不会自动放开权限。审批/提问转发能赋能本机信箱写入方，默认关闭，开启前请确认目录 ACL。

保存后等待几秒，查看 `<mailboxRoot>/state/heartbeat.json`：`version` 应为 `0.5.0-preview.2`，`state` 为 `running`，`enabled`/`listening` 为 `true`。`settingsStatus` 应为 `valid`。这些检查只读取本地文件；不要为验收在真实 profile 中提交模型 Prompt。

外部投递格式、各任务开关、目录结构和结果字段详见 [README](../README.md)。一个最小的零模型 `status` 请求同样需要 `taskId`、`type`、`params`、`createdAt`；请按 README 的 schema 先原子写入临时文件，再重命名至 `<mailboxRoot>/inbox/`。

## 4. 数据与备份

- 持久设置位于 DSH home 的 `muse-mailbox/settings.json`；`mailboxRoot` 默认是 `D:/Muse-DSH-Bridge`，可在 bundle 配置或设置页修改。插件不会自动迁移旧目录。
- 信箱目录包含任务输入、结果、任务/幂等记录、等待中的审批/提问、审计和心跳。这些是用户数据，不是发行包内容。
- 升级、回退或移动插件前，正常退出 DSH，并备份插件目录、DSH home 下的 `muse-mailbox/settings.json` 及正在使用的 mailbox 目录（若只需要设置可只备份设置，但不要用备份覆盖运行中的邮箱）。
- 设置写入是原子的并带 `revision`；损坏或不兼容的设置文件会保留并使设置页显示安全状态。不要直接编辑正在使用的 record/result 文件。

## 5. 更新与回退

1. 正常退出 DSH，不要强杀正在写邮箱/设置的宿主；确认旧的 Desktop 主进程与 backend 已结束。
2. 将旧插件目录复制到备份位置，用新版发布包目录替换安装目录（或通过 DSH 插件管理界面更新）。保留 mailbox 和设置不动。
3. 重新启动 DSH，核对心跳版本、设置页、Muse 任务默认与邮箱预览正常。真实数据上只做只读检查，模型/审批/清理试验应在独立测试 profile 与临时 mailbox 中进行。
4. 回退同理：正常退出 DSH，恢复上一版已备份的插件源码目录或重新添加上一版目录，重启后核对旧版心跳和设置页。不要通过删除信箱数据来回退。
5. 每次升级前可运行 `npm test`。本版本发布时 105 项测试通过；之后修改 DSH 版本、平台或源码都需重新验证。

## 6. 停用与卸载

- 想暂停信箱处理：在 Muse 信箱设置中关闭总开关（显式保存 `enabled=false` 后停止观察/处理循环），或只关闭需要的任务类型。
- 想彻底移除插件：使用 DSH 插件管理界面停用/移除 `muse-mailbox` bundle，或在正常退出后按 DSH 当前版本的插件卸载方式移除登记；不要手工修改不相关插件。
- 卸载不会自动删除 `mailboxRoot` 与 DSH home 下的 `muse-mailbox/settings.json`。需要保留历史就先备份；确认不再需要后再由用户手动清理。

## 7. 安全摘要

- 仅用于本机可信账户与可信调用方。不要暴露到公网，不要把 `mailboxRoot` 指向真实项目目录或系统目录。
- 不要自动批准审批或自动选答案；只有明确开启转发时才接管插件认领的活跃回合。审批/提问超时和异常 fail-closed。
- 终态缓存清理只删除 Muse 自己的旧 `outbox` 结果、规范副本和终态记录；先只读预览、再二次确认。它不会删除输入、归档、待处理/运行中任务、设置或 DSH 数据。清理结果与任务记录不可恢复，删除后复用同一 `taskId` 可能重新执行任务，因此不要在 live mailbox 上试验。
- `danger-full-access` 等高权限选项来自 DSH 真实 catalog，插件不自动提权；调用方须自行选择最小权限并承担后果。
