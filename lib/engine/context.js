// 四段上下文的装配：beat 约束 / fanfic 世界契约 / fade 记忆 / voice 文风。
//
// 每段都有字数上限与来源（revision、是否 drift），缺哪段就 available:false——
// 原创链路不因 fanfic 缺席而失败；同人链路也不会把原著当默认。
// 0.2.0 起：mode=original 时**不装配 canon**，即使调用方误传了 fanfic 项目。
import { decisionsForChapter, segmentsForChapter } from '../codecs/beat.js'
import { boundaryReason, memoryReason, normalizeMemoryChapter, canonKey, canonReason, evidenceRow } from './basis.js'
import { memory3d, memoryLine } from './memory3d.js'
import { sha256 } from '../storage/atomic-json.js'
import { stableStringify } from './canon.js'

export const BUDGETS = Object.freeze({ beat: 800, fanfic: 800, fade: 1400, voice: 600 })
/** 指纹口径版本：旧会话没有这个版本号，必须显式 resume 重新装配。 */
export const CONTEXT_FINGERPRINT_VERSION = 2

function clip(text, max) {
  const value = String(text ?? '')
  return {
    text: value.length <= max ? value : `${value.slice(0, Math.max(0, max - 1))}…`,
    truncated: value.length > max,
  }
}

const empty = (component, revision = null) => ({
  component, available: false, chars: 0, budgetChars: BUDGETS[component], revision, markdown: '', truncated: false, reason: 'not-bound',
})

/** 剧情约束：本章已拍板决策 + canon + 未回收义务。 */
export function beatContext(beat, chapter) {
  if (!beat) return empty('beat')
  const decisions = decisionsForChapter(beat, chapter)
  const canon = beat.canon.filter(item => !boundaryReason(item, chapter)).slice(-20)
  const open = beat.obligations.filter((item) => item?.status === 'open' && !boundaryReason(item, chapter))
  const lines = []
  if (decisions.length) {
    lines.push('### 本章已拍板')
    for (const decision of decisions) lines.push(`- ${decision.title ?? decision.id}：${decision.change ?? ''}`.trim())
  }
  if (open.length) {
    lines.push('### 未回收义务')
    for (const item of open.slice(0, 10)) lines.push(`- ${item.text ?? item.id ?? ''}`)
  }
  if (canon.length) {
    lines.push('### 本书 canon（最近 20 条）')
    for (const item of canon) lines.push(`- ${item.entity ?? '?'}·${item.key ?? '?'}：${item.value ?? ''}`)
  }
  const clipped = clip(lines.join('\n'), BUDGETS.beat)
  return {
    component: 'beat', available: true, revision: beat.revision, chars: clipped.text.length,
    budgetChars: BUDGETS.beat, markdown: clipped.text, truncated: clipped.truncated,
    decisions: decisions.length, segments: segmentsForChapter(beat, chapter).length,
  }
}

