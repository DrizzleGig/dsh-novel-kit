// kit 原生人物卡（voice persona 的 kit 侧）：
// 与“文笔档案”分开，按书存；未确认的提案不进入写作简报。
//
// 目录：.dsh-novel-kit/personas/<bookId>/personas.json
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { readJsonSnapshot, sha256, writeJsonAtomic } from '../storage/atomic-json.js'
import { withLock } from '../storage/locks.js'
import { assertBookId, PERSONAS_FORMAT } from './schema.js'
import { bookRecordFile, personasFile } from './store.js'

const FIELDS = ['narrative', 'inner', 'action', 'choice', 'dialogue']
const STATUS = new Set(['proposed', 'confirmed', 'rejected'])

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

async function fallbackBookName(root, bookId) {
  try {
    const record = (await readJsonSnapshot(bookRecordFile(root, bookId))).json
    return typeof record?.book === 'string' && record.book ? record.book : bookId
  } catch {
    return bookId
  }
}

function emptyPersonas({ bookId, book, now = new Date().toISOString() } = {}) {
  return {
    format: PERSONAS_FORMAT,
    schemaVersion: 1,
    bookId,
    book,
    revision: 0,
    personas: [],
    audit: [],
    createdAt: now,
    updatedAt: now,
  }
}

function validate(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('personas 必须是对象')
  if (data.format !== PERSONAS_FORMAT) throw new Error(`personas.format 必须是 ${PERSONAS_FORMAT}`)
  if (data.schemaVersion !== 1) throw new Error('personas.schemaVersion 必须是 1')
  assertBookId(data.bookId)
  if (!Array.isArray(data.personas)) throw new Error('personas.personas 必须是数组')
  if (!Array.isArray(data.audit)) throw new Error('personas.audit 必须是数组')
  for (const persona of data.personas) {
    if (!persona || typeof persona.id !== 'string' || !persona.id) throw new Error('persona.id 必填')
    if (typeof persona.name !== 'string' || !persona.name) throw new Error('persona.name 必填')
    if (!STATUS.has(persona.status)) throw new Error(`persona.status 不支持：${persona.status}`)
  }
  return data
}

export async function readPersonas(root, bookId) {
  assertBookId(bookId)
  try {
    return validate((await readJsonSnapshot(personasFile(root, bookId))).json)
  } catch (error) {
    if (error?.code === 'ENOENT' || /ENOENT/.test(String(error?.message ?? error))) {
      return emptyPersonas({ bookId, book: await fallbackBookName(root, bookId) })
    }
    throw new Error(`personas.json 读不出来：${String(error?.message ?? error)}`)
  }
}

/**
 * persona 快照导入（0.2 P0）：
 * - 只读快照，不写 .dsh-novel-persona；
 * - 同项目同内容快照重复导入时跳过；
 * - 默认导入为 proposed，作者用现有确认流程逐张确认；
 * - 已导入的卡按稳定 id 更新，不碰作者在 kit 原生创建的其他卡。
 */
function stableStringify(value) {
  const sort = (item) => {
    if (Array.isArray(item)) return item.map(sort)
    if (item && typeof item === 'object') {
      const out = {}
      for (const key of Object.keys(item).sort()) out[key] = sort(item[key])
      return out
    }
    return item
  }
  return JSON.stringify(sort(value))
}

export function personaSnapshotHash(snapshot) {
  const copy = { ...snapshot }
  delete copy.hash
  return sha256(stableStringify(copy))
}

function assertPersonaSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) throw new Error('persona 快照必须是对象')
  if (snapshot.schemaVersion !== 1) throw new Error(`不支持的 persona 快照版本：${snapshot.schemaVersion}`)
  if (!Array.isArray(snapshot.cards)) throw new Error('persona 快照缺少 cards 数组')
  if (!snapshot.hash) throw new Error('persona 快照缺少 hash')
  if (personaSnapshotHash(snapshot) !== snapshot.hash) throw new Error('persona 快照 hash 不匹配（文件被修改或损坏）')
  return snapshot
}

/** @param {string} file */
export async function readPersonaSnapshotFile(file) {
  const text = await readFile(file, 'utf8')
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new Error(`persona 快照不是合法 JSON：${String(error?.message ?? error)}`)
  }
  return assertPersonaSnapshot(parsed)
}

