import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MailboxService } from '../lib/mailbox-service.js'
import {
  INPUT_PENDING_SCHEMA,
  INPUT_REPLY_SCHEMA,
  skippedAnswers,
  snapshotQuestions,
  validateInputReply,
} from '../lib/input-forwarding.js'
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

function task(taskId, type, params) {
  return JSON.stringify({ taskId, type, createdAt: at, params })
}

function putInbox(root, name, value) {
  fs.mkdirSync(path.join(root, 'inbox'), { recursive: true })
  fs.writeFileSync(path.join(root, 'inbox', name), value)
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(temp, JSON.stringify(value))
  fs.renameSync(temp, file)
}

/** Minimal truthful model of Cordis event/waterfall registration. */
class FakeEvents {
  constructor() {
    this.listeners = new Map()
  }

  on(name, handler, options = {}) {
    const list = this.listeners.get(name) ?? []
    if (options.prepend) list.unshift(handler)
    else list.push(handler)
    this.listeners.set(name, list)
    let disposed = false
    const dispose = () => {
      if (disposed) return
      disposed = true
      const current = this.listeners.get(name) ?? []
      const index = current.indexOf(handler)
      if (index >= 0) current.splice(index, 1)
    }
    dispose.dispose = dispose
    return dispose
  }

  listenerCount(name) {
    return (this.listeners.get(name) ?? []).length
  }

  async waterfall(name, request, terminal) {
    const list = [...(this.listeners.get(name) ?? [])]
    let index = 0
    const next = async () => {
      if (index >= list.length) return terminal(request)
      return list[index++](request, next)
    }
    return next()
  }
}

function makeHarness(t, { inputTimeoutMs = 500, behavior = { kind: 'hang' } } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-mailbox-input-test-'))
  const fake = new FakeSessionController({ behavior })
  const bus = new FakeEvents()
  const service = new MailboxService({
    sessionController: fake,
    workspaceController: fake.workspaceController,
    events: bus,
    settings: testSettings(root, {
      approvalTimeoutMs: inputTimeoutMs,
      questionTimeoutMs: inputTimeoutMs,
    }),
    config: {
      mailboxRoot: root,
      pollIntervalMs: 5,
      heartbeatIntervalMs: 20,
      inputTimeoutMs,
      settleGraceMs: 25,
      defaultCwd: path.join(root, 'synthetic-workspace'),
    },
  })
  t.after(async () => {
    await service.stop()
    stopFakeTimers(fake)
    fs.rmSync(root, { recursive: true, force: true })
  })
  return { root, fake, bus, service }
}

async function startOwnedTurn(t, options = {}) {
  const h = makeHarness(t, options)
  h.service.start()
  putInbox(h.root, 'create.json', task('e5-approval-1', 'create', { prompt: 'synthetic prompt' }))
  await waitUntil(() => h.fake.promptCalls.length === 1)
  const sessionId = h.fake.promptCalls[0].sessionId
  const session = h.fake.sessions.get(sessionId)
  return { ...h, session, sessionId }
}

function approvalRequest(sessionId, extra = {}) {
  return {
    agent: { id: sessionId },
    signal: new AbortController().signal,
    toolName: 'pwsh',
    callId: 'call-1',
    reason: 'test approval reason',
    ...extra,
  }
}

function questionRequest(sessionId, extra = {}) {
  return {
    agent: { id: sessionId },
    signal: new AbortController().signal,
    questions: [
      {
        id: 'q1',
        header: '确认选择',
        question: '请选择 A 或 B？',
        detail: '测试详情',
        multiSelect: false,
        options: [
          { label: 'A', description: '选项 A 的说明' },
          { label: 'B', description: '选项 B 的说明' },
        ],
      },
      {
        id: 'q2',
        question: '哪些可以多选？',
        multiSelect: true,
        options: [{ label: 'X' }, { label: 'Y' }],
      },
    ],
    ...extra,
  }
}

const pendingFile = (root, taskId, seq) => path.join(root, 'state', 'pending-input', `${taskId}.${seq}.pending.json`)
const replyFile = (root, taskId, seq) => path.join(root, 'state', 'input-replies', `${taskId}.${seq}.reply.json`)
const historyFile = (root, taskId, seq) => path.join(root, 'state', 'input-history', `${taskId}.${seq}.json`)

