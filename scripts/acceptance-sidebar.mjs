// 用本机 React 18 和无头 Edge 验证真实布局、Remote、落盘和重开。只替换 DSH 槽位和传输层。
import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'

const repo = fileURLToPath(new URL('../', import.meta.url))
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-sidebar-'))
process.env.DSH_NOVEL_KIT_STATE_DIR = path.join(root, 'profile')
delete process.env.DSH_NOVEL_KIT_ALLOW_LEGACY
const { default: Remote } = await import('../lib/host/remote.js')
const { createGate } = await import('../lib/host/gate.js')
const { REMOTE_METHOD_SPECS } = await import('../lib/host/remote-contract.js')
const { chromium } = createRequire(process.env.KIT_PLAYWRIGHT_PACKAGE || import.meta.url)('playwright')
const react = createRequire(process.env.KIT_REACT_PACKAGE || import.meta.url)
const gate = createGate({ initialMaster: false })
const trials = []
const llm = { async *stream(input) {
  trials.push(input)
  yield { type: 'text-delta', text: JSON.stringify({ paragraphs: [
    { id: 1, text: '“船还开吗？”' }, { id: 2, text: '他盯着对岸，没接那封信。' },
  ] }) }
  yield { type: 'finish', reason: { kind: 'stop' } }
} }
const remote = Object.assign(Object.create(Remote.prototype), {
  ctx: { get: key => key === 'novelKitGate' ? gate : key === 'llm' ? llm : null },
  agent: id => ({ id, model: { current: () => ({ provider: '本机', model: '合成试写' }) } }), rootOf: async () => root,
})
const out = path.join(repo, '.tmp', 'sidebar')
fs.mkdirSync(out, { recursive: true })
const browser = await chromium.launch({ channel: 'msedge', headless: true, args: ['--disable-gpu'] })
const page = await browser.newPage({ viewport: { width: 1280, height: 820 } })
page.setDefaultTimeout(60000)
const log = console.log
const errors = [], calls = []
page.on('pageerror', err => { errors.push(err.message); log(err.message) })
page.on('console', msg => { if (msg.type() === 'error') log(msg.text().slice(0, 160)) })
const methods = REMOTE_METHOD_SPECS.map(([name]) => name)
await page.exposeFunction('invoke', async (name, session, input) => {
  assert.ok(methods.includes(name))
  calls.push(name)
  try {
    return { ok: true, value: await remote[name](session, input) }
  } catch (error) {
    return { ok: false, error: { message: error.message } }
  }
})
const L = q => page.locator(q)
const btn = name => page.getByRole('button', { name, exact: true })
const nav = label => L('.nk-rail-item').filter({ hasText: label })
const edit = L('.nk-editor textarea')
const shot = async name => {
  log('截图', name)
  const clip = await L('#app').boundingBox()
  await page.screenshot({ clip, path: path.join(out, name + '.png') })
}
const wait = fn => page.waitForFunction(fn)
const open = async () => {
  await page.goto('about:blank')
  await page.setContent('<style>body{margin:0;--dsw-alias-label-primary:#262625;--dsw-alias-bg-base:white;font-family:"Microsoft YaHei",sans-serif}#app{display:flex;flex-direction:column;height:820px;max-width:100%;overflow:auto}#view{display:flex;flex-direction:column;flex:1 0 auto}</style><div id="app"><div id="view"></div></div>')
  for (const lib of ['react', 'react-dom']) {
    const base = path.dirname(react.resolve(lib + '/package.json'))
    await page.addScriptTag({ path: path.join(base, 'umd', lib + '.production.min.js') })
  }
  await page.evaluate(() => { window.__ModuleLoader__ = { load: def => { window.plugin = def } } })
  await page.addScriptTag({ path: path.join(repo, 'client.js') })
  await page.evaluate(async names => {
    const api = Object.fromEntries(names.map(k => [k, (id, input) => window.invoke(k, id, input)]))
    const plugin = window.plugin.factory(() => window.React)
    await plugin.apply({
      effect: f => f(), get: () => api, remote: { $mount: async () => {} },
      slots: {
        inject: (_, f) => f(),
        register(view, component) {
          window.ReactDOM.createRoot(document.getElementById('view')).render(
            window.React.createElement(component, view.inject('isolated')))
        },
      },
    })
  }, methods)
  await L('.nk-wb-body .nk-h2, .nk-editor').first().waitFor()
}
const resize = async (width, height = 820) => {
  await L('#app').evaluate((el, [w, h]) => { el.style.width = w + 'px'; el.style.height = h + 'px' }, [width, height])
}
const book = '雾港来信'
const text = '下船前，林舟又看了一眼那封没有邮戳的信。'
const metrics = async () => page.evaluate(() => {
  const width = s => Math.round(document.querySelector(s)?.getBoundingClientRect().width || 0)
  const overflow = [...document.querySelectorAll('.nk-wb, .nk-wb-main, .nk-wb-body, .nk-editor, .nk-rail')].map(e => e.scrollWidth - e.clientWidth)
  return { width: width('#app'), editor: width('textarea'), overflow: Math.max(...overflow) }
})
try {
  await open()
  await shot('start')
  await btn('工作区设置').click()
  await L('.nk-settings').waitFor()
  await page.getByLabel('作品名', { exact: true }).fill(book)
  assert.ok(await btn('新建作品').isDisabled())
  await btn('开启工作台写入').click()
  await btn('开启本会话 AI 工具').waitFor()
  assert.equal(gate.isOn({ id: 'isolated' }), false)
  await btn('开启本会话 AI 工具').click()
  await btn('关闭本会话 AI 工具').waitFor()
  assert.ok(gate.isOn({ id: 'isolated' }))
  assert.equal(gate.isOn({ id: 'other' }), false)
  await btn('关闭本会话 AI 工具').click()
  await btn('开启本会话 AI 工具').waitFor()
  await btn('新建作品').click()
  await page.waitForFunction(name => document.querySelector('.nk-wb-title')?.textContent === name, book)
  await nav('正文').focus()
  await page.keyboard.press('Enter')
  await L('.nk-start-chapter').waitFor()
  await nav('书桌').click()
  await btn('开第 1 章').click()
  await wait(() => document.activeElement?.tagName === 'TEXTAREA' && !document.activeElement.readOnly)
  await edit.fill(text)
  await nav('记忆').click()
  await nav('正文').click()
  assert.equal(await edit.inputValue(), text)
  await btn('工作区设置').click()
  await L('.nk-settings').waitFor()
  assert.ok(await btn('关闭工作台写入').isDisabled())
  await nav('正文').click()
  await edit.press('Control+s')
  await page.getByText(/已保存 v1/).first().waitFor()
  assert.equal(calls.filter(k => k === 'startChapter').length, 1)
  await open()
  await L('.nk-recent-row').first().click()
  await page.waitForFunction(t => document.querySelector('textarea')?.value === t, text)
  for (const width of [1280, 900, 420, 360]) {
    await resize(width)
    for (const label of ['书桌', '正文', '决策', '记忆', '风格', '同人', '资料']) {
      await nav(label).click()
      assert.equal(await nav(label).getAttribute('aria-current'), 'page')
      if (label === '正文') await edit.waitFor()
      else await L('.nk-wb-body .nk-h2').first().waitFor()
      const sizes = await metrics()
      log(label, sizes)
      assert.equal(sizes.overflow, 0, width + 'px ' + label + ' 溢出')
      assert.equal(await L('#app').evaluate(el => el.scrollHeight - el.clientHeight), 0, '长页不能推走整个导航')
      if (label === '资料') {
        await L('.nk-wb-body').evaluate(el => { el.scrollTop = el.scrollHeight })
        assert.ok(await nav('书桌').evaluate(el => el.getBoundingClientRect().top >= 0))
      }
      if (label === '正文') assert.ok(sizes.editor >= Math.min(width - 40, 460))
      if (label === '书桌' || label === '正文' || width === 360) await shot(label + '-' + width)
    }
  }
  await nav('正文').click()
  await btn('章节目录').click()
  await L('.nk-chapter-list').waitFor()
  await btn('写作依据').click()
  await L('.nk-chapter-notes').waitFor()
  await btn('写作依据').click()
  await btn('深色').click()
  await shot('night')
  const { mutateMemory } = await import('../lib/native/memory.js')
  const { resolveBook } = await import('../lib/native/store.js')
  const { bookId } = await resolveBook(root, book)
  await mutateMemory(root, bookId, d => { d.cards = [
    { id: 'letter', chapter: 1, topic: '信封', gist: '渡口的信没有邮戳。', quote: '林舟把信揣进了内袋。', source: 'kit', salience: 5, createdAt: '2026-12-01T00:00:00Z' },
    { id: 'future', chapter: 38, gist: '寄信人是失踪的兄长。', publicAtChapter: 38, knownBy: ['船长'], pinned: true },
  ] })
  await nav('正文').click()
  await edit.fill(text + '未保存的补句。')
  await btn('写作依据').click()
  await btn('核对 AI 写作依据').click()
  const basis = L('.nk-basis')
  await basis.locator('.nk-basis-title').first().waitFor()
  await btn('AI 请求').click()
  await page.getByText(/暂无可核对的工具请求/).waitFor()
  await btn('记忆与设定').click()
  await btn('角色知情').click()
  assert.equal(await basis.locator('.nk-basis-item').count(), 1)
  assert.match(await basis.innerText(), /已登记知情人 · 船长/)
  await btn('全部').click()
  await page.getByLabel('搜索依据').fill('林舟')
  await basis.locator('summary').first().click()
  assert.match(await basis.innerText(), /林舟把信揣进了内袋/)
  assert.match(await basis.innerText(), /最近变化 · 创建 · 2026/)
  await page.getByLabel('搜索依据').fill('')
  assert.equal((await metrics()).overflow, 0)
  await shot('依据-360')
  await btn('本章排除').click()
  await btn('撤销选择').click()
  await btn('本章排除').click()
  await btn('应用到本章').click()
  await page.getByText(/已更新本章简报/).waitFor()
  await btn('简报原文').click()
  assert.doesNotMatch(await basis.textContent(), /邮戳|失踪的兄长/)
  await btn('返回正文').click()
  await edit.waitFor()
  assert.equal(await edit.inputValue(), text + '未保存的补句。')
  await nav('书桌').click()
  await btn('查看写作依据').click()
  await btn('恢复带入').waitFor()
  await btn('恢复带入').click()
  await btn('应用到本章').click()
  await page.getByText(/已更新本章简报/).waitFor()
  await btn('简报原文').click()
  assert.match(await basis.textContent(), /邮戳/)
  assert.doesNotMatch(await basis.textContent(), /失踪的兄长/)
  await btn('返回正文').click()
  await edit.fill(text)
  await edit.press('Control+s')
  await page.getByText(/已保存 v2/).first().waitFor()
  log('本章依据 · 来源、筛选、预览、排除、恢复、跨页未保存正文通过')
  await page.setViewportSize({ width: 360, height: 820 })
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { value: { writeText: async t => { window.copied = t } } }))
  const passage = '“还有船吗？”\n\n　他没有接信。'
  const source = '岸上无人。\n' + passage + '\n外面的钟响了。'
  await edit.fill(source)
  await edit.press('Control+s')
  await page.getByText(/已保存 v3/).first().waitFor()
  const target = await (await import('../lib/engine/session-store.js')).activeSession(root, book)
  const { readDraft } = await import('../lib/engine/chapter.js')
  const disk = async () => (await readDraft({ root, sessionId: target.id })).draft
  const before = await disk()
  const modal = L('dialog.nk-trial')
  const select = async (selection = passage) => {
    await edit.evaluate((el, value) => { el.focus(); const i = el.value.indexOf(value); el.setSelectionRange(i, i + value.length) }, selection)
    await btn('选段试写').click()
    await modal.waitFor({ timeout: 4000 })
    await page.waitForFunction(() => !document.querySelector('.nk-trial footer button')?.disabled, null, { timeout: 4000 })
  }
  await edit.evaluate(el => el.setSelectionRange(0, 0))
  await btn('选段试写').click()
  assert.match(await L('.nk-editor').innerText(), /请先在正文/)
  await select()
  await btn('预览发送内容').click()
  await btn('仅开启本会话 AI 工具').waitFor({ timeout: 6000 })
  assert.equal(trials.length, 0)
  await btn('仅开启本会话 AI 工具').click()
  await btn('确认试写').waitFor()
  await btn('确认试写').dispatchEvent('click', { detail: 2 })
  assert.equal(trials.length, 0)
  await page.keyboard.press('Escape')
  assert.equal(await edit.inputValue(), source)
  assert.equal((await disk()).hash, before.hash)
  assert.equal(trials.length, 0)
  await select()
  await modal.getByRole('button', { name: /故事记忆/ }).click()
  await btn('预览发送内容').click()
  await btn('确认试写').waitFor()
  assert.match(await modal.innerText(), /邮戳/)
  assert.doesNotMatch(await modal.innerText(), /岸上无人|外面的钟|失踪的兄长/)
  await shot('试写预览-360')
  await btn('确认试写').click()
  await btn('复制第 1 段').waitFor({ timeout: 5500 })
  assert.equal(trials.length, 1)
  assert.doesNotMatch(JSON.stringify(trials), /岸上无人|外面的钟|失踪的兄长/)
  await btn('复制第 1 段').click()
  assert.equal(await page.evaluate(() => window.copied), '“船还开吗？”')
  await btn('放弃候选').click()
  assert.equal(await edit.inputValue(), source)
  assert.equal((await disk()).hash, before.hash)
  await select()
  await btn('预览发送内容').click()
  await btn('确认试写').click()
  await modal.getByLabel('采纳第 2 段').check()
  assert.equal(await modal.evaluate(el => el.scrollWidth - el.clientWidth), 0)
  assert.equal(trials.length, 2)
  assert.doesNotMatch(JSON.stringify(trials[1]), /邮戳/)
  await shot('逐段采纳-360')
  await page.setViewportSize({ width: 1280, height: 820 })
  await resize(1280)
  await shot('逐段采纳-1280')
  await btn('采纳所选（1）').click()
  await modal.waitFor({ state: 'detached', timeout: 5000 })
  const after = source.replace('他没有接信。', '他盯着对岸，没接那封信。')
  assert.equal(await edit.inputValue(), after)
  assert.equal((await disk()).hash, before.hash)
  await edit.press('Control+s')
  await page.getByText(/已保存 v4/).first().waitFor()
  await btn('重新载入').click()
  assert.equal((await disk()).text, after)
  await select(after.slice(after.indexOf('“'), after.lastIndexOf('\n')))
  await btn('预览发送内容').click()
  await btn('确认试写').click()
  await modal.getByLabel('采纳第 1 段').check()
  const external = after + '\n另一窗口保存的新句。'
  const stored = await disk()
  const other = await remote.saveDraft('isolated', { book, chapter: 1, chapterSessionId: target.id, text: external,
    expectedVersion: stored.version, expectedDraftHash: stored.hash })
  assert.equal(other.ok, true, other.message)
  await btn('采纳所选（1）').click()
  await modal.getByText(/草稿已变化/).waitFor({ timeout: 5000 })
  assert.ok(await btn('采纳所选（1）').isDisabled())
  assert.equal(await edit.inputValue(), after)
  assert.equal((await disk()).text, external)
  await btn('放弃候选').click()
  await btn('重新载入').click()
  await page.waitForFunction(t => document.querySelector('.nk-editor textarea')?.value === t, external)
  log('选段试写 · 外部保存后拒绝回填，重开保留最新文字')
  await resize(360)
  log('选段试写 · 预览、取消、复制、放弃、只采纳第二段、保存重开通过')
  await nav('书桌').click()
  await btn('查看写作依据').click()
  await wait(() => document.querySelector('.nk-context-anchor')?.getBoundingClientRect().top < 580)
  await btn('工作区设置').click()
  await L('.nk-settings').waitFor()
  await wait(() => document.querySelector('.nk-wb-body')?.scrollTop === 0)
  const { importCanon, proposeCanonChanges, readWorldContract } = await import('../lib/engine/canon.js')
  const file = path.join(root, '虚构潮汐志.txt')
  fs.writeFileSync(file, '第一章 风起\n封港后不能点灯。小舟进港要挂上白旗。')
  const { sourceId } = await importCanon({ root, book, file, confirmMode: true })
  const proposed = await proposeCanonChanges({ root, book, sourceId, changes:
    ['封港后不能点灯', '小舟进港要挂上白旗'].map((text, i) => ({
      collection: 'worldRules', operation: 'add', after: { id: 'rule' + i, text },
    })) })
  assert.equal(proposed.created.length, 2)
  const pendingView = await remote.getCanon('isolated', { book })
  assert.equal(pendingView.sourceId, sourceId)
  assert.equal(pendingView.contractRevision, 0)
  await nav('同人').click()
  await btn('本作').click()
  await page.getByText('待审 2 · 待应用 0').waitFor()
  await btn('详情').first().click()
  await btn('接受').first().click()
  await page.getByText('待审 1 · 待应用 1').waitFor({ timeout: 6000 })
  await btn('拒绝').click()
  await page.getByText('待审 0 · 待应用 1').waitFor({ timeout: 6000 })
  await btn('应用已接受的 1 条').click()
  await page.getByText(/已应用 1 条.*生效版本 v1/).waitFor({ timeout: 6000 })
  const contract = await readWorldContract(root, book, sourceId)
  assert.deepEqual(contract.worldRules.map(item => item.text), ['封港后不能点灯'])
  const view = await remote.getCanon('isolated', { book })
  assert.equal(view.sourceId, sourceId)
  assert.equal(view.contractRevision, 1)
  await btn('原著').click()
  await btn('世界').click()
  await L('.nk-kv-val').filter({ hasText: '封港后不能点灯' }).first().waitFor({ timeout: 6000 })
  assert.ok(!(await L('.nk-frame').innerText()).includes('[object Object]'))
  log('同人审阅通过，接受一条、拒绝一条、应用后原著生效版本 v1')
  await btn('工作区设置').click()
  await L('.nk-settings').waitFor()
  await btn('关闭工作台写入').click()
  await btn('开启工作台写入').waitFor()
  assert.ok(!gate.isMasterOn())
  assert.deepEqual(errors, [])
  log('PASS', calls.length)
} catch (error) {
  log(error.message.slice(0, 450))
  log((await L('body').innerText()).slice(0,520))
  await shot('error').catch(() => {})
  throw error
} finally {
  await browser.close()
  fs.rmSync(root, { recursive: true, force: true })
}
