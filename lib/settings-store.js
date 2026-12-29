// Persistent, profile-local settings for the mailbox bridge.
//
// The recovery defaults expose only the zero-token observation surface:
// heartbeat plus read-only status. A missing or unreadable settings file never
// enables model turns, session mutation, history reads, or interaction forwarding.
import fs from 'node:fs'
import path from 'node:path'
import { isPlainObject } from './protocol.js'
import { atomicWriteJson } from './atomic-json.js'
import { validateExecutionSelections } from './execution-options.js'

export const SETTINGS_SCHEMA = 'muse-dsh-bridge.settings/v1'

export const SAFE_DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  mailboxRoot: 'D:/Muse-DSH-Bridge',
  defaultWorkspaceId: null,
  defaultWorkspacePath: null,
  // Optional task defaults owned only by the Muse mailbox plugin. null means
  // that the task follows DSH's own default; explicit task params always win.
  taskDefaultAgentPreset: null,
  taskDefaultPermissionMode: null,
  taskDefaultModel: null,
  statusEnabled: true,
  createEnabled: false,
  followupEnabled: false,
  cancelEnabled: false,
  historyEnabled: false,
  hideArchivedSessions: true,
  answerSummaryMaxChars: 1000,
  approvalForwardEnabled: false,
  approvalTimeoutMs: 600000,
  questionForwardEnabled: false,
  questionTimeoutMs: 600000,
  logLevel: 'info',
  approvalNotifyEnabled: false,
  questionNotifyEnabled: false,
})

export class SettingsError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'SettingsError'
    this.code = code
  }
}

const BOOLEAN_KEYS = Object.freeze([
  'enabled', 'statusEnabled', 'createEnabled', 'followupEnabled', 'cancelEnabled',
  'historyEnabled', 'approvalForwardEnabled', 'questionForwardEnabled',
])

// Added after earlier settings files existed on real installations. Missing
// new keys inherit the safe defaults so an old settings document remains
// readable and is upgraded on its next explicit save.
const OPTIONAL_BOOLEAN_KEYS = Object.freeze(['hideArchivedSessions', 'approvalNotifyEnabled', 'questionNotifyEnabled'])
export const LOG_LEVELS = Object.freeze(['off', 'error', 'warn', 'info', 'debug'])

const NUMBER_LIMITS = Object.freeze({
  answerSummaryMaxChars: [16, 100000],
  approvalTimeoutMs: [50, 3600000],
  questionTimeoutMs: [50, 3600000],
})

function settingsFailure(code, message) {
  throw new SettingsError(code, message)
}

function optionalWorkspaceText(value, label) {
  if (value === null) return null
  if (typeof value !== 'string' || value.trim() === '' || value.length > 4096 || value.includes('\0')) {
    settingsFailure('invalid_settings', `${label}必须是 null 或非空字符串`)
  }
  return value.trim()
}

/** Validate a complete settings object. Unknown fields are ignored. */
export function normalizeSettings(input) {
  if (!isPlainObject(input)) settingsFailure('invalid_settings', '设置必须是 JSON 对象')
  const out = {}
  for (const key of BOOLEAN_KEYS) {
    if (typeof input[key] !== 'boolean') settingsFailure('invalid_settings', `${key} 必须是布尔值`)
    out[key] = input[key]
  }
  for (const key of OPTIONAL_BOOLEAN_KEYS) {
    const value = input[key] === undefined ? SAFE_DEFAULT_SETTINGS[key] : input[key]
    if (typeof value !== 'boolean') settingsFailure('invalid_settings', `${key} 必须是布尔值`)
    out[key] = value
  }
  if (typeof input.mailboxRoot !== 'string' || input.mailboxRoot.trim() === '' || input.mailboxRoot.length > 4096 || input.mailboxRoot.includes('\0') || !path.isAbsolute(input.mailboxRoot.trim())) {
    settingsFailure('invalid_mailbox_root', '信箱目录必须是本机绝对路径')
  }
  out.mailboxRoot = path.resolve(input.mailboxRoot.trim())

  out.defaultWorkspaceId = optionalWorkspaceText(input.defaultWorkspaceId, '默认工作区 ID')
  out.defaultWorkspacePath = optionalWorkspaceText(input.defaultWorkspacePath, '默认工作区路径')
  if ((out.defaultWorkspaceId === null) !== (out.defaultWorkspacePath === null)) {
    settingsFailure('invalid_default_workspace', '默认工作区 ID 和路径必须同时设置或同时为空')
  }
  if (out.defaultWorkspaceId !== null && out.defaultWorkspaceId.length > 256) {
    settingsFailure('invalid_default_workspace', '默认工作区 ID 过长')
  }
  if (out.defaultWorkspacePath !== null) {
    if (!path.isAbsolute(out.defaultWorkspacePath)) settingsFailure('invalid_default_workspace', '默认工作区路径必须是绝对路径')
    out.defaultWorkspacePath = path.resolve(out.defaultWorkspacePath)
  }
  const taskDefaults = {}
  if (input.taskDefaultAgentPreset !== undefined && input.taskDefaultAgentPreset !== null) taskDefaults.agentPreset = input.taskDefaultAgentPreset
  if (input.taskDefaultPermissionMode !== undefined && input.taskDefaultPermissionMode !== null) taskDefaults.permissionMode = input.taskDefaultPermissionMode
  if (input.taskDefaultModel !== undefined && input.taskDefaultModel !== null) taskDefaults.model = input.taskDefaultModel
  const checkedTaskDefaults = validateExecutionSelections(taskDefaults, { prefix: 'taskDefaults' })
  if (!checkedTaskDefaults.ok) settingsFailure('invalid_settings', checkedTaskDefaults.message)
  out.taskDefaultAgentPreset = checkedTaskDefaults.value.agentPreset ?? null
  out.taskDefaultPermissionMode = checkedTaskDefaults.value.permissionMode ?? null
  out.taskDefaultModel = checkedTaskDefaults.value.model ?? null
  for (const [key, [min, max]] of Object.entries(NUMBER_LIMITS)) {
    const value = input[key] === undefined ? SAFE_DEFAULT_SETTINGS[key] : input[key]
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      settingsFailure('invalid_settings', `${key} 必须是 [${min}, ${max}] 范围内的整数`)
    }
    out[key] = value
  }
  const logValue = input.logLevel === undefined ? SAFE_DEFAULT_SETTINGS.logLevel : input.logLevel
  if (!LOG_LEVELS.includes(logValue)) settingsFailure('invalid_settings', 'logLevel 必须是 off、error、warn、info 或 debug')
  out.logLevel = logValue
  // Keep the canonical key order stable for readable files and snapshots.
  const ordered = {}
  for (const key of Object.keys(SAFE_DEFAULT_SETTINGS)) ordered[key] = out[key]
  return ordered
}

