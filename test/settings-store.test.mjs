import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  SAFE_DEFAULT_SETTINGS,
  SETTINGS_SCHEMA,
  SettingsError,
  SettingsStore,
  defaultSettingsFor,
  normalizeSettings,
} from '../lib/settings-store.js'

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-settings-store-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function valid(root) {
  return {
    enabled: true,
    mailboxRoot: root,
    defaultWorkspaceId: 'workspace-1',
    defaultWorkspacePath: 'C:/synthetic/project',
    statusEnabled: true,
    createEnabled: true,
    followupEnabled: false,
    cancelEnabled: true,
    historyEnabled: true,
    answerSummaryMaxChars: 200,
    approvalForwardEnabled: false,
    approvalTimeoutMs: 600000,
    questionForwardEnabled: true,
    questionTimeoutMs: 8000,
  }
}

test('missing settings enable only heartbeat and zero-token status, without creating a file or directories', (t) => {
  const dir = scratch(t)
  const file = path.join(dir, 'nested', 'settings.json')
  const store = new SettingsStore({ filePath: file, baseConfig: { mailboxRoot: path.join(dir, 'configured-root') } })
  const loaded = store.load()
  assert.equal(loaded.status, 'missing')
  assert.equal(loaded.revision, 0)
  assert.equal(loaded.updatedAt, null)
  assert.equal(loaded.error, null)
  assert.equal(loaded.settings.enabled, true)
  assert.equal(loaded.settings.statusEnabled, true)
  for (const key of ['createEnabled', 'followupEnabled', 'cancelEnabled', 'historyEnabled', 'approvalForwardEnabled', 'questionForwardEnabled']) {
    assert.equal(loaded.settings[key], false, key)
  }
  assert.equal(loaded.settings.defaultWorkspaceId, null)
  assert.equal(loaded.settings.defaultWorkspacePath, null)
  assert.equal(loaded.settings.mailboxRoot, path.resolve(dir, 'configured-root'))
  assert.equal(fs.existsSync(file), false)
  assert.equal(fs.existsSync(path.dirname(file)), false)
  assert.equal(SAFE_DEFAULT_SETTINGS.enabled, true)
  assert.equal(SAFE_DEFAULT_SETTINGS.statusEnabled, true)
})

test('normalizeSettings accepts the complete schema, canonicalizes paths and ignores unknown keys', (t) => {
  const dir = scratch(t)
  const input = {
    ...valid(dir), mailboxRoot: ` ${dir}${path.sep} `, defaultWorkspacePath: 'C:/synthetic/../synthetic/project',
    taskDefaultAgentPreset: ' chat ', taskDefaultPermissionMode: ' read-only ',
    taskDefaultModel: { provider: 'deepseek-account', model: 'deepseek-pro', reasoningEffort: ' high ' },
    defaultAgentPreset: 'chat', turnTimeoutMs: 1, tokenSoftLimit: 1, tokenTimeGuardMs: 1, tokenOutputCharGuard: 1,
    ignored: 'not persisted',
  }
  const normalized = normalizeSettings(input)
  assert.equal(normalized.mailboxRoot, path.resolve(dir))
  assert.equal(normalized.defaultWorkspacePath, path.resolve('C:/synthetic/project'))
  assert.equal('ignored' in normalized, false)
  for (const removed of ['defaultAgentPreset', 'turnTimeoutMs', 'tokenSoftLimit', 'tokenTimeGuardMs', 'tokenOutputCharGuard']) {
    assert.equal(removed in normalized, false, removed)
  }
  assert.equal(normalized.hideArchivedSessions, true)
  assert.deepEqual(Object.keys(normalized), Object.keys(SAFE_DEFAULT_SETTINGS))
  assert.equal(normalized.questionTimeoutMs, 8000)
  assert.equal(normalized.taskDefaultAgentPreset, 'chat')
  assert.equal(normalized.taskDefaultPermissionMode, 'read-only')
  assert.deepEqual(normalized.taskDefaultModel, { provider: 'deepseek-account', model: 'deepseek-pro', reasoningEffort: 'high' })
  assert.equal(SAFE_DEFAULT_SETTINGS.taskDefaultAgentPreset, null)
  assert.equal(SAFE_DEFAULT_SETTINGS.taskDefaultPermissionMode, null)
  assert.equal(SAFE_DEFAULT_SETTINGS.taskDefaultModel, null)
  assert.equal(normalizeSettings(valid(dir)).taskDefaultAgentPreset, null)
})

