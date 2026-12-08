import test from 'node:test'
import assert from 'node:assert/strict'

import { retainTokensFor, selectCompactableRange } from '../lib/select-range.js'

/** 造一个够像的 session：surface.nodes 是 seq 数组，eventAt 查事件 */
function fakeSession(eventTypes, nodeCount = 10) {
  const nodes = Array.from({ length: nodeCount }, (_, i) => i + 1)
  return {
    surface: { nodes },
    eventAt: (seq) => ({ type: eventTypes[seq] ?? 'assistant/message' }),
  }
}

const balanced = () => true
const neverBalanced = () => false

test('太短的历史不压（只剩一个节点）', () => {
  const s = fakeSession({}, 1)
  assert.equal(selectCompactableRange(s, balanced), null)
})

test('系统提示在头时跳过它，且永不压最后一个节点', () => {
  const s = fakeSession({ 1: 'system/message' }, 5)
  const r = selectCompactableRange(s, balanced)
  assert.equal(r.start, 2, '起点跳过 system')
  assert.equal(r.end, 4, '终点是倒数第二个，最后节点原文保留')
  assert.equal(r.keptFrom, 5)
})

test('没有系统头时从第一个节点起', () => {
  const r = selectCompactableRange(fakeSession({}, 4), balanced)
  assert.equal(r.start, 1)
  assert.equal(r.end, 3)
})

test('切点不配对就往回退', () => {
  const s = fakeSession({ 1: 'system/message' }, 6)
  // 只允许切在 4 之前（即 4、5 不配对）
  const picky = (_s, seq) => seq < 4
  const r = selectCompactableRange(s, picky)
  // firstIdx=1（节点 2 起），回退到节点 3（索引 2），end 是它前一个 = 节点 2
  assert.equal(r.keptFrom, 3, '应保到节点 3')
  assert.equal(r.end, 2, '压缩区间到节点 2 为止')
})

test('永远不配对时返回 null', () => {
  assert.equal(selectCompactableRange(fakeSession({}, 6), neverBalanced), null)
})

test('给了保留预算：尾部攒够了就停', () => {
  const s = fakeSession({}, 10)
  const nodes = s.surface.nodes.map((seq, i) => ({ seq, tokens: 100 }))
  const r = selectCompactableRange(s, balanced, { nodes, retainTokens: 300 })
  assert.equal(r.keptFrom, 8, '留最后 3 个节点（300 token）')
  assert.equal(r.end, 7)
})

test('保留预算没定价可用时退回“只留最后一个”的老行为', () => {
  const s = fakeSession({}, 10)
  const r = selectCompactableRange(s, balanced, { retainTokens: 500 })
  assert.equal(r.keptFrom, 10)
  assert.equal(r.end, 9)
})

test('整段历史都在保留预算内：不压', () => {
  const s = fakeSession({}, 4)
  const nodes = s.surface.nodes.map((seq) => ({ seq, tokens: 1000 }))
  assert.equal(selectCompactableRange(s, balanced, { nodes, retainTokens: 999999 }), null)
})

test('定价与服务端节点对不上时不信定价', () => {
  const s = fakeSession({}, 6)
  const nodes = s.surface.nodes.map((seq) => ({ seq: seq + 100, tokens: 10 }))
  const r = selectCompactableRange(s, balanced, { nodes, retainTokens: 100 })
  assert.equal(r.keptFrom, 6, '对不上就退回只留最后一个')
})

test('retainTokensFor 换算', () => {
  assert.equal(retainTokensFor(256000, 0.3), 76800)
  assert.equal(retainTokensFor(0, 0.3), 0)
  assert.equal(retainTokensFor(256000, 0), 0)
  assert.equal(retainTokensFor(undefined, 0.3), 0)
})
