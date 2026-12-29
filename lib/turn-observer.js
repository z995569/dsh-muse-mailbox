/**
 * Small durable-event accumulator for one session turn.
 *
 * Tool/streaming chunks are intentionally not interpreted here. The mailbox
 * contract is based on persisted session events, which are already ordered
 * and carry the final assistant message plus turn termination reason.
 */
export class TurnObserver {
  constructor(baselineCursor = null) {
    this.baselineCursor = Number.isFinite(baselineCursor) ? baselineCursor : null
    this.seen = new Set()
    this.activityCount = 0
    this.assistantMessages = 0
    this.toolCalls = 0
    this.turnEnds = []
    this._answer = ''
    this._usage = {
      messageCount: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      sawReasoning: false,
      totalTokens: 0,
    }
    this._streamSeen = new Set()
    this._streamUsageByAttempt = new Map()
    this._streamStats = {
      frameCount: 0,
      chunkCount: 0,
      usageChunkCount: 0,
      reasoningDeltas: 0,
      textDeltas: 0,
      toolCallDeltas: 0,
      reasoningChars: 0,
      textChars: 0,
      toolArgumentChars: 0,
    }
  }

  static unwrap(record) {
    if (!record || typeof record !== 'object') return null
    if (record.type === 'event' && record.event && typeof record.event === 'object') return record.event
    if (typeof record.type === 'string') return record
    return null
  }

  ingest(record) {
    const event = TurnObserver.unwrap(record)
    if (!event || typeof event.type !== 'string') return false
    const seq = Number.isInteger(event.seq) ? event.seq : null
    if (seq !== null) {
      if (this.baselineCursor !== null && seq <= this.baselineCursor) return false
      if (this.seen.has(seq)) return false
      this.seen.add(seq)
    }
    this.activityCount += 1

    if (event.type === 'assistant/message') {
      this.assistantMessages += 1
      const message = event.data?.message
      this._answer = TurnObserver._visibleText(message)
      if (event.data?.usage && typeof event.data.usage === 'object') this._addUsage(event.data.usage)
    } else if (event.type === 'tool/call') {
      this.toolCalls += 1
    } else if (event.type === 'turn/end') {
      this.turnEnds.push({
        seq,
        reason: event.data?.reason ?? null,
      })
    }
    return true
  }

  /**
   * Consume one transient `assistant-stream` frame from SessionController.follow.
   * Stream frames are never persisted as Session events; this is an independent
   * usage channel used only for reporting when no durable usage is available.
   * It never changes the durable answer or turn-end evidence.
   */
  ingestStream(record) {
    if (!record || typeof record !== 'object' || record.type !== 'assistant-stream') return false
    const frame = record.frame
    if (!frame || typeof frame !== 'object' || typeof frame.type !== 'string') return false
    const attemptId = typeof frame.attemptId === 'string' && frame.attemptId.length > 0 ? frame.attemptId : ''
    const revision = Number.isInteger(frame.revision) ? frame.revision : null
    const index = Number.isInteger(frame.index) ? frame.index : null
    const key = `${attemptId}:${revision ?? ''}:${index ?? ''}:${frame.type}`
    if (attemptId || revision !== null || index !== null) {
      if (this._streamSeen.has(key)) return false
      this._streamSeen.add(key)
    }
    this._streamStats.frameCount += 1
    if (frame.type !== 'chunk' || !frame.chunk || typeof frame.chunk !== 'object') return true
    const chunk = frame.chunk
    this._streamStats.chunkCount += 1
    if (chunk.type === 'usage') {
      this._streamStats.usageChunkCount += 1
      if (chunk.usage && typeof chunk.usage === 'object') {
        this._streamUsageByAttempt.set(attemptId || '_', chunk.usage)
      }
    } else if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string') {
      this._streamStats.reasoningDeltas += 1
      this._streamStats.reasoningChars += chunk.text.length
    } else if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
      this._streamStats.textDeltas += 1
      this._streamStats.textChars += chunk.text.length
    } else if (chunk.type === 'tool-call-delta' && typeof chunk.argumentsDelta === 'string') {
      this._streamStats.toolCallDeltas += 1
      this._streamStats.toolArgumentChars += chunk.argumentsDelta.length
    }
    return true
  }

  static _visibleText(message) {
    if (!message || typeof message !== 'object') return ''
    if (typeof message.content === 'string') return message.content
    if (!Array.isArray(message.content)) return ''
    const parts = []
    for (const block of message.content) {
      if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    }
    return parts.join('')
  }

  _addUsage(usage) {
    const num = (value) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0)
    const sum = this._usage
    sum.messageCount += 1
    sum.inputTokens += num(usage.inputTokens)
    sum.outputTokens += num(usage.outputTokens)
    sum.cacheReadTokens += num(usage.cacheReadTokens)
    sum.cacheWriteTokens += num(usage.cacheWriteTokens)
    if (typeof usage.reasoningTokens === 'number' && Number.isFinite(usage.reasoningTokens)) {
      sum.reasoningTokens += Math.max(0, usage.reasoningTokens)
      sum.sawReasoning = true
    }
    if (typeof usage.totalTokens === 'number' && Number.isFinite(usage.totalTokens) && usage.totalTokens >= 0) {
      sum.totalTokens += usage.totalTokens
    } else {
      sum.totalTokens += num(usage.inputTokens) + num(usage.outputTokens) + num(usage.cacheReadTokens) + num(usage.cacheWriteTokens)
    }
  }

  get answerText() {
    return this._answer
  }

  get lastTurnEnd() {
    return this.turnEnds.length > 0 ? this.turnEnds[this.turnEnds.length - 1] : null
  }

  get usage() {
    if (this._usage.messageCount === 0) {
      if (this._streamUsageByAttempt.size > 0) {
        const total = {
          status: 'reported',
          source: 'assistant-stream',
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          totalTokens: 0,
          messageCount: 0,
          usageChunkCount: this._streamStats.usageChunkCount,
        }
        let sawReasoning = false
        for (const usage of this._streamUsageByAttempt.values()) {
          const num = (value) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0)
          total.inputTokens += num(usage.inputTokens)
          total.outputTokens += num(usage.outputTokens)
          total.cacheReadTokens += num(usage.cacheReadTokens)
          total.cacheWriteTokens += num(usage.cacheWriteTokens)
          if (typeof usage.totalTokens === 'number' && Number.isFinite(usage.totalTokens) && usage.totalTokens >= 0) {
            total.totalTokens += usage.totalTokens
          } else {
            total.totalTokens += num(usage.inputTokens) + num(usage.outputTokens) + num(usage.cacheReadTokens) + num(usage.cacheWriteTokens)
          }
          if (typeof usage.reasoningTokens === 'number' && Number.isFinite(usage.reasoningTokens)) {
            total.reasoningTokens = (total.reasoningTokens ?? 0) + Math.max(0, usage.reasoningTokens)
            sawReasoning = true
          }
        }
        if (!sawReasoning) delete total.reasoningTokens
        return total
      }
      return { status: 'unavailable', reason: 'no durable usage was reported for this turn' }
    }
    const value = {
      status: 'reported',
      source: 'durable',
      inputTokens: this._usage.inputTokens,
      outputTokens: this._usage.outputTokens,
      cacheReadTokens: this._usage.cacheReadTokens,
      cacheWriteTokens: this._usage.cacheWriteTokens,
      totalTokens: this._usage.totalTokens,
      messageCount: this._usage.messageCount,
    }
    if (this._usage.sawReasoning) value.reasoningTokens = this._usage.reasoningTokens
    return value
  }

  get streamStats() {
    return { ...this._streamStats }
  }
}