/** 按生效章号、条数和预算组装。作者看到的条目状态跟随同一轮裁剪。 */
export function fanficContext(project, chapter = Infinity, excluded = new Set(), rows = null, entries = []) {
  if (!project) return empty('fanfic')
  const canon = project.kitCanon ?? {}
  const lines = ['### 本作 / 原著（' + (project.title ?? project.id) + '）']
  if (project.sourceId) lines.push('- 原著来源：' + project.sourceId + '；当前章：' + (project.currentChapter ?? '-'))
  const visible = []
  const source = [project.title || project.id, canon.contractRevision ? '生效 v' + canon.contractRevision : ''].filter(Boolean).join(' · ')
  function group(name, label, max, format) {
    const list = project.exports?.[name] ?? canon[name] ?? []
    let count = 0
    for (const item of list) {
      if (!item) continue
      const key = canonKey(project.sourceId, name, item)
      let reason = canonReason(name, item, chapter, excluded, key)
      if (!reason && count >= max) reason = 'limit'
      if (reason && !rows) continue
      const title = typeof item === 'string' ? item : format(item)
      const line = '- ' + title
      if (!reason && count++ === 0) lines.push('### ' + label)
      if (!reason) visible.push({ key, line, at: lines.join('\n').length + 1 })
      if (rows) {
        const row = evidenceRow(item, { key, component: 'fanfic', label, title, reason, line: reason ? '' : line, source, editable: name !== 'forbidden' })
        rows.push(row)
        if (!reason) visible.at(-1).row = row
      }
      if (!reason) lines.push(line)
    }
  }
  group('forbidden', '禁忌', 10, i => i.text ?? i.rule ?? '')
  group('addresses', '称呼', 20, i => (i.from ?? '?') + '→' + (i.to ?? '?') + '：' + (i.form ?? '') + '（' + (i.fromChapter ?? '-') + ' 起）')
  group('facts', '事实', 12, i => (i.entity ?? i.subjectName ?? i.subject ?? '?') + ((i.key || i.predicate) ? '·' + (i.key || i.predicate) : '') + '：' + (i.value ?? i.object ?? ''))
  group('relationships', '关系', 10, i => (i.from ?? i.a ?? i.source ?? '?') + ' → ' + (i.to ?? i.b ?? i.target ?? '?') + '：' + (i.kind ?? i.type ?? i.relation ?? ''))
  group('timeline', '时间线', 8, i => i.text ?? i.event ?? '')
  group('worldRules', '世界规则', 8, i => i.text ?? i.rule ?? '')
  group('characters', '人物', 12, i => (i.name ?? i.id ?? '?') + (i.role ? '：' + i.role : '') + (Array.isArray(i.aliases) && i.aliases.length ? '（' + i.aliases.join('/') + '）' : ''))
  group('secrets', '秘密', 8, i => i.publicAtChapter + ' 起公开：' + String(i.what ?? i.text ?? ''))
  const clipped = clip(lines.join('\n'), BUDGETS.fanfic)
  for (const { row, at, line, key } of visible) {
    const end = Math.min(at + line.length, clipped.text.length - Number(clipped.truncated))
    if (end > at) entries.push({ key, component: 'fanfic', at, end })
    if (row && end - at < line.length) {
      row.reason = end > at ? 'partial' : 'budget'
      row.line = clipped.text.slice(at, Math.max(at, end))
    }
  }
  return { component: 'fanfic', available: true, revision: project.revision, chars: clipped.text.length, budgetChars: BUDGETS.fanfic, markdown: clipped.text, truncated: clipped.truncated }
}

/** 将记忆的来源和简报原句分别交给作者，只有简报行会交给写作工具。 */
export function fadeContext(fade, chapter, span = 3, excluded = new Set(), rows = null, entries = []) {
  if (!fade) return empty('fade')
  const eligible = fade.cards.filter(card => !memoryReason(card, chapter, excluded)).map(normalizeMemoryChapter)
  const scored = memory3d({ ...fade, cards: eligible }, chapter, { span: 40 })
  const header = '### 前情（三维记忆：近章清楚、旧事模糊）'
  const lines = [header]
  const omittedIds = [...scored.omittedIds]
  const included = new Map()
  let used = header.length
  for (const card of scored.cards) {
    const line = '- ' + memoryLine(card)
    if (used + line.length + 1 > BUDGETS.fade) {
      omittedIds.push(card.id)
      continue
    }
    if (card.id) entries.push({ key: 'memory:' + card.id, component: 'fade', at: used + 1, end: used + 1 + line.length })
    lines.push(line)
    used += line.length + 1
    if (rows) included.set(card.id, line)
  }
  if (rows) {
    const outside = new Set(scored.omittedIds)
    for (const card of fade.cards) {
      const line = included.get(card.id)
      const reason = memoryReason(card, chapter, excluded) || (line ? '' : outside.has(card.id) ? 'window' : 'budget')
      rows.push(evidenceRow(card, { key: card.id ? 'memory:' + card.id : null, component: 'fade', label: '记忆',
        title: card.gist || card.topic || card.quote, reason, line, source: card.source === 'kit' ? '章节收尾' : '记忆卡' }))
    }
  }
  return {
    component: 'fade', available: true, revision: fade.revision, drift: fade.drift, chars: used,
    budgetChars: BUDGETS.fade, markdown: lines.join('\n'), truncated: false, cards: lines.length - 1, omittedIds,
  }
}

