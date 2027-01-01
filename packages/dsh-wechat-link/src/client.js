window.__ModuleLoader__.load({
  id: 'dsh-wechat-link',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const NS = 'dsh-wechat-link'
    const SECTION_ID = 'dsh-wechat-link'
    const BASE = '/wechat-link'

    async function api(path, body) {
      const init = body === undefined ? { credentials: 'same-origin' } : { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
      const res = await fetch(BASE + path, init)
      let value = null
      try { value = await res.json() } catch {}
      if (!res.ok || !value?.ok) throw new Error(value?.error || ('请求失败（' + res.status + '）'))
      return value.state
    }

    function label(level) { return level === 'manage' ? '管理' : level === 'contact' ? '联络' : '无' }
    function runtimeLabel(runtime) { return runtime === 'claude' ? 'Claude Code' : 'DSH' }
    function workspaceLabel(target) {
      if (!target) return ''
      return target.workspaceId ? ((target.workspace || target.title || '工作区') + ' · ' + target.cwd) : ('未分组 · ' + (target.cwd || ''))
    }

    function WechatIcon() {
      return h('svg', { viewBox: '0 0 24 24', width: 20, height: 20, fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('path', { d: 'M21 11.5c0 4.1-3.9 7.5-8.8 7.5-1 0-2-.2-2.9-.5L5 20l1.2-3.6C4.2 15.1 3 13.4 3 11.5 3 7.4 6.9 4 11.8 4S21 7.4 21 11.5Z' }),
        h('path', { d: 'M8.3 10.2h.01M12.2 10.2h.01M16.1 10.2h.01' }))
    }

    function Page() {
      const [state, setState] = React.useState(null)
      const [error, setError] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [code, setCode] = React.useState('')
      const [now, setNow] = React.useState(Date.now())
      React.useEffect(function () {
        let live = true
        async function refresh() { try { const next = await api('/state'); if (live) { setState(next); setError('') } } catch (e) { if (live) setError(String(e?.message || e)) } }
        refresh()
        const id = setInterval(refresh, 1500)
        const clock = setInterval(function () { setNow(Date.now()) }, 1000)
        return function () { live = false; clearInterval(id); clearInterval(clock) }
      }, [])
      async function run(path, body) {
        setBusy(true); setError('')
        try { const next = await api(path, body || {}); if (next) setState(next) }
        catch (e) { setError(String(e?.message || e)) }
        finally { setBusy(false) }
      }
      const primary = 'var(--dsw-alias-label-primary, inherit)'
      const secondary = 'var(--dsw-alias-label-secondary, #888)'
      const border = '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.25))'
      const brand = 'var(--dsw-alias-brand-primary, #2563eb)'
      const errorColor = 'var(--dsw-alias-state-error-primary, #d33)'
      const card = { border, borderRadius: 14, padding: 22, maxWidth: 680, background: 'transparent' }
      const button = function (opts) { return h('button', { type: 'button', disabled: busy, onClick: opts.onClick, style: { border: opts.ghost ? border : '1px solid transparent', background: opts.ghost ? 'transparent' : brand, color: opts.ghost ? primary : '#fff', borderRadius: 9, padding: '8px 15px', fontSize: 13, fontWeight: 600, cursor: busy ? 'default' : 'pointer', opacity: busy ? .6 : 1 } }, opts.label) }
      const errorBox = error ? h('div', { role: 'alert', style: { color: errorColor, fontSize: 13, lineHeight: '20px' } }, error) : null
      if (!state) return h('div', { style: { maxWidth: 680, color: secondary, fontSize: 13, padding: 4 } }, error || '读取中…')
      const commonError = state.error ? h('div', { role: 'status', style: { color: secondary, fontSize: 12, lineHeight: '18px' } }, state.error) : null

      if (state.status === 'connected') {
        const t = state.target
        return h('div', { style: { maxWidth: 680, color: primary } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, marginBottom: 6 } },
            h('span', { style: { width: 8, height: 8, borderRadius: 4, background: '#22a06b', display: 'inline-block' } }),
            h('span', { style: { fontSize: 14, fontWeight: 600 } }, '微信已连接')),
          h('p', { style: { color: secondary, fontSize: 13, lineHeight: '21px', margin: '0 0 16px' } }, '在微信里直接发消息就行。'),
          h('div', { style: card },
            t ? h('div', null,
              h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 10 } },
                h('span', { style: { fontSize: 12, border, borderRadius: 999, padding: '2px 8px', color: secondary } }, runtimeLabel(t.runtime)),
                h('strong', { style: { fontSize: 15 } }, t.title || '（未命名）')),
              h('div', { style: { fontSize: 13, lineHeight: '22px', color: secondary } }, '工作区：' + workspaceLabel(t)),
              h('div', { style: { fontSize: 13, lineHeight: '22px', color: secondary } }, '权限：随行权（会话管理）'),
              state.session_level && state.session_level !== 'none' ? h('div', { style: { fontSize: 12, color: secondary, marginTop: 2 } }, '原有档位：' + label(state.session_level)) : null,
              h('div', { style: { marginTop: 14, fontSize: 12, color: secondary, lineHeight: '19px' } }, '在微信里发送 /sess 可查看或设置会话管理档位。'))
            : h('div', null,
              h('div', { style: { fontSize: 14, fontWeight: 600, marginBottom: 6 } }, '还没有会话'),
              h('div', { style: { fontSize: 13, color: secondary, lineHeight: '21px' } }, '在微信里发一条消息，会自动新建一个 DSH 会话（未分组）。'))),
          state.pending_push_count > 0 ? h('div', { role: 'status', style: { marginTop: 10, fontSize: 12, lineHeight: '19px', color: secondary } }, '有 ' + state.pending_push_count + ' 条消息待补发：微信限制了主动推送的时间窗口。在微信里发 /flush 可立即补发（不进入会话），发其他消息也会自动补发。') : null,
          commonError ? h('div', { style: { marginTop: 10 } }, commonError) : null,
          errorBox ? h('div', { style: { marginTop: 10 } }, errorBox) : null,
          h('div', { style: { marginTop: 14, display: 'flex', gap: 10 } },
            button({ label: busy ? '处理中…' : '断开微信', ghost: true, onClick: function () { void run('/disconnect') } })))
      }

      if (state.qrUrl) {
        const remain = state.qrExpiresAt ? Math.max(0, Math.ceil((state.qrExpiresAt - now) / 1000)) : null
        const mm = remain === null ? null : Math.floor(remain / 60) + ':' + String(remain % 60).padStart(2, '0')
        return h('div', { style: { maxWidth: 680, color: primary } },
          h('p', { style: { color: secondary, fontSize: 13, lineHeight: '21px', margin: '0 0 16px' } }, '用微信扫码。扫码后按微信里的提示确认。'),
          h('div', { style: { ...card, display: 'flex', gap: 26, alignItems: 'center', flexWrap: 'wrap' } },
            h('div', { style: { width: 212, height: 212, borderRadius: 12, border, display: 'flex', alignItems: 'center', justifyContent: 'center', background: '#fff', flexShrink: 0 } },
              h('img', { src: state.qrUrl, alt: '微信二维码', style: { width: 200, height: 200, display: 'block' } })),
            h('div', { style: { minWidth: 220, flex: 1 } },
              h('div', { style: { fontSize: 15, fontWeight: 600, marginBottom: 8 } }, state.needsVerifyCode ? '需要配对码' : state.phase === 'scanned' ? '已扫码，请在微信里确认' : '等待扫码'),
              mm !== null ? h('div', { style: { color: secondary, fontSize: 12, marginBottom: 12 } }, '二维码 ' + mm + ' 后失效') : null,
              state.needsVerifyCode ? h('div', { style: { display: 'flex', gap: 8, marginTop: 12 } },
                h('input', { value: code, onChange: function (e) { setCode(e.target.value) }, placeholder: '输入微信里显示的配对码', style: { flex: 1, minWidth: 0, border, borderRadius: 8, padding: '7px 9px', background: 'transparent', color: primary } }),
                button({ label: '确认', onClick: function () { void run('/login/verify', { code }) } })) : null,
              h('div', { style: { display: 'flex', gap: 8, marginTop: 16, flexWrap: 'wrap' } },
                button({ label: '重新生成', ghost: true, onClick: async function () { await run('/login/cancel'); await run('/login') } }),
                button({ label: '取消', ghost: true, onClick: function () { void run('/login/cancel') } }))),
          errorBox ? h('div', { style: { marginTop: 10 } }, errorBox) : null,
          commonError ? h('div', { style: { marginTop: 8 } }, commonError) : null))
      }

      return h('div', { style: { maxWidth: 680, color: primary } },
        h('p', { style: { color: secondary, fontSize: 13, lineHeight: '21px', margin: '0 0 16px' } }, '扫码连接微信，和一个会话直接对话。首次连接后发一条消息，会自动新建 DSH 会话。'),
        h('div', { style: { ...card, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16 } },
          h('div', { style: { fontSize: 14 } }, '还没有连接微信'),
          button({ label: busy ? '请稍候…' : '扫描二维码连接', onClick: function () { void run('/login') } })),
        state.error ? h('div', { role: 'status', style: { marginTop: 10, color: secondary, fontSize: 12 } }, state.error) : null,
        errorBox ? h('div', { style: { marginTop: 10 } }, errorBox) : null)
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(function () { return ctx.locale.register(NS, { zh: { section: '微信' }, en: { section: 'WeChat' } }) }, 'dsh-wechat-link: locale')
        const translate = function () { return ctx.locale.bind(NS) }
        ctx.slots.inject('settings.section.icon', function () { return ctx.slots.register({ name: 'settings.section.icon', id: SECTION_ID }, WechatIcon) })
        ctx.slots.inject('settings.section', function () {
          let dispose = undefined
          const mount = function () { return ctx.slots.register({ name: 'settings.section', id: SECTION_ID, order: 712, label: translate()('section') || '微信' }, Page) }
          dispose = mount()
          const off = typeof ctx.locale.subscribe === 'function' ? ctx.locale.subscribe(function () { if (dispose !== undefined) dispose(); dispose = mount() }) : function () {}
          return function () { off(); if (dispose !== undefined) dispose() }
        })
      },
    }
  },
})
