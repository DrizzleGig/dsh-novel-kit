// 面板/诊断用的只读快照：一次取齐「书、章、会话、四段摘要、五本账 revision、开关」。
// 只读：不建目录、不写文件、不执行任何命令；缺哪本给 null 并记一条 issue。
import { discoverWorkspace } from '../workspace.js'
import { readBeat, readFade, readVoice, readFanfic, readFanficCanon } from '../repositories/ledger.js'
import { scanConflicts } from '../engine/conflicts.js'
import { chapterHistory, readDraft } from '../engine/chapter.js'
import { latestSession, selectedSession } from '../engine/session-store.js'
import { readProjectSettings } from '../engine/settings.js'
import { readWorldContract, isCanonReady, contractHash } from '../engine/canon.js'
import { resolveBinding } from '../engine/binding.js'
import { resolveBook, listBooks } from '../native/store.js'
import { LEGACY_ALLOWED } from '../native/legacy-policy.js'

function summarizeContext(context) {
  if (!context?.segments) return []
  return context.segments.map((segment) => ({
    component: segment.component,
    available: segment.available === true,
    chars: segment.chars ?? 0,
    budgetChars: segment.budgetChars ?? null,
    revision: segment.revision ?? null,
    drift: segment.drift === true,
  }))
}

/**
 * @param {{root:string, book?:string, library?:string, project?:string, gate?:{isOn:Function}, agent?:object}} input
 */