/** 表达简报：优先用 voice 档案（bands + rules + avoid）；没有档案时退回书库摘要。 */
export function voiceContext(library, profiles = []) {
  if (!library && (!profiles || profiles.length === 0)) return empty('voice')
  const profile = profiles.find((item) => item.status === 'confirmed') ?? profiles[0] ?? null
  const lines = []
  if (profile) {
    lines.push('### 文风档案（' + (profile.name || profile.id) + ' v' + (profile.version ?? '?') + '，' + profile.status + '）')
    if (profile.identity?.summary) lines.push(profile.identity.summary)
    const bands = []
    for (const [key, label] of [['sentenceMean', '句长'], ['sentenceCv', '句长波动'], ['paragraphMean', '段长'], ['dialogueRatio', '对话占比'], ['abstractPer1k', '抽象词/千字']]) {
      const spec = profile.bands?.[key]
      if (spec && Array.isArray(spec.band)) bands.push(label + ' ' + spec.band[0] + '–' + spec.band[1])
    }
    if (bands.length) lines.push(bands.join('；'))
    if (profile.rules?.length) lines.push('规则：' + profile.rules.slice(0, 6).map((rule) => rule.text).join('；'))
    if (profile.identity?.avoid?.length) lines.push('避免：' + profile.identity.avoid.join('、'))
  } else {
    const works = library?.works ?? []
    lines.push('### 文风档案')
    for (const work of works.slice(0, 5)) lines.push('- ' + (work.title ?? work.workId) + '：' + work.chapters + ' 章 / ' + work.chars + ' 字')
    lines.push('（还没有 confirmed 档案，只列书库）')
  }
  const clipped = clip(lines.join('\n'), BUDGETS.voice)
  return {
    component: 'voice', available: true, revision: null, chars: clipped.text.length, budgetChars: BUDGETS.voice, markdown: clipped.text, truncated: clipped.truncated,
    profileId: profile?.id ?? null, provisional: profile ? profile.provisional === true : null,
  }
}

/**
 * kit 自有文风档案（导入作品生成）优先于 voice 插件档案。
 * 多个档案拼成一份简报；仍然受 600 字硬预算约束。
 */
export function styleContext(briefs = []) {
  const list = (Array.isArray(briefs) ? briefs : []).filter((brief) => brief && brief.available && brief.markdown)
  if (list.length === 0) return null
  const text = list.map((brief) => brief.markdown).join('\n\n')
  const clipped = clip(text, BUDGETS.voice)
  return {
    component: 'voice', available: true, revision: null, chars: clipped.text.length,
    budgetChars: BUDGETS.voice, markdown: clipped.text, truncated: clipped.truncated,
    profileIds: list.map((brief) => brief.profileId).filter(Boolean),
    source: 'kit-style',
  }
}

/**
 * 装配四段；参数缺省时对应段 available:false。
 * mode=original 时 canon 段强制空，避免调用方误传项目把世界事实带进原创。
 * styleBriefs 存在时，「文风」段用 kit 导入档案，否则退回 voice 插件档案。
 * @returns {{segments: object[], fingerprint: string, chars: number, budgets: object, mode: string}}
 */
export function assembleContext({ beat, fade, voice = null, voiceProfiles = [], styleBriefs = [], fanfic = null, chapter, mode = 'original', excludedKeys = [], rows = null }) {
  const resolvedMode = mode === 'fanfic' ? 'fanfic' : 'original'
  const styleSegment = styleContext(styleBriefs)
  const excluded = new Set(excludedKeys)
  const entries = []
  const segments = [
    beatContext(beat, chapter),
    fanficContext(resolvedMode === 'fanfic' ? fanfic : null, chapter, excluded, rows, entries),
    fadeContext(fade, chapter, 3, excluded, rows, entries),
    styleSegment ?? voiceContext(voice, voiceProfiles),
  ]

  // 指纹要能发现「同 revision、同长度、内容变了」的改动，所以对内容做哈希；
  // 但**不能只哈希裁剪后的 markdown**：章节检查会读裁剪窗口之外的事实/人物/规则，
  // 改了它们而指纹不变，检查结果变了却仍显示「依据有效」。
  // 因此把每段的完整来源身份（修订号 + canon 内容指纹）一起压进指纹。
  const canonDependency = fanfic
    ? (fanfic.kitCanon?.contentHash
      ?? sha256(stableStringify({ addresses: fanfic.exports?.addresses ?? [], forbidden: fanfic.exports?.forbidden ?? [] })))
    : null
  const dependency = {
    ...(excluded.size ? { excluded: [...excluded].sort() } : {}),
    beat: beat?.revision ?? null,
    fade: fade?.revision ?? null,
    voice: voice?.revision ?? null,
    styleProfiles: (Array.isArray(styleBriefs) ? styleBriefs : []).map((brief) => brief?.profileId ?? null),
    fanficRevision: fanfic?.revision ?? null,
    fanficTitle: fanfic?.title ?? null,
    canon: canonDependency,
  }
  const fingerprint = sha256([
    'v' + CONTEXT_FINGERPRINT_VERSION,
    segments.map((segment) => segment.component + ':' + segment.markdown).join('\u0000'),
    stableStringify(dependency),
  ].join('\u0000'))

  return {
    segments, entries,
    chars: segments.reduce((sum, segment) => sum + segment.chars, 0),
    budgets: BUDGETS,
    fingerprint,
    fingerprintVersion: CONTEXT_FINGERPRINT_VERSION,
    dependency,
    mode: resolvedMode,
    styleProfileIds: styleSegment?.profileIds ?? [],
  }
}
