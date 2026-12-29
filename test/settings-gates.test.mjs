import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MailboxService } from '../lib/mailbox-service.js'
import { SAFE_DEFAULT_SETTINGS, normalizeSettings } from '../lib/settings-store.js'
import { FakeSessionController, stopFakeTimers } from './helpers/fake-session-controller.mjs'

const at = '2026-12-28T04:00:00.000Z'
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitUntil(predicate, timeoutMs = 3000, message = 'condition not met') {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await delay(5)
  }
  throw new Error(message)
}

function enabled(root, overrides = {}) {
  return normalizeSettings({
    ...SAFE_DEFAULT_SETTINGS,
    enabled: true,
    mailboxRoot: root,
    defaultWorkspaceId: 'workspace-test',
    defaultWorkspacePath: 'C:/synthetic/workspace-test',
    statusEnabled: true,
    createEnabled: true,
    followupEnabled: true,
    cancelEnabled: true,
    historyEnabled: true,
    answerSummaryMaxChars: 200,
    approvalForwardEnabled: false,
    questionForwardEnabled: false,
    ...overrides,
  })
}

function put(root, name, value) {
  fs.mkdirSync(path.join(root, 'inbox'), { recursive: true })
  fs.writeFileSync(path.join(root, 'inbox', name), typeof value === 'string' ? value : JSON.stringify(value))
}

function task(taskId, type, params = {}) {
  return { taskId, type, createdAt: at, params }
}

async function waitForResult(root, taskId, timeoutMs = 3000) {
  const file = path.join(root, 'outbox', `${taskId}.result.json`)
  await waitUntil(() => fs.existsSync(file), timeoutMs, `missing result ${taskId}`)
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

function makeService(t, settings, { config = {} } = {}) {
  const fake = new FakeSessionController()
  const service = new MailboxService({
    sessionController: fake,
    workspaceController: fake.workspaceController,
    settings,
    config: { mailboxRoot: settings.mailboxRoot, pollIntervalMs: 5, heartbeatIntervalMs: 25, settleGraceMs: 25, ...config },
  })
  t.after(async () => {
    await service.stop()
    stopFakeTimers(fake)
    fs.rmSync(settings.mailboxRoot, { recursive: true, force: true })
  })
  return { fake, service }
}

test('disabled startup is inert: no folders, heartbeat, task polling or waterfall listener', async (t) => {
  const root = path.join(os.tmpdir(), `muse-mailbox-disabled-${process.pid}-${Date.now()}`)
  const settings = normalizeSettings({ ...SAFE_DEFAULT_SETTINGS, mailboxRoot: root, enabled: false, statusEnabled: false })
  const fake = new FakeSessionController()
  const events = []
  const service = new MailboxService({
    sessionController: fake,
    workspaceController: fake.workspaceController,
    events: { on: (...args) => { events.push(args); return () => {} } },
    settings,
    config: { mailboxRoot: root, pollIntervalMs: 5, heartbeatIntervalMs: 25 },
  })
  t.after(async () => { await service.stop(); stopFakeTimers(fake) })
  service.start()
  await delay(60)
  assert.equal(service.state, 'running')
  assert.equal(fs.existsSync(root), false)
  assert.equal(events.length, 0)
  assert.equal(fake.createCalls.length, 0)
  const snap = service.settingsSnapshot()
  assert.equal(snap.settings.enabled, false)
  await service.stop()
  assert.equal(fs.existsSync(root), false)
})

test('recovery defaults heartbeat and serve zero-token status while refusing agent tasks and forwarding', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-mailbox-recovery-'))
  const settings = normalizeSettings({ ...SAFE_DEFAULT_SETTINGS, mailboxRoot: root })
  const { fake, service } = makeService(t, settings)
  service.start()
  await waitUntil(() => fs.existsSync(path.join(root, 'state', 'heartbeat.json')), 1000, 'recovery heartbeat missing')
  put(root, 'status.json', task('status', 'status'))
  assert.equal((await waitForResult(root, 'status')).status, 'done')
  put(root, 'create.json', task('create', 'create', { prompt: 'must not dispatch' }))
  assert.equal((await waitForResult(root, 'create')).error.code, 'TASK_DISABLED')
  put(root, 'history.json', task('history', 'history', { sessionId: 'session-x' }))
  assert.equal((await waitForResult(root, 'history')).error.code, 'TASK_DISABLED')
  assert.equal(fake.createCalls.length, 0)
  assert.equal(fake.promptCalls.length, 0)
})

