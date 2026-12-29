import { createHash } from 'node:crypto'
import {
  DEFAULT_HISTORY_CHARS_PER_ROUND,
  DEFAULT_HISTORY_ROUNDS,
  MAX_HISTORY_CHARS_PER_ROUND,
  MAX_HISTORY_ROUNDS,
  MIN_HISTORY_CHARS_PER_ROUND,
} from './conversation-history.js'
import { validateExecutionSelections } from './execution-options.js'

export const PLUGIN_NAME = 'muse-dsh-bridge'
export const PLUGIN_VERSION = '0.5.0-preview.2'
export const TASK_SCHEMA = 'muse-dsh-bridge.task/v1'
export const RESULT_SCHEMA = 'muse-dsh-bridge.result/v1'
export const HEARTBEAT_SCHEMA = 'muse-dsh-bridge.heartbeat/v1'
export const TASK_TYPES = Object.freeze(['status', 'create', 'followup', 'cancel', 'history'])
export const RESULT_STATUSES = Object.freeze(['done', 'failed', 'cancelled'])

/** Task IDs become part of outbox filenames, so only a lowercase slug is accepted. */
export const SAFE_TASK_ID = /^[a-z0-9][a-z0-9_-]{0,95}$/

export function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

export function isSafeTaskId(value) {
  return typeof value === 'string' && SAFE_TASK_ID.test(value)
}

function failed(error, fields = {}) {
  return { ok: false, error, ...fields }
}

function isNonEmptyString(value, max = 4096) {
  return typeof value === 'string' && value.length > 0 && value.length <= max
}

function validateSessionId(value) {
  if (!isNonEmptyString(value, 512)) return { ok: false, message: 'params.sessionId must be a non-empty string' }
  return { ok: true, value }
}

function validatePrompt(value, maxPromptChars) {
  if (typeof value !== 'string' || value.length === 0) {
    return { ok: false, message: 'params.prompt must be a non-empty string' }
  }
  if (value.length > maxPromptChars) {
    return { ok: false, message: `params.prompt exceeds maxPromptChars (${maxPromptChars})` }
  }
  return { ok: true, value }
}

function validateMode(value) {
  if (value === undefined) return { ok: true, value: 'queue' }
  if (value === 'queue' || value === 'steer') return { ok: true, value }
  return { ok: false, message: 'params.mode must be "queue" or "steer"' }
}

function validateTypedParams(type, raw, maxPromptChars) {
  if (!isPlainObject(raw)) return { ok: false, message: 'task.params must be a JSON object' }

  if (type === 'status') {
    if (raw.sessionId === undefined) return { ok: true, value: {} }
    const sessionId = validateSessionId(raw.sessionId)
    if (!sessionId.ok) return sessionId
    return { ok: true, value: { sessionId: sessionId.value } }
  }

  if (type === 'cancel') {
    const sessionId = validateSessionId(raw.sessionId)
    if (!sessionId.ok) return sessionId
    return { ok: true, value: { sessionId: sessionId.value } }
  }

  if (type === 'history') {
    const sessionId = validateSessionId(raw.sessionId)
    if (!sessionId.ok) return sessionId
    const rounds = raw.rounds === undefined ? DEFAULT_HISTORY_ROUNDS : raw.rounds
    if (!Number.isSafeInteger(rounds) || rounds < 1 || rounds > MAX_HISTORY_ROUNDS) {
      return { ok: false, message: `params.rounds must be an integer from 1 to ${MAX_HISTORY_ROUNDS}` }
    }
    const maxCharsPerRound = raw.maxCharsPerRound === undefined ? DEFAULT_HISTORY_CHARS_PER_ROUND : raw.maxCharsPerRound
    if (!Number.isSafeInteger(maxCharsPerRound) || maxCharsPerRound < MIN_HISTORY_CHARS_PER_ROUND || maxCharsPerRound > MAX_HISTORY_CHARS_PER_ROUND) {
      return { ok: false, message: `params.maxCharsPerRound must be an integer from ${MIN_HISTORY_CHARS_PER_ROUND} to ${MAX_HISTORY_CHARS_PER_ROUND}` }
    }
    return { ok: true, value: { sessionId: sessionId.value, rounds, maxCharsPerRound } }
  }

  if (type === 'followup') {
    const sessionId = validateSessionId(raw.sessionId)
    if (!sessionId.ok) return sessionId
    const prompt = validatePrompt(raw.prompt, maxPromptChars)
    if (!prompt.ok) return prompt
    const mode = validateMode(raw.mode)
    if (!mode.ok) return mode
    const selections = validateExecutionSelections(raw)
    if (!selections.ok) return selections
    return { ok: true, value: { sessionId: sessionId.value, prompt: prompt.value, mode: mode.value, ...selections.value } }
  }

  if (type === 'create') {
    const prompt = validatePrompt(raw.prompt, maxPromptChars)
    if (!prompt.ok) return prompt
    const mode = validateMode(raw.mode)
    if (!mode.ok) return mode
    if (raw.cwd !== undefined && !isNonEmptyString(raw.cwd, 4096)) {
      return { ok: false, message: 'params.cwd must be a non-empty absolute path string when provided' }
    }
    const selections = validateExecutionSelections(raw)
    if (!selections.ok) return selections
    return {
      ok: true,
      value: {
        prompt: prompt.value,
        mode: mode.value,
        ...(raw.cwd === undefined ? {} : { cwd: raw.cwd }),
        ...selections.value,
      },
    }
  }

  return { ok: false, message: 'unsupported task type' }
}

