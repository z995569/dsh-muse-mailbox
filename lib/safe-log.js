// Defense-in-depth logging helpers.
//
// Mailbox audit/diagnostic logs are never a place for model content. Callers
// should pass only event names, codes, ids and short fixed messages. These
// helpers additionally redact common credential shapes before text is written
// to a result, an audit file, a heartbeat or the host console.
export const LOG_LEVELS = Object.freeze(['off', 'error', 'warn', 'info', 'debug'])
const LEVEL_WEIGHT = Object.freeze({ off: 0, error: 1, warn: 2, info: 3, debug: 4 })

export function normalizeLogLevel(value, fallback = 'info') {
  return LOG_LEVELS.includes(value) ? value : fallback
}

export function sanitizeLogText(value, max = 500) {
  let text = value instanceof Error ? value.message : String(value ?? '')
  try {
    text = text.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    text = text.replace(/\b(Bearer)\s+[A-Za-z0-9._~+\/=-]+/gi, '$1 [REDACTED]')
    text = text.replace(/\bsk-[A-Za-z0-9_-]{8,}/g, '[REDACTED]')
    text = text.replace(/\b(api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|token|secret|password|passwd|cookie|set-cookie|authorization)\b(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1$2[REDACTED]')
    text = text.replace(/([?&#](?:token|key|api[_-]?key|secret|password|signature|sig|auth|access[_-]?token)=)[^&#\s]*/gi, '$1[REDACTED]')
    text = text.replace(/\/\/[^/\s:@]+:[^/\s@]+@/g, '//[REDACTED]@')
    text = text.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim()
  } catch {
    text = '[unprintable log text]'
  }
  return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text
}

export function errorAuditFields(error, max = 500) {
  const code = error && typeof error === 'object' && typeof error.code === 'string'
    ? error.code.slice(0, 80).replace(/[^A-Za-z0-9_.\/-]/g, '') || 'ERROR'
    : 'ERROR'
  return { code, message: sanitizeLogText(error, max) }
}

export function createSafeLogger({ level = 'info', sink = null } = {}) {
  let current = normalizeLogLevel(level)
  const emit = sink ?? ((severity, line) => {
    try {
      if (severity === 'error') console.error(line)
      else if (severity === 'warn') console.warn(line)
      else if (severity === 'info') console.info(line)
      else if (severity === 'debug') console.debug(line)
    } catch {}
  })
  const logger = {
    get level() { return current },
    setLevel(value) { current = normalizeLogLevel(value, current); return current },
    enabled(severity) { return LEVEL_WEIGHT[severity] !== undefined && LEVEL_WEIGHT[current] >= LEVEL_WEIGHT[severity] },
    log(severity, event, fields = null) {
      const normalized = severity === 'warning' ? 'warn' : severity
      if (!logger.enabled(normalized)) return false
      const safeEvent = String(event).replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 120)
      let suffix = ''
      if (fields && typeof fields === 'object') {
        const pieces = []
        for (const [key, value] of Object.entries(fields)) {
          if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') continue
          const safeKey = String(key).replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 60)
          if (!safeKey) continue
          pieces.push(`${safeKey}=${sanitizeLogText(value, 240)}`)
        }
        if (pieces.length > 0) suffix = ` ${pieces.join(' ')}`
      }
      try { emit(normalized, `[${safeEvent}]${suffix}`) } catch {}
      return true
    },
    error(event, fields) { return logger.log('error', event, fields) },
    warn(event, fields) { return logger.log('warn', event, fields) },
    info(event, fields) { return logger.log('info', event, fields) },
    debug(event, fields) { return logger.log('debug', event, fields) },
  }
  return logger
}
