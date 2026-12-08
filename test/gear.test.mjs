import test from 'node:test'
import assert from 'node:assert/strict'

import { DEFAULT_GEAR, GEARS, clamp01, overRatio, resolveGear } from '../lib/gear.js'

test('默认档是保守 75%', () => {
  const g = resolveGear({})
  assert.equal(g.gear, DEFAULT_GEAR)
  assert.equal(g.ratio, 0.75)
  assert.equal(g.retainRatio, 0.30)
  assert.equal(g.known, true)
})

test('激进档是 60%', () => {
  const g = resolveGear({ gear: 'aggressive' })
  assert.equal(g.ratio, 0.6)
  assert.equal(g.retainRatio, 0.30)
})

test('未知档位：回落保守档，并标记 known=false', () => {
  const g = resolveGear({ gear: 'whatever' })
  assert.equal(g.gear, DEFAULT_GEAR)
  assert.equal(g.ratio, 0.75)
  assert.equal(g.known, false)
})

test('显式 ratio 覆盖档位', () => {
  assert.equal(resolveGear({ gear: 'conservative', ratio: 0.66 }).ratio, 0.66)
})

test('保留比必须小于触发比（否则会无限重试）', () => {
  const g = resolveGear({ ratio: 0.5, retainRatio: 0.9 })
  assert.ok(g.retainRatio < g.ratio, `retain ${g.retainRatio} 应小于 ratio ${g.ratio}`)
  assert.ok(g.retainRatio >= 0.05)
})

test('脏输入不炸', () => {
  assert.equal(resolveGear(null).ratio, 0.75)
  assert.equal(resolveGear(undefined).gear, DEFAULT_GEAR)
  assert.equal(resolveGear({ ratio: 'abc' }).ratio, 0.75)
  assert.equal(resolveGear({ ratio: 5 }).ratio, 0.99)
})

test('clamp01 边界', () => {
  assert.equal(clamp01(0.5, 0.9), 0.5)
  assert.equal(clamp01(0, 0.9), 0.9)
  assert.equal(clamp01(2, 0.9), 0.99)
  assert.equal(clamp01('x', 0.9), 0.9)
})

test('overRatio 只在 available 且够高时成立', () => {
  assert.equal(overRatio({ available: true, percentUsed: 76 }, 0.75), true)
  assert.equal(overRatio({ available: true, percentUsed: 74 }, 0.75), false)
  assert.equal(overRatio({ available: false, percentUsed: 99 }, 0.75), false)
  assert.equal(overRatio({ available: true }, 0.75), false)
  assert.equal(overRatio(null, 0.75), false)
})

test('两档的 ratio 都在 GEARS 里，没有写错的档名', () => {
  for (const key of Object.keys(GEARS)) {
    const g = resolveGear({ gear: key })
    assert.equal(g.gear, key)
    assert.equal(g.known, true)
  }
})
