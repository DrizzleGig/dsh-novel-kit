// 章节引擎（S1）：start → write → finish 的最小闭环。
//
// 只碰两类落账：beat 的 segments[] 与 fade 的 cards[]+audit[]；都通过可恢复事务提交。
// voice / fanfic 段在 S2 接入；本版缺席时给 available:false，不阻塞原创链路。
import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { readJsonSnapshot, writeJsonAtomic, sha256, fileHashOrNull } from '../storage/atomic-json.js'
import { withLock } from '../storage/locks.js'
import { planTransaction, commitTransaction, recoverTransaction, readTransactionReceipt, resumeTransaction, rollbackTransaction, localTarget } from '../storage/transaction.js'
import { selectedSession, activeSession, newSessionId, saveSession, loadSession, sessionDir, sessionsForBook } from './session-store.js'
import { reviewCandidate, reviewDecisions, reviewView, checkReviewTarget, requirePendingReview } from './finish-review.js'
import { memoryReason, normalizeMemoryChapter, canonReason, canonKey, boundaryReason, annotateCanonRows } from './basis.js'
import { assembleContext, CONTEXT_FINGERPRINT_VERSION } from './context.js'
import { checkDraft, checkBands, checkCopy, checkNames } from './checks.js'
import { collectConflicts } from './conflicts.js'
import { memoryView, searchMemory, styleView, canonView } from '../host/views.js'
import { readBeat, readFade, readVoice, readFanfic, readVoiceProfiles, readFanficCanon } from '../repositories/ledger.js'
import { verifyBookRecord, verifyNativeBook, resolveBook, bodyDir, decisionsFile, memoryFile } from '../native/store.js'
import { readDecisions, decisionsView as nativeDecisionsView, decisionGate } from '../native/decisions.js'
import { nextMemoryRevision, readMemory, memoryView as nativeMemoryView } from '../native/memory.js'
import { LEGACY_ALLOWED, LEGACY_BLOCKED } from '../native/legacy-policy.js'
import { resolveBinding } from './binding.js'
import { readProjectSettings } from './settings.js'
import { requireCanon, contractToProject, isCanonReady, readWorldContract, contractHash } from './canon.js'
import { annotateProposal, compileDecisionHint, compileStyleBrief, readStyleProfile } from './profiles.js'
import { transition } from './state-machine.js'
import { LEDGER_DIRS, assertSafeName } from '../workspace.js'

const CAPABILITIES = Object.freeze(['beat', 'fade', 'voice', 'fanfic'])
// 旧口径只在测试/迁移环境显式打开（见 native/legacy-policy.js）。

/** 按书名定位账（没有 session 的写入口用）：先 settings.bookId，再 books.json，最后旧五件。 */
async function ledgerFilesForBook(root, book) {
  await readProjectSettings(root, book)
  const entry = await resolveBook(root, book)
  if (entry) await verifyNativeBook(root, entry)
  const bookId = entry?.bookId ?? null
  return ledgerFilesFor(root, { book, bookId })
}

/** 原生书写 kit 账；旧口径仍写五件账（仅迁移过渡，v2 会禁止）。 */
function ledgerFilesFor(root, session) {
  if (session?.bookId) {
    return {
      native: true,
      beatFile: decisionsFile(root, session.bookId),
      fadeFile: memoryFile(root, session.bookId),
    }
  }
  return {
    native: false,
    beatFile: path.join(root, LEDGER_DIRS.beat, session.book, 'book.json'),
    fadeFile: path.join(root, LEDGER_DIRS.fade, session.book, 'memory.json'),
  }
}

// 开章和计划可能还没有 sessionId，按工作区串行化同进程章节写入，再获取文件锁。
const sessionLocks = new Map()

/** 会话里存装配指纹本身（不做二次哈希），并记下口径版本。 */
function stampContext(session, context) {
  if (context.fingerprint !== session.contextFingerprint) delete session.pendingFinish
  session.context = context
  session.contextFingerprint = context.fingerprint
  session.contextFingerprintVersion = CONTEXT_FINGERPRINT_VERSION
  return session
}

async function withChapterLock(root, flowId, action) {
  const key = path.resolve(root)
  const task = () => withLock({ root, flowId }, action)
  const previous = sessionLocks.get(key) ?? Promise.resolve()
  const run = previous.then(task, task)
  const tail = run.catch(() => {})
  sessionLocks.set(key, tail)
  try {
    return await run
  } finally {
    if (sessionLocks.get(key) === tail) sessionLocks.delete(key)
  }
}

/** 读四家账本（按 binding 解析目录名）；缺哪家给 null。损坏的账本要报出来，不能当成「没有」。 */
const MISSING = (error) => error?.code === 'ENOENT' || error?.code === 'ENOTDIR' || /ENOENT/.test(String(error?.message ?? ''))

async function readOrNull(label, reader, ...args) {
  try {
    return await reader(...args)
  } catch (error) {
    if (MISSING(error)) return null
    throw new Error(`ledger-corrupt：${label} 读不出来（${String(error?.message ?? error)}）`)
  }
}

export async function readContext(root, book, { includeFanfic = false } = {}) {
  const settings = await readProjectSettings(root, book)
  const mode = settings.mode === 'fanfic' ? 'fanfic' : 'original'
  const styleProfiles = []
  for (const profileId of settings.activeStyleProfileIds ?? []) {
    try {
      styleProfiles.push(await readStyleProfile(root, profileId))
    } catch {
      // 档案缺失/损坏不阻塞写作；面板另行报
    }
  }
  const styleBriefs = styleProfiles.map((profile) => compileStyleBrief(profile)).filter((brief) => brief.available)

  const record = await resolveBook(root, book)
  const bookId = record?.bookId
  if (bookId) {
    await verifyBookRecord(root, record)
    const canon = mode === 'fanfic'
      ? await requireCanon({ root, book, settings, legacyProject: null, legacyCanon: null })
      : { ok: true }
    let fanfic = null
    if (mode === 'fanfic' && canon.ok && canon.contract) {
      fanfic = contractToProject(canon.contract, { book, revision: settings.revision })
    }
    return {
      bookId,
      native: true,
      binding: null,
      beat: nativeDecisionsView(await readDecisions(root, bookId)),
      fade: nativeMemoryView(await readMemory(root, bookId)),
      voice: null,
      voiceProfiles: [],
      fanfic: (mode === 'fanfic' || includeFanfic) ? fanfic : null,
      settings,
      mode,
      canon,
      styleProfiles,
      styleBriefs,
    }
  }

  // 旧口径（五件/kit 0.5 未迁移）：生产默认拒绝；只有测试/迁移环境显式打开才走这里。
  if (!LEGACY_ALLOWED) {
    return {
      bookId: null, native: false, legacyBlocked: true, ...LEGACY_BLOCKED,
      binding: null, beat: null, fade: null, voice: null, voiceProfiles: [], fanfic: null,
      settings, mode, canon: { ok: true }, styleProfiles, styleBriefs,
    }
  }
  const binding = await resolveBinding(root, book)
  const readLegacyFanfic = mode === 'fanfic' || includeFanfic
  const legacyFanfic = readLegacyFanfic && binding.fanficProject ? await readOrNull('fanfic', readFanfic, root, binding.fanficProject) : null
  const legacyCanon = readLegacyFanfic && binding.fanficProject ? await readOrNull('fanfic-canon', readFanficCanon, root, binding.fanficProject) : null
  const canon = mode === 'fanfic'
    ? await requireCanon({ root, book, settings, legacyProject: legacyFanfic, legacyCanon })
    : { ok: true }
  const beat = binding.beatBook ? await readOrNull('beat', readBeat, root, binding.beatBook) : null
  const fade = binding.fadeBook ? await readOrNull('fade', readFade, root, binding.fadeBook) : null
  const voice = binding.voiceLibrary ? await readOrNull('voice', readVoice, root, binding.voiceLibrary) : null
  const voiceProfiles = binding.voiceLibrary ? (await readOrNull('voice-profils', readVoiceProfiles, root, binding.voiceLibrary)) ?? [] : []
  // 原创模式不读 fanfic 项目：即使工作区里有同人账本，也不能把世界事实带进原创上下文。
  // 只读视图（canon/ledgers）可以 includeFanfic=true 来展示已有资料，但不参与装配。
  let fanfic = (mode === 'fanfic' || includeFanfic) ? legacyFanfic : null
  // kit 自有的 canon 契约优先于旧 fanfic 项目（同一本书只该有一套强约束）。
  if (mode === 'fanfic' && canon.ok && canon.contract) {
    fanfic = contractToProject(canon.contract, { book, revision: settings.revision })
  }
  return { bookId: null, native: false, binding, beat, fade, voice, voiceProfiles, fanfic, settings, mode, canon, styleProfiles, styleBriefs }
}

