import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { SettingsStore, SettingsError } from '../lib/settings-store.js'
import { SettingsCenter, assertWritableMailboxRoot } from '../lib/settings-center.js'
import { createSettingsApi, SETTINGS_API_PREFIX } from '../lib/settings-api.js'
import { WorkspaceError } from '../lib/workspace-manager.js'
import { CacheCleanupError } from '../lib/cache-cleanup.js'

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-settings-center-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

class MemoryService {
  constructor(settings) {
    this._settings = { ...settings }
    this.state = 'running'
    this.updates = []
    this.status = 'missing'
    this.updatedAt = null
    this.failNextWithPartialMutation = false
  }
  settingsSnapshot() {
    return { settings: { ...this._settings }, status: this.status, updatedAt: this.updatedAt }
  }
  async updateSettings(next, { status = 'missing', updatedAt = null } = {}) {
    this.updates.push(next)
    if (this.failNextWithPartialMutation) {
      this.failNextWithPartialMutation = false
      this._settings = { ...next }
      throw new Error('synthetic live apply failure')
    }
    this._settings = { ...next }
    this.status = status
    this.updatedAt = updatedAt
    return { settings: { ...this._settings }, status, updatedAt }
  }
}

class MemoryWorkspaces {
  constructor() {
    this.workspaces = [
      { workspaceId: 'ws-a', path: 'C:/projects/a', title: 'A', defaultEnvironmentId: 'env-a' },
      { workspaceId: 'ws-b', path: 'C:/projects/b', title: 'B', defaultEnvironmentId: 'env-b' },
    ]
    this.counter = 0
    this.failNext = false
    this.createCalls = 0
  }
  async listWorkspaces() { return { ok: true, workspaces: this.workspaces } }
  async createNew({ name }) {
    this.createCalls++
    if (this.failNext) throw new WorkspaceError('registration_failed', 'synthetic failure')
    return { ok: true, action: 'created', created: true, folderCreated: true, workspace: { workspaceId: `new-${++this.counter}`, path: `C:/projects/${name}`, title: name, defaultEnvironmentId: 'env-new' } }
  }
  async registerExisting(targetPath) {
    return { ok: true, action: 'reused', created: false, folderCreated: false, workspace: { workspaceId: 'ws-a', path: targetPath, title: 'A', defaultEnvironmentId: 'env-a' } }
  }
}

function makeCenter(t) {
  const dir = scratch(t)
  const mailbox = path.join(dir, 'mailbox')
  const file = path.join(dir, 'profile', 'settings.json')
  const store = new SettingsStore({ filePath: file, baseConfig: { mailboxRoot: mailbox } })
  const initial = store.load().settings
  const service = new MemoryService(initial)
  const workspaces = new MemoryWorkspaces()
  const center = new SettingsCenter({ settingsStore: store, service, workspaceManager: workspaces })
  return { dir, mailbox, file, store, service, workspaces, center }
}

test('SettingsCenter saves validated settings, creates the mailbox root, applies live and removes its probe', async (t) => {
  const { mailbox, file, service, center } = makeCenter(t)
  const before = center.status()
  assert.equal(before.settings.enabled, true)
  assert.equal(before.settings.statusEnabled, true)
  assert.equal(before.settings.createEnabled, false)
  assert.deepEqual(before.tokenUse, { status: 'not_applicable' })
  assert.equal(fs.existsSync(mailbox), false)
  const saved = await center.saveSettings({ enabled: true, statusEnabled: true, historyEnabled: true, answerSummaryMaxChars: 123 })
  assert.equal(saved.revision, 1)
  assert.equal(saved.runtime.settingsStatus, 'saved')
  assert.equal(saved.runtime.enabled, true)
  assert.equal(saved.runtime.mailboxRootMatches, true)
  assert.equal(saved.settings.enabled, true)
  assert.equal(saved.settings.answerSummaryMaxChars, 123)
  assert.equal(saved.settings.createEnabled, false)
  assert.equal(service.updates.length, 1)
  assert.deepEqual(fs.readdirSync(mailbox), [])
  assert.equal(fs.existsSync(file), true)
  // A second partial save merges over the persisted values rather than dropping them.
  const second = await center.saveSettings({ createEnabled: true })
  assert.equal(second.revision, 2)
  assert.equal(second.settings.enabled, true)
  assert.equal(second.settings.createEnabled, true)
  await assert.rejects(center.saveSettings({ enabled: 'true' }), SettingsError)
  assert.equal(service.updates.length, 2)
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).revision, 2)
  await assert.rejects(center.saveSettings({ mailboxRoot: 'relative' }), (error) => error.code === 'invalid_mailbox_root')
})

