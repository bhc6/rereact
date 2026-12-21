window.__ModuleLoader__.load({
  id: 'rereact-dsh-native',
  factory(require) {
    const { createElement: el, useEffect, useRef, useState } = require('react')
    const { Button, Checkbox, MarkdownText, Modal, StateDot } = require('@deepseek-ai/dsh-client-ui-primitives/client')
    const zh = document.documentElement.lang?.startsWith('zh') || navigator.language.startsWith('zh')
    const label = (english, chinese) => zh ? chinese : english
    const markdown = {
      code: { copyLabel: label('Copy', '复制'), copiedLabel: label('Copied', '已复制') },
      footnotes: label('Footnotes', '脚注'),
    }
    const status = value => zh ? ({
      running: '运行中', canceled: '已取消', canceling: '取消中', interrupted: '已中断',
      'read-only': '只读完成', applied: '已应用', verified: '待复核', reverted: '已撤回',
      pending: '待领取', claimed: '调查中', completed: '已完成', failed: '失败', stale: '已过期',
      admitted: '已投递', discarded: '已丢弃', 'needs-review': '需复核', passed: '通过',
      unknown: '未确认', applying: '请检查工作区', baseline: '基线', candidate: '候选',
    }[value] ?? value) : value
    const styles = [
      '.rr-page{height:100%;min-height:0;width:100%;overflow:auto;container-type:inline-size}',
      '.rrp {display:grid;gap:12px;min-width:0;font:inherit;font-size:13px;line-height:1.55;overflow-wrap:anywhere;padding:4px 10px 12px;color:inherit;--line:color-mix(in srgb,currentColor 14%,transparent);--tone:color-mix(in srgb,currentColor 4%,transparent);--accent:var(--dsw-alias-text-link,#4173d7)}',
      '.rr-page .rrp{max-width:900px;margin:auto;padding:clamp(16px,5cqi,52px) clamp(14px,4cqi,38px) 56px;gap:20px;font-size:14px}',
      '.rrp :is(div,form,details,pre,span){min-width:0}.rrp,.rrp *{box-sizing:border-box}',
      '.rrp h1{font:inherit;font-size:23px;font-weight:600;letter-spacing:-.6px;margin:0}',
      '.rrp :is(select,textarea,input[type=number]) {font:inherit;color:inherit;border-radius:8px;border:1px solid var(--line);background:transparent;padding:6px 8px;max-width:100%}',
      '.rrp select,.rrp textarea {width:100%;display:block}.rrp option {background:Canvas;color:CanvasText}',
      '.rrp textarea{resize:vertical;min-height:70px}.rrp summary{cursor:pointer}.rrp summary:hover{background:var(--tone)}',
      '.rrp :is(select,textarea,input[type=number],summary):focus-visible{outline:2px solid var(--accent);outline-offset:2px}',
      '.rrp .rr-muted {color:var(--dsw-alias-text-secondary,inherit);font-size:12px}',
      '.rr-page .rrp form{border:1px solid var(--line);border-radius:18px;padding:16px 20px;box-shadow:0 3px 16px #00000008;gap:12px}',
      '.rr-page .rrp form:focus-within{border-color:color-mix(in srgb,var(--accent) 55%,transparent)}',
      '.rr-page .rrp textarea{border:none;padding:0;outline:none;resize:vertical;font-size:16px}',
      '.rrp .rr-presets{display:flex;gap:8px;flex-wrap:wrap}.rrp .rr-settings{display:grid;gap:12px;padding:10px 0}',
      '.rrp .rr-run{display:grid;gap:12px}.rr-page .rr-run{padding-top:20px;border-top:1px solid var(--line)}',
      '.rrp .rr-stage{display:grid;gap:8px}.rrp .rr-stage>div{border-radius:12px;border:1px solid var(--line);padding:14px;display:grid;gap:6px;align-content:start}',
      '@container (width >= 620px){.rrp .rr-stage{grid-template-columns:repeat(3,1fr)}.rrp .rr-settings{grid-template-columns:1fr 1fr;align-items:center}.rrp .rr-targets{grid-column:1/-1}.rrp .rr-run{gap:16px}}',
      '.rrp .rr-bar{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:6px}',
      '.rrp .rr-stats{padding:10px;border-radius:10px;background:var(--tone);font-variant-numeric:tabular-nums}',
      '.rrp .rr-tag{display:inline-flex;align-items:center;gap:5px;font-size:12px;font-weight:600}',
      '.rrp progress{display:block;height:6px;width:100%;accent-color:#427ce8;margin:7px 0}',
      '.rrp details{border-top:1px solid var(--line);padding-top:6px}.rrp summary{border-radius:4px;padding:3px 0}',
      '.rrp .rr-branch{margin:6px 0;padding-inline-start:10px;border-inline-start:2px solid var(--line)}',
      '.rrp .rr-text{white-space:pre-wrap;max-height:260px;overflow:auto;padding:6px 0}',
      '.rrp pre{margin:6px 0;padding:8px;background:var(--tone);border-radius:7px;overflow:auto;max-height:340px;tab-size:2;font:12px/1.55 ui-monospace,monospace}',
      '.rrp .rr-plus{background:#19a57527}.rrp .rr-minus{background:#e04d4127}',
      '.rrp form,.rrp .rr-stack{display:grid;gap:8px}.rrp input[type=number]{width:4.8em;margin-inline-start:5px}',
      '.rrp [role=alert]{border-inline-start:3px solid #df7526;padding-inline-start:8px}',
    ].join('\n')
    const bar = (...children) => el('div', { className: 'rr-bar' }, ...children)
    const muted = (...children) => el('span', { className: 'rr-muted' }, ...children)
    const badge = value => {
      const state = ['running', 'claimed', 'canceling'].includes(value) ? 'ongoing'
        : ['passed', 'completed', 'verified', 'applied', 'read-only'].includes(value) ? 'done'
          : value === 'failed' ? 'error' : ['stale', 'interrupted', 'unknown'].includes(value) ? 'warning' : 'idle'
      return el('span', { className: 'rr-tag', 'data-phase': value }, el(StateDot, { state }), status(value))
    }
    const button = (text, onClick, disabled = false, primary = false) =>
      el(Button, { size: 'sm', variant: primary ? 'primary' : 'outline', onClick, disabled }, text)
    const section = (title, ...children) => el('details', null, el('summary', null, title), ...children)
    const showText = text => el('div', { className: 'rr-text', dir: 'auto' }, text)

    function Branch({ entry, tasks, seen }) {
      const children = tasks.filter(task => entry.owner && task.requester === entry.owner && !seen.includes(task.id))
      return el('div', { className: 'rr-branch' },
        bar(badge(entry.expired ? 'stale' : entry.status), muted('L' + entry.depth, ' · ', entry.receipts.map(status).join(' / '))),
        el('div', { dir: 'auto' }, entry.key),
        entry.sources?.length > 0 && section(label('Sources', '来源') + ' · ' + entry.sources.length,
          entry.summary && showText(entry.summary),
          ...entry.sources.map(source => el('div', { key: source.path },
            el('code', null, source.path), muted(' · ', source.count, label(' lines', ' 行'), ' · ', source.version.slice(0, 9))))),
        ...children.map(task => el(Branch, { key: task.id, entry: task, tasks, seen: [...seen, task.id] })))
    }

    function Telemetry({ current }) {
      const report = current.report ?? {}
      const tasks = report.tasks ?? []
      const roots = tasks.filter(task => !tasks.some(parent => parent.owner === task.requester))
      const calls = report.calls ?? 0
      return el('div', { className: 'rr-stack' },
        el('div', { className: 'rr-stats' },
          bar(el('strong', null, calls + ' / ' + current.calls + label(' calls', ' 次请求')),
            muted(label('Active ', '并发 '), report.active ?? 0, ' / ', current.parallel)),
          el('progress', { value: calls, max: current.calls, 'aria-label': label('Request budget', '请求预算') }),
          bar(muted((report.tokens ?? 0).toLocaleString(), ' tokens'), muted(label('Peak ', '峰值 '), report.peak ?? 0,
            ' · ', label('Queue ', '排队 '), report.queued ?? 0)),
          bar(muted(label('Cache ', '缓存 '), report.cached ?? 0),
            muted(label('Delivered ', '投递 '), report.deliveries ?? 0, ' · ', label('Stale ', '过期 '), report.stale ?? 0))),
        current.text && (current.text.includes('![') ? showText(current.text)
          : el(MarkdownText, { text: current.text, labels: markdown, omitHtml: true })),
        tasks.length > 0 && el('div', null, el('strong', null, label('Investigations', '调查任务'), ' · ', tasks.length),
          ...roots.map(task => el(Branch, { key: task.id, entry: task, tasks, seen: [task.id] }))),
        current.write && muted(label('Launcher check', '启动时指定的检查'), ' · ', current.checkId),
        ...(report.checks ?? []).map((item, index) => el('div', { key: index, className: 'rr-bar' },
          el('span', null, status(item.phase)), badge(item.status), muted('exit ', item.exitCode ?? '—'))))
    }

    function Patch({ current, review, act, locked }) {
      const [armed, confirm] = useState(false)
      const undo = current.status === 'applied'
      if (!undo && current.status !== 'verified') return null
      if (current.large) return showText(label('Review this large patch in the CLI', '大补丁请在命令行复核') + ' · ' + current.id)
      if (!current.diff) return button(label('Review patch', '查看补丁'), review, locked)
      const title = undo ? label('Undo', '撤回') : label('Apply', '应用')
      return el('div', { className: 'rr-stack' },
        el('pre', { tabIndex: 0, dir: 'ltr' }, ...current.diff.split('\n').map((line, index) =>
          el('div', { key: index, className: line.startsWith('+') ? 'rr-plus' : line.startsWith('-') ? 'rr-minus' : '' }, line || ' '))),
        muted('SHA-256 · ', current.digest.slice(0, 16)),
        button(title, () => confirm(true), locked || !current.canTransfer),
        !current.canTransfer && muted(label('Reopen with the original edit permissions to continue.', '请使用原编辑权限重新启动。')),
        el(Modal, { open: armed, onClose: () => confirm(false), title, closeLabel: label('Close', '关闭'),
          description: label('This changes files in your workspace.', '此操作将修改当前工作区文件。'),
          footer: bar(button(label('Back', '返回'), () => confirm(false)),
            button(label('Confirm ', '确认') + title, () => {
              confirm(false)
              act({ action: undo ? 'undo' : 'apply', id: current.id, digest: current.digest })
            }, locked || !current.canTransfer, true)) },
        el('code', null, current.digest.slice(0, 16))))
    }

    function Composer({ state, resume, reset, act, locked, full }) {
      const field = useRef()
      const [task, setTask] = useState('')
      const [write, setWrite] = useState(false)
      const [single, setSingle] = useState(state.single)
      const [calls, setCalls] = useState(state.limits.calls)
      const [parallel, setParallel] = useState(state.limits.parallel)
      const [choice, setChoice] = useState(state.initial)
      const selected = resume ? state.current?.choice : choice
      useEffect(() => { if (resume) field.current?.focus() }, [resume])
      const check = (text, value, setter) => el(Checkbox, { label: text, checked: value, onChange: setter, disabled: locked })
      const preset = (name, prompt) => button(name, () => { setTask(prompt); field.current.focus() })
      const number = (name, value, setter, max) => el('label', null, name,
        el('input', { type: 'number', required: true, min: 1, max, value, disabled: locked, onChange: event => setter(event.target.value) }))
      const submit = async event => {
        event.preventDefault()
        if (locked || !task.trim()) return
        const ok = await act({ action: 'start', task, single, calls: Number(calls), parallel: Number(parallel),
          write: !resume && write, resume, choice: selected })
        if (ok) { setTask(''); setWrite(false); reset() }
      }
      return el('form', { onSubmit: submit },
        resume && bar(muted(label('Continuing ', '接续 '), resume.slice(0, 8)), button(label('New task', '新任务'), reset)),
        el('textarea', { ref: field, rows: 3, required: true, maxLength: 16000, value: task,
          'aria-label': label('Task', '任务'), placeholder: label('What should ReReAct investigate?', '需要 ReReAct 调查什么？'),
          onChange: event => setTask(event.target.value),
          onKeyDown: event => {
            if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) {
              event.preventDefault()
              event.currentTarget.form.requestSubmit()
            }
          } }),
        full && !task && !resume && el('div', { className: 'rr-presets' },
          preset(label('Explore project', '熟悉项目'), label('Trace the main entry point and explain how the pieces fit together. Cite files.', '从入口开始梳理项目结构，给出关键文件和调用关系。')),
          preset(label('Review tests', '检查测试覆盖'), label('Compare implementation and tests. Identify an uncovered behavior with file references.', '对照实现和测试，找出一个未覆盖的具体行为，标注文件。')),
          !single && preset(label('Trace in parallel', '并行调查'), label('Use rereact_investigate for independent questions about entry points and tests. Reconcile the evidence.', '用 rereact_investigate 分别调查入口和测试，核对证据后总结。'))),
        state.groups?.length > 0 && el('label', null, label('Review model', '复核模型'),
          el('select', { value: selected, disabled: locked || Boolean(resume),
            onChange: event => setChoice(event.target.value) },
          ...state.groups.map(group => el('optgroup', { key: group.name, label: group.name },
            ...group.models.map(model => el('option', { key: model.key, value: model.key },
              group.name + ' / ' + model.name)))))),
        section(label('Execution settings', '执行设置'),
          el('div', { className: 'rr-settings' },
          !state.single && check(label('Single session', '单会话'), single, setSingle),
          bar(number(label('Calls', '请求'), calls, setCalls, state.limits.calls),
            number(label('Slots', '并发'), parallel, setParallel, state.limits.parallel)),
          !resume && state.editable.length > 0 && el('div', { className: 'rr-targets' },
            check(label('Edit private copy', '编辑私有副本'), write, setWrite),
            showText(state.editable.join('\n')), muted(label('Launcher check', '启动时指定的检查'), ' · ', state.checkId)))),
        bar(muted(!resume && write ? label('Private copy', '私有副本') : label('Read only', '只读'),
          ' · ', single ? label('Single', '单会话') : label('Adaptive', '按需调查'),
          full && ' · ', full && label('Ctrl / ⌘ + Enter', 'Ctrl / ⌘ + Enter')),
        el(Button, { type: 'submit', variant: 'primary', disabled: locked || !task.trim() },
          resume ? label('Continue', '继续') : label('Run', '运行'))))
    }

    function Panel({ full = false }) {
      const [state, setState] = useState(null)
      const [error, setError] = useState('')
      const [posting, setPosting] = useState(false)
      const [resume, setResume] = useState()
      const request = useRef(0)
      const sending = useRef(false)
      const current = state?.current
      async function refresh(id, review, input) {
        if (sending.current) return false
        const turn = ++request.current
        const options = { headers: { 'X-ReReAct': '1' }, cache: 'no-store', signal: AbortSignal.timeout(12000) }
        if (input) {
          sending.current = true
          setPosting(true)
          options.method = 'POST'
          options.headers['Content-Type'] = 'application/json'
          options.body = JSON.stringify(input)
        }
        try {
          const query = new URLSearchParams()
          if (id) query.set('id', id)
          if (review) query.set('review', '1')
          const response = await fetch('/rereact/panel?' + query, options)
          if (turn !== request.current) return false
          if (!response.ok) throw Error(String(response.status))
          const next = await response.json()
          if (turn !== request.current) return false
          setState(next)
          setError('')
          return true
        } catch (problem) {
          if (turn === request.current) setError(problem.message === '409'
            ? label('Run or workspace changed. Refresh before retrying.', '运行状态或工作区已变更，请先刷新。')
            : label('Panel unavailable. Check the local DSH connection.', '面板不可用，请检查本地 DSH 连接。'))
          return false
        } finally {
          if (input) { sending.current = false; setPosting(false) }
        }
      }
      useEffect(() => {
        refresh()
        return () => { request.current++ }
      }, [])
      useEffect(() => {
        if (!state?.busy || posting || error) return
        const timer = setTimeout(() => refresh(current?.id, Boolean(current?.diff)), 850)
        return () => clearTimeout(timer)
      }, [state, posting, error])
      const act = input => refresh(null, false, input)
      const locked = posting || Boolean(state?.busy) || Boolean(error)
      return el('section', { className: 'rrp', 'aria-label': 'ReReAct', 'data-rereact': '' },
        el('style', null, styles),
        bar(el('div', null, full && el('h1', null, 'ReReAct'),
          state && muted(state.workspace, !state.initial && ' / ', !state.initial && state.model)),
          button(label('Refresh', '刷新'), () => refresh(), posting)),
        error && el('div', { role: 'alert' }, error),
        !state && !error && muted(label('Connecting…', '正在连接…')),
        state && el('div', { className: 'rr-stack' },
          el('strong', null, label('Standard chat', '普通对话'), ' · ', state.strategy,
            state.local && label(' · Local GPU', ' · 本地 GPU'),
            state.guided && label(' · Guided (experimental)', ' · 引导模式（实验）')),
          muted(full ? label('Use New session to code with DSH workspace permissions. This form runs a separate review in the launcher workspace.',
            '新建会话即可按 DSH 工作区权限编程。下方表单用于单独复核启动目录中的任务。')
            : label('Chat uses DSH permissions. The review settings below only apply to this form.',
              '聊天按 DSH 权限运行。下方复核设置仅适用于此表单。'))),
        state && el(Composer, { state, resume, reset: () => setResume(), act, locked, full }),
        state && full && !current && el('div', { className: 'rr-stage' },
          el('div', null, el('strong', null, label('Request budget', '请求预算')),
            muted(state.limits.calls, label(' calls per run, shared across sessions.', ' 次请求，由所有会话共享。'))),
          el('div', null, el('strong', null, label('Investigations', '调查任务')),
            muted(state.single ? label('Single session', '单会话') : label('Up to ', '最多 '), !state.single && state.limits.parallel,
              !state.single && label(' concurrent streams. Expand sources as results arrive.', ' 路并发，证据返回后可展开来源。'))),
          el('div', null, el('strong', null, label('Workspace', '工作区')),
            muted(state.editable.length ? label('Review verified patches before applying.', '候选补丁通过验证后由你复核应用。')
              : label('Read only. Edits are disabled for this workspace.', '只读模式。当前工作区未授权编辑。')))),
        state?.busy && current?.id !== state.busy && button(label('Show active run', '查看运行中的任务'), () => refresh(state.busy)),
        current && el('div', { className: 'rr-run', key: current.id },
          el('select', { 'aria-label': label('Run history', '运行记录'), value: current.id, disabled: posting,
            onChange: event => { setResume(); refresh(event.target.value) } },
          ...state.history.map(row => el('option', { key: row.id, value: row.id },
            new Date(row.started).toLocaleTimeString() + ' · ' + row.title))),
          bar(el('span', { role: 'status' }, badge(current.status)),
            muted(current.choice ?? current.model, ' · ', current.id.slice(0, 8)),
            current.status === 'read-only' && button(label('Resume', '接续'), () => setResume(current.id), locked || !current.canResume),
            state.busy === current.id && button(label('Cancel', '取消'), () => act({ action: 'cancel', id: current.id }),
              posting || current.status === 'canceling')),
          current.status === 'read-only' && !current.canResume &&
            muted(label('The original model or endpoint is unavailable. Start a new task.',
              '原模型或服务地址不可用，请新建任务。')),
          current.status === 'failed' && el('div', { role: 'alert' },
            label('Check model, budget and verification logs.', '请检查模型、预算和验证日志。')),
          section(label('Task', '任务'), showText(current.task)),
          el(Telemetry, { current }),
          el(Patch, { key: current.status, current, review: () => refresh(current.id, true), act, locked })))
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id: 'rereact', order: 10, label: () => 'ReReAct',
        }, ({ size = 18 }) => el('svg', { width: size, height: size, viewBox: '0 0 24 24',
          fill: 'none', stroke: 'currentColor', strokeWidth: 1.75, 'aria-hidden': true },
        el('circle', { cx: 5, cy: 12, r: 3 }), el('circle', { cx: 19, cy: 5, r: 3 }),
        el('circle', { cx: 19, cy: 19, r: 3 }), el('path', { d: 'M8 12h2c3 0 2-7 6-7M10 12c3 0 2 7 6 7' }))))
        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: 'rereact' },
          () => el('div', { className: 'rr-page' }, el(Panel, { full: true }))))
        const name = 'conversation.session.panel.section'
        ctx.slots.inject(name, () => ctx.slots.register({
          name, id: 'rereact', order: 80, label: () => 'ReReAct',
        }, Panel))
      },
    }
  },
})