function asLines(items) {
  return [...new Set((Array.isArray(items) ? items : [])
    .map((item) => {
      if (item && typeof item === 'object') return String(item.text ?? item.statement ?? item.label ?? item.value ?? '').trim()
      return String(item ?? '').trim()
    })
    .filter(Boolean))]
}

function mapPersonaCard(card, { constraints = [], confirmed = false, snapshot, now = new Date().toISOString() } = {}) {
  if (!card || typeof card !== 'object') throw new Error('persona 快照 card 不是对象')
  const personaId = String(card.personaId ?? '').trim()
  if (!personaId) throw new Error('persona 快照 card 缺 personaId')
  const relevantRules = (Array.isArray(constraints) ? constraints : [])
    .filter((rule) => rule && rule.status === 'active')
    .filter((rule) => rule.scope === 'book' || String(rule.targetId ?? '') === personaId)
  const behavior = (Array.isArray(card.behavior) ? card.behavior : []).map((item) => {
    if (!item || typeof item !== 'object') return ''
    return [item.when, item.does, item.antiPattern ? `避免${item.antiPattern}` : ''].filter(Boolean).join(' → ')
  }).filter(Boolean)
  const speech = card.speech && typeof card.speech === 'object' ? card.speech : {}
  const tags = [...(Array.isArray(card.tags) ? card.tags : [])].map(String).filter(Boolean)
  const fields = {
    narrative: asLines([card.background, card.appearance]).join('\n'),
    inner: asLines([card.summary, card.values, card.motives, card.flaws]).join('\n'),
    action: behavior.slice(0, 30).join('\n'),
    choice: relevantRules.map((rule) => String(rule.statement ?? '').trim()).filter(Boolean).slice(0, 20).join('\n'),
    dialogue: asLines([
      speech.register,
      speech.sentenceLength,
      speech.addressForms,
      (speech.tabooWords || []).length ? `禁忌：${(speech.tabooWords || []).join('、')}` : '',
    ]).join('\n'),
  }
  return {
    id: `per-persona-${personaId}`,
    name: String(card.name || '未命名人物').trim() || '未命名人物',
    aliases: Array.isArray(card.aliases) ? card.aliases.map(String).filter(Boolean).slice(0, 30) : [],
    status: confirmed ? 'confirmed' : 'proposed',
    fields: Object.fromEntries(FIELDS.filter((key) => fields[key]).map((key) => [key, fields[key]])),
    evidence: [],
    note: [`persona ${snapshot.personaVersion || '?'}`, card.role ? `角色：${card.role}` : '', tags.length ? `标签：${tags.join('、')}` : '']
      .filter(Boolean).join(' · '),
    importedFromPersona: {
      snapshotId: snapshot.snapshotId,
      projectId: snapshot.projectId,
      personaId,
      personaRevision: Number(snapshot.personaRevision) || 0,
      personaVersion: String(snapshot.personaVersion || ''),
      cardRevision: Number(card.revision) || 1,
    },
    createdAt: now,
    updatedAt: now,
  }
}

function previewFromCards(current, snapshot, { constraints = [], confirmed = false } = {}) {
  const existing = new Map(current.personas.map((item) => [item.id, item]))
  const now = new Date().toISOString()
  const cards = snapshot.cards.map((card) => mapPersonaCard(card, { constraints, confirmed, snapshot, now }))
  const added = []
  const updated = []
  const unchanged = []
  for (const card of cards) {
    const before = existing.get(card.id)
    if (!before) {
      added.push(card)
      continue
    }
    if (before.importedFromPersona && before.importedFromPersona.projectId !== snapshot.projectId) {
      throw new Error('另一项目已占用该人物 ID，请先核对人物来源：' + card.id)
    }
    const strip = (value) => {
      const copy = { ...value }
      delete copy.createdAt
      delete copy.updatedAt
      return copy
    }
    if (stableStringify(strip(before)) === stableStringify(strip(card))) unchanged.push(card.id)
    else updated.push(card)
  }
  return { cards, added, updated, unchanged, missing: current.personas.filter((item) => !cards.some((card) => card.id === item.id)).map((item) => item.id) }
}

function sameSnapshot(current, checked) {
  const prior = current.importedFromPersona
  return prior?.projectId === checked.projectId && prior?.hash === checked.hash
}