test('default workspace selection uses live registry paths and can be cleared', async (t) => {
  const { center, service } = makeCenter(t)
  const selected = await center.selectWorkspace('ws-b')
  assert.equal(selected.settings.defaultWorkspaceId, 'ws-b')
  assert.equal(selected.settings.defaultWorkspacePath, path.resolve('C:/projects/b'))
  assert.equal(selected.runtime.enabled, true)
  await assert.rejects(center.selectWorkspace('ws-missing'), (error) => error.code === 'workspace_not_found')
  assert.equal(service.updates.length, 1)
  const cleared = await center.selectWorkspace(null)
  assert.equal(cleared.settings.defaultWorkspaceId, null)
  assert.equal(cleared.settings.defaultWorkspacePath, null)
})

test('create/register workspace automatically becomes the durable default; failures do not save', async (t) => {
  const { center, service, workspaces } = makeCenter(t)
  const created = await center.createWorkspace({ name: 'new-one' })
  assert.equal(created.settings.defaultWorkspaceId, 'new-1')
  assert.equal(created.settings.defaultWorkspacePath, path.resolve('C:/projects/new-one'))
  assert.equal(created.registration.action, 'created')
  workspaces.failNext = true
  await assert.rejects(center.createWorkspace({ name: 'will-fail' }), WorkspaceError)
  assert.equal(service.updates.length, 1)
  const reused = await center.registerExisting('C:/projects/a')
  assert.equal(reused.settings.defaultWorkspaceId, 'ws-a')
  assert.equal(reused.settings.defaultWorkspacePath, path.resolve('C:/projects/a'))
  assert.equal(reused.runtime.enabled, true)
  assert.equal(service.updates.length, 2)
})

test('workspace registration preflights an enabled profile before calling DSH', async (t) => {
  const { mailbox, center, workspaces } = makeCenter(t)
  const enabled = await center.saveSettings({ enabled: true })
  assert.equal(enabled.settings.enabled, true)
  // Make the persisted mailbox root unusable after it was saved. Creating a
  // workspace must fail before it mutates the real registry or creates files.
  fs.rmSync(mailbox, { recursive: true, force: true })
  fs.writeFileSync(mailbox, 'not a directory')
  await assert.rejects(center.createWorkspace({ name: 'must-not-exist' }), (error) => error.code === 'mailbox_root_unusable')
  assert.equal(workspaces.createCalls, 0)
  assert.equal(center.snapshot().settings.revision ?? center.snapshot().revision, 1)
  assert.equal(center.snapshot().settings.defaultWorkspaceId, null)
})

