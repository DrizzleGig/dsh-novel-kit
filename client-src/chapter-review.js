// 回查不切换主编辑器或活动章节。关闭后由工作台按原选区恢复位置。
function ChapterLookup({ context, remote, close }) {
  const modal = React.useRef(null), body = React.useRef(null), hit = React.useRef(null), serial = React.useRef(0)
  const [number, setNumber] = React.useState('')
  const [page, setPage] = React.useState(null)
  const [error, setError] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [term, setTerm] = React.useState('')
  const [index, setIndex] = React.useState(0)
  React.useEffect(() => {
    const el = modal.current
    el.showModal()
    el.querySelector('input').focus()
    return () => { serial.current++; el.close() }
  }, [])
  async function jump(n) {
    const seq = ++serial.current
    setError('')
    setPage(null)
    setIndex(0)
    setBusy(false)
    if (!Number.isSafeInteger(n) || n < 1) return setError('请输入有效章号。')
    setBusy(true)
    setNumber(String(n))
    try {
      const result = unwrap(await remote.getDraft(context.sessionId, { book: context.book, bodyChapter: n }))
      if (serial.current !== seq) return
      if (!result?.draft?.readOnly || result.draft.book !== context.book || result.draft.chapter !== n) {
        throw new Error(result?.message || '没有读到对应章节的定稿。')
      }
      setPage(result.draft)
    } catch (err) {
      if (serial.current === seq) setError('第 ' + n + ' 章 · ' + err.message)
    } finally {
      if (serial.current === seq) setBusy(false)
    }
  }
  const needle = term.trim()
  const matches = React.useMemo(() => {
    const result = []
    if (!page || !needle) return result
    let pos = page.text.indexOf(needle)
    while (pos !== -1) { result.push(pos); pos = page.text.indexOf(needle, pos + needle.length) }
    return result
  }, [page, needle])
  const at = matches[index]
  React.useEffect(() => {
    if (hit.current) hit.current.scrollIntoView({ block: 'center' })
    else if (body.current) body.current.scrollTop = 0
  }, [index, page, needle])
  const btn = (text, fn, disabled) => h('button', { type: 'button', className: 'nk-btn', onClick: fn, disabled }, text)
  return h('dialog', { ref: modal, className: 'nk-trial nk-lookup', 'aria-label': '长篇回查', onCancel: e => { e.preventDefault(); close() } },
    h('header', null, h('div', null, h('small', null, context.book + ' · 只读定稿'), h('h2', { className: 'nk-h2' }, '长篇回查')),
      btn('返回第 ' + context.chapter + ' 章', () => close())),
    h('div', { className: 'nk-lookup-controls' },
      h('form', { onSubmit: e => { e.preventDefault(); jump(Number(number)) } },
        h('input', { className: 'nk-input', type: 'number', inputMode: 'numeric', min: 1, step: 1, value: number,
          placeholder: '输入章号', 'aria-label': '回查章号', onChange: e => setNumber(e.target.value) }),
        h('button', { type: 'submit', className: 'nk-btn primary' }, '查看定稿'),
        btn('上一章', () => jump(page.chapter - 1), !page || page.chapter <= 1),
        btn('下一章', () => jump(page.chapter + 1), !page)),
      page ? h('div', null,
        h('input', { className: 'nk-input', type: 'search', placeholder: '查找伏笔或人物', 'aria-label': '在定稿中查找', value: term,
          onChange: e => { setTerm(e.target.value); setIndex(0) },
          onKeyDown: e => { if (e.key === 'Enter' && matches.length) setIndex((index + 1) % matches.length) } }),
        needle ? h('small', { role: 'status' }, matches.length ? (index + 1) + ' / ' + matches.length : '未找到') : null,
        btn('下一处', () => setIndex((index + 1) % matches.length), matches.length < 2)) : null),
    h('div', { ref: body, className: 'nk-trial-body' },
      error ? h('div', { role: 'alert' }, error) : busy ? '正在读取…' : !page ?
        h('p', { className: 'nk-trial-hint' }, '输入章号可打开近期目录以外的定稿。原稿和光标保留在第 ' + context.chapter + ' 章。') :
        h('article', null, h('h3', null, page.name.replace(/\.md$/i, '')),
          h('p', { className: 'nk-lookup-text' }, at == null ? page.text :
            [page.text.slice(0, at), h('mark', { key: at, ref: hit }, needle), page.text.slice(at + needle.length)]))))
}

