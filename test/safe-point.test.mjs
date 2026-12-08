import test from 'node:test'
import assert from 'node:assert/strict'

import { completedCount, finishedStep, summarizeTodos } from '../lib/safe-point.js'

test('completedCount 数得清（对象与 JSON 字符串都给）', () => {
  const args = { todos: [{ content: 'a', status: 'completed' }, { content: 'b', status: 'pending' }] }
  assert.equal(completedCount(args), 1)
  assert.equal(completedCount({ todos: [] }), 0)
})

test('completedCount 脏输入返回 0', () => {
  assert.equal(completedCount(null), 0)
  assert.equal(completedCount('乱码'), 0)
  assert.equal(completedCount({ todos: 'nope' }), 0)
  assert.equal(completedCount({ todos: [null, 3, { status: 'completed' }] }), 1)
})

test('完成数上升才算干完一件；下降只重置基线', () => {
  assert.equal(finishedStep(undefined, 1), true)
  assert.equal(finishedStep(1, 2), true)
  assert.equal(finishedStep(2, 2), false)
  assert.equal(finishedStep(2, 0), false)
})

test('summarizeTodos 分出未完成项', () => {
  const r = summarizeTodos([
    { content: '写设计', status: 'completed' },
    { content: '写测试', status: 'pending' },
    { content: '', status: 'pending' },
    { content: '跑验证', status: 'in_progress' },
  ])
  assert.equal(r.total, 3)
  assert.equal(r.done, 1)
  assert.deepEqual(r.pending, ['写测试', '跑验证'])
})

test('summarizeTodos 脏输入不炸', () => {
  assert.deepEqual(summarizeTodos(null), { total: 0, done: 0, pending: [] })
  assert.deepEqual(summarizeTodos([null, undefined, 1]), { total: 0, done: 0, pending: [] })
})
