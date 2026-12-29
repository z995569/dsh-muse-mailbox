import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { WorkspaceManager, WorkspaceError } from '../lib/workspace-manager.js'

const key = (value) => path.resolve(value).toLowerCase()

class FakeWorkspaceController {
  constructor({ failCreate = null, malformed = null } = {}) {
    this.records = new Map()
    this.createCalls = []
    this.deleteCalls = []
    this.failCreate = failCreate
    this.malformed = malformed
    this.counter = 0
  }
  async create({ path: directory }) {
    this.createCalls.push(directory)
    const canonical = fs.realpathSync.native(directory)
    if (this.failCreate?.(canonical)) throw this.failCreate(canonical)
    if (this.records.has(key(canonical))) return { workspace: this.records.get(key(canonical)), created: false }
    const workspace = { workspaceId: `ws-${++this.counter}`, path: canonical, title: path.basename(canonical), defaultEnvironmentId: `env-${this.counter}` }
    this.records.set(key(canonical), workspace)
    if (this.malformed?.(canonical)) return { workspace: { workspaceId: workspace.workspaceId }, created: true }
    return { workspace, created: true }
  }
  async delete({ workspaceId }) {
    this.deleteCalls.push(workspaceId)
    for (const [k, v] of this.records) if (v.workspaceId === workspaceId) this.records.delete(k)
  }
  async *follow(signal) {
    if (signal?.aborted) throw new Error('aborted')
    yield { type: 'baseline', value: { items: [...this.records.values()] } }
    await new Promise((_, reject) => signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true }))
  }
}

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-ws-unit-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

test('createNew makes one folder, registers it once, and duplicate-new reuses it without a duplicate record', async (t) => {
  const root = tempRoot(t)
  const parent = path.join(root, 'Muse')
  const controller = new FakeWorkspaceController()
  const manager = new WorkspaceManager({ workspaceController: controller })
  const first = await manager.createNew({ name: '客户项目 01', parentDirectory: parent })
  assert.equal(first.ok, true)
  assert.equal(first.action, 'created')
  assert.equal(first.created, true)
  assert.equal(first.folderCreated, true)
  assert.equal(first.workspace.path, fs.realpathSync.native(path.join(parent, '客户项目 01')))
  assert.equal(fs.statSync(first.workspace.path).isDirectory(), true)
  assert.equal(controller.createCalls.length, 1)
  assert.equal(controller.records.size, 1)

  const sentinel = path.join(first.workspace.path, 'keep.txt')
  fs.writeFileSync(sentinel, 'existing content is not reset', 'utf8')
  const second = await manager.createNew({ name: '客户项目 01', parentDirectory: parent })
  assert.equal(second.action, 'reused')
  assert.equal(second.created, false)
  assert.equal(second.folderCreated, false)
  assert.equal(second.reusedExistingFolder, true)
  assert.equal(second.workspace.workspaceId, first.workspace.workspaceId)
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'existing content is not reset')
  assert.equal(controller.createCalls.length, 2)
  assert.equal(controller.records.size, 1)
})

test('registerExisting selects an existing folder without creating files, then reuses the same id', async (t) => {
  const root = tempRoot(t)
  const folder = path.join(root, 'existing-project')
  fs.mkdirSync(folder)
  fs.writeFileSync(path.join(folder, 'original.txt'), 'original', 'utf8')
  const before = fs.readdirSync(folder)
  const controller = new FakeWorkspaceController()
  const manager = new WorkspaceManager({ workspaceController: controller })
  const first = await manager.registerExisting(folder)
  assert.equal(first.action, 'registered')
  assert.equal(first.created, true)
  assert.equal(first.folderCreated, false)
  assert.equal(first.workspace.path, fs.realpathSync.native(folder))
  assert.deepEqual(fs.readdirSync(folder), before)
  assert.equal(fs.readFileSync(path.join(folder, 'original.txt'), 'utf8'), 'original')
  const second = await manager.registerExisting(folder)
  assert.equal(second.action, 'reused')
  assert.equal(second.created, false)
  assert.equal(second.workspace.workspaceId, first.workspace.workspaceId)
  assert.equal(controller.records.size, 1)
})

test('a missing selection fails path_not_found without mkdir or a controller call', async (t) => {
  const root = tempRoot(t)
  const missing = path.join(root, 'does-not-exist', 'nested')
  const controller = new FakeWorkspaceController()
  const manager = new WorkspaceManager({ workspaceController: controller })
  await assert.rejects(manager.registerExisting(missing), (error) => error instanceof WorkspaceError && error.code === 'path_not_found')
  assert.equal(fs.existsSync(path.dirname(missing)), false)
  assert.equal(controller.createCalls.length, 0)
  assert.equal(controller.records.size, 0)
})

test('selecting a file fails not_directory without changing the registry', async (t) => {
  const root = tempRoot(t)
  const file = path.join(root, 'not-a-folder.txt')
  fs.writeFileSync(file, 'x')
  const controller = new FakeWorkspaceController()
  const manager = new WorkspaceManager({ workspaceController: controller })
  await assert.rejects(manager.registerExisting(file), (error) => error instanceof WorkspaceError && error.code === 'not_directory')
  assert.equal(controller.createCalls.length, 0)
  assert.equal(controller.records.size, 0)
})