test('a failed default save compensates only a newly created registration and folder', async (t) => {
  const { dir, center, store, workspaces } = makeCenter(t)
  const enabled = await center.saveSettings({ enabled: true })
  assert.equal(enabled.settings.enabled, true)
  const originalSave = store.save
  const deleted = []
  workspaces.controller = { async delete({ workspaceId }) { deleted.push(workspaceId) } }
  const newFolder = path.join(dir, 'fresh-workspace')
  fs.mkdirSync(newFolder)
  workspaces.createNew = async () => ({
    ok: true, action: 'created', created: true, folderCreated: true,
    workspace: { workspaceId: 'new-compensate', path: newFolder, title: 'fresh', defaultEnvironmentId: 'env-new' },
  })
  store.save = () => { throw new Error('synthetic disk full') }
  await assert.rejects(center.createWorkspace({ name: 'fresh-workspace' }), /synthetic disk full/)
  assert.deepEqual(deleted, ['new-compensate'])
  assert.equal(fs.existsSync(newFolder), false)
  assert.equal(center.snapshot().settings.defaultWorkspaceId, null)

  // Registering an existing folder may add a new registry record. If the save
  // fails, remove only that new record; the pre-existing folder stays intact.
  store.save = originalSave
  await center.saveSettings({ enabled: false })
  const existingFolder = path.join(dir, 'preexisting-workspace')
  fs.mkdirSync(existingFolder)
  deleted.length = 0
  workspaces.registerExisting = async () => ({
    ok: true, action: 'created', created: true, folderCreated: false,
    workspace: { workspaceId: 'existing-compensate', path: existingFolder, title: 'existing', defaultEnvironmentId: 'env-existing' },
  })
  store.save = () => { throw new Error('synthetic disk full') }
  await assert.rejects(center.registerExisting(existingFolder), /synthetic disk full/)
  assert.deepEqual(deleted, ['existing-compensate'])
  assert.equal(fs.existsSync(existingFolder), true)
})

test('assertWritableMailboxRoot rejects a file path and leaves no probe behind', (t) => {
  const dir = scratch(t)
  const file = path.join(dir, 'regular-file')
  fs.writeFileSync(file, 'x')
  assert.throws(() => assertWritableMailboxRoot(file), (error) => error.code === 'mailbox_root_unusable')
  const root = assertWritableMailboxRoot(path.join(dir, 'made', 'deep'))
  assert.equal(root, path.join(dir, 'made', 'deep'))
  assert.deepEqual(fs.readdirSync(root), [])
})

test('disabled settings can be saved even when the historical mailbox root is unusable; enabling then rejects without changing disk or runtime', async (t) => {
  const { dir, service, center, file, store } = makeCenter(t)
  const blocker = path.join(dir, 'not-a-directory')
  fs.writeFileSync(blocker, 'x')
  const unavailableRoot = path.join(blocker, 'child')
  const saved = await center.saveSettings({ enabled: false, mailboxRoot: unavailableRoot })
  assert.equal(saved.settings.enabled, false)
  assert.equal(saved.settings.mailboxRoot, path.resolve(unavailableRoot))
  assert.equal(service.updates.length, 1)
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).settings.mailboxRoot, path.resolve(unavailableRoot))
  const diskBefore = fs.readFileSync(file, 'utf8')
  const updatesBefore = service.updates.length
  await assert.rejects(center.saveSettings({ enabled: true }), (error) => error.code === 'mailbox_root_unusable')
  assert.equal(fs.readFileSync(file, 'utf8'), diskBefore)
  assert.equal(service.updates.length, updatesBefore)
  assert.equal(center.snapshot().settings.enabled, false)
  assert.equal(center.snapshot().runtime.enabled, false)
  assert.equal(store.snapshot().settings.enabled, false)
})

test('a live-apply failure rolls the stored settings and runtime back to the previous checkpoint', async (t) => {
  const { file, service, center } = makeCenter(t)
  const before = center.snapshot()
  service.failNextWithPartialMutation = true
  await assert.rejects(center.saveSettings({ enabled: true, createEnabled: true }), (error) => error.code === 'settings_apply_failed')
  const after = center.snapshot()
  assert.equal(after.settings.enabled, before.settings.enabled)
  assert.equal(after.settings.createEnabled, before.settings.createEnabled)
  assert.equal(after.runtime.enabled, true)
  assert.deepEqual(service.settingsSnapshot().settings, before.settings)
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).settings.enabled, true)
  assert.equal(service.updates.length, 2)
})

async function apiFixture(t) {
  const ctx = makeCenter(t)
  const errors = []
  const handler = createSettingsApi(ctx.center, { onError: (error) => errors.push(error) })
  const server = http.createServer((req, res) => {
    const marker = req.headers['x-test-principal']
    const peer = marker === 'none' ? undefined : { principal: { kind: marker === 'guest' ? 'guest' : 'owner' } }
    void handler(req, res, peer)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const address = server.address()
  const base = `http://127.0.0.1:${address.port}`
  return { ...ctx, base, errors }
}

async function call(base, route, { method = 'GET', body, headers = {} } = {}) {
  const response = await fetch(base + route, {
    method,
    headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), Origin: base, ...headers },
    body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
  })
  const text = await response.text()
  return { response, json: JSON.parse(text) }
}

