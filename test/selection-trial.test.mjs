import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'
import { ensureBook } from '../lib/engine/book.js'
import { startChapter, writeChapter, readDraft, previewChapterBasis, applyChapterBasis } from '../lib/engine/chapter.js'
import { mutateMemory } from '../lib/native/memory.js'
import { sessionDir } from '../lib/engine/session-store.js'
import { sha256 } from '../lib/storage/atomic-json.js'
import Remote from '../lib/host/remote.js'
import { parseTrial } from '../lib/host/selection-trial.js'
import { trialRanges, mergeTrial, trialDifference } from '../client-src/ui-kit.js'

const book = '雨夜来信'
const selected = '“你还在等他？”'
const sample = '前文不要发送。\r\n　' + selected + '\r\n\r\n船停了。  \r\n后文也不要发送。'
const reply = JSON.stringify({ paragraphs: [{ id: 1, text: '“你还等？”' }, { id: 2, text: '船靠了岸。' }] })
const sid = 'isolated'
async function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-trial-'))
  const { bookId } = await ensureBook({ root, book })
  await mutateMemory(root, bookId, d => { d.cards = [
    { id: 'letter', chapter: 1, gist: '停航了', salience: 5, quote: '作者私藏的原文引句' },
    { id: 'future', chapter: 38, gist: '寄信人是哥哥', pinned: true },
  ] })
  const { session } = await startChapter({ root, book, chapter: 2 })
  const written = await writeChapter({ root, sessionId: session.id, text: sample })
  const req = { book, chapter: 2, chapterSessionId: session.id, expectedDraftHash: written.draft.hash, expectedVersion: 1,
    paragraphs: [selected, '船停了。'], intent: '语气更犹豫。', components: [], runId: 'request-1' }
  const agent = { id: sid, model: { current: () => ({ provider: 'local', model: 'stub' }) } }
  const calls = []
  const llm = { async *stream(input) {
    calls.push(input)
    for (const text of [reply.slice(0, 10), reply.slice(10)]) yield { type: 'text-delta', text }
    yield { type: 'finish', reason: { kind: 'stop' } }
  } }
  const host = Object.assign(Object.create(Remote.prototype), {
    agent: () => agent, rootOf: async () => root, gate: () => ({ isOn: a => a === agent }),
    ctx: { get: key => key === 'llm' ? llm : null },
  })
  const preview = async (extra = {}) => {
    const request = { ...req, ...extra }
    const v = await host.previewTrial(sid, request)
    return { request: { ...request, proof: v.proof }, v }
  }
  return { host, root, bookId, session, req, preview, calls, agent, llm }
}

test('选段按偏移采纳，保留重复句、空行、缩进、末尾空格、CRLF 与表情符号', () => {
  const text = '🌙等我。\r\n　等我。\r\n \r\n  明天见。  \r\n原样'
  const normalized = text.replaceAll('\r\n', '\n')
  const parts = trialRanges(text, normalized.indexOf('　'), normalized.indexOf('原样'))
  assert.deepEqual(parts.map(p => p.text), ['等我。', '明天见。'])
  assert.equal(mergeTrial(text, parts, ['等一下。', '下次见。'], [0]), text.replace('　等我。', '　等一下。'))
  assert.equal(mergeTrial(text, parts, ['等一下。', '下次见。'], [1]), text.replace('明天', '下次'))
  assert.throws(() => mergeTrial(text.replace('明天', '今晚'), parts, ['等一下。', '下次见。'], [1]), /变化/)
  assert.deepEqual(trialDifference('🌙等我。', '🌙等一下。'), [['🌙等', '我', '。'], ['🌙等', '一下', '。']])
  assert.throws(() => trialRanges(text, 1, 4), /字符/)
  assert.deepEqual(trialRanges(text, 3, 3), [])
})

