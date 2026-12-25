// 由构建脚本内联到工作台。选区与候选只在这个对话框中保留，采纳只改变编辑器。
let trialSequence = 0
function SelectionTrial({ trial, remote, current, close, enabled, enable, gateError }) {
  const presets = [
    ['人物对白', '让对话更符合人物的语气和当下情绪，保留弦外之音。'],
    ['收紧节奏', '删去重复解释，用动作和具体细节推进，保留叙事节奏。'],
    ['加强画面', '补足可感知的动作与环境细节，避免堆砌修饰词。'],
    ['自定要求', ''],
  ]
  const [intent, setIntent] = React.useState(presets[0][1])
  const [components, setComponents] = React.useState([])
  const [view, setView] = React.useState(null)
  const [stage, setStage] = React.useState('edit')
  const [suggestions, setSuggestions] = React.useState([])
  const [picked, setPicked] = React.useState([])
  const [notice, setNotice] = React.useState('')
  const [error, setError] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const modal = React.useRef(null), body = React.useRef(null)
  const run = React.useRef(null), alive = React.useRef(false), lock = React.useRef(false)
  const live = React.useRef(null)
  live.current = { current, close }
  const { request, sessionId, ranges } = trial
  const props = () => ({ ...request, intent, components })
  const changed = suggestions.map((s, i) => s !== ranges[i].text ? i : -1).filter(i => i >= 0)
  function stop() {
    if (!run.current) return
    const runId = run.current
    run.current = null
    Promise.resolve(remote.cancelTrial(sessionId, { runId })).catch(() => {})
  }
  function dismiss() {
    alive.current = false
    stop()
    live.current.close()
  }
  function check() {
    if (!alive.current || !live.current.current()) throw new Error('原稿或章节已变化，请重新选择并比较。')
  }
  async function perform(action) {
    if (lock.current) return
    lock.current = true
    setBusy(true)
    setError('')
    setNotice('')
    try {
      check()
      await action()
    } catch (e) {
      if (alive.current) setError(e.message || '试写未完成，原文保留。')
    } finally {
      lock.current = false
      if (alive.current) setBusy(false)
    }
  }
  async function preview(ready) {
    await perform(async () => {
      const result = unwrap(await remote.previewTrial(sessionId, props()))
      check()
      setView(result)
      setStage(ready ? 'ready' : 'edit')
    })
  }
  React.useEffect(() => {
    alive.current = true
    const el = modal.current
    if (!el.open) el.showModal()
    preview(false)
    return () => {
      alive.current = false
      stop()
      el.close()
    }
  }, [])
  React.useEffect(() => { if (body.current) body.current.scrollTop = 0 }, [stage])
  function generate(event) {
    // 预览和发送按钮在同一位置，连点预览时第二次点击不能触发模型调用。
    if (event.detail > 1) return
    perform(async () => {
      const runId = 'trial-' + Date.now().toString(36) + '-' + (++trialSequence)
      run.current = runId
      try {
        const reply = unwrap(await remote.generateTrial(sessionId, { ...props(), runId, proof: view.proof }))
        check()
        if (reply.proof !== view.proof || reply.paragraphs?.length !== ranges.length) throw new Error('候选与试写范围不匹配。')
        setSuggestions(reply.paragraphs)
        setPicked([])
        setStage('compare')
      } finally { run.current = null }
    })
  }
  function adopt() {
    perform(async () => {
      const verified = unwrap(await remote.previewTrial(sessionId, { ...props(), proof: view.proof }))
      check()
      if (verified.proof !== view.proof) throw new Error('依据发生变化，请返回重新预览。')
      live.current.close(mergeTrial(trial.original, ranges, suggestions, picked))
    })
  }
  async function copy(text) {
    setNotice('')
    try {
      await navigator.clipboard.writeText(text)
      setNotice('候选已复制，正文未改动。')
    } catch {
      setNotice('无法访问剪贴板，请选中候选文字后手动复制。')
    }
  }
  const button = (label, fn, primary = false, disabled = false) => h('button', {
    type: 'button', className: 'nk-btn' + (primary ? ' primary' : ''), disabled, onClick: fn,
  }, label)
  function configure() {
    return h('div', null,
      h('div', { className: 'nk-trial-label' }, '这次想怎么改'),
      h('div', { className: 'nk-trial-choices' }, presets.map(([name, goal]) =>
        h('button', { key: name, type: 'button', disabled: busy, 'aria-pressed': goal ? intent === goal : !presets.slice(0, 3).some(p => p[1] === intent),
          onClick: () => { setIntent(goal); if (!goal) modal.current.querySelector('textarea').focus() } }, name))),
      h('textarea', { className: 'nk-input', rows: 2, 'aria-label': '试写要求', maxLength: 360, value: intent, disabled: busy,
        placeholder: '例如，让他故意避开关于那封信的问题。', onChange: e => setIntent(e.target.value) }),
      h('div', { className: 'nk-trial-label' }, '附带的本章依据', h('small', null, components.length ? '已选 ' + components.length + ' 项' : '默认不附带')),
      view?.available.length ? h('div', { className: 'nk-trial-choices' }, view.available.map(s =>
        h('button', { type: 'button', key: s.component, disabled: busy, 'aria-pressed': components.includes(s.component),
          onClick: () => setComponents(prev => prev.includes(s.component) ? prev.filter(k => k !== s.component) : [...prev, s.component]) },
        s.label + ' · ' + s.text.length + ' 字'))) : h('small', null, busy ? '正在核对资料…' : '当前没有可附带的简报内容。'),
      h('div', { className: 'nk-trial-label' }, '选中的原文'),
      h('div', { className: 'nk-trial-excerpt' }, ranges.map((r, i) => h('p', { key: i }, r.text))))
  }
  function payload() {
    return h('div', null,
      h('div', { className: 'nk-trial-label' }, '所选模型', h('small', null, view.route ? view.route.provider + ' / ' + view.route.model : '尚未选择模型')),
      h('p', { className: 'nk-trial-hint' }, '独立请求，可能产生模型费用。插件只发送下方选段、要求和勾选的简报，不附带对话历史或工具。'),
      h('div', { className: 'nk-trial-label' }, '试写要求'), h('p', null, intent.trim()),
      h('div', { className: 'nk-trial-label' }, '发送的选段'),
      h('div', { className: 'nk-trial-excerpt' }, ranges.map((r, i) => h('p', { key: i }, r.text))),
      h('div', { className: 'nk-trial-label' }, components.length ? '附带的简报原句' : '不附带本章依据'),
      view.available.filter(s => components.includes(s.component)).map(s => h('section', { key: s.component, className: 'nk-trial-excerpt' },
        h('b', null, s.label), h('pre', null, s.text))),
      h('details', null, h('summary', null, '查看完整请求原文'), h('pre', null, view.system), h('pre', null, view.prompt)),
      !enabled ? h('p', { className: 'nk-trial-hint' }, '请先开启当前会话的小说 AI 工具。开启后仍需单独确认本次请求。') : null)
  }
  function compare() {
    return h('div', null,
      h('p', { className: 'nk-trial-hint' }, changed.length ? '勾选要采纳的段落。其余保留原文，采纳后请核对再保存。' : '试写结果和原文相同。'),
      ranges.map(({ text }, i) => {
        const parts = trialDifference(text, suggestions[i])
        const same = !changed.includes(i)
        return h('section', { className: 'nk-trial-row', key: i, 'data-picked': picked.includes(i) },
          h('div', { className: 'nk-trial-label' },
            h('label', null, h('input', { type: 'checkbox', checked: picked.includes(i), disabled: same || busy,
              onChange: () => setPicked(prev => prev.includes(i) ? prev.filter(k => k !== i) : [...prev, i]) }),
            same ? '第 ' + (i + 1) + ' 段未变' : '采纳第 ' + (i + 1) + ' 段'),
            button('复制第 ' + (i + 1) + ' 段', () => copy(suggestions[i]))),
          h('div', { className: 'nk-trial-pair' }, parts.map(([lead, delta, tail], j) =>
            h('div', { key: j }, h('small', null, j ? '候选' : '原文'),
              h('p', null, lead, delta ? h('mark', null, delta) : null, tail)))))
      }),
      h('details', null, h('summary', null, '本次试写请求原文'), h('pre', null, view.system), h('pre', null, view.prompt)))
  }
  return h('dialog', { ref: modal, className: 'nk-trial', 'aria-label': '选段试写',
    onCancel: e => { e.preventDefault(); dismiss() } },
    h('header', null,
      h('div', null, h('small', null, request.book + ' · 第 ' + request.chapter + ' 章 · ' + ranges.length + ' 段'),
        h('h2', { className: 'nk-h2' }, stage === 'edit' ? '选段试写' : stage === 'ready' ? '发送前核对' : '逐段比较')),
      button(stage === 'compare' ? '放弃候选' : busy && stage === 'ready' ? '停止试写' : '取消', dismiss)),
    h('div', { className: 'nk-trial-body', ref: body }, stage === 'edit' ? configure() : stage === 'ready' ? payload() : compare()),
    error || gateError || notice ? h('div', { className: 'nk-trial-feedback', role: error || gateError ? 'alert' : 'status' },
      [error || gateError, notice].filter(Boolean).join(' ')) : null,
    h('footer', null,
      stage !== 'edit' ? button('调整要求', () => { setError(''); setNotice(''); setStage('edit') }, false, busy) : null,
      stage === 'edit' ? button('预览发送内容', () => preview(true), true, busy || !intent.trim()) :
        stage === 'ready' ? (enabled ? button(busy ? '正在试写…' : '确认试写', generate, true, busy || !view.route) :
          button('仅开启本会话 AI 工具', enable, true, busy)) :
          button(busy ? '正在核对…' : '采纳所选（' + picked.length + '）', adopt, true, busy || !picked.length || !!error)))
}
