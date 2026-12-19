// 合成数据，覆盖原生写入及恢复。即使全套测试预载 legacy-env 也关闭兼容开关。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

delete process.env.DSH_NOVEL_KIT_ALLOW_LEGACY
const { ensureBook } = await import('../lib/engine/book.js')
const { startChapter, writeChapter, finishChapter, planChapter, decideProposal, readDraft, resumeChapter } = await import('../lib/engine/chapter.js')
const { toolDefinitions } = await import('../lib/host/tools.js')
const { readMemory, writeMemory } = await import('../lib/native/memory.js')
const { updateMemoryCard } = await import('../lib/engine/memory.js')
const { readDecisions, decisionGate } = await import('../lib/native/decisions.js')
const { listBooks, bodyDir, newBookId } = await import('../lib/native/store.js')
const { executeAuthorCommand } = await import('../lib/engine/author.js')
const { exportBook, verifyBackup, refreshBackup } = await import('../lib/native/backup.js')
const { importLegacyBook } = await import('../lib/native/import/legacy.js')
const { loadSession, saveSession } = await import('../lib/engine/session-store.js')
const { readProjectSettings } = await import('../lib/engine/settings.js')
const book = '审查样本'
const chapter = 1
const quote = '桥上起雾。'
const segments = [{ quote }]
const extraction = { segments, memory: { cards: [{ quote, gist: quote }] } }
const read = file => fs.readFileSync(file, 'utf8')
function put(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}
function scenario(name, fn) {
  test(name, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-safety-'))
    t.after(() => fs.rmSync(root, { recursive: true, force: true }))
    await fn(root)
  })
}
async function begin(root, revisionOf = null) {
  const { bookId } = await ensureBook({ root, book })
  const { session } = await startChapter({ root, book, chapter, revisionOf })
  const sessionId = session.id
  const { draft } = await writeChapter({ root, sessionId, text: quote })
  return { bookId, sessionId, draft }
}

scenario('省略、清空、部分更新计划均不能清除待作者回答的问题', async root => {
  const { bookId } = await ensureBook({ root, book })
  const call = (name, args) => toolDefinitions().find(t => t.name === name).execute(args, { cwd: root })
  const a = await call('novel_plan', { book, chapter, proposals: [{ id: 'p1', title: '过桥吗？' }] })
  const session_id = a.session.id
  for (const proposals of [undefined, [], [{ id: 'p2', title: '谁去？', status: 'adopted' }]]) {
    const b = await call('novel_plan', { book, chapter, intent: '更新意图', proposals })
    assert.equal(b.session.id, session_id)
    assert.ok(b.session.pendingDecisionIds.includes('p1'))
    await call('novel_chapter_write', { session_id, text: quote })
    assert.equal((await call('novel_chapter_finish', { session_id, segments })).code, 'awaiting_author')
  }
  assert.deepEqual((await loadSession(root, session_id)).pendingDecisionIds, ['p1', 'p2'])
  assert.equal((await readDecisions(root, bookId)).answers.length, 0)
  assert.deepEqual(fs.readdirSync(bodyDir(root, bookId)), [])
})

scenario('收尾和记忆操作同步递增版本，旧快照不能删卡', async root => {
  const { bookId, sessionId } = await begin(root)
  const stale = await readMemory(root, bookId)
  await finishChapter({ root, sessionId, extraction })
  let v = await readMemory(root, bookId)
  assert.deepEqual([v.revision, v.meta.revision], [1, 1])
  for (const action of ['pin', 'forget', 'restore']) {
    const r = await updateMemoryCard({ root, book, cardId: v.cards[0].id, action })
    assert.equal(r.revision, v.revision + 1)
    v = await readMemory(root, bookId)
    assert.deepEqual([v.revision, v.meta.revision], [r.revision, r.revision])
  }
  await assert.rejects(writeMemory(root, bookId, stale, { expectedRevision: stale.revision }), /revision/)
  assert.equal((await readMemory(root, bookId)).cards.length, 1)
})