export async function collectSnapshot({ root, book = null, library = null, project = null, chapterSessionId = null, chapter = null, bodyChapter = null, gate = null, agent = null } = {}) {
  if (typeof root !== 'string' || !root) throw new Error('snapshot: root 必填')
  const issues = []
  const nativeRecord = book ? await resolveBook(root, book).catch(() => null) : null
  const found = (nativeRecord || !LEGACY_ALLOWED)
    ? { root, beat: [], fade: [], voice: [], fanfic: [], conductor: [] }
    : await discoverWorkspace(root)

  const read = async (label, fn, ...args) => {
    try {
      return await fn(...args)
    } catch (error) {
      issues.push({ component: label, code: 'unreadable', message: String(error?.message ?? error) })
      return null
    }
  }

  const binding = nativeRecord
    ? { book, bookId: nativeRecord.bookId, native: true, beatBook: null, fadeBook: null, voiceLibrary: library, fanficProject: project, available: { beat: true, fade: true, voice: Boolean(library), fanfic: Boolean(project) } }
    : (book && LEGACY_ALLOWED ? await resolveBinding(root, book, { voiceLibrary: library, fanficProject: project }) : null)
  const voiceName = binding?.voiceLibrary ?? (book ? null : library)
  const fanficName = binding?.fanficProject ?? (book ? null : project)
  const beat = book ? await read('beat', readBeat, root, book) : null
  const fade = book ? await read('fade', readFade, root, book) : null
  const voice = voiceName ? await read('voice', readVoice, root, voiceName) : null
  const fanfic = fanficName ? await read('fanfic', readFanfic, root, fanficName) : null

  let conflicts = null
  if (beat && fanficName) {
    const canon = await readFanficCanon(root, fanficName).catch(() => null)
    if (canon) conflicts = scanConflicts(beat, canon)
  }

  let session = null
  if (bodyChapter != null) {
    if (!nativeRecord || !Number.isSafeInteger(bodyChapter) || bodyChapter < 1) throw new Error('无效的正文目标')
    session = { id: 'body:' + bodyChapter, chapter: bodyChapter, state: 'completed', readOnly: true }
  } else if (chapterSessionId) {
    session = await selectedSession(root, book, chapterSessionId, chapter)
    if ((session.bookId ?? null) !== (nativeRecord?.bookId ?? null)) throw new Error('会话归属与作品索引不符')
  } else if (book) {
    try {
      session = await latestSession(root, book)
    } catch (error) {
      issues.push({ component: 'session', code: 'unreadable', message: String(error?.message ?? error) })
    }
  }

  let settings = null
  if (book) {
    try {
      const value = await readProjectSettings(root, book)
      settings = {
        mode: value.mode,
        activeStyleProfileIds: value.activeStyleProfileIds,
        activeCanonSourceId: value.activeCanonSourceId,
        revision: value.revision,
      }
    } catch (error) {
      issues.push({ component: 'settings', code: 'unreadable', message: String(error?.message ?? error) })
    }
  }

  let canon = null
  if (book && settings?.activeCanonSourceId) {
    try {
      const contract = await readWorldContract(root, book, settings.activeCanonSourceId)
      canon = {
        sourceId: settings.activeCanonSourceId,
        status: contract.status ?? 'unknown',
        revision: contract.revision ?? 0,
        hash: contract.hash ?? contractHash(contract),
        ready: isCanonReady(contract),
        facts: Array.isArray(contract.facts) ? contract.facts.length : 0,
        characters: Array.isArray(contract.characters) ? contract.characters.length : 0,
        worldRules: Array.isArray(contract.worldRules) ? contract.worldRules.length : 0,
      }
    } catch {
      canon = { sourceId: settings.activeCanonSourceId, status: 'missing', ready: false }
    }
  }

  // 工作台预览：草稿正文最多带 4000 字（只读，不写）。
  let draftText = null
  if (session?.draft?.path) {
    try {
      const result = await readDraft({ root, sessionId: session.id })
      if (!result.ok || !result.draft) throw new Error('草稿读取失败')
      const text = result.draft.text
      draftText = text.length > 4000 ? `${text.slice(0, 4000)}…` : text
    } catch {
      issues.push({ component: 'draft', code: 'unreadable', message: '草稿文件读不到' })
    }
  }

  const nativeBooks = await listBooks(root).catch(() => [])
  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    root,
    book,
    workspace: {
      beat: found.beat,
      fade: found.fade,
      voice: found.voice,
      fanfic: found.fanfic,
      conductor: found.conductor,
      kitBooks: nativeBooks.map((item) => item.displayName ?? item.book),
    },
    driving: gate && agent ? gate.isOn(agent) === true : null,
    master: gate && typeof gate.isMasterOn === 'function' ? gate.isMasterOn() === true : null,
    settings,
    canon,
    session: session
      ? {
        id: session.id,
        readOnly: Boolean(session.readOnly || (nativeRecord && session.state === 'completed')),
        revisionOf: session.revisionOf ?? null,
        chapter: session.chapter,
        state: session.state,
        revision: session.revision ?? 0,
        pendingFinish: session.pendingFinish && session.state !== 'completed' ? { count: session.pendingFinish.items.length } : null,
        hasFinishReview: !!session.finishReview && session.state === 'completed',
        draft: session.draft ? { version: session.draft.version, chars: session.draft.chars ?? (draftText ? draftText.length : null), hash: session.draft.hash.slice(0, 12), text: draftText } : null,
        pendingDecisionIds: session.pendingDecisionIds ?? [],
        transactionId: session.transactionId ?? null,
        verification: session.verification ?? null,
        chapterFile: session.chapterFile ?? null,
      }
      : null,
    contexts: summarizeContext(session?.context ?? null),
    ledgers: {
      beat: beat ? { revision: beat.revision, chapters: beat.chapters.length, decisions: beat.decisions.length, canon: beat.canon.length, segments: beat.segments.length } : null,
      fade: fade ? { revision: fade.revision, drift: fade.drift, cards: fade.cards.length, entities: fade.entities.length, threads: fade.threads.length } : null,
      voice: voice ? { works: voice.works.length, chapters: voice.works.reduce((sum, work) => sum + work.chapters, 0) } : null,
      fanfic: fanfic ? { revision: fanfic.revision, sourceId: fanfic.sourceId, currentChapter: fanfic.currentChapter } : null,
    },
    conflicts: conflicts ? { available: true, total: conflicts.total, items: conflicts.conflicts.slice(0, 8) } : { available: false, total: 0, items: [] },
    history: book ? await chapterHistory({ root, book, limit: 30 }).catch(() => ({ ok: false, total: 0, chapters: [] })) : { ok: false, total: 0, chapters: [] },
    issues,
  }
}
