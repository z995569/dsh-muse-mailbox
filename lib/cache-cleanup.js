// Opt-in maintenance of the mailbox's own terminal cache.
//
// This module never talks to DSH and never invokes a model. It only builds a
// read-only inventory and, when the user confirms that exact inventory,
// removes terminal artifacts owned by this plugin. Inbox, approval/question
// state, archives, settings, conversations and workspaces are never targets.
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { PLUGIN_NAME, RESULT_SCHEMA, isPlainObject } from './protocol.js'

export const CACHE_CLEANUP_SCHEMA = 'muse-dsh-bridge.cache-cleanup.result/v1'
const PREVIEW_SCHEMA = 'muse-dsh-bridge.cache-cleanup.preview/v1'
const CLAIM_SCHEMA = 'muse-dsh-bridge.claim/v1'
const TERMINAL = new Set(['done', 'failed', 'cancelled'])
const RECORD_KEY = /^(?:task|content)-[a-f0-9]{64}$/
const RESULT_FILE = /^[a-z0-9][a-z0-9._-]{0,180}\.result\.json$/

export class CacheCleanupError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'CacheCleanupError'
    this.code = code
  }
}

function lstatRegular(filePath) {
  try {
    const stat = fs.lstatSync(filePath)
    return stat.isFile() && !stat.isSymbolicLink() ? stat : null
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null
    throw error
  }
}

function readDirectoryNames(dir) {
  try {
    return fs.readdirSync(dir).sort()
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return []
    throw error
  }
}

function readJsonFile(filePath) {
  const stat = lstatRegular(filePath)
  if (!stat) return { stat: null, value: null, valid: false }
  try {
    const value = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    return { stat, value: isPlainObject(value) ? value : null, valid: isPlainObject(value) }
  } catch {
    return { stat, value: null, valid: false }
  }
}

function safeResultFile(value) {
  return typeof value === 'string' && RESULT_FILE.test(value) && path.basename(value) === value
}

function validTerminalResult(value) {
  return isPlainObject(value)
    && value.schema === RESULT_SCHEMA
    && value.plugin === PLUGIN_NAME
    && TERMINAL.has(value.status)
    && (value.taskId === null || (typeof value.taskId === 'string' && value.taskId.length > 0))
    && (value.type === null || (typeof value.type === 'string' && value.type.length > 0))
    && typeof value.completedAt === 'string' && value.completedAt.length > 0
    && typeof value.answerSummary === 'string'
    && isPlainObject(value.usage)
    && (value.error === null || isPlainObject(value.error))
    && isPlainObject(value.details)
}

function validResultForRecord(value, record) {
  return validTerminalResult(value)
    && value.status === record.resultStatus
    && (record.taskId === null || record.taskId === undefined || value.taskId === record.taskId)
}

function countEntries(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isFile()).length
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return 0
    throw error
  }
}

function addCount(map, value) {
  if (TERMINAL.has(value)) map[value] += 1
}

function addProtectedCounts(protectedCounts, dir) {
  protectedCounts.inputArtifacts += countEntries(dir.pendingInput)
  protectedCounts.inputArtifacts += countEntries(dir.inputReplies)
  protectedCounts.inputArtifacts += countEntries(dir.inputHistory)
  protectedCounts.archivedInputFiles += countEntries(dir.archive)
}

/**
 * Read-only scan. `reservedKeys` and `reservedResultFiles` come from the
 * currently pending inbox files, so a terminal record that is still needed to
 * de-duplicate pending input is never considered disposable.
 */
