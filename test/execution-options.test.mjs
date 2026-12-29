import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MailboxService } from '../lib/mailbox-service.js'
import { parseTaskBuffer } from '../lib/protocol.js'
import {
  projectAgentPresetCatalog,
  projectModelCatalog,
  projectPermissionModeCatalog,
  validateExecutionSelections,
} from '../lib/execution-options.js'
import { FakeSessionController, stopFakeTimers } from './helpers/fake-session-controller.mjs'
import { testSettings } from './helpers/test-settings.mjs'

const at = '2026-12-28T12:00:00.000Z'
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitUntil(predicate, timeoutMs = 3000, message = 'condition not met') {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await delay(5)
  }
  throw new Error(message)
}

function put(root, name, value) {
  fs.mkdirSync(path.join(root, 'inbox'), { recursive: true })
  fs.writeFileSync(path.join(root, 'inbox', name), typeof value === 'string' ? value : JSON.stringify(value))
}

function task(taskId, type, params = {}) {
  return { taskId, type, createdAt: at, params }
}

async function result(root, taskId) {
  const file = path.join(root, 'outbox', `${taskId}.result.json`)
  await waitUntil(() => fs.existsSync(file), 4000, `missing result ${taskId}`)
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

function makeHarness(t, { behavior, settings = {}, dependencies = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-execution-options-'))
  const fake = new FakeSessionController(behavior ? { behavior } : {})
  const service = new MailboxService({
    sessionController: fake,
    workspaceController: fake.workspaceController,
    settings: testSettings(root, settings),
    config: { mailboxRoot: root, pollIntervalMs: 5, heartbeatIntervalMs: 20, settleGraceMs: 25 },
    ...dependencies,
  })
  t.after(async () => {
    await service.stop()
    stopFakeTimers(fake)
    fs.rmSync(root, { recursive: true, force: true })
  })
  service.start()
  return { root, fake, service }
}

function liveCatalogDependencies() {
  const state = {
    failModels: false, failPermissions: false, failPresets: false,
    modelChecks: [], resolveCalls: [], resolveFailure: null,
  }
  const agentPresets = {
    async remoteExportList() {
      if (state.failPresets) throw new Error('preset backend down: token=must-not-leak')
      return {
        presets: [
          { id: 'standard', name: '标准模式', description: '默认的完整工具能力', isDefault: true },
          { id: 'chat', name: '低成本对话', description: '较轻上下文', isDefault: false },
          { id: 'broken-one', name: 'broken', broken: { reason: 'private loader error' } },
          { id: 'chat', name: 'duplicate' },
        ],
      }
    },
    async select(agent, preset) { return preset },
  }
  const modelController = {
    async catalog() {
      if (state.failModels) throw new Error('model backend down: apiKey=must-not-leak')
      return {
        default: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high', internal: 'drop' },
        groups: [
          {
            id: 'deepseek-account', name: 'DeepSeek', apiKey: 'must-not-leak', error: 'must-not-leak',
            models: [
              {
                id: 'deepseek-flash', name: 'DeepSeek Flash', description: '快速\n模型', badge: '推荐',
                reasoning: { defaultEffort: 'high', efforts: [{ id: 'low', name: '低' }, { id: 'high', name: '高' }, { id: 'high', name: '重复' }] },
                secret: 'must-not-leak',
              },
              { id: 'deepseek-pro', name: 'Pro' },
              { id: 'deepseek-flash', name: 'duplicate' },
            ],
          },
          { id: 'deepseek-account', name: 'duplicate provider', models: [{ id: 'x' }] },
          { id: 'empty-provider', models: [] },
        ],
      }
    },
  }
  const permissionPresets = {
    async catalog() {
      if (state.failPermissions) throw new Error('permission backend down')
      return {
        defaultPreset: 'workspace-write',
        options: [
          { id: 'read-only', name: '只读', description: '仅只读' },
          { id: 'workspace-write', name: '工作区可写', description: '仅工作区', credential: 'drop' },
          { id: 'read-only', name: 'duplicate' },
          { id: '', name: 'bad' },
        ],
      }
    },
    async setPreset() {},
  }
  // Only the task-bound Agent is allowed to change a model. This port is used
  // for read-only catalog membership checks and for resolving the actual call
  // configuration; it has no DSH settings/default-model mutation method.
  const llm = {
    async isModelInCatalog(provider, model) {
      state.modelChecks.push({ provider, model })
      return provider === 'deepseek-account' && ['deepseek-flash', 'deepseek-pro'].includes(model)
    },
    async resolveCallConfig(selection) {
      state.resolveCalls.push(selection)
      if (state.resolveFailure) throw new Error(state.resolveFailure)
      return selection
    },
  }
  return { state, deps: { agentPresets, modelController, permissionPresets, llm } }
}

test('execution selection validation accepts only explicit bounded task-local options', () => {
  assert.deepEqual(validateExecutionSelections({}), { ok: true, value: {} })
  assert.deepEqual(validateExecutionSelections({
    agentPreset: ' chat ', permissionMode: ' read-only ', model: { provider: ' p ', model: ' m ', reasoningEffort: ' high ' },
  }), {
    ok: true,
    value: { agentPreset: 'chat', permissionMode: 'read-only', model: { provider: 'p', model: 'm', reasoningEffort: 'high' } },
  })
  assert.deepEqual(validateExecutionSelections({ model: { provider: 'p', model: 'm' } }).value, { model: { provider: 'p', model: 'm' } })
  for (const value of ['', '   ', 'x\ny', 7, null, 'x'.repeat(129)]) {
    assert.equal(validateExecutionSelections({ agentPreset: value }).ok, false, `agentPreset:${String(value)}`)
    assert.equal(validateExecutionSelections({ permissionMode: value }).ok, false, `permissionMode:${String(value)}`)
  }
  for (const value of [null, [], 'model', { provider: 'p' }, { model: 'm' }, { provider: '', model: 'm' },
    { provider: 'p', model: 'm', apiKey: 'no' }, { provider: 'p', model: 'm', reasoningEffort: 1 }, { provider: 'p', model: 'm', reasoningEffort: '' }]) {
    assert.equal(validateExecutionSelections({ model: value }).ok, false, `model:${JSON.stringify(value)}`)
  }
  assert.equal(validateExecutionSelections({ agentPreset: undefined, permissionMode: undefined, model: undefined }).value.agentPreset, undefined)
})

test('protocol carries validated options for create/followup and rejects malformed options before dispatch', () => {
  const parse = (params) => parseTaskBuffer(Buffer.from(JSON.stringify(task('option-task', 'create', params))))
  const valid = parse({ prompt: 'hi', agentPreset: 'standard', permissionMode: 'read-only', model: { provider: 'p', model: 'm', reasoningEffort: 'high' } })
  assert.equal(valid.ok, true)
  assert.deepEqual(valid.task.params, { prompt: 'hi', mode: 'queue', agentPreset: 'standard', permissionMode: 'read-only', model: { provider: 'p', model: 'm', reasoningEffort: 'high' } })
  const omitted = parse({ prompt: 'hi' })
  assert.deepEqual(omitted.task.params, { prompt: 'hi', mode: 'queue' })
  for (const bad of [{ permissionMode: 42 }, { agentPreset: 'x\n' }, { model: { provider: 'p', model: 'm', headers: {} } }, { model: 'p/m' }]) {
    assert.equal(parse({ prompt: 'hi', ...bad }).error.code, 'INVALID_TASK', JSON.stringify(bad))
  }
  const followup = parseTaskBuffer(Buffer.from(JSON.stringify(task('follow-option-task', 'followup', { sessionId: 's', prompt: 'hi', model: { provider: 'p', model: 'm' } }))))
  assert.equal(followup.ok, true)
  assert.deepEqual(followup.task.params.model, { provider: 'p', model: 'm' })
})

test('catalog projectors expose only safe live metadata and tolerate malformed rows', () => {
  const source = liveCatalogDependencies().deps
  return Promise.all([source.agentPresets.remoteExportList(), source.modelController.catalog(), source.permissionPresets.catalog()]).then(([roster, models, permissions]) => {
    const presets = projectAgentPresetCatalog(roster)
    assert.deepEqual(presets, {
      available: true, default: 'standard', items: [
        { id: 'standard', name: '标准模式', description: '默认的完整工具能力', isDefault: true },
        { id: 'chat', name: '低成本对话', description: '较轻上下文', isDefault: false },
      ],
    })
    const projectedModels = projectModelCatalog(models)
    assert.equal(projectedModels.available, true)
    assert.deepEqual(projectedModels.default, { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' })
    assert.equal(projectedModels.providers.length, 1)
    assert.equal(projectedModels.providers[0].provider, 'deepseek-account')
    assert.deepEqual(projectedModels.providers[0].models.map((row) => row.id), ['deepseek-flash', 'deepseek-pro'])
    assert.deepEqual(projectedModels.providers[0].models[0].reasoning.efforts.map((row) => row.id), ['low', 'high'])
    assert.equal(projectedModels.providers[0].models[0].description, '快速 模型')
    const serializedCatalog = JSON.stringify(projectedModels)
    assert.equal(serializedCatalog.includes('must-not-leak'), false)
    assert.equal(serializedCatalog.includes('apiKey'), false)
    const modes = projectPermissionModeCatalog(permissions)
    assert.deepEqual(modes, {
      available: true, default: 'workspace-write', items: [
        { id: 'read-only', name: '只读', description: '仅只读', isDefault: false },
        { id: 'workspace-write', name: '工作区可写', description: '仅工作区', isDefault: true },
      ],
    })
  })
})

test('status returns all three live catalogs at zero token cost and isolates failing catalog calls', async (t) => {
  const { state, deps } = liveCatalogDependencies()
  const { root, fake } = makeHarness(t, { dependencies: deps })
  put(root, 'catalogs.json', task('catalogs', 'status'))
  const first = await result(root, 'catalogs')
  assert.equal(first.status, 'done')
  assert.equal(first.usage.status, 'not_applicable')
  assert.deepEqual(first.details.executionOptions.agentPresets.items.map((row) => row.id), ['standard', 'chat'])
  assert.deepEqual(first.details.executionOptions.models.default, { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' })
  assert.equal(first.details.executionOptions.permissionModes.default, 'workspace-write')
  assert.equal(fake.createCalls.length, 0)
  assert.equal(fake.promptCalls.length, 0)
  assert.equal(fake.cancelCalls.length, 0)

  state.failModels = true
  state.failPermissions = true
  put(root, 'catalogs-partial.json', task('catalogs-partial', 'status'))
  const partial = await result(root, 'catalogs-partial')
  assert.equal(partial.status, 'done')
  assert.equal(partial.usage.status, 'not_applicable')
  assert.deepEqual(partial.details.executionOptions.models, {
    available: false, error: { code: 'MODELS_UNAVAILABLE', message: 'DSH model catalog is unavailable' },
  })
  assert.deepEqual(partial.details.executionOptions.permissionModes, {
    available: false, error: { code: 'PERMISSION_MODES_UNAVAILABLE', message: 'DSH permission mode catalog is unavailable' },
  })
  assert.equal(partial.details.executionOptions.agentPresets.available, true)
  assert.equal(JSON.stringify(partial).includes('must-not-leak'), false)
  assert.equal(fake.promptCalls.length, 0)

  const empty = makeHarness(t)
  put(empty.root, 'catalogs-missing.json', task('catalogs-missing', 'status'))
  const missing = await result(empty.root, 'catalogs-missing')
  assert.equal(missing.status, 'done')
  for (const component of ['agentPresets', 'models', 'permissionModes']) {
    assert.equal(missing.details.executionOptions[component].available, false)
  }
})

test('Muse task defaults apply to create, while model selection stays on the live task-bound Agent', async (t) => {
  const { state, deps } = liveCatalogDependencies()
  const calls = { agents: [], presets: [], models: [], permissions: [], globalSelectModel: [] }
  deps.agentPresets.select = async (agent, preset) => { calls.presets.push({ agent, preset }); return preset }
  deps.agents = {
    async get(sessionId) {
      calls.agents.push(sessionId)
      return {
        sessionId,
        model: {
          async select(selection) { calls.models.push({ sessionId, selection }); return selection },
        },
      }
    },
  }
  deps.permissionPresets.setPreset = async (request) => {
    calls.permissions.push(request)
    return { currentValue: request.preset }
  }
  const defaults = {
    agentPreset: 'chat',
    permissionMode: 'read-only',
    model: { provider: 'deepseek-account', model: 'deepseek-pro' },
  }
  const { root, fake } = makeHarness(t, {
    dependencies: deps,
    settings: {
      taskDefaultAgentPreset: defaults.agentPreset,
      taskDefaultPermissionMode: defaults.permissionMode,
      taskDefaultModel: defaults.model,
    },
  })
  // This would write the host's global model preference; the plugin must never
  // call it for a Muse-only default or a task-local choice.
  fake.selectModel = async (request) => { calls.globalSelectModel.push(request); throw new Error('global model API must not be called') }
  put(root, 'settings-default-create.json', task('settings-default-create', 'create', { prompt: 'hello' }))
  const done = await result(root, 'settings-default-create')
  assert.equal(done.status, 'done')
  assert.deepEqual(fake.createCalls, [{ workspaceId: 'workspace-test', agentPreset: 'chat' }])
  const { sessionId } = fake.promptCalls[0]
  assert.deepEqual(calls.agents, [sessionId])
  assert.equal(calls.presets.length, 0)
  assert.deepEqual(state.modelChecks, [{ provider: 'deepseek-account', model: 'deepseek-pro' }])
  assert.deepEqual(state.resolveCalls, [defaults.model])
  assert.deepEqual(calls.models, [{ sessionId, selection: defaults.model }])
  assert.deepEqual(calls.permissions, [{ sessionId, preset: 'read-only' }])
  assert.deepEqual(calls.globalSelectModel, [])
  assert.equal(fake.selectModelCalls, undefined)
  assert.deepEqual(done.details.executionOptions, {
    requested: {},
    defaults,
    effective: defaults,
    sources: { agentPreset: 'settings', permissionMode: 'settings', model: 'settings' },
    applied: {
      agentPreset: { value: 'chat', via: 'session-create' },
      model: defaults.model,
      permissionMode: { value: 'read-only' },
    },
  })
})

test('explicit followup options override Muse task defaults field by field and still use the live Agent', async (t) => {
  const { state, deps } = liveCatalogDependencies()
  const calls = { agents: [], presets: [], models: [], permissions: [], globalSelectModel: [] }
  deps.agentPresets.select = async (agent, preset) => { calls.presets.push({ agent, preset }); return preset }
  deps.agents = {
    async get(sessionId) {
      calls.agents.push(sessionId)
      return {
        sessionId,
        model: {
          async select(selection) { calls.models.push({ sessionId, selection }); return selection },
        },
      }
    },
  }
  deps.permissionPresets.setPreset = async (request) => {
    calls.permissions.push(request)
    return { currentValue: request.preset }
  }
  const defaults = {
    agentPreset: 'chat',
    permissionMode: 'read-only',
    model: { provider: 'deepseek-account', model: 'deepseek-pro' },
  }
  const { root, fake } = makeHarness(t, {
    dependencies: deps,
    settings: {
      taskDefaultAgentPreset: defaults.agentPreset,
      taskDefaultPermissionMode: defaults.permissionMode,
      taskDefaultModel: defaults.model,
    },
  })
  fake.selectModel = async (request) => { calls.globalSelectModel.push(request); throw new Error('global model API must not be called') }
  fake._newSession('choice-session', { title: 'existing work' })
  const requested = {
    agentPreset: 'standard',
    permissionMode: 'workspace-write',
    model: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' },
  }
  put(root, 'explicit-followup.json', task('explicit-followup', 'followup', { sessionId: 'choice-session', prompt: 'go', ...requested }))
  const done = await result(root, 'explicit-followup')
  assert.equal(done.status, 'done')
  assert.deepEqual(state.modelChecks, [{ provider: 'deepseek-account', model: 'deepseek-flash' }])
  assert.deepEqual(state.resolveCalls, [requested.model])
  assert.deepEqual(calls.presets.map((row) => row.preset), ['standard'])
  assert.deepEqual(calls.presets.map((row) => row.agent.sessionId), ['choice-session'])
  assert.deepEqual(calls.models, [{ sessionId: 'choice-session', selection: requested.model }])
  assert.deepEqual(calls.permissions, [{ sessionId: 'choice-session', preset: 'workspace-write' }])
  assert.deepEqual(calls.globalSelectModel, [])
  assert.deepEqual(done.details.executionOptions, {
    requested,
    defaults,
    effective: requested,
    sources: { agentPreset: 'task', model: 'task', permissionMode: 'task' },
    applied: {
      agentPreset: { value: 'standard', via: 'session-select' },
      model: requested.model,
      permissionMode: { value: 'workspace-write' },
    },
  })
})

test('partially specified task options override only their own default fields', async (t) => {
  const { deps } = liveCatalogDependencies()
  const calls = { presets: [], models: [], permissions: [] }
  deps.agentPresets.select = async (agent, preset) => { calls.presets.push({ agent, preset }); return preset }
  deps.agents = {
    async get(sessionId) {
      return {
        sessionId,
        model: { async select(selection) { calls.models.push(selection); return selection } },
      }
    },
  }
  deps.permissionPresets.setPreset = async (request) => {
    calls.permissions.push(request)
    return { currentValue: request.preset }
  }
  const { root, fake } = makeHarness(t, {
    dependencies: deps,
    settings: {
      taskDefaultAgentPreset: 'chat',
      taskDefaultPermissionMode: 'read-only',
      taskDefaultModel: { provider: 'deepseek-account', model: 'deepseek-pro' },
    },
  })
  fake._newSession('partial-session')
  put(root, 'partial-options.json', task('partial-options', 'followup', { sessionId: 'partial-session', prompt: 'go', permissionMode: 'danger-full-access' }))
  const done = await result(root, 'partial-options')
  assert.equal(done.status, 'done')
  assert.deepEqual(calls.presets.map((row) => row.preset), ['chat'])
  assert.deepEqual(calls.models, [{ provider: 'deepseek-account', model: 'deepseek-pro' }])
  assert.deepEqual(calls.permissions, [{ sessionId: 'partial-session', preset: 'danger-full-access' }])
  assert.deepEqual(done.details.executionOptions.sources, { agentPreset: 'settings', permissionMode: 'task', model: 'settings' })
  assert.deepEqual(done.details.executionOptions.effective, {
    agentPreset: 'chat',
    permissionMode: 'danger-full-access',
    model: { provider: 'deepseek-account', model: 'deepseek-pro' },
  })
})

test('followup with no choices or defaults applies nothing; explicit choices use the live Agent before its one prompt', async (t) => {
  const { deps } = liveCatalogDependencies()
  const calls = { agents: [], presets: [], models: [], permissions: [], globalSelectModel: [] }
  deps.agents = {
    async get(sessionId) {
      calls.agents.push(sessionId)
      return {
        sessionId,
        model: {
          async select(selection) {
            calls.models.push(selection)
            if (selection.model === 'rejected-model') throw new Error('model not enabled: authorization=must-not-leak')
            return selection
          },
        },
      }
    },
  }
  deps.agentPresets.select = async (agent, preset) => {
    calls.presets.push({ agent, preset })
    if (preset === 'locked-preset') { const error = new Error('locked by DSH'); error.code = 'agent-preset/locked'; throw error }
    return preset
  }
  deps.permissionPresets.setPreset = async (request) => { calls.permissions.push(request); return { currentValue: request.preset } }
  const { root, fake } = makeHarness(t, { dependencies: deps })
  fake.selectModel = async (request) => { calls.globalSelectModel.push(request); throw new Error('global model API must not be called') }

  put(root, 'base-create.json', task('base-create', 'create', { prompt: 'first' }))
  const base = await result(root, 'base-create')
  assert.equal(base.status, 'done')
  assert.deepEqual(fake.createCalls[0], { workspaceId: 'workspace-test' })
  assert.equal(fake.promptCalls.length, 1)
  assert.equal(calls.agents.length + calls.presets.length + calls.models.length + calls.permissions.length, 0)
  assert.deepEqual(base.details.executionOptions, {
    requested: {}, defaults: {}, effective: {}, sources: {}, applied: {},
  })

  put(root, 'plain-followup.json', task('plain-followup', 'followup', { sessionId: base.sessionId, prompt: 'second' }))
  const plain = await result(root, 'plain-followup')
  assert.equal(plain.status, 'done')
  assert.equal(fake.promptCalls.length, 2)
  assert.equal(calls.agents.length + calls.presets.length + calls.models.length + calls.permissions.length, 0)
  assert.equal('agentPreset' in fake.promptCalls[1], false)

  const requested = { agentPreset: 'chat', permissionMode: 'read-only', model: { provider: 'deepseek-account', model: 'deepseek-flash' } }
  put(root, 'choice-followup.json', task('choice-followup', 'followup', { sessionId: base.sessionId, prompt: 'third', ...requested }))
  const chosen = await result(root, 'choice-followup')
  assert.equal(chosen.status, 'done')
  assert.equal(fake.promptCalls.length, 3)
  assert.deepEqual(calls.agents, [base.sessionId])
  assert.equal(calls.presets.length, 1)
  assert.equal(calls.presets[0].agent.sessionId, base.sessionId)
  assert.equal(calls.presets[0].preset, 'chat')
  assert.deepEqual(calls.models, [requested.model])
  assert.deepEqual(calls.permissions, [{ sessionId: base.sessionId, preset: 'read-only' }])
  assert.deepEqual(calls.globalSelectModel, [])
  assert.deepEqual(chosen.details.executionOptions.applied, {
    agentPreset: { value: 'chat', via: 'session-select' },
    model: { provider: 'deepseek-account', model: 'deepseek-flash' },
    permissionMode: { value: 'read-only' },
  })

  put(root, 'locked-preset.json', task('locked-preset', 'followup', { sessionId: base.sessionId, prompt: 'must not send', agentPreset: 'locked-preset' }))
  const locked = await result(root, 'locked-preset')
  assert.equal(locked.status, 'failed')
  assert.equal(locked.error.code, 'AGENT_PRESET_LOCKED')
  assert.equal(locked.details.promptAccepted, false)
  assert.equal(fake.promptCalls.length, 3)

  put(root, 'rejected-model.json', task('rejected-model', 'followup', { sessionId: base.sessionId, prompt: 'must not send', model: { provider: 'deepseek-account', model: 'rejected-model' } }))
  const rejected = await result(root, 'rejected-model')
  assert.equal(rejected.status, 'failed')
  assert.equal(rejected.error.code, 'MODEL_SELECTION_FAILED')
  assert.equal(rejected.details.promptAccepted, false)
  assert.equal(JSON.stringify(rejected).includes('must-not-leak'), false)
  assert.equal(fake.promptCalls.length, 3)
  assert.equal(calls.models.length, 1)
})

test('a stored Muse default model is validated on the task-bound Agent before prompting and never falls back silently', async (t) => {
  const { state, deps } = liveCatalogDependencies()
  const calls = { agents: [], models: [], globalSelectModel: [] }
  deps.agents = {
    async get(sessionId) {
      calls.agents.push(sessionId)
      return { sessionId, model: { async select(selection) { calls.models.push(selection); return selection } } }
    },
  }
  const { root, fake } = makeHarness(t, {
    dependencies: deps,
    settings: { taskDefaultModel: { provider: 'deepseek-account', model: 'rejected-model' } },
  })
  fake.selectModel = async (request) => { calls.globalSelectModel.push(request); throw new Error('global model API must not be called') }
  put(root, 'invalid-stored-default.json', task('invalid-stored-default', 'create', { prompt: 'must not send' }))
  const failed = await result(root, 'invalid-stored-default')
  assert.equal(failed.status, 'failed')
  assert.equal(failed.error.code, 'MODEL_SELECTION_FAILED')
  assert.equal(failed.details.promptAccepted, false)
  assert.equal(fake.promptCalls.length, 0)
  assert.deepEqual(state.modelChecks, [{ provider: 'deepseek-account', model: 'rejected-model' }])
  assert.deepEqual(state.resolveCalls, [])
  assert.deepEqual(calls.models, [])
  assert.deepEqual(calls.globalSelectModel, [])
  assert.deepEqual(failed.details.executionOptions.applied, {})
})

test('model resolution or Agent selection failures are sanitized and never reported as applied', async (t) => {
  const { state, deps } = liveCatalogDependencies()
  const calls = { models: [], globalSelectModel: [] }
  deps.agents = {
    async get(sessionId) {
      return {
        sessionId,
        model: {
          async select(selection) {
            calls.models.push(selection)
            throw new Error('model select failed: authorization=must-not-leak')
          },
        },
      }
    },
  }
  const { root, fake } = makeHarness(t, { dependencies: deps })
  fake.selectModel = async (request) => { calls.globalSelectModel.push(request); throw new Error('global model API must not be called') }

  state.resolveFailure = 'resolver failed: apiKey=must-not-leak'
  put(root, 'resolver-failed.json', task('resolver-failed', 'create', { prompt: 'must not send', model: { provider: 'deepseek-account', model: 'deepseek-flash' } }))
  const resolverFailed = await result(root, 'resolver-failed')
  assert.equal(resolverFailed.status, 'failed')
  assert.equal(resolverFailed.error.code, 'MODEL_SELECTION_FAILED')
  assert.equal(resolverFailed.details.promptAccepted, false)
  assert.deepEqual(calls.models, [])
  assert.equal(JSON.stringify(resolverFailed).includes('must-not-leak'), false)

  state.resolveFailure = null
  put(root, 'agent-rejected.json', task('agent-rejected', 'create', { prompt: 'must not send', model: { provider: 'deepseek-account', model: 'deepseek-flash' } }))
  const agentRejected = await result(root, 'agent-rejected')
  assert.equal(agentRejected.status, 'failed')
  assert.equal(agentRejected.error.code, 'MODEL_SELECTION_FAILED')
  assert.equal(agentRejected.details.promptAccepted, false)
  assert.deepEqual(calls.models, [{ provider: 'deepseek-account', model: 'deepseek-flash' }])
  assert.deepEqual(calls.globalSelectModel, [])
  assert.equal(JSON.stringify(agentRejected).includes('must-not-leak'), false)
  assert.equal(fake.promptCalls.length, 0)
})

test('unsupported native selection or malformed options fail before any prompt is submitted', async (t) => {
  const { root, fake } = makeHarness(t)
  put(root, 'no-selection-api.json', task('no-selection-api', 'create', { prompt: 'must not send', model: { provider: 'p', model: 'm' } }))
  const noApi = await result(root, 'no-selection-api')
  assert.equal(noApi.status, 'failed')
  assert.equal(noApi.error.code, 'MODEL_SELECTION_UNAVAILABLE')
  assert.equal(noApi.details.promptAccepted, false)
  assert.equal(fake.promptCalls.length, 0)
  // The DSH session was created by DSH; only the prompt was withheld.
  assert.equal(fake.createCalls.length, 1)

  put(root, 'malformed-options.json', JSON.stringify(task('malformed-options', 'create', { prompt: 'must not create', permissionMode: 17 })))
  const invalid = await result(root, 'malformed-options')
  assert.equal(invalid.status, 'failed')
  assert.equal(invalid.error.code, 'INVALID_TASK')
  assert.equal(fake.promptCalls.length, 0)
  assert.equal(fake.createCalls.length, 1)
})

test('omitted old timer/budget/preset settings are ignored: a running turn is neither cancelled nor rewritten', async (t) => {
  const { root, fake } = makeHarness(t, {
    behavior: { kind: 'hang', partialAnswer: 'still running' },
    settings: { turnTimeoutMs: 50, tokenSoftLimit: 1, tokenTimeGuardMs: 50, tokenOutputCharGuard: 1, defaultAgentPreset: 'chat' },
  })
  const requested = { prompt: 'run until DSH decides' }
  put(root, 'run-without-limits.json', task('run-without-limits', 'create', requested))
  await waitUntil(() => fake.promptCalls.length === 1, 2000, 'prompt not submitted')
  assert.deepEqual(fake.createCalls[0], { workspaceId: 'workspace-test' })
  const { sessionId } = fake.promptCalls[0]
  fake.pushAssistantStream(sessionId, {
    type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'attempt-1', revision: 1, index: 1, chunk: { type: 'usage', usage: { inputTokens: 9000, outputTokens: 9000, totalTokens: 18000 } } },
  })
  fake.pushAssistantStream(sessionId, {
    type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'attempt-1', revision: 1, index: 2, chunk: { type: 'text-delta', text: 'x'.repeat(50000) } },
  })
  await delay(300)
  assert.equal(fake.cancelCalls.length, 0)
  assert.equal(fs.existsSync(path.join(root, 'outbox', 'run-without-limits.result.json')), false)
  assert.equal(fake.sessions.get(sessionId).state.running, true)
  // Stop explicitly so t.after has no live fake turn left behind.
  put(root, 'stop-explicitly.json', task('stop-explicitly', 'cancel', { sessionId }))
  assert.equal((await result(root, 'stop-explicitly')).status, 'cancelled')
  assert.equal((await result(root, 'run-without-limits')).status, 'cancelled')
})

test('status marks archive state from DSH baseline, filters it by the default-on setting, and keeps selected state readable', async (t) => {
  const { root, fake, service } = makeHarness(t)
  fake._newSession('visible-session', { title: 'Visible work' })
  fake._newSession('archived-session', { title: 'Archived work' })
  fake._newSession('subagent-hidden', { title: 'implementation detail' })
  fake.workspaceController.archivedSessionIds = ['archived-session', 'subagent-hidden', 'not-returned-by-list']

  put(root, 'archives-default.json', task('archives-default', 'status'))
  const hidden = await result(root, 'archives-default')
  assert.equal(hidden.status, 'done')
  assert.equal(hidden.usage.status, 'not_applicable')
  assert.equal(hidden.answerSummary, 'visible sessions: 1')
  const hiddenList = hidden.details.listOutput
  assert.equal(hiddenList.hideArchivedSessions, true)
  assert.equal(hiddenList.totalSessions, 2)
  assert.equal(hiddenList.hiddenArchivedSessions, 1)
  assert.deepEqual(hiddenList.sessions.map((row) => row.sessionId), ['visible-session'])
  assert.equal(hiddenList.sessions[0].archived, false)
  assert.equal(fake.createCalls.length + fake.promptCalls.length + fake.cancelCalls.length, 0)

  await service.updateSettings({ ...service.settingsSnapshot().settings, hideArchivedSessions: false })
  put(root, 'archives-all.json', task('archives-all', 'status'))
  const shown = await result(root, 'archives-all')
  assert.equal(shown.status, 'done')
  assert.equal(shown.usage.status, 'not_applicable')
  const shownList = shown.details.listOutput
  assert.equal(shownList.hideArchivedSessions, false)
  assert.equal(shownList.totalSessions, 2)
  assert.equal(shownList.hiddenArchivedSessions, 0)
  assert.deepEqual(shownList.sessions.map((row) => row.sessionId), ['visible-session', 'archived-session'])
  assert.deepEqual(shownList.sessions.map((row) => row.archived), [false, true])

  put(root, 'archived-state.json', task('archived-state', 'status', { sessionId: 'archived-session' }))
  const selected = await result(root, 'archived-state')
  assert.equal(selected.status, 'done')
  assert.equal(selected.usage.status, 'not_applicable')
  assert.equal(selected.details.archived, true)
  assert.equal(selected.details.state.running, false)
  assert.equal(fake.createCalls.length + fake.promptCalls.length + fake.cancelCalls.length, 0)
})

test('execution option receipts prefer the values DSH reports over echoing the requested values', async (t) => {
  const { deps } = liveCatalogDependencies()
  deps.agents = { async get(sessionId) { return { sessionId } } }
  deps.agentPresets.select = async () => 'committed-by-select'
  const { root, fake } = makeHarness(t, { dependencies: deps })
  const originalCreate = fake.create.bind(fake)
  fake.create = async (request) => ({ ...(await originalCreate(request)), agentPreset: 'committed-by-create' })

  put(root, 'receipt-create.json', task('receipt-create', 'create', { prompt: 'create', agentPreset: 'chat' }))
  const created = await result(root, 'receipt-create')
  assert.equal(created.status, 'done')
  assert.deepEqual(created.details.executionOptions, {
    requested: { agentPreset: 'chat' },
    defaults: {},
    effective: { agentPreset: 'chat' },
    sources: { agentPreset: 'task' },
    applied: { agentPreset: { value: 'committed-by-create', via: 'session-create' } },
  })

  put(root, 'receipt-followup.json', task('receipt-followup', 'followup', {
    sessionId: created.sessionId, prompt: 'followup', agentPreset: 'standard',
  }))
  const followed = await result(root, 'receipt-followup')
  assert.equal(followed.status, 'done')
  assert.deepEqual(followed.details.executionOptions, {
    requested: { agentPreset: 'standard' },
    defaults: {},
    effective: { agentPreset: 'standard' },
    sources: { agentPreset: 'task' },
    applied: { agentPreset: { value: 'committed-by-select', via: 'session-select' } },
  })
})
