import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply } from '../index.js'

/** 假 ctx：记录每个钩子，能手动触发；提供 get() 返回我们喂的服务 */
function fakeCtx(services = {}) {
  const handlers = new Map()
  const warns = []
  return {
    handlers,
    warns,
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, [])
      handlers.get(event).push(fn)
    },
    get(name) {
      return services[name]
    },
    logger: { warn: (m) => warns.push(m), info: () => {} },
    async fire(event, payload, nextImpl = () => {}) {
      const list = handlers.get(event) ?? []
      // 从后往前包：模拟 waterfall；cordis 会把 payload 拆成若干参数再带一个 next
      const argsOf = (p) => (Array.isArray(p) ? p : [p])
      let next = nextImpl
      for (let i = list.length - 1; i >= 0; i--) {
        const fn = list[i]
        const inner = next
        next = () => fn(...argsOf(payload), inner)
      }
      return next()
    },
  }
}

/** 假 agent：只需要 session.id 与 session 形状 */
function fakeAgent() {
  const nodes = Array.from({ length: 12 }, (_, i) => i + 1)
  const session = {
    id: 'sess-test',
    surface: { nodes },
    eventAt: () => ({ type: 'assistant/message' }),
  }
  return { session }
}

/** 假窗口取 2 万：保留预算 30% = 6000 token，假历史 1.2 万才压得动 */
function makeServices({ percentUsed, window = 20000, onCompact } = {}) {
  const nodes = Array.from({ length: 12 }, (_, i) => ({ seq: i + 1, tokens: 1000 }))
  return {
    compaction: {
      toolPairingBalancedBefore: () => true,
      async compactRegion(start, end) {
        onCompact?.({ start, end })
        return { shadowedSeqs: [start, end], shadowedTokenCount: 12345 }
      },
    },
    // dsh 真实的 contextPressure 投影字段：没有 percentUsed，自己算
    sessionProjections: {
      stateOf: () => ({
        surfaceTokens: Math.round(window * 0.5),
        pressureTokens: Math.round((window * percentUsed) / 100),
        contextWindow: window,
      }),
    },
    tokenMeter: { measure: () => ({ nodes }) },
  }
}

test('保守档 74% 不压，76% 才压', async () => {
  for (const [percent, shouldCompact] of [[74, false], [76, true]]) {
    let called = null
    const services = makeServices({ percentUsed: percent, onCompact: (r) => { called = r } })
    const ctx = fakeCtx(services)
    apply(ctx, { gear: 'conservative', ledgerFile: join(mkdtempSync(join(tmpdir(), 'ct-')), 'ledger.json') })
    const agent = fakeAgent()
    await ctx.fire('agent/status', { status: 'idle', agent })
    await ctx.fire('agent/pre-step', { agent, signal: undefined })
    assert.equal(called !== null, shouldCompact, `${percent}% 时压=${shouldCompact}`)
  }
})

test('激进档 61% 就压', async () => {
  let called = false
  const ctx = fakeCtx(makeServices({ percentUsed: 61, onCompact: () => { called = true } }))
  apply(ctx, { gear: 'aggressive', ledgerFile: join(mkdtempSync(join(tmpdir(), 'ct-')), 'ledger.json') })
  const agent = fakeAgent()
  await ctx.fire('agent/status', { status: 'idle', agent })
  await ctx.fire('agent/pre-step', { agent, signal: undefined })
  assert.equal(called, true)
})

test('没有安全点不压（否则每一步都试）', async () => {
  let called = false
  const ctx = fakeCtx(makeServices({ percentUsed: 95, onCompact: () => { called = true } }))
  apply(ctx, { ledgerFile: join(mkdtempSync(join(tmpdir(), 'ct-')), 'ledger.json') })
  await ctx.fire('agent/pre-step', { agent: fakeAgent(), signal: undefined })
  assert.equal(called, false)
})

test('安全点只消费一次：连着两步只压一次', async () => {
  let count = 0
  const ctx = fakeCtx(makeServices({ percentUsed: 95, onCompact: () => { count++ } }))
  apply(ctx, { ledgerFile: join(mkdtempSync(join(tmpdir(), 'ct-')), 'ledger.json') })
  const agent = fakeAgent()
  await ctx.fire('agent/status', { status: 'idle', agent })
  await ctx.fire('agent/pre-step', { agent, signal: undefined })
  await ctx.fire('agent/pre-step', { agent, signal: undefined })
  assert.equal(count, 1)
})