test('reply validation is strict and canonicalizes offered labels without accepting free-form answers', () => {
  const questions = snapshotQuestions(questionRequest('s').questions)
  assert.equal(questions[0].detail, '测试详情')
  assert.deepEqual(questions[0].options, [
    { label: 'A', description: '选项 A 的说明' },
    { label: 'B', description: '选项 B 的说明' },
  ])
  const pending = { taskId: 't', requestSeq: 1, requestType: 'question', questions }
  const accepted = validateInputReply({
    schema: INPUT_REPLY_SCHEMA,
    taskId: 't',
    requestSeq: 1,
    answers: [{ id: 'q2', selected: ['Y'] }, { id: 'q1', selected: ['B'] }],
  }, pending)
  assert.deepEqual(accepted, {
    ok: true,
    response: { answers: [{ id: 'q1', selected: ['B'] }, { id: 'q2', selected: ['Y'] }] },
  })
  assert.equal(validateInputReply({ taskId: 't', requestSeq: 1, answers: [{ id: 'q1', selected: ['B'] }, { id: 'q2', selected: [] }] }, pending).ok, false)
  assert.equal(validateInputReply({ taskId: 't', requestSeq: 1, answers: [{ id: 'q1', selected: ['B', 'A'] }, { id: 'q2', selected: ['Y'] }] }, pending).ok, false)
  assert.equal(validateInputReply({ taskId: 't', requestSeq: 1, answers: [{ id: 'q1', selected: ['C'] }, { id: 'q2', selected: ['Y'] }] }, pending).ok, false)
  assert.equal(validateInputReply({ taskId: 't', requestSeq: 1, answers: [{ id: 'q1', selected: ['A'], custom: 'x' }, { id: 'q2', selected: ['Y'] }] }, pending).ok, false)
  assert.equal(validateInputReply({ taskId: 't', requestSeq: 2, answers: [{ id: 'q1', selected: ['B'] }, { id: 'q2', selected: ['Y'] }] }, pending).ok, false)
  assert.equal(validateInputReply({ taskId: 't', requestSeq: 1, answers: [{ id: 'q1', selected: ['B'] }, { id: 'q2', selected: ['Y'] }], decision: 'approve' }, pending).ok, true)
  const approval = { taskId: 't', requestSeq: 3, requestType: 'approval' }
  assert.equal(validateInputReply({ taskId: 't', requestSeq: 3, decision: 'approve' }, approval).ok, true)
  assert.equal(validateInputReply({ taskId: 't', requestSeq: 3, decision: 'always' }, approval).ok, false)
  assert.equal(validateInputReply({ taskId: 't', requestSeq: 3, decision: 'approve', answers: [] }, approval).ok, true)
  assert.deepEqual(skippedAnswers(questions), { answers: [{ id: 'q1', selected: [] }, { id: 'q2', selected: [] }] })
})

