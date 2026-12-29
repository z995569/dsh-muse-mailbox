import path from 'node:path'

const clone = (value) => JSON.parse(JSON.stringify(value))
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function createQueue() {
  const items = []
  const waiters = []
  let closed = false
  return {
    push(item) {
      if (closed) return
      const waiter = waiters.shift()
      if (waiter) waiter.finish({ done: false, value: item })
      else items.push(item)
    },
    close() {
      closed = true
      while (waiters.length > 0) waiters.shift().finish({ done: true })
    },
    next(signal) {
      if (items.length > 0) return Promise.resolve({ done: false, value: items.shift() })
      if (closed || signal?.aborted) return Promise.resolve({ done: true })
      return new Promise((resolve) => {
        let settled = false
        const onAbort = () => finish({ done: true })
        const finish = (result) => {
          if (settled) return
          settled = true
          const index = waiters.indexOf(entry)
          if (index >= 0) waiters.splice(index, 1)
          signal?.removeEventListener('abort', onAbort)
          resolve(result)
        }
        const entry = { finish }
        waiters.push(entry)
        signal?.addEventListener('abort', onAbort, { once: true })
      })
    },
  }
}

/**
 * In-memory WorkspaceController follow() stream shaped like DSH 0.4.0.
 * Membership is explicit on the fake sessions; no path-based guessing.
 */
export class FakeWorkspaceController {
  constructor(sessionController) {
    this.sessionController = sessionController
    this.followCalls = 0
    this.registrationCounter = 0
    this.archivedSessionIds = []
    this.workspaces = [{
      workspaceId: 'workspace-test',
      title: 'Test Workspace',
      defaultEnvironmentId: 'env-test',
      path: 'C:/synthetic/workspace-test',
      createdAt: '2026-12-27T12:00:00.000Z',
      updatedAt: '2026-12-27T12:00:00.000Z',
    }]
    this.environments = [{
      environmentId: 'env-test',
      resources: [{ kind: 'dir', path: 'C:/synthetic/workspace-test' }],
      createdAt: '2026-12-27T12:00:00.000Z',
      updatedAt: '2026-12-27T12:00:00.000Z',
    }]
  }

  addWorkspace({ workspaceId, title, path: directory }) {
    const environmentId = `env-${workspaceId}`
    this.workspaces.push({
      workspaceId,
      title,
      defaultEnvironmentId: environmentId,
      path: directory,
      createdAt: '2026-12-27T12:00:00.000Z',
      updatedAt: '2026-12-27T12:00:00.000Z',
    })
    this.environments.push({
      environmentId,
      resources: [{ kind: 'dir', path: directory }],
      createdAt: '2026-12-27T12:00:00.000Z',
      updatedAt: '2026-12-27T12:00:00.000Z',
    })
  }

  // DSH workspaceController.create is a get-or-register operation for an
  // existing real directory. It never creates a folder and never attaches
  // existing ungrouped sessions. The service checks filesystem existence;
  // this deterministic fake only models registry identity and membership.
  async create(request) {
    const wanted = path.resolve(request.path).toLowerCase()
    const existing = this.workspaces.find((item) => path.resolve(item.path).toLowerCase() === wanted)
    if (existing) return { workspace: clone(existing), created: false }
    const workspaceId = `workspace-registered-${++this.registrationCounter}`
    const workspace = {
      workspaceId,
      title: path.basename(path.resolve(request.path)),
      defaultEnvironmentId: `env-${workspaceId}`,
      path: path.resolve(request.path),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }
    this.workspaces.push(workspace)
    this.environments.push({
      environmentId: workspace.defaultEnvironmentId,
      resources: [{ kind: 'dir', path: workspace.path }],
      createdAt: workspace.createdAt,
      updatedAt: workspace.updatedAt,
    })
    return { workspace: clone(workspace), created: true }
  }

  async delete(request) {
    const index = this.workspaces.findIndex((item) => item.workspaceId === request.workspaceId)
    if (index < 0) throw new Error(`workspace not found: ${request.workspaceId}`)
    if ([...this.sessionController.sessions.values()].some((session) => session.workspaceId === request.workspaceId)) {
      throw new Error('workspace is not empty')
    }
    const [removed] = this.workspaces.splice(index, 1)
    this.environments = this.environments.filter((item) => item.environmentId !== removed.defaultEnvironmentId)
    return { deleted: true }
  }

