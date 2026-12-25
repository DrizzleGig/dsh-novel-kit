import { test } from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { ensureBook } from '../lib/engine/book.js'
import { startChapter, finishChapter, writeChapter, previewChapterBasis, applyChapterBasis, resumeChapter } from '../lib/engine/chapter.js'
import { importCanon, proposeCanonChanges, reviewCanonChange, applyCanonChanges } from '../lib/engine/canon.js'
import { assembleContext } from '../lib/engine/context.js'
import { mutateMemory, readMemory } from '../lib/native/memory.js'
import { loadSession, saveSession, sessionDir } from '../lib/engine/session-store.js'
import { toolDefinitions } from '../lib/host/tools.js'
import { createRequestEvidence } from '../lib/host/request-evidence.js'
import { apply } from '../index.js'

const book = '渡口来信'
const letter = { id: 'letter', chapter: 34, topic: '渡口', gist: '信封没有邮戳', salience: 5, quote: '纸上只写了一个名字。', source: 'kit' }
const hidden = { id: 'secret', chapter: 38, gist: '寄信的是哥哥', quote: '林舟认出了哥哥的字迹。', pinned: true }
const fixture = async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'kit-basis-'))
  const { bookId } = await ensureBook({ root, book })
  await mutateMemory(root, bookId, data => { data.cards = [letter, hidden] })
  const { session } = await startChapter({ root, book, chapter: 35 })
  return { root, bookId, target: { book, chapter: 35, chapterSessionId: session.id } }
}
const query = toolDefinitions().find(t => t.name === 'novel_query')
const confirm = p => ({ ...p, expectedRevision: p.revision, expectedFingerprint: p.fingerprint })

test('第 35 章简报只含可用参考，作者能看到记忆原句、未来揭示和实际未带入的原因', () => {
  const rows = []
  const context = assembleContext({ chapter: 35, mode: 'fanfic', rows,
    beat: { canon: [{ chapter: 38, value: '不应出现的事实' }], decisions: [], obligations: [], segments: [] },
    fade: { cards: [{ ...letter, chapter: 'ch034' }, hidden, { id: 'cut', chapter: 34, gist: '长'.repeat(1600), salience: 5 },
      { id: 'gone', chapter: 34, status: 'revoked', gist: '废弃记忆' }] },
    fanfic: { title: '渡口', exports: { addresses: [{ from: '甲', to: '乙', form: '兄长', fromChapter: 'ch038' }] },
      kitCanon: { secrets: [{ id: 'a', what: '寄信的是哥哥', knownBy: ['船长'], publicAtChapter: '第38章' },
        { what: '未揭秘的下落', knownBy: ['林舟'] }, { what: '渡船停航', publicAtChapter: 32 }],
        facts: [{ entity: '乙', key: '身份', value: '来信者', fromChapter: 38 }] } },
  })
  assert.doesNotMatch(JSON.stringify(context), /哥哥|兄长|来信者|未揭秘的下落|废弃记忆|不应出现|纸上只写/)
  assert.match(JSON.stringify(context), /渡船停航/)
  const row = id => rows.find(r => r.key === 'memory:' + id)
  assert.equal(row('letter').quote, letter.quote)
  assert.match(row('letter').line, /ch34/)
  assert.ok(context.segments[2].markdown.includes(row('letter').line))
  assert.equal(row('secret').reason, 'future')
  assert.equal(row('cut').reason, 'budget')
  assert.equal(row('gone').reason, 'inactive')
  assert.deepEqual(rows.find(r => r.label === '秘密' && r.reason === 'future').knownBy, ['船长'])
  assert.ok(rows.some(r => r.reason === 'private' && !r.editable))
})

test('预览无写入，作者排除后开章、检索和收尾使用同一选择，其他章不受影响', async () => {
  const { root, bookId, target } = await fixture()
  const file = path.join(sessionDir(root, target.chapterSessionId), 'session.json')
  const before = readFileSync(file)
  const preview = await previewChapterBasis(root, { ...target, excludedKeys: ['memory:letter'] })
  assert.deepEqual(readFileSync(file), before)
  assert.doesNotMatch(preview.segments[2].markdown, /邮戳|渡口/)
  assert.match(preview.stored.segments[2].markdown, /渡口/)
  await applyChapterBasis(root, confirm(preview))
  assert.deepEqual((await loadSession(root, target.chapterSessionId)).basisExcluded, preview.excludedKeys)
  const reopened = await startChapter({ root, book, chapter: 35 })
  assert.equal(reopened.context.fingerprint, preview.fingerprint)
  assert.doesNotMatch(JSON.stringify(reopened.context), /邮戳|哥哥/)
  for (const term of ['信', '']) {
    const result = await query.execute({ book, view: 'memory', query: term, chapter: 55 }, { cwd: root })
    assert.equal(result.basisChapter, 35)
    assert.doesNotMatch(JSON.stringify(result), /邮戳|哥哥/)
  }
  assert.equal((await readMemory(root, bookId)).cards.length, 2)
  const quote = '天色暗了。'
  await writeChapter({ root, sessionId: target.chapterSessionId, text: quote })
  const finished = await finishChapter({ root, sessionId: target.chapterSessionId, extraction: { segments: [{ quote }], memory: { cards: [{ quote, gist: quote }] } } })
  assert.equal(finished.ok, true, finished.message)
  const others = await startChapter({ root, book, chapter: 36 })
  assert.match(others.context.segments[2].markdown, /邮戳|渡口/)
  await assert.rejects(applyChapterBasis(root, confirm(preview)), /正在写作/)
})