test('HTTP settings API is same-origin, no-store, bounded JSON and exposes no write method for GET routes', async (t) => {
  const { base, centers: _unused, center, errors, file } = await apiFixture(t)
  const initial = await call(base, '/.dsh-muse-mailbox/api/settings')
  assert.equal(initial.response.status, 200)
  assert.equal(initial.json.ok, true)
  assert.equal(initial.json.settings.enabled, true)
  assert.equal(initial.json.settings.statusEnabled, true)
  assert.equal(initial.json.settings.createEnabled, false)
  assert.match(initial.response.headers.get('cache-control'), /no-store/)
  assert.equal(initial.response.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(initial.response.headers.get('access-control-allow-origin'), null)

  const status = await call(base, `${SETTINGS_API_PREFIX}/api/status`)
  assert.equal(status.response.status, 200)
  assert.deepEqual(status.json.tokenUse, { status: 'not_applicable' })
  assert.equal(status.json.runtime.state, 'running')

  const noPrincipal = await call(base, `${SETTINGS_API_PREFIX}/api/settings`, { headers: { 'x-test-principal': 'none' } })
  assert.equal(noPrincipal.response.status, 403)
  assert.equal(noPrincipal.json.error.code, 'principal_forbidden')
  const guest = await call(base, `${SETTINGS_API_PREFIX}/api/settings`, { method: 'POST', body: { settings: { enabled: true } }, headers: { 'x-test-principal': 'guest' } })
  assert.equal(guest.response.status, 403)
  assert.equal(guest.json.error.code, 'principal_forbidden')
  assert.equal(fs.existsSync(file), false)

  const evil = await call(base, `${SETTINGS_API_PREFIX}/api/settings`, { method: 'POST', body: { settings: { enabled: true } }, headers: { Origin: 'http://evil.example' } })
  assert.equal(evil.response.status, 403)
  assert.equal(evil.json.error.code, 'origin_forbidden')
  const cross = await call(base, `${SETTINGS_API_PREFIX}/api/settings`, { method: 'POST', body: { settings: { enabled: true } }, headers: { 'Sec-Fetch-Site': 'cross-site' } })
  assert.equal(cross.response.status, 403)
  const noJson = await call(base, `${SETTINGS_API_PREFIX}/api/settings`, { method: 'POST', body: { settings: { enabled: true } }, headers: { 'Content-Type': 'text/plain' } })
  assert.equal(noJson.response.status, 415)
  const malformed = await call(base, `${SETTINGS_API_PREFIX}/api/settings`, { method: 'POST', body: '{broken' })
  assert.equal(malformed.response.status, 400)
  assert.equal(malformed.json.error.code, 'invalid_json')
  const big = await call(base, `${SETTINGS_API_PREFIX}/api/settings`, { method: 'POST', body: JSON.stringify({ settings: {}, padding: 'x'.repeat(70000) }) })
  assert.equal(big.response.status, 413)
  assert.equal(fs.existsSync(file), false)
  const wrong = await call(base, `${SETTINGS_API_PREFIX}/api/settings`, { method: 'DELETE' })
  assert.equal(wrong.response.status, 405)
  const nope = await call(base, `${SETTINGS_API_PREFIX}/api/nope`)
  assert.equal(nope.response.status, 404)
  const outside = await call(base, '/api/settings')
  assert.equal(outside.response.status, 404)
  assert.equal(errors.length, 0)
  assert.equal(center.settingsStore, undefined)
})

test('HTTP settings and workspace endpoints round-trip configuration and classify errors', async (t) => {
  const { base, file, workspaces, errors } = await apiFixture(t)
  const save = await call(base, `${SETTINGS_API_PREFIX}/api/settings`, { method: 'POST', body: { settings: { enabled: true, statusEnabled: true, historyEnabled: true } } })
  assert.equal(save.response.status, 200)
  assert.equal(save.json.ok, true)
  assert.equal(save.json.runtime.enabled, true)
  assert.equal(save.json.status, 'saved')
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).settings.enabled, true)

  const listed = await call(base, `${SETTINGS_API_PREFIX}/api/workspaces`)
  assert.equal(listed.response.status, 200)
  assert.deepEqual(listed.json.workspaces.map((item) => item.workspaceId), ['ws-a', 'ws-b'])
  const select = await call(base, `${SETTINGS_API_PREFIX}/api/workspaces/select`, { method: 'POST', body: { workspaceId: 'ws-b' } })
  assert.equal(select.response.status, 200)
  assert.equal(select.json.settings.defaultWorkspaceId, 'ws-b')
  const missing = await call(base, `${SETTINGS_API_PREFIX}/api/workspaces/select`, { method: 'POST', body: { workspaceId: 'nope' } })
  assert.equal(missing.response.status, 404)
  assert.equal(missing.json.error.code, 'workspace_not_found')
  const invalidSelect = await call(base, `${SETTINGS_API_PREFIX}/api/workspaces/select`, { method: 'POST', body: { workspaceId: 123 } })
  assert.equal(invalidSelect.response.status, 400)
  const created = await call(base, `${SETTINGS_API_PREFIX}/api/workspaces/new`, { method: 'POST', body: { name: 'api-created', parentDirectory: null } })
  assert.equal(created.response.status, 200)
  assert.equal(created.json.settings.defaultWorkspacePath, path.resolve('C:/projects/api-created'))
  assert.equal(created.json.registration.action, 'created')
  const reused = await call(base, `${SETTINGS_API_PREFIX}/api/workspaces/existing`, { method: 'POST', body: { path: 'C:/projects/a' } })
  assert.equal(reused.response.status, 200)
  assert.equal(reused.json.settings.defaultWorkspaceId, 'ws-a')
  workspaces.failNext = true
  const fail = await call(base, `${SETTINGS_API_PREFIX}/api/workspaces/new`, { method: 'POST', body: { name: 'api-fail' } })
  assert.equal(fail.response.status, 500)
  assert.equal(fail.json.error.code, 'registration_failed')
  assert.equal(errors.length, 1)
})