/**
 * Parse and validate a task file without executing anything.
 *
 * rawTaskId is retained only as an idempotency candidate. It does not mean the
 * envelope is valid. Invalid UTF-8, invalid JSON and envelopes without a
 * usable string taskId are keyed by the content digest instead.
 */
export function parseTaskBuffer(buffer, options = {}) {
  const maxTaskBytes = options.maxTaskBytes ?? 1024 * 1024
  const maxPromptChars = options.maxPromptChars ?? 100000
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer)
  const contentDigest = createHash('sha256').update(bytes).digest('hex')
  if (bytes.length === 0) return failed({ code: 'INVALID_TASK', message: 'task file is empty' }, { contentDigest })
  if (bytes.length > maxTaskBytes) {
    return failed({ code: 'INVALID_TASK', message: `task file exceeds ${maxTaskBytes} bytes` }, { contentDigest })
  }

  let text
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return failed({ code: 'INVALID_TASK', message: 'task file is not valid UTF-8' }, { contentDigest })
  }

  let value
  try {
    value = JSON.parse(text)
  } catch {
    // Do not include parser output: malformed input is not worth echoing.
    return failed({ code: 'INVALID_TASK', message: 'task file is not valid JSON' }, { contentDigest })
  }
  if (!isPlainObject(value)) {
    return failed({ code: 'INVALID_TASK', message: 'task root must be a JSON object' }, { contentDigest })
  }

  const rawTaskId = typeof value.taskId === 'string' && value.taskId.length > 0 ? value.taskId : null
  const echoTaskId = rawTaskId && rawTaskId.length <= 256 ? rawTaskId : rawTaskId ? `${rawTaskId.slice(0, 253)}...` : null
  const rawType = typeof value.type === 'string' ? value.type.slice(0, 64) : null
  const candidates = { rawTaskId, echoTaskId, rawType, contentDigest }

  if (!isSafeTaskId(rawTaskId)) {
    return failed(
      { code: 'INVALID_TASK', message: 'taskId must match ^[a-z0-9][a-z0-9_-]{0,95}$' },
      candidates,
    )
  }
  if (typeof value.type !== 'string' || !TASK_TYPES.includes(value.type)) {
    return failed(
      { code: 'INVALID_TASK', message: `type must be one of ${TASK_TYPES.join(', ')}` },
      candidates,
    )
  }
  if (typeof value.createdAt !== 'string' && typeof value.createdAt !== 'number') {
    return failed(
      { code: 'INVALID_TASK', message: 'createdAt must be an ISO-8601 string' },
      candidates,
    )
  }
  const createdMs = typeof value.createdAt === 'number' ? value.createdAt : Date.parse(value.createdAt)
  if (!Number.isFinite(createdMs)) {
    return failed(
      { code: 'INVALID_TASK', message: 'createdAt must be a valid ISO-8601 time or epoch milliseconds' },
      candidates,
    )
  }
  const params = validateTypedParams(value.type, value.params, maxPromptChars)
  if (!params.ok) {
    return failed({ code: 'INVALID_TASK', message: params.message }, candidates)
  }

  return {
    ok: true,
    task: {
      taskId: rawTaskId,
      type: value.type,
      params: params.value,
      createdAt: new Date(createdMs).toISOString(),
    },
    rawTaskId,
    echoTaskId,
    rawType,
    contentDigest,
  }
}

export function describeInvalidTask(parsed) {
  return {
    taskId: parsed.echoTaskId ?? null,
    type: parsed.rawType ?? null,
    error: parsed.error,
  }
}

/**
 * A bounded, stable summary of visible assistant text. Truncation is by code
 * point so a surrogate pair is never split.
 */
export function summarizeText(text, maxChars = 1000) {
  const value = typeof text === 'string' ? text : ''
  const chars = Array.from(value)
  if (chars.length <= maxChars) return value
  return `${chars.slice(0, Math.max(0, maxChars - 1)).join('')}…`
}