test('master switch stops new claims and resumes polling without restarting the host', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-mailbox-gate-'))
  const settings = enabled(root)
  const { service } = makeService(t, settings)
  service.start()
  put(root, 'first.json', task('first', 'status'))
  assert.equal((await waitForResult(root, 'first')).status, 'done')
  await service.updateSettings({ ...settings, enabled: false })
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'state', 'heartbeat.json'), 'utf8')).enabled, false)
  put(root, 'while-off.json', task('while-off', 'status'))
  await delay(80)
  assert.equal(fs.existsSync(path.join(root, 'outbox', 'while-off.result.json')), false)
  await service.updateSettings({ ...settings, enabled: true })
  const resumed = await waitForResult(root, 'while-off')
  assert.equal(resumed.status, 'done')
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'state', 'heartbeat.json'), 'utf8')).listening, true)
})

test('type switches return TASK_DISABLED and enabling a type live makes later tasks run', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-mailbox-gate-'))
  const settings = enabled(root, { statusEnabled: false, historyEnabled: false })
  const { service } = makeService(t, settings)
  service.start()
  put(root, 'status-off.json', task('status-off', 'status'))
  const off = await waitForResult(root, 'status-off')
  assert.equal(off.status, 'failed')
  assert.equal(off.error.code, 'TASK_DISABLED')
  put(root, 'history-off.json', task('history-off', 'history', { sessionId: 'session-x' }))
  const historyOff = await waitForResult(root, 'history-off')
  assert.equal(historyOff.status, 'failed')
  assert.equal(historyOff.error.code, 'TASK_DISABLED')

  await service.updateSettings({ ...settings, statusEnabled: true })
  put(root, 'status-on.json', task('status-on', 'status'))
  const on = await waitForResult(root, 'status-on')
  assert.equal(on.status, 'done')
  assert.equal(on.error, null)
})

