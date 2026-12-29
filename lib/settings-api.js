// Same-origin JSON API for the mailbox settings client. This module only
// translates HTTP to SettingsCenter and never calls a model or shell.
import { SettingsError } from './settings-store.js'
import { WorkspaceError } from './workspace-manager.js'
import { CacheCleanupError } from './cache-cleanup.js'
import { isPlainObject } from './protocol.js'

export const SETTINGS_API_PREFIX = '/.dsh-muse-mailbox'
const MAX_BODY_BYTES = 65536

class HttpError extends Error {
  constructor(status, code, message) {
    super(message)
    this.name = 'HttpError'
    this.status = status
    this.code = code
  }
}

function allowedOrigin(req) {
  const origin = req.headers?.origin
  if (origin === undefined) return true
  const host = req.headers?.host
  if (typeof origin !== 'string' || typeof host !== 'string') return false
  try {
    const parsed = new URL(origin)
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.host.toLowerCase() === host.toLowerCase()
  } catch {
    return false
  }
}

async function readJson(req) {
  const type = String(req.headers?.['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase()
  if (type !== 'application/json') throw new HttpError(415, 'unsupported_media_type', 'Content-Type 必须是 application/json')
  const declared = Number(req.headers?.['content-length'])
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) throw new HttpError(413, 'body_too_large', '请求内容过大')
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buffer.length
    if (total > MAX_BODY_BYTES) throw new HttpError(413, 'body_too_large', '请求内容过大')
    chunks.push(buffer)
  }
  let value
  try {
    value = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new HttpError(400, 'invalid_json', '请求内容不是有效 JSON')
  }
  if (!isPlainObject(value)) throw new HttpError(400, 'invalid_json', '请求内容必须是 JSON 对象')
  return value
}

function send(res, status, body, extraHeaders = {}) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(payload)),
    'Cache-Control': 'no-store, max-age=0',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    ...extraHeaders,
  })
  res.end(payload)
}

function classifyError(error) {
  if (error instanceof HttpError) return { status: error.status, code: error.code, message: error.message }
  if (error instanceof SettingsError) {
    const status = error.code === 'workspace_not_found' ? 404
      : error.code === 'settings_conflict' ? 409
        : (error.code === 'workspace_unavailable' || error.code === 'cache_cleanup_unavailable') ? 503 : 400
    return { status, code: error.code, message: error.message }
  }
  if (error instanceof WorkspaceError) {
    const map = {
      invalid_name: 400,
      invalid_path: 400,
      not_directory: 400,
      name_conflict: 409,
      path_not_found: 404,
      permission_denied: 403,
      unavailable: 503,
      list_failed: 502,
      invalid_registry_response: 502,
      registration_failed: 500,
    }
    return { status: map[error.code] ?? 500, code: error.code, message: error.message }
  }
  if (error instanceof CacheCleanupError) {
    const status = error.code === 'cache_plan_changed' ? 409
      : error.code === 'cache_inbox_unreadable' ? 503 : 400
    return { status, code: error.code, message: error.message }
  }
  return { status: 500, code: 'internal_error', message: '服务器内部错误，请稍后重试' }
}

/**
 * Build a prefix route handler for DSH's webServer.
 * Expected center API: snapshot(), status(), saveSettings(patch),
 * listWorkspaces(), selectWorkspace(id), createWorkspace(input),
 * registerExisting(path).
 */