test('owned approval approve is intercepted once, writes waiting_input heartbeat and continues only after reply', async (t) => {
  const { root, fake, bus, service, session, sessionId } = await startOwnedTurn(t)
  assert.equal(bus.listenerCount('approval/request'), 1)
  assert.equal(bus.listenerCount('user-questions/request'), 1)
  session.state.pendingInput = ['approval']
  let uiCalls = 0
  const uiFallback = async () => { uiCalls += 1; return 'unavailable' }
  const outcome = bus.waterfall('approval/request', approvalRequest(sessionId), uiFallback)
  await waitUntil(() => fs.existsSync(pendingFile(root, 'e5-approval-1', 1)))
  const pending = JSON.parse(fs.readFileSync(pendingFile(root, 'e5-approval-1', 1), 'utf8'))
  assert.equal(pending.schema, INPUT_PENDING_SCHEMA)
  assert.equal(pending.taskId, 'e5-approval-1')
  assert.equal(pending.sessionId, sessionId)
  assert.equal(pending.requestSeq, 1)
  assert.equal(pending.requestType, 'approval')
  assert.equal(pending.request.toolName, 'pwsh')
  assert.equal(pending.request.reason, 'test approval reason')
  assert.match(pending.deadline, /^\d{4}-\d{2}-\d{2}T/)
  assert.equal(pending.replyFile, 'state/input-replies/e5-approval-1.1.reply.json')
  const waitingHeartbeat = JSON.parse(fs.readFileSync(path.join(root, 'state', 'heartbeat.json'), 'utf8'))
  assert.equal(waitingHeartbeat.state, 'running')
  assert.equal(waitingHeartbeat.activity, 'waiting_input')
  assert.equal(waitingHeartbeat.waitingInput, true)
  assert.equal(waitingHeartbeat.pendingInputs.length, 1)
  assert.equal(waitingHeartbeat.pendingInputs[0].requestType, 'approval')
  assert.equal(uiCalls, 0)
  // The turn is still alive while the waterfall awaits Muse.
  await delay(40)
  assert.equal(fs.existsSync(path.join(root, 'outbox', 'e5-approval-1.result.json')), false)
  writeJsonAtomic(replyFile(root, 'e5-approval-1', 1), { schema: INPUT_REPLY_SCHEMA, taskId: 'e5-approval-1', requestSeq: 1, decision: 'approve' })
  assert.equal(await outcome, 'allowed-once')
  assert.equal(uiCalls, 0)
  assert.equal(fs.existsSync(pendingFile(root, 'e5-approval-1', 1)), false)
  assert.equal(fs.existsSync(replyFile(root, 'e5-approval-1', 1)), false)
  const history = JSON.parse(fs.readFileSync(historyFile(root, 'e5-approval-1', 1), 'utf8'))
  assert.equal(history.outcome.kind, 'reply')
  assert.deepEqual(history.outcome.value, { decision: 'approve' })
  session.state.pendingInput = []
  fake._finishCompleted(session)
  const result = await waitForResult(root, 'e5-approval-1')
  assert.equal(result.status, 'done')
  assert.equal(fake.promptCalls.length, 1)
  const after = JSON.parse(fs.readFileSync(path.join(root, 'state', 'heartbeat.json'), 'utf8'))
  assert.equal(after.waitingInput, false)
  assert.equal(after.activity, 'running')
  assert.deepEqual(after.pendingInputs, [])
})

test('approval rejection and repeated or late replies never approve or rerun the request', async (t) => {
  const { root, fake, bus, session, sessionId } = await startOwnedTurn(t)
  session.state.pendingInput = ['approval']
  // A leftover reply from an earlier request with the same key is stale by content signature.
  writeJsonAtomic(replyFile(root, 'e5-approval-1', 1), { taskId: 'e5-approval-1', requestSeq: 1, decision: 'approve' })
  const outcome = bus.waterfall('approval/request', approvalRequest(sessionId), async () => 'unavailable')
  await waitUntil(() => fs.existsSync(pendingFile(root, 'e5-approval-1', 1)))
  await delay(50)
  assert.equal(fs.existsSync(historyFile(root, 'e5-approval-1', 1)), false, 'stale reply must be ignored')
  writeJsonAtomic(replyFile(root, 'e5-approval-1', 1), { taskId: 'e5-approval-1', requestSeq: 1, decision: 'reject' })
  assert.equal(await outcome, 'rejected')
  assert.deepEqual(JSON.parse(fs.readFileSync(historyFile(root, 'e5-approval-1', 1), 'utf8')).outcome.value, { decision: 'reject' })
  // Late duplicate (even if it says approve) has no request to settle and no history slot left.
  writeJsonAtomic(replyFile(root, 'e5-approval-1', 1), { taskId: 'e5-approval-1', requestSeq: 1, decision: 'approve' })
  await delay(30)
  assert.equal(fs.existsSync(pendingFile(root, 'e5-approval-1', 1)), false)
  assert.deepEqual(JSON.parse(fs.readFileSync(historyFile(root, 'e5-approval-1', 1), 'utf8')).outcome.value, { decision: 'reject' })
  session.state.pendingInput = []
  fake._finishCompleted(session)
  await waitForResult(root, 'e5-approval-1')
  assert.equal(fake.promptCalls.length, 1)
})

