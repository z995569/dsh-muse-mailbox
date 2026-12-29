/**
 * Muse mailbox settings page (DSH web client plugin).
 *
 * This is an external classic script. Everything stays inside this function
 * scope so re-evaluating a new revision cannot collide with earlier globals.
 * Only same-origin JSON routes under /.dsh-muse-mailbox are used.
 */
(function () {
  'use strict'

  window.__ModuleLoader__.load({
    id: '@muse-local/dsh-muse-mailbox',
    factory: function (require) {
      var React = require('react')
      var h = React.createElement
      var useState = React.useState
      var useEffect = React.useEffect
      var uiPrimitives = require('@deepseek-ai/dsh-client-ui-primitives/client')
      var Toast = uiPrimitives.Toast
      var ToastIcon = uiPrimitives.IconWarningOutlineRegular
      var PREFIX = '/.dsh-muse-mailbox'

      async function request(path, options) {
        var init = options || {}
        var headers = Object.assign({ Accept: 'application/json' }, init.headers || {})
        if (init.body !== undefined) headers['Content-Type'] = 'application/json'
        var response = await fetch(PREFIX + path, {
          method: init.method || 'GET',
          credentials: 'same-origin',
          cache: 'no-store',
          headers: headers,
          body: init.body,
        })
        var data = null
        try { data = await response.json() } catch (_) {}
        if (!response.ok || !data || data.ok !== true) {
          var info = data && data.error ? data.error : {}
          var error = new Error(info.message || ('请求失败（HTTP ' + response.status + '）'))
          error.code = info.code || 'request_failed'
          throw error
        }
        return data
      }

      function installStyles() {
        var id = 'muse-mailbox-settings-styles'
        var style = document.getElementById(id)
        var created = false
        if (!style) {
          style = document.createElement('style')
          style.id = id
          style.textContent = [
            '.muse-mb{max-width:920px;margin:0 auto;padding:4px 4px 32px;font-size:14px;line-height:1.55;color:inherit;box-sizing:border-box}',
            '.muse-mb *{box-sizing:border-box}',
            '.muse-mb-head{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;margin-bottom:16px}',
            '.muse-mb h2{font-size:22px;font-weight:650;margin:0 0 4px;letter-spacing:-.01em}',
            '.muse-mb h3{font-size:15px;font-weight:650;margin:0 0 4px}',
            '.muse-mb p{margin:0;opacity:.72}',
            '.muse-mb .muse-mb-muted{font-size:12px;opacity:.62}',
            '.muse-mb-card{border:1px solid rgba(127,127,127,.24);border-radius:12px;padding:16px;margin-top:14px;background:rgba(127,127,127,.035)}',
            '.muse-mb-card-head{margin-bottom:10px}',
            '.muse-mb-badge{display:inline-flex;align-items:center;gap:5px;border-radius:999px;padding:3px 9px;font-size:12px;font-weight:600;border:1px solid rgba(127,127,127,.28);white-space:nowrap}',
            '.muse-mb-badge.on{color:#137a4b;border-color:rgba(19,122,75,.35);background:rgba(19,122,75,.08)}',
            '.muse-mb-badge.off{opacity:.7}',
            '.muse-mb-badge.warn{color:#9a5b00;border-color:rgba(154,91,0,.35);background:rgba(154,91,0,.08)}',
            '.muse-mb-banner{border-radius:10px;padding:11px 13px;margin:10px 0;border:1px solid rgba(127,127,127,.25);font-size:13px}',
            '.muse-mb-banner.warn{background:rgba(245,158,11,.11);border-color:rgba(180,110,0,.38)}',
            '.muse-mb-banner.ok{background:rgba(16,185,129,.1);border-color:rgba(5,150,105,.32)}',
            '.muse-mb-banner.error{background:rgba(239,68,68,.1);border-color:rgba(220,38,38,.34)}',
            '.muse-mb-row{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;padding:10px 0;border-top:1px solid rgba(127,127,127,.14)}',
            '.muse-mb-row:first-of-type{border-top:0}',
            '.muse-mb-row-text{min-width:0;flex:1}',
            '.muse-mb-row-title{font-weight:550}',
            '.muse-mb-row-desc{font-size:12px;opacity:.67;margin-top:2px;overflow-wrap:anywhere}',
            '.muse-mb-switch{position:relative;display:inline-flex;align-items:center;gap:8px;cursor:pointer;user-select:none;white-space:nowrap;flex:none}',
            '.muse-mb-switch input{position:absolute;opacity:0;width:1px;height:1px}',
            '.muse-mb-track{display:inline-block;width:36px;height:20px;border-radius:999px;background:rgba(127,127,127,.38);position:relative;transition:background .15s}',
            '.muse-mb-track:after{content:"";position:absolute;left:2px;top:2px;width:16px;height:16px;border-radius:50%;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.22);transition:transform .15s}',
            '.muse-mb-switch input:checked+.muse-mb-track{background:#2563eb}',
            '.muse-mb-switch input:checked+.muse-mb-track:after{transform:translateX(16px)}',
            '.muse-mb-switch input:focus-visible+.muse-mb-track{outline:2px solid #2563eb;outline-offset:2px}',
            '.muse-mb-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(250px,1fr));gap:12px;margin-top:10px}',
            '.muse-mb-field{display:flex;flex-direction:column;gap:5px;min-width:0}',
            '.muse-mb-field>span{font-size:12px;font-weight:600;opacity:.8}',
            '.muse-mb input[type=text],.muse-mb input[type=number]{width:100%;border:1px solid rgba(127,127,127,.34);border-radius:8px;padding:8px 10px;font:inherit;color:inherit;background:transparent;outline:none}',
            '.muse-mb input[type=text]:focus,.muse-mb input[type=number]:focus{border-color:#2563eb;box-shadow:0 0 0 2px rgba(37,99,235,.15)}',
            '.muse-mb select{width:100%;border:1px solid rgba(127,127,127,.34);border-radius:8px;padding:8px 10px;font:inherit;color:inherit;background-color:Canvas;outline:none}',
            '.muse-mb select:focus{border-color:#2563eb;box-shadow:0 0 0 2px rgba(37,99,235,.15)}',
            '.muse-mb-btn{appearance:none;border:1px solid rgba(127,127,127,.34);border-radius:8px;padding:7px 12px;font:inherit;font-size:13px;font-weight:550;color:inherit;background:transparent;cursor:pointer;white-space:nowrap}',
            '.muse-mb-btn:hover:not(:disabled){background:rgba(127,127,127,.1)}',
            '.muse-mb-btn.primary{background:#2563eb;border-color:#2563eb;color:#fff}',
            '.muse-mb-btn.primary:hover:not(:disabled){background:#1d4ed8}',
            '.muse-mb-btn.danger{color:#b91c1c;border-color:rgba(185,28,28,.35)}',
            '.muse-mb-btn.danger-solid{background:#b91c1c;border-color:#b91c1c;color:#fff}',
            '.muse-mb-btn.danger-solid:hover:not(:disabled){background:#991b1b}',
            '.muse-mb-btn:disabled{opacity:.48;cursor:not-allowed}',
            '.muse-mb-actions{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-top:14px}',
            '.muse-mb-spacer{flex:1}',
            '.muse-mb-ws{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:9px 10px;border:1px solid rgba(127,127,127,.2);border-radius:9px;margin-top:7px}',
            '.muse-mb-ws.selected{border-color:rgba(37,99,235,.55);background:rgba(37,99,235,.07)}',
            '.muse-mb-ws-main{min-width:0;flex:1}',
            '.muse-mb-ws-title{font-weight:600}',
            '.muse-mb-ws-path{font-size:12px;opacity:.67;overflow-wrap:anywhere;font-family:ui-monospace,SFMono-Regular,Consolas,monospace}',
            '.muse-mb-inline{display:flex;gap:8px;align-items:flex-end;flex-wrap:wrap}',
            '.muse-mb-inline>.muse-mb-field{flex:1;min-width:170px}',
            '.muse-mb-divider{height:1px;background:rgba(127,127,127,.16);margin:16px 0}',
            '@media (max-width:560px){.muse-mb-head{flex-direction:column}.muse-mb-row{flex-direction:column}.muse-mb-inline{align-items:stretch}}',
          ].join('\n')
          document.head.appendChild(style)
          created = true
        }
        return function () {
          if (created && style.parentNode) style.parentNode.removeChild(style)
        }
      }

      function Toggle(props) {
        return h('label', { className: 'muse-mb-switch' },
          h('input', {
            type: 'checkbox',
            checked: props.checked === true,
            disabled: props.disabled === true,
            onChange: function (event) { props.onChange(event.target.checked) },
            'aria-label': props.label,
          }),
          h('span', { className: 'muse-mb-track', 'aria-hidden': 'true' }),
          h('span', null, props.checked ? '已开启' : '已关闭'),
        )
      }

      function ToggleRow(props) {
        var row = h('div', { className: 'muse-mb-row' },
          h('div', { className: 'muse-mb-row-text' },
            h('div', { className: 'muse-mb-row-title' }, props.title),
            props.desc ? h('div', { className: 'muse-mb-row-desc' }, props.desc) : null,
          ),
          h(Toggle, { checked: props.checked, onChange: props.onChange, label: props.title, disabled: props.disabled }),
        )
        return row
      }

      function NumberField(props) {
        return h('label', { className: 'muse-mb-field' },
          h('span', null, props.label),
          h('input', {
            type: 'number', min: props.min, max: props.max, step: props.step || 1,
            value: props.value, disabled: props.disabled,
            onChange: function (event) { props.onChange(event.target.value) },
            'aria-label': props.label,
          }),
          props.hint ? h('span', { className: 'muse-mb-muted' }, props.hint) : null,
        )
      }

      function reminderText(kind) {
        return kind === 'approval'
          ? 'Muse 信箱：收到一条待审批请求，请查看信箱待处理文件并在到期前回复。'
          : 'Muse 信箱：收到一条待回答的提问，请查看信箱待处理文件并在到期前回复。'
      }

      function formatBytes(bytes) {
        var n = Number(bytes)
        if (!Number.isFinite(n) || n < 0) return '0 B'
        if (n < 1024) return Math.round(n) + ' B'
        if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KiB'
        return (n / (1024 * 1024)).toFixed(2) + ' MiB'
      }

      // The service exposes only in-memory arrival metadata on an existing
      // same-origin route. Polling that route needs no new network endpoint or
      // credential. A baseline avoids replaying older reminders on page load.
      function ArrivalToasts() {
        var queueState = useState([])
        var queue = queueState[0]
        var setQueue = queueState[1]
        useEffect(function () {
          var disposed = false
          var timer = null
          var lastSeq = null
          async function poll() {
            try {
              var data = await request('/api/reminders')
              if (disposed) return
              var latest = Number.isSafeInteger(data.latestSeq) && data.latestSeq >= 0 ? data.latestSeq : 0
              var list = Array.isArray(data.reminders) ? data.reminders : []
              if (lastSeq === null || latest < lastSeq) {
                // First poll (or a restarted host): establish a baseline only.
                lastSeq = latest
              } else if (latest > lastSeq) {
                var previous = lastSeq
                lastSeq = latest
                var fresh = list.filter(function (item) {
                  return item && Number.isSafeInteger(item.seq) && item.seq > previous && item.seq <= latest &&
                    (item.kind === 'approval' || item.kind === 'question')
                }).sort(function (a, b) { return a.seq - b.seq })
                if (fresh.length > 0) {
                  setQueue(function (old) { return old.concat(fresh) })
                }
              }
            } catch (_) {
              // The mail service or settings API can be unavailable while the
              // host restarts. Keep the overlay quiet and retry later.
            }
            if (!disposed) timer = setTimeout(poll, 1200)
          }
          void poll()
          return function () {
            disposed = true
            if (timer !== null) clearTimeout(timer)
          }
        }, [])
        if (queue.length === 0) return null
        var notice = queue[0]
        return h(Toast, {
          key: String(notice.seq),
          text: reminderText(notice.kind),
          icon: h(ToastIcon),
          holdMs: 8000,
          onDone: function () {
            setQueue(function (old) { return old.slice(1) })
          },
        })
      }

      function MailboxSettings() {
        const snapState = useState(null)
        const snap = snapState[0]
        const setSnap = snapState[1]
        const formState = useState(null)
        const form = formState[0]
        const setForm = formState[1]
        const wsState = useState([])
        const workspaces = wsState[0]
        const setWorkspaces = wsState[1]
        const busyState = useState('load')
        const busy = busyState[0]
        const setBusy = busyState[1]
        const noticeState = useState(null)
        const notice = noticeState[0]
        const setNotice = noticeState[1]
        const wsErrorState = useState(null)
        const wsError = wsErrorState[0]
        const setWsError = wsErrorState[1]
        const execOptionsState = useState(null)
        const execOptions = execOptionsState[0]
        const setExecOptions = execOptionsState[1]
        const execErrorState = useState(null)
        const execError = execErrorState[0]
        const setExecError = execErrorState[1]
        const cleanupState = useState(null)
        const cleanup = cleanupState[0]
        const setCleanup = cleanupState[1]
        const cleanupErrorState = useState(null)
        const cleanupError = cleanupErrorState[0]
        const setCleanupError = cleanupErrorState[1]
        const cleanupBusyState = useState('')
        const cleanupBusy = cleanupBusyState[0]
        const setCleanupBusy = cleanupBusyState[1]
        const cleanupConfirmState = useState(false)
        const cleanupConfirm = cleanupConfirmState[0]
        const setCleanupConfirm = cleanupConfirmState[1]
        const newNameState = useState('')
        const newName = newNameState[0]
        const setNewName = newNameState[1]
        const newParentState = useState('')
        const newParent = newParentState[0]
        const setNewParent = newParentState[1]
        const existingPathState = useState('')
        const existingPath = existingPathState[0]
        const setExistingPath = existingPathState[1]
        const mounted = React.useRef(true)

        async function loadWorkspaces() {
          try {
            var data = await request('/api/workspaces')
            if (mounted.current) { setWorkspaces(data.workspaces || []); setWsError(null) }
            return data
          } catch (error) {
            if (mounted.current) setWsError(error.message)
            return null
          }
        }

        async function loadExecutionOptions() {
          try {
            var data = await request('/api/execution-options')
            if (mounted.current) { setExecOptions(data); setExecError(null) }
            return data
          } catch (error) {
            if (mounted.current) setExecError(error.message || '无法读取可用的执行选项')
            return null
          }
        }

        async function loadCachePreview(showBusy) {
          if (showBusy) setCleanupBusy('preview')
          try {
            var data = await request('/api/cache-cleanup/preview')
            if (mounted.current) { setCleanup(data); setCleanupError(null) }
            return data
          } catch (error) {
            if (mounted.current) { setCleanupError(error.message || '无法读取缓存预览'); setCleanupConfirm(false) }
            return null
          } finally {
            if (showBusy && mounted.current) setCleanupBusy('')
          }
        }

        async function loadAll(silent) {
          if (!silent) setBusy('load')
          if (!silent) setNotice(null)
          try {
            var data = await request('/api/settings')
            if (!mounted.current) return
            setSnap(data)
            setForm(Object.assign({}, data.settings))
            await Promise.all([loadWorkspaces(), loadExecutionOptions(), loadCachePreview(false)])
          } catch (error) {
            if (mounted.current) setNotice({ kind: 'error', text: error.message || '无法读取设置' })
          } finally {
            if (mounted.current) setBusy('')
          }
        }

        useEffect(function () {
          mounted.current = true
          void loadAll(false)
          return function () { mounted.current = false }
        }, [])

        function setField(key, value) {
          setForm(function (prev) { return Object.assign({}, prev, { [key]: value }) })
        }
        function setNumberMs(key, secondsText) {
          var seconds = Number(secondsText)
          setField(key, Number.isFinite(seconds) ? Math.round(seconds * 1000) : 0)
        }

        async function saveSettings() {
          setBusy('save')
          setNotice(null)
          try {
            var data = await request('/api/settings', { method: 'POST', body: JSON.stringify({ settings: form, expectedRevision: snap.revision }) })
            if (!mounted.current) return
            setSnap(data)
            setForm(Object.assign({}, data.settings))
            setNotice({ kind: 'ok', text: '设置已保存，并已应用到当前运行的宿主。' })
            await Promise.all([loadWorkspaces(), loadCachePreview(false)])
          } catch (error) {
            if (mounted.current) setNotice({ kind: 'error', text: error.message || '保存失败' })
            if (error && error.code === 'settings_conflict') await loadAll(true)
          } finally {
            if (mounted.current) setBusy('')
          }
        }

        async function workspaceAction(kind, body, successText) {
          setBusy(kind)
          setNotice(null)
          try {
            var route = kind === 'new' ? '/api/workspaces/new' : kind === 'existing' ? '/api/workspaces/existing' : '/api/workspaces/select'
            var data = await request(route, { method: 'POST', body: JSON.stringify(body) })
            if (!mounted.current) return
            setSnap(data)
            setForm(Object.assign({}, data.settings))
            var detail = successText
            if (data.registration && data.registration.action === 'reused') detail += '（该文件夹已注册，已复用原工作区）'
            setNotice({ kind: 'ok', text: detail })
            await loadWorkspaces()
          } catch (error) {
            if (mounted.current) setNotice({ kind: 'error', text: error.message || '工作区操作失败' })
          } finally {
            if (mounted.current) setBusy('')
          }
        }

        async function cleanTerminalCache() {
          if (!cleanup || cleanupConfirm !== true) return
          setCleanupBusy('clean')
          setNotice(null)
          try {
            var data = await request('/api/cache-cleanup/apply', {
              method: 'POST',
              body: JSON.stringify({ confirm: true, expectedPlanDigest: cleanup.planDigest }),
            })
            if (!mounted.current) return
            var d = data.deleted || {}
            setCleanupConfirm(false)
            if (data.complete === true) {
              setNotice({ kind: 'ok', text: '已永久清理 ' + (d.totalFiles || 0) + ' 个终态缓存文件（outbox 结果 ' + (d.outboxResults || 0) + '、规范结果副本 ' + (d.canonicalResults || 0) + '、终态任务记录 ' + (d.terminalRecords || 0) + '）。待处理任务、审批/提问状态、归档输入和设置未改动。' })
            } else {
              setNotice({ kind: 'error', text: '缓存清理未全部完成：已删除 ' + (d.totalFiles || 0) + ' 个文件，仍有 ' + ((data.failures && data.failures.length) || 0) + ' 项未能删除，可能已变化或不可写；未确认的文件不会被删除，请刷新预览核对。' })
            }
            await loadCachePreview(true)
          } catch (error) {
            if (!mounted.current) return
            setCleanupConfirm(false)
            setNotice({ kind: 'error', text: error.message || '缓存清理失败，未删除任何文件' })
            if (error && error.code === 'cache_plan_changed') await loadCachePreview(true)
          } finally {
            if (mounted.current) setCleanupBusy('')
          }
        }

        if (!snap || !form) {
          return h('div', { className: 'muse-mb' },
            h('div', { className: 'muse-mb-head' }, h('div', null, h('h2', null, 'Muse 信箱'), h('p', null, '正在读取设置…'))),
            notice ? h('div', { className: 'muse-mb-banner ' + notice.kind, role: 'alert' }, notice.text) : null,
            notice ? h('div', { className: 'muse-mb-actions' }, h('button', { className: 'muse-mb-btn', onClick: function () { void loadAll(false) } }, '重试')) : null,
          )
        }

        var dirty = JSON.stringify(form) !== JSON.stringify(snap.settings)
        var disabled = busy !== '' || cleanupBusy !== ''
        var defaultId = form.defaultWorkspaceId
        var statusText = snap.runtime && snap.runtime.state === 'running' ? '宿主运行中' : '宿主未运行'
        var enabledNow = snap.runtime && snap.runtime.enabled === true
        var recoveryMode = snap.status === 'missing' || snap.status === 'invalid'
        var stateLabel = recoveryMode ? '仅心跳 + status（安全默认）' : (enabledNow ? '已启用' : '已停用')
        var badgeLabel = recoveryMode ? '安全只读' : (enabledNow ? '信箱已开启' : '信箱已停用')
        var logLevelOptions = [
          ['info', 'info · 常规运行提示（默认）'],
          ['debug', 'debug · 调试细节'],
          ['warn', 'warn · 仅警告与错误'],
          ['error', 'error · 仅错误'],
          ['off', 'off · 不输出宿主诊断日志'],
        ]
        var executionCatalog = execOptions || {}
        var presetCatalog = executionCatalog.agentPresets || {}
        var modelCatalog = executionCatalog.models || {}
        var permissionCatalog = executionCatalog.permissionModes || {}
        var presetItems = Array.isArray(presetCatalog.items) ? presetCatalog.items : []
        var permissionItems = Array.isArray(permissionCatalog.items) ? permissionCatalog.items : []
        var modelItems = []
        for (var providerGroup of (Array.isArray(modelCatalog.providers) ? modelCatalog.providers : [])) {
          for (var modelItem of (Array.isArray(providerGroup.models) ? providerGroup.models : [])) {
            modelItems.push({
              provider: providerGroup.provider,
              providerName: providerGroup.name || providerGroup.provider,
              model: modelItem.id,
              modelName: modelItem.name || modelItem.id,
            })
          }
        }
        var presetAvailable = execOptions !== null && presetCatalog.available === true
        var modelAvailable = execOptions !== null && modelCatalog.available === true
        var permissionAvailable = execOptions !== null && permissionCatalog.available === true
        var selectedPreset = form.taskDefaultAgentPreset || ''
        var selectedPermission = form.taskDefaultPermissionMode || ''
        var selectedModel = form.taskDefaultModel
          ? JSON.stringify([form.taskDefaultModel.provider, form.taskDefaultModel.model])
          : ''
        var presetMissing = selectedPreset !== '' && !presetItems.some(function (item) { return item.id === selectedPreset })
        var permissionMissing = selectedPermission !== '' && !permissionItems.some(function (item) { return item.id === selectedPermission })
        var modelMissing = selectedModel !== '' && !modelItems.some(function (item) {
          return JSON.stringify([item.provider, item.model]) === selectedModel
        })
        var catalogProblems = []
        if (execOptions === null) {
          if (execError) catalogProblems.push('读取 DSH 可用选项失败：' + execError)
        } else {
          if (!presetCatalog.available) catalogProblems.push('工作模式清单暂不可用' + (presetCatalog.error && presetCatalog.error.message ? '：' + presetCatalog.error.message : ''))
          if (!modelCatalog.available) catalogProblems.push('模型清单暂不可用' + (modelCatalog.error && modelCatalog.error.message ? '：' + modelCatalog.error.message : ''))
          if (!permissionCatalog.available) catalogProblems.push('权限模式清单暂不可用' + (permissionCatalog.error && permissionCatalog.error.message ? '：' + permissionCatalog.error.message : ''))
        }
        var statusBanner = null
        if (snap.status === 'missing') {
          statusBanner = h('div', { className: 'muse-mb-banner warn', role: 'status' }, '尚未保存设置。当前使用安全默认：仅心跳与零 token 只读 status 可用；create、followup、cancel、history 与所有转发均关闭。请检查并保存。')
        } else if (snap.status === 'invalid') {
          statusBanner = h('div', { className: 'muse-mb-banner error', role: 'alert' }, '设置文件无效或无法读取，已保留原文件并以安全默认运行：仅心跳与零 token 只读 status 可用，其余任务与所有转发均关闭。' + (snap.error ? ' 原因：' + snap.error : '') + ' 保存时会先备份原文件。')
        } else if (snap.runtime && snap.runtime.mailboxRootMatches === false) {
          statusBanner = h('div', { className: 'muse-mb-banner warn', role: 'status' }, '磁盘上的设置与当前运行状态不一致，请刷新或重新保存。')
        }
        var cleanupCounts = cleanup && cleanup.counts ? cleanup.counts : null
        var cleanupStatus = cleanup && cleanup.byStatus ? cleanup.byStatus : {}
        var cleanupProtected = cleanup && cleanup.protected ? cleanup.protected : {}
        var cleanupHasWork = cleanupCounts !== null && cleanupCounts.totalFiles > 0
        var cleanupLocked = disabled || dirty || cleanupBusy !== ''
        var cleanupCard = h('div', { className: 'muse-mb-card', 'data-muse-cache-cleanup': 'true' },
          h('div', { className: 'muse-mb-card-head' }, h('h3', null, '终态任务缓存清理'), h('p', null, '只清理 Muse 信箱自己的旧任务产物：outbox 旧结果、对应的 state/results 规范副本，以及已结束任务记录。不会修改 DSH 设置、模型权限、工作区、对话历史或任何运行中的任务。')),
          h('div', { className: 'muse-mb-banner warn' }, '清理会永久删除文件且不可恢复。清理任务记录后，如果外部程序复用同一 taskId 再次投递，插件可能把它当作新任务重新执行。待处理 inbox、运行中任务、审批和提问状态不会被清理。'),
          cleanupError ? h('div', { className: 'muse-mb-banner error', role: 'alert' }, '读取缓存预览失败：' + cleanupError) : null,
          cleanupCounts ? h('div', { role: 'status', 'aria-live': 'polite' },
            h('p', { style: { fontWeight: '600', color: 'inherit', opacity: 1 } }, cleanupHasWork
              ? '当前可清理：' + cleanupCounts.terminalRecords + ' 个终态任务，共 ' + cleanupCounts.totalFiles + ' 个文件（约 ' + formatBytes(cleanupCounts.bytes) + '）。'
              : '当前没有可清理的终态任务缓存。'),
            h('p', { className: 'muse-mb-muted', style: { marginTop: '5px' } }, '分类：outbox 旧结果 ' + cleanupCounts.outboxResults + ' 个（完成 ' + (cleanupStatus.done || 0) + ' / 失败 ' + (cleanupStatus.failed || 0) + ' / 取消 ' + (cleanupStatus.cancelled || 0) + '） · 规范结果副本 ' + cleanupCounts.canonicalResults + ' 个 · 终态任务记录 ' + cleanupCounts.terminalRecords + ' 个。'),
            h('p', { className: 'muse-mb-muted', style: { marginTop: '5px' } }, '不会清理：待处理 inbox ' + (cleanupProtected.inboxFiles || 0) + ' 个 · 非终态记录 ' + (cleanupProtected.inFlightRecords || 0) + ' 个 · 审批/提问相关文件 ' + (cleanupProtected.inputArtifacts || 0) + ' 个 · 已归档输入 ' + (cleanupProtected.archivedInputFiles || 0) + ' 个。'),
            (cleanupProtected.reservedTerminalRecords || 0) > 0 ? h('p', { className: 'muse-mb-muted', style: { marginTop: '5px' } }, '另有 ' + cleanupProtected.reservedTerminalRecords + ' 个终态记录仍被待处理 inbox 引用，已保留。') : null,
            (cleanupProtected.inconsistentTerminalRecords || 0) > 0 ? h('p', { className: 'muse-mb-muted', style: { marginTop: '5px' } }, '另有 ' + cleanupProtected.inconsistentTerminalRecords + ' 个终态记录缺少一致的有效结果证据，已保守保留。') : null,
            cleanupProtected.unreadableRecords > 0 ? h('p', { className: 'muse-mb-muted', style: { marginTop: '5px' } }, '另有 ' + cleanupProtected.unreadableRecords + ' 个无法识别的记录文件，已保守保留。') : null,
            cleanup && cleanup.generatedAt ? h('p', { className: 'muse-mb-muted', style: { marginTop: '5px' } }, '本次统计时间：' + new Date(cleanup.generatedAt).toLocaleString() + '。实际删除前会再次核对同一统计快照；内容变化会停止清理并要求重新确认。') : null,
          ) : null,
          cleanupConfirm ? h('div', { className: 'muse-mb-banner error', role: 'alertdialog', 'aria-label': '确认永久清理终态缓存' },
            h('p', { style: { color: 'inherit', opacity: 1, fontWeight: '600' } }, '确认永久清理这 ' + cleanupCounts.totalFiles + ' 个文件？此操作不可撤销。'),
            h('p', { className: 'muse-mb-muted', style: { marginTop: '5px' } }, '只会删除上方列出的终态任务结果及记录；运行中的任务和待处理 inbox 会保留。'),
            h('div', { className: 'muse-mb-actions' },
              h('button', { className: 'muse-mb-btn danger-solid', disabled: cleanupLocked || !cleanupHasWork, onClick: function () { void cleanTerminalCache() } }, cleanupBusy === 'clean' ? '正在清理…' : '确认永久清理 ' + cleanupCounts.totalFiles + ' 个文件'),
              h('button', { className: 'muse-mb-btn', disabled: cleanupBusy === 'clean', onClick: function () { setCleanupConfirm(false) } }, '取消'),
            ),
          ) : h('div', { className: 'muse-mb-actions' },
            h('button', { className: 'muse-mb-btn', disabled: disabled, onClick: function () { void loadCachePreview(true) } }, cleanupBusy === 'preview' ? '统计中…' : '刷新缓存预览'),
            h('button', { className: 'muse-mb-btn danger', disabled: cleanupLocked || !cleanupHasWork, onClick: function () { setCleanupConfirm(true) } }, '清理终态缓存…'),
          ),
          dirty ? h('p', { className: 'muse-mb-muted', style: { marginTop: '7px' } }, '有未保存的设置修改。请先保存或放弃修改，再清理当前运行目录的缓存。') : null,
        )

        return h('div', { className: 'muse-mb' },
          h('div', { className: 'muse-mb-head' },
            h('div', null,
              h('h2', null, 'Muse 信箱'),
              h('p', null, '本地文件信箱的任务开关、默认工作区、任务默认选项、归档显示、提醒与安全设置。'),
              h('div', { className: 'muse-mb-muted', style: { marginTop: '5px' } },
                statusText + ' · 生效状态：' + stateLabel + ' · 配置版本 ' + snap.revision +
                (snap.updatedAt ? ' · 更新于 ' + new Date(snap.updatedAt).toLocaleString() : '')),
            ),
            h('span', { className: 'muse-mb-badge ' + (enabledNow ? 'on' : 'off') }, badgeLabel),
          ),
          statusBanner,
          notice ? h('div', { className: 'muse-mb-banner ' + notice.kind, role: notice.kind === 'error' ? 'alert' : 'status' }, notice.text) : null,

          h('div', { className: 'muse-mb-card' },
            h('div', { className: 'muse-mb-card-head' }, h('h3', null, '运行与存储'), h('p', null, '主开关关闭时不会读取或派发新任务；修改后需点击底部“保存设置”。')),
            h(ToggleRow, { title: '启用 Muse 信箱', desc: '关闭后停止派发新任务，并中止正在由信箱驱动的回合。', checked: form.enabled, onChange: function (v) { setField('enabled', v) }, disabled: disabled }),
            h('label', { className: 'muse-mb-field', style: { marginTop: '10px' } },
              h('span', null, '信箱目录（本机绝对路径）'),
              h('input', { type: 'text', value: form.mailboxRoot, disabled: disabled, spellCheck: false, onChange: function (e) { setField('mailboxRoot', e.target.value) }, 'aria-label': '信箱目录' }),
              h('span', { className: 'muse-mb-muted' }, 'inbox / outbox / state 将创建在此目录下。更改目录会中止旧目录下仍在运行的信箱任务。'),
            ),
          ),

          h('div', { className: 'muse-mb-card' },
            h('div', { className: 'muse-mb-card-head' }, h('h3', null, '默认工作区（新建任务必填）'), h('p', null, '未设置默认工作区时，create 与 followup 会被拒绝；status 与 history 不依赖它。')),
            form.defaultWorkspaceId
              ? h('div', { className: 'muse-mb-banner ok' }, '当前默认：' + (form.defaultWorkspacePath || form.defaultWorkspaceId) + '（' + form.defaultWorkspaceId + '）')
              : h('div', { className: 'muse-mb-banner warn', role: 'status' }, '尚未设置默认工作区。create / followup 将按“未配置默认工作区”拒绝，不会猜一个未分组目录。'),
            wsError ? h('div', { className: 'muse-mb-banner warn' }, '读取工作区列表失败：' + wsError) : null,
            workspaces.length > 0
              ? workspaces.map(function (ws) {
                  var selected = ws.workspaceId === defaultId
                  return h('div', { key: ws.workspaceId, className: 'muse-mb-ws' + (selected ? ' selected' : '') },
                    h('div', { className: 'muse-mb-ws-main' },
                      h('div', { className: 'muse-mb-ws-title' }, ws.title || ws.workspaceId, selected ? h('span', { className: 'muse-mb-badge on', style: { marginLeft: '8px' } }, '默认') : null),
                      h('div', { className: 'muse-mb-ws-path' }, ws.path || '（无路径）'),
                    ),
                    h('button', { className: 'muse-mb-btn' + (selected ? '' : ' primary'), disabled: disabled || selected, onClick: function () { void workspaceAction('select', { workspaceId: ws.workspaceId }, '默认工作区已更新。') } }, selected ? '当前默认' : '设为默认'),
                  )
                })
              : h('div', { className: 'muse-mb-muted', style: { marginTop: '8px' } }, '没有可用的已注册工作区。可在下方新建或注册已有文件夹。'),
            form.defaultWorkspaceId ? h('div', { className: 'muse-mb-actions' },
              h('button', { className: 'muse-mb-btn', disabled: disabled, onClick: function () { void loadWorkspaces() } }, '刷新工作区列表'),
              h('button', { className: 'muse-mb-btn danger', disabled: disabled, onClick: function () { void workspaceAction('select', { workspaceId: null }, '已清除默认工作区。') } }, '清除默认工作区'),
            ) : h('div', { className: 'muse-mb-actions' },
              h('button', { className: 'muse-mb-btn', disabled: disabled, onClick: function () { void loadWorkspaces() } }, '刷新工作区列表'),
            ),
            h('div', { className: 'muse-mb-divider' }),
            h('h3', null, '新建工作区'),
            h('p', { className: 'muse-mb-muted' }, '通过 DSH 的 WorkspaceController 创建文件夹并注册，成功后自动设为默认。'),
            h('div', { className: 'muse-mb-inline', style: { marginTop: '8px' } },
              h('label', { className: 'muse-mb-field' }, h('span', null, '名称'), h('input', { type: 'text', value: newName, disabled: disabled, placeholder: '例如：Muse 实验项目', onChange: function (e) { setNewName(e.target.value) }, 'aria-label': '新工作区名称' })),
              h('label', { className: 'muse-mb-field' }, h('span', null, '父目录（可选，绝对路径）'), h('input', { type: 'text', value: newParent, disabled: disabled, placeholder: '留空使用默认的 Documents/Muse', onChange: function (e) { setNewParent(e.target.value) }, 'aria-label': '新工作区父目录' })),
              h('button', { className: 'muse-mb-btn primary', disabled: disabled || newName.trim() === '', onClick: function () { void workspaceAction('new', { name: newName, parentDirectory: newParent.trim() === '' ? null : newParent }, '新工作区已创建并设为默认。') } }, busy === 'new' ? '创建中…' : '新建并设为默认'),
            ),
            h('div', { className: 'muse-mb-divider' }),
            h('h3', null, '注册已有文件夹'),
            h('p', { className: 'muse-mb-muted' }, '只接受已存在的绝对路径文件夹；不会创建或覆盖它的内容。'),
            h('div', { className: 'muse-mb-inline', style: { marginTop: '8px' } },
              h('label', { className: 'muse-mb-field' }, h('span', null, '已有文件夹路径'), h('input', { type: 'text', value: existingPath, disabled: disabled, placeholder: '例如：D:\\Projects\\MyProject', onChange: function (e) { setExistingPath(e.target.value) }, 'aria-label': '注册已有文件夹路径' })),
              h('button', { className: 'muse-mb-btn primary', disabled: disabled || existingPath.trim() === '', onClick: function () { void workspaceAction('existing', { path: existingPath }, '已有文件夹已注册并设为默认。') } }, busy === 'existing' ? '注册中…' : '注册并设为默认'),
            ),
          ),

          h('div', { className: 'muse-mb-card' },
            h('div', { className: 'muse-mb-card-head' }, h('h3', null, 'Muse 任务默认选项'), h('p', null, '只影响此后由 Muse 信箱派发的任务；每项都可选择“跟随 DSH 默认”。任务显式传入的选项始终优先。这里只保存插件自己的设置，不修改 DSH 原生模型设置或全局默认模型。')),
            catalogProblems.length > 0 ? h('div', { className: 'muse-mb-banner warn', role: 'status' }, catalogProblems.join('；')) : null,
            execError && execOptions !== null ? h('div', { className: 'muse-mb-banner warn', role: 'status' }, '刷新 DSH 选项清单失败，当前显示的是上次读取结果：' + execError) : null,
            h('div', { className: 'muse-mb-grid' },
              h('label', { className: 'muse-mb-field' },
                h('span', null, '默认工作模式（agent 预设）'),
                h('select', {
                  value: selectedPreset,
                  disabled: disabled || !presetAvailable,
                  'aria-label': '默认工作模式',
                  onChange: function (e) { setField('taskDefaultAgentPreset', e.target.value === '' ? null : e.target.value) },
                },
                  h('option', { value: '' }, '跟随 DSH 默认' + (presetAvailable && presetCatalog.default ? '（' + presetCatalog.default + '）' : '')),
                  presetItems.map(function (item) {
                    return h('option', { key: item.id, value: item.id }, (item.name && item.name !== item.id ? item.name + '（' + item.id + '）' : item.id) + (item.isDefault ? ' · DSH 默认' : ''))
                  }),
                  presetMissing ? h('option', { value: selectedPreset }, selectedPreset + '（当前已保存，不在可用清单）') : null,
                ),
                h('span', { className: 'muse-mb-muted' }, presetAvailable ? '可用工作模式由 DSH 实时提供；显式 task.params.agentPreset 优先。' : 'DSH 未提供工作模式清单，保存的默认值不会在此时被改写。'),
              ),
              h('label', { className: 'muse-mb-field' },
                h('span', null, '默认模型'),
                h('select', {
                  value: selectedModel,
                  disabled: disabled || !modelAvailable,
                  'aria-label': '默认模型',
                  onChange: function (e) {
                    if (e.target.value === '') { setField('taskDefaultModel', null); return }
                    var pair = JSON.parse(e.target.value)
                    var previous = form.taskDefaultModel
                    var next = { provider: pair[0], model: pair[1] }
                    if (previous && previous.provider === next.provider && previous.model === next.model && previous.reasoningEffort) next.reasoningEffort = previous.reasoningEffort
                    setField('taskDefaultModel', next)
                  },
                },
                  h('option', { value: '' }, '跟随 DSH 默认' + (modelAvailable && modelCatalog.default ? '（' + modelCatalog.default.provider + ' / ' + modelCatalog.default.model + '）' : '')),
                  modelItems.map(function (item) {
                    var value = JSON.stringify([item.provider, item.model])
                    return h('option', { key: value, value: value }, item.providerName + ' / ' + item.modelName + (item.modelName !== item.model ? '（' + item.model + '）' : ''))
                  }),
                  modelMissing ? h('option', { value: selectedModel }, (form.taskDefaultModel.provider + ' / ' + form.taskDefaultModel.model) + '（当前已保存，不在可用清单）') : null,
                ),
                h('span', { className: 'muse-mb-muted' }, modelAvailable ? '仅是本信箱任务的 Session 级模型选择；显式 task.params.model 优先，不更改 DSH 默认模型。' : 'DSH 未提供模型清单，无法在此选择；不会回退或伪装成功。'),
              ),
              h('label', { className: 'muse-mb-field' },
                h('span', null, '默认权限模式'),
                h('select', {
                  value: selectedPermission,
                  disabled: disabled || !permissionAvailable,
                  'aria-label': '默认权限模式',
                  onChange: function (e) { setField('taskDefaultPermissionMode', e.target.value === '' ? null : e.target.value) },
                },
                  h('option', { value: '' }, '跟随 DSH 默认' + (permissionAvailable && permissionCatalog.default ? '（' + permissionCatalog.default + '）' : '')),
                  permissionItems.map(function (item) {
                    return h('option', { key: item.id, value: item.id }, (item.name && item.name !== item.id ? item.name + '（' + item.id + '）' : item.id) + (item.isDefault ? ' · DSH 默认' : ''))
                  }),
                  permissionMissing ? h('option', { value: selectedPermission }, selectedPermission + '（当前已保存，不在可用清单）') : null,
                ),
                h('span', { className: 'muse-mb-muted' }, permissionAvailable ? '权限模式由 DSH 实时清单提供；显式 task.params.permissionMode 优先。' : 'DSH 未提供权限模式清单，保存的默认值不会在此时被改写。'),
              ),
            ),
            h('p', { className: 'muse-mb-muted', style: { marginTop: '10px' } }, '任务默认选项应用于 create 与 followup；不传任何选项且未设默认时，由 DSH 会话自身决策。插件不限制任务运行时长。'),
          ),

          h('div', { className: 'muse-mb-card' },
            h('div', { className: 'muse-mb-card-head' }, h('h3', null, '归档显示与诊断日志'), h('p', null, 'status 的归档显示遵循 DSH 工作区基线；诊断日志只影响本信箱宿主输出。')),
            h(ToggleRow, { title: '隐藏已归档会话', desc: '默认开启。status 的会话列表会按 DSH 工作区基线的 archivedSessionIds 隐藏已归档会话；关闭后列表保留这些会话并标记 archived:true。', checked: form.hideArchivedSessions, onChange: function (v) { setField('hideArchivedSessions', v) }, disabled: disabled }),
            h('label', { className: 'muse-mb-field', style: { marginTop: '10px' } },
              h('span', null, '宿主诊断日志级别'),
              h('select', {
                value: form.logLevel,
                disabled: disabled,
                onChange: function (e) { setField('logLevel', e.target.value) },
                'aria-label': '宿主诊断日志级别',
              }, logLevelOptions.map(function (item) { return h('option', { key: item[0], value: item[0] }, item[1]) })),
              h('span', { className: 'muse-mb-muted' }, '只控制本邮箱宿主的诊断输出；安全审计记录不等同于诊断日志，仍保留必要事件。'),
            ),
          ),

          h('div', { className: 'muse-mb-card' },
            h('div', { className: 'muse-mb-card-head' }, h('h3', null, '到达提醒（站点内 Toast）')),
            h('p', { className: 'muse-mb-muted' }, '仅提醒由本信箱接管的待审批、待提问到达事件。Toast 自动消失，只显示事件类别，不包含工具名、理由、问题正文或回答。'),
            h(ToggleRow, { title: '审批到达提醒', desc: '审批转发开启且此开关开启时，新审批到达会显示约 8 秒的 Toast；不改变审批结果或超时策略。', checked: form.approvalNotifyEnabled, onChange: function (v) { setField('approvalNotifyEnabled', v) }, disabled: disabled }),
            h(ToggleRow, { title: '提问到达提醒', desc: '提问转发开启且此开关开启时，新结构化提问到达会显示约 8 秒的 Toast；不改变问题内容或回答。', checked: form.questionNotifyEnabled, onChange: function (v) { setField('questionNotifyEnabled', v) }, disabled: disabled }),
          ),

          cleanupCard,

          h('div', { className: 'muse-mb-card' },
            h('div', { className: 'muse-mb-card-head' }, h('h3', null, '任务类型开关'), h('p', null, '这里只控制是否接收该类型的信箱任务，不改变协议字段。关闭的类型会收到失败结果 TASK_DISABLED。')),
            h(ToggleRow, { title: 'status · 状态查询', desc: '列出 DSH 可见会话与工作区归属；零模型请求。', checked: form.statusEnabled, onChange: function (v) { setField('statusEnabled', v) }, disabled: disabled }),
            h(ToggleRow, { title: 'history · 只读历史', desc: '只读最近对话轮次，不唤醒会话，不调用模型，不使用工具。', checked: form.historyEnabled, onChange: function (v) { setField('historyEnabled', v) }, disabled: disabled }),
            h(ToggleRow, { title: 'create · 新建会话', desc: '必填默认工作区。显式 cwd 归相应项目，不填 cwd 使用默认工作区。', checked: form.createEnabled, onChange: function (v) { setField('createEnabled', v) }, disabled: disabled }),
            h(ToggleRow, { title: 'followup · 继续会话', desc: '必填默认工作区。继续已有会话，不更改工作区，不额外发送 Prompt。', checked: form.followupEnabled, onChange: function (v) { setField('followupEnabled', v) }, disabled: disabled }),
            h(ToggleRow, { title: 'cancel · 取消运行中的回合', desc: '请用状态查询或任务结果确认取消是否被接受；不会自动重试。', checked: form.cancelEnabled, onChange: function (v) { setField('cancelEnabled', v) }, disabled: disabled }),
            h('div', { className: 'muse-mb-grid' },
              h(NumberField, { label: '回答摘要最大字符数', min: 16, max: 100000, step: 1, value: form.answerSummaryMaxChars, disabled: disabled, onChange: function (v) { setField('answerSummaryMaxChars', Number(v) || 0) }, hint: 'outbox 中 answerSummary 的最大字符数；不是 token 限额。' }),
            ),
          ),

          h('div', { className: 'muse-mb-card' },
            h('div', { className: 'muse-mb-card-head' }, h('h3', null, '审批与结构化提问转发'), h('p', null, '默认关闭。开启后仅接管由本信箱派发的运行中回合；人工会话仍交给 DSH 界面。')),
            h('div', { className: 'muse-mb-banner warn' }, '开启转发后，持有信箱文件访问权的一方可以批准工具操作或回答问题。请先确认信箱目录只有受信任的本机用户可读写。'),
            h(ToggleRow, { title: '审批转发 · approval/request', desc: '只读展示工具名与请求理由；回复 approve 或 reject。超时、非法回复、插件停止时一律 fail-closed 为 rejected。', checked: form.approvalForwardEnabled, onChange: function (v) { setField('approvalForwardEnabled', v) }, disabled: disabled }),
            h('div', { className: 'muse-mb-grid' },
              h(NumberField, { label: '审批等待超时（秒）', min: 0.05, max: 3600, step: 1, value: Number.isFinite(form.approvalTimeoutMs) ? form.approvalTimeoutMs / 1000 : '', disabled: disabled, onChange: function (v) { setNumberMs('approvalTimeoutMs', v) }, hint: '到期未答复按拒绝处理。' }),
            ),
            h('div', { style: { height: '1px', background: 'rgba(127,127,127,.15)', margin: '10px 0' } }),
            h(ToggleRow, { title: '结构化提问转发 · user-questions/request', desc: '只读展示问题与可选项；reply 必须严格匹配选项。超时或异常时所有问题返回 skippedAnswers。', checked: form.questionForwardEnabled, onChange: function (v) { setField('questionForwardEnabled', v) }, disabled: disabled }),
            h('div', { className: 'muse-mb-grid' },
              h(NumberField, { label: '提问等待超时（秒）', min: 0.05, max: 3600, step: 1, value: Number.isFinite(form.questionTimeoutMs) ? form.questionTimeoutMs / 1000 : '', disabled: disabled, onChange: function (v) { setNumberMs('questionTimeoutMs', v) }, hint: '到期未答复按跳过回答（skippedAnswers）处理。' }),
            ),
            h('p', { className: 'muse-mb-muted', style: { marginTop: '10px' } }, '关闭转发时，对应请求会交回 DSH 的普通界面处理，不会自动批准或代答。'),
          ),

          h('div', { className: 'muse-mb-actions' },
            h('button', { className: 'muse-mb-btn primary', disabled: disabled || !dirty, onClick: function () { void saveSettings() } }, busy === 'save' ? '保存中…' : dirty ? '保存设置' : '已保存'),
            h('button', { className: 'muse-mb-btn', disabled: disabled || !dirty, onClick: function () { setForm(Object.assign({}, snap.settings)); setNotice(null) } }, '放弃修改'),
            h('button', { className: 'muse-mb-btn', disabled: disabled, onClick: function () { void loadAll(false) } }, busy === 'load' ? '刷新中…' : '刷新'),
            h('span', { className: 'muse-mb-muted', role: 'status' }, dirty ? '有未保存的修改' : (busy === 'save' ? '正在保存…' : '与已保存设置一致')),
          ),
          h('p', { className: 'muse-mb-muted', style: { marginTop: '10px' } }, '安全提示：所有配置只写入 DSH home 下的本地设置文件（<DSH_HOME>/muse-mailbox/settings.json）；网页不会读取模型凭据、真实会话内容或任意文件。'),
        )
      }

      return {
        name: 'muse-dsh-mailbox',
        inject: ['slots'],
        apply: function (ctx) {
          ctx.effect(function () {
            var removeStyles = installStyles()
            var disposeSection = ctx.slots.inject('settings.section', function () {
              return ctx.slots.register({
                name: 'settings.section',
                id: 'muse-mailbox',
                order: 41,
                label: function () { return 'Muse 信箱' },
                inject: function () { return {} },
              }, MailboxSettings)
            })
            var disposeToasts = ctx.slots.inject('shell.overlay', function () {
              return ctx.slots.register({
                name: 'shell.overlay',
                id: 'muse-mailbox.arrival-toasts',
                order: 50,
              }, ArrivalToasts)
            })
            return function () {
              if (typeof disposeToasts === 'function') disposeToasts()
              if (typeof disposeSection === 'function') disposeSection()
              removeStyles()
            }
          })
        },
      }
    },
  })
})()
