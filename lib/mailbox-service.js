import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { normalizeConfig } from './config.js'
import {
  PLUGIN_NAME,
  PLUGIN_VERSION,
  RESULT_SCHEMA,
  HEARTBEAT_SCHEMA,
  isSafeTaskId,
  isPlainObject,
  parseTaskBuffer,
  describeInvalidTask,
  summarizeText,
} from './protocol.js'
import { atomicWriteJson, ensureDir, readJsonIfExists } from './atomic-json.js'
import { TurnObserver } from './turn-observer.js'
import { HistoryReadError, readRecentRounds } from './conversation-history.js'
import { normalizeSettings, SAFE_DEFAULT_SETTINGS } from './settings-store.js'
import { createSafeLogger, sanitizeLogText } from './safe-log.js'
import {
  projectAgentPresetCatalog,
  projectModelCatalog,
  projectPermissionModeCatalog,
} from './execution-options.js'
import {
  INPUT_HISTORY_SCHEMA,
  INPUT_PENDING_SCHEMA,
  INPUT_REPLY_SCHEMA,
  skippedAnswers,
  snapshotApproval,
  snapshotQuestions,
  validateInputReply,
} from './input-forwarding.js'
import { CACHE_CLEANUP_SCHEMA, buildCacheCleanupPlan, removeCacheCleanupPlan, CacheCleanupError } from './cache-cleanup.js'

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)))
const sha256 = (value) => createHash('sha256').update(value).digest('hex')

class BridgeTaskError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'BridgeTaskError'
    this.code = code
  }
}

function isTerminalStatus(status) {
  return status === 'done' || status === 'failed' || status === 'cancelled'
}

function sessionTitle(item) {
  const projected = item?.projections?.values?.title
  if (typeof projected === 'string') return projected
  return typeof item?.title === 'string' ? item.title : null
}

/**
 * Project the first Workspace baseline frame into the mailbox's public shape.
 * Workspace membership is the recorded account (`WorkspaceView.sessionIds`),
 * not a guess based on equal-looking cwd strings.
 */
function projectWorkspaceBaseline(baseline) {
  const rawEnvironments = Array.isArray(baseline?.environments) ? baseline.environments : []
  const environmentById = new Map()
  for (const environment of rawEnvironments) {
    if (isPlainObject(environment) && typeof environment.environmentId === 'string') {
      environmentById.set(environment.environmentId, environment)
    }
  }
  const workspaces = []
  const ownerBySessionId = new Map()
  for (const item of Array.isArray(baseline?.items) ? baseline.items : []) {
    if (!isPlainObject(item) || typeof item.workspaceId !== 'string' || !item.workspaceId) continue
    const workspaceId = item.workspaceId
    const environments = []
    const environment = typeof item.defaultEnvironmentId === 'string'
      ? environmentById.get(item.defaultEnvironmentId)
      : undefined
    if (environment !== undefined) {
      const resources = (Array.isArray(environment.resources) ? environment.resources : [])
        .filter(isPlainObject)
        .map((resource) => ({ ...resource }))
      environments.push({
        environmentId: environment.environmentId,
        directories: resources
          .filter((resource) => resource.kind === 'dir' && typeof resource.path === 'string')
          .map((resource) => resource.path),
        resources,
      })
    }
    workspaces.push({
      workspaceId,
      title: typeof item.title === 'string' ? item.title : null,
      defaultEnvironmentId: typeof item.defaultEnvironmentId === 'string' ? item.defaultEnvironmentId : null,
      path: typeof item.path === 'string' ? item.path : null,
      environments,
    })
    for (const sessionId of Array.isArray(item.sessionIds) ? item.sessionIds : []) {
      if (typeof sessionId === 'string' && sessionId && !ownerBySessionId.has(sessionId)) {
        ownerBySessionId.set(sessionId, workspaceId)
      }
    }
  }
  const archivedSessionIds = new Set(
    (Array.isArray(baseline?.archivedSessionIds) ? baseline.archivedSessionIds : [])
      .filter((sessionId) => typeof sessionId === 'string' && sessionId.length > 0),
  )
  return { workspaces, ownerBySessionId, archivedSessionIds }
}

/**
 * The mailbox plugin's service. It owns only the mailbox directory and talks
 * to DSH through the injected SessionController; it never imports desktop
 * internals or changes a profile.
 */
export class MailboxService {
  constructor({ sessionController, workspaceController = null, agentPresets = null, modelController = null, permissionPresets = null, agents = null, llm = null, events = null, config, settings = null, settingsStatus = 'embedded', settingsUpdatedAt = null, clock = () => Date.now(), version = PLUGIN_VERSION }) {
    if (!sessionController || typeof sessionController !== 'object') {
      throw new Error('MailboxService requires a SessionController')
    }
    this.baseConfig = normalizeConfig(config)
    // Direct service users and the original unit suite have no settings file;
    // keep them on the legacy active profile. The real plugin entry always
    // supplies the validated file-backed settings (inert when absent/corrupt).
    this._settings = settings === null
      ? {
          ...SAFE_DEFAULT_SETTINGS,
          enabled: true,
          mailboxRoot: this.baseConfig.mailboxRoot,
          defaultWorkspacePath: this.baseConfig.defaultCwd,
          answerSummaryMaxChars: this.baseConfig.answerSummaryMaxChars,
          approvalTimeoutMs: this.baseConfig.inputTimeoutMs,
          questionTimeoutMs: this.baseConfig.inputTimeoutMs,
          createEnabled: true,
          followupEnabled: true,
          cancelEnabled: true,
          historyEnabled: true,
          approvalForwardEnabled: true,
          questionForwardEnabled: true,
        }
      : normalizeSettings(settings)
    this._settingsStatus = settingsStatus
    this._settingsUpdatedAt = settingsUpdatedAt
    this._stopController = new AbortController()
    this._applyEffectiveConfig()
    this.sessionController = sessionController
    this.workspaceController = workspaceController
    // Optional DSH-native catalogs used only for live status projection and
    // task-local selection. The plugin has no fallback preset/model/mode list.
    this.agentPresets = agentPresets
    this.modelController = modelController
    this.permissionPresets = permissionPresets
    this.agents = agents
    // Optional read-only DSH validation surface for task-local model choice.
    this.llm = llm
    this.events = events
    this.clock = clock
    this.version = version
    this.state = 'new'
    this._pollTimer = null
    this._heartbeatTimer = null
    this._fileJobs = new Map()
    // Set before an in-place settings change aborts the old generation. While
    // true, polling may not start new work until every old job has finalized.
    this._draining = false
    this._activeTurns = new Map()
    this._pendingInputs = new Map()
    this._reminders = []
    this._reminderSeq = 0
    this._logger = createSafeLogger({ level: this._settings.logLevel })
    this._inputDisposers = []
    this._inputListenersInstalled = false
    this._startedAt = null
    this._heartbeatStartedAt = null
    this._heartbeatSequence = 0
    this._lastInternalError = null
    this._counters = {
      claimed: 0,
      done: 0,
      failed: 0,
      cancelled: 0,
      duplicates: 0,
      invalid: 0,
      recovered: 0,
      internalErrors: 0,
    }
  }

  _applyEffectiveConfig() {
    const s = this._settings
    // Keep operator-controlled polling/file limits from the loader config,
    // while user-facing values come only from the validated settings.
    this.config = {
      ...this.baseConfig,
      mailboxRoot: s.mailboxRoot,
      defaultCwd: s.defaultWorkspacePath,
      answerSummaryMaxChars: s.answerSummaryMaxChars,
      inputTimeoutMs: s.questionTimeoutMs,
    }
    this._logger?.setLevel(s.logLevel)
    // Turning an arrival channel off also retires its pending in-memory
    // reminders. A later re-enable must not replay notifications from before
    // the operator opted out.
    if (Array.isArray(this._reminders)) {
      this._reminders = this._reminders.filter((item) => (
        item.kind === 'approval' ? s.approvalNotifyEnabled && s.approvalForwardEnabled
          : item.kind === 'question' ? s.questionNotifyEnabled && s.questionForwardEnabled
            : false
      ))
    }
    this.root = s.mailboxRoot
    this.dirs = {
      inbox: path.join(this.root, 'inbox'),
      outbox: path.join(this.root, 'outbox'),
      state: path.join(this.root, 'state'),
      records: path.join(this.root, 'state', 'records'),
      results: path.join(this.root, 'state', 'results'),
      archive: path.join(this.root, 'state', 'archive'),
      pendingInput: path.join(this.root, 'state', 'pending-input'),
      inputReplies: path.join(this.root, 'state', 'input-replies'),
      inputHistory: path.join(this.root, 'state', 'input-history'),
      heartbeat: path.join(this.root, 'state', 'heartbeat.json'),
      audit: path.join(this.root, 'state', 'audit.ndjson'),
    }
  }

  _nowIso() {
    return new Date(this.clock()).toISOString()
  }

  _ensureLayout() {
    for (const dir of [this.root, this.dirs.inbox, this.dirs.outbox, this.dirs.state, this.dirs.records, this.dirs.results, this.dirs.archive, this.dirs.pendingInput, this.dirs.inputReplies, this.dirs.inputHistory]) {
      ensureDir(dir)
    }
  }

  _setInternalError(error) {
    this._counters.internalErrors += 1
    this._lastInternalError = { at: this._nowIso(), message: sanitizeLogText(error, 500) }
    this._logger?.error('mailbox_internal_error', { detail: this._lastInternalError.message })
  }

  _audit(type, fields = {}) {
    try {
      const clean = (value, depth = 0) => {
        if (typeof value === 'string') return sanitizeLogText(value, 1000)
        if (value === null || typeof value === 'number' || typeof value === 'boolean') return value
        if (depth >= 3) return undefined
        if (Array.isArray(value)) return value.slice(0, 50).map((item) => clean(item, depth + 1))
        if (typeof value === 'object') {
          return Object.fromEntries(Object.entries(value).slice(0, 100).map(([key, item]) => [sanitizeLogText(key, 80), clean(item, depth + 1)]).filter(([, item]) => item !== undefined))
        }
        return sanitizeLogText(value, 1000)
      }
      const safeFields = clean(fields)
      fs.appendFileSync(this.dirs.audit, `${JSON.stringify({ at: this._nowIso(), type, ...safeFields })}\n`, 'utf8')
    } catch (error) {
      this._setInternalError(error)
    }
  }

