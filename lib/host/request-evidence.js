import path from 'node:path'

// 只留本插件自己返回的有限文本。按会话、工作区、作品比对，不复制用户消息或其他工具内容。
export function createRequestEvidence() {
  const sessions = new Map()
  function remember({ id, callId, root, name, args, value, text, queryTrace = {} }) {
    if (!id || !callId || value?.ok !== true || !text || text.length > 12000) return
    const brief = value.context?.segments && value.session
    const query = name === 'novel_query' && ['memory', 'canon', 'style'].includes(args.view)
    const source = name === 'novel_canon' && args.action === 'read'
    if (!brief && !query && !source && !value.styleHint) return
    const state = sessions.get(id) ?? { calls: new Map(), last: null }
    sessions.set(id, state)
    const entries = []
    for (const { key, component, at, end } of value.context?.entries ?? []) {
      const line = value.context.segments.find(segment => segment.component === component)?.markdown?.slice(at, end)
      if (line && text.includes(line)) entries.push({ key, line })
    }
    if (query && args.view === 'memory') {
      for (const card of value.hits ?? value.cards ?? []) {
        if (card.id && text.includes(JSON.stringify(card))) entries.push({ key: 'memory:' + card.id, line: JSON.stringify(card) })
      }
    }
    if (query && args.view === 'canon') {
      for (const [group, keys] of Object.entries(queryTrace.canonKeys ?? {})) {
        const list = value[group]
        if (!Array.isArray(list) || list.length !== keys.length) continue
        const prefix = '"' + group + '":['
        const start = text.indexOf(prefix)
        if (start < 0) continue
        let at = start + prefix.length
        for (let i = 0; i < keys.length; i++) {
          const line = JSON.stringify(list[i])
          if (!text.startsWith(line, at)) break
          entries.push({ key: keys[i], line })
          at += line.length + 1
        }
      }
    }
    const result = {
      entries,
      tool: name, kind: brief ? 'brief' : query ? args.view : source ? 'source' : 'style',
      book: value.session?.book ?? args.book ?? null,
      bookId: value.session?.bookId ?? queryTrace.bookId ?? null, sourceId: source ? args.source_id : null,
      chapter: value.session?.chapter ?? value.basisChapter ?? args.chapter ?? null,
      chapterSessionId: value.session?.id ?? null,
      fingerprint: value.context?.fingerprint ?? null,
      at: new Date().toISOString(), text,
    }
    state.calls.set(callId, { result, root: path.resolve(root), confirmed: null })
    if (state.calls.size > 48) state.calls.delete(state.calls.keys().next().value)
  }
  function observe(options) {
    const state = sessions.get(options?.sessionId)
    if (!state || !Array.isArray(options.messages) || options.signal?.aborted) return
    const last = { at: new Date().toISOString(), hits: new Set() }
    for (const message of options.messages) {
      if (message.role !== 'tool' || message.isError) continue
      const call = state.calls.get(message.toolCallId)
      if (!call || !Array.isArray(message.content)) continue
      if (!message.content.some(part => part.type === 'text' && part.text === call.result.text)) continue
      last.hits.add(message.toolCallId)
      call.confirmed = last.at
    }
    state.last = last
  }
  function inspect(id, root, basis) {
    const state = sessions.get(id)
    if (!state) return { at: null, records: [] }
    const records = []
    for (const [callId, call] of state.calls) {
      const item = call.result
      if (call.root !== path.resolve(root)) continue
      if (item.kind === 'source') {
        if (!item.sourceId || item.sourceId !== basis.sourceId || (item.book && item.book !== basis.book)) continue
      } else if (item.book !== basis.book || (item.bookId && item.bookId !== basis.bookId)) continue
      records.push({ ...item, lastSeen: call.confirmed, present: state.last?.hits.has(callId) === true })
    }
    return { at: records.length ? state.last?.at ?? null : null, records: records.reverse() }
  }
  return { remember, observe, inspect, drop: id => sessions.delete(id), clear: () => sessions.clear() }
}