export function createSettingsApi(center, { onError = null } = {}) {
  if (!center) throw new TypeError('createSettingsApi requires a SettingsCenter')
  return async function handleSettingsRequest(req, res, peer) {
    try {
      if (peer?.principal?.kind !== 'owner') throw new HttpError(403, 'principal_forbidden', '只允许本机 profile 所有者访问')
      if (!allowedOrigin(req)) throw new HttpError(403, 'origin_forbidden', '只允许同源访问')
      if (String(req.headers?.['sec-fetch-site'] ?? '').toLowerCase() === 'cross-site') {
        throw new HttpError(403, 'origin_forbidden', '只允许同源访问')
      }
      const pathname = new URL(req.url ?? '/', 'http://localhost').pathname
      if (!pathname.startsWith(`${SETTINGS_API_PREFIX}/`)) throw new HttpError(404, 'not_found', '接口不存在')
      const route = pathname.slice(SETTINGS_API_PREFIX.length)
      const method = req.method ?? 'GET'
      if (route === '/api/settings') {
        if (method === 'GET') return send(res, 200, { ok: true, ...center.snapshot() })
        if (method === 'POST') {
          const body = await readJson(req)
          if (!isPlainObject(body.settings)) throw new HttpError(400, 'invalid_settings_patch', '请求缺少 settings 对象')
          return send(res, 200, { ok: true, ...(await center.saveSettings(body.settings, body.expectedRevision ?? null)) })
        }
      } else if (route === '/api/status') {
        if (method === 'GET') return send(res, 200, { ok: true, ...center.status() })
      } else if (route === '/api/workspaces') {
        if (method === 'GET') return send(res, 200, { ok: true, ...(await center.listWorkspaces()) })
      } else if (route === '/api/reminders') {
        if (method === 'GET') return send(res, 200, { ok: true, ...center.reminders() })
      } else if (route === '/api/execution-options') {
        if (method === 'GET') return send(res, 200, { ok: true, ...(await center.executionOptions()) })
      } else if (route === '/api/cache-cleanup/preview') {
        if (method === 'GET') return send(res, 200, { ok: true, ...(await center.cacheCleanupPreview()) })
      } else if (route === '/api/cache-cleanup/apply') {
        if (method === 'POST') {
          const body = await readJson(req)
          if (body.confirm !== true) throw new HttpError(400, 'cache_confirmation_required', '请先确认清理，不会自动执行')
          if (typeof body.expectedPlanDigest !== 'string' || !/^[a-f0-9]{64}$/.test(body.expectedPlanDigest)) {
            throw new HttpError(400, 'invalid_cache_cleanup_request', '缺少有效的清理计划，请重新加载预览')
          }
          return send(res, 200, { ok: true, ...(await center.applyCacheCleanup({ confirm: true, expectedPlanDigest: body.expectedPlanDigest })) })
        }
      } else if (route === '/api/workspaces/select') {
        if (method === 'POST') {
          const body = await readJson(req)
          if (!Object.hasOwn(body, 'workspaceId') || !(body.workspaceId === null || typeof body.workspaceId === 'string')) {
            throw new HttpError(400, 'invalid_default_workspace', 'workspaceId 必须是字符串或 null')
          }
          return send(res, 200, { ok: true, ...(await center.selectWorkspace(body.workspaceId)) })
        }
      } else if (route === '/api/workspaces/new') {
        if (method === 'POST') {
          const body = await readJson(req)
          if (typeof body.name !== 'string' || !(body.parentDirectory === undefined || body.parentDirectory === null || typeof body.parentDirectory === 'string')) {
            throw new HttpError(400, 'invalid_workspace_request', '请填写工作区名称和可选的父目录')
          }
          return send(res, 200, { ok: true, ...(await center.createWorkspace({ name: body.name, parentDirectory: body.parentDirectory ?? null })) })
        }
      } else if (route === '/api/workspaces/existing') {
        if (method === 'POST') {
          const body = await readJson(req)
          if (typeof body.path !== 'string') throw new HttpError(400, 'invalid_path', '请填写已有文件夹的绝对路径')
          return send(res, 200, { ok: true, ...(await center.registerExisting(body.path)) })
        }
      } else {
        throw new HttpError(404, 'not_found', '接口不存在')
      }
      throw new HttpError(405, 'method_not_allowed', '不支持该请求方法')
    } catch (error) {
      const classified = classifyError(error)
      if (classified.status >= 500) {
        try { onError?.(error) } catch {}
      }
      const headers = classified.status === 405 ? { Allow: 'GET, POST' } : {}
      return send(res, classified.status, { ok: false, error: { code: classified.code, message: classified.message } }, headers)
    }
  }
}