/** 只算 diff，不写入；供 UI/作者确认。 */
export async function previewPersonaSnapshot({ root, bookId, snapshot, snapshotFile = '', confirmed = false } = {}) {
  assertBookId(bookId)
  const data = snapshot ?? (snapshotFile ? await readPersonaSnapshotFile(snapshotFile) : null)
  if (!data) throw new Error('previewPersonaSnapshot: snapshot 或 snapshotFile 必填')
  const checked = assertPersonaSnapshot(data)
  const current = await readPersonas(root, bookId)
  const constraints = Array.isArray(checked.constraints) ? checked.constraints : []
  const idempotent = sameSnapshot(current, checked)
  const diff = idempotent
    ? { added: [], updated: [], unchanged: current.personas.filter(p => p.importedFromPersona).map(p => p.id), missing: [] }
    : previewFromCards(current, checked, { constraints, confirmed })
  return {
    ok: true,
    idempotent,
    revision: current.revision,
    hash: checked.hash,
    personaRevision: Number(checked.personaRevision) || 0,
    snapshotId: checked.snapshotId,
    added: diff.added.map((item) => ({ id: item.id, name: item.name })),
    updated: diff.updated.map((item) => ({ id: item.id, name: item.name })),
    unchanged: diff.unchanged,
    missing: diff.missing,
  }
}

/** 导入快照；同项目相同快照 no-op，内容变更后逐张套用并记审计。 */
export async function importPersonaSnapshot({ root, bookId, snapshot, snapshotFile = '', confirmed = false, expectedRevision = null, expectedHash = null } = {}) {
  assertBookId(bookId)
  const data = snapshot ?? (snapshotFile ? await readPersonaSnapshotFile(snapshotFile) : null)
  if (!data) throw new Error('importPersonaSnapshot: snapshot 或 snapshotFile 必填')
  const checked = assertPersonaSnapshot(data)
  if (expectedHash && checked.hash !== expectedHash) throw new Error('人物快照已改变，请重新预览')
  return withLock({ root, flowId: 'persona-import' }, async () => {
    const current = await readPersonas(root, bookId)
    if (Number.isInteger(expectedRevision) && current.revision !== expectedRevision) {
      throw new Error(`personas revision 冲突：期望 ${expectedRevision}，实际 ${current.revision}`)
    }
    if (sameSnapshot(current, checked)) {
      return {
        ok: true,
        idempotent: true,
        revision: current.revision,
        added: [],
        updated: [],
        unchanged: current.personas.filter((item) => item.importedFromPersona).map((item) => item.id),
      }
    }
    const constraints = Array.isArray(checked.constraints) ? checked.constraints : []
    const diff = previewFromCards(current, checked, { constraints, confirmed })
    if (!diff.added.length && !diff.updated.length) {
      return { ok: true, idempotent: false, revision: current.revision, added: [], updated: [], unchanged: diff.unchanged }
    }
    const byId = new Map([...current.personas, ...diff.added, ...diff.updated].map((item) => [item.id, item]))
    const personas = [...byId.values()]
    const now = new Date().toISOString()
    const document = await writePersonas(root, bookId, {
      ...clone(current),
      personas,
      importedFromPersona: {
        snapshotId: checked.snapshotId,
        projectId: checked.projectId,
        personaRevision: Number(checked.personaRevision) || 0,
        personaVersion: String(checked.personaVersion || ''),
        hash: checked.hash,
        importedAt: now,
      },
      audit: [
        ...current.audit,
        {
          id: `kit-a-persona-import-${String(checked.snapshotId || now).slice(-8)}`,
          kind: 'persona-import',
          snapshotId: checked.snapshotId,
          personaRevision: Number(checked.personaRevision) || 0,
          added: diff.added.map((item) => item.id),
          updated: diff.updated.map((item) => item.id),
          at: now,
          by: 'dsh-novel-kit',
        },
      ],
    }, { expectedRevision })
    return {
      ok: true,
      idempotent: false,
      revision: document.revision,
      added: diff.added.map((item) => item.id),
      updated: diff.updated.map((item) => item.id),
      unchanged: diff.unchanged,
    }
  })
}

async function writePersonas(root, bookId, next, { expectedRevision = null } = {}) {
  const current = await readPersonas(root, bookId)
  if (Number.isInteger(expectedRevision) && current.revision !== expectedRevision) {
    throw new Error(`personas revision 冲突：期望 ${expectedRevision}，实际 ${current.revision}`)
  }
  const now = new Date().toISOString()
  const document = validate({
    ...next,
    format: PERSONAS_FORMAT,
    schemaVersion: 1,
    bookId,
    book: next.book ?? current.book,
    revision: current.revision + 1,
    updatedAt: now,
  })
  await writeJsonAtomic(personasFile(root, bookId), document, { ensureDir: true })
  return document
}