  async *follow(signal) {
    this.followCalls += 1
    const sessions = [...this.sessionController.sessions.values()]
    yield {
      type: 'baseline',
      value: {
        items: this.workspaces.map((workspace) => ({
          ...clone(workspace),
          sessionIds: sessions
            .filter((session) => session.workspaceId === workspace.workspaceId && !session.id.startsWith('subagent'))
            .map((session) => session.id),
        })),
        environments: clone(this.environments),
        archivedSessionIds: clone(this.archivedSessionIds),
        pinnedSessionIds: [],
      },
    }
    if (signal?.aborted) return
  }
}

/**
 * Deterministic in-memory SessionController shaped like DSH 0.4.0's real
 * controller. No network, credentials or host are involved.
 */
export class FakeSessionController {
  constructor(options = {}) {
    this.options = options
    this.sessions = new Map()
    this.promptCalls = []
    this.createCalls = []
    this.cancelCalls = []
    this.listCalls = 0
    this._counter = 0
    this.workspaceController = new FakeWorkspaceController(this)
  }

  _newSession(id, extra = {}) {
    const now = Date.now()
    const session = {
      id,
      title: '',
      workspaceId: 'workspace-test',
      updatedAt: now,
      state: { cursor: 0, active: true, running: false, queue: [], pendingInput: [] },
      events: [],
      subscribers: new Set(),
      timers: [],
      behavior: null,
      ...extra,
    }
    this.sessions.set(id, session)
    return session
  }

  _get(sessionId) {
    const session = this.sessions.get(sessionId)
    if (!session) throw new Error(`Unknown test session: ${sessionId}`)
    return session
  }

  _state(session) {
    return clone(session.state)
  }

  _emit(session, type, data) {
    const event = { seq: ++session.state.cursor, type, data }
    session.events.push(event)
    for (const subscriber of session.subscribers) subscriber.push(event)
    return event
  }

  /**
   * Deliver one transient assistant-stream frame to active followers. The
   * frame uses the real DSH 0.4.0 wrapper: {type:'assistant-stream', frame}.
   */
  pushAssistantStream(sessionId, frame) {
    const session = this._get(sessionId)
    for (const subscriber of session.subscribers) {
      subscriber.push({ type: 'assistant-stream', frame: clone(frame) })
    }
  }