test('structured question selection is validated and returned to the waterfall in question order', async (t) => {
  const { root, fake, bus, session, sessionId } = await startOwnedTurn(t)
  session.state.pendingInput = ['question']
  const request = questionRequest(sessionId)
  let uiCalls = 0
  const outcome = bus.waterfall('user-questions/request', request, async () => { uiCalls += 1; return { answers: [] } })
  await waitUntil(() => fs.existsSync(pendingFile(root, 'e5-approval-1', 1)))
  const pending = JSON.parse(fs.readFileSync(pendingFile(root, 'e5-approval-1', 1), 'utf8'))
  assert.equal(pending.requestType, 'question')
  assert.equal(pending.request.questions.length, 2)
  assert.equal(pending.request.questions[0].question, '请选择 A 或 B？')
  assert.equal(pending.request.questions[0].detail, '测试详情')
  assert.equal(pending.request.questions[1].multiSelect, true)
  assert.equal('signal' in pending.request.questions[0], false)
  writeJsonAtomic(replyFile(root, 'e5-approval-1', 1), { taskId: 'e5-approval-1', requestSeq: 1, answers: [{ id: 'q2', selected: ['Y'] }, { id: 'q1', selected: ['B'] }] })
  assert.deepEqual(await outcome, { answers: [{ id: 'q1', selected: ['B'] }, { id: 'q2', selected: ['Y'] }] })
  assert.equal(uiCalls, 0)
  session.state.pendingInput = []
  fake._finishCompleted(session)
  await waitForResult(root, 'e5-approval-1')
})

test('invalid and free-form replies fail closed without reaching the normal UI handler', async (t) => {
  const { root, fake, bus, session, sessionId } = await startOwnedTurn(t)
  session.state.pendingInput = ['question']
  let uiCalls = 0
  const outcome = bus.waterfall('user-questions/request', questionRequest(sessionId), async () => { uiCalls += 1; return { answers: [] } })
  await waitUntil(() => fs.existsSync(pendingFile(root, 'e5-approval-1', 1)))
  writeJsonAtomic(replyFile(root, 'e5-approval-1', 1), { taskId: 'e5-approval-1', requestSeq: 1, answers: [{ id: 'q1', selected: ['A'], custom: '批准' }, { id: 'q2', selected: ['X'] }] })
  assert.deepEqual(await outcome, { answers: [{ id: 'q1', selected: [] }, { id: 'q2', selected: [] }] })
  assert.equal(uiCalls, 0)
  const history = JSON.parse(fs.readFileSync(historyFile(root, 'e5-approval-1', 1), 'utf8'))
  assert.equal(history.outcome.kind, 'invalid-reply')
  assert.match(history.outcome.reason, /unsupported field/)
  assert.equal(fs.existsSync(pendingFile(root, 'e5-approval-1', 1)), false)
  assert.equal(fs.existsSync(replyFile(root, 'e5-approval-1', 1)), false)
  session.state.pendingInput = []
  fake._finishCompleted(session)
  await waitForResult(root, 'e5-approval-1')
})

test('timeout without a reply fail-closes approval as rejected and question as unanswered', async (t) => {
  const approval = await startOwnedTurn(t, { inputTimeoutMs: 120 })
  approval.session.state.pendingInput = ['approval']
  assert.equal(await approval.bus.waterfall('approval/request', approvalRequest(approval.sessionId), async () => 'unavailable'), 'rejected')
  const approvalHistory = JSON.parse(fs.readFileSync(historyFile(approval.root, 'e5-approval-1', 1), 'utf8'))
  assert.equal(approvalHistory.outcome.kind, 'timeout')
  assert.equal(fs.existsSync(pendingFile(approval.root, 'e5-approval-1', 1)), false)
  assert.equal(JSON.parse(fs.readFileSync(path.join(approval.root, 'state', 'heartbeat.json'), 'utf8')).waitingInput, false)
  approval.session.state.pendingInput = []
  approval.fake._finishCompleted(approval.session)
  await waitForResult(approval.root, 'e5-approval-1')

  const question = await startOwnedTurn(t, { inputTimeoutMs: 120 })
  question.session.state.pendingInput = ['question']
  const answers = await question.bus.waterfall('user-questions/request', questionRequest(question.sessionId), async () => ({ answers: [] }))
  assert.deepEqual(answers, { answers: [{ id: 'q1', selected: [] }, { id: 'q2', selected: [] }] })
  assert.equal(JSON.parse(fs.readFileSync(historyFile(question.root, 'e5-approval-1', 1), 'utf8')).outcome.kind, 'timeout')
  question.session.state.pendingInput = []
  question.fake._finishCompleted(question.session)
  await waitForResult(question.root, 'e5-approval-1')
})

