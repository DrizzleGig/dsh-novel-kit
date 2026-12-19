// 合成书库，强制使用生产环境的原生写入路径。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
delete process.env.DSH_NOVEL_KIT_ALLOW_LEGACY
const { ensureBook } = await import('../lib/engine/book.js')
const {
  startChapter,
  planChapter,
  readDraft,
  writeChapter,
  finishChapter,
  chapterHistory,
  abortChapter,
  resumeChapter,
  readChapterBody,
  saveRecoveryDraft,
  decideProposal,
} = await import('../lib/engine/chapter.js')
const { saveSession, loadSession } = await import('../lib/engine/session-store.js')
const { planTransaction, commitTransaction, resumeTransaction, rollbackTransaction } = await import(
  '../lib/storage/transaction.js'
)
const { bodyDir, decisionsFile, memoryFile, listBooks } = await import('../lib/native/store.js')
const { importLegacyBook } = await import('../lib/native/import/legacy.js')
const { exportBook } = await import('../lib/native/backup.js')
const { saveChapterPlan } = await import('../lib/engine/plan.js')
const { collectSnapshot } = await import('../lib/host/snapshot.js')
const { toolDefinitions } = await import('../lib/host/tools.js')
const book = '雾城'
const text = '灯火亮了。'
const extraction = (quote = text) => ({ segments: [{ quote }], memory: { cards: [{ quote, gist: quote }] } })
const read = (f) => fs.readFileSync(f, 'utf8')
const data = (f) => JSON.parse(read(f))
const put = (file, value) => fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value))
const body = (root, id) => path.join(bodyDir(root, id), '第1章.md')
function scenario(label, fn) {
  test(label, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-077-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    const root = path.join(dir, 'A')
    fs.mkdirSync(root)
    await fn(root, path.join(dir, 'B'))
  })
}
async function begin(root) {
  const { bookId } = await ensureBook({ root, book })
  const { session } = await startChapter({ root, book, chapter: 1 })
  const sessionId = session.id
  const { draft } = await writeChapter({ root, sessionId, text })
  return { root, sessionId, bookId, draft }
}

scenario('书名大小写冲突在分配 ID 前拒绝，原书不动', async (root) => {
  const first = await ensureBook({ root, book: 'Moon' })
  await assert.rejects(ensureBook({ root, book: 'moon' }), /冲突/)
  assert.deepEqual(
    (await listBooks(root)).map((b) => b.bookId),
    [first.bookId],
  )
  assert.deepEqual(fs.readdirSync(bodyDir(root, first.bookId)), [])
})
for (const kind of ['缺账', '异书账本', '异书设置']) {
  scenario(kind + '时不能开章、建空账或导出混合备份', async (root) => {
    const { bookId } = await ensureBook({ root, book })
    const other = await ensureBook({ root, book: '风城' })
    const file =
      kind === '异书设置'
        ? path.join(root, '.dsh-novel-kit', 'projects', book, 'settings.json')
        : memoryFile(root, bookId)
    if (kind === '缺账') fs.unlinkSync(file)
    else put(file, { ...data(file), bookId: other.bookId })
    const before = fs.existsSync(file) && read(file)
    await assert.rejects(startChapter({ root, book, chapter: 1 }))
    await assert.rejects(ensureBook({ root, book }))
    await assert.rejects(exportBook({ root, bookId, outDir: path.join(root, 'out') }))
    assert.equal(fs.existsSync(file) && read(file), before)
  })
}

scenario('原生规划不能为未登记的书创建无身份会话', async (root) => {
  assert.equal((await planChapter({ root, book, chapter: 1 })).ok, false)
  assert.ok(!fs.existsSync(path.join(root, '.dsh-novel-kit', 'sessions')))
})

