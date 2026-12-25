// 复核只处理有当前稿引文的候选。矛盾单独保留，永不按事实记入简报。
import { randomUUID } from 'node:crypto'
import { memoryReason } from './basis.js'

function kindOf(card) {
  if (card.kind != null && !['fact', 'relationship', 'conflict'].includes(card.kind)) throw new Error('未知的收尾条目类型。')
  return card.kind ?? (['relationship', 'conflict'].includes(card.domain) ? card.domain : 'fact')
}

export function reviewCandidate(session, draft, resolved, cards, fade, source) {
  if (cards.length > 100) throw new Error('本章候选超过 100 条，请先精简。')
  const id = randomUUID()
  const excluded = new Set(session.basisExcluded ?? [])
  const earlier = fade.cards.filter(c => !memoryReason(c, session.chapter, excluded)).sort((a, b) => Number(b.chapter) - Number(a.chapter))
  const items = cards.map((card, i) => {
    if (!card || typeof card.quote !== 'string' || !card.quote.trim() || !draft.includes(card.quote)) {
      throw new Error('第 ' + (i + 1) + ' 条记忆的引文不在当前稿中，请重新核对。')
    }
    const kind = kindOf(card)
    const topic = String(card.topic ?? '').trim()
    const gist = String(card.gist || topic || card.quote).trim()
    if (!gist) throw new Error('请填写记忆内容。')
    const entityIds = Array.isArray(card.entityIds) ? card.entityIds.filter(x => typeof x === 'string' && x) : []
    const prior = earlier.find(c => (topic && c.topic === topic) ||
      (kind === 'relationship' && entityIds.length >= 2 && entityIds.every(e => c.entityIds?.includes(e))))
    return {
      id: id + '-' + i, kind, topic, gist, quote: card.quote,
      domain: kind === 'relationship' ? 'relationship' : 'plot', entityIds,
      emotion: String(card.emotion ?? ''), placeId: typeof card.placeId === 'string' ? card.placeId : null,
      salience: Math.max(1, Math.min(5, Number(card.salience) || 3)),
      prior: prior ? { chapter: prior.chapter, text: prior.gist || prior.topic || prior.quote } : null,
    }
  })
  const replacing = session.revisionOf ? [
    ...fade.cards.filter(c => Number(c.chapter) === session.chapter).map(c => c.gist || c.topic || c.quote),
    ...(fade.threads ?? []).filter(t => t.type === '待核矛盾' && Number(t.chapter) === session.chapter).map(t => t.text),
  ] : []
  return {
    id, source, draftHash: session.draft.hash, version: session.draft.version, context: session.contextFingerprint,
    at: new Date().toISOString(), items, replacing,
    segments: resolved.map(({ start, end, quote, decisionIds }) => ({ start, end, quote, decisionIds })),
  }
}

export function checkReviewTarget(session, request) {
  if (!session.bookId || session.book !== request.book || session.chapter !== request.chapter || session.id !== request.chapterSessionId ||
      !session.draft || request.expectedVersion !== session.draft.version || request.expectedDraftHash !== session.draft.hash) {
    throw new Error('作品、章节或草稿已变化，请重新载入后复核。')
  }
}

export function requirePendingReview(session, request) {
  checkReviewTarget(session, request)
  const pending = session.pendingFinish
  if (!pending || request.reviewId !== pending.id || request.expectedRevision !== session.revision ||
      pending.context !== session.contextFingerprint || pending.draftHash !== session.draft.hash) {
    throw new Error('待复核内容或写作依据已变化，请刷新后重新核对。')
  }
  return pending
}

export function reviewDecisions(session, request) {
  const pending = requirePendingReview(session, request)
  if (request.confirm !== true || (pending.replacing.length && request.confirmArchive !== true)) {
    throw new Error('请确认本章收尾及旧记忆归档。')
  }
  const cards = [], conflicts = [], choices = []
  for (const item of pending.items) {
    const choice = request.choices?.[item.id]
    const keep = item.kind === 'conflict' ? 'track' : 'keep'
    if (choice !== keep && choice !== 'skip') throw new Error('每一条都要明确选择，不能代替作者确认。')
    choices.push({ id: item.id, kind: item.kind, choice })
    if (choice === 'skip') continue
    if (choice === 'track') conflicts.push({ id: item.id, type: '待核矛盾', status: 'open', chapter: session.chapter,
      text: item.gist, quote: item.quote, revisionId: session.id })
    else cards.push(item)
  }
  return { extraction: { segments: pending.segments, memory: { cards } }, conflicts,
    receipt: { reviewId: pending.id, source: pending.source, version: pending.version, draftHash: pending.draftHash,
      at: new Date().toISOString(), choices, remembered: cards.length, tracked: conflicts.length, skipped: choices.length - cards.length - conflicts.length } }
}

export function reviewView(session) {
  if (session.state === 'completed') return { pending: false, receipt: session.finishReview ?? null }
  const pending = session.pendingFinish
  if (!pending) return { pending: false }
  const { segments, ...detail } = pending
  return { ...detail, pending: true, revision: session.revision, segmentCount: segments.length }
}