function normalizeEvidence(evidence) {
  return (Array.isArray(evidence) ? evidence : []).map((item) => ({
    ...(item?.sourceId ? { sourceId: String(item.sourceId) } : {}),
    ...(item?.chapter !== undefined ? { chapter: Number(item.chapter) || 0 } : {}),
    ...(item?.quote ? { quote: String(item.quote) } : {}),
    ...(item?.hash ? { hash: String(item.hash) } : {}),
    ...(item?.kind ? { kind: String(item.kind) } : {}),
  }))
}

/** 提议一张人物卡；状态 proposed，进简报前必须由作者确认。 */
export async function createPersona({ root, bookId, name, aliases = [], fields = {}, evidence = [], note = '' } = {}) {
  assertBookId(bookId)
  const displayName = String(name ?? '').trim()
  if (!displayName) throw new Error('createPersona: name 必填')
  return withLock({ root, flowId: 'persona-create' }, async () => {
    const current = await readPersonas(root, bookId)
    const now = new Date().toISOString()
    const persona = {
      id: `per-${randomUUID()}`,
      name: displayName,
      aliases: Array.isArray(aliases) ? aliases.map(String).filter(Boolean) : [],
      status: 'proposed',
      fields: Object.fromEntries(FIELDS.filter((key) => fields?.[key]).map((key) => [key, String(fields[key])])),
      evidence: normalizeEvidence(evidence),
      note: String(note ?? ''),
      createdAt: now,
      updatedAt: now,
    }
    const next = {
      ...clone(current),
      personas: [...current.personas, persona],
      audit: [...current.audit, { id: `kit-a-persona-create-${persona.id.slice(-8)}`, kind: 'persona-proposed', personaId: persona.id, at: now, by: 'dsh-novel-kit' }],
    }
    const document = await writePersonas(root, bookId, next)
    return { ok: true, persona, revision: document.revision }
  })
}

/** 作者确认；只确认 proposed，重复确认幂等。 */
export async function confirmPersona({ root, bookId, personaId, expectedRevision = null } = {}) {
  assertBookId(bookId)
  return withLock({ root, flowId: 'persona-confirm' }, async () => {
    const current = await readPersonas(root, bookId)
    const persona = current.personas.find((item) => String(item?.id) === String(personaId))
    if (!persona) throw new Error(`没有这张人物卡：${personaId}`)
    if (persona.status === 'confirmed') return { ok: true, idempotent: true, persona, revision: current.revision }
    const now = new Date().toISOString()
    const personas = current.personas.map((item) => String(item?.id) === String(personaId) ? { ...item, status: 'confirmed', confirmedAt: now, updatedAt: now } : item)
    const document = await writePersonas(root, bookId, {
      ...clone(current),
      personas,
      audit: [...current.audit, { id: `kit-a-persona-confirm-${String(personaId).slice(-8)}`, kind: 'persona-confirmed', personaId: String(personaId), at: now, by: 'author' }],
    }, { expectedRevision })
    return { ok: true, idempotent: false, persona: personas.find((item) => String(item?.id) === String(personaId)), revision: document.revision }
  })
}

/** 只给已确认的人物卡，按字段拼成简报；未确认/拒绝的一律不注入。 */
export function personaBrief(document, { limit = 8 } = {}) {
  const data = validate(document)
  const confirmed = data.personas.filter((item) => item.status === 'confirmed').slice(0, Math.max(1, Math.min(30, Number(limit) || 8)))
  return {
    available: confirmed.length > 0,
    count: confirmed.length,
    personas: confirmed.map((item) => ({
      id: item.id,
      name: item.name,
      aliases: item.aliases ?? [],
      ...Object.fromEntries(FIELDS.filter((key) => item.fields?.[key]).map((key) => [key, item.fields[key]])),
    })),
  }
}

export async function listPersonas(root, bookId, { status = null } = {}) {
  const document = await readPersonas(root, bookId)
  return {
    ok: true,
    revision: document.revision,
    personas: status ? document.personas.filter((item) => item.status === status) : document.personas,
  }
}