test('作品、章节、草稿版本、外部资料或目标不一致则拒绝应用', async () => {
  const { root, bookId, target } = await fixture()
  const input = { ...target, excludedKeys: ['memory:letter'] }
  const p = await previewChapterBasis(root, input)
  await assert.rejects(previewChapterBasis(root, { ...input, book: '其他' }), /不符/)
  await assert.rejects(previewChapterBasis(root, { ...input, chapter: 38 }), /不符/)
  await assert.rejects(previewChapterBasis(root, { ...input, excludedKeys: ['memory:secret'] }), /重新选择/)
  await mutateMemory(root, bookId, d => { d.cards[0].gist = '别的内容' })
  await assert.rejects(applyChapterBasis(root, confirm(p)), /变化/)
  const p2 = await previewChapterBasis(root, input)
  await writeChapter({ root, sessionId: target.chapterSessionId, text: '夜色里传来钟声。' })
  await assert.rejects(applyChapterBasis(root, confirm(p2)), /变化/)
  const p3 = await previewChapterBasis(root, input)
  await applyChapterBasis(root, confirm(p3))
  const again = await previewChapterBasis(root, { ...target, excludedKeys: [] })
  await applyChapterBasis(root, confirm(again))
  const final = await loadSession(root, target.chapterSessionId)
  assert.equal(final.draft.version, 1)
  assert.deepEqual(final.basisExcluded, [])
})

test('旧会话可以查看，显式恢复前不能靠开章、应用排除项跳过升级', async () => {
  const { root, target } = await fixture()
  const session = await loadSession(root, target.chapterSessionId)
  delete session.contextFingerprintVersion
  delete session.context.entries
  await saveSession(root, session)
  await startChapter({ root, book, chapter: 35 })
  const p = await previewChapterBasis(root, { ...target, excludedKeys: ['memory:letter'] })
  assert.equal(p.editable, false)
  await assert.rejects(applyChapterBasis(root, confirm(p)), /恢复旧章节/)
  const upgraded = await resumeChapter({ root, sessionId: session.id })
  assert.equal(upgraded.upgraded, true)
  assert.equal((await previewChapterBasis(root, target)).editable, true)
})

test('同人设定从原著导入、审核生效到简报和模型检索，未公开秘密与排除项保持一致', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'kit-basis-canon-'))
  await ensureBook({ root, book })
  const file = path.join(root, '原作.txt')
  writeFileSync(file, '第1章 渡口\n渡船停在浅滩。\n第2章 回信\n林舟展开信。')
  const imported = await importCanon({ root, book, file, confirmMode: true })
  assert.equal(imported.ok, true, imported.message)
  const scope = { root, book, sourceId: imported.sourceId }
  const proposal = await proposeCanonChanges({ ...scope, changes: [
    { collection: 'facts', operation: 'add', after: { id: 'fact', entity: '渡口', key: '水文', value: '浅滩' },
      evidenceRefs: [{ chapterId: 'ch000', quote: '渡船停在浅滩。' }] },
    { collection: 'secrets', operation: 'add', after: { id: 'now', what: '渡船停航', publicAtChapter: 35 } },
    { collection: 'secrets', operation: 'add', after: { id: 'later', what: '信中有暗号', knownBy: ['船长'], publicAtChapter: 38 } },
    { collection: 'secrets', operation: 'add', after: { id: 'hidden', what: '失踪的哥哥', knownBy: ['林舟'] } },
  ] })
  assert.equal(proposal.ok, true, proposal.message)
  for (const changeId of proposal.created) {
    const review = await reviewCanonChange({ ...scope, changeId, action: 'accepted' })
    assert.equal(review.ok, true, review.message)
  }
  const applied = await applyCanonChanges({ ...scope, changeIds: proposal.created })
  assert.equal(applied.ok, true, applied.message)
  const opened = await startChapter({ root, book, chapter: 35 })
  assert.equal(opened.ok, true, opened.message)
  const target = { book, chapter: 35, chapterSessionId: opened.session.id }
  const preview = await previewChapterBasis(root, target)
  const fact = preview.rows.find(r => r.label === '事实')
  assert.equal(fact.changedAt, applied.receipt.at)
  assert.equal(fact.quote, '渡船停在浅滩。')
  assert.equal(fact.sourceChapter, 'ch000')
  assert.deepEqual(preview.rows.find(r => r.title.includes('暗号')).knownBy, ['船长'])
  assert.match(preview.segments[1].markdown, /渡船停航/)
  assert.doesNotMatch(preview.segments[1].markdown, /暗号|哥哥/)
  const key = preview.rows.find(r => r.title.includes('停航')).key
  const pending = await previewChapterBasis(root, { ...target, excludedKeys: [key] })
  await applyChapterBasis(root, confirm(pending))
  const queryTrace = {}
  const args = { book, view: 'canon', chapter: 38 }
  const answer = await query.execute(args, { cwd: root, queryTrace })
  assert.equal(answer.basisChapter, 35)
  assert.match(JSON.stringify(answer), /浅滩/)
  assert.doesNotMatch(JSON.stringify(answer), /暗号|哥哥|停航/)
  const evidence = createRequestEvidence()
  const text = query.output.render(args, answer)[0].text
  evidence.remember({ id: 'A', callId: 'c', root, name: 'novel_query', value: answer, args, text, queryTrace })
  const seen = evidence.inspect('A', root, preview).records[0]
  assert.deepEqual(seen.entries.map(e => e.key), [fact.key])
  assert.equal(evidence.inspect('A', root, { ...preview, bookId: '换书' }).records.length, 0)
  assert.doesNotMatch(text, /canonKeys|queryTrace/)
  assert.doesNotMatch((await startChapter({ root, book, chapter: 35 })).context.segments[1].markdown, /暗号|哥哥|停航/)
})