scenario('同章号的笔记不得成为正文目标', async root => {
  const { bookId, sessionId } = await begin(root)
  const file = path.join(bodyDir(root, bookId), '第1章_作者笔记.txt')
  put(file, '笔记')
  assert.equal((await finishChapter({ root, sessionId, extraction })).ok, true)
  assert.equal(read(file), '笔记')
})

for (const change of ['新增', '修改', '改名', '多候选']) {
  scenario('正文冲突时保留文件和账本 · ' + change, async root => {
    const { bookId } = await ensureBook({ root, book })
    const file = path.join(bodyDir(root, bookId), '第1章.md')
    const other = path.join(bodyDir(root, bookId), '第1章_另稿.md')
    if (change !== '新增') put(file, '旧稿')
    const { sha256 } = await import('../lib/storage/atomic-json.js')
    const { sessionId } = await begin(root, change === '新增' ? null : sha256('旧稿'))
    if (change === '改名') fs.renameSync(file, other)
    else put(change === '多候选' ? other : file, '外部编辑')
    const before = [file, other].map(f => fs.existsSync(f) && read(f))
    const done = await finishChapter({ root, sessionId, extraction })
    assert.equal(done.ok, false)
    assert.deepEqual([file, other].map(f => fs.existsSync(f) && read(f)), before)
    assert.equal((await readDecisions(root, bookId)).segments.length, 0)
    assert.equal((await readMemory(root, bookId)).cards.length, 0)
  })
}

scenario('保留引文的外部草稿修改也需要重新保存', async root => {
  const { sessionId, draft } = await begin(root)
  put(draft.path, quote + '未登记的后半段。')
  assert.equal((await readDraft({ root, sessionId })).ok, false)
  assert.equal((await finishChapter({ root, sessionId, extraction })).ok, false)
  await writeChapter({ root, sessionId, text: quote })
  assert.equal((await finishChapter({ root, sessionId, extraction })).ok, true)
})

scenario('专属目录优先，公共文件不自动混入', async root => {
  const f = path.join(root, '正文', '第1章.md')
  put(f, '公共目录稿')
  put(path.join(root, '正文', book, '第1章.md'), '专属目录稿')
  put(path.join(root, '正文', '别书.md'), '另一本')
  const result = await importLegacyBook({ root, book })
  const dir = bodyDir(root, result.bookId)
  assert.deepEqual(fs.readdirSync(dir), ['第1章.md'])
  assert.equal(read(path.join(dir, '第1章.md')), '专属目录稿')
  assert.equal(read(f), '公共目录稿')
})

scenario('不存在的书不能成功导出，空清单不能通过校验', async root => {
  const outDir = path.join(root, 'backup')
  await assert.rejects(exportBook({ root, bookId: newBookId(), outDir }))
  put(path.join(outDir, 'manifest.json'), JSON.stringify({ bookId: newBookId(), files: [] }))
  assert.equal((await verifyBackup({ dir: outDir })).ok, false)
})

scenario('增量刷新修复缺失和损坏的备份文件', async root => {
  const { bookId, sessionId } = await begin(root)
  await finishChapter({ root, sessionId, extraction })
  const { dir } = await exportBook({ root, bookId, outDir: path.join(root, 'backup') })
  put(path.join(dir, 'body', '第1章.md'), '损坏')
  fs.unlinkSync(path.join(dir, 'memory', 'memory.json'))
  const refresh = await refreshBackup({ root, bookId, dir })
  assert.equal(refresh.copied, 2)
  assert.equal((await verifyBackup({ dir })).ok, true)
})

scenario('并发建书成功回执与索引、设置逐本一致', async root => {
  const results = await Promise.all(Array.from({ length: 8 }, (_, i) => executeAuthorCommand({
    root, command: 'book.create', operationId: 'create-synthetic-' + i,
    targetRef: { book: book + i }, actor: { kind: 'author', trusted: true },
  })))
  const all = await listBooks(root)
  assert.equal(all.length, results.length)
  for (const [i, r] of results.entries()) {
    assert.equal(r.ok, true)
    assert.equal(all.find(b => b.book === book + i)?.bookId, r.bookId)
    assert.equal((await readProjectSettings(root, book + i)).bookId, r.bookId)
  }
})

