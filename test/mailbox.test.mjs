import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { MailboxService } from '../lib/mailbox-service.js'
import { FakeSessionController, stopFakeTimers } from './helpers/fake-session-controller.mjs'
import { testSettings } from './helpers/test-settings.mjs'

const at = '2026-12-27T12:00:00.000Z'
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitUntil(predicate, timeoutMs = 3000, message = 'condition not met') {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await delay(5)
  }
  throw new Error(message)
}

async function waitForResult(root, taskId, timeoutMs = 3000) {
  const file = path.join(root, 'outbox', `${taskId}.result.json`)
  await waitUntil(() => fs.existsSync(file), timeoutMs, `result not found: ${taskId}`)
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

function makeHarness(t, { behavior, config = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-mailbox-test-'))
  const fake = new FakeSessionController(behavior ? { behavior } : {})
  const service = new MailboxService({
    sessionController: fake,
    workspaceController: fake.workspaceController,
    settings: testSettings(root),
    config: {
      mailboxRoot: root,
      pollIntervalMs: 5,
      heartbeatIntervalMs: 20,
      settleGraceMs: 25,
      defaultCwd: path.join(root, 'synthetic-workspace'),
      ...config,
    },
  })
  t.after(async () => {
    await service.stop()
    stopFakeTimers(fake)
    fs.rmSync(root, { recursive: true, force: true })
  })
  service.start()
  return { root, fake, service }
}

function task(taskId, type, params) {
  return JSON.stringify({ taskId, type, createdAt: at, params })
}

function put(root, name, value) {
  fs.mkdirSync(path.join(root, 'inbox'), { recursive: true })
  fs.writeFileSync(path.join(root, 'inbox', name), value)
}

test('status lists visible sessions and reports a selected state without spending tokens', async (t) => {
  const { root, fake } = makeHarness(t)
  const first = await fake.create({})
  fake.sessions.get(first.sessionId).title = 'hello'
  fake._newSession('subagent-1')
  put(root, 's.json', task('status-list', 'status', {}))
  const listed = await waitForResult(root, 'status-list')
  assert.equal(listed.status, 'done')
  assert.equal(listed.error, null)
  assert.equal(listed.usage.status, 'not_applicable')
  assert.equal(listed.details.listOutput.sessions.length, 1)
  assert.equal(listed.details.listOutput.sessions[0].title, 'hello')

  put(root, 's2.json', task('status-one', 'status', { sessionId: first.sessionId }))
  const one = await waitForResult(root, 'status-one')
  assert.equal(one.status, 'done')
  assert.equal(one.details.state.running, false)
  assert.equal(fake.promptCalls.length, 0)
  assert.equal(fake.createCalls.length, 1)
})

test('status decodes the 0.4.0 items envelope, joins Workspace membership, and lists cwd and no-cwd sessions', async (t) => {
  const { root, fake } = makeHarness(t)
  fake.workspaceController.addWorkspace({ workspaceId: 'ws-alpha', title: 'Alpha Workspace', path: 'C:/synthetic/alpha' })
  fake.workspaceController.addWorkspace({ workspaceId: 'ws-beta', title: 'Beta Workspace', path: 'C:/synthetic/beta' })
  const alphaSession = fake._newSession('cwd-alpha', { title: 'Alpha task', workspaceId: 'ws-alpha', cwd: 'C:/synthetic/alpha' })
  alphaSession.state.running = true
  fake._newSession('cwd-beta', { title: 'Beta task', workspaceId: 'ws-beta', cwd: 'C:/synthetic/beta' })
  fake._newSession('cwd-untracked', { title: 'Path lookalike', workspaceId: null, cwd: 'C:/synthetic/alpha' })
  fake._newSession('no-cwd', { workspaceId: null })
  put(root, 'status-workspaces.json', task('status-workspaces', 'status', {}))
  const result = await waitForResult(root, 'status-workspaces')
  assert.equal(result.status, 'done')
  assert.equal(result.error, null)
  assert.equal(result.answerSummary, 'visible sessions: 4')
  assert.equal(result.usage.status, 'not_applicable')

  const { sessions, workspaces } = result.details.listOutput
  const byId = Object.fromEntries(sessions.map((session) => [session.sessionId, session]))
  assert.deepEqual(Object.keys(byId).sort(), ['cwd-alpha', 'cwd-beta', 'cwd-untracked', 'no-cwd'])
  assert.equal(byId['cwd-alpha'].title, 'Alpha task')
  assert.equal(byId['cwd-alpha'].workspaceId, 'ws-alpha')
  assert.equal(byId['cwd-alpha'].running, true)
  assert.equal(byId['cwd-alpha'].cwd, 'C:/synthetic/alpha')
  assert.equal(typeof byId['cwd-alpha'].updatedAt, 'number')
  assert.equal(byId['cwd-beta'].title, 'Beta task')
  assert.equal(byId['cwd-beta'].workspaceId, 'ws-beta')
  assert.equal(byId['cwd-beta'].running, false)
  // A cwd that looks like a Workspace path is not membership; unattached stays unowned.
  assert.equal(byId['cwd-untracked'].workspaceId, null)
  assert.equal(byId['cwd-untracked'].title, 'Path lookalike')
  assert.equal(byId['no-cwd'].title, null)
  assert.equal(byId['no-cwd'].workspaceId, null)
  assert.equal('cwd' in byId['no-cwd'], false)

  const alpha = workspaces.find((workspace) => workspace.workspaceId === 'ws-alpha')
  assert.equal(alpha.title, 'Alpha Workspace')
  assert.equal(alpha.defaultEnvironmentId, 'env-ws-alpha')
  assert.equal(alpha.path, 'C:/synthetic/alpha')
  assert.deepEqual(alpha.environments, [{
    environmentId: 'env-ws-alpha',
    directories: ['C:/synthetic/alpha'],
    resources: [{ kind: 'dir', path: 'C:/synthetic/alpha' }],
  }])
  assert.equal(workspaces.length, 3)
  assert.equal(fake.workspaceController.followCalls, 1)
  assert.equal(fake.listCalls, 1)
  assert.equal(fake.promptCalls.length, 0)
})

test('status keeps accepting the pre-0.4 sessions envelope and legacy fields', async (t) => {
  const { root, fake } = makeHarness(t)
  fake.list = async () => ({
    sessions: [{
      id: 'legacy-session',
      title: 'Legacy title',
      workspaceId: 'legacy-workspace',
      createdAt: '2026-12-26T00:00:00.000Z',
      updatedAt: '2026-12-26T01:00:00.000Z',
    }],
  })
  put(root, 'legacy-status.json', task('legacy-status', 'status', {}))
  const result = await waitForResult(root, 'legacy-status')
  assert.equal(result.status, 'done')
  assert.equal(result.answerSummary, 'visible sessions: 1')
  assert.equal(result.details.listOutput.sessions[0].sessionId, 'legacy-session')
  assert.equal(result.details.listOutput.sessions[0].title, 'Legacy title')
  assert.equal(result.details.listOutput.sessions[0].workspaceId, 'legacy-workspace')
  assert.equal(result.details.listOutput.sessions[0].createdAt, '2026-12-26T00:00:00.000Z')
  assert.equal(result.details.listOutput.sessions[0].updatedAt, '2026-12-26T01:00:00.000Z')
  assert.ok(Array.isArray(result.details.listOutput.workspaces))
  assert.equal(fake.promptCalls.length, 0)
})

test('create mounts follow before one prompt, returns durable usage, and leaves omitted DSH options unset', async (t) => {
  const { root, fake } = makeHarness(t)
  const prompt = '只回复：收到'
  put(root, 'c.json', task('create-ok', 'create', { prompt }))
  const result = await waitForResult(root, 'create-ok')
  assert.equal(result.status, 'done')
  assert.equal(result.sessionId, 'session-1')
  assert.equal(result.answerSummary, '收到-1')
  assert.equal(result.error, null)
  assert.equal(result.usage.status, 'reported')
  assert.deepEqual({
    inputTokens: result.usage.inputTokens,
    outputTokens: result.usage.outputTokens,
    cacheReadTokens: result.usage.cacheReadTokens,
    cacheWriteTokens: result.usage.cacheWriteTokens,
    totalTokens: result.usage.totalTokens,
  }, { inputTokens: 10, outputTokens: 4, cacheReadTokens: 3, cacheWriteTokens: 2, totalTokens: 19 })
  assert.equal(result.details.turnEndReason.kind, 'completed')
  assert.equal(result.details.observedState.running, false)
  assert.equal(fake.createCalls.length, 1)
  assert.equal(Object.hasOwn(fake.createCalls[0], 'agentPreset'), false)
  // Omitted cwd is attached explicitly by workspaceId, never by path or by
  // the legacy config.defaultCwd. DSH rejects both fields together.
  assert.equal(fake.createCalls[0].workspaceId, 'workspace-test')
  assert.equal(fake.createCalls[0].cwd, undefined)
  assert.deepEqual(result.details.workspaceAssignment, {
    kind: 'default', workspaceId: 'workspace-test', workspacePath: 'C:/synthetic/workspace-test',
  })
  assert.equal(fake.sessions.get(result.sessionId).workspaceId, 'workspace-test')
  assert.equal(fake.promptCalls.length, 1)
  assert.deepEqual(fake.promptCalls[0].content, [{ type: 'text', text: prompt }])
  assert.equal(fake.promptCalls[0].sessionId, result.sessionId)
})

test('duplicate taskId is at-most-once even when the second payload differs', async (t) => {
  const { root, fake, service } = makeHarness(t)
  put(root, 'a.json', task('dup-1', 'create', { prompt: 'FIRST prompt' }))
  const first = await waitForResult(root, 'dup-1')
  assert.equal(first.status, 'done')
  put(root, 'b.json', task('dup-1', 'create', { prompt: 'SECOND prompt must never run' }))
  await waitUntil(() => fs.readdirSync(path.join(root, 'inbox')).length === 0, 3000, 'duplicate was not archived')
  await service.waitForIdle()
  const second = JSON.parse(fs.readFileSync(path.join(root, 'outbox', 'dup-1.result.json'), 'utf8'))
  assert.deepEqual(second, first)
  assert.equal(fake.promptCalls.length, 1)
  assert.equal(fake.createCalls.length, 1)
  assert.equal(fake.promptCalls[0].content[0].text, 'FIRST prompt')
  assert.ok(service._counters.duplicates >= 1)
})

test('followup reuses the idle session; a busy session is rejected without a second prompt', async (t) => {
  const { root, fake } = makeHarness(t)
  put(root, 'first.json', task('follow-first', 'create', { prompt: '第一次' }))
  const first = await waitForResult(root, 'follow-first')
  assert.equal(first.status, 'done')
  const sessionId = first.sessionId
  put(root, 'second.json', task('follow-second', 'followup', { sessionId, prompt: '第二次' }))
  const second = await waitForResult(root, 'follow-second')
  assert.equal(second.status, 'done')
  assert.equal(second.sessionId, sessionId)
  assert.equal(second.answerSummary, '收到-2')
  assert.equal(fake.promptCalls.length, 2)
  assert.equal(fake.createCalls.length, 1)

  fake.sessions.get(sessionId).behavior.kind = 'hang'
  put(root, 'third.json', task('follow-third', 'create', { prompt: '占用' }))
  await waitUntil(() => fake.promptCalls.length === 3, 3000, 'hang prompt not sent')
  const busySession = fake.promptCalls[2].sessionId
  put(root, 'four.json', task('follow-busy', 'followup', { sessionId: busySession, prompt: '不应发送' }))
  const busy = await waitForResult(root, 'follow-busy')
  assert.equal(busy.status, 'failed')
  assert.equal(busy.error.code, 'SESSION_BUSY')
  assert.equal(fake.promptCalls.length, 3)
})

test('concurrent cancel task stops a running create, both results are cancelled, usage unknown and no second prompt', async (t) => {
  const { root, fake } = makeHarness(t, { behavior: { kind: 'hang', partialAnswer: '部分正文已经输出，但尚未完成。' } })
  put(root, 'run.json', task('run-to-cancel', 'create', { prompt: '请分段输出长文' }))
  await waitUntil(() => fake.promptCalls.length === 1, 3000, 'create prompt not sent')
  const { sessionId } = fake.promptCalls[0]
  assert.equal(fake.sessions.get(sessionId).state.running, true)
  put(root, 'cancel.json', task('cancel-running', 'cancel', { sessionId }))
  const cancelled = await waitForResult(root, 'cancel-running')
  const running = await waitForResult(root, 'run-to-cancel')
  assert.equal(cancelled.status, 'cancelled')
  assert.equal(cancelled.error, null)
  assert.equal(cancelled.answerSummary, '部分正文已经输出，但尚未完成。')
  assert.equal(cancelled.usage.status, 'unavailable')
  assert.equal(cancelled.details.turnEndReason.kind, 'aborted')
  assert.equal(cancelled.details.turnEndReason.reason.kind, 'user')
  assert.equal(running.status, 'cancelled')
  assert.equal(running.sessionId, sessionId)
  assert.equal(running.usage.status, 'unavailable')
  assert.equal(fake.cancelCalls.length, 1)
  assert.equal(fake.promptCalls.length, 1)
  await delay(40)
  assert.equal(fake.promptCalls.length, 1, 'cancel must not lead to another model request')
})

test('cancel of idleness and a rejected cancel are structured failures', async (t) => {
  const { root, fake } = makeHarness(t)
  fake._newSession('idle-session')
  put(root, 'c-idle.json', task('cancel-idle', 'cancel', { sessionId: 'idle-session' }))
  const idle = await waitForResult(root, 'cancel-idle')
  assert.equal(idle.status, 'failed')
  assert.equal(idle.error.code, 'NOT_RUNNING')
  assert.equal(fake.promptCalls.length, 0)

  fake.sessions.get('idle-session').behavior = { kind: 'hang' }
  put(root, 'c-run.json', task('make-running', 'followup', { sessionId: 'idle-session', prompt: 'run' }))
  await waitUntil(() => fake.promptCalls.length === 1, 3000, 'followup did not run')
  fake.sessions.get('idle-session').behavior.kind = 'cancelReject'
  put(root, 'c-rej.json', task('cancel-rejected', 'cancel', { sessionId: 'idle-session' }))
  const rejected = await waitForResult(root, 'cancel-rejected')
  assert.equal(rejected.status, 'failed')
  assert.equal(rejected.error.code, 'CANCEL_REJECTED')
  assert.equal(fake.promptCalls.length, 1)
})

test('input-required is not answered and produces a stable failure', async (t) => {
  const { root, fake } = makeHarness(t, { behavior: { kind: 'input-required' } })
  put(root, 'approval.json', task('needs-input', 'create', { prompt: 'would need tool approval' }))
  const result = await waitForResult(root, 'needs-input')
  assert.equal(result.status, 'failed')
  assert.equal(result.error.code, 'INPUT_REQUIRED')
  assert.equal(result.details.promptAccepted, true)
  assert.deepEqual(result.details.pendingInput, ['approval'])
  assert.equal(fake.promptCalls.length, 1)
  assert.equal(fake.cancelCalls.length, 0)
})

test('malformed files produce failed results and do not stop later valid work', async (t) => {
  const { root, fake } = makeHarness(t)
  put(root, 'empty.json', '')
  put(root, 'bytes.json', Buffer.from([0xff, 0xfe]))
  put(root, 'broken.json', '{not json')
  put(root, 'bad-id.json', JSON.stringify({ taskId: '../escape', type: 'status', createdAt: at, params: {} }))
  put(root, 'bad-fields.json', JSON.stringify({ taskId: 'bad-fields', type: 'create', createdAt: at, params: { prompt: '' } }))
  put(root, 'valid.json', task('still-alive', 'status', {}))
  const ok = await waitForResult(root, 'still-alive')
  assert.equal(ok.status, 'done')
  const badFields = await waitForResult(root, 'bad-fields')
  assert.equal(badFields.status, 'failed')
  assert.equal(badFields.error.code, 'INVALID_TASK')
  await waitUntil(() => fs.existsSync(path.join(root, 'outbox')) && fs.readdirSync(path.join(root, 'outbox')).filter((name) => name.startsWith('invalid-')).length === 4, 3000)
  const invalid = fs.readdirSync(path.join(root, 'outbox')).filter((name) => name.startsWith('invalid-')).map((name) => JSON.parse(fs.readFileSync(path.join(root, 'outbox', name), 'utf8')))
  assert.equal(invalid.length, 4)
  for (const result of invalid) {
    assert.equal(result.status, 'failed')
    assert.equal(result.error.code, 'INVALID_TASK')
    assert.equal(result.usage.status, 'unavailable')
  }
  assert.equal(fake.promptCalls.length, 0)
  assert.equal(fake.createCalls.length, 0)
  assert.equal((await waitForResult(root, 'still-alive')).status, 'done')
})

test('heartbeat advances, missing mailbox folders self-heal, and a new task still runs', async (t) => {
  const { root, fake } = makeHarness(t)
  await waitUntil(() => fs.existsSync(path.join(root, 'state', 'heartbeat.json')))
  const first = JSON.parse(fs.readFileSync(path.join(root, 'state', 'heartbeat.json'), 'utf8'))
  assert.equal(first.schema, 'muse-dsh-bridge.heartbeat/v1')
  assert.equal(first.plugin, 'muse-dsh-bridge')
  await waitUntil(() => {
    try { return JSON.parse(fs.readFileSync(path.join(root, 'state', 'heartbeat.json'), 'utf8')).sequence > first.sequence } catch { return false }
  }, 2000, 'heartbeat did not advance')
  fs.rmSync(root, { recursive: true, force: true })
  await waitUntil(() => fs.existsSync(path.join(root, 'inbox')), 2000, 'inbox did not recover')
  put(root, 'after-rm.json', task('after-rm', 'status', {}))
  assert.equal((await waitForResult(root, 'after-rm')).status, 'done')
  assert.equal(fake.promptCalls.length, 0)
})

test('restart preserves a terminal result and rejects re-execution of a redelivered task', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-mailbox-restart-'))
  const fake = new FakeSessionController()
  const config = { mailboxRoot: root, pollIntervalMs: 5, heartbeatIntervalMs: 20, settleGraceMs: 20, defaultCwd: path.join(root, 'workspace') }
  let service = new MailboxService({ sessionController: fake, workspaceController: fake.workspaceController, config, settings: testSettings(root) })
  t.after(async () => {
    await service.stop()
    stopFakeTimers(fake)
    fs.rmSync(root, { recursive: true, force: true })
  })
  service.start()
  put(root, 'one.json', task('persisted-1', 'create', { prompt: 'ORIGINAL' }))
  const first = await waitForResult(root, 'persisted-1')
  assert.equal(first.status, 'done')
  await service.stop()
  put(root, 'again.json', task('persisted-1', 'create', { prompt: 'MUST NOT RUN' }))
  service = new MailboxService({ sessionController: fake, workspaceController: fake.workspaceController, config, settings: testSettings(root) })
  service.start()
  await waitUntil(() => fs.readdirSync(path.join(root, 'inbox')).length === 0, 3000, 'redelivery not archived')
  const second = JSON.parse(fs.readFileSync(path.join(root, 'outbox', 'persisted-1.result.json'), 'utf8'))
  assert.deepEqual(second, first)
  assert.equal(fake.createCalls.length, 1)
  assert.equal(fake.promptCalls.length, 1)
  assert.equal(fake.promptCalls[0].content[0].text, 'ORIGINAL')
})

test('interrupted in-flight record recovers as failed PROCESS_INTERRUPTED without executing it', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-mailbox-crash-'))
  const fake = new FakeSessionController()
  const inbox = path.join(root, 'inbox')
  const records = path.join(root, 'state', 'records')
  const results = path.join(root, 'state', 'results')
  fs.mkdirSync(inbox, { recursive: true })
  fs.mkdirSync(records, { recursive: true })
  fs.mkdirSync(results, { recursive: true })
  const id = 'crashed-before-finish'
  const key = `task-${createHash('sha256').update(`task-id\0${id}`).digest('hex')}`
  const record = {
    schema: 'muse-dsh-bridge.claim/v1', recordKey: key, taskId: id, type: 'create', taskCreatedAt: at,
    resultFile: `${id}.result.json`, state: 'in-flight', phase: 'awaiting-terminal',
    claimedAt: '2026-12-27T12:00:01.000Z', pid: 999999, resultStatus: null, completedAt: null, sessionId: 'lost-session',
  }
  fs.writeFileSync(path.join(records, `${key}.json`), JSON.stringify(record))
  put(root, 'input.json', task(id, 'create', { prompt: 'must never be sent again' }))
  const service = new MailboxService({ sessionController: fake, workspaceController: fake.workspaceController, config: { mailboxRoot: root, pollIntervalMs: 5, heartbeatIntervalMs: 20, settleGraceMs: 20 } })
  t.after(async () => { await service.stop(); stopFakeTimers(fake); fs.rmSync(root, { recursive: true, force: true }) })
  service.start()
  const result = await waitForResult(root, id)
  assert.equal(result.status, 'failed')
  assert.equal(result.error.code, 'PROCESS_INTERRUPTED')
  assert.equal(result.details.turnEndReason, undefined)
  assert.equal(fake.promptCalls.length, 0)
  assert.equal(fake.createCalls.length, 0)
  assert.ok(service._counters.recovered >= 1)
})
