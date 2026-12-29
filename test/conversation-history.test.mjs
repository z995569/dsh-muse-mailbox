import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  DEFAULT_HISTORY_ROUNDS,
  DEFAULT_HISTORY_CHARS_PER_ROUND,
  HistoryReadError,
  MAX_HISTORY_CHARS_PER_ROUND,
  MAX_HISTORY_ROUNDS,
  MIN_HISTORY_CHARS_PER_ROUND,
  projectConversationRounds,
  readRecentRounds,
  redactHistorySecrets,
} from '../lib/conversation-history.js'
import { testSettings } from './helpers/test-settings.mjs'
import { MailboxService } from '../lib/mailbox-service.js'
import { parseTaskBuffer, TASK_TYPES } from '../lib/protocol.js'
import { FakeSessionController, stopFakeTimers } from './helpers/fake-session-controller.mjs'

function user(seq, text, source = { kind: 'user' }) {
  return {
    type: 'user/message', seq, surfaceOp: 'append',
    data: { role: 'user', source, content: [{ type: 'text', text }] },
  }
}

function assistant(seq, blocks, extra = {}) {
  return {
    type: 'assistant/message', seq, surfaceOp: 'append',
    data: {
      turn: 1, step: 1,
      message: { role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'fake' }, content: blocks },
      stream: [{ type: 'reasoning', text: 'STREAM_SECRET_SHOULD_NOT_APPEAR' }],
      ...extra,
    },
  }
}

/**
 * In-memory model of the documented message-aligned events pagination.
 * It counts append-origin user/message and assistant/message events only.
 */
function paginatedController(events, options = {}) {
  const calls = []
  return {
    calls,
    async events(request, signal) {
      calls.push({ ...request, aborted: signal?.aborted ?? null })
      if (options.throws) throw options.throws
      if (options.malformed) return options.malformed
      if (options.abortOnSignal) {
        await new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true })
          if (signal.aborted) resolve()
        })
      }
      const end = Math.min(request.beforeSeq ?? events.length, events.length)
      let count = 0
      let cut = 0
      for (let index = end - 1; index >= 0; index--) {
        const event = events[index]
        if (event.surfaceOp !== 'append' || !['user/message', 'assistant/message'].includes(event.type)) continue
        count += 1
        if (count >= request.maxMessages) {
          cut = index
          break
        }
      }
      return {
        cursor: events.length - 1,
        records: events.slice(cut, end).map((event) => ({ type: 'event', event })),
        hasMore: cut > 0,
      }
    },
  }
}

test('protocol accepts only bounded history requests and advertises the task type', () => {
  assert.ok(TASK_TYPES.includes('history'))
  const base = { taskId: 'history-1', type: 'history', createdAt: '2026-12-28T00:00:00Z' }
  const defaults = parseTaskBuffer(JSON.stringify({ ...base, params: { sessionId: 'session-a' } }))
  assert.equal(defaults.ok, true)
  assert.deepEqual(defaults.task.params, {
    sessionId: 'session-a', rounds: DEFAULT_HISTORY_ROUNDS, maxCharsPerRound: DEFAULT_HISTORY_CHARS_PER_ROUND,
  })
  assert.equal(parseTaskBuffer(JSON.stringify({ ...base, params: { sessionId: 'session-a', rounds: MAX_HISTORY_ROUNDS } })).ok, true)
  for (const maxCharsPerRound of [800, 1200, 2000]) {
    const parsed = parseTaskBuffer(JSON.stringify({ ...base, params: { sessionId: 'session-a', maxCharsPerRound } }))
    assert.equal(parsed.ok, true, `maxCharsPerRound=${maxCharsPerRound}`)
    assert.equal(parsed.task.params.maxCharsPerRound, maxCharsPerRound)
  }
  for (const maxCharsPerRound of [0, 1, MIN_HISTORY_CHARS_PER_ROUND - 1, MAX_HISTORY_CHARS_PER_ROUND + 1, 1200.5, '1200']) {
    assert.equal(parseTaskBuffer(JSON.stringify({ ...base, params: { sessionId: 'session-a', maxCharsPerRound } })).ok, false, `maxCharsPerRound=${maxCharsPerRound}`)
  }
  for (const rounds of [0, -1, 1.5, MAX_HISTORY_ROUNDS + 1, '5']) {
    const parsed = parseTaskBuffer(JSON.stringify({ ...base, params: { sessionId: 'session-a', rounds } }))
    assert.equal(parsed.ok, false, `rounds=${rounds}`)
    assert.equal(parsed.error.code, 'INVALID_TASK')
  }
  assert.equal(parseTaskBuffer(JSON.stringify({ ...base, params: {} })).ok, false)
  assert.equal(parseTaskBuffer(JSON.stringify({ ...base, params: { sessionId: '' } })).ok, false)
})