scenario('跨章重用提案号不会混用作者回答', async root => {
  const { bookId } = await ensureBook({ root, book })
  for (const n of [1, 2]) {
    const label = '选择' + n
    const proposals = [{ id: 'p1', title: '问题' + n, options: [{ label }] }]
    const { session } = await planChapter({ root, book, chapter: n, proposals })
    await decideProposal({ root, sessionId: session.id, proposalId: 'p1', option: label })
  }
  const data = await readDecisions(root, bookId)
  assert.deepEqual(data.requests.map(q => q.question), ['问题1', '问题2'])
  assert.notEqual(data.answers[0].requestId, data.answers[1].requestId)
  assert.equal(decisionGate(data).ok, true)
  data.answers[0].option = '选择2'
  assert.equal(decisionGate(data).ok, false)
})

scenario('未提供 ID 时面板展示的编号可以用于拍板', async root => {
  await ensureBook({ root, book })
  const { decisionsView } = await import('../lib/host/decisions.js')
  const { session } = await planChapter({ root, book, chapter, proposals: [{ title: '谁去？' }] })
  const proposalId = decisionsView(null, session).proposals[0].id
  const r = await decideProposal({ root, sessionId: session.id, proposalId, action: 'reject' })
  assert.equal(r.session.state, 'writing')
})

scenario('同版本号不同项目的人物快照不能误判为重复', async root => {
  const { bookId } = await ensureBook({ root, book })
  const { readPersonas, importPersonaSnapshot, previewPersonaSnapshot, personaSnapshotHash } = await import('../lib/native/personas.js')
  const snap = projectId => {
    const s = { schemaVersion: 1, projectId, personaRevision: 1, personaVersion: '0.2.0',
      snapshotId: 's_' + projectId, cards: [{ personaId: 'p_' + projectId, name: projectId, revision: 1 }] }
    s.hash = personaSnapshotHash(s)
    return s
  }
  await importPersonaSnapshot({ root, bookId, snapshot: snap('A') })
  const input = { root, bookId, snapshot: snap('B') }
  const preview = await previewPersonaSnapshot(input)
  const result = await importPersonaSnapshot(input)
  assert.equal(preview.idempotent, false)
  assert.deepEqual(result.added, preview.added.map(row => row.id))
  assert.deepEqual((await readPersonas(root, bookId)).personas.map(p => p.name), ['A', 'B'])
})

scenario('事务回执完成时一次 resume 即恢复会话终态', async root => {
  const { sessionId } = await begin(root)
  const prior = await loadSession(root, sessionId)
  const result = await finishChapter({ root, sessionId, extraction })
  await saveSession(root, { ...prior, state: 'committing', transactionId: result.session.transactionId })
  const resumed = await resumeChapter({ root, sessionId })
  assert.equal(resumed.session.state, 'completed')
  assert.equal((await loadSession(root, sessionId)).receipt.txId, result.receipt.txId)
  assert.equal((await finishChapter({ root, sessionId, extraction })).idempotent, true)
})

scenario('只有正文的同人导入保持同人模式，缺契约时阻止开章', async root => {
  put(path.join(root, '正文', book, '第1章.md'), '原稿')
  await importLegacyBook({ root, book, mode: 'fanfic' })
  const started = await startChapter({ root, book, chapter: 2 })
  assert.equal((await readProjectSettings(root, book)).mode, 'fanfic')
  assert.equal(started.code, 'canon-required')
})

scenario('同时提交计划与开章共用会话，跨章返回时待办仍在', async root => {
  await ensureBook({ root, book })
  const [a, b] = await Promise.all([
    planChapter({ root, book, chapter, proposals: [{ title: '去向' }] }),
    startChapter({ root, book, chapter }),
  ])
  assert.equal(a.session.id, b.session.id)
  await startChapter({ root, book, chapter: 2 })
  const again = await startChapter({ root, book, chapter })
  assert.equal(again.session.id, a.session.id)
  assert.equal(again.session.state, 'awaiting_author')
})