/** 预览、本章快照与模型请求是三份证据。预览不会保存或启动章节。 */
async function chapterBasis(root, input, apply) {
  const { book, chapter, chapterSessionId, excludedKeys, expectedRevision, expectedFingerprint } = input
  assertSafeName(book, 'book')
  if (!Number.isSafeInteger(chapter) || chapter < 1) throw new Error('请选择有效章节。')
  const session = chapterSessionId ? await selectedSession(root, book, chapterSessionId, chapter) : null
  const ctx = await readContext(root, book)
  if (ctx.legacyBlocked) throw new Error(ctx.message)
  if (session && (session.bookId ?? null) !== (ctx.bookId ?? null)) throw new Error('作品身份已变化，请重新打开。')
  const saved = session?.basisExcluded ?? []
  const keys = excludedKeys ?? saved
  if (!Array.isArray(keys) || keys.some(k => typeof k !== 'string' || !k)) throw new Error('依据选择格式有误。')
  const selection = [...new Set(keys)].sort()
  const rows = []
  const context = assembleContext({ ...ctx, chapter, excludedKeys: selection, rows })
  annotateCanonRows(rows, ctx.canon.contract)
  const upgrade = session && session.contextFingerprintVersion !== CONTEXT_FINGERPRINT_VERSION
  const editable = !!(session?.native && !upgrade && ['writing', 'awaiting_author'].includes(session.state) && ctx.canon.ok !== false && session.mode === ctx.mode)
  const choices = new Set(rows.filter(row => row.editable).map(row => row.key))
  if (selection.some(key => !choices.has(key) && !saved.includes(key))) throw new Error('依据条目已变化，请刷新后重新选择。')
  if (apply) {
    if (upgrade) throw new Error('请先恢复旧章节会话，更新写作依据后再修改。')
    if (!editable) throw new Error('只能修改本书正在写作的章节，请检查模式和原著绑定。')
    if (session.revision !== expectedRevision || context.fingerprint !== expectedFingerprint) {
      throw new Error('草稿或写作资料已变化，请刷新依据后重新确认。')
    }
    await checkOwner(root, session)
    session.basisExcluded = selection
    stampContext(session, context)
    session.settings = ctx.settings
    session.verification = null
    await saveSession(root, session)
  }
  const stored = session?.context
  return {
    available: true, book, chapter, sourceId: ctx.fanfic?.sourceId ?? null, bookId: ctx.bookId ?? null, chapterSessionId: session?.id ?? null,
    editable, revision: session?.revision ?? null, mode: context.mode,
    warning: upgrade ? '请先恢复旧章节会话，更新写作依据后再修改。' : ctx.canon.ok === false ? ctx.canon.message : null,
    excludedKeys: selection, savedKeys: session?.basisExcluded ?? [],
    fingerprint: context.fingerprint, chars: context.chars, budgets: context.budgets,
    segments: context.segments, rows,
    stored: stored ? { fingerprint: stored.fingerprint, segments: stored.segments } : null,
    archiveCount: ctx.fade?.archive?.stubs?.length ?? 0,
  }
}

export function previewChapterBasis(root, request) {
  return chapterBasis(root, request, false)
}

export function applyChapterBasis(root, request) {
  return withChapterLock(root, 'chapter-basis', () => chapterBasis(root, request, true))
}

function requireString(value, label) {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`${label} 必填`)
  return value
}

async function loadOrFail(root, sessionId) {
  try {
    return await loadSession(root, sessionId)
  } catch {
    throw new Error(`找不到章节会话 ${sessionId}`)
  }
}

async function checkOwner(root, session) {
  const entry = await resolveBook(root, session.book)
  if (!entry && LEGACY_ALLOWED && !session.bookId) return
  if (!entry || session.bookId !== entry.bookId) throw new Error('章节会话与作品身份不一致，已保留旧稿，请核对作品后另存。')
  await readProjectSettings(root, session.book)
  await verifyNativeBook(root, entry)
}

// 草稿从当前会话目录推导。旧版绝对路径只用来验证文件名，不访问旧目录。
async function draftFile(root, session) {
  const { version, hash, path: saved } = session.draft
  const name = version + '-' + hash.slice(0, 8) + '.md'
  if (!Number.isSafeInteger(version) || !/^[0-9a-f]{64}$/u.test(hash) || path.win32.basename(saved) !== name) {
    throw new Error('草稿元数据不匹配')
  }
  return localTarget(root, path.join(sessionDir(root, session.id), 'draft', name))
}

async function stageDraft(root, session, text) {
  const hash = sha256(text)
  const version = (session.draft?.version ?? 0) + 1
  const name = version + '-' + hash.slice(0, 8) + '.md'
  session.draft = { path: 'draft/' + name, hash, version }
  const file = await draftFile(root, session)
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, text, 'utf8')
  session.draftChars = [...text].length
  delete session.verification
  return file
}

/** 所有待拍板都处理完后，awaiting_author 才回到 writing；模型不能用 write 绕过。 */
function releaseAwaitingIfReady(session) {
  const hasPendingIds = (session.pendingDecisionIds ?? []).length > 0
  const hasPendingProposals = (session.plan?.proposals ?? []).some((proposal) => (proposal?.status ?? 'pending') === 'pending')
  if (!hasPendingIds && !hasPendingProposals && session.state === 'awaiting_author') {
    session.state = transition(session, 'writing').state
  }
}

/**
 * 开始一章：读上下文、建会话。已有未完成会话时直接返回它（不重复开）。
 * @param {{root:string, book:string, chapter:number, requiredCapabilities?:string[]}} input
 */
export function startChapter(input) {
  return withChapterLock(input.root, 'chapter-start', () => startChapterLocked(input))
}

async function startChapterLocked({ root, book, chapter, requiredCapabilities = ['beat', 'fade'], strict = false, revisionOf = null }) {
  assertSafeName(book, 'book')
  const number = Number(chapter)
  if (!Number.isInteger(number) || number < 1) throw new Error('chapter 必须是正整数')
  const required = requiredCapabilities.filter((capability) => CAPABILITIES.includes(capability))

  const { bookId, native, legacyBlocked, code: blockedCode, message: blockedMessage, binding, beat, fade, voice, voiceProfiles, fanfic, settings, mode, canon, styleBriefs } = await readContext(root, book)

  if (legacyBlocked) return { ok: false, code: blockedCode, message: blockedMessage }

  if (canon.ok === false) {
    return { ok: false, code: canon.code ?? 'canon-required', message: canon.message, sourceId: canon.sourceId ?? null }
  }

  const hasVoice = Boolean(voice) || styleBriefs.length > 0
  const missing = required.filter((capability) => (capability === 'beat' ? !beat : capability === 'fade' ? !fade : capability === 'voice' ? !hasVoice : !fanfic))
  if (missing.length > 0) {
    return { ok: false, code: 'capability-missing', message: `缺少必需能力：${missing.join(', ')}`, missing }
  }

  const existing = await activeSession(root, book, number)
  if (existing && Number(existing.chapter) === number) {
    if ((existing.bookId ?? null) !== (bookId ?? null)) return identityConflict()
    if (revisionOf && existing.revisionOf !== revisionOf) {
      return { ok: false, code: 'chapter-conflict', message: '本章另有未结束的会话，请先核对并保存草稿。' }
    }
    // 续上会话时重新装配上下文：拍板/记忆/契约/模式可能在两次调用之间变过，
    // 沿用旧上下文会让后续 finish 的指纹检查误判成 context_stale。
    const context = assembleContext({ beat, fade, voice, voiceProfiles, styleBriefs, fanfic, chapter: number, mode, excludedKeys: existing.basisExcluded })
    const fingerprint = context.fingerprint
    if (fingerprint !== existing.contextFingerprint || existing.mode !== mode || !existing.context?.entries) {
      // 旧会话只有显式 resume 才能升级指纹口径。
      if (fingerprint !== existing.contextFingerprint) delete existing.pendingFinish
      existing.context = context
      existing.contextFingerprint = fingerprint
      existing.native = native
      existing.binding = binding
      existing.mode = mode
      existing.settings = settings
      await saveSession(root, existing)
    }
    return { ok: true, resumed: true, session: existing, context: existing.context }
  }

  const context = assembleContext({ beat, fade, voice, voiceProfiles, styleBriefs, fanfic, chapter: number, mode })
  const chapterBase = await chapterSnapshot(root, bookId, number)
  if (native && !revisionOf && (chapterBase.name || hasSegments(beat, number))) return chapterExists()
  if (revisionOf && (!native || chapterBase.hash !== revisionOf)) {
    return { ok: false, code: 'chapter-conflict', message: '原文与阅读时不一致，请重新核对。' }
  }
  const session = {
    schemaVersion: 1,
    id: newSessionId(),
    book,
    bookId,
    native,
    chapter: number,
    chapterBase,
    revisionOf,
    mode,
    binding,
    settings,
    requiredCapabilities: required,
    strict: strict === true,
    state: 'writing',
    context,
    contextFingerprint: context.fingerprint,
    contextFingerprintVersion: CONTEXT_FINGERPRINT_VERSION,
    draft: null,
    transactionId: null,
    receiptIds: [],
    createdAt: new Date().toISOString(),
  }
  if (revisionOf) {
    const original = await readChapterBody({ root, book, chapter: number })
    if (!original.ok || original.hash !== revisionOf) return { ok: false, code: 'chapter-conflict', message: '原文已变化，请重新阅读。' }
    await stageDraft(root, session, original.text)
  }
  await saveSession(root, session)
  return { ok: true, resumed: false, session, context }
}

/**
 * 保存正文草稿。正文一变，之前基于旧稿的 finish 结果就作废。
 * expectedVersion / expectedDraftHash 给 UI 并发保存用；不匹配返回 draft-conflict，不写。
 * @param {{root:string, sessionId:string, text:string, expectedVersion?:number, expectedDraftHash?:string}} input
 */
