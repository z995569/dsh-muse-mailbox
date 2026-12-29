import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import {
  CACHE_CLEANUP_SCHEMA,
  CacheCleanupError,
  buildCacheCleanupPlan,
  removeCacheCleanupPlan,
} from '../lib/cache-cleanup.js'
import { MailboxService } from '../lib/mailbox-service.js'
import { FakeSessionController } from './helpers/fake-session-controller.mjs'
import { testSettings } from './helpers/test-settings.mjs'

const at = '2026-12-29T12:00:00.000Z'
const resultSchema = 'muse-dsh-bridge.result/v1'
const claimSchema = 'muse-dsh-bridge.claim/v1'
const previewSchema = 'muse-dsh-bridge.cache-cleanup.preview/v1'

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-cache-cleanup-'))
  const dirs = {
    inbox: path.join(root, 'inbox'),
    outbox: path.join(root, 'outbox'),
    state: path.join(root, 'state'),
    records: path.join(root, 'state', 'records'),
    results: path.join(root, 'state', 'results'),
    archive: path.join(root, 'state', 'archive'),
    pendingInput: path.join(root, 'state', 'pending-input'),
    inputReplies: path.join(root, 'state', 'input-replies'),
    inputHistory: path.join(root, 'state', 'input-history'),
  }
  for (const dir of [dirs.inbox, dirs.outbox, dirs.state, dirs.records, dirs.results, dirs.archive, dirs.pendingInput, dirs.inputReplies, dirs.inputHistory]) {
    fs.mkdirSync(dir, { recursive: true })
  }
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return { root, dirs }
}

