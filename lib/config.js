import path from 'node:path'
import { isPlainObject } from './protocol.js'

export const DEFAULT_CONFIG = Object.freeze({
  mailboxRoot: 'D:/Muse-DSH-Bridge',
  pollIntervalMs: 1000,
  heartbeatIntervalMs: 5000,
  inputTimeoutMs: 60000,
  settleGraceMs: 1200,
  answerSummaryMaxChars: 1000,
  maxTaskBytes: 1024 * 1024,
  maxPromptChars: 100000,
  defaultCwd: null,
})

function integerInRange(raw, name, fallback, min, max) {
  const value = raw[name] ?? fallback
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`config.${name} must be an integer in [${min}, ${max}]`)
  }
  return value
}

function optionalAbsolutePath(raw, name, fallback) {
  const value = raw[name] ?? fallback
  if (value === null || value === undefined) return null
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096 || !path.isAbsolute(value)) {
    throw new Error(`config.${name} must be an absolute path or null`)
  }
  return path.resolve(value)
}

export function normalizeConfig(input) {
  if (input !== undefined && input !== null && !isPlainObject(input)) throw new Error('plugin config must be an object')
  const raw = input ?? {}
  const mailboxRoot = optionalAbsolutePath(raw, 'mailboxRoot', DEFAULT_CONFIG.mailboxRoot)
  const defaultCwd = optionalAbsolutePath(raw, 'defaultCwd', DEFAULT_CONFIG.defaultCwd)
  return {
    mailboxRoot,
    pollIntervalMs: integerInRange(raw, 'pollIntervalMs', DEFAULT_CONFIG.pollIntervalMs, 2, 60000),
    heartbeatIntervalMs: integerInRange(raw, 'heartbeatIntervalMs', DEFAULT_CONFIG.heartbeatIntervalMs, 2, 600000),
    inputTimeoutMs: integerInRange(raw, 'inputTimeoutMs', DEFAULT_CONFIG.inputTimeoutMs, 100, 3600000),
    settleGraceMs: integerInRange(raw, 'settleGraceMs', DEFAULT_CONFIG.settleGraceMs, 0, 10000),
    answerSummaryMaxChars: integerInRange(raw, 'answerSummaryMaxChars', DEFAULT_CONFIG.answerSummaryMaxChars, 16, 100000),
    maxTaskBytes: integerInRange(raw, 'maxTaskBytes', DEFAULT_CONFIG.maxTaskBytes, 1024, 16 * 1024 * 1024),
    maxPromptChars: integerInRange(raw, 'maxPromptChars', DEFAULT_CONFIG.maxPromptChars, 1, 1000000),
    defaultCwd,
  }
}
