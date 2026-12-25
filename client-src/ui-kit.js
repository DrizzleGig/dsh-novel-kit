// 纯展示和选区工具：不读账本、不调 remote、不改编辑器状态。
//
// 这个文件既被测试直接 import，也会被 scripts/build-client.mjs 内联进 client.js
// 的 NK:UIKIT 块（内联时去掉 export）。新增函数请保持「只依赖入参」。
// textarea 把 CRLF 显示为 LF。先映射回原稿偏移，替换时保留缩进、空行和选区外的每个字符。
export function trialRanges(original, start, end) {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start) return []
  const normalized = original.replace(/\r\n?/g, '\n')
  if (end > normalized.length) return []
  const offsets = [0]
  for (let i = 0; i < original.length;) {
    i += original[i] === '\r' && original[i + 1] === '\n' ? 2 : 1
    offsets.push(i)
  }
  const parts = []
  for (const line of normalized.slice(start, end).matchAll(/[^\n]+/g)) {
    const text = line[0].trim()
    if (!text) continue
    const at = start + line.index + line[0].indexOf(text)
    if (/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/.test(text)) throw new Error('选区切断了一个字符，请重新框选。')
    parts.push({ at: offsets[at], end: offsets[at + text.length], text })
  }
  return parts
}

export function mergeTrial(original, ranges, suggestions, picked) {
  let text = original
  for (let i = ranges.length - 1; i >= 0; i--) {
    if (!picked.includes(i)) continue
    const row = ranges[i]
    if (text.slice(row.at, row.end) !== row.text || !suggestions[i]?.trim()) throw new Error('选段已变化，请重新比较。')
    text = text.slice(0, row.at) + suggestions[i] + text.slice(row.end)
  }
  return text
}

export function trialDifference(from, to) {
  const a = Array.from(from), b = Array.from(to)
  let start = 0, end = 0
  while (start < a.length && a[start] === b[start]) start++
  while (end < Math.min(a.length, b.length) - start && a[a.length - end - 1] === b[b.length - end - 1]) end++
  return [a, b].map(s => [s.slice(0, start).join(''), s.slice(start, s.length - end).join(''), s.slice(s.length - end).join('')])
}

export function createUiKit({ h, c } = {}) {
  function fmtNum(value) {
    const number = Number(value)
    if (!Number.isFinite(number)) return String(value ?? '—')
    return number.toLocaleString('zh-CN')
  }

  function pageStat(label, value, tone) {
    return h('div', { className: 'nk-stat' },
      h('div', { className: 'nk-stat-label' }, label),
      h('div', { className: 'nk-stat-value' + (tone ? ' ' + tone : '') }, typeof value === 'number' ? fmtNum(value) : String(value)))
  }

  function inlineEmpty(text) {
    return h('div', { className: 'nk-tiny', style: { padding: '12px 2px' } }, text)
  }

  function badge(text, tone) {
    return h('span', { className: 'nk-badge' + (tone ? ' ' + tone : '') }, text)
  }

  /** 一段「主文案 + 附注」的紧凑行；没有附注时只出主文案。 */
  function metaLine(text, hint) {
    return h('div', { className: 'nk-tiny', style: { lineHeight: 1.7 } },
      String(text ?? ''),
      hint ? h('span', { style: { marginLeft: 8, color: c.faint } }, String(hint)) : null)
  }

  return { fmtNum, pageStat, inlineEmpty, badge, metaLine }
}
