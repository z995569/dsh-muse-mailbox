// Workspace registration for the mailbox settings page.
//
// This module only ever changes the Workspace registry through DSH's real
// WorkspaceController. It never edits profile files, and it never creates a
// Session. The manager creates only the one folder explicitly requested for
// a new Muse workspace; failures roll back empty folders it created itself.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export class WorkspaceError extends Error {
  constructor(code, message, cause = null) {
    super(message)
    this.name = 'WorkspaceError'
    this.code = code
    if (cause !== null) this.cause = cause
  }
}

function errorCode(error) {
  return typeof error?.code === 'string' ? error.code : ''
}

function isPermissionError(error) {
  const code = errorCode(error)
  return code === 'EACCES' || code === 'EPERM'
}

function describe(error) {
  const code = errorCode(error)
  return `${code ? `${code}: ` : ''}${error instanceof Error ? error.message : String(error)}`
}

function asWorkspaceError(action, error) {
  if (error instanceof WorkspaceError) return error
  if (isPermissionError(error)) {
    return new WorkspaceError('permission_denied', `${action}失败：没有足够的文件系统权限（${describe(error)}）`, error)
  }
  return new WorkspaceError('registration_failed', `${action}失败：${describe(error)}`, error)
}

function requireAbsoluteText(value, label) {
  if (typeof value !== 'string' || value.trim() === '' || value.includes('\0')) {
    throw new WorkspaceError('invalid_path', `${label}必须是非空路径`)
  }
  const trimmed = value.trim()
  if (!path.isAbsolute(trimmed)) throw new WorkspaceError('invalid_path', `${label}必须是绝对路径`)
  return path.resolve(trimmed)
}

function validateWorkspaceName(value) {
  if (typeof value !== 'string') throw new WorkspaceError('invalid_name', '工作区名称必须是字符串')
  const name = value.trim()
  if (name === '' || name === '.' || name === '..') throw new WorkspaceError('invalid_name', '工作区名称不能为空或仅包含相对路径片段')
  if (name.length > 80) throw new WorkspaceError('invalid_name', '工作区名称不能超过 80 个字符')
  if (/[<>:"/\\|?*\u0000-\u001f]/.test(name)) throw new WorkspaceError('invalid_name', '工作区名称包含 Windows 不允许的字符')
  if (/[. ]$/.test(name)) throw new WorkspaceError('invalid_name', '工作区名称不能以点或空格结尾')
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(name)) throw new WorkspaceError('invalid_name', '工作区名称不能使用 Windows 保留设备名')
  return name
}

function canonicalExistingDirectory(target, action) {
  let canonical
  try {
    canonical = fs.realpathSync.native(target)
  } catch (error) {
    if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') {
      throw new WorkspaceError('path_not_found', `${action}失败：路径不存在：${target}`, error)
    }
    throw asWorkspaceError(action, error)
  }
  let stat
  try {
    stat = fs.statSync(canonical)
  } catch (error) {
    throw asWorkspaceError(action, error)
  }
  if (!stat.isDirectory()) throw new WorkspaceError('not_directory', `${action}失败：路径不是文件夹：${target}`)
  try {
    fs.accessSync(canonical, fs.constants.R_OK)
    // DSH needs to enumerate a workspace. This also turns a denied directory
    // into a clear permission error before the registry is asked to mutate.
    fs.readdirSync(canonical)
  } catch (error) {
    if (isPermissionError(error)) throw asWorkspaceError(action, error)
    throw asWorkspaceError(action, error)
  }
  return canonical
}

function normalizeWorkspace(workspace, requestedPath) {
  if (!workspace || typeof workspace !== 'object'
    || typeof workspace.workspaceId !== 'string' || workspace.workspaceId.length === 0
    || typeof workspace.path !== 'string' || workspace.path.length === 0
    || typeof workspace.defaultEnvironmentId !== 'string' || workspace.defaultEnvironmentId.length === 0) {
    throw new WorkspaceError('invalid_registry_response', 'DSH 工作区注册返回了无法识别的结果')
  }
  return {
    workspaceId: workspace.workspaceId,
    path: workspace.path || requestedPath,
    title: typeof workspace.title === 'string' ? workspace.title : null,
    defaultEnvironmentId: workspace.defaultEnvironmentId,
  }
}