test('expectedRevision rejects a stale settings write with HTTP 409 and never overwrites newer values', async (t) => {
  const { base, file } = await apiFixture(t)
  const first = await call(base, `${SETTINGS_API_PREFIX}/api/settings`, {
    method: 'POST',
    body: { settings: { enabled: true, statusEnabled: true }, expectedRevision: 0 },
  })
  assert.equal(first.response.status, 200)
  assert.equal(first.json.revision, 1)
  const storedAfterFirst = fs.readFileSync(file, 'utf8')

  const stale = await call(base, `${SETTINGS_API_PREFIX}/api/settings`, {
    method: 'POST',
    body: { settings: { enabled: false, statusEnabled: false }, expectedRevision: 0 },
  })
  assert.equal(stale.response.status, 409)
  assert.equal(stale.json.error.code, 'settings_conflict')
  assert.equal(fs.readFileSync(file, 'utf8'), storedAfterFirst)
  assert.equal(JSON.parse(storedAfterFirst).settings.enabled, true)

  const malformed = await call(base, `${SETTINGS_API_PREFIX}/api/settings`, {
    method: 'POST',
    body: { settings: { enabled: false }, expectedRevision: '0' },
  })
  assert.equal(malformed.response.status, 400)
  assert.equal(malformed.json.error.code, 'invalid_expected_revision')
  assert.equal(fs.readFileSync(file, 'utf8'), storedAfterFirst)

  const current = await call(base, `${SETTINGS_API_PREFIX}/api/settings`, {
    method: 'POST',
    body: { settings: { createEnabled: true }, expectedRevision: 1 },
  })
  assert.equal(current.response.status, 200)
  assert.equal(current.json.revision, 2)
  assert.equal(current.json.settings.enabled, true)
  assert.equal(current.json.settings.createEnabled, true)
})