function keyFor(id) {
  return `task-${createHash('sha256').update(`task-id\0${id}`).digest('hex')}`
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

function resultObject(id, status = 'done') {
  return {
    schema: resultSchema,
    plugin: 'muse-dsh-bridge',
    version: 'test',
    taskId: id,
    type: 'status',
    status,
    answerSummary: '',
    usage: { status: 'not_applicable' },
    error: null,
    details: {},
    completedAt: at,
  }
}

function recordObject(id, status, overrides = {}) {
  return {
    schema: claimSchema,
    recordKey: keyFor(id),
    taskId: id,
    type: 'status',
    taskCreatedAt: at,
    resultFile: `${id}.result.json`,
    state: 'terminal',
    phase: 'terminal',
    claimedAt: at,
    resultStatus: status,
    completedAt: at,
    ...overrides,
  }
}

function seedGroup(dirs, id, status = 'done', { canonical = true, outbox = true, record = true, recordOverrides = {}, resultOverrides = {} } = {}) {
  const paths = {
    record: path.join(dirs.records, `${keyFor(id)}.json`),
    canonical: path.join(dirs.results, `${id}.result.json`),
    outbox: path.join(dirs.outbox, `${id}.result.json`),
  }
  if (record) writeJson(paths.record, recordObject(id, status, recordOverrides))
  const result = { ...resultObject(id, status), ...resultOverrides }
  if (canonical) writeJson(paths.canonical, result)
  if (outbox) writeJson(paths.outbox, result)
  return paths
}

function plainFiles(dir) {
  try {
    return fs.readdirSync(dir).sort()
  } catch {
    return []
  }
}

test('preview selects complete terminal task groups plus safe orphan result copies and leaves protected inputs alone', (t) => {
  const { root, dirs } = fixture(t)
  const done = seedGroup(dirs, 'done-1', 'done')
  const failed = seedGroup(dirs, 'failed-1', 'failed')
  const cancelled = seedGroup(dirs, 'cancelled-1', 'cancelled')
  const inFlight = seedGroup(dirs, 'inflight-1', 'done', {
    recordOverrides: { state: 'in-flight', phase: 'running', resultStatus: null },
  })
  const reserved = seedGroup(dirs, 'reserved-1', 'done')
  writeJson(path.join(dirs.results, 'orphan-canonical.result.json'), resultObject('orphan-canonical', 'done'))
  writeJson(path.join(dirs.outbox, 'orphan-outbox.result.json'), resultObject('orphan-outbox', 'failed'))
  writeJson(path.join(dirs.inbox, 'pending.json'), { opaque: 'caller-owned' })
  writeJson(path.join(dirs.pendingInput, 'pending.json'), { opaque: 'approval' })
  writeJson(path.join(dirs.inputReplies, 'reply.json'), { opaque: 'reply' })
  writeJson(path.join(dirs.inputHistory, 'history.json'), { opaque: 'history' })
  writeJson(path.join(dirs.archive, 'archived.json'), { opaque: 'archive' })

  const plan = buildCacheCleanupPlan({
    dirs,
    reservedKeys: new Set([keyFor('reserved-1')]),
    now: () => Date.parse(at),
  })
  assert.equal(plan.preview.schema, previewSchema)
  assert.equal(plan.preview.generatedAt, at)
  assert.deepEqual(plan.preview.counts, {
    totalFiles: 11,
    bytes: plan.entries.reduce((sum, entry) => sum + entry.size, 0),
    outboxResults: 4,
    canonicalResults: 4,
    terminalRecords: 3,
  })
  assert.deepEqual(plan.preview.byStatus, { done: 1, failed: 2, cancelled: 1 })
  assert.deepEqual(plan.preview.protected, {
    inboxFiles: 1,
    inFlightRecords: 1,
    unreadableRecords: 0,
    reservedTerminalRecords: 1,
    inconsistentTerminalRecords: 0,
    inputArtifacts: 3,
    archivedInputFiles: 1,
  })
  assert.deepEqual([...plan.candidateRecordFiles].sort(), [path.basename(failed.record), path.basename(cancelled.record), path.basename(done.record)].sort())
  assert.deepEqual(plan.entries.map((entry) => entry.kind).slice(-3), ['terminalRecord', 'terminalRecord', 'terminalRecord'])
  assert.equal(JSON.stringify(plan.preview).includes('done-1'), false)
  assert.equal(JSON.stringify(plan.preview).includes('pending.json'), false)

  const outcome = removeCacheCleanupPlan(plan.entries)
  assert.deepEqual(outcome.failures, [])
  assert.deepEqual(outcome.deleted, {
    totalFiles: 11,
    bytes: plan.preview.counts.bytes,
    outboxResults: 4,
    canonicalResults: 4,
    terminalRecords: 3,
  })
  for (const target of [done, failed, cancelled]) for (const file of Object.values(target)) assert.equal(fs.existsSync(file), false)
  for (const file of Object.values(reserved)) assert.equal(fs.existsSync(file), true)
  for (const file of Object.values(inFlight)) assert.equal(fs.existsSync(file), true)
  assert.equal(fs.existsSync(path.join(dirs.results, 'orphan-canonical.result.json')), false)
  assert.equal(fs.existsSync(path.join(dirs.outbox, 'orphan-outbox.result.json')), false)
  for (const file of [
    path.join(dirs.inbox, 'pending.json'),
    path.join(dirs.pendingInput, 'pending.json'),
    path.join(dirs.inputReplies, 'reply.json'),
    path.join(dirs.inputHistory, 'history.json'),
    path.join(dirs.archive, 'archived.json'),
  ]) assert.equal(fs.existsSync(file), true)
})

test('a terminal record is released only with matching valid terminal result evidence', (t) => {
  const { dirs } = fixture(t)
  const good = seedGroup(dirs, 'good-1', 'done')
  const canonicalOnly = seedGroup(dirs, 'canonical-only-1', 'done', { outbox: false })
  const missing = seedGroup(dirs, 'missing-result-1', 'done', { canonical: false, outbox: false })
  const invalidCanonical = seedGroup(dirs, 'invalid-canonical-1', 'done')
  fs.writeFileSync(invalidCanonical.canonical, '{not-json', 'utf8')
  const mismatchedOutbox = seedGroup(dirs, 'mismatched-outbox-1', 'done')
  const mismatched = JSON.parse(fs.readFileSync(mismatchedOutbox.outbox, 'utf8'))
  mismatched.status = 'failed'
  writeJson(mismatchedOutbox.outbox, mismatched)
  const invalidOutbox = seedGroup(dirs, 'invalid-outbox-1', 'done')
  writeJson(invalidOutbox.outbox, { ...resultObject('invalid-outbox-1', 'done'), status: 'unknown' })
  const wrongIdentity = seedGroup(dirs, 'wrong-identity-1', 'done', {
    resultOverrides: { taskId: 'a-different-task' },
  })

  const plan = buildCacheCleanupPlan({ dirs })
  assert.equal(plan.preview.counts.totalFiles, 5)
  assert.deepEqual(plan.preview.counts, {
    totalFiles: 5,
    bytes: plan.entries.reduce((sum, entry) => sum + entry.size, 0),
    outboxResults: 1,
    canonicalResults: 2,
    terminalRecords: 2,
  })
  assert.deepEqual(plan.preview.byStatus, { done: 1, failed: 0, cancelled: 0 })
  assert.equal(plan.preview.protected.inconsistentTerminalRecords, 5)
  assert.deepEqual([...plan.candidateRecordFiles].sort(), [
    path.basename(canonicalOnly.record),
    path.basename(good.record),
  ].sort())
  for (const protectedPath of [
    missing.record,
    invalidCanonical.record,
    invalidCanonical.canonical,
    invalidCanonical.outbox,
    mismatchedOutbox.record,
    mismatchedOutbox.canonical,
    mismatchedOutbox.outbox,
    invalidOutbox.record,
    invalidOutbox.outbox,
    wrongIdentity.record,
    wrongIdentity.canonical,
    wrongIdentity.outbox,
  ]) assert.equal(plan.entries.some((entry) => entry.path === protectedPath), false)
  const outcome = removeCacheCleanupPlan(plan.entries)
  assert.equal(outcome.deleted.totalFiles, 5)
  assert.equal(fs.existsSync(canonicalOnly.outbox), false)
  for (const protectedPath of [missing.record, invalidCanonical.record, invalidCanonical.canonical, invalidCanonical.outbox, mismatchedOutbox.record, mismatchedOutbox.canonical, mismatchedOutbox.outbox, invalidOutbox.record, invalidOutbox.outbox, wrongIdentity.record, wrongIdentity.canonical, wrongIdentity.outbox]) {
    assert.equal(fs.existsSync(protectedPath), true)
  }
})

test('an unreadable record fails closed and suppresses all cleanup even when other records are valid', (t) => {
  const { dirs } = fixture(t)
  const good = seedGroup(dirs, 'good-1', 'done')
  const orphanCanonical = path.join(dirs.results, 'orphan.result.json')
  const orphanOutbox = path.join(dirs.outbox, 'orphan.result.json')
  writeJson(orphanCanonical, resultObject('orphan', 'done'))
  writeJson(orphanOutbox, resultObject('orphan', 'done'))
  fs.writeFileSync(path.join(dirs.records, 'broken.json'), '{not-json', 'utf8')

  const plan = buildCacheCleanupPlan({ dirs })
  assert.equal(plan.entries.length, 0)
  assert.deepEqual(plan.preview.counts, { totalFiles: 0, bytes: 0, outboxResults: 0, canonicalResults: 0, terminalRecords: 0 })
  assert.equal(plan.preview.protected.unreadableRecords, 1)
  assert.equal(plan.candidateRecordFiles.size, 0)
  for (const file of [...Object.values(good), orphanCanonical, orphanOutbox]) assert.equal(fs.existsSync(file), true)
})

test('conflicting records and pending result filenames keep every claimed copy out of the plan', (t) => {
  const { dirs } = fixture(t)
  const good = seedGroup(dirs, 'good-1', 'done')
  const sharedResultFile = 'shared.result.json'
  const a = path.join(dirs.records, `task-${'a'.repeat(64)}.json`)
  const b = path.join(dirs.records, `task-${'b'.repeat(64)}.json`)
  const sharedCanonical = path.join(dirs.results, sharedResultFile)
  const sharedOutbox = path.join(dirs.outbox, sharedResultFile)
  writeJson(a, recordObject('shared-a', 'done', { recordKey: `task-${'a'.repeat(64)}`, resultFile: sharedResultFile }))
  writeJson(b, recordObject('shared-b', 'done', { recordKey: `task-${'b'.repeat(64)}`, resultFile: sharedResultFile }))
  writeJson(sharedCanonical, resultObject('shared-a', 'done'))
  writeJson(sharedOutbox, resultObject('shared-a', 'done'))

  const pendingName = 'claimed-by-running.result.json'
  const runningKey = keyFor('running-1')
  const runningRecord = path.join(dirs.records, `${runningKey}.json`)
  const runningCanonical = path.join(dirs.results, pendingName)
  const runningOutbox = path.join(dirs.outbox, pendingName)
  writeJson(runningRecord, recordObject('running-1', null, { state: 'in-flight', resultStatus: null, resultFile: pendingName }))
  writeJson(runningCanonical, resultObject('running-1', 'done'))
  writeJson(runningOutbox, resultObject('running-1', 'done'))

  const reservedName = 'reserved-orphan.result.json'
  const reservedCanonical = path.join(dirs.results, reservedName)
  const reservedOutbox = path.join(dirs.outbox, reservedName)
  writeJson(reservedCanonical, resultObject('reserved-orphan', 'done'))
  writeJson(reservedOutbox, resultObject('reserved-orphan', 'done'))

  const plan = buildCacheCleanupPlan({ dirs, reservedResultFiles: new Set([reservedName]) })
  assert.equal(plan.preview.protected.inconsistentTerminalRecords, 2)
  assert.equal(plan.preview.protected.inFlightRecords, 1)
  assert.equal(plan.preview.protected.unreadableRecords, 0)
  assert.equal(plan.preview.counts.totalFiles, 3)
  assert.deepEqual([...plan.candidateRecordFiles], [path.basename(good.record)])
  for (const file of [sharedCanonical, sharedOutbox, runningRecord, runningCanonical, runningOutbox, reservedCanonical, reservedOutbox]) {
    assert.equal(plan.entries.some((entry) => entry.path === file), false)
  }
})

test('a pinned deletion refuses a changed file and reports it without deleting that file', (t) => {
  const { dirs } = fixture(t)
  const good = seedGroup(dirs, 'good-1', 'done')
  const plan = buildCacheCleanupPlan({ dirs })
  assert.equal(plan.preview.counts.totalFiles, 3)
  fs.appendFileSync(good.canonical, ' ', 'utf8')
  const outcome = removeCacheCleanupPlan(plan.entries)
  assert.equal(outcome.deleted.totalFiles, 0)
  assert.deepEqual(outcome.failures.map((item) => [item.kind, item.code]), [['canonicalResult', 'CACHE_PLAN_CHANGED']])
  for (const file of Object.values(good)) assert.equal(fs.existsSync(file), true)
})

function makeService(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-cache-service-'))
  const fake = new FakeSessionController()
  const service = new MailboxService({
    sessionController: fake,
    config: { mailboxRoot: root, pollIntervalMs: 5, heartbeatIntervalMs: 20, defaultCwd: path.join(root, 'workspace') },
    settings: testSettings(root),
  })
  service._ensureLayout()
  t.after(async () => {
    await service.stop()
    fs.rmSync(root, { recursive: true, force: true })
  })
  return { root, dirs: service.dirs, service }
}

test('MailboxService previews without deleting, requires exact confirmation, and cleans only after a fresh pinned plan', (t) => {
  const { dirs, service } = makeService(t)
  const clean = seedGroup(dirs, 'clean-1', 'done')
  const reserved = seedGroup(dirs, 'reserved-1', 'cancelled')
  const pendingPath = path.join(dirs.inbox, 'pending.json')
  writeJson(pendingPath, { taskId: 'reserved-1', type: 'status', createdAt: at, params: {} })
  const beforeAudit = fs.existsSync(dirs.audit) ? fs.readFileSync(dirs.audit, 'utf8') : ''
  const beforeFiles = plainFiles(dirs.records).concat(plainFiles(dirs.results), plainFiles(dirs.outbox), plainFiles(dirs.inbox))

  const first = service.cacheCleanupPreview()
  assert.equal(first.schema, previewSchema)
  assert.deepEqual(first.counts, { totalFiles: 3, bytes: first.counts.bytes, outboxResults: 1, canonicalResults: 1, terminalRecords: 1 })
  assert.equal(first.protected.reservedTerminalRecords, 1)
  assert.equal(JSON.stringify(first).includes('clean-1'), false)
  assert.deepEqual(plainFiles(dirs.records).concat(plainFiles(dirs.results), plainFiles(dirs.outbox), plainFiles(dirs.inbox)), beforeFiles)
  assert.equal(fs.existsSync(dirs.audit) ? fs.readFileSync(dirs.audit, 'utf8') : '', beforeAudit)

  assert.throws(() => service.applyCacheCleanup({ confirm: false, expectedPlanDigest: first.planDigest }), (error) => error instanceof CacheCleanupError && error.code === 'cache_confirmation_required')
  assert.throws(() => service.applyCacheCleanup({ confirm: true, expectedPlanDigest: 'not-a-digest' }), (error) => error instanceof CacheCleanupError && error.code === 'invalid_cache_cleanup_request')
  assert.throws(() => service.applyCacheCleanup({ confirm: true, expectedPlanDigest: 'f'.repeat(64) }), (error) => error instanceof CacheCleanupError && error.code === 'cache_plan_changed')
  for (const file of Object.values(clean)) assert.equal(fs.existsSync(file), true)

  const late = seedGroup(dirs, 'late-1', 'done')
  assert.throws(() => service.applyCacheCleanup({ confirm: true, expectedPlanDigest: first.planDigest }), (error) => error instanceof CacheCleanupError && error.code === 'cache_plan_changed')
  for (const file of [...Object.values(clean), ...Object.values(late)]) assert.equal(fs.existsSync(file), true)

  const second = service.cacheCleanupPreview()
  assert.notEqual(second.planDigest, first.planDigest)
  assert.equal(second.counts.totalFiles, 6)
  const outcome = service.applyCacheCleanup({ confirm: true, expectedPlanDigest: second.planDigest })
  assert.equal(outcome.schema, CACHE_CLEANUP_SCHEMA)
  assert.equal(outcome.planDigest, second.planDigest)
  assert.equal(outcome.complete, true)
  assert.deepEqual(outcome.failures, [])
  assert.deepEqual(outcome.deleted, { totalFiles: 6, bytes: second.counts.bytes, outboxResults: 2, canonicalResults: 2, terminalRecords: 2 })
  for (const file of [...Object.values(clean), ...Object.values(late)]) assert.equal(fs.existsSync(file), false)
  for (const file of Object.values(reserved)) assert.equal(fs.existsSync(file), true)
  assert.equal(fs.existsSync(pendingPath), true)
  const audit = fs.readFileSync(dirs.audit, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  const last = audit.at(-1)
  assert.equal(last.type, 'cache_cleaned')
  assert.equal(last.complete, true)
  assert.equal(last.failureCount, 0)
  assert.equal(JSON.stringify(last).includes('clean-1'), false)

  const after = service.cacheCleanupPreview()
  assert.deepEqual(after.counts, { totalFiles: 0, bytes: 0, outboxResults: 0, canonicalResults: 0, terminalRecords: 0 })
  assert.equal(after.protected.reservedTerminalRecords, 1)
  for (const file of Object.values(reserved)) assert.equal(fs.existsSync(file), true)
})

test('MailboxService fails closed when the inbox cannot be read as a directory', (t) => {
  const { dirs, service } = makeService(t)
  const clean = seedGroup(dirs, 'clean-1', 'done')
  fs.rmdirSync(dirs.inbox)
  fs.writeFileSync(dirs.inbox, 'not-a-directory', 'utf8')
  assert.throws(() => service.cacheCleanupPreview(), (error) => error instanceof CacheCleanupError && error.code === 'cache_inbox_unreadable')
  for (const file of Object.values(clean)) assert.equal(fs.existsSync(file), true)
})
