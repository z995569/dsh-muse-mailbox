/**
 * Bounded, passive conversation-history summaries.
 *
 * Only SessionController.events is used. It is the public cold-safe read path;
 * this module never follows, activates, resumes, prompts, cancels or mutates a
 * Session. Only append-origin human/model text blocks are projected: tool
 * results, reasoning, injections, system prompts and provider streams are
 * deliberately outside the projection.
 */

export const DEFAULT_HISTORY_ROUNDS = 5
export const MAX_HISTORY_ROUNDS = 20
export const DEFAULT_HISTORY_CHARS_PER_ROUND = 1200
export const MIN_HISTORY_CHARS_PER_ROUND = 100
export const MAX_HISTORY_CHARS_PER_ROUND = 2000
export const MAX_HISTORY_TOTAL_CHARS = MAX_HISTORY_CHARS_PER_ROUND * MAX_HISTORY_ROUNDS
export const MAX_HISTORY_PAGES = 12
export const HISTORY_PAGE_MESSAGES = 64
export const MAX_HISTORY_METADATA_RECORDS = 64
export const MAX_HISTORY_METADATA_TEXT = 128

const REDACTED = '[REDACTED_SECRET]'
const SECRET_PATTERNS = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, REDACTED],
  [/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}\b/g, REDACTED],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${REDACTED}`],
  [/\b(api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|client[_-]?secret|password|passwd)\b(\s*[:=]\s*)(["']?)[^\s"'`,;]{4,}\3/gi, `$1$2${REDACTED}`],
  [/\b(token|secret|password)\b(\s*[:=]\s*)(["']?)[^\s"'`,;]{4,}\3/gi, `$1$2${REDACTED}`],
  [/([?&](?:token|access_token|api_key|key|secret|password)=)[^&#\s]+/gi, `$1${REDACTED}`],
  [/((?:密码|口令|密钥)\s*(?:是|为|[:：=])\s*)[^\s，。；;]{4,}/g, `$1${REDACTED}`],
]

export class HistoryReadError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'HistoryReadError'
    this.code = code
  }
}

/** Best-effort removal of common credential forms before an excerpt leaves the plugin. */
export function redactHistorySecrets(value) {
  let text = String(value ?? '')
  for (const [pattern, replacement] of SECRET_PATTERNS) text = text.replace(pattern, replacement)
  return text
}

function normaliseVisibleText(value) {
  return redactHistorySecrets(value)
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** Bound by Unicode code point, never splitting a surrogate pair. */
function boundText(text, maxChars) {
  const chars = Array.from(text)
  if (chars.length <= maxChars) return { text, truncated: false }
  if (maxChars === 1) return { text: '…', truncated: true }
  return { text: `${chars.slice(0, maxChars - 1).join('')}…`, truncated: true }
}

function codePointLength(text) {
  return text === null ? 0 : Array.from(text).length
}

/**
 * Bound one question/answer pair to a single hard character budget.
 * The shorter side is kept whole when it fits in half the budget; otherwise
 * the budget is split fairly. An absent answer leaves the full budget to Q.
 */
function boundRound(round, maxCharsPerRound) {
  const question = Array.from(round.question)
  const answer = round.answer === null ? null : Array.from(round.answer)
  const qLength = question.length
  const aLength = answer?.length ?? 0
  if (aLength === 0) {
    const bounded = boundText(round.question, maxCharsPerRound)
    return {
      question: bounded.text,
      answer: null,
      questionTruncated: bounded.truncated,
      answerTruncated: false,
    }
  }
  let qBudget
  let aBudget
  if (qLength + aLength <= maxCharsPerRound) {
    qBudget = qLength
    aBudget = aLength
  } else if (qLength <= aLength) {
    if (qLength <= Math.floor(maxCharsPerRound / 2)) {
      qBudget = qLength
      aBudget = maxCharsPerRound - qBudget
    } else {
      qBudget = Math.floor(maxCharsPerRound / 2)
      aBudget = maxCharsPerRound - qBudget
    }
  } else if (aLength <= Math.floor(maxCharsPerRound / 2)) {
    aBudget = aLength
    qBudget = maxCharsPerRound - aBudget
  } else {
    aBudget = Math.floor(maxCharsPerRound / 2)
    qBudget = maxCharsPerRound - aBudget
  }
  const boundedQuestion = boundText(round.question, qBudget)
  const boundedAnswer = boundText(round.answer, aBudget)
  return {
    question: boundedQuestion.text,
    answer: boundedAnswer.text,
    questionTruncated: boundedQuestion.truncated,
    answerTruncated: boundedAnswer.truncated,
  }
}

/** Extract only the plain visible text blocks from a model/user message. */
function visibleText(message) {
  if (!message || typeof message !== 'object') return ''
  if (typeof message.content === 'string') return normaliseVisibleText(message.content)
  if (!Array.isArray(message.content)) return ''
  const parts = []
  for (const block of message.content) {
    if (block && block.type === 'text' && typeof block.text === 'string') {
      const text = normaliseVisibleText(block.text)
      if (text) parts.push(text)
    }
  }
  return parts.join('\n')
}

/**
 * Project append-origin user/model dialogue into chronological rounds.
 * A human user/message opens a round; later text-bearing assistant/message
 * events replace its answer so the final visible reply for the turn wins.
 * Everything else (synthetic injections, replaced surface events, reasoning,
 * tool calls/results, system/developer messages, streams) is ignored.
 *
 * Small, explicitly allow-listed metadata is read from the persisted events
 * alongside the dialogue: recorded usage numbers, request model/config names,
 * assistant message/attempt counts, and the persisted turn/end reason. No
 * metadata is inferred when its event was not read, and no text payload from
 * tools, reasoning, streams, request headers, or error messages is retained.
 */
export function projectConversationRounds(events) {
  const sorted = [...events].sort((a, b) => a.seq - b.seq)
  const rounds = []
  let current = null
  let latestTurn = null
  for (const event of sorted) {
    if (!event || typeof event !== 'object') continue
    if (event.type === 'turn/start') {
      const turn = metadataInteger(event.data?.turn)
      if (turn !== null) latestTurn = turn
      continue
    }
    if (event.type === 'user/message' && event.surfaceOp === 'append') {
      const message = event.data
      if (!message || message.role !== 'user' || message.source?.kind !== 'user') continue
      const question = visibleText(message)
      if (!question) continue
      current = {
        question,
        answer: null,
        questionSeq: event.seq,
        answerSeq: null,
        turnId: latestTurn,
        assistantInterrupted: false,
        assistantMessageCount: 0,
        assistantVisibleCount: 0,
        assistantAttemptCount: 0,
        assistantMessages: [],
        assistantAttempts: [],
        requests: [],
        requestCount: 0,
        usageReportCount: 0,
        usageTotals: {},
        usageReports: [],
        turnEnd: null,
        metadataTruncated: false,
      }
      rounds.push(current)
      continue
    }
    if (current === null) continue
    // A later turn/start without a new human question is not part of the open
    // human round. Events within a turn carry its id; request events do not,
    // so they use the most recently started turn as their ownership marker.
    const contextTurnMatches = current.turnId === null || latestTurn === null || current.turnId === latestTurn
    if (event.type === 'request/header') {
      if (!contextTurnMatches) continue
      const config = event.data?.header?.config
      const request = {
        seq: event.seq,
        reason: metadataLabel(event.data?.reason),
        provider: metadataLabel(config?.provider),
        model: metadataLabel(config?.model),
        maxTokens: metadataInteger(config?.maxTokens),
        reasoningEffort: metadataLabel(config?.reasoningEffort),
        contextSeq: null,
        contextWindow: null,
      }
      current.requestCount += 1
      if (current.requests.length < MAX_HISTORY_METADATA_RECORDS) current.requests.push(request)
      else current.metadataTruncated = true
      continue
    }
    if (event.type === 'request/context') {
      if (!contextTurnMatches) continue
      const last = current.requests.at(-1)
      if (!last || last.contextSeq !== null) continue
      last.contextSeq = event.seq
      last.contextWindow = metadataInteger(event.data?.contextWindow)
      if (last.provider === null) last.provider = metadataLabel(event.data?.provider)
      if (last.model === null) last.model = metadataLabel(event.data?.model)
      continue
    }
    if (event.type === 'assistant/message' || event.type === 'assistant/attempt') {
      if (event.surfaceOp !== 'append' && event.type === 'assistant/message') continue
      const eventTurn = metadataInteger(event.data?.turn)
      if (eventTurn !== null && current.turnId === null) current.turnId = eventTurn
      const step = metadataInteger(event.data?.step)
      if (event.type === 'assistant/attempt') {
        current.assistantAttemptCount += 1
        if (current.assistantAttempts.length < MAX_HISTORY_METADATA_RECORDS) {
          current.assistantAttempts.push({ seq: event.seq, turn: eventTurn, step })
        } else current.metadataTruncated = true
        continue
      }
      const message = event.data?.message
      if (!message || message.role !== 'assistant') continue
      const answer = visibleText(message)
      const interrupted = event.data?.interrupted === true
      const usage = metadataUsage(event.data?.usage)
      current.assistantMessageCount += 1
      if (answer) current.assistantVisibleCount += 1
      if (interrupted) current.assistantInterrupted = true
      if (answer) {
        current.answer = answer
        current.answerSeq = event.seq
      }
      if (usage !== null) {
        current.usageReportCount += 1
        for (const [key, value] of Object.entries(usage)) current.usageTotals[key] = (current.usageTotals[key] ?? 0) + value
      }
      const record = { seq: event.seq, turn: eventTurn, step, hasVisibleText: Boolean(answer), interrupted, usage }
      if (current.assistantMessages.length < MAX_HISTORY_METADATA_RECORDS) current.assistantMessages.push(record)
      else current.metadataTruncated = true
      if (usage !== null) {
        if (current.usageReports.length < MAX_HISTORY_METADATA_RECORDS) {
          current.usageReports.push({ seq: event.seq, ...(eventTurn === null ? {} : { turn: eventTurn }), ...(step === null ? {} : { step }), ...usage })
        } else current.metadataTruncated = true
      }
      continue
    }
    if (event.type === 'turn/end') {
      const eventTurn = metadataInteger(event.data?.turn)
      const reason = event.data?.reason
      current.turnEnd = {
        seq: event.seq,
        turn: eventTurn,
        kind: metadataLabel(reason?.kind),
        detailKind: metadataLabel(reason?.reason?.kind),
      }
    }
  }
  return rounds.map((round) => {
    const status = roundStatus(round)
    return {
      ...round,
      status,
      completed: status === 'completed',
      interrupted: status === 'interrupted',
      assistant: {
        messageCount: round.assistantMessageCount,
        visibleMessageCount: round.assistantVisibleCount,
        switchCount: Math.max(0, round.assistantMessageCount - 1),
        attemptCount: round.assistantAttemptCount,
        messages: round.assistantMessages,
        attempts: round.assistantAttempts,
      },
      usage: round.usageReportCount === 0
        ? { status: 'unavailable' }
        : { status: 'recorded', reportCount: round.usageReportCount, ...round.usageTotals, reports: round.usageReports },
    }
  })
}

function metadataInteger(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null
}

function metadataLabel(value) {
  if (typeof value !== 'string' || value.length === 0) return null
  return boundText(redactHistorySecrets(value), MAX_HISTORY_METADATA_TEXT).text
}

const USAGE_FIELDS = ['inputTokens', 'outputTokens', 'reasoningTokens', 'cacheReadTokens', 'cacheWriteTokens', 'totalTokens']

function metadataUsage(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const result = {}
  for (const field of USAGE_FIELDS) {
    if (typeof value[field] === 'number' && Number.isFinite(value[field]) && value[field] >= 0) result[field] = value[field]
  }
  return Object.keys(result).length === 0 ? null : result
}

function roundStatus(round) {
  const kind = round.turnEnd?.kind
  if (kind === 'completed') return 'completed'
  if (round.assistantInterrupted || ['aborted', 'cancelled', 'canceled', 'interrupted'].includes(kind)) return 'interrupted'
  if (round.turnEnd !== null) return 'ended'
  return 'unknown'
}

function wrapReadError(error, signal, callerSignal) {
  if (error instanceof HistoryReadError) return error
  if (error?.code === 'session/not-found') {
    return new HistoryReadError('HISTORY_NOT_FOUND', 'The requested Session was not found')
  }
  if (callerSignal?.aborted) return new HistoryReadError('HISTORY_ABORTED', 'The history read was cancelled')
  if (signal.aborted) return new HistoryReadError('HISTORY_TIMEOUT', 'The history read timed out')
  return new HistoryReadError('HISTORY_FAILED', 'The passive Session history read failed')
}

/**
 * Read up to `rounds` recent dialogue rounds through the cold-safe events API.
 * The returned summary is deterministic, bounded per message and in total, and
 * contains no tool/system/stream payload.
 */
export async function readRecentRounds(sessionController, sessionId, options = {}) {
  const requestedRounds = options.rounds ?? DEFAULT_HISTORY_ROUNDS
  const maxCharsPerRound = options.maxCharsPerRound ?? DEFAULT_HISTORY_CHARS_PER_ROUND
  if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > 512) {
    throw new HistoryReadError('HISTORY_INVALID_REQUEST', 'A valid sessionId is required')
  }
  if (!Number.isSafeInteger(requestedRounds) || requestedRounds < 1 || requestedRounds > MAX_HISTORY_ROUNDS) {
    throw new HistoryReadError('HISTORY_INVALID_REQUEST', `rounds must be an integer from 1 to ${MAX_HISTORY_ROUNDS}`)
  }
  if (!Number.isSafeInteger(maxCharsPerRound) || maxCharsPerRound < MIN_HISTORY_CHARS_PER_ROUND || maxCharsPerRound > MAX_HISTORY_CHARS_PER_ROUND) {
    throw new HistoryReadError('HISTORY_INVALID_REQUEST', `maxCharsPerRound must be an integer from ${MIN_HISTORY_CHARS_PER_ROUND} to ${MAX_HISTORY_CHARS_PER_ROUND}`)
  }
  if (!sessionController || typeof sessionController.events !== 'function') {
    throw new HistoryReadError('HISTORY_UNAVAILABLE', 'SessionController.events is not available')
  }
  const pageMessages = Number.isSafeInteger(options.pageMessages) && options.pageMessages > 0
    ? Math.min(options.pageMessages, 128)
    : Math.max(HISTORY_PAGE_MESSAGES, requestedRounds * 3)
  const maxPages = Number.isSafeInteger(options.maxPages) && options.maxPages > 0
    ? Math.min(options.maxPages, MAX_HISTORY_PAGES)
    : MAX_HISTORY_PAGES
  const timeout = AbortSignal.timeout(Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 15000)
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
  const bySeq = new Map()
  let beforeSeq
  let pagesRead = 0
  let pageHasMore = false
  let hitPageLimit = false
  let extracted = []

  while (pagesRead < maxPages) {
    const request = { address: { kind: 'session', sessionId }, maxMessages: pageMessages }
    if (beforeSeq !== undefined) request.beforeSeq = beforeSeq
    let page
    try {
      page = await sessionController.events(request, signal)
    } catch (error) {
      throw wrapReadError(error, signal, options.signal)
    }
    if (!page || typeof page !== 'object' || !Array.isArray(page.records)) {
      throw new HistoryReadError('HISTORY_INVALID_RESPONSE', 'Session history did not return a records page')
    }
    pagesRead += 1
    let added = 0
    let oldestSeq = null
    for (const record of page.records) {
      const event = record?.type === 'event' ? record.event : null
      if (!event || typeof event !== 'object' || typeof event.type !== 'string'
        || !Number.isSafeInteger(event.seq) || event.seq < 0) {
        throw new HistoryReadError('HISTORY_INVALID_RESPONSE', 'Session history returned a malformed event record')
      }
      if (!bySeq.has(event.seq)) {
        bySeq.set(event.seq, event)
        added += 1
      }
      if (oldestSeq === null || event.seq < oldestSeq) oldestSeq = event.seq
    }
    pageHasMore = page.hasMore === true
    extracted = projectConversationRounds([...bySeq.values()])
    if (extracted.length >= requestedRounds || !pageHasMore) break
    if (added === 0 || oldestSeq === null || oldestSeq <= 0 || (beforeSeq !== undefined && oldestSeq >= beforeSeq)) {
      throw new HistoryReadError('HISTORY_INVALID_RESPONSE', 'Session history pagination made no progress')
    }
    beforeSeq = oldestSeq
    if (pagesRead === maxPages) {
      hitPageLimit = true
      break
    }
  }

  // Read the already-public, cold-safe runtime state separately. History
  // content still comes only from events; state merely makes a busy session
  // explicit instead of presenting an in-progress turn as a finished answer.
  let runtimeState = 'unknown'
  if (typeof sessionController.state === 'function') {
    try {
      const stateSignal = options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000)
      const state = await sessionController.state({ sessionId }, stateSignal)
      if (state && state.running === true) runtimeState = 'running'
      else if (state && state.running === false) runtimeState = 'idle'
    } catch {
      // An inconclusive state probe is reported as unknown; it never turns a
      // successful passive read into an exception escaping to the mailbox.
      runtimeState = 'unknown'
    }
  }
  const rounds = extracted.slice(-requestedRounds).map((round) => {
    const bounded = boundRound(round, maxCharsPerRound)
    const status = roundStatus(round)
    const totals = Object.keys(round.usageTotals).length === 0 ? null : round.usageTotals
    return {
      ...bounded,
      questionSeq: round.questionSeq,
      answerSeq: round.answerSeq,
      turnId: round.turnId,
      status,
      completed: status === 'completed',
      interrupted: status === 'interrupted',
      assistant: {
        messageCount: round.assistantMessageCount,
        visibleMessageCount: round.assistantVisibleCount,
        switchCount: Math.max(0, round.assistantMessageCount - 1),
        attemptCount: round.assistantAttemptCount,
        messages: round.assistantMessages,
        attempts: round.assistantAttempts,
      },
      requestCount: round.requestCount,
      requests: round.requests,
      usage: round.usageReportCount === 0
        ? { status: 'unavailable' }
        : { status: 'recorded', reportCount: round.usageReportCount, ...totals, reports: round.usageReports },
      turnEnd: round.turnEnd,
      metadataTruncated: round.metadataTruncated,
    }
  })
  const summaryChars = rounds.reduce((sum, round) => sum + codePointLength(round.question) + codePointLength(round.answer), 0)
  const outcome = runtimeState === 'running' ? 'running' : rounds.length === 0 ? 'empty' : 'ok'
  return {
    schema: 'muse-mailbox.history/v1',
    sessionId,
    requestedRounds,
    returnedRounds: rounds.length,
    maxCharsPerRound,
    outcome,
    sessionState: runtimeState,
    rounds,
    hasMore: extracted.length > requestedRounds || pageHasMore || hitPageLimit,
    truncated: rounds.some((round) => round.questionTruncated || round.answerTruncated),
    metadataTruncated: rounds.some((round) => round.metadataTruncated),
    summaryChars,
    limits: {
      maxRounds: MAX_HISTORY_ROUNDS,
      maxCharsPerRound,
      maxTotalChars: maxCharsPerRound * requestedRounds,
      hardMaxTotalChars: MAX_HISTORY_TOTAL_CHARS,
    },
    readMethod: 'sessionController.events',
  }
}