test('HTTP execution-options catalog is read-only, same-origin and stays separate from DSH native settings', async (t) => {
  const { base, center, errors, file } = await apiFixture(t)
  const catalogs = {
    agentPresets: { available: true, default: 'standard', items: [{ id: 'standard', name: 'Standard', isDefault: true }] },
    models: { available: true, default: { provider: 'deepseek-account', model: 'deepseek-flash' }, providers: [{ provider: 'deepseek-account', name: 'DeepSeek', models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash' }] }] },
    permissionModes: { available: true, default: 'workspace-write', items: [{ id: 'workspace-write', name: 'Workspace write', isDefault: true }] },
  }
  center.service._executionOptionsCatalog = async () => catalogs
  const listed = await call(base, `${SETTINGS_API_PREFIX}/api/execution-options`)
  assert.equal(listed.response.status, 200)
  assert.equal(listed.json.ok, true)
  assert.deepEqual({ ...listed.json, ok: undefined }, { ...catalogs, ok: undefined })
  assert.match(listed.response.headers.get('cache-control'), /^no-store\b/)
  assert.equal(listed.response.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(fs.existsSync(file), false)

  const wrong = await call(base, `${SETTINGS_API_PREFIX}/api/execution-options`, { method: 'POST', body: {} })
  assert.equal(wrong.response.status, 405)
  const guest = await call(base, `${SETTINGS_API_PREFIX}/api/execution-options`, { headers: { 'x-test-principal': 'guest' } })
  assert.equal(guest.response.status, 403)
  assert.equal(guest.json.error.code, 'principal_forbidden')
  const evil = await call(base, `${SETTINGS_API_PREFIX}/api/execution-options`, { headers: { Origin: 'http://evil.example' } })
  assert.equal(evil.response.status, 403)
  assert.equal(evil.json.error.code, 'origin_forbidden')
  assert.equal(errors.length, 0)
  // Reading the plugin route does not save any settings or write any file.
  assert.equal(center.service.updates.length, 0)
  assert.equal(fs.existsSync(file), false)
})

test('cache-cleanup API is read-only until an owner-confirmed digest is posted and maps fail-closed errors', async (t) => {
  const { base, center, service, errors } = await apiFixture(t)
  let previewCalls = 0
  const applications = []
  const preview = {
    schema: 'muse-dsh-bridge.cache-cleanup.preview/v1',
    generatedAt: '2026-12-29T12:00:00.000Z',
    planDigest: 'a'.repeat(64),
    counts: { totalFiles: 3, bytes: 123, outboxResults: 1, canonicalResults: 1, terminalRecords: 1 },
    byStatus: { done: 1, failed: 0, cancelled: 0 },
    protected: { inboxFiles: 0, inFlightRecords: 0, unreadableRecords: 0, inputArtifacts: 0, archivedInputFiles: 0 },
  }
  const outcome = {
    schema: 'muse-dsh-bridge.cache-cleanup.result/v1',
    cleanedAt: '2026-12-29T12:01:00.000Z',
    planDigest: preview.planDigest,
    deleted: { totalFiles: 3, bytes: 123, outboxResults: 1, canonicalResults: 1, terminalRecords: 1 },
    failures: [],
    complete: true,
  }
  service.cacheCleanupPreview = () => {
    previewCalls += 1
    return preview
  }
  service.applyCacheCleanup = (input) => {
    applications.push(input)
    return outcome
  }

  const read = await call(base, `${SETTINGS_API_PREFIX}/api/cache-cleanup/preview`)
  assert.equal(read.response.status, 200)
  assert.equal(read.json.ok, true)
  assert.deepEqual(read.json.counts, preview.counts)
  assert.match(read.response.headers.get('cache-control'), /^no-store\b/)
  assert.equal(read.response.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(previewCalls, 1)
  assert.equal(applications.length, 0)
  assert.equal(fs.existsSync(center.store.filePath), false)

  const guest = await call(base, `${SETTINGS_API_PREFIX}/api/cache-cleanup/preview`, { headers: { 'x-test-principal': 'guest' } })
  assert.equal(guest.response.status, 403)
  assert.equal(guest.json.error.code, 'principal_forbidden')
  assert.equal(previewCalls, 1)
  const crossSite = await call(base, `${SETTINGS_API_PREFIX}/api/cache-cleanup/apply`, {
    method: 'POST',
    body: { confirm: true, expectedPlanDigest: preview.planDigest },
    headers: { Origin: 'http://evil.example' },
  })
  assert.equal(crossSite.response.status, 403)
  assert.equal(crossSite.json.error.code, 'origin_forbidden')
  assert.equal(applications.length, 0)
  const getApply = await call(base, `${SETTINGS_API_PREFIX}/api/cache-cleanup/apply`)
  assert.equal(getApply.response.status, 405)
  assert.equal(applications.length, 0)

  const noConfirm = await call(base, `${SETTINGS_API_PREFIX}/api/cache-cleanup/apply`, {
    method: 'POST',
    body: { confirm: 'true', expectedPlanDigest: preview.planDigest },
  })
  assert.equal(noConfirm.response.status, 400)
  assert.equal(noConfirm.json.error.code, 'cache_confirmation_required')
  const noDigest = await call(base, `${SETTINGS_API_PREFIX}/api/cache-cleanup/apply`, {
    method: 'POST',
    body: { confirm: true, expectedPlanDigest: 'not-a-digest' },
  })
  assert.equal(noDigest.response.status, 400)
  assert.equal(noDigest.json.error.code, 'invalid_cache_cleanup_request')
  assert.equal(applications.length, 0)

  const applied = await call(base, `${SETTINGS_API_PREFIX}/api/cache-cleanup/apply`, {
    method: 'POST',
    body: { confirm: true, expectedPlanDigest: preview.planDigest },
  })
  assert.equal(applied.response.status, 200)
  assert.equal(applied.json.ok, true)
  assert.deepEqual(applied.json.deleted, outcome.deleted)
  assert.equal(applied.json.complete, true)
  assert.deepEqual(applications, [{ confirm: true, expectedPlanDigest: preview.planDigest }])
  assert.equal(fs.existsSync(center.store.filePath), false)

  service.cacheCleanupPreview = () => { throw new CacheCleanupError('cache_plan_changed', 'stale') }
  const changedRead = await call(base, `${SETTINGS_API_PREFIX}/api/cache-cleanup/preview`)
  assert.equal(changedRead.response.status, 409)
  assert.equal(changedRead.json.error.code, 'cache_plan_changed')
  service.cacheCleanupPreview = () => { throw new CacheCleanupError('cache_inbox_unreadable', 'inbox unavailable') }
  const unreadable = await call(base, `${SETTINGS_API_PREFIX}/api/cache-cleanup/preview`)
  assert.equal(unreadable.response.status, 503)
  assert.equal(unreadable.json.error.code, 'cache_inbox_unreadable')
  // 409 is a normal conflict response; only the 503 inbox read failure is reported to onError.
  assert.deepEqual(errors.map((error) => error.code), ['cache_inbox_unreadable'])
})

test('cache-cleanup API reports an unavailable service without pretending a preview exists', async (t) => {
  const { base, errors } = await apiFixture(t)
  const unavailable = await call(base, `${SETTINGS_API_PREFIX}/api/cache-cleanup/preview`)
  assert.equal(unavailable.response.status, 503)
  assert.equal(unavailable.json.ok, false)
  assert.equal(unavailable.json.error.code, 'cache_cleanup_unavailable')
  const apply = await call(base, `${SETTINGS_API_PREFIX}/api/cache-cleanup/apply`, {
    method: 'POST',
    body: { confirm: true, expectedPlanDigest: 'a'.repeat(64) },
  })
  assert.equal(apply.response.status, 503)
  assert.equal(apply.json.error.code, 'cache_cleanup_unavailable')
  assert.deepEqual(errors.map((error) => error.code), ['cache_cleanup_unavailable', 'cache_cleanup_unavailable'])
})
