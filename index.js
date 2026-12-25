// dsh-novel-kit
//
// 独立包：一个包内实现 beat/fade/voice/fanfic/conductor 的能力。
// 本章引擎 + /novel 开关；总开关（master）与项目模式（原创/同人）从 0.2.0 起显式存在。
import { createRequestEvidence } from './lib/host/request-evidence.js'
import { toolDefinitions, cwdOf } from './lib/host/tools.js'
import { createGate } from './lib/host/gate.js'
import { registerNovelCommand } from './lib/host/commands.js'

export const name = 'novel-kit'
export const inject = ['tools', 'commands', 'workingDirectory', 'agents']

export async function apply(ctx) {
  const definitions = toolDefinitions()
  const names = definitions.map(tool => tool.name)
  // DSH 0.3 的 register(tool) 不读第二个参数。按 Agent 限制继承的工具，
  // 保留执行前的独立检查，覆盖模型已拿到工具清单、随后作者关闭的情况。
  const agents = new Map()
  const gate = createGate({ onChange: () => {
    for (const agent of agents.keys()) syncTools(agent)
  } })
  const evidence = createRequestEvidence()
  gate.requestEvidence = evidence
  function syncTools(agent) {
    const remove = agents.get(agent)
    if (gate.isOn(agent)) {
      if (remove) remove()
      agents.set(agent, null)
    } else if (!remove && agent.ctx?.tools?.restrict) {
      agents.set(agent, agent.ctx.tools.restrict({ deny: names }))
    }
  }
  function attach({ agent }) {
    if (agents.has(agent)) return
    agents.set(agent, null)
    syncTools(agent)
  }
  function detach({ agent }) {
    const remove = agents.get(agent)
    evidence.drop(gate.keyOf(agent))
    agents.delete(agent)
    remove?.()
  }

  for (const definition of definitions) {
    const execute = definition.execute
    const guarded = {
      ...definition,
      async execute(args, exec) {
        if (!gate.isOn(exec)) {
          return { ok: false, code: 'novel-disabled', message: '小说能力已关闭：工具已从会话移除，未执行任何操作。' }
        }
        const root = await cwdOf(exec, ctx)
        const queryTrace = {}
        const value = await execute(args, { ...exec, cwd: root, queryTrace })
        // 核对模型请求只需要工具自己的返回文本。观察失败不能让一次成功写入变成报错。
        if (exec.callId && value?.ok && (value.context || value.styleHint || value.view || value.action === 'read')) {
          try {
            evidence.remember({
              id: gate.keyOf(exec), callId: exec.callId, root, name: definition.name,
              args: args ?? {}, value, queryTrace, text: definition.output.render(args, value)[0]?.text,
            })
          } catch { /* 宿主不提供调用标识时不作已带入判断 */ }
        }
        return value
      },
    }
    ctx.effect(() => ctx.tools.register(guarded, { when: (context) => gate.isOn(context) }))
  }

  if (ctx.on) {
    ctx.effect(() => () => {
      for (const agent of agents.keys()) detach({ agent })
    })
    ctx.effect(() => ctx.on('llm/stream', (options, next) => {
      try { evidence.observe(options) } catch { /* 兼容没有标准工具消息的宿主 */ }
      return next()
    }))
    ctx.effect(() => ctx.on('agent/created', attach))
    ctx.effect(() => ctx.on('agent/disposed', detach))
    for (const agent of ctx.get('agents')?.list?.() ?? []) attach({ agent })
  }

  // 命令与工作台共用同一份开关状态。
  ctx.provide?.('novelKitGate', gate)

  const commands = ctx.get?.('commands')
  if (commands?.register) {
    const rootOf = async (invocation) => {
      const workdir = ctx.get?.('workingDirectory')
      if (workdir?.ensure) {
        const agent = invocation?.agent ?? invocation
        return await workdir.ensure(agent)
      }
      return process.cwd()
    }
    ctx.effect(() => registerNovelCommand({ commands, gate, toolCount: definitions.length, rootOf }))
  }
}