test('projection keeps only append-origin human questions and assistant visible text', () => {
  const events = [
    { type: 'turn/start', seq: 0, data: { turn: 8 } },
    user(1, 'INJECTED_SOURCE_SECRET', { kind: 'goal-continuation' }),
    { type: 'system/message', seq: 2, surfaceOp: 'append', data: { message: { role: 'system', content: [{ type: 'text', text: 'SYSTEM_SECRET' }] } } },
    { type: 'tool/result', seq: 3, surfaceOp: 'append', data: { message: { role: 'tool', content: [{ type: 'text', text: 'TOOL_RESULT_SECRET' }] } } },
    user(4, '第一个问题'),
    assistant(5, [{ type: 'text', text: '中间可见进度' }, { type: 'tool-call', id: 'c1', name: 'fs', arguments: '{"token":"TOOL_ARG_SECRET"}' }]),
    assistant(6, [{ type: 'reasoning', text: 'REASONING_SECRET' }, { type: 'text', text: '第一个最终回答' }], {
      stream: [{ type: 'text', text: 'STREAM_SECRET' }],
    }),
    { ...assistant(7, [{ type: 'text', text: 'REPLACED_SECRET' }]), surfaceOp: 'replace' },
    user(9, '第二个问题'),
    assistant(10, [{ type: 'reasoning', text: 'ONLY_REASONING_SECRET' }]),
    assistant(11, [{ type: 'text', text: '第二个最终回答' }]),
  ]
  const rounds = projectConversationRounds(events)
  assert.equal(rounds.length, 2)
  assert.equal(rounds[0].question, '第一个问题')
  assert.equal(rounds[0].answer, '第一个最终回答')
  assert.equal(rounds[1].question, '第二个问题')
  assert.equal(rounds[1].answer, '第二个最终回答')
  const serialized = JSON.stringify(rounds)
  for (const forbidden of ['INJECTED_SOURCE_SECRET', 'SYSTEM_SECRET', 'TOOL_RESULT_SECRET', 'REASONING_SECRET', 'TOOL_ARG_SECRET', 'STREAM_SECRET', 'REPLACED_SECRET']) {
    assert.equal(serialized.includes(forbidden), false, `${forbidden} must not leave the projection`)
  }
})

test('projection ignores non-append and assistant-only events and replaces interim text with the final model reply', () => {
  const events = [
    assistant(0, [{ type: 'text', text: 'orphan' }]),
    { ...user(1, 'replaced question'), surfaceOp: 'replace' },
    user(2, '真正的问题'),
    assistant(3, [{ type: 'text', text: '我先检查。' }, { type: 'tool-call', id: 'c', name: 'x', arguments: '{}' }]),
    { ...assistant(4, [{ type: 'text', text: '被替换的草稿' }]), surfaceOp: 'replace' },
    assistant(5, [{ type: 'text', text: '真正的最终回答' }]),
  ]
  assert.deepEqual(projectConversationRounds(events).map(({ question, answer }) => ({ question, answer })), [
    { question: '真正的问题', answer: '真正的最终回答' },
  ])
})

