// Settings use cases shared by the HTTP API and integration tests.
//
// Every mutation is validated and persisted before the running mailbox
// service is reconfigured. No operation in this module invokes a model.
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { normalizeSettings, SettingsError } from './settings-store.js'
import { isPlainObject } from './protocol.js'

function writableRootError(error) {
  const code = typeof error?.code === 'string' ? error.code : ''
  return `${code ? `${code}: ` : ''}${error instanceof Error ? error.message : String(error)}`.replace(/\s+/g, ' ').slice(0, 260)
}

/**
 * Create the user-selected directory if needed and prove that this process
 * can write and read it. Only a uniquely named probe file is written, and it
 * is removed immediately. The mailbox task layout is not created here.
 */
export function assertWritableMailboxRoot(root) {
  const resolved = path.resolve(root)
  let stat
  try {
    stat = fs.statSync(resolved)
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      throw new SettingsError('mailbox_root_unusable', `信箱目录不可用：${writableRootError(error)}`)
    }
    try {
      fs.mkdirSync(resolved, { recursive: true })
      stat = fs.statSync(resolved)
    } catch (mkdirError) {
      throw new SettingsError('mailbox_root_unusable', `无法创建信箱目录：${writableRootError(mkdirError)}`)
    }
  }
  if (!stat.isDirectory()) throw new SettingsError('mailbox_root_unusable', '信箱路径不是文件夹')
  const token = randomUUID()
  const probe = path.join(resolved, `.muse-mailbox-write-probe-${process.pid}-${token}.tmp`)
  let fd = null
  try {
    fd = fs.openSync(probe, 'wx', 0o600)
    fs.writeFileSync(fd, token, 'utf8')
    fs.closeSync(fd)
    fd = null
    if (fs.readFileSync(probe, 'utf8') !== token) throw new Error('probe read-back mismatch')
  } catch (error) {
    throw new SettingsError('mailbox_root_unusable', `信箱目录不可写：${writableRootError(error)}`)
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd) } catch {}
    }
    try { fs.rmSync(probe, { force: true }) } catch {}
  }
  return resolved
}

function requireWorkspaceManager(manager) {
  if (!manager) throw new SettingsError('workspace_unavailable', 'DSH 工作区管理不可用')
}

export class SettingsCenter {
  constructor({ settingsStore, service, workspaceManager, now = () => Date.now() }) {
    if (!settingsStore || typeof settingsStore.save !== 'function' || typeof settingsStore.snapshot !== 'function') {
      throw new TypeError('SettingsCenter requires a SettingsStore')
    }
    if (!service || typeof service.updateSettings !== 'function' || typeof service.settingsSnapshot !== 'function') {
      throw new TypeError('SettingsCenter requires a MailboxService')
    }
    this.store = settingsStore
    this.service = service
    this.workspaces = workspaceManager ?? null
    this.now = now
    this.queue = Promise.resolve()
  }

  _serialize(operation) {
    const next = this.queue.then(operation, operation)
    this.queue = next.catch(() => {})
    return next
  }

  snapshot() {
    const stored = this.store.snapshot()
    const effective = this.service.settingsSnapshot()
    return {
      ...stored,
      runtime: {
        state: this.service.state,
        enabled: effective.settings.enabled,
        settingsStatus: effective.status,
        settingsUpdatedAt: effective.updatedAt,
        mailboxRootMatches: path.resolve(effective.settings.mailboxRoot).toLowerCase() === path.resolve(stored.settings.mailboxRoot).toLowerCase(),
      },
    }
  }

  /** Read-only and deliberately model-free. */
  status() {
    return { tokenUse: { status: 'not_applicable' }, ...this.snapshot() }
  }

  /** Read-only notification metadata; no approval/question content is exposed. */
  reminders() {
    if (typeof this.service.reminders !== 'function') return { latestSeq: 0, reminders: [] }
    return this.service.reminders()
  }

  /**
   * Live, read-only DSH catalogs used by the Muse mailbox settings page for
   * task defaults. This never calls a model, mutates a DSH setting, or exposes
   * provider credentials/errors; an unavailable component stays marked as such.
   */
  async executionOptions() {
    return this.service._executionOptionsCatalog()
  }

  /** Read-only inventory of terminal mailbox cache files. Never runs a model. */
  cacheCleanupPreview() {
    return this._serialize(() => {
      if (typeof this.service.cacheCleanupPreview !== 'function') {
        throw new SettingsError('cache_cleanup_unavailable', '当前信箱服务不支持缓存清理')
      }
      return this.service.cacheCleanupPreview()
    })
  }

  /** User-confirmed, digest-pinned cleanup of terminal cache files only. */
  applyCacheCleanup(input) {
    return this._serialize(() => {
      if (typeof this.service.applyCacheCleanup !== 'function') {
        throw new SettingsError('cache_cleanup_unavailable', '当前信箱服务不支持缓存清理')
      }
      return this.service.applyCacheCleanup(input)
    })
  }

  async listWorkspaces() {
    requireWorkspaceManager(this.workspaces)
    return this.workspaces.listWorkspaces()
  }

  /**
   * Workspace creation/registration mutates DSH's registry before the new
   * default can be saved. Check the configuration-dependent failure (an
   * enabled profile with an unusable mailbox root) before taking that step.
   */
  _preflightWorkspaceSave() {
    const current = this.store.snapshot().settings
    if (current.enabled) assertWritableMailboxRoot(current.mailboxRoot)
  }

