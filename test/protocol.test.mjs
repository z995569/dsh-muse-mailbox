import test from 'node:test'
import assert from 'node:assert/strict'
import { parseTaskBuffer, summarizeText, isSafeTaskId } from '../lib/protocol.js'
import { TurnObserver } from '../lib/turn-observer.js'

const parse = (value, options) => parseTaskBuffer(Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)), options)
const at = '2026-12-27T12:00:00.000Z'

test('valid envelopes normalize command-specific params', () => {
  const parsed = parse({ taskId: 'create_01', type: 'create', createdAt: at, params: { prompt: '收到', cwd: 'C:/synthetic', mode: 'steer' } })
  assert.equal(parsed.ok, true)
  assert.deepEqual(parsed.task.params, { prompt: '收到', cwd: 'C:/synthetic', mode: 'steer' })
  assert.equal(parse({ taskId: 'stat', type: 'status', createdAt: at, params: {} }).ok, true)
  assert.equal(parse({ taskId: 'stat2', type: 'status', createdAt: Date.parse(at), params: { sessionId: 's1' } }).task.params.sessionId, 's1')
  assert.equal(parse({ taskId: 'can', type: 'cancel', createdAt: at, params: { sessionId: 's1' } }).ok, true)
})

test('unsafe ids and malformed envelopes become structured failures', () => {
  for (const taskId of ['../escape', 'UPPER', 'has space', '', 'a/b', 'a'.repeat(97)]) {
    const parsed = parse({ taskId, type: 'status', createdAt: at, params: {} })
    assert.equal(parsed.ok, false)
    assert.equal(parsed.error.code, 'INVALID_TASK')
  }
  assert.equal(isSafeTaskId('good-id_1'), true)
  assert.equal(parse('{bad json').error.code, 'INVALID_TASK')
  assert.equal(parseTaskBuffer(Buffer.from([0xff, 0xfe])).error.code, 'INVALID_TASK')
  assert.equal(parseTaskBuffer(Buffer.alloc(0)).error.code, 'INVALID_TASK')
  assert.equal(parse('[]').error.code, 'INVALID_TASK')
  assert.equal(parse({ taskId: 'x', type: 'delete', createdAt: at, params: {} }).error.code, 'INVALID_TASK')
  assert.equal(parse({ taskId: 'x', type: 'status', createdAt: 'not-a-time', params: {} }).error.code, 'INVALID_TASK')
  assert.equal(parse({ taskId: 'x', type: 'create', createdAt: at, params: { prompt: '' } }).error.code, 'INVALID_TASK')
  assert.equal(parse({ taskId: 'x', type: 'followup', createdAt: at, params: { prompt: 'hi' } }).error.code, 'INVALID_TASK')
  assert.equal(parse({ taskId: 'x', type: 'cancel', createdAt: at, params: { sessionId: 7 } }).error.code, 'INVALID_TASK')
  assert.equal(parse({ taskId: 'x', type: 'create', createdAt: at, params: { prompt: 'hi', mode: 'bad' } }).error.code, 'INVALID_TASK')
  assert.equal(parse({ taskId: 'x', type: 'create', createdAt: at, params: { prompt: 'hi' } }, { maxPromptChars: 1 }).error.code, 'INVALID_TASK')
  assert.equal(parseTaskBuffer(Buffer.alloc(20), { maxTaskBytes: 10 }).error.code, 'INVALID_TASK')
})

test('summary truncates by Unicode code point', () => {
  assert.equal(summarizeText('收到😀收到', 4), '收到😀…')
  assert.equal(summarizeText('short', 100), 'short')
})

test('durable event observer dedupes, sums usage and ignores baseline records', () => {
  const observer = new TurnObserver(0)
  const event = (seq, type, data) => ({ type: 'event', event: { seq, type, data } })
  assert.equal(observer.ingest(event(0, 'user/message', {})), false)
  assert.equal(observer.ingest(event(1, 'assistant/message', {
    message: { content: [{ type: 'thinking', text: 'secret' }, { type: 'text', text: '收到' }] },
    usage: { inputTokens: 2, outputTokens: 3, cacheReadTokens: 1, cacheWriteTokens: 0, totalTokens: 6 },
  })), true)
  assert.equal(observer.ingest(event(1, 'assistant/message', { message: { content: [{ type: 'text', text: '重复' }] } })), false)
  assert.equal(observer.answerText, '收到')
  assert.equal(observer.usage.status, 'reported')
  assert.equal(observer.usage.totalTokens, 6)
  assert.equal(observer.ingest(event(2, 'turn/end', { reason: { kind: 'completed' } })), true)
  assert.equal(observer.lastTurnEnd.reason.kind, 'completed')
  assert.deepEqual(new TurnObserver(4).usage, { status: 'unavailable', reason: 'no durable usage was reported for this turn' })
})