test('projection retains only allow-listed persisted request, assistant, usage and finish metadata', () => {
  const events = [
    { type: 'turn/start', seq: 0, data: { turn: 4 } },
    user(1, '帮我看一下'),
    {
      type: 'request/header', seq: 2,
      data: {
        reason: 'initial',
        header: {
          config: { provider: 'deepseek-account', model: 'deepseek-flash', maxTokens: 256000, reasoningEffort: 'high', apiKey: 'sk-header-secret-value' },
          systemPrompt: 'HEADER_PROMPT_SECRET', tools: [{ name: 't', secret: 'HEADER_TOOL_SECRET' }],
        },
      },
    },
    { type: 'request/context', seq: 3, data: { provider: 'deepseek-account', model: 'deepseek-flash', contextWindow: 1000000, systemPromptUpdate: 'CONTEXT_PROMPT_SECRET' } },
    assistant(4, [{ type: 'reasoning', text: 'REASONING_SECRET' }, { type: 'tool-call', id: 'c', name: 'fs', arguments: '{"x":"ARG_SECRET"}' }], {
      turn: 4, step: 1, usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 300, cacheWriteTokens: 0, totalTokens: 420, secretNote: 'USAGE_SECRET' },
    }),
    { type: 'assistant/attempt', seq: 5, data: { turn: 4, step: 2, stream: [{ type: 'text', text: 'ATTEMPT_STREAM_SECRET' }] } },
    assistant(6, [{ type: 'reasoning', text: 'FINAL_REASONING_SECRET' }, { type: 'text', text: '已完成，用量如下。' }], {
      turn: 4, step: 2, usage: { inputTokens: 200, outputTokens: 30, reasoningTokens: 7, cacheReadTokens: 400, cacheWriteTokens: 0, totalTokens: 700 },
    }),
    { type: 'turn/end', seq: 7, data: { turn: 4, reason: { kind: 'completed' } } },
  ]
  const [round] = projectConversationRounds(events)
  assert.equal(round.questionSeq, 1)
  assert.equal(round.answerSeq, 6)
  assert.equal(round.turnId, 4)
  assert.equal(round.status, 'completed')
  assert.equal(round.completed, true)
  assert.equal(round.interrupted, false)
  assert.equal(round.requestCount, 1)
  assert.deepEqual(round.requests, [{
    seq: 2, reason: 'initial', provider: 'deepseek-account', model: 'deepseek-flash', maxTokens: 256000,
    reasoningEffort: 'high', contextSeq: 3, contextWindow: 1000000,
  }])
  assert.equal(round.assistant.messageCount, 2)
  assert.equal(round.assistant.visibleMessageCount, 1)
  assert.equal(round.assistant.switchCount, 1)
  assert.equal(round.assistant.attemptCount, 1)
  assert.deepEqual(round.assistant.messages.map((message) => [message.seq, message.step, message.hasVisibleText, message.interrupted]), [
    [4, 1, false, false], [6, 2, true, false],
  ])
  assert.deepEqual(round.assistant.attempts, [{ seq: 5, turn: 4, step: 2 }])
  assert.deepEqual(round.turnEnd, { seq: 7, turn: 4, kind: 'completed', detailKind: null })
  assert.deepEqual(round.usage, {
    status: 'recorded',
    reportCount: 2,
    inputTokens: 300,
    outputTokens: 50,
    reasoningTokens: 7,
    cacheReadTokens: 700,
    cacheWriteTokens: 0,
    totalTokens: 1120,
    reports: [
      { seq: 4, turn: 4, step: 1, inputTokens: 100, outputTokens: 20, cacheReadTokens: 300, cacheWriteTokens: 0, totalTokens: 420 },
      { seq: 6, turn: 4, step: 2, inputTokens: 200, outputTokens: 30, reasoningTokens: 7, cacheReadTokens: 400, cacheWriteTokens: 0, totalTokens: 700 },
    ],
  })
  assert.equal(round.metadataTruncated, false)
  const serialized = JSON.stringify(round)
  for (const forbidden of ['HEADER_PROMPT_SECRET', 'HEADER_TOOL_SECRET', 'sk-header-secret-value', 'CONTEXT_PROMPT_SECRET', 'REASONING_SECRET', 'ARG_SECRET', 'USAGE_SECRET', 'ATTEMPT_STREAM_SECRET', 'FINAL_REASONING_SECRET']) {
    assert.equal(serialized.includes(forbidden), false, `${forbidden} must not leave the metadata projection`)
  }
})