export async function writeChapter({ root, sessionId, text, expectedVersion = null, expectedDraftHash = null, requireHash = false, recoveryHash = null }) {
  const body = requireString(text, 'text')
  return withChapterLock(root, 'chapter-write', async () => {
    const session = await loadOrFail(root, sessionId)
    if (['completed', 'aborted'].includes(session.state)) {
      throw new Error(`会话已 ${session.state}，不能继续写正文`)
    }
    if (session.state === 'committing') {
      throw new Error('上一笔提交还没走完（committing）：先 resume 看事务状态，再改正文')
    }
    if (session.state === 'blocked') {
      throw new Error('会话被阻塞（' + (session.lastError?.code ?? 'blocked') + '）：先 resume 重新装配上下文，再改正文')
    }
    await checkOwner(root, session)
    const currentVersion = Number.isInteger(session.draft?.version) ? session.draft.version : 0
    const currentHash = session.draft?.hash ?? null
    if (expectedVersion !== null && expectedVersion !== undefined && Number(expectedVersion) !== currentVersion) {
      return { ok: false, code: 'draft-conflict', message: '草稿已被另一个保存改过版本；刷新后再保存。', current: { version: currentVersion, hash: currentHash } }
    }
    if ((requireHash && currentVersion && !expectedDraftHash) ||
        (expectedDraftHash != null && String(expectedDraftHash) !== String(currentHash ?? ''))) {
      return { ok: false, code: 'draft-conflict', message: '草稿内容已被另一个保存改过；刷新后再保存。', current: { version: currentVersion, hash: currentHash } }
    }
    const file = await stageDraft(root, session, body)
    delete session.pendingFinish
    if (recoveryHash) session.savedRecoveryHash = recoveryHash
    // awaiting_author 且有未拍板提案时，写草稿不解除等待；否则模型可以从 write 绕到 finish。
    const pending = (session.pendingDecisionIds ?? []).length > 0
    if (session.state !== 'writing' && !pending) {
      session.state = transition(session, 'writing').state
    }
    delete session.lastError
    delete session.blockedFrom
    await saveSession(root, session)
    return { ok: true, session, draft: { ...session.draft, path: file } }
  })
}

// 每个会话保留一份恢复稿，不更新 session.json 或模型读取的正式草稿。
async function recoveryFile(root, session) {
  return localTarget(root, path.join(sessionDir(root, session.id), 'draft', 'recovery.json'))
}