scenario('导入三章后可只读查看，开章和规划都不能重建第一章', async (root) => {
  const src = path.join(root, '正文', book)
  fs.mkdirSync(src, { recursive: true })
  for (let i = 1; i <= 3; i++) put(path.join(src, '第' + i + '章.md'), '原文' + i)
  const { bookId } = await importLegacyBook({ root, book })
  const history = await chapterHistory({ root, book })
  assert.deepEqual(
    history.chapters.map((x) => x.chapter),
    [3, 2, 1],
  )
  const target = { root, book, chapter: 1 }
  assert.equal((await readChapterBody(target)).text, '原文1')
  for (const open of [startChapter, planChapter]) assert.equal((await open(target)).code, 'chapter-exists')
  assert.ok(!fs.existsSync(path.join(root, '.dsh-novel-kit', 'sessions')))
  assert.equal(read(body(root, bookId)), '原文1')
})

scenario('显式修订须匹配阅读版本，载入原文，旧段落与记忆可追溯', async (root) => {
  const first = await begin(root)
  await finishChapter({ ...first, extraction: extraction() })
  const target = { root, book, chapter: 1 }
  assert.equal((await startChapter(target)).code, 'chapter-exists')
  const current = await readChapterBody(target)
  assert.equal((await startChapter({ ...target, revisionOf: 'old' })).ok, false)
  const revision = await startChapter({ ...target, revisionOf: current.hash })
  const input = { root, sessionId: revision.session.id }
  assert.equal((await readDraft(input)).draft.text, text)
  const changed = '灯火熄灭。'
  await writeChapter({ ...input, text: changed })
  assert.ok((await finishChapter({ ...input, extraction: extraction(changed) })).ok)
  const ledger = data(decisionsFile(root, first.bookId))
  const memory = data(memoryFile(root, first.bookId))
  assert.deepEqual(
    memory.cards.map((c) => c.quote),
    [changed],
  )
  assert.equal(ledger.segments.length, 1)
  assert.equal(ledger.revisions.at(-1).segments.length, 1)
  assert.equal(ledger.revisions.at(-1).cards[0].quote, text)
})

scenario('旧版会话即使记录了原文基线也不能静默覆盖', async (root) => {
  const input = await begin(root)
  const session = await loadSession(root, input.sessionId)
  put(body(root, input.bookId), '旧稿')
  const { sha256 } = await import('../lib/storage/atomic-json.js')
  session.chapterBase = { name: '第1章.md', hash: sha256('旧稿'), bookId: input.bookId }
  await saveSession(root, session)
  assert.equal((await finishChapter({ ...input, extraction: extraction() })).ok, false)
  assert.equal(read(body(root, input.bookId)), '旧稿')
})

scenario('复制工作区后草稿和事务只定位到本地，包括旧版草稿路径', async (root, copy) => {
  const { sessionId, draft } = await begin(root)
  const target = path.join(root, 'local.txt')
  const txId = 'tx-copy'
  const { dir } = await planTransaction({ root, txId, files: [{ path: target, after: '副本' }] })
  const session = await loadSession(root, sessionId)
  assert.ok(!path.isAbsolute(session.draft.path))
  assert.ok(!path.isAbsolute(data(path.join(dir, 'plan.json')).files[0].path))
  session.draft.path = draft.path
  await saveSession(root, session)
  fs.cpSync(root, copy, { recursive: true })
  put(draft.path, '原目录修改')
  assert.equal((await readDraft({ root: copy, sessionId })).draft.text, text)
  assert.equal((await collectSnapshot({ root: copy, book })).session.draft.text, text)
  await resumeTransaction({ root: copy, txId })
  assert.equal(read(path.join(copy, 'local.txt')), '副本')
  assert.ok(!fs.existsSync(target))
})

scenario('旧版绝对路径计划允许原地恢复，副本禁止提交和回滚', async (root, copy) => {
  const txId = 'tx-old'
  const file = path.join(root, 'old')
  const { dir } = await planTransaction({ root, txId, files: [{ path: file, after: '写入' }] })
  const planFile = path.join(dir, 'plan.json')
  const plan = data(planFile)
  plan.schemaVersion = 1
  plan.files[0].path = file
  put(planFile, plan)
  fs.cpSync(root, copy, { recursive: true })
  for (const action of [resumeTransaction, rollbackTransaction]) await assert.rejects(action({ root: copy, txId }))
  assert.ok(!fs.existsSync(file))
  await resumeTransaction({ root, txId })
  assert.equal(read(file), '写入')
})