test('projection does not fabricate usage or completion and reports persisted abort/unknown states', () => {
  const completedWithoutUsage = [
    user(0, '无用量'), assistant(1, [{ type: 'text', text: '有回答' }], { turn: null, step: null }),
    { type: 'turn/end', seq: 2, data: { reason: { kind: 'completed' } } },
  ]
  const noUsage = projectConversationRounds(completedWithoutUsage)[0]
  assert.equal(noUsage.completed, true)
  assert.deepEqual(noUsage.usage, { status: 'unavailable' })
  assert.equal(noUsage.requestCount, 0)
  assert.equal(noUsage.turnId, null)

  const unknown = projectConversationRounds([user(3, '还在运行？')])[0]
  assert.equal(unknown.status, 'unknown')
  assert.equal(unknown.completed, false)
  assert.equal(unknown.interrupted, false)
  assert.deepEqual(unknown.usage, { status: 'unavailable' })
  assert.equal(unknown.turnEnd, null)

  const aborted = projectConversationRounds([
    { type: 'turn/start', seq: 0, data: { turn: 1 } },
    user(1, '中止任务'),
    { type: 'assistant/attempt', seq: 2, data: { turn: 1, step: 1, stream: [] } },
    { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } } },
  ])[0]
  assert.equal(aborted.status, 'interrupted')
  assert.equal(aborted.completed, false)
  assert.equal(aborted.interrupted, true)
  assert.equal(aborted.assistant.messageCount, 0)
  assert.equal(aborted.assistant.attemptCount, 1)
  assert.deepEqual(aborted.turnEnd, { seq: 3, turn: 1, kind: 'aborted', detailKind: 'user' })

  const interrupted = projectConversationRounds([
    user(0, '被中断的回答'),
    assistant(1, [{ type: 'text', text: '部分回答' }], { interrupted: true }),
  ])[0]
  assert.equal(interrupted.status, 'interrupted')
  assert.equal(interrupted.interrupted, true)
  assert.equal(interrupted.completed, false)
  assert.equal(interrupted.assistant.messages[0].interrupted, true)
})

test('history metadata records are bounded and disclose metadata truncation without losing totals', async () => {
  const events = [{ type: 'turn/start', seq: 0, data: { turn: 1 } }, user(1, '多步骤')]
  let seq = 2
  for (let index = 0; index < 66; index++) {
    events.push(assistant(seq++, [{ type: 'reasoning', text: `step-${index}` }], { turn: 1, step: index + 1, usage: { inputTokens: 1, totalTokens: 1 } }))
  }
  for (let index = 0; index < 65; index++) {
    events.push({ type: 'request/header', seq: seq++, data: { reason: `retry-${index}`, header: { config: { provider: 'p', model: 'm' } } } })
  }
  events.push(assistant(seq++, [{ type: 'text', text: '最终回答' }], { turn: 1, step: 67, usage: { totalTokens: 10 } }))
  events.push({ type: 'turn/end', seq: seq++, data: { turn: 1, reason: { kind: 'completed' } } })
  const result = await readRecentRounds(paginatedController(events), 's')
  const round = result.rounds[0]
  assert.equal(result.metadataTruncated, true)
  assert.equal(round.metadataTruncated, true)
  assert.equal(round.assistant.messageCount, 67)
  assert.equal(round.assistant.messages.length, 64)
  assert.equal(round.requestCount, 65)
  assert.equal(round.requests.length, 64)
  assert.equal(round.usage.reportCount, 67)
  assert.equal(round.usage.reports.length, 64)
  assert.equal(round.usage.totalTokens, 76)
})

