import os from 'node:os'
import path from 'node:path'
import { MailboxService } from './lib/mailbox-service.js'
import { PLUGIN_NAME } from './lib/protocol.js'
import { normalizeConfig } from './lib/config.js'
import { SettingsStore } from './lib/settings-store.js'
import { SettingsCenter } from './lib/settings-center.js'
import { createSettingsApi, SETTINGS_API_PREFIX } from './lib/settings-api.js'
import { WorkspaceManager } from './lib/workspace-manager.js'
import { sanitizeLogText } from './lib/safe-log.js'

export const inject = ['sessionController', 'workspaceController']

function logFailure(stage, error) {
  try {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`[${PLUGIN_NAME}] ${stage}: ${sanitizeLogText(message, 600)}`)
  } catch {}
}

function optionalService(ctx, name) {
  try {
    const value = typeof ctx.get === 'function' ? ctx.get(name) : undefined
    return value ?? null
  } catch {
    return null
  }
}

function settingsFilePath(ctx) {
  const override = process.env.MUSE_MAILBOX_SETTINGS_FILE
  if (typeof override === 'string' && override.trim() !== '' && path.isAbsolute(override.trim())) return path.resolve(override.trim())
  let home = null
  try {
    const homePaths = typeof ctx.get === 'function' ? ctx.get('homePaths') : undefined
    if (typeof homePaths?.home === 'string' && path.isAbsolute(homePaths.home)) home = homePaths.home
  } catch {}
  if (!home && typeof process.env.DSH_HOME === 'string' && path.isAbsolute(process.env.DSH_HOME)) home = process.env.DSH_HOME
  if (!home) home = path.join(os.homedir(), '.dsh')
  return path.join(home, 'muse-mailbox', 'settings.json')
}

/**
 * DSH loads one plugin instance in the host process. All mailbox failures are
 * contained here (and inside MailboxService), so a bad task, a missing folder,
 * a credential-less host or a session-provider exception cannot throw into the
 * host's application code.
 */
export function apply(ctx, config) {
  let service
  let center
  try {
    const checked = normalizeConfig(config)
    const settingsStore = new SettingsStore({ filePath: settingsFilePath(ctx), baseConfig: checked })
    const loaded = settingsStore.load()
    service = new MailboxService({
      sessionController: ctx.sessionController,
      workspaceController: ctx.workspaceController,
      // Optional DSH-native services. A missing catalog is reported as
      // unavailable by status; it never prevents the mailbox from loading.
      agentPresets: optionalService(ctx, 'agentPresets'),
      modelController: optionalService(ctx, 'modelController'),
      permissionPresets: optionalService(ctx, 'permissionPresets'),
      agents: optionalService(ctx, 'agents'),
      llm: optionalService(ctx, 'llm'),
      events: ctx,
      config: checked,
      settings: loaded.settings,
      settingsStatus: loaded.status,
      settingsUpdatedAt: loaded.updatedAt,
    })
    let workspaceManager = null
    try {
      workspaceManager = new WorkspaceManager({ workspaceController: ctx.workspaceController })
    } catch (error) {
      logFailure('workspace manager unavailable', error)
    }
    center = new SettingsCenter({ settingsStore, service, workspaceManager })
  } catch (error) {
    logFailure('configuration rejected', error)
    return
  }
  try {
    ctx.effect(() => {
      try {
        service.start()
      } catch (error) {
        logFailure('startup failed', error)
        return () => {}
      }
      return () => {
        void service.stop().catch((error) => logFailure('shutdown failed', error))
      }
    })
  } catch (error) {
    logFailure('lifecycle registration failed', error)
  }
  // The settings page is the recovery surface for a failed mailbox startup,
  // so its route has an independent lifecycle. webServer may become active
  // after this plugin applies or may be replaced during a host reload.
  try {
    ctx.inject(['webServer'], (webCtx) => {
      webCtx.effect(() => {
        let disposeRoute = null
        try {
          disposeRoute = webCtx.webServer.register({
            kind: 'prefix',
            path: SETTINGS_API_PREFIX,
            auth: 'required',
            handler: createSettingsApi(center, { onError: (error) => logFailure('settings API', error) }),
          })
        } catch (error) {
          logFailure('settings route registration failed', error)
        }
        return () => {
          if (typeof disposeRoute === 'function') {
            try { disposeRoute() } catch (error) { logFailure('settings route cleanup failed', error) }
          }
        }
      })
    })
  } catch (error) {
    logFailure('settings route lifecycle registration failed', error)
  }
}