export function defaultSettingsFor(baseConfig = {}) {
  return Object.freeze({
    ...SAFE_DEFAULT_SETTINGS,
    ...(typeof baseConfig.mailboxRoot === 'string' ? { mailboxRoot: path.resolve(baseConfig.mailboxRoot) } : {}),
    ...(Number.isSafeInteger(baseConfig.answerSummaryMaxChars) ? { answerSummaryMaxChars: baseConfig.answerSummaryMaxChars } : {}),
  })
}

function cleanError(error) {
  if (error instanceof SettingsError) return error.message
  return `${error?.code ? `${error.code}: ` : ''}${error instanceof Error ? error.message : String(error)}`.replace(/\s+/g, ' ').slice(0, 400)
}

/**
 * File-backed settings document. Reads never create or modify the file. Writes
 * replace it atomically; invalid files are preserved for diagnosis and yield
 * the inert defaults instead of being silently treated as enabled.
 */
export class SettingsStore {
  constructor({ filePath, baseConfig = {}, now = () => Date.now(), clock = now } = {}) {
    if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) throw new SettingsError('invalid_settings_path', 'settings file path must be absolute')
    this.filePath = path.resolve(filePath)
    this.defaults = defaultSettingsFor(baseConfig)
    this.now = clock
    this.revision = 0
    this.updatedAt = null
    this.status = 'missing'
    this.error = null
    this.settings = { ...this.defaults }
  }

  load() {
    let text
    try {
      text = fs.readFileSync(this.filePath, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') {
        this.status = 'missing'
        this.error = null
        this.revision = 0
        this.updatedAt = null
        this.settings = { ...this.defaults }
        return this.snapshot()
      }
      this.status = 'invalid'
      this.error = cleanError(error)
      this.revision = 0
      this.updatedAt = null
      this.settings = { ...this.defaults }
      return this.snapshot()
    }
    try {
      const doc = JSON.parse(text)
      if (!isPlainObject(doc) || doc.schema !== SETTINGS_SCHEMA || !Number.isSafeInteger(doc.revision) || doc.revision < 1) {
        throw new SettingsError('invalid_settings', '设置文件 schema 或 revision 无效')
      }
      if (doc.updatedAt !== null && (typeof doc.updatedAt !== 'string' || !Number.isFinite(Date.parse(doc.updatedAt)))) {
        throw new SettingsError('invalid_settings', '设置文件 updatedAt 无效')
      }
      this.settings = normalizeSettings(doc.settings)
      this.revision = doc.revision
      this.updatedAt = doc.updatedAt
      this.status = 'valid'
      this.error = null
    } catch (error) {
      // Never overwrite the damaged file during load. Keep a short error only.
      this.settings = { ...this.defaults }
      this.revision = 0
      this.updatedAt = null
      this.status = 'invalid'
      this.error = cleanError(error)
    }
    return this.snapshot()
  }

  save(nextSettings) {
    const checked = normalizeSettings(nextSettings)
    const revision = this.revision + 1
    const updatedAt = new Date(this.now()).toISOString()
    const doc = { schema: SETTINGS_SCHEMA, revision, updatedAt, settings: checked }
    // An explicit user save may replace a damaged file, but keep the damaged
    // bytes beside it for diagnosis instead of silently destroying them.
    if (this.status === 'invalid') {
      try {
        if (fs.existsSync(this.filePath)) {
          const suffix = new Date(this.now()).toISOString().replace(/[:.]/g, '-')
          fs.copyFileSync(this.filePath, `${this.filePath}.invalid-${suffix}.bak`, fs.constants.COPYFILE_EXCL)
        }
      } catch (error) {
        throw new SettingsError('invalid_settings_backup_failed', `保存前无法备份损坏的设置文件：${cleanError(error)}`)
      }
    }
    atomicWriteJson(this.filePath, doc)
    try { fs.chmodSync(this.filePath, 0o600) } catch {}
    this.settings = checked
    this.revision = revision
    this.updatedAt = updatedAt
    this.status = 'saved'
    this.error = null
    return this.snapshot()
  }

  snapshot() {
    return {
      schema: SETTINGS_SCHEMA,
      revision: this.revision,
      updatedAt: this.updatedAt,
      status: this.status,
      error: this.error,
      settings: { ...this.settings },
    }
  }
}
