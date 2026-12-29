import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply, inject } from '../index.js'
import { FakeSessionController, stopFakeTimers } from './helpers/fake-session-controller.mjs'
import { SettingsStore } from '../lib/settings-store.js'
import { testSettings } from './helpers/test-settings.mjs'

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('entry injects SessionController and WorkspaceController and wraps invalid config without throwing', () => {
  assert.deepEqual(inject, ['sessionController', 'workspaceController'])
  const original = console.error
  const lines = []
  console.error = (...args) => lines.push(args.join(' '))
  try {
    assert.doesNotThrow(() => apply({}, { mailboxRoot: 'relative/path' }))
    assert.doesNotThrow(() => apply({}, { pollIntervalMs: 0 }))
    assert.equal(lines.some((line) => line.includes('configuration rejected')), true)
  } finally {
    console.error = original
  }
})

test('entry starts the mailbox effect and its disposer stops polling and writes a stopped heartbeat', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-mailbox-index-'))
  const fake = new FakeSessionController()
  const home = path.join(root, 'home')
  const filePath = path.join(home, 'muse-mailbox', 'settings.json')
  new SettingsStore({ filePath }).save(testSettings(root))
  let cleanup
  let routeCleanup
  const routes = []
  const ctx = {
    sessionController: fake,
    workspaceController: fake.workspaceController,
    get(name) { return name === 'homePaths' ? { home } : undefined },
    effect(callback) { cleanup = callback() },
    inject(deps, callback) {
      assert.deepEqual(deps, ['webServer'])
      const webCtx = {
        effect(register) { routeCleanup = register() },
        webServer: { register(route) { routes.push(route); return () => { route.disposed = true } } },
      }
      callback(webCtx)
    },
  }
  t.after(() => { stopFakeTimers(fake); fs.rmSync(root, { recursive: true, force: true }) })
  apply(ctx, { mailboxRoot: root, pollIntervalMs: 5, heartbeatIntervalMs: 15 })
  assert.equal(typeof cleanup, 'function')
  assert.equal(routes.length, 1)
  assert.equal(routes[0].kind, 'prefix')
  assert.equal(routes[0].auth, 'required')
  assert.equal(typeof routes[0].handler, 'function')
  const hbPath = path.join(root, 'state', 'heartbeat.json')
  for (let i = 0; i < 100 && !fs.existsSync(hbPath); i += 1) await delay(5)
  assert.equal(fs.existsSync(hbPath), true)
  assert.equal(JSON.parse(fs.readFileSync(hbPath, 'utf8')).state, 'running')
  cleanup()
  for (let i = 0; i < 100; i += 1) {
    try { if (JSON.parse(fs.readFileSync(hbPath, 'utf8')).state === 'stopped') break } catch {}
    await delay(5)
  }
  assert.equal(JSON.parse(fs.readFileSync(hbPath, 'utf8')).state, 'stopped')
  routeCleanup()
  assert.equal(routes[0].disposed, true)
})

test('settings route uses deferred webServer injection and remains registered after mailbox startup failure', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-mailbox-index-'))
  const fake = new FakeSessionController()
  const home = path.join(root, 'home')
  const filePath = path.join(home, 'muse-mailbox', 'settings.json')
  new SettingsStore({ filePath }).save(testSettings(root))
  let serviceCleanup
  let routeCleanup
  let deliver = null
  const routes = []
  const ctx = {
    sessionController: fake,
    workspaceController: fake.workspaceController,
    get(name) { return name === 'homePaths' ? { home } : undefined },
    effect(callback) { serviceCleanup = callback() },
    inject(deps, callback) {
      assert.deepEqual(deps, ['webServer'])
      deliver = () => {
        const webCtx = {
          effect(register) { routeCleanup = register() },
          webServer: { register(route) { routes.push(route); return () => { route.disposed = true } } },
        }
        callback(webCtx)
      }
    },
  }
  t.after(() => { stopFakeTimers(fake); fs.rmSync(root, { recursive: true, force: true }) })
  apply(ctx, { mailboxRoot: root, pollIntervalMs: 5, heartbeatIntervalMs: 15 })
  await delay(30)
  assert.equal(routes.length, 0)
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'state', 'heartbeat.json'), 'utf8')).state, 'running')
  deliver()
  assert.equal(routes.length, 1)
  assert.equal(routes[0].auth, 'required')
  routeCleanup()
  serviceCleanup()

  // A broken enabled root makes start() fail. It must not throw into DSH and
  // must not take away the settings page needed to recover (turn the plugin off or pick another root).
  const badBase = path.join(root, 'bad')
  fs.mkdirSync(badBase, { recursive: true })
  const blocker = path.join(badBase, 'not-a-directory')
  fs.writeFileSync(blocker, 'x')
  const badRoot = path.join(blocker, 'mailbox')
  const badHome = path.join(badBase, 'home')
  new SettingsStore({ filePath: path.join(badHome, 'muse-mailbox', 'settings.json') }).save(testSettings(badRoot))
  const badRoutes = []
  const badCtx = {
    sessionController: fake,
    workspaceController: fake.workspaceController,
    get(name) { return name === 'homePaths' ? { home: badHome } : undefined },
    effect(callback) { callback() },
    inject(_deps, callback) { callback({ effect(register) { register() }, webServer: { register(route) { badRoutes.push(route); return () => {} } } }) },
  }
  const original = console.error
  const lines = []
  console.error = (...args) => lines.push(args.join(' '))
  try {
    assert.doesNotThrow(() => apply(badCtx, { mailboxRoot: badRoot, pollIntervalMs: 5, heartbeatIntervalMs: 15 }))
  } finally {
    console.error = original
  }
  assert.equal(badRoutes.length, 1)
  assert.equal(badRoutes[0].auth, 'required')
  assert.equal(lines.some((line) => line.includes('startup failed')), true)
  assert.equal(fs.existsSync(path.join(badRoot, 'state', 'heartbeat.json')), false)
})