  _finishCompleted(session) {
    const behavior = session.behavior ?? {}
    session.state.running = false
    session.state.queue = []
    session.state.pendingInput = []
    session.turnNumber = (session.turnNumber ?? 0) + 1
    this._emit(session, 'assistant/message', {
      turn: session.turnNumber,
      step: 1,
      message: {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'this must not become answerSummary' },
          { type: 'text', text: behavior.answer ?? `收到-${this.promptCalls.length}` },
        ],
      },
      ...(behavior.usage === null ? {} : {
        usage: behavior.usage ?? {
          inputTokens: 10,
          outputTokens: 4,
          cacheReadTokens: 3,
          cacheWriteTokens: 2,
          reasoningTokens: 1,
          totalTokens: 19,
        },
      }),
    })
    this._emit(session, 'turn/end', { turn: session.turnNumber, step: 1, reason: { kind: 'completed' } })
  }

  async create(request) {
    this.createCalls.push(clone(request))
    if (request.cwd !== undefined && request.workspaceId !== undefined) throw new Error('session.create accepts workspaceId or cwd, not both')
    let location = {}
    if (request.workspaceId !== undefined) {
      const workspace = this.workspaceController.workspaces.find((item) => item.workspaceId === request.workspaceId)
      if (!workspace) throw new Error(`workspace not found: ${request.workspaceId}`)
      location = { workspaceId: workspace.workspaceId, cwd: workspace.path }
    } else if (request.cwd !== undefined) {
      // DSH only attaches a workspaceId request; a bare cwd stays ungrouped.
      location = { workspaceId: null, cwd: request.cwd }
    }
    const session = this._newSession(`session-${++this._counter}`, { behavior: this.options.behavior ?? { kind: 'complete' }, ...location })
    return {
      sessionId: session.id,
      ...(request.agentPreset === undefined ? {} : { agentPreset: request.agentPreset }),
    }
  }

  addSyntheticSession(session) {
    return this.sessions.set(session.id, session)
  }

  async list() {
    this.listCalls += 1
    return {
      items: [...this.sessions.values()].map((session) => ({
        agentAvailable: true,
        formatStatus: 'current',
        sessionId: session.id,
        updatedAt: session.updatedAt,
        running: session.state.running,
        blank: false,
        ...(session.cwd === undefined ? {} : { cwd: session.cwd }),
        projections: {
          kind: 'sequenced',
          asOfSeq: session.state.cursor,
          values: { title: session.title ? session.title : null },
        },
      })),
    }
  }

  async state(request) {
    return this._state(this._get(request.sessionId))
  }

  async *follow(request, signal) {
    const session = this._get(request.address.sessionId)
    const queue = createQueue()
    session.subscribers.add(queue)
    try {
      yield {
        type: 'snapshot',
        header: { id: session.id, sessionId: session.id },
        cursor: session.state.cursor,
        records: session.events.map((event) => ({ type: 'event', event })),
        hasMore: false,
        projections: {},
      }
      while (!signal?.aborted) {
        const next = await queue.next(signal)
        if (next.done) break
        // Durable events arrive as {type:'event',event}; transient stream
        // frames arrive directly as {type:'assistant-stream',frame}.
        if (next.value?.type === 'assistant-stream') yield next.value
        else yield { type: 'event', event: next.value }
      }
    } finally {
      session.subscribers.delete(queue)
      queue.close()
    }
  }

  async prompt(request, signal) {
    this.promptCalls.push(clone(request))
    const session = this._get(request.sessionId)
    const behavior = session.behavior ?? {}
    if (session.state.running || session.state.queue.length > 0) throw new Error('test session is busy')
    if (behavior.kind === 'promptReject') return { accepted: false }
    session.state.running = true
    session.state.active = true
    session.state.pendingInput = []
    this._emit(session, 'user/message', {
      turn: (session.turnNumber ?? 0) + 1,
      content: request.content,
      requestId: request.requestId,
    })
    if (behavior.kind === 'input-required') {
      session.state.pendingInput = ['approval']
      return { accepted: true }
    }
    if (behavior.kind !== 'hang') {
      const timer = setTimeout(() => {
        if (session.state.running && session.state.pendingInput.length === 0) this._finishCompleted(session)
      }, behavior.delayMs ?? 5)
      session.timers.push(timer)
      if (behavior.kind === 'complete-without-usage') session.behavior.usage = null
    }
    return { accepted: true }
  }

  async cancel(request) {
    this.cancelCalls.push(clone(request))
    const session = this._get(request.sessionId)
    const behavior = session.behavior ?? {}
    if (behavior.kind === 'cancelReject') return { accepted: false }
    if (!session.state.running) return { accepted: false }
    const timer = setTimeout(() => {
      if (!session.state.running) return
      session.state.running = false
      session.state.queue = []
      session.state.pendingInput = []
      session.turnNumber = (session.turnNumber ?? 0) + 1
      this._emit(session, 'assistant/message', {
        turn: session.turnNumber,
        step: 1,
        message: { role: 'assistant', content: [{ type: 'text', text: behavior.partialAnswer ?? '部分正文已经输出，但尚未完成。' }] },
        interrupted: true,
      })
      this._emit(session, 'turn/end', { turn: session.turnNumber, step: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } })
    }, behavior.cancelDelayMs ?? 2)
    session.timers.push(timer)
    return { accepted: true }
  }

  async wait(request, signal) {
    const session = this._get(request.sessionId)
    const started = Date.now()
    const timeoutMs = request.timeoutMs ?? 100
    for (;;) {
      const state = this._state(session)
      const records = session.events.filter((event) => event.seq > (request.afterSeq ?? 0)).slice(-(request.maxMessages ?? 50))
      if (state.pendingInput.length > 0) return { reason: 'input-required', state, output: { records, truncated: false } }
      if (!state.running) return { reason: 'idle', state, output: { records, truncated: false } }
      if (Date.now() - started >= timeoutMs) return { reason: 'timeout', state, output: { records, truncated: false } }
      if (signal?.aborted) throw signal.reason ?? new Error('aborted')
      await delay(Math.min(2, timeoutMs))
    }
  }

  async events(request) {
    const session = this._get(request.address.sessionId)
    return { records: session.events.slice(-(request.maxMessages ?? 500)).map((event) => ({ type: 'event', event })), truncated: false }
  }
}

export function stopFakeTimers(controller) {
  for (const session of controller.sessions.values()) {
    for (const timer of session.timers) clearTimeout(timer)
  }
}
