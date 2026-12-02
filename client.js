/**
 * Memory rings — Client half.
 *
 * Registers three surfaces:
 *  - a settings section on the plugin detail page (global switches + browser entry)
 *  - a full-window data browser on `shell.overlay`
 *  - a per-session memory toggle in the conversation header utilities
 */

window.__ModuleLoader__.load({
  id: 'dsh-memory-rings-plugin',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState } = React

    const API = '/memory-rings/api'
    const CLIENT_VERSION = '0.1.3'
    const ZH = typeof navigator !== 'undefined' && String(navigator.language || '').toLowerCase().startsWith('zh')

    const T = {
      title: ZH ? '记忆年轮' : 'Memory rings',
      settings: ZH ? '记忆年轮设置' : 'Memory rings settings',
      open: ZH ? '打开数据浏览' : 'Open data browser',
      close: ZH ? '关闭' : 'Close',
      memory: ZH ? '启用对话记忆' : 'Enable conversation memory',
      newSession: ZH ? '新建对话自动开启' : 'Enable for new conversations',
      rollup: ZH ? '生成小时/天/月/年汇总' : 'Build hour/day/month/year summaries',
      retrieval: ZH ? '允许模型检索记忆' : 'Let the model search memory',
      model: ZH ? '摘要模型' : 'Summary model',
      pickModel: ZH ? '选择模型' : 'Choose a model',
      provider: ZH ? '提供方' : 'Provider',
      modelName: ZH ? '模型' : 'Model',
      budget: ZH ? '每日 token 预算' : 'Daily token budget',
      batch: ZH ? '单次摘要生成最大会话数量（0=不限）' : 'Max summaries per pass (0 = unlimited)',
      batchHint: ZH
        ? '控制每次维护任务最多升级多少个历史桶（把规则摘要换成模型摘要）'
        : 'How many historical buckets a maintenance pass may upgrade from rule summaries to model summaries',
      retention: ZH ? '保留天数（0 = 永久）' : 'Retention days (0 = keep)',
      useLlm: ZH ? '使用大模型生成记忆摘要（开启后需要消耗token）' : 'Use a model for memory summaries',
      effort: ZH ? '推理等级' : 'Reasoning',
      maxOut: ZH ? '单条摘要最大 token 数量' : 'Max tokens per summary',
      saved: ZH ? '已保存' : 'Saved',
      sessions: ZH ? '会话' : 'Sessions',
      noSessions: ZH ? '还没有记录' : 'Nothing recorded yet',
      dimension: ZH ? '维度' : 'Dimension',
      hour: ZH ? '小时' : 'Hour',
      day: ZH ? '天' : 'Day',
      month: ZH ? '月' : 'Month',
      year: ZH ? '年' : 'Year',
      search: ZH ? '检索' : 'Search',
      from: ZH ? '起' : 'From',
      to: ZH ? '止' : 'To',
      empty: ZH ? '该区间没有记录' : 'No records in this range',
      loadMore: ZH ? '加载更多' : 'Load more',
      turns: ZH ? '轮' : 'turns',
      detail: ZH ? '轮次详情' : 'Turn detail',
      back: ZH ? '返回' : 'Back',
      toggleOn: ZH ? '本会话记忆：开' : 'Session memory: on',
      toggleOff: ZH ? '本会话记忆：关' : 'Session memory: off',
      notReady: ZH ? '存储尚未就绪' : 'Store not ready yet',
      keyPoints: ZH ? '要点' : 'Key points',
      status: ZH ? '状态' : 'Status',
    }

    /* ---------------- tiny shared store ---------------- */

    function createStore() {
      let open = false
      const listeners = new Set()
      const emit = () => listeners.forEach((fn) => fn())
      return {
        isOpen: () => open,
        setOpen(next) {
          open = next
          emit()
        },
        subscribe(fn) {
          listeners.add(fn)
          return () => listeners.delete(fn)
        },
      }
    }

    const ui = createStore()

    function useOpen() {
      const [open, setOpen] = useState(ui.isOpen())
      useEffect(() => ui.subscribe(() => setOpen(ui.isOpen())), [])
      return open
    }

    /* ---------------- window chrome --------------- */

    // The desktop shell draws its own title bar with minimize / maximize / close.
    // A fixed inset-0 overlay would sit on top of those buttons and eat their
    // clicks, so measure the draggable title-bar band and start below it.
    let titlebarInset = 0

    function measureTitlebarInset() {
      if (typeof document === 'undefined' || typeof window === 'undefined') return 0
      const desktop = /Electron/i.test(String(navigator.userAgent || ''))
      let measured = 0
      try {
        const probe = document.elementFromPoint(Math.round(window.innerWidth / 2), 3)
        let el = probe
        while (el && el !== document.documentElement) {
          const style = getComputedStyle(el)
          const region = style.webkitAppRegion || style.getPropertyValue('-webkit-app-region')
          if (region === 'drag') {
            measured = Math.max(0, Math.round(el.getBoundingClientRect().bottom))
            break
          }
          el = el.parentElement
        }
      } catch {
        /* fall through to the desktop default */
      }
      // Never smaller than the desktop chrome: a too-small inset would put our
      // own controls back under the window buttons.
      return Math.max(measured, desktop ? 48 : 0)
    }

    /* ---------------- api ---------------- */

    async function api(path, options) {
      const response = await fetch(`${API}${path}`, {
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        ...options,
      })
      if (!response.ok) throw new Error(`${response.status}`)
      return response.json()
    }

    const pad = (n) => String(n).padStart(2, '0')

    function toLocalInput(ms, dimension) {
      const d = new Date(ms)
      if (dimension === 'hour') {
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:00`
      }
      if (dimension === 'day') return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
      if (dimension === 'month') return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`
      return String(d.getFullYear())
    }

    function parseInput(text, dimension) {
      if (dimension === 'year') {
        const y = Number(String(text).slice(0, 4))
        return Number.isFinite(y) && y > 1970 ? new Date(y, 0, 1).getTime() : null
      }
      if (dimension === 'month') {
        const m = /^(\d{4})-(\d{1,2})$/.exec(String(text))
        return m ? new Date(Number(m[1]), Number(m[2]) - 1, 1).getTime() : null
      }
      if (dimension === 'day') {
        const m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(String(text))
        return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime() : null
      }
      const value = new Date(String(text)).getTime()
      return Number.isFinite(value) ? value : null
    }

    function shift(ms, dimension, n) {
      const d = new Date(ms)
      if (dimension === 'hour') d.setHours(d.getHours() + n)
      else if (dimension === 'day') d.setDate(d.getDate() + n)
      else if (dimension === 'month') d.setMonth(d.getMonth() + n)
      else d.setFullYear(d.getFullYear() + n)
      return d.getTime()
    }

    function formatTime(ms) {
      if (!ms) return ''
      const d = new Date(ms)
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
    }

    /* ---------------- shared bits ---------------- */

    /** Reasoning levels the DeepSeek adapter accepts; "off" disables thinking. */
    const EFFORT_OPTIONS = [
      { value: 'off', zh: 'off（不思考）', en: 'off (no thinking)' },
      { value: 'low', zh: 'low（低）', en: 'low' },
      { value: 'high', zh: 'high（高）', en: 'high' },
      { value: 'max', zh: 'max（最高）', en: 'max' },
    ]

    const inputStyle = {
      background: 'Field',
      color: 'FieldText',
      border: '1px solid color-mix(in oklab, currentColor 22%, transparent)',
      borderRadius: 6,
      padding: '4px 6px',
      fontSize: 12,
      fontFamily: 'inherit',
    }

    function Switch({ label, checked, onChange, disabled }) {
      // Only the box and the text toggle: the padded row stays inert so a stray
      // click cannot flip a setting.
      const toggle = () => {
        if (!disabled) onChange(!checked)
      }
      return h(
        'div',
        {
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            padding: '7px 0',
            fontSize: 13,
            opacity: disabled ? 0.5 : 1,
          },
        },
        h('input', {
          type: 'checkbox',
          checked: Boolean(checked),
          disabled,
          onChange: (event) => onChange(event.target.checked),
          style: {
            width: 14,
            height: 14,
            accentColor: '#4c9a63',
            cursor: disabled ? 'not-allowed' : 'pointer',
            flex: '0 0 auto',
          },
        }),
        h(
          'span',
          {
            onClick: toggle,
            style: {
              cursor: disabled ? 'not-allowed' : 'pointer',
              userSelect: 'none',
            },
          },
          label,
        ),
      )
    }

    function Button({ children, onClick, tone = 'normal', disabled }) {
      return h(
        'button',
        {
          type: 'button',
          disabled,
          onClick,
          style: {
            border: '1px solid color-mix(in oklab, currentColor 22%, transparent)',
            background: tone === 'primary' ? '#4c9a63' : 'ButtonFace',
            color: tone === 'primary' ? '#0c1a10' : 'ButtonText',
            borderRadius: 7,
            padding: '5px 12px',
            fontSize: 12,
            cursor: disabled ? 'not-allowed' : 'pointer',
            opacity: disabled ? 0.55 : 1,
            fontWeight: tone === 'primary' ? 600 : 500,
          },
        },
        children,
      )
    }

    /** Compact model pill with a dropdown, matching the composer's model control. */
    function ModelPicker({ value, onChange }) {
      const [open, setOpen] = useState(false)
      const [providers, setProviders] = useState(null)
      const [failed, setFailed] = useState(false)
      const boxRef = useRef(null)

      useEffect(() => {
        if (!open) return
        let alive = true
        api('/models')
          .then((result) => {
            if (!alive) return
            setProviders(Array.isArray(result.providers) ? result.providers : [])
          })
          .catch(() => {
            if (!alive) return
            setProviders([])
            setFailed(true)
          })
        const onPointerDown = (event) => {
          if (boxRef.current && !boxRef.current.contains(event.target)) setOpen(false)
        }
        const onKey = (event) => {
          if (event.key === 'Escape') setOpen(false)
        }
        document.addEventListener('mousedown', onPointerDown)
        document.addEventListener('keydown', onKey)
        return () => {
          alive = false
          document.removeEventListener('mousedown', onPointerDown)
          document.removeEventListener('keydown', onKey)
        }
      }, [open])

      const provider = value?.provider || ''
      const model = value?.model || ''
      let label = model || T.pickModel
      if (providers) {
        for (const route of providers) {
          const found = route.models.find((entry) => entry.id === model)
          if (found) {
            label = found.name
            break
          }
        }
      }

      const manual = (key, placeholder) =>
        h('input', {
          style: { ...inputStyle, width: '100%', marginTop: 4 },
          defaultValue: key === 'provider' ? provider : model,
          placeholder,
          onBlur: (event) => {
            const next = event.target.value.trim()
            if (key === 'provider' && next && next !== provider) onChange({ provider: next, model })
            if (key === 'model' && next && next !== model) onChange({ provider, model: next })
          },
        })

      return h(
        'div',
        { ref: boxRef, style: { position: 'relative', display: 'inline-block' } },
        h(
          'button',
          {
            type: 'button',
            onClick: () => setOpen((prev) => !prev),
            title: provider ? `${provider} / ${model}` : T.pickModel,
            style: {
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              border: '1px solid color-mix(in oklab, currentColor 18%, transparent)',
              background: open ? 'color-mix(in oklab, currentColor 8%, transparent)' : 'transparent',
              color: 'inherit',
              borderRadius: 999,
              padding: '4px 11px',
              fontSize: 12,
              cursor: 'pointer',
              maxWidth: 220,
            },
          },
          h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, label),
          h('span', { style: { fontSize: 9, opacity: 0.55 } }, '▼'),
        ),
        open
          ? h(
              'div',
              {
                style: {
                  position: 'absolute',
                  top: 'calc(100% + 4px)',
                  left: 0,
                  minWidth: 240,
                  maxHeight: 320,
                  overflow: 'auto',
                  zIndex: 40,
                  background: 'var(--dsw-alias-bg-overlay, Canvas)',
                  color: 'inherit',
                  border: '1px solid color-mix(in oklab, currentColor 16%, transparent)',
                  borderRadius: 10,
                  boxShadow: '0 10px 30px rgba(0, 0, 0, 0.28)',
                  padding: 4,
                },
              },
              providers === null
                ? h('div', { style: { padding: 8, fontSize: 12, opacity: 0.6 } }, '…')
                : providers.filter((route) => route.models.length > 0).length === 0
                  ? h(
                      'div',
                      { style: { padding: 8 } },
                      h(
                        'div',
                        { style: { fontSize: 11, opacity: 0.6, marginBottom: 2 } },
                        failed ? (ZH ? '无法读取模型列表，可手动填写' : 'Model list unavailable; enter it manually') : T.pickModel,
                      ),
                      manual('provider', 'provider'),
                      manual('model', 'model'),
                    )
                  : providers
                      .filter((route) => route.models.length > 0)
                      .map((route) =>
                        h(
                          'div',
                          { key: route.id },
                          h('div', { style: { fontSize: 10, opacity: 0.5, padding: '5px 8px 2px' } }, route.name),
                          route.models.map((entry) => {
                            const active = entry.id === model && route.id === provider
                            return h(
                              'button',
                              {
                                key: entry.id,
                                type: 'button',
                                onClick: () => {
                                  onChange({ provider: route.id, model: entry.id })
                                  setOpen(false)
                                },
                                style: {
                                  display: 'flex',
                                  alignItems: 'center',
                                  justifyContent: 'space-between',
                                  gap: 10,
                                  width: '100%',
                                  border: 'none',
                                  borderRadius: 7,
                                  padding: '6px 8px',
                                  background: active ? 'color-mix(in oklab, #4c9a63 22%, transparent)' : 'transparent',
                                  color: 'inherit',
                                  fontSize: 12.5,
                                  textAlign: 'left',
                                  cursor: 'pointer',
                                },
                              },
                              h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, entry.name),
                              active ? h('span', { style: { fontSize: 11, color: '#4c9a63' } }, '✓') : null,
                            )
                          }),
                        ),
                      ),
            )
          : null,
      )
    }

    /* ---------------- settings section ---------------- */

    function SettingsSection() {
      const [state, setState] = useState(null)
      const [note, setNote] = useState('')
      const [attempt, setAttempt] = useState(0)
      const [backfill, setBackfill] = useState(null)
      const [tokens, setTokens] = useState(null)

      // Entering the page fetches /state; while it stays open the usage counter
      // is polled every second so the number is always current.
      useEffect(() => {
        let alive = true
        const tick = () => {
          api('/usage')
            .then((result) => {
              if (alive && typeof result.tokens === 'number') setTokens(result.tokens)
            })
            .catch(() => {})
        }
        tick()
        const timer = setInterval(tick, 1000)
        return () => {
          alive = false
          clearInterval(timer)
        }
      }, [])

      useEffect(() => {
        if (!backfill?.state?.running) return
        const timer = setInterval(() => {
          api('/backfill')
            .then((result) => setBackfill(result))
            .catch(() => {})
        }, 2000)
        return () => clearInterval(timer)
      }, [backfill?.state?.running])

      useEffect(() => {
        let alive = true
        setState(null)
        api('/state')
          .then((value) => alive && setState(value))
          .catch(() => alive && setState({ ok: false, reason: 'unavailable' }))
        return () => {
          alive = false
        }
      }, [attempt])

      const save = useCallback(async (key, value) => {
        setState((prev) => (prev ? { ...prev, config: { ...prev.config, [key]: value } } : prev))
        try {
          const result = await api('/config', { method: 'POST', body: JSON.stringify({ key, value }) })
          if (result?.config) setState((prev) => (prev ? { ...prev, config: result.config } : prev))
          setNote(T.saved)
          setTimeout(() => setNote(''), 1500)
        } catch {
          setNote('✕')
        }
      }, [])

      if (!state) return h('div', { style: { fontSize: 13, opacity: 0.6, padding: 8 } }, '…')
      if (!state.ok) {
        return h(
          'div',
          { style: { display: 'grid', gap: 8, padding: 8 } },
          h(
            'div',
            { style: { fontSize: 12.5, opacity: 0.75 } },
            ZH
              ? '宿主接口未就绪（插件可能还在启动，或被同名路由占用）'
              : 'Host API not ready (the plugin may still be starting)',
          ),
          h(
            'div',
            null,
            h(Button, { onClick: () => setAttempt((n) => n + 1) }, ZH ? '重试' : 'Retry'),
          ),
        )
      }
      const config = state.config || {}
      const globalOn = config['memory.enabled'] !== false
      const llmOn = globalOn && config['llm.enabled'] !== false

      return h(
        'div',
        { style: { display: 'grid', gap: 4, padding: '4px 0 12px' } },
        h(Switch, {
          label: T.memory,
          checked: globalOn,
          onChange: (value) => save('memory.enabled', value),
        }),
        h(Switch, {
          label: T.newSession,
          checked: config['memory.newSessionDefault'] !== false,
          disabled: !globalOn,
          onChange: (value) => save('memory.newSessionDefault', value),
        }),
        h(Switch, {
          label: T.rollup,
          checked: config['rollup.enabled'] !== false,
          disabled: !globalOn,
          onChange: (value) => save('rollup.enabled', value),
        }),
        h(Switch, {
          label: T.retrieval,
          checked: config['retrieval.enabled'] !== false,
          disabled: !globalOn,
          onChange: (value) => save('retrieval.enabled', value),
        }),
        h(Switch, {
          label: T.useLlm,
          checked: llmOn,
          disabled: !globalOn,
          onChange: (value) => save('llm.enabled', value),
        }),
        llmOn
          ? h(
              'div',
              { style: { display: 'flex', gap: 8, alignItems: 'center', paddingTop: 8, flexWrap: 'wrap' } },
              h('span', { style: { fontSize: 12, opacity: 0.7, minWidth: 64 } }, T.model),
              h(ModelPicker, {
                value: { provider: config['model.provider'], model: config['model.model'] },
                onChange: ({ provider, model }) => {
                  if (provider) save('model.provider', provider)
                  if (model) save('model.model', model)
                },
              }),
              h('span', { style: { fontSize: 12, opacity: 0.7, marginLeft: 12 } }, T.effort),
              h(
                'select',
                {
                  style: { ...inputStyle, minWidth: 130 },
                  value: config['summary.reasoningEffort'] ?? 'off',
                  onChange: (event) => save('summary.reasoningEffort', event.target.value),
                },
                ...EFFORT_OPTIONS.map((option) =>
                  h('option', { key: option.value, value: option.value }, ZH ? option.zh : option.en),
                ),
              ),
              h('span', { style: { fontSize: 12, opacity: 0.7, marginLeft: 12 } }, T.maxOut),
              h('input', {
                style: { ...inputStyle, width: 90 },
                type: 'number',
                min: 100,
                max: 32000,
                defaultValue: config['summary.maxTokens'] ?? 3000,
                onBlur: (event) => {
                  const next = Number(event.target.value)
                  if (Number.isFinite(next) && next !== config['summary.maxTokens']) save('summary.maxTokens', next)
                },
              }),
            )
          : null,
        llmOn
          ? h(
              'div',
              { style: { display: 'flex', gap: 8, alignItems: 'center', paddingTop: 6, flexWrap: 'wrap' } },
              h('span', { style: { fontSize: 12, opacity: 0.7, minWidth: 64 } }, T.batch),
              h('input', {
                style: { ...inputStyle, width: 64 },
                type: 'number',
                min: 0,
                max: 200,
                defaultValue: config['rollup.upgradeCap'] ?? 10,
                onBlur: (event) => {
                  const next = Number(event.target.value)
                  if (Number.isFinite(next) && next !== config['rollup.upgradeCap']) save('rollup.upgradeCap', next)
                },
              }),
              h(
                'span',
                {
                  title: T.batchHint,
                  'aria-label': T.batchHint,
                  style: {
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    width: 14,
                    height: 14,
                    borderRadius: '50%',
                    border: '1px solid currentColor',
                    fontSize: 9,
                    lineHeight: 1,
                    opacity: 0.5,
                    cursor: 'help',
                    marginLeft: 2,
                  },
                },
                '?',
              ),
              h('span', { style: { fontSize: 12, opacity: 0.7, marginLeft: 12 } }, T.budget),
              h('input', {
                style: { ...inputStyle, width: 100 },
                type: 'number',
                defaultValue: config['budget.dailyTokens'] ?? 200000,
                onBlur: (event) => {
                  const next = Number(event.target.value)
                  if (Number.isFinite(next) && next !== config['budget.dailyTokens']) save('budget.dailyTokens', next)
                },
              }),
              h(
                'span',
                { style: { fontSize: 11, opacity: 0.6, whiteSpace: 'nowrap' } },
                `${ZH ? '今日已用' : 'Used today'} ${Number(tokens ?? state.today?.tokens ?? 0).toLocaleString()}`,
              ),
            )
          : null,
        h(
          'div',
          { style: { display: 'flex', gap: 8, alignItems: 'center', paddingTop: 6, flexWrap: 'wrap' } },
          h('span', { style: { fontSize: 12, opacity: 0.7, minWidth: 64 } }, T.retention),
          h('input', {
            style: { ...inputStyle, width: 72 },
            type: 'number',
            defaultValue: config.retentionDays ?? 0,
            onBlur: (event) => {
              const next = Number(event.target.value)
              if (Number.isFinite(next) && next !== config.retentionDays) save('retentionDays', next)
            },
          }),
        ),
        h(
          'div',
          { style: { display: 'flex', gap: 10, alignItems: 'center', paddingTop: 12 } },
          h(Button, { tone: 'primary', onClick: () => ui.setOpen(true) }, T.open),
          h(
            Button,
            {
              onClick: () => {
                api('/backfill', { method: 'POST', body: '{}' })
                  .then((result) => setBackfill(result))
                  .catch(() => {})
              },
              disabled: Boolean(backfill?.state?.running),
              title: ZH
                ? '把插件安装之前的会话日志也导入记忆库；只生成规则摘要，不消耗 token'
                : 'Import sessions that predate the plugin; uses rule-based summaries only, no tokens',
            },
            ZH ? '导入历史对话' : 'Import history',
          ),
          note ? h('span', { style: { fontSize: 12, opacity: 0.65 } }, note) : null,
        ),
        backfill?.state
          ? h(
              'div',
              { style: { fontSize: 11, opacity: 0.65, paddingTop: 6 } },
              `${backfill.state.running ? (ZH ? '正在导入' : 'importing') : ZH ? '导入结束' : 'done'} · ${backfill.state.done}/${backfill.state.total}${backfill.state.failed ? ` · ${ZH ? '失败' : 'failed'} ${backfill.state.failed}` : ''}`,
            )
          : null,
        h(
          'div',
          { style: { fontSize: 11, opacity: 0.55, paddingTop: 6 } },
          `${state.sessions?.length || 0} ${T.sessions} · ${state.store?.tokenizer || 'fts5'}`,
        ),
        state.diag?.modelError
          ? h(
              'div',
              { style: { fontSize: 11, color: '#c98a2e', paddingTop: 4 } },
              `${ZH ? '摘要模型调用失败，已退化为规则摘要' : 'Summary model failed; falling back to rule-based summaries'} · ${formatTime(state.diag.modelError.at)}`,
            )
          : null,
      )
    }

    /* ---------------- data browser ---------------- */

    function TurnView({ target, onBack }) {
      const [turn, setTurn] = useState(null)
      const [failed, setFailed] = useState(false)
      const key = `${target?.pk || ''}:${target?.sessionId || ''}:${target?.turnNo ?? ''}`

      useEffect(() => {
        let alive = true
        setTurn(null)
        setFailed(false)
        const params = new URLSearchParams()
        if (target?.pk) params.set('pk', String(target.pk))
        if (target?.sessionId) params.set('sessionId', target.sessionId)
        if (target?.turnNo != null) params.set('turnNo', String(target.turnNo))
        api(`/turn?${params}`)
          .then((value) => {
            if (alive) setTurn(value.turn || null)
          })
          .catch(() => {
            if (!alive) return
            setTurn(null)
            setFailed(true)
          })
        return () => {
          alive = false
        }
      }, [key])

      return h(
        'div',
        { style: { display: 'grid', gap: 10 } },
        h(
          'div',
          { style: { display: 'flex', gap: 10, alignItems: 'center' } },
          h(Button, { onClick: onBack }, T.back),
          turn ? h('span', { style: { fontSize: 12, opacity: 0.7 } }, `#${turn.turnNo} · ${formatTime(turn.at)}`) : null,
        ),
        !turn
          ? h(
              'div',
              { style: { fontSize: 13, opacity: 0.65 } },
              failed ? (ZH ? '这一轮的记录读取失败或已被清理' : 'This turn could not be loaded') : '…',
            )
          : h(
              'div',
              { style: { display: 'grid', gap: 10 } },
              h(Block, { title: ZH ? '摘要' : 'Summary', body: turn.summary || '—' }),
              h(Block, { title: ZH ? '用户' : 'User', body: turn.user || '—' }),
              h(Block, { title: ZH ? '回答' : 'Assistant', body: turn.assistant || '—' }),
              turn.stepList?.length
                ? h(
                    'div',
                    null,
                    h('div', { style: { fontSize: 12, opacity: 0.65, marginBottom: 4 } }, `${T.turns} · ${turn.stepList.length}`),
                    ...turn.stepList.map((step) =>
                      h(
                        'div',
                        {
                          key: step.no,
                          style: {
                            border: '1px solid color-mix(in oklab, currentColor 14%, transparent)',
                            borderRadius: 8,
                            padding: 8,
                            marginBottom: 6,
                            fontSize: 12,
                          },
                        },
                        h('div', { style: { opacity: 0.6, marginBottom: 4 } }, `#${step.no} ${step.kind}${step.tool ? ` · ${step.tool}` : ''}`),
                        h('pre', { style: { margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontFamily: 'inherit' } }, step.content),
                      ),
                    ),
                  )
                : null,
            ),
      )
    }

    function Block({ title, body }) {
      return h(
        'div',
        null,
        h('div', { style: { fontSize: 12, opacity: 0.65, marginBottom: 4 } }, title),
        h(
          'pre',
          {
            style: {
              margin: 0,
              padding: 10,
              borderRadius: 8,
              background: 'color-mix(in oklab, currentColor 6%, transparent)',
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
              fontFamily: 'inherit',
              fontSize: 12.5,
              lineHeight: 1.55,
              maxHeight: 260,
              overflow: 'auto',
            },
          },
          body || '—',
        ),
      )
    }

    /** Workspace → session → sub-agent tree, mirroring the app's sidebar. */
    function SessionTree({ groups, loose, selectedId, onSelect, onDelete, onOpenMenu }) {
      // Workspaces start expanded; a session with sub-agents starts collapsed.
      const [collapsedGroups, setCollapsedGroups] = useState({})
      const [expandedNodes, setExpandedNodes] = useState({})
      const toggleGroup = (key) => setCollapsedGroups((prev) => ({ ...prev, [key]: !prev[key] }))
      const toggleNode = (id) => setExpandedNodes((prev) => ({ ...prev, [id]: !prev[id] }))

      const row = (node, depth, canDelete = Boolean(onDelete)) => {
        const kids = Array.isArray(node.children) ? node.children : []
        const open = Boolean(expandedNodes[node.sessionId])
        const selected = selectedId === node.sessionId
        return h(
          'div',
          { key: `${node.sessionId}:${depth}` },
          h(
            'div',
            {
              onContextMenu:
                canDelete && onDelete
                  ? (event) => {
                      event.preventDefault()
                      event.stopPropagation()
                      onOpenMenu?.(node, event)
                    }
                  : undefined,
              style: { display: 'flex', alignItems: 'stretch', paddingLeft: depth * 10 },
            },
            kids.length
              ? h(
                  'button',
                  {
                    type: 'button',
                    onClick: (event) => {
                      event.stopPropagation()
                      toggleNode(node.sessionId)
                    },
                    style: {
                      width: 14,
                      flex: '0 0 14px',
                      border: 'none',
                      background: 'transparent',
                      color: 'inherit',
                      opacity: 0.55,
                      cursor: 'pointer',
                      fontSize: 10,
                      padding: 0,
                    },
                    'aria-label': open ? 'collapse' : 'expand',
                  },
                  open ? '▾' : '▸',
                )
              : h('span', { style: { width: 14, flex: '0 0 14px' } }),
            h(
              'button',
              {
                type: 'button',
                onClick: () => onSelect(node.sessionId),
                title: `${node.sessionId}${node.cwd ? `\n${node.cwd}` : ''}`,
                style: {
                  flex: 1,
                  minWidth: 0,
                  textAlign: 'left',
                  border: 'none',
                  borderRadius: 8,
                  padding: '6px 8px',
                  marginBottom: 2,
                  cursor: 'pointer',
                  background: selected ? 'color-mix(in oklab, #4c9a63 22%, transparent)' : 'transparent',
                  color: 'inherit',
                  fontSize: 12.5,
                },
              },
              h(
                'div',
                { style: { fontWeight: 550, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                node.title || (ZH ? '未命名对话' : 'Untitled conversation'),
              ),
              h(
                'div',
                { style: { opacity: 0.6, fontSize: 11, marginTop: 2 } },
                [
                  String(node.sessionId).slice(-6),
                  node.hasRecords === false ? (ZH ? '暂无记录' : 'no records') : `${node.turnCount} ${T.turns}`,
                ]
                  .filter(Boolean)
                  .join(' · '),
              ),
            ),
          ),
          kids.length && open
            ? h(
                'div',
                {
                  style: {
                    marginLeft: 14,
                    borderLeft: '1px solid color-mix(in oklab, currentColor 14%, transparent)',
                    paddingLeft: 4,
                  },
                },
                ...kids.map((child) => row(child, depth + 1, canDelete)),
              )
            : null,
        )
      }

      const group = (workspace) => {
        const key = `ws:${workspace.id}`
        const closed = Boolean(collapsedGroups[key])
        return h(
          'div',
          { key, style: { marginBottom: 6 } },
          h(
            'button',
            {
              type: 'button',
              onClick: () => toggleGroup(key),
              title: workspace.path || '',
              style: {
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                width: '100%',
                border: 'none',
                background: 'transparent',
                color: 'inherit',
                textAlign: 'left',
                padding: '4px 4px',
                cursor: 'pointer',
                opacity: 0.85,
              },
            },
            h('span', { style: { width: 10, flex: '0 0 10px', fontSize: 10, opacity: 0.6 } }, closed ? '▸' : '▾'),
            h(
              'span',
              { style: { fontSize: 12, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
              workspace.title,
            ),
            h('span', { style: { fontSize: 11, opacity: 0.45 } }, String(workspace.sessions.length)),
          ),
          closed ? null : h('div', null, ...workspace.sessions.map((node) => row(node, 1))),
        )
      }

      const hasNothing = !(groups || []).length && !(loose || []).length
      if (hasNothing) return h('div', { style: { fontSize: 12, opacity: 0.6, padding: 8 } }, T.noSessions)

      return h(
        'div',
        { style: { display: 'grid', gap: 2 } },
        onDelete
          ? h(
              'div',
              { style: { fontSize: 11, opacity: 0.45, padding: '0 6px 4px' } },
              ZH ? '右键会话可删除其记忆' : 'Right-click a session to delete its memory',
            )
          : null,
        ...(groups || []).map(group),
        loose && loose.length
          ? h(
              'div',
              { style: { marginTop: 8 } },
              h('div', { style: { fontSize: 11, opacity: 0.5, padding: '4px 6px' } }, ZH ? '未归属工作区' : 'No workspace'),
              ...loose.map((node) => row(node, 1, true)),
            )
          : null,
      )
    }

    function Browser() {
      const open = useOpen()
      const [inset, setInset] = useState(titlebarInset)
      const [state, setState] = useState(null)
      const [sessionId, setSessionId] = useState('')
      const [dimension, setDimension] = useState('hour')
      const [fromText, setFromText] = useState('')
      const [toText, setToText] = useState('')
      const [rows, setRows] = useState([])
      const [cursor, setCursor] = useState(null)
      const [loading, setLoading] = useState(false)
      const [detail, setDetail] = useState(null)
      const [error, setError] = useState('')
      const [menu, setMenu] = useState(null)
      const overlayRef = useRef(null)

      // Menu coordinates are relative to the overlay box, so it paints at the
      // right place on the very first frame instead of jumping after a measure.
      const openMenu = useCallback((node, event) => {
        const rect = overlayRef.current?.getBoundingClientRect()
        const x = event.clientX - (rect?.left ?? 0) + 4
        const y = event.clientY - (rect?.top ?? 0) + 4
        setMenu({
          node,
          x: Math.min(x, (rect?.width ?? 800) - 130),
          y: Math.min(y, (rect?.height ?? 600) - 46),
        })
      }, [])

      useEffect(() => {
        if (!menu) return
        const close = () => setMenu(null)
        const onKey = (event) => {
          if (event.key === 'Escape') setMenu(null)
        }
        document.addEventListener('click', close)
        document.addEventListener('keydown', onKey)
        window.addEventListener('scroll', close, true)
        window.addEventListener('resize', close)
        return () => {
          document.removeEventListener('click', close)
          document.removeEventListener('keydown', onKey)
          window.removeEventListener('scroll', close, true)
          window.removeEventListener('resize', close)
        }
      }, [menu])

      useEffect(() => {
        if (!open) return
        setInset(titlebarInset)
        const onKey = (event) => {
          if (event.key === 'Escape') ui.setOpen(false)
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [open])

      useEffect(() => {
        if (!open) return
        let alive = true
        const apply = (value) => {
          if (!alive) return
          setState(value)
          if (!sessionId && value.sessions?.length) setSessionId(value.sessions[0].sessionId)
        }
        api('/state').then(apply).catch(() => alive && setState({ ok: false }))
        // Titles are folded in the background; pick them up without a refresh.
        const timer = setTimeout(() => {
          api('/state').then(apply).catch(() => {})
        }, 1800)
        return () => {
          alive = false
          clearTimeout(timer)
        }
      }, [open])

      // Default range: the current period plus one look-back step.
      useEffect(() => {
        const now = new Date()
        const year = now.getFullYear()
        const month = now.getMonth()
        const date = now.getDate()
        let from
        let to
        if (dimension === 'hour') {
          // Yesterday 00:00 through today 23:00 (inclusive).
          from = new Date(year, month, date - 1, 0, 0, 0, 0)
          to = new Date(year, month, date, 23, 0, 0, 0)
        } else if (dimension === 'day') {
          // First day of the previous month through the last day of this month.
          from = new Date(year, month - 1, 1, 0, 0, 0, 0)
          to = new Date(year, month + 1, 0, 0, 0, 0, 0)
        } else if (dimension === 'month') {
          // January of the previous year through December of this year.
          from = new Date(year - 1, 0, 1, 0, 0, 0, 0)
          to = new Date(year, 11, 1, 0, 0, 0, 0)
        } else {
          // 2026 through the current year (inclusive).
          from = new Date(Math.min(2026, year), 0, 1, 0, 0, 0, 0)
          to = new Date(year, 0, 1, 0, 0, 0, 0)
        }
        setFromText(toLocalInput(from.getTime(), dimension))
        setToText(toLocalInput(to.getTime(), dimension))
      }, [dimension])

      const load = useCallback(
        async (nextCursor) => {
          if (!sessionId) return
          const from = parseInput(fromText, dimension)
          const to = parseInput(toText, dimension)
          if (from == null || to == null) {
            setError(T.empty)
            return
          }
          const toExclusive = shift(to, dimension, 1)
          setLoading(true)
          setError('')
          try {
            const params = new URLSearchParams({
              sessionId,
              dimension,
              from: String(from),
              to: String(toExclusive),
              limit: '30',
            })
            if (nextCursor) params.set('cursor', String(nextCursor))
            const value = await api(`/buckets?${params}`)
            setRows((prev) => (nextCursor ? [...prev, ...(value.rows || [])] : value.rows || []))
            setCursor(value.nextCursor ?? null)
            if (!value.rows?.length && !nextCursor) setError(T.empty)
          } catch (err) {
            setError(String(err?.message || err))
          } finally {
            setLoading(false)
          }
        },
        [sessionId, dimension, fromText, toText],
      )

      const removeSession = useCallback(
        async (node) => {
          if (!node?.sessionId) return
          const label = node.title || node.sessionId
          const ok = window.confirm(
            ZH
              ? `删除「${label}」的全部记忆？\n\n会清空该会话的轮次、步骤、标签、所有时间桶和标题缓存，不可恢复。`
              : `Delete all memory for "${label}"?\n\nThis removes its turns, steps, tags, buckets and cached title. It cannot be undone.`,
          )
          if (!ok) return
          try {
            await api('/session/delete', { method: 'POST', body: JSON.stringify({ sessionId: node.sessionId }) })
          } catch {
            return
          }
          if (sessionId === node.sessionId) {
            setSessionId('')
            setRows([])
          }
          try {
            setState(await api('/state'))
          } catch {
            /* the next poll or reopen will refresh */
          }
        },
        [sessionId],
      )

      useEffect(() => {
        if (open && sessionId) {
          setRows([])
          setCursor(null)
          load(null)
        }
      }, [open, sessionId, dimension, load])

      if (!open) return null

      // Native pickers per granularity: datetime-local / date / month / number.
      const pickerType =
        dimension === 'hour' ? 'datetime-local' : dimension === 'day' ? 'date' : dimension === 'month' ? 'month' : 'number'
      const pickerWidth = dimension === 'year' ? 92 : dimension === 'month' ? 130 : 178
      const pickerProps = (value, onChange, label) => ({
        type: pickerType,
        step: dimension === 'hour' ? 3600 : undefined,
        min: dimension === 'year' ? 2000 : undefined,
        max: dimension === 'year' ? 2100 : undefined,
        style: { ...inputStyle, width: pickerWidth, cursor: 'pointer' },
        value,
        onChange: (event) => onChange(event.target.value),
        title: label,
        'aria-label': label,
      })

      const sessions = state?.sessions || []
      const layers = h(
        'div',
        {
          ref: overlayRef,
          style: {
            position: 'fixed',
            top: inset,
            left: 0,
            right: 0,
            bottom: 0,
            zIndex: 9000,
            background: 'var(--dsw-alias-bg-base, Canvas)',
            color: 'var(--dsw-alias-label-primary, CanvasText)',
            display: 'grid',
            gridTemplateRows: 'auto 1fr',
            fontFamily: 'inherit',
            borderTop: '1px solid color-mix(in oklab, currentColor 14%, transparent)',
            boxShadow: '0 12px 40px rgba(0, 0, 0, 0.28)',
          },
        },
        h(
          'div',
          {
            style: {
              display: 'flex',
              alignItems: 'center',
              gap: 12,
              padding: '12px 18px',
              borderBottom: '1px solid color-mix(in oklab, currentColor 14%, transparent)',
            },
          },
          h(
            'div',
            { style: { fontWeight: 600, fontSize: 14 } },
            `${T.title} · ${ZH ? '数据浏览' : 'Data browser'}`,
            h('span', { style: { fontSize: 11, fontWeight: 400, opacity: 0.45, marginLeft: 8 } }, `v${CLIENT_VERSION}`),
          ),
          h('div', { style: { flex: 1 } }),
          h(
            Button,
            {
              onClick: async () => {
                setDetail(null)
                setError('')
                try {
                  setState(await api('/state?fresh=1'))
                } catch {
                  /* keep the current snapshot */
                }
                if (sessionId) {
                  setRows([])
                  setCursor(null)
                  await load(null)
                }
              },
              disabled: loading,
              title: ZH ? '重新获取全部数据' : 'Reload everything',
            },
            ZH ? '刷新' : 'Refresh',
          ),
          h(Button, { onClick: () => ui.setOpen(false) }, T.close),
        ),
        h(
          'div',
          { style: { display: 'grid', gridTemplateColumns: '260px 1fr', minHeight: 0 } },
          /* left: workspace → session → sub-agent tree */
          h(
            'div',
            {
              style: {
                borderRight: '1px solid color-mix(in oklab, currentColor 14%, transparent)',
                overflow: 'auto',
                padding: 8,
              },
            },
            h(SessionTree, {
              groups: state?.workspaces || [],
              loose: state?.loose || [],
              selectedId: sessionId,
              onDelete: removeSession,
              onOpenMenu: openMenu,
              onSelect: (id) => {
                setDetail(null)
                setSessionId(id)
              },
            }),
          ),
          /* right: toolbar + table */
          h(
            'div',
            { style: { display: 'grid', gridTemplateRows: 'auto 1fr', minHeight: 0 } },
            h(
              'div',
              {
                style: {
                  display: 'flex',
                  gap: 10,
                  alignItems: 'center',
                  flexWrap: 'wrap',
                  padding: '10px 14px',
                  borderBottom: '1px solid color-mix(in oklab, currentColor 14%, transparent)',
                },
              },
              ...['hour', 'day', 'month', 'year'].map((unit) =>
                h(
                  'label',
                  {
                    key: unit,
                    style: {
                      display: 'inline-flex',
                      gap: 5,
                      alignItems: 'center',
                      fontSize: 12,
                      padding: '3px 9px',
                      borderRadius: 999,
                      cursor: 'pointer',
                      background:
                        dimension === unit ? 'color-mix(in oklab, #4c9a63 22%, transparent)' : 'transparent',
                      border: '1px solid color-mix(in oklab, currentColor 16%, transparent)',
                    },
                  },
                  h('input', {
                    type: 'radio',
                    name: 'mr-dimension',
                    checked: dimension === unit,
                    onChange: () => setDimension(unit),
                  }),
                  T[unit],
                ),
              ),
              h('input', pickerProps(fromText, setFromText, T.from)),
              h('span', { style: { opacity: 0.5 } }, '→'),
              h('input', pickerProps(toText, setToText, T.to)),
              h(Button, { tone: 'primary', onClick: () => { setRows([]); setCursor(null); load(null) }, disabled: loading }, T.search),
              h('div', { style: { flex: 1 } }),
              h('span', { style: { fontSize: 11, opacity: 0.55 } }, state?.store?.file || ''),
            ),
            h(
              'div',
              { style: { overflow: 'auto', padding: 14, minHeight: 0 } },
              detail
                ? h(TurnView, { target: detail, onBack: () => setDetail(null) })
                : h(
                    'div',
                    { style: { display: 'grid', gap: 8 } },
                    rows.length === 0
                      ? h('div', { style: { fontSize: 13, opacity: 0.6, padding: '20px 4px' } }, error || T.empty)
                      : rows.map((row) =>
                          h(
                            'div',
                            {
                              key: `${row.sessionId}:${row.dimension}:${row.start}`,
                              style: {
                                border: '1px solid color-mix(in oklab, currentColor 14%, transparent)',
                                borderRadius: 10,
                                padding: 12,
                              },
                            },
                            h(
                              'div',
                              { style: { display: 'flex', gap: 10, alignItems: 'baseline', marginBottom: 6, flexWrap: 'wrap' } },
                              h('span', { style: { fontWeight: 600, fontSize: 13 } }, row.label),
                              row.sessionId && row.sessionId !== sessionId
                                ? h(
                                    'span',
                                    {
                                      style: {
                                        fontSize: 10.5,
                                        padding: '1px 6px',
                                        borderRadius: 999,
                                        background: 'color-mix(in oklab, currentColor 8%, transparent)',
                                        opacity: 0.75,
                                      },
                                    },
                                    state?.sessions?.find((entry) => entry.sessionId === row.sessionId)?.title ||
                                      String(row.sessionId).slice(-6),
                                  )
                                : null,
                              h('span', { style: { fontSize: 11, opacity: 0.6 } }, `${row.turnCount} ${T.turns}`),
                              row.status === 'partial'
                                ? h(
                                    'span',
                                    {
                                      title: ZH
                                        ? '这个时间段还没结束，数据还会继续增加；结束后会自动重算成模型摘要'
                                        : 'This period is still open; data keeps growing and it will be re-summarized once it closes',
                                      style: { fontSize: 10.5, color: '#c98a2e', border: '1px solid #c98a2e55', borderRadius: 999, padding: '0 6px' },
                                    },
                                    ZH ? '进行中' : 'open',
                                  )
                                : row.status === 'empty'
                                  ? h(
                                      'span',
                                      {
                                        title: ZH ? '这个时间段没有任何对话' : 'No conversations in this period',
                                        style: { fontSize: 10.5, opacity: 0.6, border: '1px solid color-mix(in oklab, currentColor 20%, transparent)', borderRadius: 999, padding: '0 6px' },
                                      },
                                      ZH ? '无数据' : 'empty',
                                    )
                                  : null,
                              row.dirty
                                ? h(
                                    'span',
                                    {
                                      title: ZH
                                        ? '有新数据晚到，这个汇总会在下一次维护时重算'
                                        : 'Late data arrived; this bucket will be recomputed on the next pass',
                                      style: { fontSize: 10.5, color: '#c98a2e', border: '1px solid #c98a2e55', borderRadius: 999, padding: '0 6px' },
                                    },
                                    ZH ? '待重算' : 'stale',
                                  )
                                : null,
                              h('div', { style: { flex: 1 } }),
                              h(
                                'span',
                                { style: { fontSize: 11, opacity: 0.5 } },
                                `rev ${row.revision} · ${formatTime(row.generatedAt)}`,
                              ),
                            ),
                            h(
                              'div',
                              { style: { fontSize: 12.5, lineHeight: 1.6, whiteSpace: 'pre-wrap', wordBreak: 'break-word' } },
                              row.summary || '—',
                            ),
                            Object.keys(row.tags || {}).length
                              ? h(
                                  'div',
                                  { style: { display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 8 } },
                                  ...Object.entries(row.tags).map(([tag, count]) =>
                                    h(
                                      'span',
                                      {
                                        key: tag,
                                        style: {
                                          fontSize: 11,
                                          padding: '1px 8px',
                                          borderRadius: 999,
                                          background: 'color-mix(in oklab, currentColor 8%, transparent)',
                                        },
                                      },
                                      `${tag} ${count}`,
                                    ),
                                  ),
                                )
                              : null,
                            row.dimension === 'hour' && row.detail?.turns?.length
                              ? h(
                                  'div',
                                  { style: { marginTop: 8, display: 'grid', gap: 4 } },
                                  ...row.detail.turns.map((turn) =>
                                    h(
                                      'button',
                                      {
                                        key: turn.turnNo,
                                        type: 'button',
                                        onClick: () =>
                                          setDetail({
                                            pk: turn.turnPk,
                                            sessionId: row.sessionId,
                                            turnNo: turn.turnNo,
                                          }),
                                        style: {
                                          textAlign: 'left',
                                          border: 'none',
                                          background: 'color-mix(in oklab, currentColor 5%, transparent)',
                                          borderRadius: 7,
                                          padding: '5px 9px',
                                          fontSize: 12,
                                          color: 'inherit',
                                          cursor: 'pointer',
                                        },
                                      },
                                      `#${turn.turnNo} ${formatTime(turn.at)} · ${turn.brief || ''}`,
                                    ),
                                  ),
                                )
                              : null,
                          ),
                        ),
                    cursor
                      ? h(
                          'div',
                          { style: { display: 'flex', justifyContent: 'center', padding: '6px 0 16px' } },
                          h(Button, { onClick: () => load(cursor), disabled: loading }, T.loadMore),
                        )
                      : null,
                  ),
            ),
          ),
        ),
        menu && removeSession
          ? h(
              'div',
              {
                key: 'memory-rings-menu',
                onMouseDown: (event) => event.stopPropagation(),
                onClick: (event) => event.stopPropagation(),
                style: { position: 'absolute', left: menu.x, top: menu.y, zIndex: 9600 },
              },
              h(
                'button',
                {
                  type: 'button',
                  title: menu.node.title || menu.node.sessionId,
                  onClick: (event) => {
                    event.stopPropagation()
                    const target = menu.node
                    setMenu(null)
                    removeSession(target)
                  },
                  style: {
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                    border: '1px solid #d06a6a66',
                    background: 'var(--dsw-alias-bg-overlay, Canvas)',
                    color: '#e06c6c',
                    borderRadius: 8,
                    padding: '6px 11px',
                    fontSize: 12.5,
                    cursor: 'pointer',
                    boxShadow: '0 8px 22px rgba(0, 0, 0, 0.28)',
                  },
                },
                '✕',
                ZH ? '删除记忆' : 'Delete memory',
              ),
            )
          : null,
      )
      return layers
    }

    /* ---------------- per-session toggle ---------------- */

    function SessionToggle(props) {
      const sessionId = String(props?.sessionId || '')
      const [enabled, setEnabled] = useState(null)
      const [failed, setFailed] = useState(false)
      const [reload, setReload] = useState(0)

      useEffect(() => {
        if (!sessionId) return
        let alive = true
        api(`/session?id=${encodeURIComponent(sessionId)}`)
          .then((value) => {
            if (!alive) return
            setEnabled(Boolean(value.session?.memoryEnabled))
            setFailed(false)
          })
          .catch(() => {
            if (!alive) return
            setEnabled(null)
            setFailed(true)
          })
        return () => {
          alive = false
        }
      }, [sessionId, reload])

      const toggle = useCallback(async () => {
        if (!sessionId) return
        if (failed) {
          setReload((n) => n + 1)
          return
        }
        const next = !enabled
        setEnabled(next)
        try {
          const result = await api('/session', { method: 'POST', body: JSON.stringify({ sessionId, enabled: next }) })
          setEnabled(Boolean(result.session?.memory_enabled ?? result.session?.memoryEnabled))
          setFailed(false)
        } catch {
          setEnabled(!next)
          setFailed(true)
        }
      }, [enabled, sessionId, failed])

      if (!sessionId) return null
      const on = enabled === true
      const label = failed
        ? ZH
          ? '记忆 ?'
          : 'Memory ?'
        : on
          ? ZH
            ? '记忆 开'
            : 'Memory on'
          : ZH
            ? '记忆 关'
            : 'Memory off'
      const title = failed
        ? ZH
          ? '宿主接口暂时不可用，点击重试'
          : 'Host API unavailable; click to retry'
        : on
          ? T.toggleOn
          : T.toggleOff
      return h(
        'button',
        {
          type: 'button',
          onClick: toggle,
          title,
          'aria-label': title,
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
            border: `1px solid ${failed ? 'color-mix(in oklab, #c98a2e 55%, transparent)' : 'color-mix(in oklab, currentColor 16%, transparent)'}`,
            background: on ? 'color-mix(in oklab, #4c9a63 20%, transparent)' : 'transparent',
            color: 'inherit',
            borderRadius: 999,
            padding: '3px 10px',
            fontSize: 11,
            cursor: 'pointer',
          },
        },
        h('span', {
          style: {
            width: 7,
            height: 7,
            borderRadius: '50%',
            background: failed ? '#c98a2e' : on ? '#4c9a63' : 'color-mix(in oklab, currentColor 35%, transparent)',
            display: 'inline-block',
          },
        }),
        h('span', null, label),
      )
    }

    /* ---------------- registration ---------------- */

    /** The section slot is shared by every plugin page; hide unless the page is ours. */
    function isOurSubject(subject) {
      // No subject at all: keep the section so a page shape change cannot make
      // the settings unreachable.
      if (!subject) return true
      try {
        const text = JSON.stringify(subject)
        if (!text) return false
        return text.includes('memory-rings')
      } catch {
        return false
      }
    }

    function SettingsGate(props) {
      if (!isOurSubject(props?.subject)) return null
      return h(SettingsSection, null)
    }

    function SidebarButton() {
      return h(
        'button',
        {
          type: 'button',
          title: T.title,
          onClick: () => ui.setOpen(true),
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
            border: 'none',
            background: 'transparent',
            color: 'inherit',
            borderRadius: 8,
            padding: '6px 8px',
            fontSize: 12,
            cursor: 'pointer',
            opacity: 0.8,
          },
        },
        h('svg', { viewBox: '0 0 24 24', width: 15, height: 15, 'aria-hidden': true },
          h('circle', { cx: 12, cy: 12, r: 9, fill: 'none', stroke: 'currentColor', strokeWidth: 1.6 }),
          h('circle', { cx: 12, cy: 12, r: 5.5, fill: 'none', stroke: 'currentColor', strokeWidth: 1.6 }),
          h('circle', { cx: 12, cy: 12, r: 1.8, fill: 'currentColor' }),
        ),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        try {
          titlebarInset = measureTitlebarInset()
        } catch {
          titlebarInset = 0
        }
        ctx.effect(() => {
          const onResize = () => {
            if (!ui.isOpen()) titlebarInset = measureTitlebarInset()
          }
          window.addEventListener('resize', onResize)
          return () => window.removeEventListener('resize', onResize)
        })
        ctx.slots.inject('plugins.detail.section', () =>
          ctx.slots.register(
            { name: 'plugins.detail.section', id: 'memory-rings-settings', order: 20, label: () => T.settings },
            SettingsGate,
          ),
        )
        ctx.slots.inject('shell.overlay', () =>
          ctx.slots.register({ name: 'shell.overlay', id: 'memory-rings-browser', order: 60 }, Browser),
        )
        ctx.slots.inject('conversation.session.header.utilities', () =>
          ctx.slots.register(
            { name: 'conversation.session.header.utilities', id: 'memory-rings-toggle', order: 10 },
            SessionToggle,
          ),
        )
        ctx.slots.inject('sidebar.footer.action', () =>
          ctx.slots.register(
            { name: 'sidebar.footer.action', id: 'memory-rings-open', order: 20, label: () => T.title },
            SidebarButton,
          ),
        )
      },
    }
  },
})