for (const mode of ['before', 'after']) {
  scenario('损坏的 ' + mode + ' 镜像不能触碰任何目标', async (root) => {
    const txId = 'tx-bad'
    const files = ['a', 'b', 'c'].map((name) => ({ path: path.join(root, name), after: '新稿' }))
    files.forEach((f) => put(f.path, '旧稿'))
    const { dir } = await planTransaction({ root, txId, files })
    put(path.join(dir, mode, '001.txt'), '坏')
    if (mode === 'before') files.slice(0, 2).forEach((f) => put(f.path, f.after))
    const before = files.map((f) => read(f.path))
    await assert.rejects((mode === 'after' ? commitTransaction : rollbackTransaction)({ root, txId }))
    assert.deepEqual(
      files.map((f) => read(f.path)),
      before,
    )
  })
}
scenario('完成回执不能被假回滚替换', async (root) => {
  const input = { root, txId: 'tx-done' }
  await planTransaction({ ...input, files: [{ path: path.join(root, 'a'), after: text }] })
  await commitTransaction(input)
  await assert.rejects(rollbackTransaction(input))
  assert.equal((await resumeTransaction(input)).status, 'completed')
})

scenario('选定会话优先于最新会话，禁止跨书或错章读取', async (root) => {
  const a = await begin(root)
  await startChapter({ root, book, chapter: 2 })
  const req = { root, book, chapterSessionId: a.sessionId, chapter: 1 }
  assert.equal((await collectSnapshot(req)).session.id, a.sessionId)
  await assert.rejects(collectSnapshot({ ...req, chapter: 2 }))
  await assert.rejects(collectSnapshot({ ...req, book: '其他' }))
})

scenario('旧版模型写入无法覆盖新草稿，携带正确版本允许更新', async (root) => {
  const { sessionId, draft } = await begin(root)
  const write = toolDefinitions().find((t) => t.name === 'novel_chapter_write')
  const args = { session_id: sessionId, text: '更改' }
  assert.equal((await write.execute(args, { cwd: root })).ok, false)
  assert.equal((await write.execute({ ...args, expected_version: 0 }, { cwd: root })).ok, false)
  assert.equal((await readDraft({ root, sessionId })).draft.text, text)
  assert.ok(
    (await write.execute({ ...args, expected_version: 1, expected_draft_hash: draft.hash }, { cwd: root })).ok,
  )
})

scenario('六次同版本计划保存只允许一次成功', async (root) => {
  await ensureBook({ root, book })
  const results = await Promise.all(
    Array.from({ length: 6 }, (_, i) =>
      saveChapterPlan({ root, book, chapter: 1, intent: String(i), expectedRevision: 0 }),
    ),
  )
  assert.equal(results.filter((x) => x.ok).length, 1)
  assert.equal(results.filter((x) => x.code === 'plan-conflict').length, 5)
})

scenario('文风档案可重复导入，损坏后不覆盖', async (root) => {
  const { importStyle, styleProfileFile } = await import('../lib/engine/profiles.js')
  const file = path.join(root, '样本.txt')
  put(file, '门外下起了雨。'.repeat(60))
  const first = await importStyle({ root, book, file })
  assert.ok((await importStyle({ root, book, file })).reused)
  const profile = styleProfileFile(root, first.profileId)
  put(profile, '{"未完成":')
  await assert.rejects(importStyle({ root, book, file }), /已保留/)
  assert.equal(read(profile), '{"未完成":')
})

for (const field of ['entities', 'archive']) {
  scenario('仅有 ' + field + ' 的原生账本也需确认才能替换', async (root) => {
    const { bookId } = await ensureBook({ root, book })
    const file = memoryFile(root, bookId)
    const old = data(file)
    if (field === 'entities') old.entities = { person: { name: '李树' } }
    else old.archive.objects.push({ id: '原稿' })
    put(file, old)
    const dir = path.join(root, '正文', book)
    fs.mkdirSync(dir)
    put(path.join(dir, '第1章.md'), text)
    await assert.rejects(importLegacyBook({ root, book }), /已有原生数据/)
    assert.deepEqual(data(file), old)
    assert.deepEqual(fs.readdirSync(bodyDir(root, bookId)), [])
  })
}

