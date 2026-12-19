// 五件旧数据的单向只读导入器（第一版：保留原始 + 激活 beat/fade/正文）。
//
// 硬规则：
// - 只读 .dsh-novel-beat / -fade / -voice / -fanfic / -conductor；绝不写/移动/删除源文件。
// - 导入是复制到 .dsh-novel-kit/imports/<bookId>/<batchId>/ 并生成 kit 原生 decisions/memory/正文。
// - 目标书已有原生数据时默认拒绝，必须显式 replace（防止静默覆盖 kit 新创作）。
// - beat v3 的 request/answer/gate 暂不转换成 kit 决策；原样保存在导入批次里，标 warning。
import { copyFile, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { sha256, writeJsonAtomic } from '../../storage/atomic-json.js'
import { stageImport } from './stage.js'
import { rollbackTransaction } from '../../storage/transaction.js'
import { withLock } from '../../storage/locks.js'
import { bookRecordFile, ensureBookHoldingLock, bodyDir, bookDir, listBodyFiles, importsDir, readBooks, writeBooks, resolveBook } from '../store.js'
import { readDecisions, writeDecisions } from '../decisions.js'
import { readMemory, writeMemoryHoldingLock } from '../memory.js'
import { isDeepStrictEqual } from 'node:util'
import { emptyMedia, readMedia, writeMediaHoldingLock, mediaFromLegacy } from '../media.js'
import { BOOK_ID_RE, emptyDecisions, emptyMemory, normalizeBookName } from '../schema.js'
import { ingestSource, sourceDir } from '../../engine/sources.js'
import { writeProjectSettingsUnlocked, projectSettingsFile } from '../../engine/settings.js'
import { defaultWorldContract, worldContractFile, readWorldContract, isCanonReady, computeContentHash, canonRoot } from '../../engine/canon.js'

export const LEGACY_DIRS = Object.freeze({
  beat: '.dsh-novel-beat',
  fade: '.dsh-novel-fade',
  voice: '.dsh-novel-voice',
  fanfic: '.dsh-novel-fanfic',
  conductor: '.dsh-novel-conductor',
})

function safeName(value) {
  const name = String(value ?? '')
  if (!name || name === '.' || name === '..' || /[\\/\u0000]/u.test(name)) throw new Error(`旧数据目录名不合法：${JSON.stringify(name)}`)
  return name
}

/** 只取 fanfic canon 里已确认的桶；pending/rejected 不能因为“导入了”就变成 kit 生效依据。 */
function confirmedRows(fanfic, bucket) {
  const canon = fanfic?.canon ?? {}
  const rows = canon[bucket] ?? canon[`${bucket}.json`] ?? []
  return Array.isArray(rows) ? rows.filter((row) => row && row.status === 'confirmed') : []
}

function textOf(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return ''
}

/** 有 project.sourceId 时精确匹配；没有唯一匹配返回 null（调用方必须失败关闭）。 */
function selectFanficSource(fanfic) {
  const candidates = fanfic?.sources ?? []
  const wanted = String(fanfic?.project?.sourceId ?? '').trim()
  if (wanted) return candidates.find((item) => String(item.sourceId ?? '') === wanted) ?? null
  return candidates.length === 1 ? candidates[0] : null
}

/**
 * fanfic 的章节切分比 kit 的通用 splitChapters 更准（它已经按原著导入了 index）。
 * 原文不变时，把 fanfic 的 chapters/index 复制进 kit native sources/，避免
 * 整本只切出 ch001、novel_canon read ch006 读不到。
 */
async function applyFanficChapters(root, sourceId, source) {
  if (!source?.file) return null
  const legacySourceDir = path.dirname(source.file)
  const index = await readJsonOrNull(path.join(legacySourceDir, 'index.json'))
  if (!index || !Array.isArray(index.chapters) || index.chapters.length === 0) return null
  const target = sourceDir(root, sourceId)
  const chapters = []
  for (const row of index.chapters) {
    if (!/^ch\d{3,}$/u.test(row?.id)) throw new Error('同人原文章节编号无效')
    const body = await readFile(path.join(legacySourceDir, 'chapters', `${row.id}.txt`), 'utf8').catch(() => null)
    if (body === null) continue
    await writeFile(path.join(target, 'chapters', `${row.id}.txt`), body, 'utf8')
    chapters.push({ ...row, chars: [...body].length })
  }
  if (chapters.length === 0) return null
  const metaFile = path.join(target, 'meta.json')
  const meta = await readJsonOrNull(metaFile)
  if (meta) {
    await writeJsonAtomic(metaFile, { ...meta, chapterCount: chapters.length, chapters }, { ensureDir: true })
  }
  const indexFile = path.join(target, 'index.json')
  const kitIndex = await readJsonOrNull(indexFile)
  if (kitIndex) {
    await writeJsonAtomic(indexFile, { ...kitIndex, chapterCount: chapters.length, chapters }, { ensureDir: true })
  }
  return { chapterCount: chapters.length }
}

/**
 * fanfic canon → kit WorldContract 的最小语义投影。
 * 只映射已确认条目；未知/空字段丢弃，不补造事实。返回 null 表示没有可生效内容。
 */
function buildFanficContract({ book, sourceId, title, fanfic }) {
  const contract = defaultWorldContract({ book, sourceId, title })
  const facts = []
  for (const row of confirmedRows(fanfic, 'facts')) {
    const entity = textOf(row.subject, row.entity, row.subjectName)
    const value = textOf(row.value, row.object)
    if (entity && value) facts.push({ entity, key: textOf(row.predicate, row.key), value })
  }
  const characters = []
  for (const row of confirmedRows(fanfic, 'characters')) {
    const name = textOf(row.name)
    if (!name) continue
    characters.push({
      name,
      aliases: Array.isArray(row.aliases) ? row.aliases.filter((item) => typeof item === 'string' && item.trim()) : [],
      role: textOf(row.role) || null,
    })
  }
  const addresses = []
  for (const row of confirmedRows(fanfic, 'addresses')) {
    if (textOf(row.from) && textOf(row.to) && textOf(row.form)) {
      addresses.push({
        from: textOf(row.from),
        to: textOf(row.to),
        form: textOf(row.form),
        public: textOf(row.publicForm, row.public) || null,
        private: textOf(row.privateForm, row.private) || null,
        fromChapter: textOf(row.fromChapter) || null,
      })
    }
  }
  const secrets = []
  for (const row of confirmedRows(fanfic, 'secrets')) {
    const what = textOf(row.what, row.text)
    if (what) secrets.push({ what, publicAtChapter: row.publicAtChapter ?? null, knownBy: Array.isArray(row.knownBy) ? row.knownBy : [] })
  }
  const worldRules = []
  for (const row of confirmedRows(fanfic, 'worldRules')) {
    const text = textOf(row.rule, row.text)
    if (text) worldRules.push({ text })
  }
  const forbidden = []
  for (const item of fanfic?.project?.exports?.forbidden ?? []) {
    const text = textOf(item)
    if (text) forbidden.push({ text })
  }
  contract.facts = facts
  contract.characters = characters
  contract.addresses = addresses
  contract.secrets = secrets
  contract.worldRules = worldRules
  contract.forbidden = forbidden
  contract.relationships = []
  contract.timeline = []
  contract.contractRevision = 1
  contract.revision = 1
  const ready = facts.length + characters.length + addresses.length + secrets.length + worldRules.length + forbidden.length > 0
  contract.status = ready ? 'confirmed' : 'pending-extraction'
  if (ready) contract.confirmedAt = new Date().toISOString()
  contract.contentHash = computeContentHash(contract)
  const projected = { facts, characters, addresses, secrets, worldRules, forbidden }
  contract.fanficCanonHash = sha256(JSON.stringify(projected))
  return {
    contract,
    counts: {
      facts: facts.length, characters: characters.length, addresses: addresses.length,
      secrets: secrets.length, worldRules: worldRules.length, forbidden: forbidden.length,
    },
    unsupportedFields: ['relationships', 'timeline', 'fact.evidenceRefs'],
  }
}

async function dirEntries(base) {
  try {
    return (await readdir(base, { withFileTypes: true })).filter((entry) => entry.isDirectory() && !entry.name.startsWith('.')).map((entry) => entry.name)
  } catch {
    return []
  }
}

async function readJsonOrNull(file) {
  try {
    const text = (await readFile(file, 'utf8')).replace(/^\uFEFF/u, '')
    return JSON.parse(text)
  } catch (error) {
    if (error?.code === 'ENOENT' || /ENOENT/.test(String(error?.message ?? ''))) return null
    throw new Error(`旧数据读不出来（${file}）：${String(error?.message ?? error)}`)
  }
}

async function readJsonDir(dir) {
  const out = []
  for (const name of await dirEntries(dir)) {
    const data = await readJsonOrNull(path.join(dir, name, 'profile.json')).catch(() => null)
    if (data) out.push({ name, data })
  }
  return out
}

async function readJsonFiles(dir) {
  let names = []
  try {
    names = (await readdir(dir, { withFileTypes: true })).filter((entry) => entry.isFile() && entry.name.endsWith('.json')).map((entry) => entry.name)
  } catch {
    return []
  }
  const out = []
  for (const name of names) {
    if (name === 'index.json') continue
    const data = await readJsonOrNull(path.join(dir, name)).catch(() => null)
    if (data) out.push({ name: name.replace(/\.json$/u, ''), data })
  }
  return out
}

async function readJsonl(file) {
  try {
    const text = (await readFile(file, 'utf8')).replace(/^\uFEFF/u, '')
    return text.split(/\r?\n/u).filter((line) => line.trim()).map((line) => JSON.parse(line))
  } catch {
    return []
  }
}

async function fileInfo(file) {
  try {
    const info = await stat(file)
    if (!info.isFile()) return null
    const buffer = await readFile(file)
    return { file, bytes: buffer.length, sha256: sha256(buffer.toString('utf8')) }
  } catch {
    return null
  }
}

/** 只读扫描五件目录；不创建、不修改。 */
export async function discoverLegacy(root) {
  if (typeof root !== 'string' || !path.isAbsolute(root)) throw new Error('legacy: root 必须是绝对路径')
  const out = { root, beat: [], fade: [], voice: [], fanfic: [], conductor: [] }
  for (const [kind, dir] of Object.entries(LEGACY_DIRS)) {
    out[kind] = await dirEntries(path.join(root, dir))
  }
  return out
}

/** 读一份 beat book.json；保留原始与来源判断。 */
export async function readLegacyBeat(root, book) {
  const name = safeName(book)
  const file = path.join(root, LEGACY_DIRS.beat, name, 'book.json')
  const raw = await readJsonOrNull(file)
  if (!raw) return null
  return {
    file,
    raw,
    schemaVersion: Number.isInteger(raw.schemaVersion) ? raw.schemaVersion : 1,
    kitOrigin: raw?.meta?.source === 'dsh-novel-kit' || raw?.meta?.createdBy === 'dsh-novel-kit',
    requests: Array.isArray(raw.requests) ? raw.requests : [],
    answers: Array.isArray(raw.answers) ? raw.answers : [],
    decisions: Array.isArray(raw.decisions) ? raw.decisions : [],
    segments: Array.isArray(raw.segments) ? raw.segments : [],
    canon: Array.isArray(raw.canon) ? raw.canon : [],
    obligations: Array.isArray(raw.obligations) ? raw.obligations : [],
    forks: Array.isArray(raw.forks) ? raw.forks : [],
    audit: Array.isArray(raw.audit) ? raw.audit : [],
    revisions: Array.isArray(raw.revisions) ? raw.revisions : [],
    revision: Number.isFinite(raw.revision) ? raw.revision : 0,
  }
}

export async function readLegacyFade(root, book) {
  const name = safeName(book)
  const file = path.join(root, LEGACY_DIRS.fade, name, 'memory.json')
  const raw = await readJsonOrNull(file)
  if (!raw) return null
  return {
    file,
    raw,
    schemaVersion: Number.isInteger(raw.schemaVersion) ? raw.schemaVersion : 1,
    kitOrigin: raw?.meta?.source === 'dsh-novel-kit',
    chapters: raw.chapters && typeof raw.chapters === 'object' ? raw.chapters : {},
    cards: Array.isArray(raw.cards) ? raw.cards : [],
    entities: raw.entities && typeof raw.entities === 'object' ? raw.entities : {},
    places: raw.places && typeof raw.places === 'object' ? raw.places : {},
    threads: Array.isArray(raw.threads) ? raw.threads : [],
    povDistortions: Array.isArray(raw.povDistortions) ? raw.povDistortions : [],
    policy: raw.policy && typeof raw.policy === 'object' ? raw.policy : null,
    archive: raw.archive && typeof raw.archive === 'object' ? raw.archive : null,
    audit: Array.isArray(raw.audit) ? raw.audit : [],
    revision: Number.isFinite(raw?.meta?.revision) ? raw.meta.revision : 0,
  }
}

export async function readLegacyVoice(root, library) {
  const name = safeName(library)
  const dir = path.join(root, LEGACY_DIRS.voice, name)
  const libraryRaw = await readJsonOrNull(path.join(dir, 'library.json'))
  if (!libraryRaw) return null
  const profiles = await readJsonDir(path.join(dir, 'profiles'))
  const personas = await readJsonFiles(path.join(dir, 'personas'))
  const ratings = await readJsonl(path.join(dir, 'ratings.jsonl'))
  const reader = await readJsonOrNull(path.join(dir, 'reader.json'))
  return { dir, library: libraryRaw, profiles, personas, ratings, reader }
}

export async function readLegacyFanfic(root, project) {
  const name = safeName(project)
  const dir = path.join(root, LEGACY_DIRS.fanfic, name)
  const projectRaw = await readJsonOrNull(path.join(dir, 'project.json'))
  if (!projectRaw) return null
  const canon = {}
  for (const file of ['characters.json', 'secrets.json', 'facts.json', 'worldRules.json', 'addresses.json', 'contradictions.json', 'proposals.json', 'world.json', 'relationships.json']) {
    const value = await readJsonOrNull(path.join(dir, 'canon', file))
    if (value !== null) canon[file] = value
  }
  const media = await readJsonOrNull(path.join(dir, 'media.json'))
  const avatars = await readJsonOrNull(path.join(dir, 'avatars.json'))
  const sources = []
  for (const sourceId of await dirEntries(path.join(dir, 'source'))) {
    const info = await fileInfo(path.join(dir, 'source', sourceId, 'raw.txt'))
    if (info) sources.push({ sourceId, ...info })
  }
  return { dir, project: projectRaw, canon, media, avatars, sources }
}

export async function readLegacyConductor(root, book) {
  const name = safeName(book)
  const dir = path.join(root, LEGACY_DIRS.conductor)
  const books = await readJsonOrNull(path.join(dir, 'books.json'))
  const bookJson = await readJsonOrNull(path.join(dir, 'book.json'))
  const bookRuns = await dirEntries(path.join(dir, 'books', name, 'runs'))
  const runs = []
  for (const runId of bookRuns) {
    const data = await readJsonOrNull(path.join(dir, 'books', name, 'runs', runId, 'run.json')).catch(() => null)
    if (data) runs.push({ runId, data })
  }
  if (!books && !bookJson && runs.length === 0) return null
  return { books, book: bookJson, runs }
}

async function markdownFiles(dir) {
  try {
    return (await readdir(dir, { withFileTypes: true }))
      .filter(entry => entry.isFile() && /\.md$/iu.test(entry.name)).map(entry => entry.name)
      .sort((a, b) => a.localeCompare(b, 'zh-Hans-CN', { numeric: true }))
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
}

// 书名目录由书名确定归属，公共目录逐个显式选择。禁止通过书名选中原生书目录。
export async function listLegacyBody(root, book, publicBody = []) {
  const shared = path.join(root, '正文')
  const dir = path.join(shared, safeName(book))
  if (!Array.isArray(publicBody)) throw new Error('公共正文选择必须是文件名数组')
  const names = BOOK_ID_RE.test(book) ? [] : await markdownFiles(dir)
  const owned = new Set(names.map(name => name.toLowerCase()))
  const files = names.map(name => ({ name, dir, file: path.join(dir, name) }))
  if (publicBody.length) {
    const available = new Set(await markdownFiles(shared))
    for (const name of new Set(publicBody)) {
      if (!available.has(name)) throw new Error('公共正文已变化，请重新扫描：' + name)
      if (owned.has(name.toLowerCase())) throw new Error('公共正文与书名目录同名，请核对：' + name)
      files.push({ name, dir: shared, file: path.join(shared, name) })
    }
  }
  return files
}

function toNativeDecisions({ bookId, book, beat }) {
  const doc = emptyDecisions({ bookId, book })
  return {
    ...doc,
    requests: beat.requests,
    answers: beat.answers,
    decisions: beat.decisions,
    segments: beat.segments,
    canon: beat.canon,
    obligations: beat.obligations,
    audit: beat.audit,
    revisions: beat.revisions,
    importedFrom: { kind: 'beat', schemaVersion: beat.schemaVersion, sourceRevision: beat.revision, file: beat.file },
  }
}

function toNativeMemory({ bookId, book, fade }) {
  const doc = emptyMemory({ bookId, book })
  return {
    ...doc,
    chapters: fade.chapters,
    cards: fade.cards,
    entities: fade.entities,
    places: fade.places,
    threads: fade.threads,
    povDistortions: fade.povDistortions,
    policy: fade.policy ?? doc.policy,
    archive: fade.archive ?? doc.archive,
    audit: fade.audit,
    importedFrom: { kind: 'fade', schemaVersion: fade.schemaVersion, sourceRevision: fade.revision, file: fade.file },
  }
}

function assertWritableTarget(decisions, memory, media, { replace = false } = {}) {
  // 只忽略时间。实体、归档、策略、来源、审计及未知扩展字段都属于已有数据。
  const empty = (value, factory) => {
    const template = factory({ bookId: value.bookId, book: value.book, now: value.createdAt })
    return isDeepStrictEqual({ ...value, updatedAt: template.updatedAt }, template)
  }
  if (!replace && (!empty(decisions, emptyDecisions) || !empty(memory, emptyMemory) || !empty(media, emptyMedia))) {
    throw new Error('目标书已有原生数据；导入默认拒绝覆盖（确认后用 replace:true 重新导入为新快照）')
  }
}

async function saveRaw(dir, name, value) {
  if (value === null || value === undefined) return null
  const file = path.join(dir, name)
  await writeJsonAtomic(file, value, { ensureDir: true })
  return fileInfo(file)
}

async function copyIfExists(source, target) {
  if (!source || !target) return null
  try {
    await mkdir(path.dirname(target), { recursive: true })
    await copyFile(source, target)
    return fileInfo(target)
  } catch (error) {
    if (error?.code === 'ENOENT' || /ENOENT/.test(String(error?.message ?? ''))) return null
    throw error
  }
}

/**
 * 导入一本书：五件的 beat/fade/voice/fanfic/conductor + 正文。
 * @param {{root:string, book:string, mode?:'original'|'fanfic', sources?:object, replace?:boolean}} input
 */
function normalizeOperationId(value) {
  if (value === undefined || value === null || value === '') return null
  const id = String(value).trim()
  if (!/^[A-Za-z0-9._-]{1,120}$/u.test(id)) throw new Error('operationId 必须是 1–120 字符的字母/数字/._-')
  return id
}

async function findImportByOperation(root, operationId) {
  let entries = []
  try {
    entries = await readdir(importsDir(root), { withFileTypes: true })
  } catch {
    return null
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const journal = await readJsonOrNull(path.join(importsDir(root), entry.name, 'journal.json'))
    if (journal?.operationId !== operationId) continue
    const manifest = await readJsonOrNull(path.join(importsDir(root), entry.name, 'manifest.json'))
    if (manifest?.status === 'completed' && journal.status === 'completed') return { kind: 'completed', batchId: entry.name, manifest }
    if (journal?.status === 'importing') return { kind: 'importing', batchId: entry.name, journal }
  }
  return null
}

async function updateJournal(file, patch) {
  const current = await readJsonOrNull(file)
  await writeJsonAtomic(file, { ...(current ?? {}), ...patch }, { ensureDir: true })
}

/**
 * 回滚一次“新书”导入：只删除由这次导入创建的 bookId/正文/settings/source/contract，
 * 并从 books.json 移除记录。已有书（newBook=false）拒绝自动删除，交给作者从备份恢复。
 */
export function rollbackImport(options = {}) {
  return withLock({ root: options.root, flowId: 'legacy-rollback' }, () => rollbackHoldingLock(options))
}

async function rollbackHoldingLock({ root, batchId, reason = 'manual' }) {
  if (!/^imp-[a-z0-9-]+$/iu.test(batchId)) throw new Error('导入批次编号无效')
  const batchDir = path.join(importsDir(root), String(batchId ?? ''))
  const journalFile = path.join(batchDir, 'journal.json')
  const journal = await readJsonOrNull(journalFile)
  if (!journal) throw new Error(`找不到导入批次 ${batchId}`)
  if (journal.status === 'completed') throw new Error('已完成批次不自动回滚；请显式导出/备份后处理')
  if (journal.status === 'rolledBack') return { ok: true, already: true, batchId }
  if (journal.txId) {
    if (journal.txId !== 'tx-' + batchId) throw new Error('导入事务与批次不匹配')
    await rollbackTransaction({ root, txId: journal.txId })
    await updateJournal(journalFile, { status: 'rolledBack', rolledBackAt: new Date().toISOString(), reason })
    return { ok: true, batchId, bookId: journal.bookId, book: journal.book }
  }
  if (journal.newBook !== true || !journal.bookId) {
    throw new Error('目标书在导入前已存在，拒绝自动回滚；请从导入前备份恢复或人工核对')
  }
  const book = String(journal.book ?? '')
  await rm(bookDir(root, journal.bookId), { recursive: true, force: true })
  await rm(bodyDir(root, journal.bookId), { recursive: true, force: true })
  await rm(projectSettingsFile(root, book), { force: true })
  const index = await readBooks(root)
  const books = index.books.filter(item => item.bookId !== journal.bookId)
  await writeBooks(root, { ...index, books, activeBookId: index.activeBookId === journal.bookId ? books[0]?.bookId ?? null : index.activeBookId })
  if (journal.sourceNew === true && journal.sourceId) {
    await rm(path.join(root, '.dsh-novel-kit', 'sources', journal.sourceId), { recursive: true, force: true })
  }
  if (journal.contractNew === true && journal.sourceId) {
    await rm(path.join(canonRoot(root, book), journal.sourceId), { recursive: true, force: true })
  }
  await updateJournal(journalFile, {
    status: 'rolledBack', rolledBackAt: new Date().toISOString(), reason: String(reason),
  })
  return { ok: true, batchId, bookId: journal.bookId, book }
}

function resultFromManifest(root, batchId, manifest) {
  const sources = manifest.sources ?? {}
  return {
    ok: true,
    reused: true,
    operationId: manifest.operationId ?? null,
    book: manifest.book,
    bookId: manifest.bookId,
    batchId,
    batchDir: path.join(importsDir(root), batchId),
    imported: {
      decisions: sources.beat?.decisions ?? 0,
      segments: sources.beat?.segments ?? 0,
      canon: sources.beat?.canon ?? 0,
      cards: sources.fade?.cards ?? 0,
      threads: sources.fade?.threads ?? 0,
      profiles: sources.voice?.profiles ?? 0,
      personas: sources.voice?.personas ?? 0,
      ratings: sources.voice?.ratings ?? 0,
      fanficSources: sources.fanfic?.sources ?? 0,
      mediaSources: sources.fanfic?.mediaSources ?? 0,
      mediaEvidence: sources.fanfic?.mediaEvidence ?? 0,
      canonBound: manifest.canon?.bound === true,
      canonReady: manifest.canon?.ready === true,
      body: sources.body ?? 0,
    },
    canon: manifest.canon ?? null,
    warnings: Array.isArray(manifest.warnings) ? manifest.warnings : [],
  }
}

export async function importLegacyBook({ root, book, mode = 'original', sources = {}, replace = false, operationId = null } = {}) {
  return withLock({ root, flowId: 'legacy-import' }, async () => {
  const name = normalizeBookName(book)
  const opId = normalizeOperationId(operationId)
  if (opId) {
    const prior = await findImportByOperation(root, opId)
    if (prior?.kind === 'completed') {
      if (prior.manifest.book !== name) throw new Error(`operationId ${opId} 已被另一本书（${prior.manifest.book}）使用`)
      return resultFromManifest(root, prior.batchId, prior.manifest)
    }
    if (prior?.kind === 'importing') {
      if (prior.journal.book !== name) throw new Error('导入操作号属于另一本书')
      // 新书失败批次可以自动清理后重试；已有书必须由作者决定恢复方式。
      if (prior.journal.newBook === true) {
        await rollbackHoldingLock({ root, batchId: prior.batchId, reason: 'auto-retry' })
      } else {
        throw new Error(`operationId ${opId} 有未完成批次 ${prior.batchId}；目标书已存在，先检查/人工回滚再重试`)
      }
    }
  }
  const existingBook = await resolveBook(root, name)
  const beat = sources.beat === false ? null : await readLegacyBeat(root, name)
  const fade = sources.fade === false ? null : await readLegacyFade(root, name)
  const voice = sources.voice ? await readLegacyVoice(root, sources.voice) : null
  const fanfic = sources.fanfic ? await readLegacyFanfic(root, sources.fanfic) : null
  if (sources.fanfic && !fanfic) throw new Error('所选同人项目已不可用，请重新扫描')
  if (sources.voice && !voice) throw new Error('所选文风档案已不可用，请重新扫描')
  const conductor = sources.conductor === false ? null : await readLegacyConductor(root, name)
  // 同人导入必须在任何写入前确认来源唯一；否则先写账本再失败会留下半成品。
  if (fanfic && mode === 'fanfic' && !selectFanficSource(fanfic)?.file) {
    throw new Error('fanfic 项目无法按 sourceId 唯一确定原文来源：拒绝导入，避免绑定错误或旧 canon')
  }
  const body = sources.body === false ? [] : await listLegacyBody(root, name, sources.publicBody)
  if (!beat && !fade && !voice && !fanfic && !conductor && body.length === 0) {
    throw new Error('没有找到可导入的旧数据')
  }

  const batchId = 'imp-' + randomUUID()
  const batchDir = path.join(importsDir(root), batchId)
  await mkdir(batchDir, { recursive: true })
  const manifest = await stageImport({ root, batchDir, batchId, book: name, existingBook, body, replace, operationId: opId },
    stage => prepareImport({ root: stage, live: root, batchId, batchDir, name, mode, opId, beat, fade, voice, fanfic, conductor, body, replace }))
  return { ...resultFromManifest(root, batchId, manifest), reused: false }
  })
}

async function prepareImport({ root, live, batchId, batchDir, name, mode, opId, beat, fade, voice, fanfic, conductor, body, replace }) {
  const target = await ensureBookHoldingLock({ root, book: name, mode })
  const bookId = target.bookId
  const currentDecisions = await readDecisions(root, bookId)
  const currentMemory = await readMemory(root, bookId)
  const currentMedia = await readMedia(root, bookId)
  assertWritableTarget(currentDecisions, currentMemory, currentMedia, { replace })
  if (!replace && (await listBodyFiles(live, bookId)).length > 0) {
    throw new Error('目标书正文目录已有章节文件；导入默认拒绝覆盖（确认后用 replace:true 重新导入为新快照）')
  }

  const files = []
  const warnings = []
  if (target.record.mode !== mode) {
    const index = await readBooks(root)
    index.books.find(item => item.bookId === bookId).mode = mode
    await writeBooks(root, index)
    await writeJsonAtomic(bookRecordFile(root, bookId), {
      ...target.record, mode, revision: target.record.revision + 1, updatedAt: new Date().toISOString(),
    })
  }

  if (beat) {
    if (beat.schemaVersion >= 3) warnings.push(`beat schemaVersion=${beat.schemaVersion}：request/answer/gate 未转换成 kit 决策，原样保存在导入批次`)
    files.push(await saveRaw(batchDir, 'beat-book.json', beat.raw))
  }
  if (fade) files.push(await saveRaw(batchDir, 'fade-memory.json', fade.raw))
  if (voice) {
    files.push(await saveRaw(batchDir, 'voice-library.json', voice.library))
    for (const profile of voice.profiles) files.push(await saveRaw(path.join(batchDir, 'voice', 'profiles'), `${profile.name}.json`, profile.data))
    for (const persona of voice.personas) files.push(await saveRaw(path.join(batchDir, 'voice', 'personas'), `${persona.name}.json`, persona.data))
    const ratingsCopied = await copyIfExists(path.join(voice.dir, 'ratings.jsonl'), path.join(batchDir, 'voice', 'ratings.jsonl'))
    if (ratingsCopied) files.push(ratingsCopied)
    if (voice.reader) files.push(await saveRaw(path.join(batchDir, 'voice'), 'reader.json', voice.reader))
  }
  if (fanfic) {
    files.push(await saveRaw(batchDir, 'fanfic-project.json', fanfic.project))
    for (const [file, value] of Object.entries(fanfic.canon)) files.push(await saveRaw(path.join(batchDir, 'fanfic', 'canon'), file, value))
    if (fanfic.media) files.push(await saveRaw(batchDir, 'fanfic-media.json', fanfic.media))
    if (fanfic.avatars) files.push(await saveRaw(batchDir, 'fanfic-avatars.json', fanfic.avatars))
    for (const source of fanfic.sources) {
      const copied = await copyIfExists(source.file, path.join(batchDir, 'fanfic', 'source', source.sourceId, 'raw.txt'))
      if (copied) files.push(copied)
    }
  }
  if (conductor) {
    files.push(await saveRaw(batchDir, 'conductor-books.json', conductor.books))
    files.push(await saveRaw(batchDir, 'conductor-book.json', conductor.book))
    for (const run of conductor.runs) files.push(await saveRaw(path.join(batchDir, 'conductor', 'runs'), `${run.runId}.json`, run.data))
  }

  const bodyFiles = []
  for (const item of body) {
    const targetFile = path.join(bodyDir(root, bookId), item.name)
    const copied = await copyIfExists(item.file, targetFile)
    if (!copied) throw new Error('正文源文件不可读：' + item.name)
    bodyFiles.push({ name: item.name, sha256: copied.sha256, bytes: copied.bytes, source: item.file })
  }

  if (beat || fade) {
    const decisions = beat ? toNativeDecisions({ bookId, book: name, beat }) : { ...currentDecisions }
    const memory = fade ? toNativeMemory({ bookId, book: name, fade }) : { ...currentMemory }
    await writeDecisions(root, bookId, decisions, { expectedRevision: currentDecisions.revision })
    await writeMemoryHoldingLock(root, bookId, memory, { expectedRevision: currentMemory.revision })
  }
  if (fanfic?.media) {
    await writeMediaHoldingLock(root, bookId, mediaFromLegacy(fanfic.media, { bookId, book: name }), { expectedRevision: currentMedia.revision })
  }

  let canonImport = null
  if (fanfic && mode !== 'fanfic') {
    warnings.push('已保留同人快照，原创模式下未绑定原著。')
  }
  if (fanfic && mode === 'fanfic') {
    const source = selectFanficSource(fanfic)
    const title = fanfic.project?.title ?? name
    const { sourceId } = await ingestSource({ root, file: source.file, title })
    const built = buildFanficContract({ book: name, sourceId, title, fanfic })
    let contract
    let reused = false
    try {
      contract = await readWorldContract(live, name, sourceId)
      reused = true
      if (contract.fanficCanonHash && contract.fanficCanonHash !== built.contract.fanficCanonHash) {
        throw new Error('fanfic canon 投影已变化：拒绝复用旧 world.json；请先导出旧数据/确认后再显式重建')
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      contract = built.contract
      await writeJsonAtomic(worldContractFile(root, name, sourceId), contract, { ensureDir: true })
    }
    // 已有的内容寻址来源可能被其他作品引用，不能用新分章覆盖。
    const existing = await readJsonOrNull(path.join(sourceDir(live, sourceId), 'meta.json'))
    if (existing) await rm(sourceDir(root, sourceId), { recursive: true, force: true })
    const chapters = existing ?? await applyFanficChapters(root, sourceId, source)
    const ready = isCanonReady(contract)
    canonImport = {
      bound: true, sourceId, reused, ready, status: contract.status, counts: built.counts,
      sourceMatched: sourceId.startsWith(source.sourceId.replace(/^src_/u, '')),
      chapters: chapters?.chapterCount ?? null, unsupportedFields: built.unsupportedFields,
    }
    if (!ready) warnings.push('契约没有已确认内容，请先审阅同人设定。')
  }
  const settings = await writeProjectSettingsUnlocked(root, name, {
    bookId, mode, ...(canonImport ? { activeCanonSourceId: canonImport.sourceId } : {}),
  })
  if (canonImport) canonImport.settingsRevision = settings.revision
  if (mode === 'fanfic' && !settings.activeCanonSourceId) warnings.push('同人模式尚未绑定原著，开章前需先绑定。')

  const manifest = {
    schemaVersion: 1,
    batchId,
    bookId,
    book: name,
    mode,
    operationId: opId,
    canon: canonImport,
    createdAt: new Date().toISOString(),
    status: 'completed',
    origin: beat?.kitOrigin || fade?.kitOrigin ? 'kit-legacy-or-mixed' : 'five-plugin',
    sources: {
      beat: beat ? { file: beat.file, schemaVersion: beat.schemaVersion, kitOrigin: beat.kitOrigin, decisions: beat.decisions.length, segments: beat.segments.length, canon: beat.canon.length } : null,
      fade: fade ? { file: fade.file, schemaVersion: fade.schemaVersion, kitOrigin: fade.kitOrigin, cards: fade.cards.length, threads: fade.threads.length } : null,
      voice: voice ? { dir: voice.dir, profiles: voice.profiles.length, personas: voice.personas.length, ratings: voice.ratings.length, reader: Boolean(voice.reader) } : null,
      fanfic: fanfic ? { dir: fanfic.dir, canon: Object.keys(fanfic.canon), sources: fanfic.sources.length, mediaSources: fanfic.media?.sources?.length ?? 0, mediaEvidence: fanfic.media?.evidence?.length ?? 0 } : null,
      conductor: conductor ? { runs: conductor.runs.length } : null,
      body: bodyFiles.length,
    },
    body: bodyFiles,
    files: files.filter(Boolean),
    warnings,
  }
  return manifest
}

/** 只读预览：不写任何文件；给 UI 导入向导用。 */
export async function previewLegacy(root) {
  const found = await discoverLegacy(root)
  const publicBody = await markdownFiles(path.join(root, '正文'))
  const names = [...new Set([...found.beat, ...found.fade, ...found.fanfic, ...found.conductor])].sort()
  const items = []
  for (const name of names) {
    const beat = await readLegacyBeat(root, name).catch(() => null)
    const fade = await readLegacyFade(root, name).catch(() => null)
    items.push({
      book: name,
      origin: beat?.kitOrigin || fade?.kitOrigin ? 'kit-legacy-or-mixed' : 'five-plugin',
      beat: beat ? { schemaVersion: beat.schemaVersion, kitOrigin: beat.kitOrigin, decisions: beat.decisions.length, segments: beat.segments.length } : null,
      fade: fade ? { schemaVersion: fade.schemaVersion, cards: fade.cards.length } : null,
      hasFanfic: found.fanfic.includes(name),
      body: (await listLegacyBody(root, name)).length,
    })
  }
  return { root, found, items, publicBody }
}