function removeEmptyDirectory(directory) {
  try {
    fs.rmdirSync(directory)
    return true
  } catch (error) {
    // Never remove a directory that gained content concurrently, and do not
    // hide the original registration failure behind a cleanup error.
    return errorCode(error) === 'ENOENT'
  }
}

/**
 * Serialized Workspace registration/creation tied to the live controller.
 * The constructor is synchronous; all mutations and controller calls are async.
 */
export class WorkspaceManager {
  constructor({ workspaceController, now = () => Date.now(), museRoot = null } = {}) {
    if (!workspaceController || typeof workspaceController.create !== 'function') {
      throw new WorkspaceError('unavailable', 'DSH 工作区控制器不可用')
    }
    this.controller = workspaceController
    this.now = now
    this.museRoot = typeof museRoot === 'string' && museRoot.trim() !== ''
      ? path.resolve(museRoot)
      : path.join(os.homedir(), 'Documents', 'Muse')
    this.queue = Promise.resolve()
  }

  _serialize(operation) {
    const next = this.queue.then(operation, operation)
    // Keep the queue alive after an intentional rejection; callers still see
    // their own operation's error.
    this.queue = next.catch(() => {})
    return next
  }

  /**
   * Register an already-existing folder. Missing paths are rejected and are
   * never created by this method. Re-registering the same canonical folder is
   * idempotent because WorkspaceController.create returns {created:false}.
   */
  registerExisting(targetPath) {
    return this._serialize(async () => {
      const action = '注册已有文件夹'
      const requested = requireAbsoluteText(targetPath, '文件夹路径')
      let canonical
      try {
        canonical = canonicalExistingDirectory(requested, action)
      } catch (error) {
        throw asWorkspaceError(action, error)
      }
      return this._registerCanonical(canonical, action)
    })
  }

  async _registerCanonical(canonical, action) {
    let result
    try {
      result = await this.controller.create({ path: canonical })
    } catch (error) {
      throw asWorkspaceError(action, error)
    }
    let workspace
    try {
      workspace = normalizeWorkspace(result?.workspace, canonical)
    } catch (error) {
      // A malformed response is not safe to use as a default workspace. If
      // the registry did return an id for a brand-new record, try to roll it
      // back so a half-visible entry is not left behind.
      const id = typeof result?.workspace?.workspaceId === 'string' ? result.workspace.workspaceId : null
      if (id && result?.created === true && typeof this.controller.delete === 'function') {
        try { await this.controller.delete({ workspaceId: id }) } catch {}
      }
      throw error
    }
    return {
      ok: true,
      action: result?.created === true ? 'registered' : 'reused',
      created: result?.created === true,
      folderCreated: false,
      workspace,
    }
  }

