import { test } from 'node:test'
import assert from 'node:assert/strict'
import Remote from '../lib/host/remote.js'
import { createGate } from '../lib/host/gate.js'

test('会话工具开关只作用于当前会话，不能越过总开关，重新开启总开关不恢复授权', async () => {
  const gate = createGate({ initialMaster: false, persist: false })
  const remote = Object.assign(Object.create(Remote.prototype), {
    agent: id => ({ session: { id } }),
    gate: () => gate,
  })
  await assert.rejects(remote.setSessionEnabled('A', { enabled: true }), /总开关/)
  await remote.setMaster('A', { master: true })
  await assert.rejects(remote.setSessionEnabled('A', { enabled: 'false' }), /明确/)
  assert.equal(gate.count(), 0)
  await remote.setSessionEnabled('A', { enabled: true, sessionId: 'B' })
  assert.equal(gate.isOn(remote.agent('A')), true)
  assert.equal(gate.isOn(remote.agent('B')), false)
  await remote.setSessionEnabled('B', { enabled: true })
  await remote.setSessionEnabled('A', { enabled: false })
  assert.equal(gate.isOn(remote.agent('A')), false)
  assert.equal(gate.isOn(remote.agent('B')), true)
  await remote.setMaster('B', { master: false })
  await remote.setMaster('A', { master: true })
  assert.equal(gate.count(), 0)
})