test('manual DSH sessions pass through untouched while an owned task is waiting', async (t) => {
  const { root, fake, bus, session, sessionId } = await startOwnedTurn(t)
  fake._newSession('manual-session', { state: { cursor: 0, active: true, running: true, queue: [], pendingInput: ['approval'] } })
  let uiCalls = []
  const fallback = async (request) => { uiCalls.push(request.agent.id); return 'ui-handled' }
  assert.equal(await bus.waterfall('approval/request', approvalRequest('manual-session'), fallback), 'ui-handled')
  assert.equal(await bus.waterfall('user-questions/request', questionRequest('manual-session'), fallback), 'ui-handled')
  assert.deepEqual(uiCalls, ['manual-session', 'manual-session'])
  assert.deepEqual(fs.readdirSync(path.join(root, 'state', 'pending-input')), [])

  // The owned session is still intercepted independently of the manual one.
  session.state.pendingInput = ['approval']
  const owned = bus.waterfall('approval/request', approvalRequest(sessionId), fallback)
  await waitUntil(() => fs.existsSync(pendingFile(root, 'e5-approval-1', 1)))
  assert.deepEqual(uiCalls, ['manual-session', 'manual-session'])
  writeJsonAtomic(replyFile(root, 'e5-approval-1', 1), { taskId: 'e5-approval-1', requestSeq: 1, decision: 'approve' })
  assert.equal(await owned, 'allowed-once')
  session.state.pendingInput = []
  fake._finishCompleted(session)
  await waitForResult(root, 'e5-approval-1')
})

test('plugin stop and request abort both fail closed promptly and remove listeners', async (t) => {
  const first = await startOwnedTurn(t)
  first.session.state.pendingInput = ['approval']
  const stopped = first.bus.waterfall('approval/request', approvalRequest(first.sessionId), async () => 'unavailable')
  await waitUntil(() => fs.existsSync(pendingFile(first.root, 'e5-approval-1', 1)))
  await first.service.stop()
  assert.equal(await stopped, 'cancelled')
  const stoppedHeartbeat = JSON.parse(fs.readFileSync(path.join(first.root, 'state', 'heartbeat.json'), 'utf8'))
  assert.equal(stoppedHeartbeat.state, 'stopped')
  assert.equal(stoppedHeartbeat.waitingInput, false)
  assert.equal(first.bus.listenerCount('approval/request'), 0)
  assert.equal(first.bus.listenerCount('user-questions/request'), 0)
  assert.equal(await first.bus.waterfall('approval/request', approvalRequest('manual-session'), async () => 'normal-ui'), 'normal-ui')

  const second = await startOwnedTurn(t)
  second.session.state.pendingInput = ['question']
  const controller = new AbortController()
  const aborted = second.bus.waterfall('user-questions/request', questionRequest(second.sessionId, { signal: controller.signal }), async () => ({ answers: [] }))
  await waitUntil(() => fs.existsSync(pendingFile(second.root, 'e5-approval-1', 1)))
  controller.abort(new Error('turn aborted'))
  assert.deepEqual(await aborted, { answers: [{ id: 'q1', selected: [] }, { id: 'q2', selected: [] }] })
  assert.equal(JSON.parse(fs.readFileSync(historyFile(second.root, 'e5-approval-1', 1), 'utf8')).outcome.kind, 'aborted')
  second.session.state.pendingInput = []
  second.fake._finishCompleted(second.session)
  await waitForResult(second.root, 'e5-approval-1')
})
