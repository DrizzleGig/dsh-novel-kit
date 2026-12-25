import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ensureBook } from '../lib/engine/book.js'
import { bodyDir, memoryFile, decisionsFile } from '../lib/native/store.js'
import { readMemory, mutateMemory } from '../lib/native/memory.js'
import { readDraft, startChapter, writeChapter, chapterHistory, readChapterBody } from '../lib/engine/chapter.js'
import { loadSession } from '../lib/engine/session-store.js'
import { sha256 } from '../lib/storage/atomic-json.js'
import { toolDefinitions } from '../lib/host/tools.js'
import Remote from '../lib/host/remote.js'

const book = '潮汐档案'
const lines = ['船长把灯挂到桅杆上。', '林舟第一次叫他老师。', '停航册上却写着昨夜有人出船。', '雨停了。']
const text = lines.join('\n\n')
const cards = [
  { kind: 'fact', quote: lines[0], gist: '船长挂灯', topic: '桅灯' },
  { kind: 'relationship', quote: lines[1], gist: '林舟承认师徒关系', topic: '称呼', entityIds: ['林舟', '船长'] },
  { kind: 'conflict', quote: lines[2], gist: '昨夜为何出船' },
  { quote: lines[3], gist: '雨停' },
]
const finish = toolDefinitions().find(t => t.name === 'novel_chapter_finish')
async function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-review-'))
  const { bookId } = await ensureBook({ root, book })
  await mutateMemory(root, bookId, m => { m.cards = [{ id: 'old', topic: '称呼', gist: '只叫船长', chapter: 3 }] })
  const { session } = await startChapter({ root, book, chapter: 100 })
  const saved = await writeChapter({ root, sessionId: session.id, text })
  const host = Object.assign(Object.create(Remote.prototype), {
    rootOf: async () => root, agent: () => ({ id: 'a' }), gate: () => ({ isMasterOn: () => true }),
  })
  const ref = { book, chapter: 100, chapterSessionId: session.id, expectedVersion: 1, expectedDraftHash: saved.draft.hash }
  const propose = (list = cards) => finish.execute({ session_id: session.id, segments: [{ quote: lines[0] }],
    memory: { cards: list }, confirm: true, review: { confirm: true } }, { cwd: root })
  const state = () => [memoryFile(root, bookId), decisionsFile(root, bookId)].map(f => sha256(fs.readFileSync(f)))
  return { root, bookId, session, host, ref, propose, state }
}
function approve(ref, pending) {
  return { ...ref, expectedRevision: pending.revision, reviewId: pending.id, confirm: true,
    choices: Object.fromEntries(pending.items.map((item, i) => [item.id, ['keep', 'keep', 'track', 'skip'][i]])) }
}

test('原生 AI 收尾只提议，重复调用不替代作者。逐条确认后落账，矛盾不作为事实，收尾可回查', async () => {
  const { root, bookId, session, host, ref, propose, state } = await fixture()
  const before = state()
  const res = await propose()
  assert.equal(res.awaitingReview, true)
  assert.equal(res.count, 4)
  const pending = await host.getFinishReview('a', ref)
  assert.equal(pending.items[1].prior.text, '只叫船长')
  const query = toolDefinitions().find(t => t.name === 'novel_query')
  const querySession = () => query.execute({ session_id: session.id, view: 'session' }, { cwd: root })
  const awaiting = await querySession()
  assert.equal(awaiting.awaitingReview, true)
  assert.doesNotMatch(JSON.stringify(awaiting), /pendingFinish|昨夜为何出船|雨停/)
  await propose([])
  assert.equal((await host.getFinishReview('a', ref)).id, pending.id)
  assert.deepEqual(state(), before)
  assert.equal((await readChapterBody({ root, book, chapter: 100 })).ok, false)
  const valid = approve(ref, pending)
  await assert.rejects(host.confirmFinishReview('a', { ...valid, choices: {} }), /每一条/)
  await assert.rejects(host.confirmFinishReview('a', { ...valid, choices: { ...valid.choices, [pending.items[2].id]: 'keep' } }), /每一条/)
  await assert.rejects(host.confirmFinishReview('a', { ...valid, confirm: false }), /确认/)
  await assert.rejects(host.confirmFinishReview('a', { ...valid, book: '另一本' }), /变化/)
  assert.deepEqual(state(), before)
  const done = await host.confirmFinishReview('a', valid)
  assert.equal(done.receipt.remembered, 2)
  assert.equal(done.receipt.tracked, 1)
  assert.equal(done.receipt.skipped, 1)
  assert.equal((await loadSession(root, session.id)).state, 'completed')
  assert.equal((await readChapterBody({ root, book, chapter: 100 })).text, text)
  const snapshot = await host.getFinishReview('a', { book, bodyChapter: 100, expectedDraftHash: ref.expectedDraftHash })
  assert.deepEqual(snapshot.receipt, done.receipt)
  const after = state()
  await host.confirmFinishReview('a', valid)
  assert.deepEqual(state(), after)
  const mem = await readMemory(root, bookId)
  assert.deepEqual(mem.cards.filter(c => c.chapter === 100).map(c => c.kind), ['fact', 'relationship'])
  assert.equal(mem.threads[0].text, '昨夜为何出船')
  assert.doesNotMatch((await startChapter({ root, book, chapter: 101 })).context.segments[2].markdown, /为何出船|雨停/)
  assert.doesNotMatch(JSON.stringify(await querySession()), /finishReview|昨夜为何出船|雨停/)
  assert.doesNotMatch(JSON.stringify(await query.execute({ book, view: 'memory' }, { cwd: root })), /为何出船|雨停/)
})