test('预览与单轮发送完全相同，默认无上下文、无工具、不写盘，按需附带本章简报', async () => {
  const { host, root, session, preview, calls } = await fixture()
  const dir = sessionDir(root, session.id)
  const state = () => fs.readdirSync(dir, { recursive: true }).filter(p => fs.statSync(path.join(dir, p)).isFile())
    .map(p => [p, sha256(fs.readFileSync(path.join(dir, p)))])
  const before = state()
  const { request, v } = await preview()
  assert.equal(calls.length, 0)
  const result = await host.generateTrial(sid, request)
  assert.deepEqual(result.paragraphs, ['“你还等？”', '船靠了岸。'])
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].messages, [{ role: 'user', content: [{ type: 'text', text: v.prompt }] }])
  assert.equal(calls[0].system, v.system)
  assert.equal(calls[0].tools, undefined)
  assert.doesNotMatch(JSON.stringify(calls), /前文不要|后文也|停航|哥哥|作者私藏/)
  const explicit = await preview({ components: ['fade'] })
  await host.generateTrial(sid, explicit.request)
  assert.match(explicit.v.prompt, /停航/)
  assert.doesNotMatch(explicit.v.prompt, /哥哥|作者私藏/)
  assert.deepEqual(state(), before)
})

test('前后版本、作品、模型、已排除记忆或要求改变后停止发送，旧预览不能回填', async () => {
  const { host, root, req, preview, calls, agent } = await fixture()
  const { request } = await preview({ components: ['fade'] })
  await assert.rejects(host.generateTrial(sid, { ...request, book: '别的书' }), /不符/)
  await assert.rejects(host.generateTrial(sid, { ...request, intent: '另写' }), /变化/)
  const current = agent.model.current
  agent.model.current = () => ({ provider: 'other', model: 'stub' })
  await assert.rejects(host.generateTrial(sid, request), /变化/)
  agent.model.current = current
  const basis = await previewChapterBasis(root, { ...req, excludedKeys: ['memory:letter'] })
  await applyChapterBasis(root, { ...basis, expectedRevision: basis.revision, expectedFingerprint: basis.fingerprint })
  await assert.rejects(host.generateTrial(sid, request), /变化/)
  const next = await preview({ components: ['fade'] })
  assert.doesNotMatch(next.v.prompt, /停航/)
  await writeChapter({ root, sessionId: req.chapterSessionId, text: '别处更新', expectedVersion: 1, expectedDraftHash: req.expectedDraftHash })
  await assert.rejects(host.previewTrial(sid, next.request), /草稿已变化/)
  assert.equal(calls.length, 0)
})

test('不给关停会话发请求，取消能停止正在进行的流，拒绝重复请求和截断输出', async () => {
  const { host, root, preview, llm, req } = await fixture()
  const { request } = await preview()
  const gate = host.gate
  host.gate = () => ({ isOn: () => false })
  await assert.rejects(host.generateTrial(sid, request), /请先开启/)
  host.gate = gate
  let started
  const entered = new Promise(resolve => { started = resolve })
  llm.stream = async function *({ signal }) {
    started(signal)
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
    yield { type: 'finish', reason: { kind: 'aborted' } }
  }
  const pending = host.generateTrial(sid, request)
  const signal = await entered
  await assert.rejects(host.generateTrial(sid, request), /进行/)
  await host.cancelTrial(sid, { runId: 'other' })
  assert.equal(signal.aborted, false)
  await host.cancelTrial(sid, request)
  await assert.rejects(pending, /停止/)
  llm.stream = async function *() {
    yield { type: 'text-delta', text: reply }
    yield { type: 'finish', reason: { kind: 'max-tokens' } }
  }
  await assert.rejects(host.generateTrial(sid, request), /未完整/)
  assert.equal((await readDraft({ root, sessionId: req.chapterSessionId })).draft.text, sample)
})

test('拒绝截断、错位、合段、空段、换行和多余段落', () => {
  for (const text of ['普通文本', '{}', reply.slice(0, -3), reply.replace('"id":1', '"id":2'), reply.replace('船靠了岸。', ''),
    reply.replace('船靠了岸。', '甲\\n乙')]) assert.throws(() => parseTrial(text, 2), /不一致/)
  for (const n of [1, 3]) assert.throws(() => parseTrial(reply, n), /不一致/)
})
