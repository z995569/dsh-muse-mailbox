// Task-local execution choices and the read-only catalogs that advertise them.
//
// The plugin never keeps its own list of presets, models, or permission modes.
// Status projects the live DSH catalogs into a small, JSON-only shape; create
// and followup pass the caller's explicit choices back through DSH's own
// selection APIs. Omitting a choice never writes a plugin or DSH default.

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function optionalText(value, max) {
  if (typeof value !== 'string' || /[\r\n\0]/.test(value)) return null
  const trimmed = value.trim()
  return trimmed !== '' && trimmed.length <= max ? trimmed : null
}

function displayText(value, max = 500) {
  if (typeof value !== 'string') return null
  const text = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  return text === '' ? null : text.slice(0, max)
}

/**
 * Validate task-local selections. This checks shape only. Availability is
 * decided by the live DSH services when the task runs.
 */
export function validateExecutionSelections(raw, { prefix = 'params' } = {}) {
  const out = {}
  if (raw.agentPreset !== undefined) {
    const value = optionalText(raw.agentPreset, 128)
    if (!value) {
      return { ok: false, message: `${prefix}.agentPreset must be a non-empty string of at most 128 characters when provided` }
    }
    out.agentPreset = value
  }
  if (raw.permissionMode !== undefined) {
    const value = optionalText(raw.permissionMode, 128)
    if (!value) {
      return { ok: false, message: `${prefix}.permissionMode must be a non-empty string of at most 128 characters when provided` }
    }
    out.permissionMode = value
  }
  if (raw.model !== undefined) {
    if (!isRecord(raw.model)) return { ok: false, message: `${prefix}.model must be an object with provider and model when provided` }
    if (Object.keys(raw.model).some((key) => !['provider', 'model', 'reasoningEffort'].includes(key))) {
      return { ok: false, message: `${prefix}.model only accepts provider, model, and optional reasoningEffort` }
    }
    const provider = optionalText(raw.model.provider, 256)
    const model = optionalText(raw.model.model, 256)
    if (!provider || !model) {
      return { ok: false, message: `${prefix}.model.provider and ${prefix}.model.model must be non-empty strings when provided` }
    }
    out.model = { provider, model }
    if (raw.model.reasoningEffort !== undefined) {
      const effort = optionalText(raw.model.reasoningEffort, 128)
      if (!effort) return { ok: false, message: `${prefix}.model.reasoningEffort must be a non-empty string when provided` }
      out.model.reasoningEffort = effort
    }
  }
  return { ok: true, value: out }
}

/** Shape the live agent-presets DSH roster without leaking loader internals. */
export function projectAgentPresetCatalog(roster) {
  const rows = Array.isArray(roster?.presets) ? roster.presets : []
  const seen = new Set()
  const items = []
  for (const row of rows) {
    if (!isRecord(row)) continue
    const id = optionalText(row.id, 128)
    if (!id || seen.has(id) || row.broken !== undefined) continue
    seen.add(id)
    const name = displayText(row.name, 200)
    const description = displayText(row.description, 1200)
    items.push({
      id,
      ...(name ? { name } : {}),
      ...(description ? { description } : {}),
      isDefault: row.isDefault === true,
    })
  }
  const found = items.find((item) => item.isDefault)
  return { available: true, default: found?.id ?? null, items }
}

/** Shape the live model catalog while omitting credentials and provider errors. */
export function projectModelCatalog(catalog) {
  const groups = Array.isArray(catalog?.groups) ? catalog.groups : []
  const seen = new Set()
  const providers = []
  for (const group of groups) {
    if (!isRecord(group)) continue
    const provider = optionalText(group.id, 256)
    if (!provider || seen.has(provider)) continue
    const name = displayText(group.name, 200) ?? provider
    const models = []
    const seenModels = new Set()
    for (const row of Array.isArray(group.models) ? group.models : []) {
      if (!isRecord(row)) continue
      const id = optionalText(row.id, 256)
      if (!id || seenModels.has(id)) continue
      seenModels.add(id)
      const model = {
        id,
        name: displayText(row.name, 200) ?? id,
      }
      const description = displayText(row.description, 1200)
      const badge = displayText(row.badge, 100)
      if (description) model.description = description
      if (badge) model.badge = badge
      if (isRecord(row.reasoning)) {
        const efforts = []
        const seenEfforts = new Set()
        for (const effort of Array.isArray(row.reasoning.efforts) ? row.reasoning.efforts : []) {
          if (!isRecord(effort)) continue
          const effortId = optionalText(effort.id, 128)
          if (!effortId || seenEfforts.has(effortId)) continue
          seenEfforts.add(effortId)
          efforts.push({
            id: effortId,
            name: displayText(effort.name, 200) ?? effortId,
            ...(displayText(effort.description, 1200) ? { description: displayText(effort.description, 1200) } : {}),
          })
        }
        const reasoning = {}
        if (efforts.length > 0) reasoning.efforts = efforts
        const defaultEffort = optionalText(row.reasoning.defaultEffort, 128)
        if (defaultEffort) reasoning.defaultEffort = defaultEffort
        if (Object.keys(reasoning).length > 0) model.reasoning = reasoning
      }
      models.push(model)
    }
    if (models.length === 0) continue
    seen.add(provider)
    providers.push({ provider, name, models })
  }
  let defaultSelection = null
  if (isRecord(catalog?.default)) {
    const provider = optionalText(catalog.default.provider, 256)
    const model = optionalText(catalog.default.model, 256)
    if (provider && model) {
      defaultSelection = { provider, model }
      const effort = optionalText(catalog.default.reasoningEffort, 128)
      if (effort) defaultSelection.reasoningEffort = effort
    }
  }
  return { available: true, default: defaultSelection, providers }
}

/** Shape the live current-session permission presets. */
export function projectPermissionModeCatalog(catalog) {
  const rows = Array.isArray(catalog?.options) ? catalog.options : []
  const defaultMode = optionalText(catalog?.defaultPreset, 128)
  const seen = new Set()
  const items = []
  for (const row of rows) {
    if (!isRecord(row)) continue
    // DSH's PermissionOption uses `id` (not the request field `preset` or
    // the value returned by setPreset). Accept the legacy alias only for
    // defensive compatibility with older mocked documents.
    const id = optionalText(row.id ?? row.value, 128)
    if (!id || seen.has(id)) continue
    seen.add(id)
    items.push({
      id,
      name: displayText(row.name, 200) ?? id,
      ...(displayText(row.description, 1200) ? { description: displayText(row.description, 1200) } : {}),
      isDefault: id === defaultMode,
    })
  }
  return { available: true, default: defaultMode && seen.has(defaultMode) ? defaultMode : null, items }
}