test('create and followup require a configured and live default workspace; no model call leaks through', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-mailbox-gate-'))
  const explicitCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-mailbox-explicit-'))
  t.after(() => fs.rmSync(explicitCwd, { recursive: true, force: true }))
  const settings = enabled(root, { statusEnabled: false, historyEnabled: false, defaultWorkspaceId: null, defaultWorkspacePath: null })
  const { fake, service } = makeService(t, settings, { config: { defaultCwd: 'C:/synthetic/legacy-default-must-be-ignored' } })
  service.start()
  const existing = await fake.create({ cwd: 'C:/synthetic/workspace-test' })
  fake.createCalls.length = 0
  put(root, 'create-no-default.json', task('create-no-default', 'create', { prompt: 'must not run' }))
  const noDefault = await waitForResult(root, 'create-no-default')
  assert.equal(noDefault.status, 'failed')
  assert.equal(noDefault.error.code, 'DEFAULT_WORKSPACE_REQUIRED')
  assert.equal(fake.createCalls.length, 0)
  assert.equal(fake.promptCalls.length, 0)
  put(root, 'follow-no-default.json', task('follow-no-default', 'followup', { sessionId: existing.sessionId, prompt: 'must not run' }))
  const followNoDefault = await waitForResult(root, 'follow-no-default')
  assert.equal(followNoDefault.status, 'failed')
  assert.equal(followNoDefault.error.code, 'DEFAULT_WORKSPACE_REQUIRED')
  assert.equal(fake.promptCalls.length, 0)

  const stale = { ...settings, defaultWorkspaceId: 'workspace-missing', defaultWorkspacePath: 'C:/synthetic/workspace-test' }
  await service.updateSettings(stale)
  put(root, 'create-stale.json', task('create-stale', 'create', { prompt: 'must not run' }))
  const staleResult = await waitForResult(root, 'create-stale')
  assert.equal(staleResult.status, 'failed')
  assert.equal(staleResult.error.code, 'DEFAULT_WORKSPACE_UNAVAILABLE')
  assert.equal(fake.createCalls.length, 0)
  assert.equal(fake.promptCalls.length, 0)

  const valid = { ...settings, defaultWorkspaceId: 'workspace-test', defaultWorkspacePath: 'C:/synthetic/workspace-test' }
  await service.updateSettings(valid)
  put(root, 'create-default.json', task('create-default', 'create', { prompt: 'hello' }))
  const done = await waitForResult(root, 'create-default')
  assert.equal(done.status, 'done')
  assert.equal(fake.createCalls.length, 1)
  assert.equal(fake.createCalls[0].workspaceId, 'workspace-test')
  assert.equal(fake.createCalls[0].cwd, undefined)
  assert.deepEqual(done.details.workspaceAssignment, { kind: 'default', workspaceId: 'workspace-test', workspacePath: 'C:/synthetic/workspace-test' })
  assert.equal(fake.sessions.get(done.sessionId).workspaceId, 'workspace-test')
  put(root, 'create-explicit.json', task('create-explicit', 'create', { prompt: 'hello', cwd: explicitCwd }))
  const explicit = await waitForResult(root, 'create-explicit')
  assert.equal(explicit.status, 'done')
  assert.equal(fake.createCalls[1].cwd, undefined)
  const explicitWorkspace = fake.workspaceController.workspaces.find((item) => item.path === explicitCwd)
  assert.ok(explicitWorkspace)
  assert.equal(fake.createCalls[1].workspaceId, explicitWorkspace.workspaceId)
  assert.deepEqual(explicit.details.workspaceAssignment, {
    kind: 'explicit', workspaceId: explicitWorkspace.workspaceId, workspacePath: explicitWorkspace.path,
    requestedCwd: explicitCwd, workspaceCreated: true,
  })
  assert.equal(fake.sessions.get(explicit.sessionId).workspaceId, explicitWorkspace.workspaceId)
})

test('explicit cwd is registered and grouped without a configured default workspace', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-mailbox-gate-'))
  const explicitCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-mailbox-explicit-'))
  t.after(() => fs.rmSync(explicitCwd, { recursive: true, force: true }))
  const settings = enabled(root, { statusEnabled: false, historyEnabled: false, defaultWorkspaceId: null, defaultWorkspacePath: null })
  const { fake, service } = makeService(t, settings)
  service.start()
  put(root, 'explicit-without-default.json', task('explicit-without-default', 'create', { prompt: 'hello', cwd: explicitCwd }))
  const done = await waitForResult(root, 'explicit-without-default')
  assert.equal(done.status, 'done')
  assert.equal(fake.createCalls.length, 1)
  const workspace = fake.workspaceController.workspaces.find((item) => item.path === explicitCwd)
  assert.ok(workspace)
  assert.deepEqual(fake.createCalls[0], { workspaceId: workspace.workspaceId })
  assert.deepEqual(done.details.workspaceAssignment, {
    kind: 'explicit', workspaceId: workspace.workspaceId, workspacePath: explicitCwd,
    requestedCwd: explicitCwd, workspaceCreated: true,
  })
  assert.equal(fake.sessions.get(done.sessionId).workspaceId, workspace.workspaceId)
})

test('default workspace mismatch by path is unavailable even when the id exists', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-mailbox-gate-'))
  const settings = enabled(root, { defaultWorkspacePath: 'C:/synthetic/different-path' })
  const { fake, service } = makeService(t, settings)
  service.start()
  put(root, 'path-mismatch.json', task('path-mismatch', 'create', { prompt: 'must not run' }))
  const result = await waitForResult(root, 'path-mismatch')
  assert.equal(result.status, 'failed')
  assert.equal(result.error.code, 'DEFAULT_WORKSPACE_UNAVAILABLE')
  assert.equal(fake.createCalls.length, 0)
})

