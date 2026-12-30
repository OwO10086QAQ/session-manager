/**
 * Browser half of dsh-session-manager.
 *
 * Two user-owned surfaces share the host routes in access-api.js:
 * - the composer model menu: this main session's access level and grant sources;
 * - Settings → Session manager: a cross-runtime overview for the local user.
 *
 * None of this text is ever inserted into a model prompt. The model-facing
 * tools remain scoped by the host's AgentToolRegistry.
 */
window.__ModuleLoader__.load({
  id: 'dsh-session-manager',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const NS = 'dsh-session-manager'
    const ACCESS_PATH = '/session-manager/access'
    const OVERVIEW_PATH = '/session-manager/overview'
    const SETTINGS_PATH = '/session-manager/settings'
    const DEVICES_PATH = '/session-manager/devices'
    const CHANGE_EVENT = 'dsh-session-manager:access-changed'
    const PANE_KEY = 'session-manager-access'
    const SECTION_ID = 'dsh-session-manager'
    const LEVELS = ['none', 'contact', 'manage']
    const RANK = { none: 0, contact: 1, manage: 2 }
    // Shared across both menu surfaces and remounts. A reopened menu renders the
    // last known state immediately, while a cheap background GET keeps it fresh.
    const snapshotCache = new Map()
    const snapshotEpochs = new Map()
    let overviewCache = null
    let overviewEpoch = 0

    const zh = {
      'section': '会话管理',
      'menu.label': '会话管理',
      'menu.loading': '读取中…',
      'menu.error': '读取失败',
      'menu.openHint': '打开这个主会话的跨会话权限设置',
      'pane.title': '会话管理',
      'pane.intro': '选择这个主会话能对其他主会话做什么。所有主会话默认都是“无”；这里的选择不会打开或关闭智能体团队协作。',
      'pane.note': '只有用户能改档，也能收回任何来源的授权。管理档的会话可以转授，但不能修改自己，也不能超过自己的档位。',
      'levels.label': '这个主会话的跨会话权限',
      'level.none': '无',
      'level.contact': '联络',
      'level.manage': '管理',
      'level.none.desc': '两个跨会话工具都不可见。选它会收回这个会话涉及的全部来源授权。',
      'level.contact.desc': '可以用 session_task 请求其他主会话做事，并收到自动回执。',
      'level.manage.desc': '还能用 session_manage 查找、创建、停止、恢复、归档会话，并转授不超过自身档位的权限。',
      'selected': '当前生效',
      'status.effective.none': '当前生效：无',
      'status.effective.contact': '当前生效：联络',
      'status.effective.manage': '当前生效：管理',
      'status.user.none': '用户直接设置：无',
      'status.user.contact': '用户直接设置：联络',
      'status.user.manage': '用户直接设置：管理',
      'warning.higher': '仍有其他管理会话的转授，它的有效档位高于你的直接设置。',
      'warning.revokeOthers': '收回其他来源',
      'grants.title': '授权来源',
      'grants.empty': '目前没有任何来源给它授权。',
      'grant.sourceUser': '用户',
      'grant.sourceSession': '来源会话',
      'grant.unknownSource': '来源会话已不在列表中',
      'grant.created': '授予于',
      'grant.revoke': '收回',
      'grant.invalid': '已失效',
      'grant.valid': '有效',
      'busy': '保存中…',
      'saved': '已更新。',
      'noChange': '没有变化。',
      'loading': '正在读取…',
      'loadFailed': '读取授权信息失败',
      'actionFailed': '修改失败',
      'retry': '重试',
      'locked': '当前菜单已锁定，暂时不能修改。',
      'footnote': '收回后，该会话在后续模型步骤中不再拿到相应工具；已经派出的请求和子 Agent 不受影响。这里只管理跨会话权限，不会切换智能体团队协作。',
      'settings.title': '会话管理',
      'settings.description': '授权在各会话的模型菜单「会话管理」中设置。',
      'settings.note': 'DSH 与 Claude Code 的主会话共享同一份账本。这里只改授权，不会停止正在运行的工作，也不会切换智能体团队协作。',
      'settings.searchLabel': '搜索会话',
      'settings.searchPlaceholder': '按标题、会话 ID、工作区或路径搜索',
      'settings.runtime': '运行时',
      'settings.allRuntimes': '全部运行时',
      'settings.runtime.dsh': 'DSH',
      'settings.runtime.claude': 'Claude Code',
      'settings.level': '档位',
      'settings.allLevels': '全部档位',
      'settings.workspace': '工作区',
      'settings.allWorkspaces': '全部工作区',
      'settings.workspaceUnfiled': '未归属工作区',
      'settings.showArchived': '显示已归档',
      'settings.showing': '当前显示',
      'settings.total': '主会话总数',
      'settings.authorized': '已授权会话',
      'settings.untitled': '（无标题）',
      'settings.orphan': '找不到原始会话',
      'settings.online': '在线',
      'settings.savedState': '已保存',
      'settings.running': '正在工作',
      'settings.archived': '已归档',
      'settings.open': '设置授权',
      'settings.close': '收起',
      'settings.refresh': '刷新',
      'settings.none': '还没有已授权的会话。',
      'settings.loading': '正在读取…',
      'settings.loadFailed': '读取失败',
      'settings.generated': '列表生成于',
      'settings.selectLevel': '设为',
      'settings.createdPermission.title': '新建会话的默认权限',
      'settings.createdPermission.description': '管理者新建会话时的默认执行权限，也是显式请求的上限。',
      'settings.createdPermission.hint': '仅影响之后新建的会话。',
      'settings.devices.title': '跨设备（局域网）',
      'settings.devices.description': '同一局域网的两台电脑配对一次后，会话就能互相管理、互相发任务。配对只需做一次。',
      'settings.devices.this': '本机',
      'settings.devices.deviceId': '设备 ID',
      'settings.devices.online': '在线',
      'settings.devices.offline': '离线',
      'settings.devices.paired': '已配对设备',
      'settings.devices.none': '还没有已配对设备。',
      'settings.devices.generate': '生成配对码',
      'settings.devices.codeTitle': '把下面的配对码填到另一台设备',
      'settings.devices.codeHint': '5 分钟内有效，用一次就失效。',
      'settings.devices.codePlaceholder': '6 位配对码',
      'settings.devices.addressPlaceholder': '另一台设备的 IP:端口（可选）',
      'settings.devices.addressHint': '自动发现不到对方时，填对方的 IP:端口（例如 192.168.1.20:45869）。',
      'settings.devices.pair': '配对',
      'settings.devices.unpair': '解除配对',
      'settings.devices.pairedOk': '配对成功',
      'settings.devices.unpairedOk': '已解除配对',
      'settings.devices.unavailable': '设备服务未启动（可能被禁用）。',
      'settings.devices.loading': '正在读取设备…',
      'settings.devices.refresh': '刷新',
      'settings.devices.enterCode': '请输入另一台设备上显示的 6 位配对码。',
      'settings.devices.portLabel': '端口（可选）',
      'settings.devices.portPlaceholder': '默认 45869',
      'settings.devices.portSave': '保存端口',
      'settings.devices.portHint': '只在与其他程序端口冲突时修改；留空恢复默认。对方设备会自动发现新端口。',
      'settings.createdPermission.full': '完全权限',
      'settings.createdPermission.full.desc': 'DSH：完全访问，无需审批 · Claude Code：bypassPermissions，跳过权限确认',
      'settings.createdPermission.workspace': '工作区可写',
      'settings.createdPermission.workspace.desc': 'DSH：工作区可写 · Claude Code：acceptEdits，工作区内编辑免确认',
      'settings.createdPermission.readonly': '只读',
      'settings.createdPermission.readonly.desc': 'DSH：只读 · Claude Code：plan，仅规划',
      'settings.revoke': '解除授权',
    }

    const en = {
      'section': 'Session manager',
      'menu.label': 'Session access',
      'menu.loading': 'Loading…',
      'menu.error': 'Load failed',
      'menu.openHint': 'Open cross-session access controls for this main session',
      'pane.title': 'Session access',
      'pane.intro': 'Choose what this main session may do to other main sessions. Every main session starts at None; this does not turn Agent Team collaboration on or off.',
      'pane.note': 'Only the user can change levels or revoke any grant source. A manager session can delegate but cannot change itself or exceed its own level.',
      'levels.label': 'Cross-session access for this main session',
      'level.none': 'None',
      'level.contact': 'Contact',
      'level.manage': 'Manage',
      'level.none.desc': 'Hides both cross-session tools. Choosing None revokes every grant source for this session.',
      'level.contact.desc': 'Can ask other main sessions to do work with session_task and receive automatic receipts.',
      'level.manage.desc': 'Also gains session_manage: find, create, stop, resume and archive sessions, and delegate up to its own level.',
      'selected': 'Effective now',
      'status.effective.none': 'Effective: None',
      'status.effective.contact': 'Effective: Contact',
      'status.effective.manage': 'Effective: Manage',
      'status.user.none': 'Direct user setting: None',
      'status.user.contact': 'Direct user setting: Contact',
      'status.user.manage': 'Direct user setting: Manage',
      'warning.higher': 'Grants delegated by other manager sessions remain, so the effective level is above your direct setting.',
      'warning.revokeOthers': 'Revoke other sources',
      'grants.title': 'Grant sources',
      'grants.empty': 'No source currently grants this session access.',
      'grant.sourceUser': 'User',
      'grant.sourceSession': 'Source session',
      'grant.unknownSource': 'Source session is no longer listed',
      'grant.created': 'Granted',
      'grant.revoke': 'Revoke',
      'grant.invalid': 'Inactive',
      'grant.valid': 'Active',
      'busy': 'Saving…',
      'saved': 'Updated.',
      'noChange': 'No changes.',
      'loading': 'Loading…',
      'loadFailed': 'Could not load access information',
      'actionFailed': 'Change failed',
      'retry': 'Retry',
      'locked': 'This menu is locked and cannot be changed right now.',
      'footnote': 'After revocation this session stops receiving the relevant tools in later model steps; requests and subagents already dispatched are unaffected. This only manages cross-session access; it does not toggle Agent Team collaboration.',
      'settings.title': 'Session manager',
      'settings.description': 'Set access from the Session access menu inside each session.',
      'settings.note': 'DSH and Claude Code main sessions share one ledger. This only changes grants: it does not stop running work or toggle Agent Team collaboration.',
      'settings.searchLabel': 'Search sessions',
      'settings.searchPlaceholder': 'Search by title, session ID, workspace or path',
      'settings.runtime': 'Runtime',
      'settings.allRuntimes': 'All runtimes',
      'settings.runtime.dsh': 'DSH',
      'settings.runtime.claude': 'Claude Code',
      'settings.level': 'Level',
      'settings.allLevels': 'All levels',
      'settings.workspace': 'Workspace',
      'settings.allWorkspaces': 'All workspaces',
      'settings.workspaceUnfiled': 'No workspace',
      'settings.showArchived': 'Show archived',
      'settings.showing': 'Showing',
      'settings.total': 'Total main sessions',
      'settings.authorized': 'Authorized sessions',
      'settings.untitled': '(untitled)',
      'settings.orphan': 'Original session not found',
      'settings.online': 'Online',
      'settings.savedState': 'Saved',
      'settings.running': 'Working',
      'settings.archived': 'Archived',
      'settings.open': 'Set access',
      'settings.close': 'Collapse',
      'settings.refresh': 'Refresh',
      'settings.none': 'No authorized sessions yet.',
      'settings.loading': 'Loading…',
      'settings.loadFailed': 'Load failed',
      'settings.generated': 'List generated',
      'settings.selectLevel': 'Set to',
      'settings.createdPermission.title': 'Default permission for new sessions',
      'settings.createdPermission.description': 'Default execution permission for sessions a manager creates, and the ceiling for explicit requests.',
      'settings.createdPermission.hint': 'Applies only to sessions created afterwards.',
      'settings.devices.title': 'Cross-device (LAN)',
      'settings.devices.description': 'Pair two computers on the same LAN once, then their sessions can manage each other and send tasks across devices.',
      'settings.devices.this': 'This device',
      'settings.devices.deviceId': 'Device ID',
      'settings.devices.online': 'Online',
      'settings.devices.offline': 'Offline',
      'settings.devices.paired': 'Paired devices',
      'settings.devices.none': 'No paired devices yet.',
      'settings.devices.generate': 'Generate pairing code',
      'settings.devices.codeTitle': 'Enter this code on the other device',
      'settings.devices.codeHint': 'Valid for 5 minutes; single use.',
      'settings.devices.codePlaceholder': '6-digit code',
      'settings.devices.addressPlaceholder': 'Other device IP:port (optional)',
      'settings.devices.addressHint': 'If auto-discovery fails, enter the other device IP:port (e.g. 192.168.1.20:45869).',
      'settings.devices.pair': 'Pair',
      'settings.devices.unpair': 'Unpair',
      'settings.devices.pairedOk': 'Paired',
      'settings.devices.unpairedOk': 'Unpaired',
      'settings.devices.unavailable': 'Device service is not running (maybe disabled).',
      'settings.devices.loading': 'Loading devices…',
      'settings.devices.refresh': 'Refresh',
      'settings.devices.enterCode': 'Enter the 6-digit code shown on the other device.',
      'settings.devices.portLabel': 'Port (optional)',
      'settings.devices.portPlaceholder': 'Default 45869',
      'settings.devices.portSave': 'Save port',
      'settings.devices.portHint': 'Only change it if another program uses the port; leave empty for the default. Peers discover the new port automatically.',
      'settings.createdPermission.full': 'Full access',
      'settings.createdPermission.full.desc': 'DSH: Danger full access, no approvals · Claude Code: bypassPermissions, skip permission prompts',
      'settings.createdPermission.workspace': 'Workspace writable',
      'settings.createdPermission.workspace.desc': 'DSH: Workspace writable · Claude Code: acceptEdits, edits inside the workspace do not prompt',
      'settings.createdPermission.readonly': 'Read-only',
      'settings.createdPermission.readonly.desc': 'DSH: Read-only · Claude Code: plan, planning only',
      'settings.revoke': 'Revoke access',
    }

    let fallbackT = function (key) { return key }

    function errorMessage(error) {
      return error && error.message ? error.message : String(error)
    }

    function endpointOf(path) {
      const base = (typeof document !== 'undefined' && document.baseURI)
        || (typeof location !== 'undefined' ? location.href : 'http://localhost/')
      try { return new URL(path.replace(/^\//, ''), base).toString() } catch { return path }
    }

    async function requestJson(method, path, body) {
      const init = { method: method, credentials: 'same-origin', cache: 'no-store', headers: { accept: 'application/json' } }
      if (body !== undefined) {
        init.headers['content-type'] = 'application/json'
        init.body = JSON.stringify(body)
      }
      const response = await fetch(endpointOf(path), init)
      let payload = null
      const text = await response.text()
      try { payload = text ? JSON.parse(text) : null } catch {}
      if (!response.ok || !payload || payload.ok === false) {
        const detail = payload && payload.error && payload.error.message
        throw new Error(detail || ('HTTP ' + response.status))
      }
      return payload
    }

    function notifyAccessChanged(target) {
      try { window.dispatchEvent(new CustomEvent(CHANGE_EVENT, { detail: { target: target } })) } catch {}
    }

    function formatTime(value) {
      try { return new Date(value).toLocaleString() } catch { return String(value) }
    }

    function baseName(path) {
      const parts = String(path || '').split(/[\\/]+/).filter(Boolean)
      return parts.length ? parts[parts.length - 1] : String(path || '')
    }

    function useAccessSnapshot(sessionId, pollMs) {
      const target = 'dsh:' + sessionId
      const [state, setState] = React.useState(function () {
        const cached = snapshotCache.get(target) || null
        return { target: target, snapshot: cached, error: null, loading: !cached }
      })
      const [nonce, setNonce] = React.useState(0)
      React.useEffect(function () {
        let cancelled = false
        let inFlight = false
        const load = async function () {
          if (inFlight) return
          inFlight = true
          const epoch = snapshotEpochs.get(target) || 0
          try {
            const payload = await requestJson('GET', ACCESS_PATH + '?sessionId=' + encodeURIComponent(target))
            if (!cancelled && payload.snapshot && (snapshotEpochs.get(target) || 0) === epoch) {
              snapshotCache.set(target, payload.snapshot)
              setState({ target: target, snapshot: payload.snapshot, error: null, loading: false })
            }
          } catch (error) {
            if (!cancelled) setState(function (prev) {
              return {
                target: target,
                snapshot: prev.target === target ? prev.snapshot : (snapshotCache.get(target) || null),
                error: errorMessage(error), loading: false,
              }
            })
          } finally { inFlight = false }
        }
        void load()
        const timer = window.setInterval(function () { if (document.visibilityState !== 'hidden') void load() }, pollMs || 4000)
        const onChange = function (event) {
          const detail = event && event.detail
          if (detail && detail.target && detail.target !== target) return
          void load()
        }
        window.addEventListener(CHANGE_EVENT, onChange)
        return function () {
          cancelled = true
          window.clearInterval(timer)
          window.removeEventListener(CHANGE_EVENT, onChange)
        }
      }, [target, pollMs, nonce])
      const cached = snapshotCache.get(target) || null
      const visible = state.target === target
        ? state
        : { target: target, snapshot: cached, error: null, loading: !cached }
      return {
        state: visible,
        applySnapshot: function (snapshot) {
          if (!snapshot) return
          snapshotCache.set(target, snapshot)
          snapshotEpochs.set(target, (snapshotEpochs.get(target) || 0) + 1)
          setState({ target: target, snapshot: snapshot, error: null, loading: false })
        },
        reload: function () { setNonce(function (n) { return n + 1 }) },
      }
    }

    function useOverview(pollMs) {
      const [state, setState] = React.useState(function () {
        return { data: overviewCache, error: null, loading: !overviewCache }
      })
      const [nonce, setNonce] = React.useState(0)
      React.useEffect(function () {
        let cancelled = false
        let inFlight = false
        const load = async function () {
          if (inFlight) return
          inFlight = true
          const epoch = overviewEpoch
          try {
            const payload = await requestJson('GET', OVERVIEW_PATH)
            if (!cancelled && epoch === overviewEpoch) {
              overviewCache = payload
              setState({ data: payload, error: null, loading: false })
            }
          } catch (error) {
            if (!cancelled) setState(function (prev) { return { data: prev.data || overviewCache, error: errorMessage(error), loading: false } })
          } finally { inFlight = false }
        }
        void load()
        const timer = window.setInterval(function () { if (document.visibilityState !== 'hidden') void load() }, pollMs || 5000)
        window.addEventListener(CHANGE_EVENT, load)
        return function () {
          cancelled = true
          window.clearInterval(timer)
          window.removeEventListener(CHANGE_EVENT, load)
        }
      }, [pollMs, nonce])
      return {
        state: state,
        reload: function () { setNonce(function (n) { return n + 1 }) },
        applySettings: function (settings) {
          if (!overviewCache) return
          const data = Object.assign({}, overviewCache, { settings: settings })
          overviewEpoch += 1
          overviewCache = data
          setState({ data: data, error: null, loading: false })
        },
        applySnapshot: function (snapshot) {
          if (snapshot && snapshot.session_id) {
            snapshotCache.set(snapshot.session_id, snapshot)
            snapshotEpochs.set(snapshot.session_id, (snapshotEpochs.get(snapshot.session_id) || 0) + 1)
          }
          setState(function (prev) {
            const base = prev.data || overviewCache
            if (!base) return prev
            let sessions = base.sessions.map(function (session) {
              if (session.id !== snapshot.session_id) return session
              return Object.assign({}, session, {
                effective_level: snapshot.effective_level,
                user_level: snapshot.user_level,
                grants: snapshot.grants,
              })
            })
            if (snapshot.effective_level === 'none') sessions = sessions.filter(function (session) { return session.id !== snapshot.session_id })
            const data = Object.assign({}, base, { sessions: sessions })
            overviewEpoch += 1
            overviewCache = data
            return { data: data, error: null, loading: false }
          })
        },
      }
    }

    function AccessControls(props) {
      const t = props.t || fallbackT
      const snapshot = props.snapshot
      const busy = Boolean(props.busy)
      const disabled = busy || Boolean(props.locked)
      const effective = snapshot.effective_level || 'none'
      const userLevel = snapshot.user_level || 'none'
      const grants = Array.isArray(snapshot.grants) ? snapshot.grants : []
      const delegated = grants.filter(function (grant) { return grant.source_kind === 'session' && grant.valid })
      const higherDelegated = RANK[effective] > RANK[userLevel]
      const secondary = 'var(--dsw-alias-label-secondary, #8a8a8a)'
      const primary = 'var(--dsw-alias-label-primary, inherit)'
      const brand = 'var(--dsw-alias-brand-primary, #4c78ff)'
      const borderColor = 'var(--dsw-alias-border-l1, rgba(128,128,128,0.28))'
      const children = []

      children.push(h('div', { key: 'status', 'aria-live': 'polite', style: { display: 'flex', flexWrap: 'wrap', gap: '4px 14px', fontSize: 12, color: secondary } },
        h('span', null, t('status.effective.' + effective)),
        h('span', null, t('status.user.' + userLevel))
      ))

      children.push(h('div', { key: 'levels', role: 'radiogroup', 'aria-label': t('levels.label'), style: { display: 'flex', flexDirection: 'column', gap: 6 } },
        LEVELS.map(function (level) {
          const selected = effective === level
          const style = {
            display: 'flex', flexDirection: 'column', gap: 3, width: '100%',
            padding: '8px 10px', borderRadius: 8, border: '1px solid ' + (selected ? brand : borderColor),
            background: selected ? 'var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.12))' : 'transparent',
            color: primary, font: 'inherit', textAlign: 'left', cursor: disabled ? 'not-allowed' : 'pointer',
            opacity: disabled ? 0.55 : 1,
          }
          return h('button', {
            key: level, type: 'button', role: 'radio', 'aria-checked': selected, disabled: disabled,
            onClick: function () { if (props.onSetLevel) props.onSetLevel(level) },
            style: style,
          },
            h('span', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, width: '100%' } },
              h('span', { style: { fontSize: 13, fontWeight: 600 } }, t('level.' + level)),
              selected ? h('span', { style: { fontSize: 11, color: brand } }, t('selected')) : null
            ),
            h('span', { style: { fontSize: 12, lineHeight: '18px', color: secondary } }, t('level.' + level + '.desc'))
          )
        })
      ))

      if (higherDelegated) {
        children.push(h('div', {
          key: 'warning', role: 'status',
          style: { padding: '7px 9px', borderRadius: 7, border: '1px solid var(--dsw-alias-state-warning-primary, rgba(190,140,20,0.5))', color: primary, fontSize: 12, lineHeight: '18px' },
        }, t('warning.higher')))
      }

      const grantsChildren = []
      grantsChildren.push(h('div', { key: 'heading', style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 } },
        h('span', { style: { fontSize: 12, fontWeight: 600, color: primary } }, t('grants.title') + ' (' + grants.length + ')'),
        delegated.length > 0 ? h('button', {
          type: 'button', disabled: disabled,
          onClick: function () { if (props.onRevokeOthers) props.onRevokeOthers() },
          style: { border: '1px solid ' + borderColor, borderRadius: 6, background: 'transparent', color: primary, font: 'inherit', fontSize: 11, padding: '3px 7px', cursor: disabled ? 'not-allowed' : 'pointer', opacity: disabled ? 0.55 : 1 },
        }, t('warning.revokeOthers')) : null
      ))
      if (grants.length === 0) {
        grantsChildren.push(h('p', { key: 'empty', style: { margin: 0, fontSize: 12, color: secondary } }, t('grants.empty')))
      } else {
        grantsChildren.push(h('div', { key: 'rows', style: { display: 'flex', flexDirection: 'column', gap: 6 } },
          grants.map(function (grant) {
            const valid = grant.valid !== false
            const sourceName = grant.source_kind === 'user' ? t('grant.sourceUser') : (grant.source_title || t('grant.unknownSource'))
            const rows = []
            rows.push(h('div', { key: 'line1', style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, fontSize: 12 } },
              h('span', { style: { fontWeight: 600, color: primary } }, sourceName),
              h('span', { style: { fontSize: 11, padding: '1px 5px', borderRadius: 4, border: '1px solid ' + borderColor, color: secondary } }, t('level.' + grant.level || grant.level)),
              h('span', { style: { fontSize: 11, color: valid ? secondary : 'var(--dsw-alias-state-error-primary, #cc5555)' } }, valid ? t('grant.valid') : t('grant.invalid'))
            ))
            if (grant.source_kind !== 'user') {
              rows.push(h('div', { key: 'line2', style: { fontSize: 11, color: secondary, overflowWrap: 'anywhere' } },
                t('grant.sourceSession') + ': ' + (grant.source_id || grant.source_session || '')
              ))
            }
            rows.push(h('div', { key: 'line3', style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 6, fontSize: 11, color: secondary } },
              h('span', null, t('grant.created') + ' ' + formatTime(grant.created_at)),
              h('button', {
                type: 'button', disabled: disabled,
                onClick: function () { if (props.onRevokeGrant) props.onRevokeGrant(grant.id) },
                style: { border: '1px solid ' + borderColor, borderRadius: 6, background: 'transparent', color: primary, font: 'inherit', fontSize: 11, padding: '3px 7px', cursor: disabled ? 'not-allowed' : 'pointer', opacity: disabled ? 0.55 : 1 },
              }, t('grant.revoke'))
            ))
            return h('div', { key: grant.id, style: { padding: '7px 9px', borderRadius: 7, border: '1px solid ' + borderColor, display: 'flex', flexDirection: 'column', gap: 4 } }, rows)
          })
        ))
      }
      children.push(h('div', { key: 'grants', style: { display: 'flex', flexDirection: 'column', gap: 6 } }, grantsChildren))

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } }, children)
    }

    function AccessPaneContent(props) {
      const t = props.t || fallbackT
      const target = 'dsh:' + props.sessionId
      const access = useAccessSnapshot(props.sessionId, 4000)
      const [busy, setBusy] = React.useState(false)
      const [actionError, setActionError] = React.useState('')
      const [notice, setNotice] = React.useState('')
      const rootRef = React.useRef(null)
      React.useEffect(function () {
        const node = rootRef.current
        if (!node || typeof node.focus !== 'function') return
        try { node.focus({ preventScroll: true }) } catch { node.focus() }
      }, [])

      const change = async function (body) {
        if (busy) return
        setBusy(true)
        setActionError('')
        setNotice('')
        try {
          const payload = await requestJson('POST', ACCESS_PATH, body)
          if (payload && payload.snapshot) access.applySnapshot(payload.snapshot)
          setNotice(t(payload && payload.changed === false ? 'noChange' : 'saved'))
          notifyAccessChanged(target)
        } catch (error) {
          const message = errorMessage(error)
          setActionError(t('actionFailed') + ': ' + message)
          if (typeof props.reportFailure === 'function') props.reportFailure(t('actionFailed') + ': ' + message)
        } finally { setBusy(false) }
      }

      const snapshot = access.state.snapshot
      const children = []
      children.push(h('p', { key: 'intro', style: { margin: 0, fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-label-secondary, #8a8a8a)' } }, t('pane.intro')))
      if (props.locked) children.push(h('p', { key: 'locked', style: { margin: 0, fontSize: 12, color: 'var(--dsw-alias-label-secondary, #8a8a8a)' } }, t('locked')))
      if (access.state.error) {
        children.push(h('div', { key: 'loadError', role: 'alert', style: { padding: '7px 9px', borderRadius: 7, border: '1px solid var(--dsw-alias-state-error-primary, rgba(200,80,80,0.5))', fontSize: 12, lineHeight: '18px' } },
          h('span', null, t('loadFailed') + ': ' + access.state.error),
          !snapshot ? h('button', { type: 'button', onClick: access.reload, style: { marginLeft: 8, font: 'inherit', fontSize: 12 } }, t('retry')) : null
        ))
      }
      if (!snapshot) {
        if (!access.state.error) children.push(h('p', { key: 'loading', style: { margin: 0, fontSize: 12, color: 'var(--dsw-alias-label-secondary, #8a8a8a)' } }, t('loading')))
      } else {
        children.push(h(AccessControls, {
          key: 'controls', t: t, snapshot: snapshot, busy: busy, locked: props.locked,
          onSetLevel: function (level) { void change({ op: 'set_level', target: target, level: level }) },
          onRevokeGrant: function (grantId) { void change({ op: 'revoke_grant', grant_id: grantId }) },
          onRevokeOthers: function () { void change({ op: 'revoke_other_sources', target: target }) },
        }))
      }
      if (actionError || notice) {
        children.push(h('div', { key: 'feedback', role: 'status', 'aria-live': 'polite', style: { fontSize: 12, lineHeight: '18px', color: actionError ? 'var(--dsw-alias-state-error-primary, #cc5555)' : 'var(--dsw-alias-label-secondary, #8a8a8a)' } }, actionError || notice))
      }
      if (busy) children.push(h('div', { key: 'busy', role: 'status', 'aria-live': 'polite', style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary, #8a8a8a)' } }, t('busy')))
      children.push(h('p', { key: 'note', style: { margin: 0, fontSize: 11, lineHeight: '17px', color: 'var(--dsw-alias-label-secondary, #8a8a8a)' } }, t('footnote')))
      return h('div', { ref: rootRef, tabIndex: -1, style: { display: 'flex', flexDirection: 'column', gap: 10, padding: '2px', outline: 'none' } }, children)
    }

    function SessionAccessPane(props) {
      const addressedChild = props.useSession(function (snapshot) { return snapshot.subagent != null })
      const listedChild = props.useSessions(function (state) {
        const row = state && state.byId ? state.byId[props.sessionId] : undefined
        return Boolean(row && row.origin === 'subagent')
      })
      if (addressedChild || listedChild) return null
      return h(AccessPaneContent, props)
    }

    function SessionAccessSummaryRoot(props) {
      const t = props.t || fallbackT
      const access = useAccessSnapshot(props.sessionId, 4000)
      const snapshot = access.state.snapshot
      const stateLabel = snapshot ? t('level.' + snapshot.effective_level) : (access.state.error ? t('menu.error') : t('menu.loading'))
      return h('button', {
        type: 'button', role: 'menuitem', 'data-model-menu-pane': PANE_KEY,
        disabled: Boolean(props.locked), onClick: function () { props.openPane({ key: PANE_KEY, title: t('pane.title') }) },
        title: access.state.error || t('menu.openHint'),
        'aria-label': t('menu.label') + ': ' + stateLabel,
        style: {
          display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6,
          width: '100%', minHeight: 34, padding: '0 8px', border: 0, borderRadius: 6,
          background: 'transparent', color: 'var(--dsw-alias-label-primary, inherit)', font: 'inherit',
          fontSize: 13, lineHeight: '20px', textAlign: 'left', cursor: props.locked ? 'default' : 'pointer',
          opacity: props.locked ? 0.5 : 1,
        },
      },
        h('span', null, t('menu.label')),
        h('span', { style: { display: 'flex', alignItems: 'center', gap: 6, color: 'var(--dsw-alias-label-secondary, #8a8a8a)', whiteSpace: 'nowrap' } },
          h('span', null, stateLabel),
          h('span', { 'aria-hidden': true }, '›')
        )
      )
    }

    function SessionAccessSummary(props) {
      const addressedChild = props.useSession(function (snapshot) { return snapshot.subagent != null })
      const listedChild = props.useSessions(function (state) {
        const row = state && state.byId ? state.byId[props.sessionId] : undefined
        return Boolean(row && row.origin === 'subagent')
      })
      if (addressedChild || listedChild) return null
      return h(SessionAccessSummaryRoot, props)
    }

    function SettingsIcon() {
      return h('svg', {
        viewBox: '0 0 24 24', width: 18, height: 18, fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
      },
        h('path', { d: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2' }),
        h('circle', { cx: 9, cy: 7, r: 4 }),
        h('path', { d: 'M22 21v-2a4 4 0 0 0-3-3.87' }),
        h('path', { d: 'M16 3.13a4 4 0 0 1 0 7.75' })
      )
    }

    function SessionCard(props) {
      const t = props.t || fallbackT
      const session = props.session
      const level = session.effective_level || 'none'
      const secondary = 'var(--dsw-alias-label-secondary, #8a8a8a)'
      const primary = 'var(--dsw-alias-label-primary, inherit)'
      const border = '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.28))'
      const badge = function (text, strong) {
        return h('span', { style: { fontSize: 11, padding: '1px 6px', borderRadius: 999, border: '1px solid ' + border, color: strong ? primary : secondary, whiteSpace: 'nowrap' } }, text)
      }
      const statuses = []
      if (session.running) statuses.push(t('settings.running'))
      else if (session.live) statuses.push(t('settings.online'))
      else statuses.push(t('settings.savedState'))
      if (session.archived) statuses.push(t('settings.archived'))
      if (session.orphan) statuses.push(t('settings.orphan'))
      const snapshot = {
        effective_level: level, user_level: session.user_level || 'none', grants: session.grants || [],
      }
      const details = []
      details.push(h(AccessControls, {
        key: 'controls', t: t, snapshot: snapshot, busy: props.busy, locked: false,
        onSetLevel: function (next) { props.onChange({ op: 'set_level', target: session.id, level: next }, session.id) },
        onRevokeGrant: function (grantId) { props.onChange({ op: 'revoke_grant', grant_id: grantId }, session.id) },
        onRevokeOthers: function () { props.onChange({ op: 'revoke_other_sources', target: session.id }, session.id) },
      }))
      if (props.error) details.push(h('div', { key: 'error', role: 'alert', style: { fontSize: 12, color: 'var(--dsw-alias-state-error-primary, #cc5555)' } }, props.error))
      if (props.notice) details.push(h('div', { key: 'notice', role: 'status', 'aria-live': 'polite', style: { fontSize: 12, color: secondary } }, props.notice))
      details.push(h('p', { key: 'footnote', style: { margin: 0, fontSize: 11, lineHeight: '17px', color: secondary } }, t('footnote')))

      return h('div', { 'data-session-id': session.id, style: { display: 'flex', flexDirection: 'column', gap: 8, padding: 12, border: border, borderRadius: 10 } },
        h('div', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 } },
          badge(session.runtime === 'claude' ? t('settings.runtime.claude') : t('settings.runtime.dsh'), false),
          h('span', { style: { fontSize: 14, fontWeight: 600, color: primary, overflowWrap: 'anywhere' } }, session.title || t('settings.untitled')),
          badge(t('level.' + level), level !== 'none'),
          statuses.map(function (text) { return badge(text, false) })
        ),
        h('div', { style: { fontSize: 12, color: secondary, overflowWrap: 'anywhere' } }, session.cwd || session.workspace_path || session.id),
        h('div', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 } },
          h('code', { style: { fontSize: 11, color: secondary, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '100%', flex: '1 1 220px' }, title: session.id }, session.id),
          h('button', {
            type: 'button', disabled: props.busy, onClick: props.onToggle,
            style: { border: '1px solid ' + border, borderRadius: 6, background: 'transparent', color: primary, font: 'inherit', fontSize: 12, padding: '4px 8px', cursor: props.busy ? 'not-allowed' : 'pointer' },
          }, props.expanded ? t('settings.close') : t('settings.open'))
        ),
        props.expanded ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8, paddingTop: 10, borderTop: border } }, details) : null
      )
    }

    function SettingsPage(props) {
      const t = props.t || fallbackT
      const overview = useOverview(5000)
      const [busy, setBusy] = React.useState(false)
      const [feedback, setFeedback] = React.useState(null)
      const [settingBusy, setSettingBusy] = React.useState(false)
      const [settingFeedback, setSettingFeedback] = React.useState(null)
      const [devices, setDevices] = React.useState(null)
      const [devicesError, setDevicesError] = React.useState(null)
      const [devicesBusy, setDevicesBusy] = React.useState(false)
      const [devicesNotice, setDevicesNotice] = React.useState(null)
      const [pairCode, setPairCode] = React.useState('')
      const [pairAddress, setPairAddress] = React.useState('')
      const [codeBox, setCodeBox] = React.useState(null)
      const [portInput, setPortInput] = React.useState(null)
      const sessions = overview.state.data ? overview.state.data.sessions.filter(function (session) { return session.effective_level !== 'none' }) : []
      const createdPermission = (overview.state.data && overview.state.data.settings && overview.state.data.settings.createdSessionPermission) || 'full'
      const secondary = 'var(--dsw-alias-label-secondary, #8a8a8a)'
      const primary = 'var(--dsw-alias-label-primary, inherit)'
      const border = '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.28))'
      const brand = 'var(--dsw-alias-brand-primary, #4c78ff)'
      const inputStyle = { border: border, borderRadius: 6, background: 'transparent', color: primary, font: 'inherit', fontSize: 13, padding: '6px 8px', minWidth: 0, boxSizing: 'border-box' }
      const smallButton = { border: border, borderRadius: 6, background: 'transparent', color: primary, font: 'inherit', fontSize: 12, padding: '5px 9px', cursor: 'pointer', whiteSpace: 'nowrap' }
      const primaryButton = { border: '1px solid ' + brand, borderRadius: 6, background: 'transparent', color: primary, font: 'inherit', fontSize: 12, padding: '5px 10px', cursor: 'pointer', whiteSpace: 'nowrap' }

      React.useEffect(function () {
        let alive = true
        const load = function () {
          requestJson('GET', DEVICES_PATH).then(function (payload) { if (alive) { setDevices(payload); setDevicesError(null) } })
            .catch(function (error) { if (alive) setDevicesError(errorMessage(error)) })
        }
        load()
        const timer = setInterval(load, 5000)
        return function () { alive = false; clearInterval(timer) }
      }, [])

      const generateCode = async function () {
        if (devicesBusy) return
        setDevicesBusy(true); setDevicesError(null); setDevicesNotice(null)
        try {
          const payload = await requestJson('POST', DEVICES_PATH, { op: 'generate_code' })
          if (payload.pairing && payload.pairing.code) setCodeBox(payload.pairing)
          setDevices(payload)
        } catch (error) { setDevicesError(t('actionFailed') + ': ' + errorMessage(error)) }
        finally { setDevicesBusy(false) }
      }

      const pairDevice = async function () {
        if (devicesBusy) return
        const code = String(pairCode || '').trim()
        if (!/^\d{6}$/.test(code)) { setDevicesError(t('settings.devices.enterCode')); return }
        setDevicesBusy(true); setDevicesError(null); setDevicesNotice(null); setCodeBox(null)
        try {
          const payload = await requestJson('POST', DEVICES_PATH, { op: 'pair', code: code, address: String(pairAddress || '').trim() || undefined })
          setDevices(payload); setPairCode(''); setPairAddress('')
          setDevicesNotice(t('settings.devices.pairedOk') + (payload.message ? '：' + payload.message : ''))
        } catch (error) { setDevicesError(t('actionFailed') + ': ' + errorMessage(error)) }
        finally { setDevicesBusy(false) }
      }

      const savePort = async function () {
        if (devicesBusy) return
        const raw = portInput === null ? '' : String(portInput).trim()
        if (raw && !/^\d{4,5}$/.test(raw)) { setDevicesError(t('settings.devices.portLabel') + '：端口必须是 1024–65535 的整数，或留空恢复默认。'); return }
        setDevicesBusy(true); setDevicesError(null); setDevicesNotice(null)
        try {
          const payload = await requestJson('POST', DEVICES_PATH, { op: 'set_port', port: raw === '' ? null : Number(raw) })
          setDevices(payload); setPortInput(null)
          setDevicesNotice(payload.message || t('settings.devices.portSave'))
        } catch (error) { setDevicesError(t('actionFailed') + ': ' + errorMessage(error)) }
        finally { setDevicesBusy(false) }
      }

      const unpairDevice = async function (to) {
        if (devicesBusy) return
        setDevicesBusy(true); setDevicesError(null); setDevicesNotice(null)
        try {
          const payload = await requestJson('POST', DEVICES_PATH, { op: 'unpair', to: to })
          setDevices(payload); setDevicesNotice(t('settings.devices.unpairedOk'))
        } catch (error) { setDevicesError(t('actionFailed') + ': ' + errorMessage(error)) }
        finally { setDevicesBusy(false) }
      }

      const revoke = async function (target) {
        if (busy) return
        setBusy(true)
        setFeedback(null)
        try {
          const payload = await requestJson('POST', ACCESS_PATH, { op: 'set_level', target: target, level: 'none' })
          if (payload && payload.snapshot) overview.applySnapshot(payload.snapshot)
          notifyAccessChanged(target)
          overview.reload()
        } catch (error) {
          setFeedback(t('actionFailed') + ': ' + errorMessage(error))
        } finally { setBusy(false) }
      }

      const changeCreatedPermission = async function (next) {
        if (settingBusy || next === createdPermission) return
        setSettingBusy(true)
        setSettingFeedback(null)
        try {
          const payload = await requestJson('POST', SETTINGS_PATH, { created_session_permission: next })
          if (payload && payload.settings) overview.applySettings(payload.settings)
          setSettingFeedback({ notice: t(payload && payload.changed === false ? 'noChange' : 'saved') })
        } catch (error) {
          setSettingFeedback({ error: t('actionFailed') + ': ' + errorMessage(error) })
        } finally { setSettingBusy(false) }
      }

      const rootChildren = []
      rootChildren.push(h('div', { key: 'top', style: { display: 'flex', flexWrap: 'wrap', alignItems: 'flex-start', justifyContent: 'space-between', gap: 8 } },
        h('div', { style: { minWidth: 220, flex: '1 1 280px' } },
          h('h2', { style: { margin: '0 0 6px', fontSize: 18, fontWeight: 600, color: primary } }, t('settings.title')),
          h('p', { style: { margin: 0, fontSize: 13, lineHeight: '20px', color: secondary } }, t('settings.description'))
        ),
        h('button', { type: 'button', onClick: overview.reload, style: { border: border, borderRadius: 6, background: 'transparent', color: primary, font: 'inherit', fontSize: 12, padding: '5px 9px', cursor: 'pointer', whiteSpace: 'nowrap' } }, t('settings.refresh'))
      ))
      if (overview.state.error) rootChildren.push(h('div', { key: 'loadError', role: 'alert', style: { fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-state-error-primary, #cc5555)' } }, t('settings.loadFailed') + ': ' + overview.state.error))
      if (feedback) rootChildren.push(h('div', { key: 'actionError', role: 'alert', style: { fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-state-error-primary, #cc5555)' } }, feedback))
      if (!overview.state.data) {
        if (!overview.state.error) rootChildren.push(h('p', { key: 'loading', style: { margin: 0, fontSize: 13, color: secondary } }, t('settings.loading')))
      } else {
        rootChildren.push(h('section', { key: 'authorized', 'aria-label': t('settings.authorized'), style: { display: 'flex', flexDirection: 'column', gap: 8 } },
          h('div', { style: { display: 'flex', alignItems: 'baseline', gap: 8 } },
            h('h3', { style: { margin: 0, fontSize: 14, fontWeight: 600, color: primary } }, t('settings.authorized')),
            h('span', { style: { fontSize: 12, color: secondary } }, String(sessions.length))
          ),
          sessions.length === 0 ? h('p', { style: { margin: 0, fontSize: 13, color: secondary } }, t('settings.none')) : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
            sessions.map(function (session) {
              const level = session.effective_level
              return h('div', { key: session.id, 'data-authorized-session': session.id, style: { display: 'flex', alignItems: 'center', gap: 10, padding: '8px 10px', border: border, borderRadius: 8 } },
                h('span', { 'aria-hidden': true, style: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 24, height: 24, flex: '0 0 24px', borderRadius: 6, background: level === 'manage' ? brand : '#2f9d7a', color: '#fff', fontWeight: 700, fontSize: 12 } }, level === 'manage' ? '管' : '联'),
                h('div', { style: { minWidth: 0, flex: '1 1 auto' } },
                  h('div', { title: session.id, style: { fontSize: 13, fontWeight: 600, color: primary, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, session.title || t('settings.untitled')),
                  h('div', { style: { marginTop: 2, fontSize: 11, color: secondary } }, t('settings.runtime.' + (session.runtime === 'claude' ? 'claude' : 'dsh')) + ' · ' + t('level.' + level) + (session.orphan ? ' · ' + t('settings.orphan') : ''))
                ),
                h('button', { type: 'button', disabled: busy, onClick: function () { void revoke(session.id) }, style: { border: border, borderRadius: 6, background: 'transparent', color: primary, font: 'inherit', fontSize: 12, padding: '5px 9px', cursor: busy ? 'not-allowed' : 'pointer', whiteSpace: 'nowrap', opacity: busy ? 0.55 : 1 } }, t('settings.revoke'))
              )
            })
          )
        ))
        rootChildren.push(h('section', { key: 'createdPermission', 'aria-label': t('settings.createdPermission.title'), style: { display: 'flex', flexDirection: 'column', gap: 8, padding: 12, border: border, borderRadius: 10 } },
          h('h3', { style: { margin: 0, fontSize: 14, fontWeight: 600, color: primary } }, t('settings.createdPermission.title')),
          h('p', { style: { margin: 0, fontSize: 12, lineHeight: '18px', color: secondary } }, t('settings.createdPermission.description')),
          h('div', { role: 'radiogroup', 'aria-label': t('settings.createdPermission.title'), style: { display: 'flex', flexWrap: 'wrap', gap: 8 } },
            ['full', 'workspace', 'readonly'].map(function (option) {
              const selected = createdPermission === option
              return h('button', {
                key: option, type: 'button', role: 'radio', 'aria-checked': selected, disabled: settingBusy, 'data-created-permission': option,
                onClick: function () { void changeCreatedPermission(option) },
                style: { padding: '6px 10px', borderRadius: 7, border: '1px solid ' + (selected ? brand : 'var(--dsw-alias-border-l1, rgba(128,128,128,0.28))'), background: selected ? 'var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.12))' : 'transparent', color: primary, font: 'inherit', fontSize: 13, cursor: settingBusy ? 'not-allowed' : 'pointer', opacity: settingBusy ? 0.55 : 1 }
              }, t('settings.createdPermission.' + option))
            })
          ),
          settingBusy ? h('div', { role: 'status', 'aria-live': 'polite', style: { fontSize: 12, color: secondary } }, t('busy')) : null,
          settingFeedback && settingFeedback.error ? h('div', { role: 'alert', style: { fontSize: 12, color: 'var(--dsw-alias-state-error-primary, #cc5555)' } }, settingFeedback.error) : null,
          settingFeedback && settingFeedback.notice ? h('div', { role: 'status', 'aria-live': 'polite', style: { fontSize: 12, color: secondary } }, settingFeedback.notice) : null,
          h('p', { style: { margin: 0, fontSize: 11, lineHeight: '17px', color: secondary } }, t('settings.createdPermission.hint'))
        ))
        rootChildren.push(h('section', { key: 'devices', 'aria-label': t('settings.devices.title'), style: { display: 'flex', flexDirection: 'column', gap: 8, padding: 12, border: border, borderRadius: 10 } },
          h('div', { style: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8 } },
            h('h3', { style: { margin: 0, fontSize: 14, fontWeight: 600, color: primary } }, t('settings.devices.title')),
            h('button', { type: 'button', style: smallButton, onClick: function () { requestJson('GET', DEVICES_PATH).then(function (payload) { setDevices(payload); setDevicesError(null) }).catch(function (error) { setDevicesError(errorMessage(error)) }) } }, t('settings.devices.refresh'))
          ),
          h('p', { style: { margin: 0, fontSize: 12, lineHeight: '18px', color: secondary } }, t('settings.devices.description')),
          devicesError ? h('div', { role: 'alert', style: { fontSize: 12, color: 'var(--dsw-alias-state-error-primary, #cc5555)' } }, devicesError) : null,
          !devices ? h('p', { style: { margin: 0, fontSize: 12, color: secondary } }, t('settings.devices.loading')) : (devices.available === false
            ? h('p', { style: { margin: 0, fontSize: 12, color: secondary } }, t('settings.devices.unavailable'))
            : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
                h('div', { style: { fontSize: 12, lineHeight: '18px', color: secondary, overflowWrap: 'anywhere' } }, t('settings.devices.this') + '：' + ((devices.this_device && devices.this_device.name) || '—') + ' · ' + t('settings.devices.deviceId') + ' ' + ((devices.this_device && devices.this_device.deviceId) || '—')),
                h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' } },
                  h('button', { type: 'button', disabled: devicesBusy, onClick: function () { void generateCode() }, style: primaryButton }, t('settings.devices.generate')),
                  h('input', { type: 'text', inputMode: 'numeric', maxLength: 6, value: pairCode, placeholder: t('settings.devices.codePlaceholder'), 'aria-label': t('settings.devices.codePlaceholder'), onChange: function (e) { setPairCode(e.target.value) }, style: Object.assign({}, inputStyle, { width: 140 }) }),
                  h('button', { type: 'button', disabled: devicesBusy, onClick: function () { void pairDevice() }, style: primaryButton }, t('settings.devices.pair'))
                ),
                h('input', { type: 'text', value: pairAddress, placeholder: t('settings.devices.addressPlaceholder'), 'aria-label': t('settings.devices.addressPlaceholder'), onChange: function (e) { setPairAddress(e.target.value) }, style: Object.assign({}, inputStyle, { width: '100%' }) }),
                h('p', { style: { margin: 0, fontSize: 11, lineHeight: '17px', color: secondary } }, t('settings.devices.addressHint')),
                (codeBox && devices.pairing) ? h('div', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 12, padding: '10px 12px', border: '1px solid ' + brand, borderRadius: 8 } },
                  h('div', null,
                    h('div', { style: { fontSize: 12, color: secondary } }, t('settings.devices.codeTitle')),
                    h('div', { style: { fontFamily: 'ui-monospace, Menlo, monospace', fontSize: 28, fontWeight: 700, letterSpacing: 6, color: primary, lineHeight: '36px' } }, codeBox.code)
                  ),
                  h('span', { style: { fontSize: 11, color: secondary, flex: '1 1 120px' } }, t('settings.devices.codeHint'))
                ) : null,
                h('div', { style: { fontSize: 12, fontWeight: 600, color: primary } }, t('settings.devices.paired') + '（' + (Array.isArray(devices.devices) ? devices.devices.length : 0) + '）'),
                (!devices.devices || !devices.devices.length) ? h('p', { style: { margin: 0, fontSize: 12, color: secondary } }, t('settings.devices.none')) : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
                  devices.devices.map(function (d) {
                    return h('div', { key: d.id, style: { display: 'flex', alignItems: 'center', gap: 10, padding: '8px 10px', border: border, borderRadius: 8 } },
                      h('span', { 'aria-hidden': true, style: { width: 8, height: 8, borderRadius: 999, background: d.online ? '#2f9d7a' : 'var(--dsw-alias-label-secondary, #999)', flex: '0 0 8px' } }),
                      h('div', { style: { minWidth: 0, flex: '1 1 auto' } },
                        h('div', { style: { fontSize: 13, fontWeight: 600, color: primary, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, d.name || d.id),
                        h('div', { style: { marginTop: 2, fontSize: 11, color: secondary, overflowWrap: 'anywhere' } }, (d.online ? t('settings.devices.online') : t('settings.devices.offline')) + ' · ' + d.id + (d.address ? ' · ' + d.address : ''))
                      ),
                      h('button', { type: 'button', disabled: devicesBusy, onClick: function () { void unpairDevice(d.id) }, style: smallButton }, t('settings.devices.unpair'))
                    )
                  })
                ),
                h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', paddingTop: 10, borderTop: border } },
                  h('span', { style: { fontSize: 12, color: secondary } }, t('settings.devices.portLabel')),
                  h('input', { type: 'text', inputMode: 'numeric', value: portInput !== null ? portInput : String((devices.this_device && devices.this_device.httpPort) || ''), placeholder: t('settings.devices.portPlaceholder'), 'aria-label': t('settings.devices.portLabel'), onChange: function (e) { setPortInput(e.target.value) }, style: Object.assign({}, inputStyle, { width: 110 }) }),
                  h('button', { type: 'button', disabled: devicesBusy, onClick: function () { void savePort() }, style: smallButton }, t('settings.devices.portSave'))
                ),
                h('p', { style: { margin: 0, fontSize: 11, lineHeight: '17px', color: secondary } }, t('settings.devices.portHint')),
                devicesNotice ? h('div', { role: 'status', 'aria-live': 'polite', style: { fontSize: 12, color: secondary } }, devicesNotice) : null
              )
          )
        ))
      }
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 16, maxWidth: 760, color: primary } }, rootChildren)
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(function () { return ctx.locale.register(NS, { zh: zh, en: en }) }, 'dsh-session-manager: locale')
        fallbackT = ctx.locale.bind(NS)
        const translate = function () { return ctx.locale.bind(NS) }

        ctx.slots.inject('conversation.input.model.options', function () {
          return ctx.slots.register({ name: 'conversation.input.model.options', id: PANE_KEY, locale: NS }, SessionAccessSummary)
        })
        ctx.slots.inject('conversation.input.model.pane', function () {
          return ctx.slots.register({ name: 'conversation.input.model.pane', key: PANE_KEY, locale: NS }, SessionAccessPane)
        })
        ctx.slots.inject('settings.section.icon', function () {
          return ctx.slots.register({ name: 'settings.section.icon', id: SECTION_ID }, SettingsIcon)
        })
        ctx.slots.inject('settings.section', function () {
          let dispose = undefined
          const mount = function () {
            return ctx.slots.register({
              name: 'settings.section', id: SECTION_ID, order: 700,
              label: translate()('section'), locale: NS,
            }, SettingsPage)
          }
          dispose = mount()
          const off = typeof ctx.locale.subscribe === 'function'
            ? ctx.locale.subscribe(function () {
              if (dispose !== undefined) dispose()
              dispose = mount()
            })
            : function () {}
          return function () {
            off()
            if (dispose !== undefined) dispose()
          }
        })
      },
    }
  },
})
