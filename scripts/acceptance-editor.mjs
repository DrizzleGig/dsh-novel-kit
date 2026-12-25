// 合成组件仿真。不启动宿主，不加载作者作品。使用本机已有 React 和 jsdom。
import { createRequire } from 'node:module'
import os from 'node:os'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-editor-'))
process.env.DSH_NOVEL_KIT_STATE_DIR = path.join(scratch, 'profile')
delete process.env.DSH_NOVEL_KIT_ALLOW_LEGACY
const require = createRequire(process.env.KIT_REACT_PACKAGE || import.meta.url)
const { JSDOM } = createRequire(process.env.KIT_JSDOM_PACKAGE || import.meta.url)('jsdom')
const dom = new JSDOM('<!doctype html><div id="app"></div>', { url: 'https://example.invalid/' })
const { window } = dom
Object.assign(globalThis, {
  window,
  document: window.document,
  HTMLElement: window.HTMLElement,
  localStorage: window.localStorage,
  React: require('react'),
})
const { createRoot } = require('react-dom/client'),
  { flushSync } = require('react-dom')
let plugin, Component, root, remote
window.__ModuleLoader__ = {
  load(d) {
    plugin = d
  },
}
await import('../client.js')
const mod = plugin.factory((name) => {
  if (name === 'react') return React
  throw Error(name)
})
await mod.apply({
  effect: (f) => f(),
  get: () => ({}),
  remote: { $mount: async () => undefined },
  slots: {
    inject: (_, f) => f(),
    register: (c, fn) => {
      Component = fn
      return () => {}
    },
  },
})
const $ = (q) => document.querySelector(q),
  all = (q) => [...document.querySelectorAll(q)],
  btn = (t) => all('button').find((e) => e.textContent === t),
  tick = (ms) => new Promise((r) => setTimeout(r, ms))
const editor = () => all('textarea').find((t) => t.placeholder.includes('本章正文')),
  dirty = () => document.body.textContent.includes('未保存')