test('updateSettings can atomically move the active root and creates the new layout there', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-mailbox-gate-'))
  const settings = enabled(root)
  const { service } = makeService(t, settings)
  const nextRoot = path.join(root, 'next-mailbox')
  t.after(() => fs.rmSync(nextRoot, { recursive: true, force: true }))
  service.start()
  await service.updateSettings({ ...settings, mailboxRoot: nextRoot })
  assert.equal(fs.existsSync(path.join(nextRoot, 'state', 'heartbeat.json')), true)
  put(nextRoot, 'moved.json', task('moved', 'status'))
  const result = await waitForResult(nextRoot, 'moved')
  assert.equal(result.status, 'done')
  assert.equal(JSON.parse(fs.readFileSync(path.join(nextRoot, 'state', 'heartbeat.json'), 'utf8')).mailboxRoot, nextRoot)
})

test('disabling closes task intake before draining and cannot start a late model turn', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-mailbox-drain-'))
  const settings = enabled(root)
  const fake = new FakeSessionController({ behavior: { kind: 'hang' } })
  const service = new MailboxService({
    sessionController: fake,
    workspaceController: fake.workspaceController,
    settings,
    config: { mailboxRoot: root, pollIntervalMs: 5, heartbeatIntervalMs: 25, settleGraceMs: 25 },
  })
  t.after(async () => {
    await service.stop()
    stopFakeTimers(fake)
    fs.rmSync(root, { recursive: true, force: true })
  })
  service.start()
  put(root, 'first.json', task('first-create', 'create', { prompt: 'first' }))
  service.tick()
  await waitUntil(() => fake.promptCalls.length === 1, 3000, 'first create did not reach prompt')

  const updating = service.updateSettings({ ...settings, enabled: false })
  // This arrives during the drain window. The old implementation let tick
  // claim it and later hand it the freshly-created stop controller.
  put(root, 'late.json', task('late-create', 'create', { prompt: 'must not run while disabled' }))
  await updating
  await delay(80)
  assert.equal(fake.createCalls.length, 1)
  assert.equal(fake.promptCalls.length, 1)
  assert.equal(fs.existsSync(path.join(root, 'outbox', 'late-create.result.json')), false)
  assert.equal(service.settingsSnapshot().settings.enabled, false)

  await service.updateSettings({ ...settings, enabled: true })
  // The new turn runs under DSH's own lifetime; make the synthetic agent
  // complete so this test is not waiting on an indefinitely hanging fake.
  fake.options.behavior = { kind: 'complete' }
  const late = await waitForResult(root, 'late-create')
  assert.equal(late.status, 'done')
  assert.equal(late.error, null)
  assert.equal(fake.createCalls.length, 2)
  assert.equal(fake.promptCalls.length, 2)
})

test('a failed enabled start stays retryable from the next valid settings update', async (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-mailbox-recover-'))
  const badRoot = path.join(scratch, 'root-is-a-file')
  fs.writeFileSync(badRoot, 'not a directory')
  const goodRoot = path.join(scratch, 'good-root')
  const bad = enabled(badRoot)
  const fake = new FakeSessionController()
  const service = new MailboxService({
    sessionController: fake,
    workspaceController: fake.workspaceController,
    settings: bad,
    config: { mailboxRoot: badRoot, pollIntervalMs: 5, heartbeatIntervalMs: 25 },
  })
  t.after(async () => {
    await service.stop()
    stopFakeTimers(fake)
    fs.rmSync(scratch, { recursive: true, force: true })
  })
  assert.throws(() => service.start())
  assert.equal(service.state, 'new')
  await service.updateSettings({ ...bad, mailboxRoot: goodRoot })
  assert.equal(service.state, 'running')
  assert.equal(fs.existsSync(path.join(goodRoot, 'state', 'heartbeat.json')), true)
  put(goodRoot, 'after-recovery.json', task('after-recovery', 'status'))
  const result = await waitForResult(goodRoot, 'after-recovery')
  assert.equal(result.status, 'done')
})
