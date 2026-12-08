import test from 'node:test'
import assert from 'node:assert/strict'

import { selectCompactableRange } from '../lib/select-range.js'
import { resolveGear } from '../lib/gear.js'

test('我们的保留比(0.30)比官方(0.16)压得少：保留段更长', () => {
  const nodes = Array.from({ length: 20 }, (_, i) => i + 1)
  const session = { surface: { nodes }, eventAt: () => ({ type: 'assistant/message' }) }
  // 每个节点 1 万 token：总共 20 万，才压得动 16%/30% 两档预算
  const priced = nodes.map((seq) => ({ seq, tokens: 10000 }))
  const window = 100000

  const official = selectCompactableRange(session, () => true, {
    nodes: priced,
    retainTokens: Math.floor(window * 0.16),
  })
  const ours = selectCompactableRange(session, () => true, {
    nodes: priced,
    retainTokens: Math.floor(window * resolveGear({}).retainRatio),
  })

  const officialCompacted = official.end - official.start
  const oursCompacted = ours.end - ours.start
  assert.ok(oursCompacted < officialCompacted,
    `我们应压更少：ours=${oursCompacted} official=${officialCompacted}`)
  // 保留得越多，保留起点越靠前（seq 更小）
  assert.ok(ours.keptFrom < official.keptFrom,
    `我们的保留起点应更早：ours=${ours.keptFrom} official=${official.keptFrom}`)
})

test('两档的保留比一致（换档只改触发时机，不改保留量）', () => {
  assert.equal(resolveGear({ gear: 'conservative' }).retainRatio, resolveGear({ gear: 'aggressive' }).retainRatio)
})