test('default recent-five projection is chronological and only the final assistant text is retained', async () => {
  const events = []
  let seq = 0
  for (let i = 1; i <= 8; i++) {
    events.push({ type: 'turn/start', seq: seq++, data: { turn: i } })
    events.push(user(seq++, `问题${i}`))
    if (i === 8) events.push(assistant(seq++, [{ type: 'reasoning', text: '私密推理' }]))
    events.push(assistant(seq++, [{ type: 'text', text: `回答${i}` }]))
  }
  const controller = paginatedController(events)
  const result = await readRecentRounds(controller, 'cold-neutral-session')
  assert.equal(result.requestedRounds, 5)
  assert.deepEqual(result.rounds.map((round) => [round.question, round.answer]), [
    ['问题4', '回答4'], ['问题5', '回答5'], ['问题6', '回答6'], ['问题7', '回答7'], ['问题8', '回答8'],
  ])
  assert.equal(result.hasMore, true)
  assert.equal(result.readMethod, 'sessionController.events')
  assert.deepEqual(controller.calls.map((call) => call.address), [{ kind: 'session', sessionId: 'cold-neutral-session' }])
  assert.equal('私密推理' in result, false)
})

test('older pages are requested by exclusive beforeSeq until enough rounds are available', async () => {
  const events = []
  let seq = 0
  for (let i = 1; i <= 8; i++) {
    events.push(user(seq++, `Q${i}`))
    events.push(assistant(seq++, [{ type: 'text', text: `A${i}` }]))
  }
  const controller = paginatedController(events)
  const result = await readRecentRounds(controller, 'cold', { rounds: 5, pageMessages: 2 })
  assert.deepEqual(result.rounds.map((round) => round.question), ['Q4', 'Q5', 'Q6', 'Q7', 'Q8'])
  assert.equal(controller.calls.length, 5)
  assert.deepEqual(controller.calls.map((call) => call.beforeSeq), [undefined, 14, 12, 10, 8])
  assert.equal(controller.calls.every((call) => call.maxMessages === 2), true)
  assert.equal(result.hasMore, true)
})

test('pagination has a hard page bound and returns a partial result with hasMore', async () => {
  const events = []
  let seq = 0
  for (let i = 1; i <= 8; i++) {
    events.push(user(seq++, `Q${i}`))
    events.push(assistant(seq++, [{ type: 'text', text: `A${i}` }]))
  }
  const controller = paginatedController(events)
  const result = await readRecentRounds(controller, 'cold', { rounds: 20, pageMessages: 2, maxPages: 2 })
  assert.equal(controller.calls.length, 2)
  assert.deepEqual(result.rounds.map((round) => round.question), ['Q7', 'Q8'])
  assert.equal(result.hasMore, true)
})