scenario('两个编辑器同时保存不同恢复稿，不替换正式版本或对方副本', async (root) => {
  const { sessionId, draft } = await begin(root)
  const input = { root, sessionId, book, chapter: 1, expectedVersion: 1, expectedDraftHash: draft.hash }
  const results = await Promise.all(['副本甲', '副本乙'].map((text) => saveRecoveryDraft({ ...input, text })))
  assert.equal(results.filter((r) => r.ok).length, 1)
  const current = await readDraft({ ...input, editor: true })
  assert.equal(current.draft.text, text)
  assert.equal(current.draft.version, 1)
  assert.equal(current.recovery.text, '副本甲')
  const second = await saveRecoveryDraft({ ...input, previousHash: current.recovery.hash, text: '第二次' })
  assert.ok(second.ok)
  await writeChapter({ ...input, text: '最后一次', recoveryHash: second.hash })
  assert.equal((await readDraft({ ...input, editor: true })).recovery, undefined)
  assert.equal((await saveRecoveryDraft({ ...input, text: '延迟到达', previousHash: second.hash })).ok, false)
})

scenario('过期的提案页面不能拍板，另一本书的身份也不能借用', async (root) => {
  const { bookId } = await ensureBook({ root, book })
  const { session } = await planChapter({ root, book, chapter: 1, proposals: [{ id: 'p1', title: '去向' }] })
  const input = { root, sessionId: session.id, book, chapter: 1, proposalId: 'p1', sessionRevision: session.revision }
  await planChapter({ root, book, chapter: 1, proposals: [{ title: '天气' }] })
  assert.equal((await decideProposal(input)).code, 'proposal-conflict')
  assert.equal((await decideProposal({ ...input, book: '异书', sessionRevision: null })).code, 'proposal-conflict')
  assert.deepEqual(data(decisionsFile(root, bookId)).decisions, [])
})

scenario('修订涉及置顶卡时停止并保留正文及账本', async (root) => {
  const { updateMemoryCard } = await import('../lib/engine/memory.js')
  const input = await begin(root)
  await finishChapter({ ...input, extraction: extraction() })
  const file = memoryFile(root, input.bookId)
  await updateMemoryCard({ root, book, cardId: data(file).cards[0].id, action: 'pin' })
  const before = read(file)
  const target = { root, book, chapter: 1 }
  const revision = await startChapter({ ...target, revisionOf: (await readChapterBody(target)).hash })
  const sessionId = revision.session.id
  await writeChapter({ root, sessionId, text: '新内容' })
  assert.equal((await finishChapter({ root, sessionId, extraction: extraction('新内容') })).code, 'pinned-review')
  assert.equal(read(file), before)
  assert.equal(read(body(root, input.bookId)), text)
})

scenario('计划缺失伴随正文变化，恢复和中止都不能重置现场', async (root) => {
  const { sessionId, bookId } = await begin(root)
  const session = await loadSession(root, sessionId)
  session.transactionId = 'tx-' + session.id + '-pending'
  session.state = 'committing'
  session.commitBase = [body(root, bookId), decisionsFile(root, bookId), memoryFile(root, bookId)].map((file) => ({
    path: path.relative(root, file),
    hash: null,
  }))
  await saveSession(root, session)
  put(body(root, bookId), '外部新稿')
  assert.equal((await resumeChapter({ root, sessionId })).ok, false)
  await assert.rejects(abortChapter({ root, sessionId }), /改变/)
  assert.equal((await loadSession(root, sessionId)).state, 'committing')
  assert.equal(read(body(root, bookId)), '外部新稿')
})

scenario('通过目录链接指向其他工作区的事务目标在计划前被拒绝', async (root, copy) => {
  fs.mkdirSync(copy)
  fs.symlinkSync(copy, path.join(root, 'alias'), process.platform === 'win32' ? 'junction' : 'dir')
  const file = path.join(root, 'alias', 'a')
  await assert.rejects(planTransaction({ root, txId: 'tx-link', files: [{ path: file, after: text }] }), /链接/)
  assert.deepEqual(fs.readdirSync(copy), [])
})