function ChapterReview({ context, remote, close }) {
  const modal = React.useRef(null), body = React.useRef(null), alive = React.useRef(false), locked = React.useRef(false)
  const [review, setReview] = React.useState(null)
  const [choices, setChoices] = React.useState({})
  const [archive, setArchive] = React.useState(false)
  const [confirm, setConfirm] = React.useState(false)
  const [discard, setDiscard] = React.useState(false)
  const [leaving, setLeaving] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  const [cards, setCards] = React.useState([])
  const [kind, setKind] = React.useState('fact')
  const [gist, setGist] = React.useState('')
  const [quote, setQuote] = React.useState(context.quote || '')
  const [saved, setSaved] = React.useState(false)
  const labels = { fact: '新增事实', relationship: '关系变化', conflict: '待决矛盾' }
  const button = (label, fn, primary = false, disabled = false) => h('button', {
    type: 'button', className: 'nk-btn' + (primary ? ' primary' : ''), onClick: fn, disabled: busy || disabled,
  }, label)
  const target = { book: context.book, chapter: context.chapter, expectedVersion: context.version,
    expectedDraftHash: context.hash, ...(context.readOnly ? { bodyChapter: context.chapter } : { chapterSessionId: context.id }) }
  function dismiss() {
    if (locked.current) return
    if (leaving) { setLeaving(false); return }
    if (review && !review.pending && !review.completed &&
        (cards.length || gist.trim() || quote !== (context.quote || '') && quote.trim())) {
      setLeaving(true)
      return
    }
    close(saved)
  }
  async function perform(action, args = {}) {
    if (locked.current) return
    locked.current = true
    setBusy(true)
    setError('')
    try {
      const next = unwrap(await remote[action](context.sessionId, { ...target, ...args }))
      if (!alive.current) return
      setReview(next)
      if (!next.pending || next.id !== review?.id) setChoices({})
      setArchive(false)
      setConfirm(false)
      setDiscard(false)
      if (action !== 'getFinishReview') setSaved(true)
      if (body.current) body.current.scrollTop = 0
    } catch (err) {
      if (alive.current) {
        setError(err.message)
        setConfirm(false)
      }
    } finally {
      locked.current = false
      if (alive.current) setBusy(false)
    }
  }
  React.useEffect(() => {
    const el = modal.current
    alive.current = true
    el.showModal()
    perform('getFinishReview')
    return () => { alive.current = false; el.close() }
  }, [])
  function add() {
    if (!quote.trim() || !context.text.includes(quote)) return setError('请粘贴当前正文里逐字一致的引句。')
    if (!gist.trim()) return setError('请写明这条信息。')
    setCards([...cards, { kind, gist: gist.trim(), quote }])
    setQuote('')
    setGist('')
    setError('')
  }
  function manual() {
    return h('div', null,
      h('h3', null, '还没有待复核的提取结果'),
      h('p', null, '回到对话，请 AI 根据已保存稿提取事实、关系变化和矛盾，附上原文并调用 novel_chapter_finish。提交后再打开「收尾复核」。'),
      h('div', { className: 'nk-trial-label' }, '也可以手动整理'),
      cards.map((item, i) => h('div', { className: 'nk-review-line', key: i }, labels[item.kind] + ' · ' + item.gist,
        button('移除第 ' + (i + 1) + ' 条', () => setCards(cards.filter((_, j) => i !== j))))),
      h('div', { className: 'nk-trial-choices' }, Object.entries(labels).map(([key, label]) =>
        h('button', { type: 'button', key, disabled: busy, 'aria-pressed': kind === key, onClick: () => setKind(key) }, label))),
      h('input', { className: 'nk-input', 'aria-label': '候选内容', placeholder: '这章新增或改变了什么？', value: gist, maxLength: 500, disabled: busy, onChange: e => setGist(e.target.value) }),
      h('textarea', { className: 'nk-input', 'aria-label': '正文引句', placeholder: '粘贴正文原句，也可以先选中文字再打开复核', value: quote, disabled: busy, onChange: e => setQuote(e.target.value) }),
      button('加入列表', add),
      h('p', { className: 'nk-trial-hint' }, '手动整理会按非空行建立段落映射，不调用模型。生成清单后仍需逐条复核并确认收尾。'))
  }
  const pending = review?.pending
  const completed = review?.completed
  const items = pending ? review.items : review?.receipt?.items ?? []
  const remaining = pending ? items.filter(r => !choices[r.id]).length : 0
  const needsArchive = pending && review.replacing.length > 0
  function row(item, i) {
    const conflict = item.kind === 'conflict'
    const choice = choices[item.id]
    const action = (value, name) => h('button', { type: 'button', disabled: busy || discard, 'aria-label': name, 'aria-pressed': choice === value,
      onClick: () => { setChoices(prev => ({ ...prev, [item.id]: value })); setConfirm(false) } }, name)
    return h('article', { key: item.id || i, className: 'nk-trial-row', 'data-picked': choice && choice !== 'skip',
      'data-unchecked': pending && !choice },
      h('div', { className: 'nk-trial-label' }, labels[item.kind], h('small', null, pending ? choice ? '已选择' : '待确认' : conflict ? '待核线索' : '已记住')),
      h('p', { className: 'nk-review-gist' }, item.gist),
      item.prior ? h('p', { className: 'nk-trial-hint' }, '相关旧记忆 · 第 ' + item.prior.chapter + ' 章 · ' + item.prior.text) : null,
      h('blockquote', null, item.quote),
      pending ? h('div', { className: 'nk-trial-choices' }, action(conflict ? 'track' : 'keep', conflict ? '留作待核' : '记住'), action('skip', '跳过')) : null)
  }
  function checklist() {
    const counts = key => items.filter(r => r.kind === key).length
    const confirmLabel = (label, checked, change) => h('label', { className: 'nk-review-check' },
      h('input', { type: 'checkbox', disabled: busy, checked, onChange: e => change(e.target.checked) }), label)
    if (completed && !review.receipt) return h('p', null, '该版本没有可核对的收尾记录。')
    return h('div', null,
      h('div', { className: 'nk-review-summary' }, Object.keys(labels).map(key => h('span', { key }, labels[key], h('strong', null, counts(key))))),
      h('p', { className: 'nk-trial-hint' }, pending
        ? (review.source === 'model' ? 'AI 提取' : '作者整理') + ' · 草稿 v' + review.version + ' · ' + review.segmentCount + ' 段。矛盾只保留为待核线索，不写入事实记忆。'
        : '已记住 ' + review.receipt.remembered + ' 条 · 待核 ' + review.receipt.tracked + ' 条 · 跳过 ' + review.receipt.skipped + ' 条。'),
      !items.length ? h('p', null, '本次没有新增记忆条目。') : items.map(row),
      needsArchive ? h('section', { className: 'nk-trial-row' },
        h('b', null, '修订将替换本章旧记录'), review.replacing.map((s, i) => h('p', { key: i }, s)),
        confirmLabel('已核对，允许把以上旧记录转入修订历史', archive, v => { setArchive(v); setConfirm(false) })) : null,
      pending && !remaining && (!needsArchive || archive) ? confirmLabel(
        '确认将草稿 v' + review.version + ' 写入第 ' + context.chapter + ' 章正文，并按以上选择更新记忆', confirm, setConfirm) : null)
  }
  return h('dialog', { ref: modal, className: 'nk-trial nk-review', 'aria-label': '收尾复核',
    onCancel: e => { e.preventDefault(); dismiss() } },
    h('header', null, h('div', null, h('small', null, context.book + ' · 第 ' + context.chapter + ' 章'),
      h('h2', { className: 'nk-h2' }, completed ? '收尾记录' : '收尾复核')), button('返回正文', dismiss)),
    h('div', { ref: body, className: 'nk-trial-body' },
      !review ? (busy ? '正在核对章节…' : null) : completed || pending ? checklist() : manual()),
    error ? h('div', { role: 'alert', className: 'nk-trial-feedback' }, error) : null,
    leaving ? h('footer', null,
      h('span', { role: 'alert' }, '手动整理的内容还没生成清单，离开会丢失。'),
      button('继续整理', () => setLeaving(false)),
      button('放弃并返回', () => close(saved))) : discard ? h('footer', null,
      h('span', { role: 'status' }, '退回后可重新提取。正文、草稿和记忆均会保留。'),
      button('取消', () => setDiscard(false)),
      button('确认退回', () => perform('discardFinishReview', {
        expectedRevision: review.revision, reviewId: review.id, confirmDiscard: true,
      }), true)) : !completed ? h('footer', null,
      pending ? remaining ? button('待确认 ' + remaining + ' 条', () =>
        body.current.querySelector('[data-unchecked=true]')?.scrollIntoView({ block: 'center' })) :
        h('span', { role: 'status' }, confirm ? '已逐条核对' : '请在末尾勾选确认') : null,
      pending && !error ? button('退回清单', () => { setConfirm(false); setDiscard(true) }) :
        button('刷新候选', () => perform('getFinishReview')),
      pending ? button('确认收尾', () => perform('confirmFinishReview', {
        expectedRevision: review.revision, reviewId: review.id, choices, confirmArchive: archive, confirm,
      }), true, !confirm || !!remaining || (needsArchive && !archive)) :
        button(cards.length ? '生成复核清单' : '不新增记忆，进入复核', () => perform('prepareFinishReview', {
          expectedRevision: review.revision, cards,
        }), true, !review || !!gist.trim() || !!quote.trim())) : null)
}