const waitFor = async (fn) => {
  for (let i = 0; i < 600; i++) {
    if (fn()) return
    await tick(15)
  }
  throw Error('timeout ' + fn.toString() + ' / ' + document.body.textContent.slice(0, 240))
}
function input(el, value) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set
  flushSync(() => {
    setter.call(el, value)
    el.dispatchEvent(new window.Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
  })
}
const click = (el) => {
  if (!el) throw Error('button not found')
  flushSync(() => el.click())
}
const section = (t) => click(all('button.nk-rail-item').find((e) => e.textContent.includes(t)))
const deferred = () => {
  let release
  let promise = new Promise((r) => {
    release = r
  })
  return { promise, release }
}
const rows = []
let calls, stored, selected
const snap = (name, ch = 1) => ({
  master: true,
  driving: true,
  workspace: { kitBooks: ['甲书', '乙书'], beat: [], fade: [], voice: [], fanfic: [] },
  book: name,
  session: name
    ? {
        id: name + ch,
        chapter: ch,
        state: 'writing',
        revision: 2,
        draft: { version: 1, text: '预览内容', chars: 4 },
        pendingDecisionIds: [],
      }
    : null,
  history: { chapters: [1, 2].map((chapter) => ({ chapter, chars: 4 })) },
  settings: { mode: name === '乙书' ? 'fanfic' : 'original' },
  ledgers: {},
  issues: [],
  conflicts: { total: 0, items: [] },
})
async function mount(overrides = {}, page = 'chapter') {
  if (root) root.unmount()
  selected = 1
  calls = []
  stored = { 甲书1: '磁盘旧稿', 甲书2: '二章正文', 乙书1: '乙书正文' }
  const actions = {
    getSnapshot: ({ book }) => snap(book, selected),
    getDraft: ({ chapterSessionId: k }) => ({
      ok: true,
      draft: { text: stored[k], version: 1, hash: 'hash' + k, chars: stored[k].length },
    }),
    getDiagnostics: () => ({}),
    getSettings: ({ book }) => ({ master: true, project: { mode: book === '乙书' ? 'fanfic' : 'original' } }),
    getPlan: () => ({ available: false, revision: 0, scenes: [] }),
    getInbox: () => ({ items: [] }),
    getStyle: () => ({ available: false }),
    getMemory: () => ({ available: false, cards: [] }),
    getDecisions: () => ({ available: false, proposals: [] }),
    startChapter: ({ chapter }) => {
      selected = chapter
      return { ok: true, session: { chapter } }
    },
    ...overrides,
  }
  remote = new Proxy(
    {},
    {
      get: (_, key) =>
        typeof key === 'symbol' || key === 'then'
          ? undefined
          : async (s, req = {}) => {
              calls.push([key, req])
              const value = actions[key]
                ? await actions[key](req)
                : { available: false, ok: true, items: [], sources: [], runs: [], profiles: [], personas: [] }
              return { ok: true, value }
            },
    },
  )
  root = createRoot($('#app'))
  flushSync(() =>
    root.render(React.createElement(Component, { sessionId: '模拟会话', remote, initialSection: page })),
  )
  await waitFor(() => $('.nk-wb-title')?.textContent === '甲书')
  if (page === 'chapter' && !overrides.delay) await waitFor(() => editor() && !editor().readOnly)
}
async function probe(id, fn) {
  try {
    const [hit, facts] = await fn()
    assert.equal(hit, false, JSON.stringify(facts))
    rows.push({ id, hit, facts })
  } catch (e) {
    rows.push({ id, error: e.stack.slice(0, 540) })
  }
  console.log(JSON.stringify(rows.at(-1)))
}
console.log(
  'React ' +
    React.version +
    ', jsdom ' +
    createRequire(process.env.KIT_JSDOM_PACKAGE || import.meta.url)('jsdom/package.json').version,
)
await probe('lateLoad', async () => {
  const d = deferred()
  await mount({ getDraft: () => d.promise, delay: true })
  await waitFor(() => editor())
  const before = editor().value
  assert.ok(editor().readOnly)
  input(editor(), '加载期间作者刚写下的文字')
  const afterInput = editor().value,
    dirtyBefore = dirty()
  d.release({ ok: true, draft: { text: '晚到的草稿', version: 1, hash: 'late', chars: 5 } })
  await waitFor(() => editor().value === '晚到的草稿')
  return [
    dirtyBefore && editor().value === '晚到的草稿' && !dirty(),
    { before, afterInput, dirtyBefore, afterResponse: editor().value, dirtyAfter: dirty() },
  ]
})
await probe('switchWhileSaving', async () => {
  const d = deferred()
  await mount({
    saveDraft: async (q) => {
      await d.promise
      stored[q.chapterSessionId] = q.text
      return { ok: true, draft: { version: 2, hash: 'updated', chars: q.text.length } }
    },
  })
  input(editor(), '作者提交稿')
  input($('.nk-wb-head select.nk-select'), '乙书')
  await waitFor(() => btn('保存并切换'))
  click(btn('保存并切换'))
  await waitFor(() => calls.some((x) => x[0] === 'saveDraft'))
  input(editor(), '作者提交稿加上新输入')
  const afterInput = editor().value
  d.release()
  await waitFor(() => btn('保存并切换'))
  assert.equal(editor().value, afterInput)
  assert.ok(dirty())
  assert.equal($('.nk-wb-title').textContent, '甲书')
  return [
    stored['甲书1'] !== afterInput && editor().value === '乙书正文',
    {
      afterInput,
      saved: stored['甲书1'],
      switchedTo: $('.nk-wb-title').textContent,
      saveCount: calls.filter((x) => x[0] === 'saveDraft').length,
      dirtyAfter: dirty(),
    },
  ]
})
await probe('switchChapterDirty', async () => {
  await mount()
  input(editor(), '这段文字没有保存')
  const before = editor().value,
    unsaved = dirty()
  click(all('button.nk-rowbtn').find((x) => x.textContent.includes('第 2 章')))
  await waitFor(() => btn('保存并切换'))
  assert.equal(editor().value, before)
  assert.ok(dirty())
  assert.ok(!calls.some((c) => c[0] === 'startChapter'))
  return [
    unsaved && editor().value === '二章正文' && !dirty(),
    {
      before,
      unsaved,
      after: editor().value,
      dirtyAfter: dirty(),
      saveCount: calls.filter((x) => x[0] === 'saveDraft').length,
    },
  ]
})
await probe('domainFailureDraft', async () => {
  let fail = false
  await mount({
    getDraft: () =>
      fail
        ? { ok: false, code: 'draft-conflict', message: '草稿哈希冲突' }
        : { ok: true, draft: { version: 1, text: '已读取的原稿', chars: 6, hash: 'old' } },
  })
  const before = editor().value
  fail = true
  click(btn('重新载入'))
  await tick(60)
  const text = document.body.textContent
  assert.ok(text.includes('草稿哈希冲突') && !text.includes('已保存'))
  assert.equal(editor().value, before)
  return [
    editor().value === '' && text.includes('已保存') && !text.includes('草稿哈希冲突'),
    {
      before,
      after: editor().value,
      showsSuccess: text.includes('已保存'),
      showsError: text.includes('草稿哈希冲突'),
    },
  ]
})
await probe('createFailure', async () => {
  await mount({ createBook: () => ({ ok: false, code: 'operation-failed', message: '创建操作异常' }) }, 'data')
  await waitFor(() => $('input[placeholder^="新建作品名"]'))
  input($('input[placeholder^="新建作品名"]'), '创建失败书')
  click(btn('新建作品'))
  await waitFor(() => document.body.textContent.includes('创建操作异常'))
  return [
    document.body.textContent.includes('已新建作品'),
    {
      success: document.body.textContent.includes('已新建作品'),
      error: document.body.textContent.includes('创建操作异常'),
      requested: calls.filter((c) => c[0] === 'getSnapshot').map((c) => c[1].book),
    },
  ]
})
await probe('staleSettings', async () => {
  await mount({}, 'data')
  const mode = () =>
    all('.nk-kv button.primary')
      .map((b) => b.textContent)
      .filter((t) => t === '原创' || t === '同人')
  await waitFor(() => mode().includes('原创'))
  const first = mode()
  input($('.nk-wb-head select.nk-select'), '乙书')
  await waitFor(() => $('.nk-wb-title')?.textContent === '乙书')
  await waitFor(() => mode().includes('同人'))
  return [
    mode().includes('原创'),
    {
      first,
      second: mode(),
      expected: '同人',
      settingsRequested: calls.filter((c) => c[0] === 'getSettings').map((c) => c[1].book),
    },
  ]
})
await probe('startupRecovery', async () => {
  let reads = 0
  await mount({
    getSnapshot: ({ book }) => {
      if (++reads === 1) throw Error('会话尚未加载或已关闭，请重新打开会话后重试。')
      return snap(book)
    },
  })
  assert.ok(reads >= 3)
  assert.equal(calls.some(([name]) => name.startsWith('save')), false)
  return [false, { reads }]
})
await probe('switchToChatDuringSave', async () => {
  const d = deferred()
  let backup = null
  await mount({
    saveDraft: () => d.promise,
    saveRecoveryDraft: req => {
      backup = req
      return { ok: true, hash: 'recovered' }
    },
  })
  input(editor(), '即将保存')
  click(btn('保存草稿（Ctrl S）'))
  await waitFor(() => calls.some(([name]) => name === 'saveDraft'))
  input(editor(), '正式保存期间追加')
  root.unmount()
  root = null
  d.release({ ok: true, draft: { version: 2, hash: 'latest', chars: 4 } })
  await waitFor(() => backup)
  assert.equal(backup.text, '正式保存期间追加')
  assert.equal(backup.expectedVersion, 2)
  assert.equal(backup.expectedDraftHash, 'latest')
  return [false, { backedUp: true }]
})
await probe('sevenPages', async () => {
  await mount()
  const pages = []
  for (const t of ['书桌', '正文', '决策', '记忆', '风格', '同人', '资料']) {
    section(t)
    await tick(50)
    pages.push([t, $('.nk-rail-item.active')?.textContent, document.body.textContent.length])
  }
  return [pages.some(([t, s, n]) => !s?.includes(t) || n < 100), { pages }]
})
// 将前三项核心链路串到发布包 Remote、文件存储和工具，宿主响应使用模拟封装。
const work = fs.mkdtempSync(path.join(scratch, 'react-store-'))
process.env.DSH_NOVEL_KIT_STATE_DIR = path.join(work, 'isolated')
const { default: Remote } = await import('../lib/host/remote.js')
const { toolDefinitions } = await import('../lib/host/tools.js')
const { bodyDir } = await import('../lib/native/store.js')
const core = Object.assign(Object.create(Remote.prototype), {
  agent: () => ({ id: 's' }),
  rootOf: async () => work,
  ctx: { get: (key) => (key === 'novelKitGate' ? { isMasterOn: () => true, isOn: () => true } : null) },
})
const link = Object.fromEntries(
  [
    'getSettings',
    'getDraft',
    'saveDraft',
    'saveRecoveryDraft',
    'getSnapshot',
    'startChapter',
    'getPlan',
    'savePlan',
    'getInbox',
    'getDecisions',
    'getMemory',
    'getStyle',
    'getCanon',
    'createBook',
  ].map((name) => [name, (req) => core[name]('s', req)]),
)
await probe('integratedImport', async () => {
  const src = path.join(work, '正文', '甲书')
  fs.mkdirSync(src, { recursive: true })
  for (let i = 1; i <= 3; i++) fs.writeFileSync(path.join(src, '第' + i + '章.md'), '原书第' + i + '章')
  const result = await core.importLegacy('s', { book: '甲书' })
  const bodyFile = path.join(bodyDir(work, result.bookId), '第1章.md')
  await mount(link, 'desk')
  await waitFor(() => btn('开第 4 章'))
  section('正文')
  click(all('button.nk-rowbtn').find((e) => e.textContent.includes('第 1 章')))
  await waitFor(() => editor()?.value === '原书第1章')
  assert.ok(editor().readOnly)
  assert.ok(!calls.some((c) => c[0] === 'startChapter'))
  click(btn('修订本章'))
  await waitFor(() => editor()?.value === '原书第1章' && !editor().readOnly)
  input(editor(), '新修订稿')
  assert.ok(document.body.textContent.includes('查看修订差异'))
  click(btn('保存草稿（Ctrl S）'))
  await waitFor(() => document.body.textContent.includes('已保存 v2'))
  assert.equal(fs.readFileSync(bodyFile, 'utf8'), '原书第1章')
  const call = calls.find((c) => c[0] === 'saveDraft')
  const run = toolDefinitions().find((t) => t.name === 'novel_chapter_finish')
  const done = await run.execute(
    { session_id: call[1].chapterSessionId, segments: [{ quote: '新修订稿' }] },
    { cwd: work },
  )
  assert.ok(done.ok, done.message)
  assert.equal(done.awaitingReview, true)
  assert.equal(fs.readFileSync(bodyFile, 'utf8'), '原书第1章')
  const id = call[1].chapterSessionId
  const draft = (await core.getDraft('s', { book: '甲书', chapterSessionId: id })).draft
  const ref = { book: '甲书', chapter: 1, chapterSessionId: id, expectedDraftHash: draft.hash, expectedVersion: draft.version }
  const pending = await core.getFinishReview('s', ref)
  const confirmed = await core.confirmFinishReview('s', { ...ref, reviewId: pending.id, expectedRevision: pending.revision, confirm: true, confirmArchive: true, choices: {} })
  assert.ok(confirmed.completed)
  assert.equal(fs.readFileSync(bodyFile, 'utf8'), '新修订稿')
  assert.equal(fs.readFileSync(path.join(src, '第1章.md'), 'utf8'), '原书第1章')
  return [false, { next: 4, revision: done.ok }]
})
await probe('integratedReopen', async () => {
  await mount(link, 'desk')
  await waitFor(() => btn('开第 4 章'))
  section('正文')
  await waitFor(() => editor()?.value === '新修订稿' && editor().readOnly)
  click(all('button.nk-rowbtn').find((e) => e.textContent.includes('第 1 章')))
  await waitFor(() => editor()?.value === '新修订稿' && editor().readOnly)
  assert.ok(!calls.some((c) => c[0] === 'startChapter'))
  section('书桌')
  click(btn('开第 4 章'))
  await waitFor(() => document.querySelector('.nk-wb-status')?.textContent.includes('第 4 章'))
  section('正文')
  await waitFor(() => editor() && !editor().readOnly)
  assert.equal(editor().value, '')
  return [false, { continued: 4 }]
})
await probe('checkpoint', async () => {
  await mount(link)
  input(editor(), '尚未保存的恢复稿')
  await waitFor(() => document.body.textContent.includes('已留恢复副本'))
  assert.ok(!calls.some((c) => c[0] === 'saveDraft'))
  await mount(link)
  assert.equal(editor().value, '')
  click(btn('载入副本，暂不保存'))
  assert.equal(editor().value, '尚未保存的恢复稿')
  assert.ok(dirty())
  click(btn('保存草稿（Ctrl S）'))
  await waitFor(() => document.body.textContent.includes('已保存 v1'))
  await mount(link)
  assert.equal(editor().value, '尚未保存的恢复稿')
  assert.ok(!btn('载入副本，暂不保存'))
  return [false, { recovered: true }]
})
await probe('leaveBeforeTimer', async () => {
  await mount(link)
  const original = editor().value
  input(editor(), '切回聊天前的最后一句')
  await mount(link)
  await waitFor(() => btn('载入副本，暂不保存'))
  assert.equal(editor().value, original)
  click(btn('载入副本，暂不保存'))
  assert.equal(editor().value, '切回聊天前的最后一句')
  assert.ok(dirty())
  assert.ok(!calls.some(([name]) => name === 'saveDraft'))
  return [false, { originalKept: true }]
})
await probe('newBookLosesDraft', async () => {
  await mount(link)
  input(editor(), '新建作品之前的未保存稿')
  section('资料')
  await waitFor(() => $('input[placeholder^="新建作品名"]'))
  input($('input[placeholder^="新建作品名"]'), '乙书')
  click(btn('新建作品'))
  await waitFor(() => btn('保存并切换'))
  assert.ok(!calls.some((c) => c[0] === 'createBook'))
  click(btn('取消'))
  section('正文')
  assert.equal(editor().value, '新建作品之前的未保存稿')
  click(btn('重新载入'))
  await waitFor(() => btn('保存并切换'))
  click(btn('取消'))
  assert.ok(dirty())
  section('资料')
  click(btn('新建作品'))
  click(btn('保存并切换'))
  await waitFor(() => $('.nk-wb-title')?.textContent === '乙书')
  const req = calls.find((c) => c[0] === 'saveDraft')[1]
  const value = await core.getDraft('s', req)
  assert.equal(value.draft.text, '新建作品之前的未保存稿')
  return [false, { saved: value.draft.version }]
})
root?.unmount()
window.close()
fs.rmSync(scratch, { recursive: true, force: true })
assert.deepEqual(
  rows.filter((r) => r.error),
  [],
)
console.log('通过 ' + rows.length + ' 个模拟组件场景')