  /** In-memory notifications only. They carry metadata, never approval/question content. */
  reminders() {
    const allowed = (item) => item.kind === 'approval'
      ? this._settings.approvalNotifyEnabled && this._settings.approvalForwardEnabled && this._pendingInputs.has(`${item.taskId}.${item.requestSeq}`)
      : item.kind === 'question'
        ? this._settings.questionNotifyEnabled && this._settings.questionForwardEnabled && this._pendingInputs.has(`${item.taskId}.${item.requestSeq}`)
        : false
    return {
      latestSeq: this._reminderSeq,
      reminders: this._reminders.filter(allowed).map((item) => ({ ...item })),
    }
  }

  _enqueueReminder(pending) {
    const enabled = pending.requestType === 'approval' ? this._settings.approvalNotifyEnabled : this._settings.questionNotifyEnabled
    if (!enabled) return
    this._reminderSeq += 1
    this._reminders.push({
      seq: this._reminderSeq,
      kind: pending.requestType,
      taskId: pending.taskId,
      sessionId: pending.sessionId,
      requestSeq: pending.requestSeq,
      arrivedAt: pending.createdAt,
    })
    if (this._reminders.length > 50) this._reminders.splice(0, this._reminders.length - 50)
  }

  _heartbeatObject() {
    const pendingInputs = [...this._pendingInputs.values()].map((pending) => ({
      taskId: pending.taskId,
      sessionId: pending.sessionId,
      requestSeq: pending.requestSeq,
      requestType: pending.requestType,
      deadline: pending.deadline,
    }))
    const waitingInput = pendingInputs.length > 0
    return {
      schema: HEARTBEAT_SCHEMA,
      plugin: PLUGIN_NAME,
      version: this.version,
      pid: process.pid,
      mailboxRoot: this.root,
      startedAt: this._heartbeatStartedAt,
      heartbeatAt: this._nowIso(),
      sequence: this._heartbeatSequence,
      state: this.state,
      activity: waitingInput ? 'waiting_input' : this.state,
      waitingInput,
      pendingInputs,
      settingsStatus: this._settingsStatus,
      settingsUpdatedAt: this._settingsUpdatedAt,
      enabled: this._settings.enabled,
      listening: this.state === 'running' && this._settings.enabled,
      taskSwitches: {
        status: this._settings.statusEnabled,
        create: this._settings.createEnabled,
        followup: this._settings.followupEnabled,
        cancel: this._settings.cancelEnabled,
        history: this._settings.historyEnabled,
      },
      forwarding: {
        approval: { enabled: this._settings.approvalForwardEnabled, timeoutMs: this._settings.approvalTimeoutMs },
        question: { enabled: this._settings.questionForwardEnabled, timeoutMs: this._settings.questionTimeoutMs },
      },
      defaultWorkspaceConfigured: Boolean(this._settings.defaultWorkspaceId && this._settings.defaultWorkspacePath),
      hideArchivedSessions: this._settings.hideArchivedSessions,
      busy: this._fileJobs.size > 0,
      activeTaskIds: [...new Set([...this._fileJobs.values()].map((job) => job.taskId).filter(Boolean))],
      counters: { ...this._counters },
      lastInternalError: this._lastInternalError,
    }
  }

  _writeHeartbeat() {
    this._heartbeatSequence += 1
    atomicWriteJson(this.dirs.heartbeat, this._heartbeatObject())
  }

  _safeHeartbeat() {
    try {
      this._writeHeartbeat()
    } catch (error) {
      this._setInternalError(error)
    }
  }