test('maxCharsPerRound is a strict input-controlled bound for each round', async () => {
  const events = []
  let seq = 0
  for (let i = 1; i <= 20; i++) {
    events.push(user(seq++, `问${i}:${'长'.repeat(3000)}`))
    events.push(assistant(seq++, [{ type: 'text', text: `答${i}:${'长'.repeat(3000)}` }]))
  }
  const controller = paginatedController(events)
  const result = await readRecentRounds(controller, 's', { rounds: 20 })
  assert.equal(result.rounds.length, 20)
  assert.equal(result.maxCharsPerRound, DEFAULT_HISTORY_CHARS_PER_ROUND)
  assert.equal(result.limits.maxCharsPerRound, 1200)
  assert.equal(result.limits.maxTotalChars, 24000)
  assert.equal(result.rounds.every((round) => Array.from(round.question).length + Array.from(round.answer).length <= 1200), true)
  assert.equal(result.rounds.every((round) => Array.from(round.question).length === 600 && Array.from(round.answer).length === 600), true)
  assert.equal(result.rounds.every((round) => round.question.endsWith('…') && round.answer.endsWith('…') && round.questionTruncated && round.answerTruncated), true)
  assert.equal(result.summaryChars, 24000)
  assert.equal(result.summaryChars <= result.limits.maxTotalChars, true)
  assert.equal(result.truncated, true)
  for (const [maxCharsPerRound, expectedEach] of [[800, 400], [2000, 1000]]) {
    const bounded = await readRecentRounds(paginatedController(events), 's', { rounds: 20, maxCharsPerRound })
    assert.equal(bounded.maxCharsPerRound, maxCharsPerRound)
    assert.equal(bounded.rounds.every((round) => Array.from(round.question).length === expectedEach && Array.from(round.answer).length === expectedEach), true)
    assert.equal(bounded.summaryChars, maxCharsPerRound * 20)
  }
  const five = await readRecentRounds(paginatedController(events), 's')
  assert.equal(five.rounds.length, 5)
  assert.equal(five.summaryChars, 6000)
  assert.equal(five.summaryChars <= five.limits.maxTotalChars, true)
})

test('per-round bounding preserves the short side, counts code points and handles a missing answer', async () => {
  const longQuestion = '问'.repeat(3000)
  const longAnswer = '答'.repeat(3000)
  const events = [
    user(0, '问'.repeat(50)), assistant(1, [{ type: 'text', text: longAnswer }]),
    user(2, longQuestion), assistant(3, [{ type: 'text', text: '答'.repeat(50) }]),
    user(4, '😀'.repeat(3000)), assistant(5, [{ type: 'text', text: '🙂'.repeat(3000) }]),
    user(6, '无答复的问题'), assistant(7, [{ type: 'reasoning', text: '不算可见回答' }]),
  ]
  const result = await readRecentRounds(paginatedController(events), 's', { rounds: 4, maxCharsPerRound: 800 })
  assert.equal(result.rounds.length, 4)
  assert.equal(result.rounds.every((round) => Array.from(round.question).length + Array.from(round.answer ?? '').length <= 800), true)
  assert.equal(result.rounds[0].question, '问'.repeat(50))
  assert.equal(result.rounds[0].questionTruncated, false)
  assert.equal(Array.from(result.rounds[0].answer).length, 750)
  assert.equal(result.rounds[0].answerTruncated, true)
  assert.equal(result.rounds[0].answer.endsWith('…'), true)
  assert.equal(Array.from(result.rounds[1].question).length, 750)
  assert.equal(result.rounds[1].questionTruncated, true)
  assert.equal(result.rounds[1].answer, '答'.repeat(50))
  assert.equal(result.rounds[1].answerTruncated, false)
  // Surrogate pairs are never split: both texts use code-point budgets.
  assert.equal(Array.from(result.rounds[2].question).length, 400)
  assert.equal(Array.from(result.rounds[2].answer).length, 400)
  assert.equal(Array.from(result.rounds[2].question).at(-1), '…')
  assert.equal(Array.from(result.rounds[2].answer).at(-1), '…')
  assert.equal(result.rounds[3].answer, null)
  assert.equal(Array.from(result.rounds[3].question).length, 6)
  assert.equal(result.rounds[3].answerTruncated, false)
  assert.equal(result.summaryChars, result.rounds.reduce((sum, round) => sum + Array.from(round.question).length + Array.from(round.answer ?? '').length, 0))
  assert.equal(result.summaryChars <= 3200, true)
})