scenario('公共稿件按文件名显式选择，同名时拒绝并保留源文件', async root => {
  const dir = path.join(root, '正文')
  put(path.join(dir, '甲.md'), '公共甲')
  put(path.join(dir, '乙.md'), '公共乙')
  put(path.join(dir, book, '甲.md'), '专属甲')
  await assert.rejects(importLegacyBook({ root, book, sources: { publicBody: ['甲.md'] } }), /同名/)
  assert.deepEqual(await listBooks(root), [])
  const result = await importLegacyBook({ root, book, sources: { publicBody: ['乙.md'] } })
  assert.equal(read(path.join(bodyDir(root, result.bookId), '甲.md')), '专属甲')
  assert.equal(read(path.join(bodyDir(root, result.bookId), '乙.md')), '公共乙')
  assert.equal(read(path.join(dir, '甲.md')), '公共甲')
})

scenario('导入提交中途写清单失败，回滚已替换的正文、版本和设置', async root => {
  const { syncBuiltinESMExports } = await import('node:module')
  const io = fs.promises
  const original = io.rename
  put(path.join(root, '正文', book, '第1章.md'), '旧稿')
  const { bookId } = await ensureBook({ root, book })
  const file = path.join(bodyDir(root, bookId), '第1章.md')
  put(file, '修订稿')
  const settings = await readProjectSettings(root, book)
  let replaced = false
  try {
    io.rename = async (from, to) => {
      if (path.basename(to) === 'manifest.json') {
        replaced = read(file) === '旧稿'
        throw new Error('模拟清单写入失败')
      }
      return original(from, to)
    }
    syncBuiltinESMExports()
    await assert.rejects(importLegacyBook({ root, book, replace: true }), /模拟清单写入失败/)
  } finally {
    io.rename = original
    syncBuiltinESMExports()
  }
  assert.ok(replaced)
  assert.equal(read(file), '修订稿')
  assert.deepEqual(await readProjectSettings(root, book), settings)
})

scenario('面板不导入选项不会被唯一候选替换，明确选同人时建立契约', async root => {
  const { default: Remote } = await import('../lib/host/remote.js')
  const remote = Object.create(Remote.prototype)
  remote.agent = () => ({ id: 'test' })
  remote.rootOf = async () => root
  remote.assertMaster = () => {}
  put(path.join(root, '.dsh-novel-voice', 'style', 'library.json'), '{"schemaVersion":1}')
  const dir = path.join(root, '.dsh-novel-fanfic', 'sample')
  put(path.join(dir, 'project.json'), '{"id":"sample","title":"样本"}')
  put(path.join(dir, 'source', 'src1', 'raw.txt'), '第一章 原文')
  put(path.join(dir, 'canon', 'characters.json'), '[{"id":"c1","name":"小红","status":"confirmed"}]')
  put(path.join(root, '.dsh-novel-beat', book, 'book.json'), JSON.stringify({ schemaVersion: 2, book }))
  const preview = await remote.previewLegacy('test')
  const code = read('client.js')
  const start = code.indexOf('const importOne = function (item)')
  const end = code.indexOf('const migrate = function (item)', start)
  assert.ok(start > 0 && end > start)
  const callback = new Function('state', 'run', 'remote', 'sessionId', code.slice(start, end) + ';return importOne')
  const fire = fanficPick => callback({ preview, voicePick: '', fanficPick, publicBody: {} }, fn => fn(), remote, 'test')
  const original = await fire('')({ book })
  assert.equal(original.imported.fanficSources, 0)
  assert.equal(original.imported.profiles, 0)
  assert.equal(fs.existsSync(path.join(original.batchDir, 'voice-library.json')), false)
  const fic = await fire('sample')({ book: '同人样本' })
  assert.equal(fic.imported.canonBound, true)
  assert.equal((await startChapter({ root, book: '同人样本', chapter })).session.mode, 'fanfic')
})