  /**
   * Best-effort compensation for a just-created registration whose settings
   * save failed. Only DSH's public delete method is used; a pre-existing
   * registration or a pre-existing folder is never removed here.
   */
  async _compensateRegistration(result) {
    if (result?.created !== true) return
    const id = result.workspace?.workspaceId
    const deleteMethod = this.workspaces?.controller?.delete
    if (typeof id !== 'string' || typeof deleteMethod !== 'function') return
    try {
      await deleteMethod.call(this.workspaces.controller, { workspaceId: id })
    } catch {
      // If the registry record could not be removed, keeping its folder is
      // safer than leaving a registered path that no longer exists.
      return
    }
    try {
      if (result.folderCreated === true && typeof result.workspace?.path === 'string') {
        fs.rmdirSync(result.workspace.path)
      }
    } catch {
      // Non-empty or concurrently reused folder: never force-remove it.
    }
  }

  async _saveWorkspaceDefault(result) {
    try {
      return await this._saveUnsafe({
        defaultWorkspaceId: result.workspace.workspaceId,
        defaultWorkspacePath: result.workspace.path,
      })
    } catch (error) {
      await this._compensateRegistration(result)
      throw error
    }
  }

  async _saveUnsafe(patch, expectedRevision = null) {
    if (!isPlainObject(patch)) throw new SettingsError('invalid_settings_patch', '保存内容必须是 JSON 对象')
    const before = this.store.snapshot()
    const current = before.settings
    if (expectedRevision !== null && expectedRevision !== undefined) {
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
        throw new SettingsError('invalid_expected_revision', 'expectedRevision 必须是非负整数')
      }
      if (expectedRevision !== before.revision) {
        throw new SettingsError('settings_conflict', '设置已被另一个窗口或操作更新，请刷新后重试')
      }
    }
    const checked = normalizeSettings({ ...current, ...patch })
    // A disabled plugin may keep an unavailable historical root on disk. It
    // must still be possible to open settings and turn the feature back off.
    if (checked.enabled) assertWritableMailboxRoot(checked.mailboxRoot)
    const saved = this.store.save(checked)
    try {
      await this.service.updateSettings(saved.settings, { status: saved.status, updatedAt: saved.updatedAt })
      return this.snapshot()
    } catch (error) {
      // Roll the durable file and live runtime back together. If the service
      // failed after mutating part of its state, restoring the previous
      // validated settings is the only safe consistent checkpoint.
      let rollback = null
      try {
        rollback = this.store.save(current)
        await this.service.updateSettings(rollback.settings, { status: rollback.status, updatedAt: rollback.updatedAt })
      } catch (rollbackError) {
        const reason = rollbackError instanceof Error ? rollbackError.message : String(rollbackError)
        throw new SettingsError('settings_apply_failed', `设置应用失败且未能回滚：${reason}`.slice(0, 300))
      }
      throw new SettingsError('settings_apply_failed', `设置未应用，已恢复原设置：${error instanceof Error ? error.message : String(error)}`.slice(0, 300))
    }
  }

  /** Persist a complete or partial settings object, then apply it live. */
  saveSettings(patch, expectedRevision = null) {
    return this._serialize(() => this._saveUnsafe(patch, expectedRevision))
  }

  /**
   * Select an existing registered workspace, or pass null to clear the
   * default. The path is always the one returned by the live registry, never
   * an unchecked path supplied by the browser.
   */
  selectWorkspace(workspaceId) {
    return this._serialize(async () => {
      requireWorkspaceManager(this.workspaces)
      if (workspaceId === null) return this._saveUnsafe({ defaultWorkspaceId: null, defaultWorkspacePath: null })
      if (typeof workspaceId !== 'string' || workspaceId.length === 0) {
        throw new SettingsError('invalid_default_workspace', '请选择有效的工作区')
      }
      const listed = await this.workspaces.listWorkspaces()
      const found = listed.workspaces.find((item) => item.workspaceId === workspaceId)
      if (!found || typeof found.path !== 'string' || found.path.length === 0) {
        throw new SettingsError('workspace_not_found', '所选工作区已不在 DSH 工作区注册表中')
      }
      return this._saveUnsafe({ defaultWorkspaceId: found.workspaceId, defaultWorkspacePath: found.path })
    })
  }

  /** Create/register through DSH, then make the resulting workspace default. */
  createWorkspace({ name, parentDirectory = null } = {}) {
    return this._serialize(async () => {
      requireWorkspaceManager(this.workspaces)
      this._preflightWorkspaceSave()
      const result = await this.workspaces.createNew({ name, parentDirectory })
      const snapshot = await this._saveWorkspaceDefault(result)
      return { ...snapshot, registration: result }
    })
  }

  /** Register an existing folder through DSH, then make it default. */
  registerExisting(targetPath) {
    return this._serialize(async () => {
      requireWorkspaceManager(this.workspaces)
      this._preflightWorkspaceSave()
      const result = await this.workspaces.registerExisting(targetPath)
      const snapshot = await this._saveWorkspaceDefault(result)
      return { ...snapshot, registration: result }
    })
  }
}
