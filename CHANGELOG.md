# Changelog

本项目遵循 `MAJOR.MINOR.PATCH` 语义化版本；当前为 preview，接口和 DSH 宿主兼容性可能在稳定版前调整。

## 0.5.0-preview.2 — 2026-12-29

### Added

- **Muse 信箱设置页 · 终态任务缓存清理**：只读预览可清理的旧任务产物和受保护项；第一次点击只打开二次确认，再次确认后才执行删除。
- 新的同源受保护路由：`GET /.dsh-muse-mailbox/api/cache-cleanup/preview` 与 `POST /.dsh-muse-mailbox/api/cache-cleanup/apply`。服务端要求 `confirm: true` 与预览得到的 `expectedPlanDigest`，计划变化返回 HTTP 409 `cache_plan_changed`，不删除任何文件。
- `lib/cache-cleanup.js`：只对拥有完整终态证据的 Muse `outbox` 结果、规范 `state/results` 副本和终态任务记录生成不可变计划；每项带大小与 mtime pin。缺失/不一致/不可读证据保守保留，删除前再次校验。

### Safety

- 清理入口只在 Muse 自己的设置页，不修改 DSH 原生模型设置。
- `inbox`、待处理或运行中的任务、审批/提问状态、归档输入、heartbeat、设置、审计和 DSH/工作区数据不会进入可删清单。
- 清理结果写下脱敏审计回执；预览本身不写文件、不调用模型、不新增定时器，不自动清理。
- 新增 7 项缓存清理单测与 2 项设置 API 测试；完整测试为 105 项全部通过。
