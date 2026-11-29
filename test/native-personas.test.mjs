// 0.8 voice persona 起步：提案/确认分开，未确认不进入简报。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ensureBook } from '../lib/native/store.js'
import { createPersona, confirmPersona, importPersonaSnapshot, listPersonas, personaBrief, personaSnapshotHash, previewPersonaSnapshot, readPersonas } from '../lib/native/personas.js'

test('人物卡：proposed 不进简报，confirm 后进；重复确认幂等', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'kit-native-persona-'))
  const book = await ensureBook({ root, book: '人物书' })
  const created = await createPersona({
    root, bookId: book.bookId, name: '陈凡', aliases: ['小凡'],
    fields: { narrative: '第三人称贴着走', inner: '先怀疑再行动', dialogue: '短句，少解释' },
    evidence: [{ sourceId: 'src1', chapter: 3, quote: '陈凡没说话。', kind: 'action' }],
  })
  assert.equal(created.ok, true)
  assert.equal(created.persona.status, 'proposed')

  const before = personaBrief(await readPersonas(root, book.bookId))
  assert.equal(before.available, false)
  assert.equal(before.count, 0)

  const confirmed = await confirmPersona({ root, bookId: book.bookId, personaId: created.persona.id })
  assert.equal(confirmed.ok, true)
  assert.equal(confirmed.persona.status, 'confirmed')
  const after = personaBrief(await readPersonas(root, book.bookId))
  assert.equal(after.available, true)
  assert.equal(after.count, 1)
  assert.equal(after.personas[0].name, '陈凡')
  assert.equal(after.personas[0].narrative, '第三人称贴着走')
  assert.equal(after.personas[0].evidence, undefined, '简报不带原始证据')

  const again = await confirmPersona({ root, bookId: book.bookId, personaId: created.persona.id })
  assert.equal(again.idempotent, true)
  assert.equal((await listPersonas(root, book.bookId, { status: 'confirmed' })).personas.length, 1)
  assert.equal(existsSync(path.join(root, '.dsh-novel-voice')), false)
})

test('人物卡：未知 id 报错；两份提案只有确认的那份进简报', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'kit-native-persona-two-'))
  const book = await ensureBook({ root, book: '人物书二' })
  const a = await createPersona({ root, bookId: book.bookId, name: '甲', fields: { inner: '冷静' } })
  await createPersona({ root, bookId: book.bookId, name: '乙', fields: { inner: '冲动' } })
  await confirmPersona({ root, bookId: book.bookId, personaId: a.persona.id })
  const brief = personaBrief(await readPersonas(root, book.bookId))
  assert.deepEqual(brief.personas.map((item) => item.name), ['甲'])
  await assert.rejects(() => confirmPersona({ root, bookId: book.bookId, personaId: 'per-nope' }), /没有这张人物卡/u)
})

test('persona 快照导入：diff、revision 幂等、更新后回到 proposed', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'kit-persona-snapshot-'))
  const book = await ensureBook({ root, book: '快照书' })
  const make = (revision, summary) => {
    const snapshot = {
      schemaVersion: 1,
      snapshotId: `s_test_${revision}`,
      projectId: 'p_test',
      projectTitle: '快照书',
      personaRevision: revision,
      personaVersion: '0.2.0-dev.1',
      createdAt: '2026-11-29T00:00:00.000Z',
      project: { projectId: 'p_test', title: '快照书' },
      cards: [{
        personaId: 'c_test_1',
        name: '沈砚',
        aliases: ['砚'],
        role: 'protagonist',
        status: 'confirmed',
        revision,
        summary,
        background: '从边城来。',
        speech: { register: '短句', tabooWords: ['哥'] },
        behavior: [{ when: '被逼问', does: '沉默' }],
        tags: ['temperament.01'],
      }],
      constraints: [{ status: 'active', scope: 'character', targetId: 'c_test_1', statement: '绝不拿阿沅做筹码。' }],
      relationships: [],
      craft: [],
    }
    snapshot.hash = personaSnapshotHash(snapshot)
    return snapshot
  }

  const first = make(1, '表面温和')
  const preview = await previewPersonaSnapshot({ root, bookId: book.bookId, snapshot: first })
  assert.equal(preview.added.length, 1)
  assert.equal(preview.updated.length, 0)

  const imported = await importPersonaSnapshot({ root, bookId: book.bookId, snapshot: first })
  assert.equal(imported.idempotent, false)
  assert.equal(imported.added.length, 1)
  const after = await readPersonas(root, book.bookId)
  assert.equal(after.importedFromPersona.personaRevision, 1)
  assert.equal(after.personas[0].id, 'per-persona-c_test_1')
  assert.equal(after.personas[0].status, 'proposed')
  assert.match(after.personas[0].fields.inner, /表面温和/)

  const again = await importPersonaSnapshot({ root, bookId: book.bookId, snapshot: first })
  assert.equal(again.idempotent, true)

  const confirmed = await confirmPersona({ root, bookId: book.bookId, personaId: 'per-persona-c_test_1' })
  assert.equal(confirmed.persona.status, 'confirmed')

  const second = make(2, '其实极护短')
  const changed = await importPersonaSnapshot({ root, bookId: book.bookId, snapshot: second })
  assert.equal(changed.updated.length, 1)
  const updated = await readPersonas(root, book.bookId)
  assert.match(updated.personas[0].fields.inner, /极护短/)
  assert.equal(updated.personas[0].status, 'proposed', '变更后需要作者重新确认')
})