test('请求只匹配本对话本书的工具编号及完整内容，预览、普通用户文字和旧请求不充当证据', async () => {
  const { root, bookId, target } = await fixture()
  const evidence = createRequestEvidence()
  const value = await startChapter({ root, book, chapter: 35 })
  const text = '仅这份简报'
  const basis = { book, bookId }
  const view = () => evidence.inspect('A', root, basis)
  evidence.remember({ id: 'A', callId: '1', root, name: 'novel_chapter_start', args: {}, value, text })
  const message = { role: 'tool', toolCallId: '1', content: [{ type: 'text', text }] }
  evidence.observe({ sessionId: 'B', messages: [message] })
  evidence.observe({ sessionId: 'A', messages: [{ ...message, role: 'user' }, { ...message, toolCallId: '2' }, { ...message, content: [{ type: 'text', text: '节选' }] }] })
  assert.equal(view().records[0].lastSeen, null)
  evidence.observe({ sessionId: 'A', messages: [message] })
  assert.equal(view().records[0].present, true)
  assert.equal(evidence.inspect('B', root, basis).records.length, 0)
  assert.equal(evidence.inspect('A', root, { ...basis, book: '其他' }).records.length, 0)
  assert.equal(evidence.inspect('A', path.dirname(root), basis).records.length, 0)
  evidence.observe({ sessionId: 'A', messages: [] })
  assert.ok(view().records[0].lastSeen && !view().records[0].present)
  evidence.drop('A')
  assert.equal(view().records.length, 0)
})

test('真实宿主接口形状下，用 Agent 工作区取书，识别同一请求里的新旧两份简报', async () => {
  const { root, bookId, target } = await fixture()
  process.env.DSH_NOVEL_KIT_STATE_DIR = path.join(root, 'profile')
  const tools = {}, hooks = {}, services = { workingDirectory: { ensure: async () => root } }
  const agent = { session: { id: 'agent-A' } }
  await apply({
    tools: { register: t => { tools[t.name] = t } }, effect: fn => fn(),
    get: k => services[k], on: (k, f) => { hooks[k] = f }, provide: (k, v) => { services[k] = v },
  })
  const gate = services.novelKitGate
  await gate.setMaster(true)
  gate.setOn(agent, true)
  const start = tools.novel_chapter_start, args = { book, chapter: 35 }
  const result = await start.execute(args, { callId: 'id-1', agent, cwd: path.dirname(root) })
  assert.equal(result.ok, true)
  const content = start.output.render(args, result)
  const request = Object.freeze({ sessionId: 'agent-A', messages: [{ role: 'tool', toolCallId: 'id-1', content }] })
  const next = {}
  assert.equal(hooks['llm/stream'](request, () => next), next)
  const proof = gate.requestEvidence.inspect('agent-A', root, { book, bookId })
  assert.equal(proof.records[0].text, content[0].text)
  assert.equal(proof.records[0].present, true)
  assert.doesNotMatch(proof.records[0].text, /哥哥/)
  assert.deepEqual(proof.records[0].entries.map(e => e.key), ['memory:letter'])
  const pending = await previewChapterBasis(root, { ...target, excludedKeys: ['memory:letter'] })
  await applyChapterBasis(root, confirm(pending))
  const second = await start.execute(args, { callId: 'id-2', agent })
  const nextMessage = { role: 'tool', toolCallId: 'id-2', content: start.output.render(args, second) }
  hooks['llm/stream']({ ...request, messages: [...request.messages, nextMessage] }, () => next)
  const both = gate.requestEvidence.inspect('agent-A', root, { book, bookId }).records
  assert.deepEqual(both.map(r => r.present), [true, true])
  assert.deepEqual(both[0].entries, [])
  assert.equal(both[0].fingerprint, pending.fingerprint)
  assert.equal(both[1].entries[0].key, 'memory:letter')
  assert.notEqual(both[1].fingerprint, pending.fingerprint)
})
