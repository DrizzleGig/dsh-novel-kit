// 定点停止自己创建的合成测试子进程。在真实写操作成功后退出，不构造事务内容。
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import os from 'node:os'
import fs from 'node:fs'
delete process.env.DSH_NOVEL_KIT_ALLOW_LEGACY
import fsp from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
const file = fileURLToPath(import.meta.url),
  base =
    process.argv[2] === 'simulate'
      ? path.dirname(process.cwd())
      : fs.mkdtempSync(path.join(os.tmpdir(), 'kit-recovery-'))
const { join } = path
const book = '进程恢复样本',
  text = '合成稿：灯火亮了。'
const { ensureBook } = await import('../lib/engine/book.js')
const { startChapter, writeChapter, finishChapter, resumeChapter, abortChapter } = await import(
  '../lib/engine/chapter.js'
)
const { loadSession } = await import('../lib/engine/session-store.js')
const { listBodyFiles, decisionsFile, memoryFile } = await import('../lib/native/store.js')
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'))
if (process.argv[2] === 'simulate') {
  const root = process.cwd()
  if (!path.basename(base).startsWith('kit-recovery-') || !root.startsWith(base + path.sep + 'exit-'))
    throw Error('请在隔离目录运行')
  const { bookId } = await ensureBook({ root, book })
  const s = (await startChapter({ root, book, chapter: 1 })).session
  await writeChapter({ root, sessionId: s.id, text })
  fs.writeFileSync(join(root, 'test.json'), JSON.stringify({ bookId, sessionId: s.id }))
  const orig = fsp.rename
  fsp.rename = async function (a, b) {
    const result = await orig(a, b)
    const when = process.argv[3]
    if (
      (when === 'prepared' && path.basename(b) === 'session.json' && read(b).state === 'committing') ||
      (when === 'planned' && path.basename(b) === 'plan.json') ||
      (when === 'body' && b.endsWith('.md')) ||
      (when === 'receipt' && path.basename(b) === 'receipt.json')
    )
      process.exit(73)
    return result
  }
  syncBuiltinESMExports()
  await finishChapter({
    root,
    sessionId: s.id,
    extraction: { segments: [{ quote: text }], memory: { cards: [{ quote: text, gist: '开灯' }] } },
  })
  throw Error('未触发模拟退出')
}
const runs = []
for (const [when, op] of [
  ['prepared', 'resume'],
  ['planned', 'abort-and-resume'],
  ['planned', 'copy-and-resume'],
  ['body', 'resume'],
  ['receipt', 'resume'],
]) {
  const root = fs.mkdtempSync(join(base, 'exit-' + when + '-'))
  const child = spawnSync(process.execPath, [file, 'simulate', when], {
    cwd: root,
    windowsHide: true,
    encoding: 'utf8',
    timeout: 90000,
  })
  if (child.status !== 73) throw Error(child.stderr || String(child.error || child.status))
  const { bookId, sessionId } = read(join(root, 'test.json'))
  const facts = async (root) => ({
    state: (await loadSession(root, sessionId)).state,
    body: await listBodyFiles(root, bookId),
    segments: read(decisionsFile(root, bookId)).segments.length,
    cards: read(memoryFile(root, bookId)).cards.length,
  })
  const before = await facts(root)
  let target = root,
    afterAbort
  if (op === 'abort-and-resume') {
    await abortChapter({ root, sessionId })
    afterAbort = await facts(root)
  }
  if (op === 'copy-and-resume') {
    target = root + '-copy'
    fs.cpSync(root, target, { recursive: true })
  }
  const res = await resumeChapter({ root: target, sessionId })
  const after = await facts(target),
    original = target === root ? null : await facts(root)
  const row = { when, op, exit: child.status, before, afterAbort, resume: res.ok, after, original }
  console.log(JSON.stringify(row))
  runs.push(row)
}
for (const row of runs) {
  const { when, op, after, original } = row
  assert.ok(row.resume)
  const state = when === 'prepared' ? 'writing' : op === 'abort-and-resume' ? 'aborted' : 'completed'
  const count = Number(state === 'completed')
  assert.deepEqual([after.state, after.body.length, after.segments, after.cards], [state, count, count, count])
  if (original) assert.deepEqual(original, row.before)
}
fs.rmSync(base, { recursive: true, force: true })
console.log('通过 ' + runs.length + ' 个模拟中断场景')