test('history makes running, empty, idle and unknown state explicit without calling a model', async () => {
  const events = [user(0, '问'), assistant(1, [{ type: 'text', text: '答' }])]
  const runningController = paginatedController(events)
  let stateCalls = 0
  runningController.state = async (request) => { stateCalls += 1; return { running: true, sessionId: request.sessionId } }
  const running = await readRecentRounds(runningController, 'busy')
  assert.equal(running.outcome, 'running')
  assert.equal(running.sessionState, 'running')
  assert.equal(running.returnedRounds, 1)
  assert.equal(stateCalls, 1)
  const idleController = paginatedController([])
  idleController.state = async () => ({ running: false })
  const empty = await readRecentRounds(idleController, 'cold-empty')
  assert.equal(empty.outcome, 'empty')
  assert.equal(empty.sessionState, 'idle')
  assert.deepEqual(empty.rounds, [])
  const unknown = await readRecentRounds(paginatedController(events), 'no-state-api')
  assert.equal(unknown.outcome, 'ok')
  assert.equal(unknown.sessionState, 'unknown')
  const errorController = paginatedController(events)
  errorController.state = async () => { throw new Error('state probe failed') }
  const unknownError = await readRecentRounds(errorController, 'state-error')
  assert.equal(unknownError.outcome, 'ok')
  assert.equal(unknownError.sessionState, 'unknown')
})

test('common credentials are redacted from projected dialogue and never affect tool/system content', async () => {
  const question = '配置 api_key=question-secret-123，备用 sk-abcdefghijklmnopqr'
  const answer = '用 Bearer abcdefghijklmnopqrstuvwxyz012345 调用 http://127.0.0.1/?token=urlsecret999 ，密码： hunter2pass。-----BEGIN PRIVATE KEY-----MIIfaKEsecret-----END PRIVATE KEY-----'
  const events = [
    user(0, question),
    assistant(1, [{ type: 'reasoning', text: 'sk-reasoningsecret123' }, { type: 'text', text: answer }]),
  ]
  const result = await readRecentRounds(paginatedController(events), 's')
  const text = JSON.stringify(result)
  for (const secret of ['question-secret-123', 'sk-abcdefghijklmnopqr', 'abcdefghijklmnopqrstuvwxyz012345', 'urlsecret999', 'hunter2pass', 'MIIfaKEsecret', 'sk-reasoningsecret123']) {
    assert.equal(text.includes(secret), false, `${secret} must be redacted`)
  }
  assert.match(result.rounds[0].question, /\[REDACTED_SECRET\]/)
  assert.match(result.rounds[0].answer, /\[REDACTED_SECRET\]/)
  assert.match(result.rounds[0].answer, /\[REDACTED_PRIVATE_KEY\]/)
  assert.equal(redactHistorySecrets('plain text stays'), 'plain text stays')
})

test('passive reader validates availability, errors, malformed records and cancellation', async () => {
  await assert.rejects(readRecentRounds({}, 's'), (error) => error instanceof HistoryReadError && error.code === 'HISTORY_UNAVAILABLE')
  await assert.rejects(readRecentRounds(paginatedController([]), 's', { rounds: 21 }), (error) => error.code === 'HISTORY_INVALID_REQUEST')
  await assert.rejects(readRecentRounds(paginatedController([]), 's', { maxCharsPerRound: 99 }), (error) => error.code === 'HISTORY_INVALID_REQUEST')
  await assert.rejects(readRecentRounds(paginatedController([]), 's', { maxCharsPerRound: 2001 }), (error) => error.code === 'HISTORY_INVALID_REQUEST')
  await assert.rejects(readRecentRounds(paginatedController([], { throws: { code: 'session/not-found' } }), 's'), (error) => error.code === 'HISTORY_NOT_FOUND')
  await assert.rejects(readRecentRounds(paginatedController([], { malformed: { records: [{ type: 'event', event: { seq: 'bad', type: 'user/message' } }], hasMore: false } }), 's'), (error) => error.code === 'HISTORY_INVALID_RESPONSE')
  await assert.rejects(readRecentRounds(paginatedController([], { malformed: { nope: true } }), 's'), (error) => error.code === 'HISTORY_INVALID_RESPONSE')
  await assert.rejects(readRecentRounds(paginatedController([], { abortOnSignal: true }), 's', { timeoutMs: 5 }), (error) => error.code === 'HISTORY_TIMEOUT')
})

