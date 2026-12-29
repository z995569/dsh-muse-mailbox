import { isPlainObject } from './protocol.js'

export const INPUT_PENDING_SCHEMA = 'muse-dsh-bridge.pending-input/v1'
export const INPUT_REPLY_SCHEMA = 'muse-dsh-bridge.input-reply/v1'
export const INPUT_HISTORY_SCHEMA = 'muse-dsh-bridge.input-history/v1'
export const INPUT_REQUEST_TYPES = Object.freeze(['approval', 'question'])

function optionalString(object, key, max = 65536) {
  return typeof object[key] === 'string' && object[key].length <= max ? object[key] : undefined
}

/**
 * Copy only user-facing fields of a structured question into the pending file.
 * DSH's request also carries live Agent objects and an AbortSignal, none of
 * which belong in durable mailbox state.
 */
export function snapshotQuestions(rawQuestions) {
  if (!Array.isArray(rawQuestions)) return []
  const questions = []
  for (const raw of rawQuestions) {
    if (!isPlainObject(raw) || typeof raw.id !== 'string' || raw.id.length === 0 || typeof raw.question !== 'string') continue
    const question = { id: raw.id, question: raw.question }
    for (const key of ['detail', 'header']) {
      const value = optionalString(raw, key)
      if (value !== undefined) question[key] = value
    }
    if (typeof raw.multiSelect === 'boolean') question.multiSelect = raw.multiSelect
    const intent = optionalString(raw, 'intent', 1024)
    if (intent !== undefined) question.intent = intent
    if (Array.isArray(raw.options)) {
      const options = []
      for (const option of raw.options) {
        if (!isPlainObject(option) || typeof option.label !== 'string' || option.label.length === 0) continue
        const copied = { label: option.label }
        const description = optionalString(option, 'description')
        if (description !== undefined) copied.description = description
        options.push(copied)
      }
      question.options = options
    }
    questions.push(question)
  }
  return questions
}

/** The approval request fields that are useful to Muse and safe to persist. */
export function snapshotApproval(request) {
  const snapshot = {}
  for (const key of ['toolName', 'callId', 'reason', 'displayReason']) {
    const value = optionalString(request, key)
    if (value !== undefined) snapshot[key] = value
  }
  return snapshot
}

function invalid(reason) {
  return { ok: false, reason }
}

/**
 * Strictly validate a reply against the request it was written for. The only
 * accepted approval values are approve/reject. Structured-question answers may
 * select labels supplied by the original question; free-form custom answers
 * are intentionally not accepted by this mailbox protocol.
 */
export function validateInputReply(reply, pending) {
  if (!isPlainObject(reply)) return invalid('reply is not a JSON object')
  if (reply.schema !== undefined && reply.schema !== INPUT_REPLY_SCHEMA) return invalid('unexpected reply schema')
  if (reply.taskId !== pending.taskId) return invalid('taskId does not match')
  if (reply.requestSeq !== pending.requestSeq) return invalid('requestSeq does not match')

  if (pending.requestType === 'approval') {
    if (reply.decision !== 'approve' && reply.decision !== 'reject') return invalid('decision must be approve or reject')
    return { ok: true, response: { decision: reply.decision } }
  }

  if (pending.requestType !== 'question') return invalid('unknown request type')
  if (!Array.isArray(reply.answers)) return invalid('answers must be an array')
  const questions = pending.questions
  if (reply.answers.length !== questions.length) return invalid('answers must cover every question exactly once')
  const byId = new Map()
  for (const answer of reply.answers) {
    if (!isPlainObject(answer)) return invalid('answer must be an object')
    if (Object.keys(answer).some((key) => key !== 'id' && key !== 'selected')) return invalid('answer contains an unsupported field')
    if (typeof answer.id !== 'string' || !Array.isArray(answer.selected)) return invalid('answer id and selected must have the right types')
    if (byId.has(answer.id)) return invalid('duplicate answer id')
    byId.set(answer.id, answer.selected)
  }
  const answers = []
  for (const question of questions) {
    const selected = byId.get(question.id)
    if (!Array.isArray(selected)) return invalid('missing answer for a question id')
    const allowed = Array.isArray(question.options) ? question.options.map((option) => option.label) : []
    if (selected.length === 0) return invalid('no option selected')
    if (selected.some((label) => typeof label !== 'string' || !allowed.includes(label))) return invalid('selected label was not offered by the question')
    if (new Set(selected).size !== selected.length) return invalid('selected labels contain duplicates')
    if (question.multiSelect === true) {
      if (selected.length > allowed.length) return invalid('too many selections')
    } else if (selected.length !== 1) {
      return invalid('single-select question requires exactly one label')
    }
    const chosen = new Set(selected)
    answers.push({ id: question.id, selected: allowed.filter((label) => chosen.has(label)) })
  }
  return { ok: true, response: { answers } }
}

/** The structured-question fail-closed return value: every question is skipped. */
export function skippedAnswers(questions) {
  return { answers: questions.map((question) => ({ id: question.id, selected: [] })) }
}