test('todo 干完一件也算安全点', async () => {
  let called = false
  const ctx = fakeCtx(makeServices({ percentUsed: 90, onCompact: () => { called = true } }))
  apply(ctx, { ledgerFile: join(mkdtempSync(join(tmpdir(), 'ct-')), 'ledger.json') })
  const agent = fakeAgent()
  await ctx.fire('tools/post-execute', [{
    name: 'todo_write',
    agent,
    arguments: { todos: [{ content: 'a', status: 'pending' }, { content: 'b', status: 'completed' }] },
  }, {}])
  await ctx.fire('agent/pre-step', { agent, signal: undefined })
  assert.equal(called, true)
})

test('压缩后清单落盘：含未完成项与改动文件', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ct-'))
  const ledgerFile = join(dir, 'ledger.json')
  const ctx = fakeCtx(makeServices({ percentUsed: 90 }))
  apply(ctx, { ledgerFile })
  const agent = fakeAgent()
  await ctx.fire('tools/post-execute', [{
    name: 'todo_write',
    agent,
    arguments: { todos: [{ content: '写插件', status: 'completed' }, { content: '写测试', status: 'pending' }] },
  }, {}])
  await ctx.fire('tools/post-execute', [{ name: 'write', agent, arguments: { file_path: 'C:\\w\\index.js' } }, {}])
  await ctx.fire('agent/status', { status: 'idle', agent })
  await ctx.fire('agent/pre-step', { agent, signal: undefined })
  const ledger = JSON.parse(readFileSync(ledgerFile, 'utf8'))
  assert.deepEqual(ledger.pending, ['写测试'])
  assert.deepEqual(ledger.files, ['C:\\w\\index.js'])
  assert.equal(ledger.sessionId, 'sess-test')
  assert.equal(ledger.compactions.length, 1)
  assert.equal(ledger.compactions[0].tokens, 12345)
})

test('系统提示里加了摘要指导段，且不重复堆积', async () => {
  const ctx = fakeCtx(makeServices({ percentUsed: 10 }))
  apply(ctx, { ledgerFile: join(mkdtempSync(join(tmpdir(), 'ct-')), 'ledger.json') })
  const assembly = { sections: [{ name: 'persona', text: '我是测试' }], contexts: [] }
  const one = await ctx.fire('system-prompt/assemble', [assembly, {}], () => assembly)
  assert.equal(one.sections.length, 2)
  const two = await ctx.fire('system-prompt/assemble', [one, {}], () => one)
  const names = two.sections.map((s) => s.name)
  assert.equal(names.filter((n) => n === 'compaction-tailor: 摘要指导').length, 1)
  assert.ok(two.sections.find((s) => s.name === 'persona'), '原有段不能丢')
})

test('清单为空时不加清单段', async () => {
  const ctx = fakeCtx(makeServices({ percentUsed: 10 }))
  apply(ctx, { ledgerFile: join(mkdtempSync(join(tmpdir(), 'ct-')), 'ledger.json') })
  const assembly = { sections: [], contexts: [] }
  const out = await ctx.fire('system-prompt/assemble', [assembly, {}], () => assembly)
  assert.equal(out.sections.length, 1, '只有摘要指导段')
})

test('没有 compaction 服务时安静跳过', async () => {
  const ctx = fakeCtx({ sessionProjections: { stateOf: () => ({ available: true, percentUsed: 99, contextWindow: 256000 }) } })
  apply(ctx, { ledgerFile: join(mkdtempSync(join(tmpdir(), 'ct-')), 'ledger.json') })
  const agent = fakeAgent()
  await ctx.fire('agent/status', { status: 'idle', agent })
  await ctx.fire('agent/pre-step', { agent, signal: undefined })
  assert.ok(ctx.warns.every((w) => !w.includes('抛')), '不应抛异常')
})

test('enabled=false 时完全不压', async () => {
  let called = false
  const ctx = fakeCtx(makeServices({ percentUsed: 99, onCompact: () => { called = true } }))
  apply(ctx, { enabled: false, ledgerFile: join(mkdtempSync(join(tmpdir(), 'ct-')), 'ledger.json') })
  const agent = fakeAgent()
  await ctx.fire('agent/status', { status: 'idle', agent })
  await ctx.fire('agent/pre-step', { agent, signal: undefined })
  assert.equal(called, false)
})