export function buildCacheCleanupPlan({ dirs, reservedKeys = new Set(), reservedResultFiles = new Set(), now = () => Date.now() }) {
  const entries = []
  const counts = {
    totalFiles: 0,
    bytes: 0,
    outboxResults: 0,
    canonicalResults: 0,
    terminalRecords: 0,
  }
  const byStatus = { done: 0, failed: 0, cancelled: 0 }
  const protectedCounts = {
    inboxFiles: 0,
    inFlightRecords: 0,
    unreadableRecords: 0,
    reservedTerminalRecords: 0,
    inconsistentTerminalRecords: 0,
    inputArtifacts: 0,
    archivedInputFiles: 0,
  }
  let unknownRecordReservations = false

  const inboxNames = readDirectoryNames(dirs.inbox)
  protectedCounts.inboxFiles = inboxNames.filter((name) => !name.startsWith('.') && name.toLowerCase().endsWith('.json')).length
  addProtectedCounts(protectedCounts, dirs)

  // A result filename can only be released through one well-formed terminal
  // record. Every other parseable record still claims its resultFile, so a
  // corrupt/conflicting record can never turn its result copies into orphans.
  const claimsByResultFile = new Map()
  const candidates = new Map()
  const candidateRecordFiles = new Set()

  for (const name of readDirectoryNames(dirs.records)) {
    if (name.startsWith('.') || !name.toLowerCase().endsWith('.json')) continue
    const filePath = path.join(dirs.records, name)
    const read = readJsonFile(filePath)
    if (!read.stat) continue
    if (!read.valid) {
      protectedCounts.unreadableRecords += 1
      unknownRecordReservations = true
      continue
    }
    const record = read.value
    if (!safeResultFile(record.resultFile)) {
      protectedCounts.unreadableRecords += 1
      unknownRecordReservations = true
      if (record.state !== 'terminal') protectedCounts.inFlightRecords += 1
      continue
    }
    const claim = { record, name, disposable: false, candidate: null }
    const claims = claimsByResultFile.get(record.resultFile) ?? []
    claims.push(claim)
    claimsByResultFile.set(record.resultFile, claims)
    if (record.state !== 'terminal') {
      protectedCounts.inFlightRecords += 1
      continue
    }
    if (record.schema !== CLAIM_SCHEMA
      || typeof record.recordKey !== 'string'
      || !RECORD_KEY.test(record.recordKey)
      || name !== `${record.recordKey}.json`
      || !TERMINAL.has(record.resultStatus)) {
      protectedCounts.unreadableRecords += 1
      unknownRecordReservations = true
      continue
    }
    if (reservedKeys.has(record.recordKey) || reservedResultFiles.has(record.resultFile)) {
      protectedCounts.reservedTerminalRecords += 1
      continue
    }
    const candidate = {
      name,
      filePath,
      stat: read.stat,
      record,
      resultFile: record.resultFile,
      disposable: true,
      blocked: false,
      canonical: null,
      outbox: null,
    }
    claim.candidate = candidate
    candidates.set(name, candidate)
  }

  // Duplicate records for the same result are ambiguous. Keep both records and
  // every result copy rather than choosing a winner.
  for (const claims of claimsByResultFile.values()) {
    if (claims.length === 1) continue
    for (const claim of claims) {
      if (!claim.candidate) continue
      claim.candidate.disposable = false
      claim.candidate.blocked = true
      protectedCounts.inconsistentTerminalRecords += 1
    }
  }

  for (const name of readDirectoryNames(dirs.results)) {
    if (name.startsWith('.') || !safeResultFile(name)) continue
    const filePath = path.join(dirs.results, name)
    const read = readJsonFile(filePath)
    if (!read.stat) continue
    const valid = validTerminalResult(read.value)
    const claims = claimsByResultFile.get(name)
    if (claims) {
      const candidate = claims.length === 1 ? claims[0].candidate : null
      if (!candidate || !candidate.disposable) continue
      candidate.canonical = { valid: valid && validResultForRecord(read.value, candidate.record), stat: read.stat }
      continue
    }
    if (unknownRecordReservations || reservedResultFiles.has(name) || !valid) continue
    entries.push({ kind: 'canonicalResult', path: filePath, size: read.stat.size, mtimeMs: read.stat.mtimeMs })
    counts.canonicalResults += 1
    counts.totalFiles += 1
    counts.bytes += read.stat.size
  }

  for (const name of readDirectoryNames(dirs.outbox)) {
    if (name.startsWith('.') || !safeResultFile(name)) continue
    if (reservedResultFiles.has(name)) continue
    const filePath = path.join(dirs.outbox, name)
    const read = readJsonFile(filePath)
    if (!read.stat) continue
    const valid = validTerminalResult(read.value)
    const claims = claimsByResultFile.get(name)
    if (claims) {
      const candidate = claims.length === 1 ? claims[0].candidate : null
      if (!candidate || !candidate.disposable) continue
      candidate.outbox = { valid: valid && validResultForRecord(read.value, candidate.record), stat: read.stat }
      continue
    }
    if (unknownRecordReservations || !valid) continue
    entries.push({ kind: 'outboxResult', path: filePath, size: read.stat.size, mtimeMs: read.stat.mtimeMs })
    counts.outboxResults += 1
    counts.totalFiles += 1
    counts.bytes += read.stat.size
    addCount(byStatus, read.value.status)
  }

  // A terminal record is disposable only when at least one result copy is a
  // complete, schema-valid terminal result with the recorded status. An
  // existing invalid/mismatched copy blocks the whole record group. Missing
  // one of the two copies is allowed: _finalize writes canonical, then record,
  // then outbox, so a crash can legitimately leave that intermediate state.
  for (const candidate of candidates.values()) {
    if (unknownRecordReservations || candidate.blocked || !candidate.disposable) continue
    const copies = [candidate.canonical, candidate.outbox].filter(Boolean)
    if (copies.some((copy) => !copy.valid)) {
      protectedCounts.inconsistentTerminalRecords += 1
      continue
    }
    const verified = copies.filter((copy) => copy.valid)
    if (verified.length === 0) {
      protectedCounts.inconsistentTerminalRecords += 1
      continue
    }
    if (candidate.canonical?.valid) {
      entries.push({ kind: 'canonicalResult', path: path.join(dirs.results, candidate.resultFile), size: candidate.canonical.stat.size, mtimeMs: candidate.canonical.stat.mtimeMs })
      counts.canonicalResults += 1
      counts.totalFiles += 1
      counts.bytes += candidate.canonical.stat.size
    }
    if (candidate.outbox?.valid) {
      entries.push({ kind: 'outboxResult', path: path.join(dirs.outbox, candidate.resultFile), size: candidate.outbox.stat.size, mtimeMs: candidate.outbox.stat.mtimeMs })
      counts.outboxResults += 1
      counts.totalFiles += 1
      counts.bytes += candidate.outbox.stat.size
      addCount(byStatus, candidate.record.resultStatus)
    }
    entries.push({ kind: 'terminalRecord', path: candidate.filePath, size: candidate.stat.size, mtimeMs: candidate.stat.mtimeMs })
    counts.terminalRecords += 1
    counts.totalFiles += 1
    counts.bytes += candidate.stat.size
    candidateRecordFiles.add(candidate.name)
  }

  entries.sort((a, b) => a.kind.localeCompare(b.kind) || a.path.localeCompare(b.path))
  const digest = createHash('sha256')
  for (const entry of entries) digest.update(`${entry.kind}\0${entry.path}\0${entry.size}\0${entry.mtimeMs}\n`)
  const preview = {
    schema: PREVIEW_SCHEMA,
    generatedAt: new Date(now()).toISOString(),
    planDigest: digest.digest('hex'),
    counts,
    byStatus,
    protected: protectedCounts,
  }
  return { preview, entries, candidateRecordFiles }
}