  /**
   * Create one new folder below parentDirectory (default Documents/Muse),
   * then register it. An existing same-named folder is never overwritten: if
   * it is a real folder, it is reused through the idempotent registration.
   */
  createNew({ name, parentDirectory = null } = {}) {
    return this._serialize(async () => {
      const action = '新建 Muse 工作区'
      let safeName
      try {
        safeName = validateWorkspaceName(name)
      } catch (error) {
        throw asWorkspaceError(action, error)
      }
      if (parentDirectory !== null && parentDirectory !== undefined && typeof parentDirectory !== 'string') {
        throw new WorkspaceError('invalid_path', '父目录必须是路径字符串')
      }
      const parent = (parentDirectory === null || parentDirectory === undefined || parentDirectory.trim() === '')
        ? this.museRoot
        : requireAbsoluteText(parentDirectory, '父目录')
      const candidate = path.join(parent, safeName)
      if (path.dirname(candidate) !== parent) throw new WorkspaceError('invalid_path', '工作区路径越过了父目录')

      let candidateExisted = false
      try {
        const existing = await fs.promises.lstat(candidate)
        candidateExisted = true
        if (!existing.isDirectory()) throw new WorkspaceError('name_conflict', `已存在同名文件或链接，不能新建工作区：${candidate}`)
      } catch (error) {
        if (error instanceof WorkspaceError) throw error
        if (errorCode(error) !== 'ENOENT') throw asWorkspaceError(action, error)
      }
      if (candidateExisted) {
        try {
          const canonical = canonicalExistingDirectory(candidate, action)
          const reused = await this._registerCanonical(canonical, action)
          return { ...reused, folderCreated: false, reusedExistingFolder: true }
        } catch (error) {
          throw asWorkspaceError(action, error)
        }
      }

      // Track directories we create so a failed registration can be rolled
      // back without touching any pre-existing folder or content.
      const parentChain = []
      let cursor = parent
      while (true) {
        try { await fs.promises.access(cursor); break } catch (error) {
          if (errorCode(error) !== 'ENOENT') throw asWorkspaceError(action, error)
        }
        parentChain.push(cursor)
        const up = path.dirname(cursor)
        if (up === cursor) break
        cursor = up
      }
      const createdParents = []
      let folderCreated = false
      try {
        for (const dir of parentChain.reverse()) {
          try {
            await fs.promises.mkdir(dir)
            createdParents.push(dir)
          } catch (error) {
            if (errorCode(error) !== 'EEXIST') throw error
          }
        }
        // Non-recursive mkdir is the commit point: never reuse a directory
        // that appeared between the lstat above and this call.
        try {
          await fs.promises.mkdir(candidate)
          folderCreated = true
        } catch (error) {
          if (errorCode(error) === 'EEXIST') {
            const stat = await fs.promises.lstat(candidate)
            if (!stat.isDirectory()) throw new WorkspaceError('name_conflict', `已存在同名文件或链接，不能新建工作区：${candidate}`)
            const canonical = canonicalExistingDirectory(candidate, action)
            const reused = await this._registerCanonical(canonical, action)
            return { ...reused, folderCreated: false, reusedExistingFolder: true }
          }
          throw error
        }
      } catch (error) {
        for (const dir of [...createdParents].reverse()) removeEmptyDirectory(dir)
        throw asWorkspaceError(action, error)
      }

      let result = null
      try {
        result = await this.controller.create({ path: candidate })
        const workspace = normalizeWorkspace(result?.workspace, candidate)
        return {
          ok: true,
          action: 'created',
          created: true,
          folderCreated,
          workspace,
        }
      } catch (error) {
        // A failed registration must not leave our newly-created folder. If
        // the controller had returned an id but its record was malformed,
        // remove that new record first (it was created for this new folder).
        const id = typeof result?.workspace?.workspaceId === 'string' ? result.workspace.workspaceId : null
        if (id && result?.created === true && typeof this.controller.delete === 'function') {
          try { await this.controller.delete({ workspaceId: id }) } catch {}
        }
        if (folderCreated) removeEmptyDirectory(candidate)
        for (const dir of [...createdParents].reverse()) removeEmptyDirectory(dir)
        throw asWorkspaceError(action, error)
      }
    })
  }

  /**
   * Read the current workspace baseline (no Session creation, no Prompt).
   * A bounded follow iterator is closed immediately after its first frame.
   */
  listWorkspaces(timeoutMs = 5000) {
    return this._serialize(async () => {
      if (typeof this.controller.follow !== 'function') throw new WorkspaceError('unavailable', 'DSH 工作区列表不可用')
      const abort = new AbortController()
      const timer = setTimeout(() => abort.abort(), timeoutMs)
      timer.unref?.()
      let iterator
      try {
        iterator = this.controller.follow(abort.signal)[Symbol.asyncIterator]()
        const first = await iterator.next()
        if (first.done || first.value?.type !== 'baseline') throw new Error('工作区列表没有返回 baseline')
        const items = first.value.value?.items
        if (!Array.isArray(items)) throw new Error('工作区 baseline 缺少 items')
        return {
          ok: true,
          workspaces: items.filter((item) => item && typeof item.workspaceId === 'string').map((item) => ({
            workspaceId: item.workspaceId,
            path: typeof item.path === 'string' ? item.path : null,
            title: typeof item.title === 'string' ? item.title : null,
            defaultEnvironmentId: typeof item.defaultEnvironmentId === 'string' ? item.defaultEnvironmentId : null,
          })),
        }
      } catch (error) {
        if (error instanceof WorkspaceError) throw error
        throw new WorkspaceError('list_failed', `读取工作区列表失败：${describe(error)}`, error)
      } finally {
        clearTimeout(timer)
        try { abort.abort(); await iterator?.return?.() } catch {}
      }
    })
  }
}
