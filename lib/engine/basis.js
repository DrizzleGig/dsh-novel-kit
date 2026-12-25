// 只按作品已经记录的章号划界。引文的原著章号不是本作的公开时间。
import { sha256 } from '../storage/atomic-json.js'
import { stableStringify } from './canon.js'

export function chapterNumber(value) {
  const match = /^(?:ch|第)?\s*(\d+)\s*章?$/iu.exec(String(value ?? '').trim())
  return match ? Number(match[1]) : null
}

export function boundaryReason(item, chapter, secret = false) {
  if (!item || typeof item !== 'object') return secret ? 'private' : ''
  for (const key of ['publicAtChapter', 'fromChapter', 'revealedAtChapter', 'introducedAtChapter', 'chapter']) {
    if (item[key] == null || item[key] === '') continue
    const n = chapterNumber(item[key])
    if (n === null) return 'unknown'
    if (n > chapter) return 'future'
  }
  if (secret && !chapterNumber(item.publicAtChapter)) return 'private'
  return ''
}

export function memoryReason(item, chapter, excluded) {
  const state = item.lifecycle?.status ?? item.status
  if (['forgotten', 'superseded', 'stale', 'revoked', 'archived'].includes(state)) return 'inactive'
  if (!chapterNumber(item.chapter)) return 'unknown'
  return boundaryReason(item, chapter) || (excluded.has('memory:' + item.id) ? 'excluded' : '')
}

export function normalizeMemoryChapter(item) {
  return typeof item.chapter === 'number' ? item : { ...item, chapter: chapterNumber(item.chapter) }
}

export function canonKey(sourceId, group, item) {
  return 'canon:' + sha256(stableStringify([sourceId ?? '', group, item?.id ?? item?.entryId ?? item]))
}

export function canonReason(group, item, chapter, excluded, key) {
  return boundaryReason(item, chapter, group === 'secrets') || (excluded.has(key) ? 'excluded' : '')
}

// 这些细节仅在作者预览时收集，不放进模型工具返回的章节会话。
export function evidenceRow(item, { key, label, title, reason, line, component, source, editable = true }) {
  const ref = item?.evidence?.[0] ?? item?.evidenceRefs?.[0]
  const quote = item?.quote ?? item?.evidenceQuote ?? ref?.quote ?? ''
  return {
    key, label, component, title: String(title || '未命名').slice(0, 360),
    reason, line: line || '', editable: !!(editable && key && !['inactive', 'future', 'private', 'unknown'].includes(reason)),
    chapter: chapterNumber(item?.chapter), from: chapterNumber(item?.fromChapter ?? item?.introducedAtChapter ?? item?.revealedAtChapter),
    publicAt: chapterNumber(item?.publicAtChapter),
    knownBy: Array.isArray(item?.knownBy) ? item.knownBy.map(String) : [],
    source: source || '', sourceChapter: item?.sourceChapter ?? ref?.chapter ?? ref?.chapterId ?? item?.source?.chapter ?? null,
    quote: String(quote).slice(0, 600), quoteClipped: String(quote).length > 600,
    change: item?.updatedAt ? '更新' : item?.createdAt ? '创建' : '',
    changedAt: item?.updatedAt ?? item?.createdAt ?? null,
    pinned: item?.pinned === true || item?.lifecycle?.status === 'protected',
  }
}

// 只有已应用的审阅回执能说明某条设定何时生效。不能把整本契约的更新时间套给所有条目。
export function annotateCanonRows(rows, contract) {
  if (!contract?.pendingChanges?.length) return
  const receipts = new Map((contract.appliedOperations ?? []).map(r => [r.contractRevision, r]))
  const latest = new Map()
  for (const change of contract.pendingChanges) {
    if (!change.appliedRevision || !change.after) continue
    const key = canonKey(contract.sourceId, change.collection, change.after)
    if ((latest.get(key)?.appliedRevision ?? 0) < change.appliedRevision) latest.set(key, change)
  }
  for (const row of rows) {
    const change = latest.get(row.key)
    if (!change) continue
    const receipt = receipts.get(change.appliedRevision)
    row.change = (change.operation === 'add' ? '新增' : '修订') + ' · 生效 v' + change.appliedRevision
    row.changedAt = receipt?.changeIds?.includes(change.changeId) ? receipt.at : null
    const ref = change.evidenceRefs?.[0]
    if (!row.quote && ref?.quote) {
      row.quote = String(ref.quote).slice(0, 600)
      row.quoteClipped = String(ref.quote).length > 600
      row.sourceChapter = ref.chapter ?? ref.chapterId ?? row.sourceChapter
    }
  }
}