test('MailboxService history task is done without prompts, follow, or other model-adjacent calls', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-mailbox-history-'))
  const fake = new FakeSessionController()
  const controller = paginatedController([
    user(0, '第一轮提问'),
    assistant(1, [{ type: 'text', text: '第一轮回答' }]),
    user(2, '第二轮提问'),
    assistant(3, [{ type: 'text', text: '第二轮回答' }]),
  ])
  fake.events = controller.events
  let promptCalls = 0
  let followCalls = 0
  const originalPrompt = fake.prompt.bind(fake)
  const originalFollow = fake.follow.bind(fake)
  fake.prompt = (...args) => { promptCalls += 1; return originalPrompt(...args) }
  fake.follow = (...args) => { followCalls += 1; return originalFollow(...args) }
  const service = new MailboxService({
    sessionController: fake,
    workspaceController: fake.workspaceController,
    settings: testSettings(root),
    config: { mailboxRoot: root, pollIntervalMs: 5, heartbeatIntervalMs: 25, settleGraceMs: 10 },
  })
  t.after(async () => {
    await service.stop()
    stopFakeTimers(fake)
    fs.rmSync(root, { recursive: true, force: true })
  })
  service.start()
  fs.mkdirSync(path.join(root, 'inbox'), { recursive: true })
  fs.writeFileSync(path.join(root, 'inbox', 'h.json'), JSON.stringify({
    taskId: 'history-default', type: 'history', createdAt: '2026-12-28T00:00:00Z',
    params: { sessionId: 'cold-session' },
  }))
  const resultFile = path.join(root, 'outbox', 'history-default.result.json')
  const deadline = Date.now() + 3000
  while (!fs.existsSync(resultFile) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5))
  assert.equal(fs.existsSync(resultFile), true)
  const result = JSON.parse(fs.readFileSync(resultFile, 'utf8'))
  assert.equal(result.status, 'done')
  assert.equal(result.error, null)
  assert.equal(result.usage.status, 'not_applicable')
  assert.equal(result.details.history.returnedRounds, 2)
  assert.deepEqual(result.details.history.rounds.map((round) => [round.question, round.answer]), [
    ['第一轮提问', '第一轮回答'], ['第二轮提问', '第二轮回答'],
  ])
  assert.match(result.answerSummary, /第一轮提问/)
  assert.equal(controller.calls.length, 1)
  assert.equal(controller.calls[0].maxMessages >= 64, true)
  assert.equal(promptCalls, 0)
  assert.equal(followCalls, 0)
  assert.equal(fake.createCalls.length, 0)
  assert.equal(fake.cancelCalls.length, 0)
  assert.equal(fake.listCalls, 0)

  // A real missing-session RemoteError maps to a structured failed result.
  fake.events = async () => { throw { code: 'session/not-found' } }
  fs.writeFileSync(path.join(root, 'inbox', 'h2.json'), JSON.stringify({
    taskId: 'history-missing', type: 'history', createdAt: '2026-12-28T00:00:00Z',
    params: { sessionId: 'cold-missing' },
  }))
  const missingFile = path.join(root, 'outbox', 'history-missing.result.json')
  const missingDeadline = Date.now() + 3000
  while (!fs.existsSync(missingFile) && Date.now() < missingDeadline) await new Promise((resolve) => setTimeout(resolve, 5))
  const missing = JSON.parse(fs.readFileSync(missingFile, 'utf8'))
  assert.equal(missing.status, 'failed')
  assert.equal(missing.error.code, 'HISTORY_NOT_FOUND')
  assert.equal(missing.usage.status, 'unavailable')
})