test('伪造引句、草稿变化、同号换稿、关闭开关均不能提交旧的复核结果', async () => {
  const { root, ref, host, session, state, propose } = await fixture()
  const before = state()
  await assert.rejects(propose([{ quote: '稿中没有这一句' }]), /引文/)
  assert.equal((await host.getFinishReview('a', ref)).pending, false)
  await propose()
  const valid = approve(ref, await host.getFinishReview('a', ref))
  const gate = host.gate
  host.gate = () => ({ isMasterOn: () => false })
  await assert.rejects(host.confirmFinishReview('a', valid), /关着/)
  host.gate = gate
  await writeChapter({ root, sessionId: session.id, text: text + '新增内容', expectedVersion: 1, expectedDraftHash: ref.expectedDraftHash })
  await assert.rejects(host.confirmFinishReview('a', valid), /变化/)
  assert.equal((await loadSession(root, session.id)).pendingFinish, undefined)
  assert.deepEqual(state(), before)
})

test('退回只清除指定候选，重提后旧页不能再退回或确认，手工整理保留重复句的不同位置', async () => {
  const { root, ref, host, session, state, propose } = await fixture()
  const before = state()
  await propose()
  const pending = await host.getFinishReview('a', ref)
  const old = approve(ref, pending)
  await assert.rejects(host.discardFinishReview('a', old), /确认退回/)
  const discard = { ...old, confirmDiscard: true }
  const cleared = await host.discardFinishReview('a', discard)
  assert.equal(cleared.pending, false)
  assert.equal((await readDraft({ root, sessionId: session.id })).draft.text, text)
  await propose()
  await assert.rejects(host.discardFinishReview('a', discard), /变化/)
  await assert.rejects(host.confirmFinishReview('a', old), /变化/)
  assert.deepEqual(state(), before)
  const twice = [lines[0], lines[0]].join('\n\n')
  const saved = await writeChapter({ root, sessionId: session.id, text: twice })
  const next = { ...ref, expectedVersion: saved.draft.version, expectedDraftHash: saved.draft.hash }
  const manual = await host.prepareFinishReview('a', { ...next, cards: [cards[0]],
    expectedRevision: (await host.getFinishReview('a', next)).revision })
  assert.equal(manual.source, 'author')
  assert.equal(manual.segmentCount, 2)
  const start = toolDefinitions().find(t => t.name === 'novel_chapter_start')
  const resumed = await start.execute({ book, chapter: 100 }, { cwd: root })
  assert.equal(resumed.awaitingReview, true)
  assert.doesNotMatch(JSON.stringify(resumed), /pendingFinish|船长挂灯/)
  assert.deepEqual(state(), before)
  const result = await host.confirmFinishReview('a', approve(next, manual))
  assert.equal(result.receipt.remembered, 1)
  assert.equal((await readChapterBody({ root, book, chapter: 100 })).text, twice)
})

test('修订必须确认旧记忆与矛盾归档，不能在复核后覆盖外部改动', async () => {
  const { root, bookId, ref, host, state, propose } = await fixture()
  await propose()
  await host.confirmFinishReview('a', approve(ref, await host.getFinishReview('a', ref)))
  const target = { root, book, chapter: 100 }
  const opened = await startChapter({ ...target, revisionOf: (await readChapterBody(target)).hash })
  const next = { ...ref, chapterSessionId: opened.session.id }
  const before = state()
  const manual = await host.prepareFinishReview('a', { ...next, cards: [],
    expectedRevision: (await host.getFinishReview('a', next)).revision })
  assert.deepEqual(manual.replacing, ['船长挂灯', '林舟承认师徒关系', '昨夜为何出船'])
  const valid = approve(next, manual)
  await assert.rejects(host.confirmFinishReview('a', valid), /归档/)
  const body = await readChapterBody(target)
  const file = path.join(bodyDir(root, bookId), body.name)
  fs.writeFileSync(file, '外部保存的正文')
  await assert.rejects(host.confirmFinishReview('a', { ...valid, confirmArchive: true }), /正文|文件/)
  assert.equal(fs.readFileSync(file, 'utf8'), '外部保存的正文')
  assert.deepEqual(state(), before)
  fs.writeFileSync(file, body.text)
  await host.confirmFinishReview('a', { ...valid, confirmArchive: true })
  const memory = await readMemory(root, bookId)
  assert.equal(memory.threads.length, 0)
  assert.deepEqual(memory.cards.map(c => c.id), ['old'])
  const archive = JSON.parse(fs.readFileSync(decisionsFile(root, bookId))).revisions.at(-1)
  assert.equal(archive.cards.length, 2)
  assert.equal(archive.threads[0].text, '昨夜为何出船')
})

test('第 100 章写作中，最近目录没有第 3 章，仍能只读查到，缺章不创建文件', async () => {
  const { host, root, bookId, session } = await fixture()
  const dir = bodyDir(root, bookId)
  fs.mkdirSync(dir, { recursive: true })
  for (let n = 1; n <= 99; n++) fs.writeFileSync(path.join(dir, '第' + n + '章.md'), n === 3 ? '第 3 章的铜铃' : String(n))
  const latest = await chapterHistory({ root, book, limit: 30 })
  assert.equal(latest.total, 100)
  assert.equal(latest.chapters.some(c => c.chapter === 3), false)
  const before = await loadSession(root, session.id)
  const read = await host.getDraft('a', { book, bodyChapter: 3 })
  assert.equal(read.draft.text, '第 3 章的铜铃')
  assert.equal(read.draft.readOnly, true)
  assert.equal((await host.getDraft('a', { book, bodyChapter: 999 })).ok, false)
  assert.equal(fs.readdirSync(dir).length, 99)
  assert.deepEqual(await loadSession(root, session.id), before)
  assert.equal((await readDraft({ root, sessionId: session.id })).draft.text, text)
})