test('controller permission denial maps to permission_denied and leaves no new workspace record', async (t) => {
  const root = tempRoot(t)
  const folder = path.join(root, 'denied-project')
  fs.mkdirSync(folder)
  const denied = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
  const controller = new FakeWorkspaceController({ failCreate: (dir) => dir === fs.realpathSync.native(folder) ? denied : null })
  const manager = new WorkspaceManager({ workspaceController: controller })
  await assert.rejects(manager.registerExisting(folder), (error) => error instanceof WorkspaceError && error.code === 'permission_denied' && /permission|权限/i.test(error.message))
  assert.equal(controller.records.size, 0)
  assert.equal(fs.readdirSync(folder).length, 0)
})

test('failed new registration rolls back only the empty folder chain it created', async (t) => {
  const root = tempRoot(t)
  const parent = path.join(root, 'new-parent', 'Muse')
  const controller = new FakeWorkspaceController({ failCreate: () => new Error('registry rejected path') })
  const manager = new WorkspaceManager({ workspaceController: controller })
  await assert.rejects(manager.createNew({ name: 'will-rollback', parentDirectory: parent }), (error) => error instanceof WorkspaceError && error.code === 'registration_failed')
  assert.equal(fs.existsSync(path.join(root, 'new-parent')), false)
  assert.equal(fs.readdirSync(root).length, 0)
  assert.equal(controller.records.size, 0)

  const existingParent = path.join(root, 'existing-parent')
  fs.mkdirSync(existingParent)
  await assert.rejects(manager.createNew({ name: 'fail-here', parentDirectory: existingParent }), /注册失败|失败/)
  assert.deepEqual(fs.readdirSync(existingParent), [])
  assert.equal(fs.existsSync(existingParent), true)
})

test('malformed success response rolls back a newly registered record and newly-created folder', async (t) => {
  const root = tempRoot(t)
  const parent = path.join(root, 'p')
  const controller = new FakeWorkspaceController({ malformed: () => true })
  const manager = new WorkspaceManager({ workspaceController: controller })
  await assert.rejects(manager.createNew({ name: 'bad-response', parentDirectory: parent }), (error) => error instanceof WorkspaceError && error.code === 'invalid_registry_response')
  assert.equal(fs.existsSync(path.join(parent, 'bad-response')), false)
  assert.equal(fs.existsSync(parent), false)
  assert.equal(controller.records.size, 0)
  assert.equal(controller.deleteCalls.length, 1)
})

test('name and path validation rejects traversal, reserved names, non-absolute input, and file conflicts', async (t) => {
  const root = tempRoot(t)
  const controller = new FakeWorkspaceController()
  const manager = new WorkspaceManager({ workspaceController: controller })
  for (const name of ['', '.', '..', 'a/b', '..\\escape', 'CON', 'NUL.txt', 'bad<name>', 'trailing.', 'x'.repeat(81)]) {
    await assert.rejects(manager.createNew({ name, parentDirectory: root }), (error) => error instanceof WorkspaceError && error.code === 'invalid_name', name)
  }
  assert.deepEqual(fs.readdirSync(root), [])
  await assert.rejects(manager.registerExisting('relative/path'), (error) => error instanceof WorkspaceError && error.code === 'invalid_path')
  const file = path.join(root, 'same-name')
  fs.writeFileSync(file, 'user data')
  await assert.rejects(manager.createNew({ name: 'same-name', parentDirectory: root }), (error) => error instanceof WorkspaceError && error.code === 'name_conflict')
  assert.equal(fs.readFileSync(file, 'utf8'), 'user data')
  assert.equal(controller.records.size, 0)
})

test('registerExisting passes a canonical path through aliases, and listWorkspaces is read-only', async (t) => {
  const root = tempRoot(t)
  const folder = path.join(root, 'real-folder')
  fs.mkdirSync(folder)
  const alias = path.join(root, 'folder-alias')
  fs.symlinkSync(folder, alias, 'junction')
  const controller = new FakeWorkspaceController()
  const manager = new WorkspaceManager({ workspaceController: controller })
  const first = await manager.registerExisting(alias)
  const second = await manager.registerExisting(folder)
  assert.equal(first.workspace.workspaceId, second.workspace.workspaceId)
  assert.equal(controller.records.size, 1)
  const listed = await manager.listWorkspaces()
  assert.equal(listed.workspaces.length, 1)
  assert.equal(listed.workspaces[0].workspaceId, first.workspace.workspaceId)
  assert.deepEqual(controller.records.size, 1)
})

test('concurrent createNew calls with the same name serialize to one registry record', async (t) => {
  const root = tempRoot(t)
  const controller = new FakeWorkspaceController()
  const manager = new WorkspaceManager({ workspaceController: controller })
  const results = await Promise.all([
    manager.createNew({ name: 'race', parentDirectory: root }),
    manager.createNew({ name: 'race', parentDirectory: root }),
    manager.createNew({ name: 'race', parentDirectory: root }),
  ])
  assert.equal(new Set(results.map((result) => result.workspace.workspaceId)).size, 1)
  assert.equal(results.filter((result) => result.folderCreated).length, 1)
  assert.equal(controller.records.size, 1)
})