  /**
   * Intercept only approvals/questions raised while this mailbox plugin is
   * driving its own claimed turn on the matching session. Every other request
   * is passed untouched to the next waterfall handler (the normal DSH UI).
   */
  _installInputListeners() {
    if (this._inputListenersInstalled || !this.events || typeof this.events.on !== 'function') return
    const options = { prepend: true, global: true }
    try {
      this._approvalInputHandler = (request, next) => this._handleApprovalInput(request, next)
      this._questionInputHandler = (request, next) => this._handleQuestionInput(request, next)
      this._inputDisposers.push(this.events.on('approval/request', this._approvalInputHandler, options))
      this._inputDisposers.push(this.events.on('user-questions/request', this._questionInputHandler, options))
      this._inputListenersInstalled = true
      this._audit('input_listeners_installed', { approval: true, question: true })
    } catch (error) {
      this._setInternalError(error)
      this._audit('input_listeners_error', { message: error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500) })
      this._disposeInputListeners()
    }
  }

  _disposeInputListeners() {
    const disposers = this._inputDisposers.splice(0)
    this._inputListenersInstalled = false
    for (const disposer of disposers) {
      try {
        if (typeof disposer === 'function') disposer()
        else if (disposer && typeof disposer.dispose === 'function') disposer.dispose()
      } catch (error) {
        this._setInternalError(error)
      }
    }
  }

  _beginTurnClaim(task, sessionId) {
    if (this._draining || !this._settings.enabled || this._stopController.signal.aborted) return null
    if (this._activeTurns.has(sessionId)) return null
    const claim = {
      taskId: task.taskId,
      sessionId,
      nextInputSeq: 0,
      pending: new Set(),
      active: true,
    }
    this._activeTurns.set(sessionId, claim)
    return claim
  }

  _hasPendingInput(sessionId) {
    for (const pending of this._pendingInputs.values()) {
      if (!pending.resolved && pending.sessionId === sessionId) return true
    }
    return false
  }

  _endTurnClaim(claim, reason = 'turn-ended') {
    if (!claim || !claim.active) return
    claim.active = false
    if (this._activeTurns.get(claim.sessionId) === claim) this._activeTurns.delete(claim.sessionId)
    for (const key of [...claim.pending]) {
      const pending = this._pendingInputs.get(key)
      if (pending) this._settlePendingInput(pending, { kind: 'aborted', reason })
    }
  }

  async _handleApprovalInput(request, next) {
    const sessionId = request?.agent?.id
    const claim = typeof sessionId === 'string' ? this._activeTurns.get(sessionId) : null
    if (!claim?.active || this.state !== 'running' || !this._settings.enabled || !this._settings.approvalForwardEnabled) return next()
    try {
      const pending = this._registerPendingInput(claim, 'approval', { request: snapshotApproval(request) }, request?.signal)
      if (!pending) return 'rejected'
      const outcome = await pending.promise
      if (outcome.kind === 'reply') return outcome.value.decision === 'approve' ? 'allowed-once' : 'rejected'
      if (outcome.kind === 'aborted') return 'cancelled'
      return 'rejected'
    } catch (error) {
      this._setInternalError(error)
      this._audit('approval_intercept_error', { sessionId, message: error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500) })
      return 'rejected'
    }
  }

  async _handleQuestionInput(request, next) {
    const sessionId = request?.agent?.id
    const claim = typeof sessionId === 'string' ? this._activeTurns.get(sessionId) : null
    if (!claim?.active || this.state !== 'running' || !this._settings.enabled || !this._settings.questionForwardEnabled) return next()
    let questions = []
    try {
      questions = snapshotQuestions(request?.questions)
      const pending = this._registerPendingInput(claim, 'question', { questions, request: { questions } }, request?.signal)
      if (!pending) return skippedAnswers(questions)
      const outcome = await pending.promise
      if (outcome.kind === 'reply') return outcome.value
      return skippedAnswers(questions)
    } catch (error) {
      this._setInternalError(error)
      this._audit('question_intercept_error', { sessionId, message: error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500) })
      return skippedAnswers(questions)
    }
  }

  _registerPendingInput(claim, requestType, payload, signal) {
    if (!claim?.active || this.state !== 'running' || this._activeTurns.get(claim.sessionId) !== claim) return null
    const requestSeq = ++claim.nextInputSeq
    const key = `${claim.taskId}.${requestSeq}`
    const openedAtMs = this.clock()
    const inputTimeoutMs = requestType === 'approval' ? this._settings.approvalTimeoutMs : this._settings.questionTimeoutMs
    // This is the interaction's own prompt-response deadline, not a limit on
    // how long the DSH turn may run. The mailbox does not time out turns.
    const deadlineMs = openedAtMs + inputTimeoutMs
    const pending = {
      key,
      taskId: claim.taskId,
      sessionId: claim.sessionId,
      requestSeq,
      requestId: `${claim.taskId}:${requestSeq}`,
      requestType,
      ...payload,
      createdAt: new Date(openedAtMs).toISOString(),
      deadlineMs,
      deadline: new Date(deadlineMs).toISOString(),
      replyFile: `state/input-replies/${key}.reply.json`,
      claim,
      signal,
      resolved: false,
      seenSignatures: new Set(),
      _pendingPath: path.join(this.dirs.pendingInput, `${key}.pending.json`),
      _replyPath: path.join(this.dirs.inputReplies, `${key}.reply.json`),
      _historyPath: path.join(this.dirs.inputHistory, `${key}.json`),
    }
    pending.promise = new Promise((resolve) => {
      pending._resolve = resolve
    })
    this._pendingInputs.set(key, pending)
    claim.pending.add(key)
    try {
      this._ensureLayout()
      const staleReply = this._readRawIfExists(pending._replyPath)
      if (staleReply !== null) pending.seenSignatures.add(sha256(staleReply))
      atomicWriteJson(pending._pendingPath, {
        schema: INPUT_PENDING_SCHEMA,
        taskId: pending.taskId,
        sessionId: pending.sessionId,
        requestSeq: pending.requestSeq,
        requestId: pending.requestId,
        requestType: pending.requestType,
        createdAt: pending.createdAt,
        deadline: pending.deadline,
        replyFile: pending.replyFile,
        request: pending.request,
      })
      this._audit('input_requested', {
        taskId: pending.taskId,
        sessionId: pending.sessionId,
        requestSeq: pending.requestSeq,
        requestType: pending.requestType,
        deadline: pending.deadline,
      })
      this._enqueueReminder(pending)
    } catch (error) {
      this._setInternalError(error)
      this._settlePendingInput(pending, { kind: 'mailbox-error', reason: 'could not write pending input' })
      return pending
    }
    if (signal) {
      if (signal.aborted) {
        this._settlePendingInput(pending, { kind: 'aborted', reason: 'request-aborted' })
        return pending
      }
      pending._onAbort = () => this._settlePendingInput(pending, { kind: 'aborted', reason: 'request-aborted' })
      signal.addEventListener('abort', pending._onAbort, { once: true })
    }
    const remaining = deadlineMs - this.clock()
    if (remaining <= 0) {
      this._settlePendingInput(pending, { kind: 'timeout', reason: 'input timeout elapsed' })
      return pending
    }
    pending._timer = setTimeout(() => this._settlePendingInput(pending, { kind: 'timeout', reason: 'input timeout elapsed' }), remaining)
    pending._timer.unref?.()
    this._safeHeartbeat()
    this._watchInputReply(pending)
    return pending
  }

  _readRawIfExists(filePath) {
    try {
      return fs.readFileSync(filePath)
    } catch (error) {
      if (error?.code === 'ENOENT') return null
      throw error
    }
  }

  async _watchInputReply(pending) {
    while (!pending.resolved) {
      if (this.state !== 'running' || this._stopController.signal.aborted) {
        this._settlePendingInput(pending, { kind: 'aborted', reason: 'plugin-stopped' })
        break
      }
      if (this.clock() >= pending.deadlineMs) {
        this._settlePendingInput(pending, { kind: 'timeout', reason: 'input timeout elapsed' })
        break
      }
      let raw
      try {
        raw = this._readRawIfExists(pending._replyPath)
      } catch (error) {
        this._setInternalError(error)
        this._settlePendingInput(pending, { kind: 'mailbox-error', reason: 'reply read failed' })
        break
      }
      if (raw !== null) {
        const signature = sha256(raw)
        if (!pending.seenSignatures.has(signature)) {
          pending.seenSignatures.add(signature)
          let reply
          try {
            reply = JSON.parse(raw.toString('utf8'))
          } catch {
            this._settlePendingInput(pending, { kind: 'invalid-reply', reason: 'reply is not valid JSON' })
            break
          }
          const checked = validateInputReply(reply, pending)
          if (checked.ok) this._settlePendingInput(pending, { kind: 'reply', value: checked.response })
          else this._settlePendingInput(pending, { kind: 'invalid-reply', reason: checked.reason })
          break
        }
      }
      await Promise.race([pending.promise, delay(Math.min(100, Math.max(5, this.config.pollIntervalMs)))])
    }
  }

  _settlePendingInput(pending, outcome) {
    if (pending.resolved) return
    pending.resolved = true
    this._pendingInputs.delete(pending.key)
    this._reminders = this._reminders.filter((item) => !(item.taskId === pending.taskId && item.requestSeq === pending.requestSeq))
    pending.claim.pending.delete(pending.key)
    clearTimeout(pending._timer)
    if (pending._onAbort) pending.signal.removeEventListener('abort', pending._onAbort)
    pending.outcome = outcome
    try {
      this._ensureLayout()
      atomicWriteJson(pending._historyPath, {
        schema: INPUT_HISTORY_SCHEMA,
        taskId: pending.taskId,
        sessionId: pending.sessionId,
        requestSeq: pending.requestSeq,
        requestId: pending.requestId,
        requestType: pending.requestType,
        request: pending.request,
        createdAt: pending.createdAt,
        deadline: pending.deadline,
        resolvedAt: this._nowIso(),
        outcome,
      })
      fs.rmSync(pending._pendingPath, { force: true })
      fs.rmSync(pending._replyPath, { force: true })
    } catch (error) {
      this._setInternalError(error)
      this._audit('input_settle_error', { taskId: pending.taskId, requestSeq: pending.requestSeq, message: error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500) })
    }
    this._audit('input_resolved', {
      taskId: pending.taskId,
      sessionId: pending.sessionId,
      requestSeq: pending.requestSeq,
      requestType: pending.requestType,
      outcome: outcome.kind,
      ...(outcome.reason ? { reason: outcome.reason } : {}),
    })
    this._safeHeartbeat()
    pending._resolve(outcome)
  }

  start() {
    if (this.state === 'running') return this
    if (this.state === 'stopped') throw new Error('MailboxService cannot restart after stop')
    this.state = 'running'
    this._startedAt = this.clock()
    this._logger?.info('mailbox_service_started', { enabled: this._settings.enabled === true })
    // A missing or damaged settings file resolves to the inert profile. In
    // that state startup must not create mailbox folders, claim input, or
    // write a heartbeat into the would-be default root.
    try {
      if (this._settings.enabled) {
        this._ensureLayout()
        this._recoverInterruptedRecords()
        this._heartbeatStartedAt = this._nowIso()
        this._installInputListeners()
        this._writeHeartbeat()
        this.tick()
      }
    } catch (error) {
      clearInterval(this._pollTimer)
      clearInterval(this._heartbeatTimer)
      this._pollTimer = null
      this._heartbeatTimer = null
      this._disposeInputListeners()
      this.state = 'new'
      throw error
    }
    this._pollTimer = setInterval(() => this.tick(), this.config.pollIntervalMs)
    // A running-but-disabled service publishes one explicit disabled state
    // when switched off; periodic heartbeats resume only after re-enabling.
    this._heartbeatTimer = setInterval(() => {
      if (this._settings.enabled) this._safeHeartbeat()
    }, this.config.heartbeatIntervalMs)
    this._pollTimer.unref?.()
    this._heartbeatTimer.unref?.()
    return this
  }

  async stop() {
    if (this.state !== 'running') {
      if (this._fileJobs.size > 0) await Promise.allSettled([...this._fileJobs.values()])
      return
    }
    this._logger?.info('mailbox_service_stopping', { pendingInputs: this._pendingInputs.size })
    this.state = 'stopped'
    clearInterval(this._pollTimer)
    clearInterval(this._heartbeatTimer)
    this._pollTimer = null
    this._heartbeatTimer = null
    for (const pending of [...this._pendingInputs.values()]) {
      this._settlePendingInput(pending, { kind: 'aborted', reason: 'plugin-stopped' })
    }
    this._disposeInputListeners()
    this._stopController.abort(new Error('Mailbox plugin is stopping'))
    await Promise.allSettled([...this._fileJobs.values()])
    if (this._heartbeatStartedAt !== null) {
      try {
        this._writeHeartbeat()
      } catch (error) {
        this._setInternalError(error)
      }
    }
  }

  settingsSnapshot() {
    return { settings: { ...this._settings }, status: this._settingsStatus, updatedAt: this._settingsUpdatedAt }
  }

  /**
   * Apply settings that were already validated and durably stored by the
   * settings controller. A disabled plugin or changed mailbox root cannot
   * leave old work running against the previous configuration.
   */
  async updateSettings(nextSettings, { status = this._settingsStatus, updatedAt = this._settingsUpdatedAt } = {}) {
    if (this.state === 'stopped') throw new Error('MailboxService is stopped')
    const next = normalizeSettings(nextSettings)
    const previous = this._settings
    const mustAbort = previous.enabled && (!next.enabled || previous.mailboxRoot !== next.mailboxRoot)
    if (mustAbort) {
      // Close the intake before aborting. Otherwise tick() can admit a newly
      // arrived task while we drain, and that task can reach a model through a
      // freshly-created controller after this settings update returns.
      this._draining = true
      this._stopController.abort(new Error(next.enabled ? 'Mailbox root changed' : 'Mailbox plugin disabled'))
      for (const claim of [...this._activeTurns.values()]) this._endTurnClaim(claim, 'settings-changed')
      for (const pending of [...this._pendingInputs.values()]) {
        this._settlePendingInput(pending, { kind: 'aborted', reason: 'settings-disabled' })
      }
      while (this._fileJobs.size > 0) await Promise.allSettled([...this._fileJobs.values()])
    }
    if (!next.enabled || !next.approvalForwardEnabled) {
      for (const pending of [...this._pendingInputs.values()]) {
        if (pending.requestType === 'approval') this._settlePendingInput(pending, { kind: 'aborted', reason: 'settings-disabled' })
      }
    }
    if (!next.enabled || !next.questionForwardEnabled) {
      for (const pending of [...this._pendingInputs.values()]) {
        if (pending.requestType === 'question') this._settlePendingInput(pending, { kind: 'aborted', reason: 'settings-disabled' })
      }
    }
    this._settings = next
    this._settingsStatus = status
    this._settingsUpdatedAt = updatedAt
    this._applyEffectiveConfig()
    if (mustAbort) this._stopController = new AbortController()
    this._draining = false
    if (this.state === 'running') {
      try {
        if (next.enabled) {
          this._ensureLayout()
          if (!previous.enabled || previous.mailboxRoot !== next.mailboxRoot) {
            this._heartbeatStartedAt = this._nowIso()
            this._recoverInterruptedRecords()
          }
          this._installInputListeners()
          this._writeHeartbeat()
          this.tick()
        } else if (previous.enabled && previous.mailboxRoot === next.mailboxRoot) {
          // The directory is known to exist; publish the disabled state once.
          this._safeHeartbeat()
        }
      } catch (error) {
        // Let the settings controller restore the previous durable checkpoint.
        // Drop any active work owned by this half-applied configuration first.
        for (const pending of [...this._pendingInputs.values()]) {
          this._settlePendingInput(pending, { kind: 'aborted', reason: 'settings-apply-failed' })
        }
        throw error
      }
    } else if (this.state === 'new' && next.enabled) {
      // A failed initial start leaves the service retryable rather than dead.
      // Saving a valid enabled configuration is the recovery entry point.
      this.start()
    }
    this._audit('settings_applied', {
      enabled: next.enabled,
      mailboxRoot: next.mailboxRoot,
      taskSwitches: {
        status: next.statusEnabled,
        create: next.createEnabled,
        followup: next.followupEnabled,
        cancel: next.cancelEnabled,
        history: next.historyEnabled,
      },
      approvalForwardEnabled: next.approvalForwardEnabled,
      questionForwardEnabled: next.questionForwardEnabled,
      hideArchivedSessions: next.hideArchivedSessions,
      taskDefaults: {
        agentPreset: next.taskDefaultAgentPreset,
        model: next.taskDefaultModel,
        permissionMode: next.taskDefaultPermissionMode,
      },
    })
    this._logger?.info('mailbox_settings_applied', {
      status: typeof status === 'string' ? status : 'unknown',
      enabled: next.enabled === true,
      hideArchivedSessions: next.hideArchivedSessions === true,
    })
    return this.settingsSnapshot()
  }

  tick() {
    if (this.state !== 'running' || !this._settings.enabled || this._draining) return
    let entries
    try {
      this._ensureLayout()
      entries = fs.readdirSync(this.dirs.inbox, { withFileTypes: true })
    } catch (error) {
      this._setInternalError(error)
      return
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isFile() || entry.name.startsWith('.') || !entry.name.toLowerCase().endsWith('.json')) continue
      const filePath = path.join(this.dirs.inbox, entry.name)
      if (this._fileJobs.has(filePath)) continue
      const job = this._processInboxFile(filePath)
        .catch((error) => {
          this._setInternalError(error)
          this._audit('job_internal_error', { file: entry.name, message: error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500) })
        })
        .finally(() => {
          this._fileJobs.delete(filePath)
        })
      this._fileJobs.set(filePath, job)
    }
  }

  async waitForIdle({ timeoutMs = 10000 } = {}) {
    const deadline = Date.now() + timeoutMs
    while (this._fileJobs.size > 0) {
      const jobs = [...this._fileJobs.values()]
      await Promise.race([Promise.allSettled(jobs), delay(25)])
      if (Date.now() > deadline) throw new Error('Timed out waiting for mailbox tasks to become idle')
    }
  }

  /**
   * Read every pending inbox envelope, using the same identity calculation as
   * _processInboxFile, so cache cleanup cannot delete a terminal record that
   * is still required to de-duplicate a waiting task.
   */
  _cacheCleanupReservations() {
    const reservedKeys = new Set()
    const reservedResultFiles = new Set()
    let entries
    try {
      entries = fs.readdirSync(this.dirs.inbox, { withFileTypes: true })
    } catch (error) {
      if (error?.code === 'ENOENT') return { reservedKeys, reservedResultFiles }
      throw new CacheCleanupError('cache_inbox_unreadable', '无法读取待处理 inbox，未清理任何文件')
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isFile() || entry.name.startsWith('.') || !entry.name.toLowerCase().endsWith('.json')) continue
      let buffer
      try {
        buffer = fs.readFileSync(path.join(this.dirs.inbox, entry.name))
      } catch (error) {
        if (error?.code === 'ENOENT') continue
        throw new CacheCleanupError('cache_inbox_unreadable', '无法读取待处理 inbox，未清理任何文件')
      }
      let parsed
      try {
        parsed = parseTaskBuffer(buffer, { maxTaskBytes: this.config.maxTaskBytes, maxPromptChars: this.config.maxPromptChars })
      } catch {
        throw new CacheCleanupError('cache_inbox_unreadable', '无法解析待处理 inbox，未清理任何文件')
      }
      const rawId = parsed.rawTaskId
      reservedKeys.add(typeof rawId === 'string' && rawId.length > 0 ? `task-${sha256(`task-id\0${rawId}`)}` : `content-${parsed.contentDigest}`)
      if (parsed.ok) reservedResultFiles.add(`${parsed.task.taskId}.result.json`)
      else if (isSafeTaskId(rawId)) reservedResultFiles.add(`${rawId}.result.json`)
    }
    return { reservedKeys, reservedResultFiles }
  }

  _buildCacheCleanupPlan() {
    const reservations = this._cacheCleanupReservations()
    return buildCacheCleanupPlan({ dirs: this.dirs, ...reservations, now: () => this.clock() })
  }

  /** Read-only preview; never creates or removes a file and never runs a model. */
  cacheCleanupPreview() {
    return this._buildCacheCleanupPlan().preview
  }

  /**
   * Remove only the exact terminal cache files that the user confirmed.
   * A fresh scan under the same synchronous turn makes a changed inventory
   * fail closed instead of deleting files the user did not see.
   */
  applyCacheCleanup({ confirm = false, expectedPlanDigest = null } = {}) {
    if (confirm !== true) throw new CacheCleanupError('cache_confirmation_required', '请先确认清理，不会自动执行')
    if (typeof expectedPlanDigest !== 'string' || !/^[a-f0-9]{64}$/.test(expectedPlanDigest)) {
      throw new CacheCleanupError('invalid_cache_cleanup_request', '缺少有效的清理计划，请重新加载预览')
    }
    const planned = this._buildCacheCleanupPlan()
    if (planned.preview.planDigest !== expectedPlanDigest) {
      throw new CacheCleanupError('cache_plan_changed', '待清理内容已变化，未删除任何文件；请刷新预览后再次确认')
    }
    const result = removeCacheCleanupPlan(planned.entries)
    const outcome = {
      schema: CACHE_CLEANUP_SCHEMA,
      cleanedAt: this._nowIso(),
      planDigest: expectedPlanDigest,
      deleted: result.deleted,
      failures: result.failures,
      complete: result.failures.length === 0,
    }
    this._audit('cache_cleaned', {
      deleted: result.deleted,
      failureCount: result.failures.length,
      complete: outcome.complete,
    })
    return outcome
  }

  _recordPath(key) {
    return path.join(this.dirs.records, `${key}.json`)
  }

  _claimRecord(key, record) {
    const recordPath = this._recordPath(key)
    try {
      const fd = fs.openSync(recordPath, 'wx')
      try {
        fs.writeFileSync(fd, `${JSON.stringify(record, null, 2)}\n`, 'utf8')
        fs.fsyncSync(fd)
      } finally {
        fs.closeSync(fd)
      }
      return { record, recordPath, existing: false }
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      const existing = JSON.parse(fs.readFileSync(recordPath, 'utf8'))
      return { record: existing, recordPath, existing: true }
    }
  }

  _persistRecord(recordPath, record) {
    atomicWriteJson(recordPath, record)
  }

  _resultPath(record) {
    const base = path.basename(record.resultFile || '')
    if (!base || base !== record.resultFile || !base.endsWith('.result.json')) throw new Error('Malformed resultFile in record')
    return { canonical: path.join(this.dirs.results, base), outbox: path.join(this.dirs.outbox, base) }
  }

  _resultObject(taskId, type, status, options = {}) {
    const record = options.record ?? {}
    return {
      schema: RESULT_SCHEMA,
      plugin: PLUGIN_NAME,
      version: this.version,
      taskId: taskId ?? null,
      type: type ?? null,
      sessionId: options.sessionId ?? null,
      status,
      answerSummary: summarizeText(options.answerText ?? '', this.config.answerSummaryMaxChars),
      usage: options.usage ?? { status: 'unavailable', reason: 'task did not run a model turn' },
      error: status === 'failed' ? (options.error ?? { code: 'UNKNOWN', message: 'Task failed' }) : null,
      createdAt: record.taskCreatedAt ?? null,
      startedAt: record.claimedAt ?? null,
      completedAt: this._nowIso(),
      details: options.details ?? {},
    }
  }

  _resultError(error, fallbackCode) {
    return {
      code: error instanceof BridgeTaskError ? error.code : fallbackCode,
      message: sanitizeLogText(error, 1000),
    }
  }

  _failedResult(taskOrCandidate, record, error, fallbackCode) {
    return this._resultObject(taskOrCandidate.taskId ?? null, taskOrCandidate.type ?? null, 'failed', {
      record,
      error: this._resultError(error, fallbackCode),
    })
  }

  _invalidResult(parsed, record) {
    const described = describeInvalidTask(parsed)
    const details = { validation: { code: parsed.error?.code ?? 'INVALID_TASK' } }
    if (record.claimedAt) details.receivedAt = record.claimedAt
    return this._resultObject(described.taskId, described.type, 'failed', {
      record,
      error: { code: parsed.error?.code ?? 'INVALID_TASK', message: parsed.error?.message ?? 'Invalid task envelope' },
      details,
    })
  }

  async _finalize(record, recordPath, result) {
    const targets = this._resultPath(record)
    atomicWriteJson(targets.canonical, result)
    record.state = 'terminal'
    record.phase = 'terminal'
    record.resultStatus = result.status
    record.errorCode = result.error?.code ?? null
    record.completedAt = result.completedAt
    this._persistRecord(recordPath, record)
    atomicWriteJson(targets.outbox, result)
  }

  _archiveInput(filePath, key) {
    try {
      const suffix = `${this.clock()}-${randomBytes(4).toString('hex')}`
      const target = path.join(this.dirs.archive, `${key}-${suffix}.json`)
      fs.renameSync(filePath, target)
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
  }

  async _handleExistingRecord(record, recordPath, filePath, key) {
    this._counters.duplicates += 1
    if (record.state !== 'terminal') {
      // Another task owns execution. Leave this duplicate alone so that the
      // original can finish; a later tick will deliver the same result.
      return
    }
    const targets = this._resultPath(record)
    try {
      let canonical = null
      try {
        const parsed = JSON.parse(fs.readFileSync(targets.canonical, 'utf8'))
        if (isPlainObject(parsed)) canonical = parsed
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error
      }
      if (!canonical) {
        // A terminal record must never be re-executed. Recover the outbox
        // copy if a crash happened between the two writes; otherwise return a
        // stable failure rather than risking a duplicate model request.
        const outbox = readJsonIfExists(targets.outbox)
        if (outbox.exists && isPlainObject(outbox.value)) {
          canonical = outbox.value
          atomicWriteJson(targets.canonical, canonical)
        } else {
          canonical = this._resultObject(record.taskId ?? null, record.type ?? null, 'failed', {
            record,
            error: { code: 'RESULT_STATE_CORRUPT', message: 'Terminal record exists but its saved result is missing' },
          })
        }
      }
      if (!fs.existsSync(targets.outbox)) atomicWriteJson(targets.outbox, canonical)
      this._archiveInput(filePath, key)
      this._audit('duplicate_delivered', { key, taskId: record.taskId ?? null })
    } catch (error) {
      this._setInternalError(error)
      this._audit('duplicate_handling_error', { key, message: error instanceof Error ? error.message.slice(0, 500) : String(error) })
    }
  }

  async _processInboxFile(filePath) {
    let buffer
    try {
      buffer = fs.readFileSync(filePath)
    } catch (error) {
      if (error?.code === 'ENOENT') return
      throw error
    }
    const parsed = parseTaskBuffer(buffer, { maxTaskBytes: this.config.maxTaskBytes, maxPromptChars: this.config.maxPromptChars })
    const rawId = parsed.rawTaskId
    const key = typeof rawId === 'string' && rawId.length > 0 ? `task-${sha256(`task-id\0${rawId}`)}` : `content-${parsed.contentDigest}`
    let resultFile
    if (parsed.ok) resultFile = `${parsed.task.taskId}.result.json`
    else if (isSafeTaskId(rawId)) resultFile = `${rawId}.result.json`
    else resultFile = `invalid-${key.slice(-24)}.result.json`

    const record = {
      schema: 'muse-dsh-bridge.claim/v1',
      recordKey: key,
      taskId: rawId && rawId.length <= 256 ? rawId : null,
      type: parsed.ok ? parsed.task.type : (parsed.rawType ?? null),
      taskCreatedAt: parsed.ok ? parsed.task.createdAt : null,
      resultFile,
      state: 'in-flight',
      phase: 'claimed',
      claimedAt: this._nowIso(),
      pid: process.pid,
      resultStatus: null,
      completedAt: null,
      sessionId: null,
    }
    let claim
    try {
      claim = this._claimRecord(key, record)
    } catch (error) {
      this._setInternalError(error)
      this._audit('claim_error', { key, message: error instanceof Error ? error.message.slice(0, 500) : String(error) })
      return
    }
    if (claim.existing) {
      await this._handleExistingRecord(claim.record, claim.recordPath, filePath, key)
      return
    }

    this._counters.claimed += 1
    if (!parsed.ok) this._counters.invalid += 1
    let result
    try {
      if (!parsed.ok) {
        result = this._invalidResult(parsed, claim.record)
      } else {
        try {
          if (this._draining) {
            result = this._failedResult(parsed.task, claim.record, new BridgeTaskError('TASK_DISABLED', 'Mailbox settings are changing; this task was not started'), 'TASK_DISABLED')
          } else {
            result = await this._executeTask(parsed.task, claim.record, claim.recordPath)
          }
        } catch (error) {
          result = this._failedResult(parsed.task, claim.record, error, 'INTERNAL_ERROR')
          this._audit('task_internal_error', { key, taskId: parsed.task.taskId, message: result.error.message.slice(0, 500) })
        }
      }
      await this._finalize(claim.record, claim.recordPath, result)
      if (result.status === 'done') this._counters.done += 1
      else if (result.status === 'cancelled') this._counters.cancelled += 1
      else this._counters.failed += 1
      this._archiveInput(filePath, key)
    } catch (error) {
      this._setInternalError(error)
      this._audit('finalize_error', { key, message: error instanceof Error ? error.message.slice(0, 500) : String(error) })
    }
  }

  _recoverInterruptedRecords() {
    let names = []
    try {
      names = fs.readdirSync(this.dirs.records).filter((name) => name.endsWith('.json'))
    } catch (error) {
      this._setInternalError(error)
      return
    }
    for (const name of names) {
      const recordPath = path.join(this.dirs.records, name)
      try {
        const record = JSON.parse(fs.readFileSync(recordPath, 'utf8'))
        if (record.state === 'terminal') continue
        if (record.state !== 'in-flight') continue
        const targets = this._resultPath(record)
        let existingResult = null
        try {
          const saved = JSON.parse(fs.readFileSync(targets.canonical, 'utf8'))
          if (isPlainObject(saved) && isTerminalStatus(saved.status)) existingResult = saved
        } catch (error) {
          if (error?.code !== 'ENOENT') existingResult = null
        }
        if (existingResult) {
          record.state = 'terminal'
          record.phase = 'recovered-terminal'
          record.resultStatus = existingResult.status
          record.errorCode = existingResult.error?.code ?? null
          record.completedAt = existingResult.completedAt ?? this._nowIso()
          this._persistRecord(recordPath, record)
          atomicWriteJson(targets.outbox, existingResult)
        } else {
          const result = this._resultObject(record.taskId ?? null, record.type ?? null, 'failed', {
            record,
            error: { code: 'PROCESS_INTERRUPTED', message: 'The previous plugin process stopped before this task reached a terminal state; it was not retried' },
          })
          atomicWriteJson(targets.canonical, result)
          record.state = 'terminal'
          record.phase = 'recovered-interrupted'
          record.resultStatus = 'failed'
          record.errorCode = 'PROCESS_INTERRUPTED'
          record.completedAt = result.completedAt
          this._persistRecord(recordPath, record)
          atomicWriteJson(targets.outbox, result)
        }
        this._counters.recovered += 1
      } catch (error) {
        this._setInternalError(error)
        this._audit('recovery_error', { record: name, message: error instanceof Error ? error.message.slice(0, 500) : String(error) })
      }
    }
  }

  async _executeTask(task, record, recordPath) {
    const switchName = {
      status: 'statusEnabled',
      history: 'historyEnabled',
      create: 'createEnabled',
      followup: 'followupEnabled',
      cancel: 'cancelEnabled',
    }[task.type]
    if (!this._settings.enabled || !switchName || !this._settings[switchName]) {
      return this._failedResult(task, record, new BridgeTaskError('TASK_DISABLED', 'This task type is disabled in Muse mailbox settings'), 'TASK_DISABLED')
    }
    if (task.type === 'status') return this._executeStatus(task, record)
    if (task.type === 'history') return this._executeHistory(task, record)
    if (task.type === 'create') return this._executeCreate(task, record, recordPath)
    if (task.type === 'followup') return this._executeFollowup(task, record, recordPath)
    if (task.type === 'cancel') return this._executeCancel(task, record, recordPath)
    return this._failedResult(task, record, new BridgeTaskError('INVALID_TASK', 'Unsupported task type'), 'INVALID_TASK')
  }

  /**
   * Read the three DSH-native catalogs for status. A missing/failed component
   * is reported as unavailable on just that component; the plugin never fills
   * in a hard-coded preset, model, or permission-mode list.
   */
  async _executionOptionsCatalog() {
    const unavailable = (component, code, message) => {
      this._logger?.warn('execution_catalog_unavailable', { component, code })
      return { available: false, error: { code, message } }
    }
    let agentPresets
    try {
      if (!this.agentPresets || typeof this.agentPresets.remoteExportList !== 'function') {
        throw new BridgeTaskError('AGENT_PRESETS_UNAVAILABLE', 'DSH agent preset catalog is not available')
      }
      const roster = await this.agentPresets.remoteExportList()
      agentPresets = projectAgentPresetCatalog(roster)
    } catch {
      agentPresets = unavailable('agentPresets', 'AGENT_PRESETS_UNAVAILABLE', 'DSH agent preset catalog is unavailable')
    }
    let models
    try {
      if (!this.modelController || typeof this.modelController.catalog !== 'function') {
        throw new BridgeTaskError('MODELS_UNAVAILABLE', 'DSH model catalog is not available')
      }
      const catalog = await this.modelController.catalog()
      models = projectModelCatalog(catalog)
    } catch {
      models = unavailable('models', 'MODELS_UNAVAILABLE', 'DSH model catalog is unavailable')
    }
    let permissionModes
    try {
      if (!this.permissionPresets || typeof this.permissionPresets.catalog !== 'function') {
        throw new BridgeTaskError('PERMISSION_MODES_UNAVAILABLE', 'DSH permission mode catalog is not available')
      }
      const catalog = await this.permissionPresets.catalog()
      permissionModes = projectPermissionModeCatalog(catalog)
    } catch {
      permissionModes = unavailable('permissionModes', 'PERMISSION_MODES_UNAVAILABLE', 'DSH permission mode catalog is unavailable')
    }
    return { agentPresets, models, permissionModes }
  }

  async _executeStatus(task, record) {
    try {
      const executionOptions = await this._executionOptionsCatalog()
      if (task.params.sessionId) {
        const state = await this._getState(task.params.sessionId)
        let archived = null
        try {
          const baseline = await this._getWorkspaces()
          archived = baseline.archivedSessionIds.has(task.params.sessionId)
        } catch {}
        const answer = `session state: ${state?.running === true ? 'running' : 'not running'}`
        return this._resultObject(task.taskId, task.type, 'done', {
          record,
          sessionId: task.params.sessionId,
          answerText: answer,
          usage: { status: 'not_applicable' },
          details: { state, ...(archived === null ? {} : { archived }), executionOptions },
        })
      }
      if (typeof this.sessionController.list !== 'function') {
        throw new BridgeTaskError('SESSION_LIST_UNAVAILABLE', 'SessionController.list is not available')
      }
      const page = await this.sessionController.list({}, AbortSignal.timeout(10000))
      // DSH 0.4.0's public Remote returns SessionListValue `{ items }`. Keep
      // accepting the raw-array and pre-0.4 `{ sessions }` envelopes so older
      // callers/mocks stay compatible.
      const raw = Array.isArray(page)
        ? page
        : Array.isArray(page?.items)
          ? page.items
          : Array.isArray(page?.sessions) ? page.sessions : []
      const { workspaces, ownerBySessionId, archivedSessionIds } = await this._getWorkspaces()
      const allSessions = []
      for (const item of raw) {
        const sessionId = item?.id ?? item?.sessionId
        if (typeof sessionId !== 'string' || !sessionId) continue
        // Subagent sessions are implementation details, not user-mailbox sessions.
        if (sessionId.startsWith('subagent')) continue
        const title = sessionTitle(item)
        const workspaceId = ownerBySessionId.get(sessionId)
          ?? (typeof item.workspaceId === 'string' ? item.workspaceId : null)
        allSessions.push({
          sessionId,
          title,
          workspaceId,
          archived: archivedSessionIds.has(sessionId),
          ...(typeof item.running === 'boolean' ? { running: item.running } : {}),
          ...(typeof item.createdAt === 'string' ? { createdAt: item.createdAt } : {}),
          ...(typeof item.updatedAt === 'string' || (typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt))
            ? { updatedAt: item.updatedAt }
            : {}),
          ...(typeof item.cwd === 'string' ? { cwd: item.cwd } : {}),
        })
      }
      const hideArchivedSessions = this._settings.hideArchivedSessions === true
      const sessions = hideArchivedSessions ? allSessions.filter((item) => !item.archived) : allSessions
      return this._resultObject(task.taskId, task.type, 'done', {
        record,
        answerText: `visible sessions: ${sessions.length}`,
        usage: { status: 'not_applicable' },
        details: {
          listOutput: {
            workspaces,
            sessions,
            hideArchivedSessions,
            totalSessions: allSessions.length,
            hiddenArchivedSessions: allSessions.length - sessions.length,
          },
          executionOptions,
        },
      })
    } catch (error) {
      return this._failedResult(task, record, error, 'STATUS_FAILED')
    }
  }

  /**
   * Passive history read: only SessionController.events is called. It returns
   * bounded human/model dialogue text and never wakes or prompts a Session.
   */
  async _executeHistory(task, record) {
    try {
      const history = await readRecentRounds(this.sessionController, task.params.sessionId, {
        rounds: task.params.rounds,
        maxCharsPerRound: task.params.maxCharsPerRound,
        signal: this._stopController.signal,
      })
      const answerText = history.rounds.length === 0
        ? 'No recent user/assistant dialogue was found.'
        : history.rounds.map((round, index) => (
            `Round ${index + 1}\nQ: ${round.question}\nA: ${round.answer ?? '(no visible assistant text yet)'}`
          )).join('\n\n')
      record.sessionId = task.params.sessionId
      record.phase = 'history-read'
      return this._resultObject(task.taskId, task.type, 'done', {
        record,
        sessionId: task.params.sessionId,
        answerText,
        usage: { status: 'not_applicable' },
        details: { history },
      })
    } catch (error) {
      if (error instanceof HistoryReadError) {
        return this._failedResult(task, record, new BridgeTaskError(error.code, error.message), error.code)
      }
      return this._failedResult(task, record, error, 'HISTORY_FAILED')
    }
  }

  async _getWorkspaces() {
    if (!this.workspaceController || typeof this.workspaceController.follow !== 'function') {
      throw new BridgeTaskError('WORKSPACE_LIST_UNAVAILABLE', 'WorkspaceController.follow is not available')
    }
    const abort = new AbortController()
    const timer = setTimeout(() => abort.abort(new Error('Workspace baseline timed out')), 10000)
    timer.unref?.()
    let iterator
    try {
      iterator = this.workspaceController.follow(abort.signal)[Symbol.asyncIterator]()
      const first = await iterator.next()
      if (first.done || first.value?.type !== 'baseline' || !isPlainObject(first.value.value)) {
        throw new BridgeTaskError('WORKSPACE_LIST_INVALID', 'WorkspaceController.follow did not start with a baseline frame')
      }
      return projectWorkspaceBaseline(first.value.value)
    } finally {
      clearTimeout(timer)
      try {
        await iterator?.return?.()
      } catch {}
    }
  }

  async _getState(sessionId) {
    if (typeof this.sessionController.state !== 'function') throw new BridgeTaskError('STATE_UNAVAILABLE', 'SessionController.state is not available')
    return this.sessionController.state({ sessionId }, AbortSignal.timeout(10000))
  }

  async _requireDefaultWorkspace() {
    const { defaultWorkspaceId, defaultWorkspacePath } = this._settings
    if (!defaultWorkspaceId || !defaultWorkspacePath) {
      throw new BridgeTaskError('DEFAULT_WORKSPACE_REQUIRED', 'No default workspace is configured in Muse mailbox settings')
    }
    const { workspaces } = await this._getWorkspaces()
    const workspace = workspaces.find((item) => item.workspaceId === defaultWorkspaceId)
    const samePath = workspace && path.resolve(String(workspace.path)).toLowerCase() === path.resolve(defaultWorkspacePath).toLowerCase()
    if (!samePath) {
      throw new BridgeTaskError('DEFAULT_WORKSPACE_UNAVAILABLE', 'The configured default workspace is not available')
    }
    return workspace
  }

  _requestedExecutionOptions(task) {
    const requested = {}
    if (task.params.agentPreset !== undefined) requested.agentPreset = task.params.agentPreset
    if (task.params.permissionMode !== undefined) requested.permissionMode = task.params.permissionMode
    if (task.params.model !== undefined) {
      requested.model = {
        provider: task.params.model.provider,
        model: task.params.model.model,
        ...(task.params.model.reasoningEffort === undefined ? {} : { reasoningEffort: task.params.model.reasoningEffort }),
      }
    }
    return requested
  }

  /** Muse-owned defaults for mail tasks only; null follows DSH's own default. */
  _taskDefaultExecutionOptions() {
    const defaults = {}
    if (this._settings.taskDefaultAgentPreset !== null) defaults.agentPreset = this._settings.taskDefaultAgentPreset
    if (this._settings.taskDefaultPermissionMode !== null) defaults.permissionMode = this._settings.taskDefaultPermissionMode
    if (this._settings.taskDefaultModel !== null) {
      defaults.model = {
        provider: this._settings.taskDefaultModel.provider,
        model: this._settings.taskDefaultModel.model,
        ...(this._settings.taskDefaultModel.reasoningEffort === undefined ? {} : { reasoningEffort: this._settings.taskDefaultModel.reasoningEffort }),
      }
    }
    return defaults
  }

  /**
   * Resolve explicit task params over Muse mailbox task defaults. The merged
   * choices are applied only to this task's Session before its prompt.
   *
   * Agent presets use DSH's native create receipt or agent-preset selection.
   * Permission modes use DSH's session preset API. Model choice deliberately
   * uses the live Agent's task-local `model.select()` (never
   * SessionController.selectModel or the host's model settings), so changing a
   * Muse task default can never rewrite DSH's own model preference.
   */
  async _applyExecutionOptions(task, sessionId, record, recordPath, creation = null) {
    const requested = this._requestedExecutionOptions(task)
    const defaults = this._taskDefaultExecutionOptions()
    const effective = { ...defaults, ...requested }
    const sources = {}
    for (const key of Object.keys(effective)) sources[key] = requested[key] === undefined ? 'settings' : 'task'
    const outcome = { requested, defaults, effective, sources, applied: {} }
    record.executionOptions = outcome
    const persist = () => this._persistRecord(recordPath, record)
    persist()

    let liveAgent
    let liveAgentLoaded = false
    const getLiveAgent = async () => {
      if (liveAgentLoaded) return liveAgent
      if (!this.agents || typeof this.agents.get !== 'function') {
        throw new BridgeTaskError('AGENT_UNAVAILABLE', 'The live DSH agent is not available for task-local selection')
      }
      try {
        liveAgent = await this.agents.get(sessionId)
      } catch (error) {
        throw new BridgeTaskError('AGENT_UNAVAILABLE', `The live DSH agent is not available: ${sanitizeLogText(error, 500)}`)
      }
      liveAgentLoaded = true
      if (!liveAgent) throw new BridgeTaskError('AGENT_UNAVAILABLE', 'The live DSH agent is not available for task-local selection')
      return liveAgent
    }

    if (effective.agentPreset !== undefined) {
      if (task.type === 'create') {
        // DSH returns the committed preset from create when one was supplied.
        // Prefer that receipt over echoing the request back as if confirmed.
        const committed = typeof creation?.agentPreset === 'string' && creation.agentPreset
          ? creation.agentPreset
          : effective.agentPreset
        outcome.applied.agentPreset = { value: committed, via: 'session-create' }
        persist()
      } else {
        if (!this.agentPresets || typeof this.agentPresets.select !== 'function') {
          throw new BridgeTaskError('AGENT_PRESET_UNAVAILABLE', 'DSH agent preset selection is not available')
        }
        const agent = await getLiveAgent()
        let committed
        try {
          committed = await this.agentPresets.select(agent, effective.agentPreset)
        } catch (error) {
          const code = error?.code === 'agent-preset/locked' ? 'AGENT_PRESET_LOCKED' : 'AGENT_PRESET_APPLY_FAILED'
          throw new BridgeTaskError(code, `Agent preset could not be applied: ${sanitizeLogText(error, 500)}`)
        }
        const selected = typeof committed === 'string' && committed
          ? committed
          : (isPlainObject(committed) && typeof committed.id === 'string' && committed.id ? committed.id : effective.agentPreset)
        outcome.applied.agentPreset = { value: selected, via: 'session-select' }
        persist()
      }
    }

    if (effective.model !== undefined) {
      if (!this.llm || typeof this.llm.isModelInCatalog !== 'function' || typeof this.llm.resolveCallConfig !== 'function') {
        throw new BridgeTaskError('MODEL_SELECTION_UNAVAILABLE', 'DSH model validation is not available for task-local selection')
      }
      const selected = { ...effective.model }
      const agent = await getLiveAgent()
      if (!agent.model || typeof agent.model.select !== 'function') {
        throw new BridgeTaskError('MODEL_SELECTION_UNAVAILABLE', 'The live DSH agent does not expose task-local model selection')
      }
      try {
        if (!await this.llm.isModelInCatalog(selected.provider, selected.model)) {
          throw new BridgeTaskError('MODEL_SELECTION_FAILED', 'The selected model is not available in DSH')
        }
        await this.llm.resolveCallConfig(selected)
        // Task-local durable selection on this live Agent only. Unlike the
        // RPC's selectModel this never saves a host or DSH default model.
        await agent.model.select(selected)
      } catch (error) {
        if (error instanceof BridgeTaskError) throw error
        throw new BridgeTaskError('MODEL_SELECTION_FAILED', `Model could not be selected: ${sanitizeLogText(error, 500)}`)
      }
      const applied = {}
      const committed = isPlainObject(selected) ? selected : effective.model
      for (const key of ['provider', 'model', 'reasoningEffort']) {
        if (typeof committed[key] === 'string' && committed[key]) applied[key] = committed[key]
      }
      outcome.applied.model = Object.keys(applied).length > 0 ? applied : { ...effective.model }
      persist()
    }

    if (effective.permissionMode !== undefined) {
      if (!this.permissionPresets || typeof this.permissionPresets.setPreset !== 'function') {
        throw new BridgeTaskError('PERMISSION_MODE_UNAVAILABLE', 'DSH permission mode selection is not available')
      }
      let reply
      try {
        reply = await this.permissionPresets.setPreset({ sessionId, preset: effective.permissionMode })
      } catch (error) {
        throw new BridgeTaskError('PERMISSION_MODE_APPLY_FAILED', `Permission mode could not be applied: ${sanitizeLogText(error, 500)}`)
      }
      const currentValue = typeof reply?.currentValue === 'string' ? reply.currentValue : effective.permissionMode
      outcome.applied.permissionMode = { value: currentValue }
      persist()
    }
    return outcome
  }

  async _executeCreate(task, record, recordPath) {
    if (typeof this.sessionController.create !== 'function') throw new BridgeTaskError('CREATE_UNAVAILABLE', 'SessionController.create is not available')
    const request = {}
    const explicitCwd = typeof task.params.cwd === 'string' && task.params.cwd.length > 0
    if (explicitCwd) {
      // SessionController.create only groups a Session when workspaceId is
      // present; a bare cwd is just the Session directory. Resolve the
      // existing directory through the WorkspaceController's idempotent
      // get-or-register API first, without creating the directory.
      const requestedCwd = task.params.cwd
      if (!path.isAbsolute(requestedCwd)) {
        return this._failedResult(task, record, new BridgeTaskError('EXPLICIT_WORKSPACE_UNAVAILABLE', 'Explicit cwd must be an absolute path to an existing directory'), 'EXPLICIT_WORKSPACE_UNAVAILABLE')
      }
      if (!this.workspaceController || typeof this.workspaceController.create !== 'function') {
        return this._failedResult(task, record, new BridgeTaskError('WORKSPACE_REGISTER_UNAVAILABLE', 'WorkspaceController.create is not available to group an explicit cwd'), 'WORKSPACE_REGISTER_UNAVAILABLE')
      }
      let registration
      try {
        registration = await this.workspaceController.create(
          { path: requestedCwd },
          AbortSignal.any([this._stopController.signal, AbortSignal.timeout(20000)]),
        )
      } catch (error) {
        const code = typeof error?.code === 'string' && /^workspace\//.test(error.code) ? error.code : 'WORKSPACE_REGISTRATION_FAILED'
        return this._failedResult(task, record, new BridgeTaskError('EXPLICIT_WORKSPACE_UNAVAILABLE', `Explicit cwd is not registered: ${sanitizeLogText(error, 300)} (${code})`), 'EXPLICIT_WORKSPACE_UNAVAILABLE')
      }
      const workspace = registration?.workspace
      if (!workspace || typeof workspace.workspaceId !== 'string' || workspace.workspaceId.length === 0 || typeof workspace.path !== 'string' || workspace.path.length === 0) {
        return this._failedResult(task, record, new BridgeTaskError('WORKSPACE_REGISTRATION_FAILED', 'WorkspaceController.create returned no usable workspace'), 'WORKSPACE_REGISTRATION_FAILED')
      }
      request.workspaceId = workspace.workspaceId
      record.workspaceAssignment = {
        kind: 'explicit',
        workspaceId: workspace.workspaceId,
        workspacePath: workspace.path,
        requestedCwd,
        workspaceCreated: registration.created === true,
      }
    } else {
      let defaultWorkspace
      try {
        defaultWorkspace = await this._requireDefaultWorkspace()
      } catch (error) {
        return this._failedResult(task, record, error, 'DEFAULT_WORKSPACE_REQUIRED')
      }
      // DSH attaches a new Session to a workspace only when workspaceId is
      // supplied. Passing a matching cwd alone leaves the Session ungrouped.
      request.workspaceId = defaultWorkspace.workspaceId
      record.workspaceAssignment = {
        kind: 'default',
        workspaceId: defaultWorkspace.workspaceId,
        workspacePath: defaultWorkspace.path,
      }
    }
    // Explicit params win. Otherwise use Muse's task default if configured;
    // when both are absent, omit the field so DSH resolves its own default.
    const preset = task.params.agentPreset !== undefined
      ? task.params.agentPreset
      : this._settings.taskDefaultAgentPreset
    if (preset !== null) request.agentPreset = preset
    let created
    try {
      created = await this.sessionController.create(
        request,
        AbortSignal.any([this._stopController.signal, AbortSignal.timeout(20000)]),
      )
    } catch (error) {
      if (explicitCwd && record.workspaceAssignment?.workspaceCreated === true && typeof this.workspaceController.delete === 'function') {
        try {
          await this.workspaceController.delete(
            { workspaceId: record.workspaceAssignment.workspaceId },
            AbortSignal.timeout(10000),
          )
        } catch {}
      }
      return this._failedResult(task, record, error, 'CREATE_FAILED')
    }
    if (this._draining || !this._settings.enabled || this._stopController.signal.aborted) {
      return this._failedResult(task, record, new BridgeTaskError('TASK_DISABLED', 'Mailbox settings changed before the new session could receive its prompt'), 'TASK_DISABLED')
    }
    if (!created || typeof created.sessionId !== 'string' || !created.sessionId) {
      return this._failedResult(task, record, new BridgeTaskError('CREATE_RESULT_INVALID', 'SessionController.create returned no sessionId'), 'CREATE_RESULT_INVALID')
    }
    record.sessionId = created.sessionId
    record.phase = 'session-created'
    this._persistRecord(recordPath, record)
    return this._runPromptOnSession(task, created.sessionId, task.params.prompt, task.params.mode, record, recordPath, created)
  }

  async _executeFollowup(task, record, recordPath) {
    const { sessionId } = task.params
    try {
      await this._requireDefaultWorkspace()
    } catch (error) {
      return this._failedResult(task, record, error, 'DEFAULT_WORKSPACE_REQUIRED')
    }
    let state
    try {
      state = await this._getState(sessionId)
    } catch (error) {
      return this._failedResult(task, record, error, 'STATE_QUERY_FAILED')
    }
    if (!state || state.running === true || (Array.isArray(state.queue) && state.queue.length > 0)) {
      return this._failedResult(task, record, new BridgeTaskError('SESSION_BUSY', 'Session already has a running or queued turn'), 'SESSION_BUSY')
    }
    record.sessionId = sessionId
    record.phase = 'followup-starting'
    this._persistRecord(recordPath, record)
    return this._runPromptOnSession(task, sessionId, task.params.prompt, task.params.mode, record, recordPath)
  }

  async _withDeadline(promise, deadline, code, message) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw new BridgeTaskError(code, message)
    let timer
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new BridgeTaskError(code, message)), remaining)
      timer.unref?.()
    })
    try {
      return await Promise.race([promise, timeout])
    } finally {
      clearTimeout(timer)
    }
  }

  async _openFollow(sessionId, baselineCursor) {
    const abort = new AbortController()
    let rejectSnapshot
    let resolveSnapshot
    const snapshot = new Promise((resolve, reject) => {
      resolveSnapshot = resolve
      rejectSnapshot = reject
    })
    const onStop = () => abort.abort(new Error('Mailbox plugin is stopping'))
    if (this._stopController.signal.aborted) onStop()
    else this._stopController.signal.addEventListener('abort', onStop, { once: true })

    let observer = null
    const task = (async () => {
      let first = true
      try {
        const stream = this.sessionController.follow({
          address: { kind: 'session', sessionId },
          activate: true,
          assistantStream: true,
          maxMessages: 50,
        }, abort.signal)
        for await (const frame of stream) {
          if (first) {
            first = false
            if (!frame || frame.type !== 'snapshot') throw new Error('Session follow did not begin with a snapshot')
            observer = baselineCursor === null ? new TurnObserver(frame.cursor) : new TurnObserver(baselineCursor)
            if (baselineCursor !== null) {
              for (const record of Array.isArray(frame.records) ? frame.records : []) observer.ingest(record)
            }
            resolveSnapshot({ frame, observer })
          } else if (frame && frame.type === 'event') {
            observer?.ingest(frame.event)
          } else if (frame && frame.type === 'assistant-stream') {
            observer?.ingestStream(frame)
          }
        }
        if (first) throw new Error('Session follow ended before delivering a snapshot')
      } catch (error) {
        if (first) {
          rejectSnapshot(error)
        } else if (!abort.signal.aborted) {
          this._audit('follow_error', { sessionId, message: error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500) })
        }
      }
    })()
    return { abort, task, snapshot, baselineCursor, observer: () => observer, removeStopListener: () => this._stopController.signal.removeEventListener('abort', onStop) }
  }

  async _closeFollow(handle) {
    if (!handle) return
    handle.removeStopListener()
    handle.abort.abort()
    await Promise.race([handle.task, delay(2000)])
  }

  async _backfillEvents(sessionId, observer) {
    if (typeof this.sessionController.events !== 'function') return
    try {
      const page = await this.sessionController.events(
        { address: { kind: 'session', sessionId }, maxMessages: 500 },
        AbortSignal.timeout(5000),
      )
      for (const record of Array.isArray(page?.records) ? page.records : []) observer.ingest(record)
    } catch (error) {
      this._audit('events_backfill_error', { sessionId, message: error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500) })
    }
  }

  async _waitForTerminal(observer, sessionId, afterSeq) {
    let sawRunning = false
    let lastState = null
    let consecutiveWaitErrors = 0
    // DSH owns the lifetime of a turn. The mailbox keeps observing until a
    // durable terminal event, explicit cancellation by the user/Muse, or
    // plugin shutdown; it never imposes its own token/time/output limit.
    while (true) {
      if (this._stopController.signal.aborted) throw new BridgeTaskError('PLUGIN_STOPPED', 'Mailbox plugin is stopping')
      const slice = 1000
      let waited
      try {
        waited = await this.sessionController.wait(
          { sessionId, timeoutMs: slice, afterSeq, maxMessages: 50 },
          AbortSignal.any([this._stopController.signal, AbortSignal.timeout(slice + 5000)]),
        )
        consecutiveWaitErrors = 0
      } catch (error) {
        if (this._stopController.signal.aborted) throw new BridgeTaskError('PLUGIN_STOPPED', 'Mailbox plugin is stopping')
        consecutiveWaitErrors += 1
        this._audit('wait_error', { sessionId, message: error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500) })
        if (consecutiveWaitErrors >= 3) throw new BridgeTaskError('WAIT_FAILED', 'SessionController.wait failed repeatedly')
        await delay(50)
        continue
      }
      if (waited?.state) {
        lastState = waited.state
        if (waited.state.running === true) sawRunning = true
      }
      if (Array.isArray(waited?.output?.records)) {
        for (const record of waited.output.records) observer.ingest(record)
      }
      if (waited?.reason === 'input-required') {
        // A mailbox-owned turn may pause in the approval/user-questions
        // waterfall. Our prepended listener settles the request itself; the
        // restored running state will be seen by a later wait call. Requests
        // not owned by this plugin still take the legacy fail-closed path.
        if (this._hasPendingInput(sessionId)) {
          await delay(25)
          continue
        }
        return { kind: 'input-required', state: lastState }
      }
      if (observer.lastTurnEnd) return { kind: 'terminal', state: lastState }

      if (waited?.reason === 'idle' && (sawRunning || observer.assistantMessages > 0)) {
        const graceEnd = Date.now() + this.config.settleGraceMs
        while (Date.now() < graceEnd && !observer.lastTurnEnd) await delay(20)
        if (observer.lastTurnEnd) return { kind: 'terminal', state: lastState }
        await this._backfillEvents(sessionId, observer)
        if (observer.lastTurnEnd) return { kind: 'terminal', state: lastState }
        return { kind: 'idle-without-terminal', state: lastState }
      }
      if (waited?.reason === 'idle') await delay(25)
    }
  }

  async _runPromptOnSession(task, sessionId, prompt, mode, record, recordPath, creation = null) {
    let follow = null
    let observer = null
    let claim = null
    let promptAccepted = false
    const base = { record, sessionId }
    const fail = (error, details = {}) => this._resultObject(task.taskId, task.type, 'failed', {
      ...base,
      answerText: observer?.answerText ?? '',
      usage: observer?.usage,
      error: this._resultError(error, 'PROMPT_FAILED'),
      details: { promptAccepted, ...(record.executionOptions ? { executionOptions: record.executionOptions } : {}), ...details },
    })
    try {
      if (this._draining || !this._settings.enabled || this._stopController.signal.aborted) {
        return fail(new BridgeTaskError('TASK_DISABLED', 'Mailbox settings changed before this task claimed its turn'), { phase: 'settings-changed' })
      }
      claim = this._beginTurnClaim(task, sessionId)
      if (!claim) {
        return fail(new BridgeTaskError('SESSION_BUSY', 'This mailbox plugin is already running a turn for the session'), { phase: 'claim' })
      }
      follow = await this._openFollow(sessionId, null)
      let snapshotInfo
      try {
        snapshotInfo = await this._withDeadline(follow.snapshot, Date.now() + 20000, 'FOLLOW_SNAPSHOT_TIMEOUT', 'Timed out waiting for the pre-prompt follow snapshot')
      } catch (error) {
        return fail(error, { phase: 'follow-snapshot' })
      }
      observer = snapshotInfo.observer
      const baselineCursor = snapshotInfo.frame.cursor
      record.observationMountedAt = this._nowIso()
      try {
        await this._applyExecutionOptions(task, sessionId, record, recordPath, creation)
      } catch (error) {
        return fail(error, { phase: 'execution-options' })
      }
      record.phase = 'prompt-calling'
      this._persistRecord(recordPath, record)

      if (this._draining || !this._settings.enabled || this._stopController.signal.aborted) {
        return fail(new BridgeTaskError('TASK_DISABLED', 'Mailbox settings changed before the prompt could be submitted'), { phase: 'settings-changed' })
      }
      const requestId = randomUUID()
      record.promptRequestId = requestId
      this._persistRecord(recordPath, record)
      let promptReply
      try {
        // Bound only the RPC acknowledgement; once accepted, the turn itself
        // has no mailbox-imposed deadline.
        const promptTimeout = 20000
        promptReply = await this.sessionController.prompt(
          { requestId, sessionId, mode, content: [{ type: 'text', text: prompt }] },
          AbortSignal.any([this._stopController.signal, AbortSignal.timeout(promptTimeout)]),
        )
      } catch (error) {
        return fail(error, { phase: 'prompt-call' })
      }
      if (promptReply?.accepted !== true) {
        return fail(new BridgeTaskError('PROMPT_NOT_ACCEPTED', 'SessionController.prompt did not accept the request'), { phase: 'prompt-call' })
      }
      promptAccepted = true
      record.phase = 'awaiting-terminal'
      record.promptAcceptedAt = this._nowIso()
      this._persistRecord(recordPath, record)

      let outcome
      try {
        outcome = await this._waitForTerminal(observer, sessionId, baselineCursor)
      } catch (error) {
        return fail(error, { phase: 'awaiting-terminal' })
      }
      const state = outcome.state ?? null
      if (outcome.kind === 'input-required') {
        return fail(new BridgeTaskError('INPUT_REQUIRED', 'Session is waiting for user input; the mailbox does not answer approvals/questions'), {
          state,
          pendingInput: state?.pendingInput ?? [],
        })
      }
      if (outcome.kind !== 'terminal') {
        return fail(new BridgeTaskError('NO_TERMINAL_EVENT', 'Session became idle without a durable turn/end event'), {
          state,
          phase: 'awaiting-terminal',
        })
      }
      return this._resultFromTerminal(task, record, sessionId, observer, state)
    } finally {
      this._endTurnClaim(claim)
      await this._closeFollow(follow)
    }
  }

  _resultFromTerminal(task, record, sessionId, observer, state) {
    const end = observer.lastTurnEnd
    const reason = end?.reason ?? null
    const common = {
      record,
      sessionId,
      answerText: observer.answerText,
      usage: observer.usage,
      details: {
        turnEndSeq: end?.seq ?? null,
        turnEndReason: reason,
        observedState: state,
        assistantMessages: observer.assistantMessages,
        toolCallsObserved: observer.toolCalls,
        ...(record.executionOptions ? { executionOptions: record.executionOptions } : {}),
        ...(record.workspaceAssignment ? { workspaceAssignment: record.workspaceAssignment } : {}),
      },
    }
    if (reason?.kind === 'completed') {
      return this._resultObject(task.taskId, task.type, 'done', common)
    }
    if (reason?.kind === 'aborted' && reason.reason?.kind === 'user') {
      return this._resultObject(task.taskId, task.type, 'cancelled', common)
    }
    const code = reason?.kind === 'aborted' ? 'TURN_ABORTED' : reason?.kind === 'error' ? 'TURN_ERROR' : 'TURN_NOT_COMPLETED'
    return this._resultObject(task.taskId, task.type, 'failed', {
      ...common,
      error: { code, message: `Turn ended without successful completion (${reason?.kind ?? 'missing reason'})` },
    })
  }

  async _executeCancel(task, record, recordPath) {
    const { sessionId } = task.params
    let stateBefore
    try {
      stateBefore = await this._getState(sessionId)
    } catch (error) {
      return this._failedResult(task, record, error, 'STATE_QUERY_FAILED')
    }
    if (stateBefore?.running !== true) {
      return this._failedResult(task, record, new BridgeTaskError('NOT_RUNNING', 'Session has no running turn to cancel'), 'NOT_RUNNING')
    }
    if (typeof this.sessionController.cancel !== 'function') throw new BridgeTaskError('CANCEL_UNAVAILABLE', 'SessionController.cancel is not available')
    let follow = null
    let observer = null
    try {
      follow = await this._openFollow(sessionId, stateBefore.cursor)
      let snap
      try {
        snap = await this._withDeadline(follow.snapshot, Date.now() + 20000, 'FOLLOW_SNAPSHOT_TIMEOUT', 'Timed out waiting for cancel follow snapshot')
        observer = snap.observer
      } catch (error) {
        return this._failedResult(task, record, error, 'FOLLOW_SNAPSHOT_TIMEOUT')
      }
      const base = { record, sessionId, answerText: observer.answerText, usage: observer.usage }
      const fail = (error, details = {}) => this._resultObject(task.taskId, task.type, 'failed', {
        ...base,
        error: this._resultError(error, 'CANCEL_FAILED'),
        details,
      })
      let reply
      try {
        reply = await this.sessionController.cancel({ sessionId }, AbortSignal.any([this._stopController.signal, AbortSignal.timeout(10000)]))
      } catch (error) {
        return fail(error, { phase: 'cancel-call' })
      }
      if (reply?.accepted !== true) return fail(new BridgeTaskError('CANCEL_REJECTED', 'SessionController.cancel did not accept the request'), { phase: 'cancel-call' })
      record.cancelRequestedAt = this._nowIso()
      record.phase = 'cancel-accepted'
      this._persistRecord(recordPath, record)

      let outcome
      try {
        outcome = await this._waitForTerminal(observer, sessionId, stateBefore.cursor)
      } catch (error) {
        return fail(error, { phase: 'cancel-awaiting-terminal' })
      }
      const state = outcome.state ?? null
      if (outcome.kind === 'input-required') {
        return fail(new BridgeTaskError('INPUT_REQUIRED', 'Session is waiting for user input; cancellation was not confirmed'), { state })
      }
      if (outcome.kind !== 'terminal') return fail(new BridgeTaskError('CANCEL_NOT_CONFIRMED', 'Cancellation did not produce a terminal turn/end event'), { state })
      const reason = observer.lastTurnEnd?.reason ?? null
      if (reason?.kind === 'aborted' && reason.reason?.kind === 'user') {
        return this._resultObject(task.taskId, task.type, 'cancelled', {
          record,
          sessionId,
          answerText: observer.answerText,
          usage: observer.usage,
          details: {
            cancelRequestedAt: record.cancelRequestedAt,
            turnEndSeq: observer.lastTurnEnd?.seq ?? null,
            turnEndReason: reason,
            observedState: state,
            assistantMessages: observer.assistantMessages,
            toolCallsObserved: observer.toolCalls,
          },
        })
      }
      return fail(new BridgeTaskError('CANCEL_NOT_OBSERVED', `Turn ended but not as a user abort (${reason?.kind ?? 'missing reason'})`), {
        state,
        turnEndSeq: observer.lastTurnEnd?.seq ?? null,
        turnEndReason: reason,
      })
    } finally {
      await this._closeFollow(follow)
    }
  }
}