test('normalizeSettings rejects bad types, ranges, relative paths and half a default workspace', (t) => {
  const dir = scratch(t)
  const base = valid(dir)
  const cases = [
    ['not object', null],
    ['enabled non-bool', { ...base, enabled: 'yes' }],
    ['relative mailbox', { ...base, mailboxRoot: 'relative\\mailbox' }],
    ['nul mailbox', { ...base, mailboxRoot: `${dir}\u0000x` }],
    ['id without path', { ...base, defaultWorkspacePath: null }],
    ['path without id', { ...base, defaultWorkspaceId: null }],
    ['relative default', { ...base, defaultWorkspacePath: 'relative/project' }],
    ['empty id', { ...base, defaultWorkspaceId: '   ' }],
    ['hide archived non-bool', { ...base, hideArchivedSessions: 'yes' }],
    ['answer too small', { ...base, answerSummaryMaxChars: 15 }],
    ['question timeout zero', { ...base, questionTimeoutMs: 0 }],
    ['preset control char', { ...base, taskDefaultAgentPreset: 'chat\n' }],
    ['permission empty', { ...base, taskDefaultPermissionMode: '   ' }],
    ['model wrong type', { ...base, taskDefaultModel: 'deepseek-account/deepseek-flash' }],
    ['model missing provider', { ...base, taskDefaultModel: { model: 'deepseek-flash' } }],
    ['model extra secret field', { ...base, taskDefaultModel: { provider: 'deepseek-account', model: 'deepseek-flash', apiKey: 'no' } }],
    ['model bad effort', { ...base, taskDefaultModel: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: '' } }],
  ]
  for (const [label, input] of cases) {
    assert.throws(() => normalizeSettings(input), (error) => error instanceof SettingsError && error.message.length > 0, label)
  }
  assert.equal(defaultSettingsFor({ mailboxRoot: dir, turnTimeoutMs: 777, answerSummaryMaxChars: 88 }).mailboxRoot, path.resolve(dir))
  assert.equal('turnTimeoutMs' in defaultSettingsFor({ mailboxRoot: dir, turnTimeoutMs: 777 }), false)
})

test('save persists an atomic versioned document and reload yields the same settings', (t) => {
  const dir = scratch(t)
  const file = path.join(dir, 'profile', 'settings.json')
  let now = Date.parse('2026-12-28T04:00:00.000Z')
  const store = new SettingsStore({ filePath: file, now: () => now })
  assert.equal(store.load().status, 'missing')
  const saved = store.save(valid(dir))
  assert.equal(saved.status, 'saved')
  assert.equal(saved.revision, 1)
  assert.equal(saved.updatedAt, '2026-12-28T04:00:00.000Z')
  assert.equal(saved.error, null)
  assert.equal(saved.settings.enabled, true)
  const disk = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(disk.schema, SETTINGS_SCHEMA)
  assert.equal(disk.revision, 1)
  assert.deepEqual(disk.settings, saved.settings)
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['settings.json'])
  now += 1000
  const second = store.save({ ...saved.settings, followupEnabled: true })
  assert.equal(second.revision, 2)
  const reloaded = new SettingsStore({ filePath: file }).load()
  assert.equal(reloaded.status, 'valid')
  assert.equal(reloaded.revision, 2)
  assert.equal(reloaded.settings.followupEnabled, true)
  assert.deepEqual(reloaded.settings, second.settings)
})

test('invalid files stay byte-for-byte intact on load; an explicit save backs them up first', (t) => {
  const dir = scratch(t)
  const file = path.join(dir, 'settings.json')
  const badText = '{"schema":"muse-dsh-bridge.settings/v1","revision":3,"updatedAt":null,"settings":{"enabled":true}}\n'
  fs.writeFileSync(file, badText, 'utf8')
  const store = new SettingsStore({ filePath: file, now: () => Date.parse('2026-12-28T05:00:00.000Z') })
  const loaded = store.load()
  assert.equal(loaded.status, 'invalid')
  assert.equal(loaded.revision, 0)
  assert.equal(loaded.settings.enabled, true)
  assert.equal(loaded.settings.statusEnabled, true)
  assert.equal(loaded.settings.createEnabled, false)
  assert.equal(loaded.settings.approvalForwardEnabled, false)
  assert.match(loaded.error, /必须是布尔值/)
  assert.equal(fs.readFileSync(file, 'utf8'), badText)

  const saved = store.save(valid(dir))
  assert.equal(saved.status, 'saved')
  assert.equal(saved.revision, 1)
  const backups = fs.readdirSync(dir).filter((name) => /^settings\.json\.invalid-.*\.bak$/.test(name))
  assert.equal(backups.length, 1)
  assert.equal(fs.readFileSync(path.join(dir, backups[0]), 'utf8'), badText)
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).settings.enabled, true)
})

test('JSON corruption and wrong schema also fail safe without modifying the file', (t) => {
  const dir = scratch(t)
  for (const [index, text] of ['{broken', JSON.stringify({ schema: 'other/v1', revision: 1, updatedAt: null, settings: valid(dir) })].entries()) {
    const file = path.join(dir, `case-${index}.json`)
    fs.writeFileSync(file, text)
    const loaded = new SettingsStore({ filePath: file }).load()
    assert.equal(loaded.status, 'invalid')
    assert.equal(loaded.settings.enabled, true)
    assert.equal(loaded.settings.statusEnabled, true)
    assert.equal(loaded.settings.createEnabled, false)
    assert.equal(loaded.settings.approvalForwardEnabled, false)
    assert.equal(fs.readFileSync(file, 'utf8'), text)
  }
})