async function readRecovery(root, session) {
  try {
    const { json } = await readJsonSnapshot(await recoveryFile(root, session))
    if (json?.sessionId !== session.id || json.bookId !== session.bookId || typeof json.text !== 'string' ||
        json.hash !== sha256(json.text)) throw new Error('恢复副本损坏，已保留原文件。')
    return json
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

export function saveRecoveryDraft({ root, sessionId, book, chapter, text, expectedVersion, expectedDraftHash, previousHash }) {
  return withChapterLock(root, 'draft-recovery', async () => {
    const session = await loadOrFail(root, sessionId)
    if (!session.bookId || session.book !== book || Number(session.chapter) !== chapter ||
        !['writing', 'awaiting_author'].includes(session.state) || typeof text !== 'string') {
      return { ok: false, code: 'recovery-target', message: '当前章节不可写恢复副本' }
    }
    await checkOwner(root, session)
    const prior = await readRecovery(root, session)
    const base = session.draft?.hash ?? null
    if (expectedVersion !== (session.draft?.version ?? 0) || expectedDraftHash !== base ||
        (prior && prior.hash !== base && prior.hash !== session.savedRecoveryHash && prior.hash !== previousHash)) {
      return { ok: false, code: 'recovery-conflict', message: '其他窗口已更改草稿或恢复副本，已保留原文件。' }
    }
    const hash = sha256(text)
    await writeJsonAtomic(await recoveryFile(root, session), {
      sessionId, bookId: session.bookId, version: expectedVersion, base, text, hash, at: new Date().toISOString(),
    }, { ensureDir: true })
    return { ok: true, hash }
  })
}

/** 读完整草稿（不截断）；工作台编辑用。 */
export async function readDraft({ root, sessionId, editor = false }) {
  const session = await loadOrFail(root, sessionId)
  const extras = {}
  if (editor && session.bookId) {
    try {
      const prior = await readRecovery(root, session)
      if (prior && prior.hash !== session.draft?.hash && prior.hash !== session.savedRecoveryHash) extras.recovery = prior
      if (session.revisionOf) {
        const initial = { ...session, draft: { version: 1, hash: session.revisionOf, path: '1-' + session.revisionOf.slice(0, 8) + '.md' } }
        const original = await readFile(await draftFile(root, initial), 'utf8')
        if (sha256(original) !== session.revisionOf) throw new Error('原文对照副本已变化。')
        extras.original = original
      }
    } catch (error) {
      extras.warning = '副本读取失败：' + error.message
    }
  }
  if (!session.draft) return { ok: true, sessionId, draft: null, ...extras }
  try {
    const file = await draftFile(root, session)
    const text = await readFile(file, 'utf8')
    if (sha256(text) !== session.draft.hash) return draftConflict(sessionId)
    return {
      ok: true,
      sessionId,
      ...extras,
      draft: {
        text,
        version: session.draft.version,
        hash: session.draft.hash,
        chars: [...text].length,
        path: file,
      },
      state: session.state,
    }
  } catch {
    return { ok: false, code: 'draft-missing', message: '草稿文件读不到；重新保存一次正文。', sessionId }
  }
}

export async function discardFinishReview(root, request) {
  return withChapterLock(root, 'chapter-discard-review', async () => {
    const session = await loadOrFail(root, request.chapterSessionId)
    requirePendingReview(session, request)
    await checkOwner(root, session)
    if (request.confirmDiscard !== true || session.transactionId || session.state !== 'writing') {
      throw new Error('请在写作状态确认退回清单。')
    }
    delete session.pendingFinish
    await saveSession(root, session)
    return { pending: false, revision: session.revision }
  })
}

export async function readFinishReview(root, request) {
  if (request.bodyChapter != null) {
    const body = await readChapterBody({ root, book: request.book, chapter: request.bodyChapter })
    if (!body.ok || body.hash !== request.expectedDraftHash) throw new Error('正文已变化，请重新打开章节。')
    const book = await resolveBook(root, request.book)
    const completed = (await sessionsForBook(root, request.book)).find(s => s.bookId === book.bookId &&
      s.chapter === body.chapter && s.state === 'completed' && s.draft?.hash === body.hash)
    return { pending: false, completed: true, receipt: completed?.finishReview ?? null }
  }
  const session = await selectedSession(root, request.book, request.chapterSessionId, request.chapter)
  checkReviewTarget(session, request)
  await checkOwner(root, session)
  if (session.state !== 'completed') await checkChapterBase(root, session)
  return { ...reviewView(session), revision: session.revision, completed: session.state === 'completed' }
}

function resolveSegment(draft, segment, index) {
  const quote = String(segment?.quote ?? '')
  if (!quote) throw new Error(`segments[${index}].quote 必填`)
  const start = Number(segment?.start)
  const end = Number(segment?.end)
  if (Number.isInteger(start) && Number.isInteger(end) && start >= 0 && end > start && draft.slice(start, end) === quote) {
    return { start, end, quote }
  }
  const at = draft.indexOf(quote)
  if (at < 0) throw new Error(`segments[${index}] 的引文在正文里找不到：${quote.slice(0, 20)}…`)
  if (draft.indexOf(quote, at + 1) >= 0) throw new Error(`segments[${index}] 的引文在正文里出现多次，请给准确 offset`)
  return { start: at, end: at + quote.length, quote }
}

/**
 * 收尾：校验提取结果 → beat 段落 + fade 卡片 → 一个事务提交。
 * 同一 draftHash 重复调用幂等：直接返回上次回执。
 */
export async function finishChapter({ root, sessionId, extraction = {}, propose = false, manual = null, review = null }) {
  return withChapterLock(root, 'chapter-finish', async () => {
  const session = await loadOrFail(root, sessionId)
  if (review || manual) checkReviewTarget(session, review ?? manual)
  if (session.state === 'completed') {
    if (review && session.finishReview?.reviewId !== review.reviewId) throw new Error('本章已按其他复核结果收尾。')
    return { ok: true, idempotent: true, session, receipt: session.receipt ?? null }
  }
  if (!session.bookId && !LEGACY_ALLOWED) return { ok: false, ...LEGACY_BLOCKED, sessionId }

  if (session.state === 'aborted') return { ok: false, code: 'aborted', message: '会话已中止', session }
  await checkOwner(root, session)
  if (session.transactionId) {
    const pending = await inspectChapterTransaction(root, session)
    if (pending.status === 'completed') {
      const result = await resumeChapterLocked({ root, sessionId })
      return { ...result, idempotent: true, recovered: result.ok }
    }
    return { ok: false, code: 'recovery-' + pending.status, message: '上一笔事务未完成，请先恢复并核对。', session }
  }

  const pendingProposals = (session.plan?.proposals ?? []).filter((proposal) => (proposal?.status ?? 'pending') === 'pending')
  const pendingIds = session.pendingDecisionIds ?? []
  if (pendingIds.length > 0 || pendingProposals.length > 0) {
    return {
      ok: false,
      code: 'awaiting_author',
      message: '还有待拍板提案：先让作者在面板确认（模型不能替作者拍板），再收尾。',
      pending: pendingIds.length ? pendingIds : pendingProposals.map((proposal) => proposal.id),
      session,
    }
  }
  if (session.state === 'awaiting_author') {
    return { ok: false, code: 'awaiting_author', message: '会话仍在等待作者：先完成拍板或 resume 进入写作。', session }
  }

  if (!session.draft) throw new Error('还没有保存正文（先 writeChapter）')
  const draft = await readFile(await draftFile(root, session), 'utf8')
  if (sha256(draft) !== session.draft.hash) return draftConflict(sessionId)

  const approved = review ? reviewDecisions(session, review) : null
  if (approved) extraction = approved.extraction
  if (manual) {
    if (session.pendingFinish || session.revision !== manual.expectedRevision) throw new Error('本章已有变化，请刷新复核。')
    if (!Array.isArray(manual.cards)) throw new Error('待复核列表无效。')
    extraction = { segments: Array.from(draft.matchAll(/[^\r\n]+/g), m => ({
      start: m.index, end: m.index + m[0].length, quote: m[0],
    })).filter(s => s.quote.trim()), memory: { cards: manual.cards } }
  }
  const segments = Array.isArray(extraction.segments) ? extraction.segments : []
  const cards = Array.isArray(extraction.memory?.cards) ? extraction.memory.cards : []
  if (segments.length === 0) {
    return { ok: false, code: 'needs_extraction', message: '缺少段落映射：至少给一段 {start,end,quote}' }
  }
  const resolved = segments.map((segment, index) => resolveSegment(draft, segment, index))

  const { beat, fade, voice, voiceProfiles, fanfic, mode, canon, styleBriefs, styleProfiles } = await readContext(root, session.book)
  if (!beat || !fade) return { ok: false, code: 'capability-missing', message: '账本缺失，无法收尾' }
  if (canon.ok === false) return { ok: false, code: canon.code ?? 'canon-required', message: canon.message, session }

  // 上下文变了不能静默续跑：canon/契约/文风在写作期间被改动时，基于旧上下文的
  // 提取结果不再可信，退回 blocked/context_stale，让作者决定重新装配。
  if (session.contextFingerprint) {
    // 旧口径会话没有版本号：不能拿旧指纹判定「有没有变」，要求显式 resume 重新装配。
    if (session.contextFingerprintVersion !== CONTEXT_FINGERPRINT_VERSION) {
      return {
        ok: false,
        code: 'context-upgrade-required',
        message: '这个会话是按旧口径装配的：先 resume 一次重新装配依据、重新提取，再收尾。',
        session,
      }
    }
    const fresh = assembleContext({ beat, fade, voice, voiceProfiles, styleBriefs, fanfic, chapter: session.chapter, mode, excludedKeys: session.basisExcluded })
    if (fresh.fingerprint !== session.contextFingerprint) {
      const from = session.state === 'blocked' ? (session.blockedFrom ?? 'writing') : session.state
      if (session.state !== 'blocked') session.state = transition(session, 'blocked', { reason: '账本在写作期间发生变化', code: 'context_stale' }).state
      session.blockedFrom = from
      await saveSession(root, session)
      return {
        ok: false,
        code: 'context_stale',
        message: '上下文的 revision 变了（beat/fade 在写作期间被修改），请 resume 重新装配后再收尾。',
        context: fresh,
        session,
      }
    }
  }

  // verify：确定性检查（禁忌 / 长句 / 称呼）。blocker 不落账。
  // strict：只检查本次任务声明过的能力（requiredCapabilities），不越权扫无关账本。
  const required = new Set(session.requiredCapabilities ?? [])
  const useFanfic = mode === 'fanfic' && (session.strict !== true || required.has('fanfic'))
  const useVoice = session.strict !== true || required.has('voice')
  const verification = checkDraft({
    text: draft,
    forbidden: useFanfic ? (fanfic?.exports?.forbidden ?? []) : [],
    addresses: useFanfic ? (fanfic?.exports?.addresses ?? []) : [],
  })
  if (useVoice) {
    const styleProfile = styleProfiles[0] ?? voiceProfiles.find((item) => item.status === 'confirmed') ?? voiceProfiles[0] ?? null
    if (styleProfile) {
      const bandCheck = checkBands({ text: draft, profile: styleProfile })
      verification.findings.push(...bandCheck.findings)
      verification.warnings += bandCheck.warnings
      verification.metrics = bandCheck.metrics
    }
  }
  if (useFanfic && canon.contract) {
    const facts = Array.isArray(canon.contract.facts) ? canon.contract.facts : []
    const evidence = facts
      .flatMap((fact) => Array.isArray(fact?.evidence) ? fact.evidence : [])
      .concat(facts.map((fact) => ({ quote: fact?.evidenceQuote ?? fact?.quote ?? '' })))
      .filter((item) => item?.quote)
    if (evidence.length) {
      const copy = checkCopy({ text: draft, evidence })
      verification.findings.push(...copy.findings)
      verification.blockers += copy.blockers
    }
    const names = (canon.contract.characters ?? []).map((person) => person?.name).filter((name) => typeof name === 'string' && name)
    if (names.length) {
      const near = checkNames({ text: draft, names })
      verification.findings.push(...near.findings)
      verification.warnings += near.warnings
    }
  }
  // kit 生效 canon 时不再叠加旧 fanfic 检查：两套规则同时判会把同一句报两次，
  // 而且旧账本可能早已被接管。只有没有 kit 契约时才回退到旧 fanfic 检查。
  if (useFanfic && !(canon.contract && isCanonReady(canon.contract)) && session.binding?.fanficProject) {
    const legacyCanon = await readFanficCanon(root, session.binding.fanficProject).catch(() => null)
    if (legacyCanon) {
      const copy = checkCopy({ text: draft, evidence: legacyCanon.evidence })
      verification.findings.push(...copy.findings)
      verification.blockers += copy.blockers
      const names = checkNames({ text: draft, names: legacyCanon.names })
      verification.findings.push(...names.findings)
      verification.warnings += names.warnings
    }
  }
  verification.ok = verification.blockers === 0
  if (!verification.ok) {
    return {
      ok: false,
      code: 'verify-failed',
      message: '有 ' + verification.blockers + ' 处 blocker，改完正文再收尾',
      findings: verification.findings,
      stats: verification.stats,
      session,
    }
  }

  const { beatFile, fadeFile } = ledgerFilesFor(root, session)
  const beatSnap = await readJsonSnapshot(beatFile)
  const fadeSnap = await readJsonSnapshot(fadeFile)
  const beatRaw = beatSnap.json
  const fadeRaw = fadeSnap.json
  if (session.bookId) {
    const gate = decisionGate(beatRaw)
    if (!gate.ok) {
      return { ok: false, code: 'decision-gate', message: '决策缺少作者回答凭据，暂不能收尾。', issues: gate.issues }
    }
  }

  // 核对开章基线后再计划正文与账本的联合提交。
  const beatChapterTitle = (() => {
    const list = Array.isArray(beatRaw.chapters) ? beatRaw.chapters : Object.values(beatRaw.chapters ?? {})
    const hit = list.find((item) => Number(item?.chapter ?? String(item?.key ?? '').replace(/\D/g, '')) === Number(session.chapter))
    return hit?.title ?? null
  })()
  const chapterTitle = String(session.title ?? beatChapterTitle ?? session.plan?.intent ?? '')
  let chapterFile = null
  let chapterRelPath = null
  let chapterBeforeHash = null
  try {
    const resolvedFile = await resolveChapterFile(root, session, chapterTitle)
    chapterFile = resolvedFile.file
    chapterBeforeHash = resolvedFile.beforeHash
    chapterRelPath = path.relative(root, chapterFile).split(path.sep).join('/')
  } catch (error) {
    return { ok: false, code: error.code === 'chapter-conflict' ? error.code : 'chapter-file-failed', message: '定位正文文件失败：' + String(error?.message ?? error), session }
  }

  const now = new Date().toISOString()
  const chapterNo = Number(session.chapter)
  const revising = Boolean(session.bookId && session.revisionOf)
  const revisionId = session.bookId ? session.id : null
  const sameChapter = item => Number(item.chapter) === chapterNo
  if (session.bookId && !revising && hasSegments(beatRaw, chapterNo)) return chapterExists()
  const previous = revising ? {
    id: revisionId, chapter: chapterNo, beforeHash: chapterBeforeHash, afterHash: session.draft.hash,
    segments: beatRaw.segments.filter(sameChapter), cards: fadeRaw.cards.filter(sameChapter), at: now,
    threads: (fadeRaw.threads ?? []).filter(t => sameChapter(t) && t.type === '待核矛盾'),
  } : null
  if (previous?.cards.some(card => card.pinned)) {
    return { ok: false, code: 'pinned-review', message: '旧章有置顶记忆，请先核对并解除置顶再收尾。', session }
  }
  if (session.bookId && (propose || manual)) {
    if (session.pendingFinish) return { ok: true, awaitingReview: true, sessionId, chapter: session.chapter,
      count: session.pendingFinish.items.length, message: '已有待复核的提取结果，未覆盖。请作者打开正文页「收尾复核」。' }
    const candidate = reviewCandidate(session, draft, resolved.map((s, i) => ({
      ...s, decisionIds: Array.isArray(segments[i].decisionIds) ? segments[i].decisionIds.filter(id => typeof id === 'string') : [],
    })), cards, fade, manual ? 'author' : 'model')
    session.pendingFinish = candidate
    await saveSession(root, session)
    return { ok: true, awaitingReview: true, sessionId, chapter: session.chapter, count: candidate.items.length,
      message: '候选已提交，尚未收尾。请作者在正文页点「收尾复核」，逐项确认后再提交。不要重复提交或代替作者确认。' }
  }
  if (session.pendingFinish && !approved) throw new Error('已有待确认的收尾候选，请先由作者复核。')
  const retain = items => revising ? items.filter(item => !sameChapter(item)) : items
  const newSegments = resolved.map((segment, index) => ({
    id: `kit-s-${session.id.slice(-6)}-${index + 1}`,
    chapter: chapterNo,
    taskId: null,
    decisionIds: Array.isArray(extraction.segments[index].decisionIds) ? extraction.segments[index].decisionIds : [],
    file: chapterRelPath,
    fromMarker: segment.quote.slice(0, 40),
    toMarker: segment.quote.slice(-40),
    offsetStart: segment.start,
    offsetEnd: segment.end,
    hash: sha256(segment.quote),
    chars: segment.quote.length,
    status: 'committed',
    revisionId,
    createdAt: now,
  }))

  const newCards = cards.map((card, index) => {
    const quote = String(card?.quote ?? '')
    if (!quote) throw new Error(`memory.cards[${index}].quote 必填`)
    const at = draft.indexOf(quote)
    if (at < 0) throw new Error(`memory.cards[${index}] 的引文不在正文里`)
    return {
      id: `kit-c-${session.id.slice(-6)}-${index + 1}`,
      chapter: chapterNo,
      digestVersion: 1,
      revisionId,
      topic: String(card.topic ?? card.gist ?? '').slice(0, 120),
      gist: String(card.gist ?? card.topic ?? ''),
      emotion: card.emotion ?? '',
      salience: Number(card.salience) || 3,
      domain: card.domain ?? 'plot',
      ...(approved ? { kind: card.kind } : {}),
      layer: card.layer ?? 'L2',
      quote,
      entityIds: Array.isArray(card.entityIds) ? card.entityIds : [],
      placeId: card.placeId ?? null,
      source: 'kit',
      createdAt: now,
    }
  })

  const beatNext = {
    ...beatRaw,
    revision: (Number.isFinite(beatRaw.revision) ? beatRaw.revision : beat.revision) + 1,
    segments: [...retain(beatRaw.segments ?? []), ...newSegments],
    ...(previous ? { revisions: [...beatRaw.revisions, previous] } : {}),
    audit: [...(Array.isArray(beatRaw.audit) ? beatRaw.audit : []), {
      id: `kit-a-${session.id.slice(-6)}`,
      kind: 'segment',
      chapter: chapterNo,
      count: newSegments.length,
      at: now,
      by: 'dsh-novel-kit',
    }],
  }
  const fadeNext = {
    ...fadeRaw,
    ...(session.bookId ? nextMemoryRevision(fadeRaw, now, fadeRaw.audit.length + 1) : {
      meta: { ...fadeRaw.meta, revision: fade.revision + 1, revisionAt: (fadeRaw.audit?.length ?? 0) + 1, updatedAt: now },
    }),
    cards: [...retain(fadeRaw.cards ?? []), ...newCards],
    ...(approved ? { threads: [
      ...(fadeRaw.threads ?? []).filter(t => !(revising && sameChapter(t) && t.type === '待核矛盾')),
      ...approved.conflicts,
    ] } : {}),
    audit: [...(Array.isArray(fadeRaw.audit) ? fadeRaw.audit : []), {
      id: `kit-a-${session.id.slice(-6)}-fade`,
      kind: 'digest',
      chapter: chapterNo,
      cards: newCards.length,
      at: now,
      by: 'dsh-novel-kit',
    }],
  }

  if (approved) {
    session.finishReview = { ...approved.receipt, items: session.pendingFinish.items
      .filter(item => review.choices[item.id] !== 'skip')
      .map(({ kind, gist, quote }) => ({ kind, gist, quote })) }
  }
  session.verification = { ok: verification.ok, blockers: verification.blockers, warnings: verification.warnings, stats: verification.stats, findings: (verification.findings ?? []).slice(0, 20) }
  session.state = transition(session, 'checking').state
  session.state = transition(session, 'committing').state
  session.transactionId = 'tx-' + session.id + '-' + randomUUID()
  session.commitBase = [
    { path: chapterRelPath, hash: chapterBeforeHash },
    { path: path.relative(root, beatFile), hash: beatSnap.hash },
    { path: path.relative(root, fadeFile), hash: fadeSnap.hash },
  ]
  await saveSession(root, session)

  let receipt
  try {
    await planTransaction({
      root,
      txId: session.transactionId,
      files: [
        { path: chapterFile, after: draft, beforeHash: chapterBeforeHash },
        { path: beatFile, after: beatNext, beforeHash: beatSnap.hash },
        { path: fadeFile, after: fadeNext, beforeHash: fadeSnap.hash },
      ],
    })
    receipt = await commitTransaction({ root, txId: session.transactionId })
  } catch (error) {
    session.state = transition(session, 'blocked', { reason: error.message, code: 'commit-failed' }).state
    session.blockedFrom = 'committing'
    await saveSession(root, session)
    throw error
  }

  // 正文与两本账在同一个事务里提交；不再先写正文再提交账本。
  session.state = transition(session, 'completed').state
  delete session.pendingFinish
  session.completedAt = new Date().toISOString()
  session.receipt = receipt
  session.receiptIds = [receipt.txId]
  session.chapterFile = chapterFile
  delete session.commitBase
  await saveSession(root, session)
  return { ok: true, idempotent: false, session, receipt, effects: receipt.effects, chapterFile }
  })
}

/** 查询会话或按书查活动会话。 */
export async function queryChapter({ root, sessionId, book, view = null, query = '', chapter = null, forModel = false, queryTrace = null }) {
  if (view === 'history') {
    if (!book) throw new Error('view=history 需要 book')
    return chapterHistory({ root, book })
  }
  if (view === 'memory' || view === 'style' || view === 'canon' || view === 'ledgers') {
    if (!book) throw new Error('view=' + view + ' 需要 book')
    const { bookId, binding, beat, fade, voice, voiceProfiles, fanfic, styleProfiles, settings } = await readContext(root, book, { includeFanfic: true })
    if (queryTrace) queryTrace.bookId = bookId
    if (view === 'ledgers') {
      return {
        ok: true, view,
        ledgers: {
          beat: beat ? { revision: beat.revision, chapters: beat.chapters.length, decisions: beat.decisions.length, segments: beat.segments.length } : null,
          fade: fade ? { revision: fade.revision, drift: fade.drift, cards: fade.cards.length } : null,
          voice: voice ? { works: voice.works.length } : null,
          fanfic: fanfic ? { revision: fanfic.revision, sourceId: fanfic.sourceId } : null,
        },
      }
    }
    if (view === 'style') {
      const base = styleView(voice, voiceProfiles)
      return {
        ok: true, view,
        ...base,
        available: base.available === true || (styleProfiles?.length ?? 0) > 0,
        kitProfiles: (styleProfiles ?? []).map((profile) => ({
          id: profile.id, name: profile.name, status: profile.status, version: profile.version,
          bands: profile.bands, rules: profile.rules, decisionPolicy: profile.decisionPolicy,
        })),
      }
    }
    let selected = forModel && sessionId
      ? await selectedSession(root, book, sessionId, chapter) : await activeSession(root, book)
    if (forModel && !sessionId && selected && chapter && selected.chapter !== chapter) {
      selected = await activeSession(root, book, chapter) ?? selected
    }
    if (forModel && selected && (selected.bookId ?? null) !== (bookId ?? null)) return identityConflict()
    const current = selected && forModel ? Math.min(chapter ?? selected.chapter, selected.chapter) : chapter ?? selected?.chapter ?? null
    const excluded = new Set(selected?.basisExcluded ?? [])
    if (forModel && (!Number.isSafeInteger(current) || current < 1)) {
      return { ok: false, code: 'chapter-required', message: '请先开章，或提供查询截止章号。' }
    }
    if (view === 'canon') {
      if (forModel && settings?.mode !== 'fanfic') return { ok: true, view, available: false }
      if (settings?.activeCanonSourceId) {
        const contract = await readWorldContract(root, book, settings.activeCanonSourceId).catch(() => null)
        if (contract) {
          const canonReady = isCanonReady(contract)
          const hash = contract.hash ?? contractHash(contract)
          if (forModel) {
            if (queryTrace) queryTrace.canonKeys = {}
            for (const group of ['facts', 'secrets', 'relationships', 'worldRules', 'addresses', 'timeline', 'characters', 'forbidden']) {
              contract[group] = (contract[group] ?? []).filter(item => !canonReason(group, item, current, excluded, canonKey(contract.sourceId, group, item)))
              // 只在本次工具调用内保留原条目身份。投影视图可能去掉 id，不能从角色名猜是哪一条。
              if (queryTrace) {
                const items = ['addresses', 'characters', 'secrets'].includes(group)
                  ? contract[group].filter(item => item && typeof item === 'object') : contract[group]
                queryTrace.canonKeys[group] = items.map(item => canonKey(contract.sourceId, group, item))
              }
            }
          }
          const project = contractToProject(contract, { book, revision: settings.revision })
          return {
            ok: true, view,
            ...(forModel ? { basisChapter: current } : {}),
            ...canonView(project, { characters: contract.characters ?? [], secrets: contract.secrets ?? [] }),
            source: 'kit',
            contractStatus: contract.status,
            contractRevision: contract.revision ?? 0,
            contractHash: hash,
            canonReady,
            facts: contract.facts ?? [],
            relationships: contract.relationships ?? [],
            timeline: contract.timeline ?? [],
            worldRules: contract.worldRules ?? [],
          }
        }
      }
      const legacyProject = binding?.fanficProject ?? null
      const fanficCanon = legacyProject ? await readFanficCanon(root, legacyProject).catch(() => null) : null
      return { ok: true, view, ...canonView(fanfic, fanficCanon), source: legacyProject ? 'fanfic' : null }
    }
    const visible = forModel && fade ? {
      ...fade,
      cards: fade.cards.filter(card => !memoryReason(card, current, excluded)).map(normalizeMemoryChapter),
      threads: (fade.threads ?? []).filter(item => item.type !== '待核矛盾' && !boundaryReason(item, current)),
      archive: { stubs: [] },
    } : fade
    if (query) return { ok: true, view, ...(forModel ? { basisChapter: current } : {}), ...searchMemory(visible, query) }
    return { ok: true, view, ...(forModel ? { basisChapter: current } : {}), ...memoryView(visible, { currentChapter: current }) }
  }
  if (view === 'conflicts') {
    if (!book) throw new Error('view=conflicts 需要 book')
    const scanned = await collectConflicts({ root, book })
    return { ok: true, view: 'conflicts', ...scanned }
  }
  if (sessionId) {
    const session = await loadOrFail(root, sessionId)
    return { ok: true, session }
  }
  if (!book) throw new Error('sessionId 或 book 必填')
  return { ok: true, session: await activeSession(root, book) }
}
/** 未完成事务的恢复状态（给 resume / 面板诊断用）。 */
export function resumeChapter(input) {
  return withChapterLock(input.root, 'chapter-resume', () => resumeChapterLocked(input))
}

async function inspectChapterTransaction(root, session) {
  const txId = session.transactionId
  try {
    const recovery = await recoverTransaction({ root, txId })
    const { beatFile, fadeFile } = ledgerFilesFor(root, session)
    const files = recovery.plan.files
    const dir = session.bookId ? bodyDir(root, session.bookId) : path.join(root, '正文')
    if (!txId.startsWith('tx-' + session.id + '-') || files.length !== 3 ||
        path.dirname(files[0].path) !== dir || chapterNumber(path.basename(files[0].path)) !== Number(session.chapter) ||
        files[0].afterHash !== session.draft?.hash ||
        files[1].path !== beatFile || files[2].path !== fadeFile ||
        (session.commitBase && files.some((file, i) => file.path !== path.resolve(root, session.commitBase[i].path) ||
          file.beforeHash !== session.commitBase[i].hash))) {
      throw new Error('章节与事务目标不匹配，请核对原工作区')
    }
    return recovery
  } catch (error) {
    if (error.code !== 'plan-missing') throw error
    try {
      await readTransactionReceipt({ root, txId })
      throw new Error('回执已存在但计划缺失，不能重放')
    } catch (e) {
      if (e.code !== 'receipt-missing') throw e
    }
    // 只在确认正文和两本账仍是提交前版本时解除提交状态。
    if (!session.commitBase && session.bookId && session.state === 'committing' &&
        session.chapterBase?.bookId === session.bookId && session.chapterBase.hash === null &&
        txId === 'tx-' + session.id + '-' + session.draft?.hash?.slice(0, 8)) {
      // 0.7.6 没有记录提交前的三个摘要。仅允许原文仍未创建且本章尚未入账的情况。
      const snapshot = await chapterSnapshot(root, session.bookId, session.chapter)
      const decisions = await readDecisions(root, session.bookId)
      const memory = await readMemory(root, session.bookId)
      const draft = await readDraft({ root, sessionId: session.id })
      if (draft.ok && draft.draft && !snapshot.name && !hasSegments(decisions, session.chapter) &&
          !memory.cards.some(card => Number(card.chapter) === Number(session.chapter))) {
        return { status: 'unplanned' }
      }
    }
    if (session.commitBase?.length !== 3) throw new Error('缺少事务计划与提交前快照，保留现场供核对')
    for (const item of session.commitBase) {
      if (await fileHashOrNull(await localTarget(root, item.path)) !== item.hash) throw new Error('缺少事务计划且文件已改变，请先核对')
    }
    return { status: 'unplanned' }
  }
}

async function resumeChapterLocked({ root, sessionId }) {
  const session = await loadOrFail(root, sessionId)
  if (['completed', 'aborted'].includes(session.state)) {
    return { ok: true, idempotent: true, session, recovery: { status: session.state } }
  }
  await checkOwner(root, session)
  let recovery = null
  if (session.transactionId) {
    try {
      recovery = await inspectChapterTransaction(root, session)
    } catch (error) {
      return { ok: false, code: 'recovery-invalid', message: error.message, session }
    }
    if (recovery.status === 'unplanned' || recovery.status === 'rolledBack') {
      delete session.finishReview
      session.state = recovery.status === 'rolledBack' ? 'aborted' : 'writing'
      session.transactionId = null
      delete session.commitBase
      delete session.blockedFrom
      delete session.lastError
      await saveSession(root, session)
      return { ok: true, session, recovery }
    }
  } else if (session.state === 'committing' || session.blockedFrom === 'committing') {
    return { ok: false, code: 'recovery-invalid', message: '缺少事务编号，请核对原工作区', session }
  }

  if (session.bookId && recovery?.files?.[0]?.state === 'pending' && recovery.plan.files[0].beforeHash &&
      session.revisionOf !== recovery.plan.files[0].beforeHash) {
    return { ok: false, code: 'chapter-conflict', message: '旧计划将覆盖已有正文，请先中止未提交的计划并明确修订。', session }
  }

  // 上次提交只落了一半 / 全部落盘但缺回执：resume 复用原计划补交并补回执。
  // 冲突一律停：保留现场，让作者决定，不能自动重放。
  if (recovery && (recovery.status === 'partial' || recovery.status === 'not_started' || (recovery.status === 'completed' && (recovery.receiptMissing || session.state !== 'completed')))) {
    try {
      const receipt = await resumeTransaction({ root, txId: session.transactionId })
      session.state = 'completed'
      delete session.pendingFinish
      session.completedAt = session.completedAt ?? new Date().toISOString()
      session.receipt = receipt
      session.receiptIds = [...new Set([...(session.receiptIds ?? []), session.transactionId])]
      delete session.commitBase
      session.chapterFile = (receipt.effects ?? []).map((item) => item.path).find((item) => String(item).endsWith('.md')) ?? null
      await saveSession(root, session)
      return { ok: true, resumed: true, session, recovery: { status: 'completed', receipt }, receipt }
    } catch (error) {
      return {
        ok: false,
        code: 'recovery-' + (error?.code ?? 'failed'),
        message: `续交失败：${String(error?.message ?? error)}`,
        recovery,
        session,
      }
    }
  }
  if (recovery?.status === 'conflict') {
    return {
      ok: false,
      code: 'recovery-conflict',
      message: '上一笔事务存在冲突；保留现场，先在面板核对或备份后再处理，不能自动重放。',
      recovery,
      session,
    }
  }

  // 旧口径会话（没有 contextFingerprintVersion）：显式 resume 时才重新装配，
  // 保留正文与待拍板状态，并要求重新提取与检查——不能拿旧指纹继续收尾。
  if (session.contextFingerprintVersion !== CONTEXT_FINGERPRINT_VERSION) {
    const current = await readContext(root, session.book)
    if (current.canon.ok === false) {
      return { ok: false, code: current.canon.code ?? 'canon-required', message: current.canon.message, session, recovery }
    }
    const context = assembleContext({
      beat: current.beat, fade: current.fade, voice: current.voice, voiceProfiles: current.voiceProfiles,
      styleBriefs: current.styleBriefs, fanfic: current.fanfic, chapter: session.chapter, mode: current.mode, excludedKeys: session.basisExcluded,
    })
    stampContext(session, context)
    session.binding = current.binding
    session.mode = current.mode
    session.settings = current.settings
    if (session.state === 'blocked' && session.blockedFrom) {
      session.state = transition(session, session.blockedFrom).state
      delete session.blockedFrom
    }
    await saveSession(root, session)
    return {
      ok: true,
      upgraded: true,
      session,
      recovery,
      context,
      message: '旧会话已按新口径重新装配依据；请重新提取与检查后再收尾。',
    }
  }
  // 模式可能在写作期间被切走（原创 ↔ 同人）；resume 不能把旧 canon 继续返回给作者。
  let refreshed = null
  const current = await readContext(root, session.book)
  if (session.mode !== current.mode) {
    if (current.canon.ok === false) {
      return { ok: false, code: current.canon.code ?? 'canon-required', message: current.canon.message, session, recovery }
    }
    const context = assembleContext({
      beat: current.beat, fade: current.fade, voice: current.voice, voiceProfiles: current.voiceProfiles,
      styleBriefs: current.styleBriefs, fanfic: current.fanfic, chapter: session.chapter, mode: current.mode, excludedKeys: session.basisExcluded,
    })
    session.context = context
    stampContext(session, context)
    session.binding = current.binding
    session.mode = current.mode
    session.settings = current.settings
    await saveSession(root, session)
    refreshed = { modeChanged: true, mode: current.mode, chars: context.chars }
  }

  // blocked（常见是 context_stale）：重新装配上下文并回到出错前的状态，让作者能继续收尾。
  if (session.state === 'blocked') {
    const { binding, beat, fade, voice, voiceProfiles, fanfic, mode, canon, styleBriefs } = await readContext(root, session.book)
    if (canon.ok === false) {
      return { ok: false, code: canon.code ?? 'canon-required', message: canon.message, session, recovery }
    }
    const context = assembleContext({ beat, fade, voice, voiceProfiles, styleBriefs, fanfic, chapter: session.chapter, mode, excludedKeys: session.basisExcluded })
    session.context = context
    stampContext(session, context)
    session.binding = binding
    session.mode = mode
    const candidates = ['preparing', 'awaiting_author', 'writing', 'checking', 'committing']
    session.state = candidates.includes(session.blockedFrom) ? session.blockedFrom : 'writing'
    session.lastError = null
    delete session.blockedFrom
    await saveSession(root, session)
    refreshed = { state: session.state, chars: context.chars }
  }

  return { ok: true, session, recovery, refreshed }
}

/**
 * 建计划：把作者的意图与待拍板提案挂到章节会话上，状态进入 awaiting_author。
 * 不写任何账本；确认拍板由作者在面板/聊天里做，模型不能自己 approved。
 * @param {{root:string, book:string, chapter:number, intent?:string, proposals?:object[]}} input
 */
export function planChapter(input) {
  return withChapterLock(input.root, 'chapter-plan', () => planChapterLocked(input))
}

async function planChapterLocked({ root, book, chapter, intent = '', proposals = [] }) {
  assertSafeName(book, 'book')
  const number = Number(chapter)
  if (!Number.isInteger(number) || number < 1) throw new Error('chapter 必须是正整数')
  const list = Array.isArray(proposals) ? proposals : []
  const contextInfo = await readContext(root, book)
  if (contextInfo.legacyBlocked) return { ok: false, ...LEGACY_BLOCKED }
  if (contextInfo.canon.ok === false) return { ok: false, code: contextInfo.canon.code, message: contextInfo.canon.message }
  const styleHint = compileDecisionHint(contextInfo.styleProfiles)
  let session = await activeSession(root, book, number)
  if (!session || Number(session.chapter) !== number) {
    const { binding, beat, fade, voice, voiceProfiles, fanfic, mode, styleBriefs, bookId, native } = contextInfo
    const chapterBase = await chapterSnapshot(root, bookId, number)
    if (native && (chapterBase.name || hasSegments(beat, number))) return chapterExists()
    const context = assembleContext({ beat, fade, voice, voiceProfiles, styleBriefs, fanfic, chapter: number, mode })
    session = {
      schemaVersion: 1,
      id: newSessionId(),
      book,
      bookId,
      native,
      chapter: number,
      chapterBase,
      mode,
      binding,
      requiredCapabilities: ['beat', 'fade'],
      state: 'awaiting_author',
      context,
      contextFingerprint: context.fingerprint,
      contextFingerprintVersion: CONTEXT_FINGERPRINT_VERSION,
      styleProfileIds: context.styleProfileIds ?? [],
      draft: null,
      transactionId: null,
      receiptIds: [],
      createdAt: new Date().toISOString(),
    }
  } else if ((session.bookId ?? null) !== (contextInfo.bookId ?? null)) {
    return identityConflict()
  }
  // 模型只能追加新提案。作者已处理的结果和待办均由会话保管。
  const annotated = (session.plan?.proposals ?? []).map((p, i) => ({ ...p, id: String(p.id ?? 'p-' + (i + 1)) }))
  const ids = new Set(annotated.map(p => p.id))
  for (const item of list) {
    if (!item || typeof item !== 'object') throw new Error('提案必须是对象')
    let id = String(item.id ?? '').trim()
    if (!id) {
      const duplicate = annotated.find(p => p.title === item.title && JSON.stringify(p.options) === JSON.stringify(item.options))
      if (duplicate) continue
      let n = annotated.length + 1
      while (ids.has('p-' + n)) n++
      id = 'p-' + n
    }
    if (ids.has(id)) continue
    ids.add(id)
    annotated.push(annotateProposal({ id, title: item.title, options: item.options, status: 'pending' }, contextInfo.styleProfiles))
  }
  const pendingDecisionIds = [...new Set([...(session.pendingDecisionIds ?? []),
    ...annotated.filter(p => (p.status ?? 'pending') === 'pending').map(p => p.id)])]
  session.plan = { intent: String(intent || session.plan?.intent || ''), proposals: annotated, styleHint }
  session.pendingDecisionIds = pendingDecisionIds
  if (session.state === 'writing' && pendingDecisionIds.length > 0) session.state = 'awaiting_author'
  await saveSession(root, session)
  return { ok: true, session, pending: pendingDecisionIds.length, styleHint, proposals: annotated }
}

/**
 * 中止：停止后续执行，保留正文与已提交账本。
 * @param {{root:string, sessionId:string, reason?:string}} input
 */
export function abortChapter(input) {
  return withChapterLock(input.root, 'chapter-abort', () => abortChapterLocked(input))
}

async function abortChapterLocked({ root, sessionId, reason = '' }) {
  const session = await loadOrFail(root, sessionId)
  if (['completed', 'aborted'].includes(session.state)) {
    return { ok: true, idempotent: true, session }
  }
  if (session.transactionId) {
    await checkOwner(root, session)
    const recovery = await inspectChapterTransaction(root, session)
    if (recovery.status === 'not_started') {
      await rollbackTransaction({ root, txId: session.transactionId })
    } else if (!['unplanned', 'rolledBack'].includes(recovery.status)) {
      return { ok: false, code: 'recovery-' + recovery.status, message: '部分或全部文件已经提交，不能直接中止。请先恢复或核对。', session }
    }
  }
  session.state = transition(session, 'aborted', { reason: String(reason ?? '') || '作者中止' }).state
  session.abortReason = String(reason ?? '')
  await saveSession(root, session)
  return { ok: true, session }
}

/**
 * 作者拍板：把会话里的一个提案写进 beat decisions（adopt），或只标记拒绝（reject）。
 * 这是唯一的「提案 → 账本」入口；模型只能提议，不能自己批准。
 * @param {{root:string, sessionId:string, proposalId:string, action?:'adopt'|'reject', option?:string, note?:string}} input
 */
export async function decideProposal({ root, sessionId, proposalId, book, chapter, sessionRevision, action = 'adopt', option = '', note = '' }) {
  return withChapterLock(root, 'decision', async () => {
  const session = await loadOrFail(root, sessionId)
  if (!session.bookId && !LEGACY_ALLOWED) return { ok: false, ...LEGACY_BLOCKED, sessionId }
  await checkOwner(root, session)
  if ((book != null && book !== session.book) || (chapter != null && Number(chapter) !== Number(session.chapter)) ||
      (sessionRevision != null && sessionRevision !== session.revision)) {
    return { ok: false, code: 'proposal-conflict', message: '提案或章节已变化，请刷新后核对。' }
  }
  const proposals = session.plan?.proposals ?? []
  proposals.forEach((item, i) => { item.id ??= 'p-' + (i + 1) })
  const index = proposals.findIndex((item) => String(item.id) === String(proposalId))
  if (index < 0) throw new Error(`没有这个提案：${proposalId}`)
  if (['completed', 'aborted'].includes(session.state)) throw new Error(`会话已 ${session.state}，不能再拍板`)
  const proposal = proposals[index]
  if (proposal.status === 'adopted' || proposal.status === 'rejected') {
    return { ok: true, idempotent: true, session, written: false, proposal }
  }

  if (action === 'reject') {
    proposal.status = 'rejected'
    session.pendingDecisionIds = (session.pendingDecisionIds ?? []).filter((id) => String(id) !== String(proposalId))
    releaseAwaitingIfReady(session)
    await saveSession(root, session)
    return { ok: true, session, written: false, proposal }
  }

  const options = Array.isArray(proposal.options) ? proposal.options : []
  const chosen = options.find((item) => item?.label === option) ?? (options.length === 1 ? options[0] : null)
  if (options.length > 0 && !chosen) {
    return { ok: false, code: 'option-required', message: `提案「${proposal.title ?? proposalId}」需要指定 option（${options.map((item) => item.label).join(' / ')}）`, options }
  }

  const { beatFile } = ledgerFilesFor(root, session)
  const beatSnap = await readJsonSnapshot(beatFile)
  const beatRaw = beatSnap.json
  // 业务可能已经落账、但会话保存失败（operation 重试）：按稳定提案 id 找回，不重复写 decision。
  const already = (Array.isArray(beatRaw.decisions) ? beatRaw.decisions : []).find((item) => String(item.proposalId) === String(proposalId) && String(item.id ?? '').includes(session.id.slice(-6)))
  if (already) {
    proposal.status = 'adopted'
    proposal.decidedAt = already.createdAt ?? new Date().toISOString()
    proposal.option = already.option ?? option
    session.pendingDecisionIds = (session.pendingDecisionIds ?? []).filter((id) => String(id) !== String(proposalId))
    if (!(session.decisions ?? []).some((item) => String(item.proposalId) === String(proposalId))) {
      session.decisions = [...(session.decisions ?? []), { id: already.id, proposalId: String(proposalId), choice: already.option ?? '', styleFit: already.styleFit ?? null, at: proposal.decidedAt }]
    }
    releaseAwaitingIfReady(session)
    await saveSession(root, session)
    return { ok: true, idempotent: true, recovered: true, written: false, session, decision: already, receipt: null, proposal }
  }
  const now = new Date().toISOString()
  // 原生决策账的 v3 形状：请求（模型/作者看到的问题）+ 回答（作者凭据）分开存；
  // 只有作者拍板时才同时落 request/answer/decision，模型不能自己补 answeredAt。
  let requestId = null
  let answerId = null
  let requests = Array.isArray(beatRaw.requests) ? beatRaw.requests : []
  let answers = Array.isArray(beatRaw.answers) ? beatRaw.answers : []
  if (session.bookId) {
    requestId = `req-${session.id}-${index + 1}`
    answerId = `ans-${session.id}-${index + 1}`
    const existingRequest = requests.find((item) => String(item?.id) === requestId)
    if (!existingRequest) {
      requests = [...requests, {
        id: requestId,
        chapter: Number(session.chapter),
        question: String(proposal.title ?? `第 ${session.chapter} 章拍板`),
        options: options.map((item) => String(item?.label ?? '')),
        status: 'answered',
        createdAt: now,
        answeredAt: now,
        source: 'kit',
      }]
    } else {
      requests = requests.map((item) => String(item?.id) === requestId ? { ...item, status: 'answered', answeredAt: now } : item)
    }
    if (!answers.some((item) => String(item?.id) === answerId)) {
      answers = [...answers, {
        id: answerId,
        requestId,
        option: chosen?.label ?? '',
        note: String(note ?? ''),
        answeredAt: now,
        by: 'author',
        source: 'kit',
      }]
    }
  }
  const decision = {
    id: `kit-d-${session.id.slice(-6)}-${index + 1}`,
    chapter: Number(session.chapter),
    title: String(proposal.title ?? `第 ${session.chapter} 章拍板`),
    kind: '分叉',
    change: String(chosen?.impact || chosen?.label || note || '（作者确认）'),
    option: chosen?.label ?? '',
    proposalId: String(proposalId),
    ...(requestId ? { requestId, answerId } : {}),
    styleFit: chosen?.styleFit ?? null,
    styleWhy: chosen?.styleWhy ?? '',
    effect: 'option-recorded',
    status: 'committed',
    source: 'kit',
    createdAt: now,
  }
  const beatNext = {
    ...beatRaw,
    revision: (Number.isFinite(beatRaw.revision) ? beatRaw.revision : (Array.isArray(beatRaw.revisions) ? beatRaw.revisions.length : 0) + (Array.isArray(beatRaw.audit) ? beatRaw.audit.length : 0)) + 1,
    ...(session.bookId ? { requests, answers } : {}),
    decisions: [...(Array.isArray(beatRaw.decisions) ? beatRaw.decisions : []), decision],
    audit: [...(Array.isArray(beatRaw.audit) ? beatRaw.audit : []), { id: `kit-a-${session.id.slice(-6)}-d`, kind: 'decision', chapter: Number(session.chapter), decisionId: decision.id, at: now, by: 'dsh-novel-kit' }],
  }
  const txId = `tx-${session.id}-decision-${index + 1}`
  await planTransaction({ root, txId, files: [{ path: beatFile, after: beatNext, beforeHash: beatSnap.hash }] })
  const receipt = await commitTransaction({ root, txId })

  proposal.status = 'adopted'
  proposal.decidedAt = now
  proposal.option = chosen?.label ?? ''
  session.pendingDecisionIds = (session.pendingDecisionIds ?? []).filter((id) => String(id) !== String(proposalId))
  session.decisions = [...(session.decisions ?? []), { id: decision.id, proposalId: String(proposalId), choice: chosen?.label ?? '', styleFit: decision.styleFit, at: now }]
  releaseAwaitingIfReady(session)
  await saveSession(root, session)
  return { ok: true, session, written: true, decision, effect: decision.effect, receipt, proposal }
  })
}

/**
 * 改选一个已拍板决策：不直接改正文，只追加一条「改选」并生成重写工单。
 * 旧决策保留；同 decisionId 重试幂等。
 */
export async function reviseDecision({ root, book, decisionId, newOption, note = '' }) {
  return withLock({ root, flowId: 'decision-revise' }, async () => {
  assertSafeName(book, 'book')
  const option = requireString(newOption, 'newOption')
  const { beatFile, native: nativeLedger } = await ledgerFilesForBook(root, book)
  if (!nativeLedger && !LEGACY_ALLOWED) return { ok: false, ...LEGACY_BLOCKED }
  const snap = await readJsonSnapshot(beatFile)
  const beat = snap.json
  const decisions = Array.isArray(beat.decisions) ? beat.decisions : []
  const old = decisions.find((item) => String(item.id) === String(decisionId))
  if (!old) return { ok: false, code: 'decision-not-found', message: '没有这条决策：' + decisionId }
  const revisionId = `kit-d-rev-${String(decisionId)}-${sha256(option).slice(0, 6)}`
  const existing = decisions.find((item) => String(item.id) === revisionId)
  if (existing) {
    return { ok: true, idempotent: true, decision: existing, workOrder: existing.workOrder ?? '' }
  }
  const now = new Date().toISOString()
  const workOrder = [
    '# 重写工单 · ' + String(old.title ?? old.id),
    '',
    '- 原选择：' + String(old.option ?? '（未记录）'),
    '- 新方向：' + option,
    '- 变更说明：' + (note || '（作者改选）'),
    '- 影响章节：第 ' + String(old.chapter ?? '?') + ' 章起；旧线保留在 beat 账本',
    '- 下一步：从与旧选择绑定的段落起重写；检查称呼、知情和后续决策是否仍成立。',
  ].join('\n')
  const decision = {
    id: revisionId,
    chapter: Number(old.chapter) || null,
    title: String(old.title ?? '改选'),
    kind: '改选',
    change: note || `改选：${old.option ?? '?'} → ${option}`,
    option,
    proposalId: old.proposalId ?? null,
    supersedes: String(decisionId),
    effect: 'option-revised',
    status: 'committed',
    source: 'kit',
    workOrder,
    createdAt: now,
  }
  const next = {
    ...beat,
    revision: (Number.isFinite(beat.revision) ? beat.revision : (Array.isArray(beat.revisions) ? beat.revisions.length : 0) + (Array.isArray(beat.audit) ? beat.audit.length : 0)) + 1,
    decisions: [...decisions, decision],
    audit: [...(Array.isArray(beat.audit) ? beat.audit : []), { id: `kit-a-rev-${String(decisionId)}`, kind: 'decision-revised', chapter: decision.chapter, decisionId: revisionId, supersedes: String(decisionId), at: now, by: 'dsh-novel-kit' }],
  }
  const txId = `tx-revise-${revisionId}`
  await planTransaction({ root, txId, files: [{ path: beatFile, after: next, beforeHash: snap.hash }] })
  const receipt = await commitTransaction({ root, txId })
  return { ok: true, idempotent: false, decision, workOrder, receipt }
  })
}

function draftConflict(sessionId) {
  return { ok: false, code: 'draft-conflict', sessionId, message: '草稿文件已在外部修改，请核对文件并重新保存、提取。' }
}

function identityConflict() {
  return { ok: false, code: 'session-owner-conflict', message: '已有会话与本书身份不符，保留原草稿，请先核对。' }
}

function chapterExists() {
  return { ok: false, code: 'chapter-exists', message: '本章已有正文或段落记录，请先在正文页阅读，确认后再修订。' }
}

const hasSegments = (beat, number) => beat?.segments?.some(item => Number(item.chapter) === number)
function chapterNumber(name) {
  const number = Number(/^第(\d+)章(?:[_\s-].*)?\.md$/iu.exec(name)?.[1])
  return Number.isSafeInteger(number) && number > 0 ? number : null
}

export async function readChapterBody({ root, book, chapter }) {
  const entry = await resolveBook(root, book)
  const number = Number(chapter)
  if (!entry || !Number.isSafeInteger(number) || number < 1) throw new Error('作品或章节无效')
  await verifyBookRecord(root, entry)
  const { name, hash } = await chapterSnapshot(root, entry.bookId, number)
  if (!name) return { ok: false, code: 'chapter-missing', message: '未找到本章正文，请核对文件和段落记录。' }
  const text = await readFile(path.join(bodyDir(root, entry.bookId), name), 'utf8')
  if (sha256(text) !== hash) throw new Error('原文已变化，请重新阅读。')
  return { ok: true, book, chapter: number, name, text, hash, chars: [...text].length }
}

// 开章时固定已有文件身份。尚未创建正文时允许稍后由计划标题决定新文件名。
async function chapterSnapshot(root, bookId, chapter) {
  const dir = bookId ? bodyDir(root, bookId) : path.join(root, '正文')
  await localTarget(root, dir)
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    entries = []
  }
  const matches = entries.filter(entry => chapterNumber(entry.name) === Number(chapter))
  if (matches.length > 1 || matches.some(entry => !entry.isFile())) {
    throw Object.assign(new Error('同章存在多个文件或非常规文件，请先核对正文目录。'), { code: 'chapter-conflict' })
  }
  const name = matches[0]?.name ?? null
  const hash = name ? sha256(await readFile(path.join(dir, name), 'utf8')) : null
  return { bookId: bookId ?? null, name, hash }
}

export async function checkChapterBase(root, session) {
  await checkOwner(root, session)
  return resolveChapterFile(root, session)
}

async function resolveChapterFile(root, session, title) {
  const { bookId, chapter, chapterBase } = session
  const current = await chapterSnapshot(root, bookId, chapter)
  // 旧会话没有开章基线，只允许新建，不能假定已有文件可覆盖。
  if ((bookId && (session.revisionOf ?? null) !== current.hash) ||
      (chapterBase && chapterBase.bookId !== current.bookId) ||
      (chapterBase?.name ?? null) !== current.name || (chapterBase?.hash ?? null) !== current.hash) {
    throw Object.assign(new Error('正文文件已变化，请保留草稿、核对外部修改后重新开章。'), { code: 'chapter-conflict' })
  }
  const dir = bookId ? bodyDir(root, bookId) : path.join(root, '正文')
  const safe = String(title ?? '').replace(/[\\/:*?"<>|\n\r\t]/g, '').trim().slice(0, 40)
  const name = current.name ?? ('第' + Number(chapter) + '章' + (safe ? '_' + safe : '') + '.md')
  return { file: path.join(dir, name), beforeHash: current.hash }
}

/**
 * 章节历史：每个章号取最近一个会话，给出状态/字数/正文文件。
 * 原生书合并已登记段落和磁盘正文，目录点击默认只读。
 * @param {{root:string, book:string, limit?:number}} input
 */
export async function chapterHistory({ root, book, limit = 60 }) {
  assertSafeName(book, 'book')
  const sessions = await sessionsForBook(root, book)
  const seen = new Map()
  for (const session of sessions) {
    const key = Number(session.chapter)
    if (!seen.has(key)) seen.set(key, session)
  }
  const record = await resolveBook(root, book)
  const bodies = new Map()
  if (record) {
    const dir = await localTarget(root, bodyDir(root, record.bookId))
    const ledger = await readDecisions(root, record.bookId)
    for (const item of ledger.segments) {
      const n = Number(item.chapter)
      if (Number.isSafeInteger(n) && n > 0 && !seen.has(n)) seen.set(n, { state: 'completed' })
    }
    for (const file of await readdir(dir, { withFileTypes: true })) {
      const n = chapterNumber(file.name)
      if (!n || !file.isFile()) continue
      bodies.set(n, path.join(dir, file.name))
      if (!seen.has(n)) seen.set(n, { state: 'completed' })
    }
  }
  const chapters = [...seen.entries()]
    .map(([chapter, session]) => ({
      chapter,
      state: session.state,
      chars: session.draftChars ?? null,
      completedAt: session.completedAt ?? null,
      chapterFile: bodies.get(chapter) ?? (record ? null : session.chapterFile ?? null),
      hasBody: bodies.has(chapter),
      sessionId: session.id ?? null,
      verification: session.verification ?? null,
    }))
    .sort((a, b) => b.chapter - a.chapter)
    .slice(0, Math.max(1, Math.min(200, Number(limit) || 60)))
  return { ok: true, book, total: seen.size, chapters }
}