/** Delete only the exact files pinned by the freshly re-scanned plan. */
export function removeCacheCleanupPlan(entries, { unlinkSync = fs.unlinkSync } = {}) {
  const deleted = { totalFiles: 0, bytes: 0, outboxResults: 0, canonicalResults: 0, terminalRecords: 0 }
  const failures = []
  // Pin every planned file before deleting anything. A stale/changed entry
  // fails the whole attempt instead of starting a delete we cannot complete.
  for (const entry of entries) {
    try {
      const stat = lstatRegular(entry.path)
      if (!stat || stat.size !== entry.size || stat.mtimeMs !== entry.mtimeMs) {
        const error = new Error('planned file changed')
        error.code = 'CACHE_PLAN_CHANGED'
        throw error
      }
    } catch (error) {
      failures.push({ kind: entry.kind, code: typeof error?.code === 'string' ? error.code : 'UNLINK_FAILED' })
    }
  }
  if (failures.length > 0) return { deleted, failures }
  for (const entry of entries) {
    try {
      const stat = lstatRegular(entry.path)
      if (!stat || stat.size !== entry.size || stat.mtimeMs !== entry.mtimeMs) {
        const error = new Error('planned file changed')
        error.code = 'CACHE_PLAN_CHANGED'
        throw error
      }
      unlinkSync(entry.path)
      deleted.totalFiles += 1
      deleted.bytes += entry.size
      if (entry.kind === 'outboxResult') deleted.outboxResults += 1
      else if (entry.kind === 'canonicalResult') deleted.canonicalResults += 1
      else if (entry.kind === 'terminalRecord') deleted.terminalRecords += 1
    } catch (error) {
      failures.push({ kind: entry.kind, code: typeof error?.code === 'string' ? error.code : 'UNLINK_FAILED' })
    }
  }
  return { deleted, failures }
}
