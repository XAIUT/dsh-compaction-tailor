import test from 'node:test'
import assert from 'node:assert/strict'

import { buildLedger, ledgerHint, pushFile, rulesFromLog, shortPath, touchedPath } from '../lib/ledger.js'

test('touchedPath 只认 write/edit，并且认得 JSON 字符串参数', () => {
  assert.equal(touchedPath('write', { file_path: 'C:\\a\\b.txt' }), 'C:\\a\\b.txt')
  assert.equal(touchedPath('edit', '{"file_path":"/x/y/z.ts"}'), '/x/y/z.ts')
  assert.equal(touchedPath('run', { file_path: 'nope' }), null)
  assert.equal(touchedPath('write', { file_path: '   ' }), null)
  assert.equal(touchedPath('write', 'broken json'), null)
})

test('pushFile：去重、最近的在前、限量', () => {
  let files = []
  files = pushFile(files, 'a')
  files = pushFile(files, 'b')
  files = pushFile(files, 'a')
  assert.deepEqual(files, ['a', 'b'])
  for (let i = 0; i < 20; i++) files = pushFile(files, 'f' + i)
  assert.equal(files.length, 12)
  assert.equal(files[0], 'f19')
})

test('buildLedger 有版本号与时间，限量', () => {
  const l = buildLedger({ sessionId: 's1', pending: ['p1', 'p2'], files: ['a'], compactions: [{ at: 1 }] })
  assert.equal(l.version, 2)
  assert.equal(l.sessionId, 's1')
  assert.deepEqual(l.pending, ['p1', 'p2'])
  assert.ok(typeof l.updatedAt === 'string' && l.updatedAt.includes('T'))
  assert.deepEqual(l.rules, [])
  const many = buildLedger({ pending: new Array(50).fill('x'), files: new Array(50).fill('y') })
  assert.equal(many.pending.length, 12)
  assert.equal(many.files.length, 12)
})

test('rulesFromLog：只抓当天、只认 rule/decision/fix、去重、限量', () => {
  // 编造的样本：日期与内容都是假的，只为覆盖「当天/跨天/去重/限量/类型过滤」
  const log = [
    '## [2000-01-01] rule | alpha rule',
    '',
    '- filler line',
    '## [2000-01-01] fix | beta fix',
    '## [2000-01-01] mistake | gamma mistake',
    '## [2000-01-01] note | delta note',
    '## [1999-12-31] rule | epsilon yesterday',
    '## [2000-01-01] rule | alpha rule',
    '## [2000-01-01] decision | zeta decision',
  ].join('\n')

  const got = rulesFromLog(log, '2000-01-01', 4)
  // 当天 rule/fix/decision 共三条（重复的 rule 只留一条；mistake/note/昨天的不抓）
  assert.equal(got.length, 3)
  assert.equal(got.some(x => x.includes('alpha')), true)
  assert.equal(got.some(x => x.includes('beta')), true)
  assert.equal(got.some(x => x.includes('zeta')), true)
  assert.equal(got.some(x => x.includes('gamma')), false)
  assert.equal(got.some(x => x.includes('delta')), false)
  assert.equal(got.some(x => x.includes('epsilon')), false)
})

test('ledgerHint：有判据时列出「今天新定的」', () => {
  const hint = ledgerHint({ pending: [], files: [], rules: ['A 规矩', 'B 规矩'], updatedAt: new Date().toISOString() })
  assert.ok(hint.includes('今天新定的'))
  assert.ok(hint.includes('· A 规矩'))
  assert.ok(hint.includes('· B 规矩'))
})

test('ledgerHint：空清单不占位', () => {
  assert.equal(ledgerHint({ pending: [], files: [] }), '')
  assert.equal(ledgerHint(null), '')
  assert.equal(ledgerHint(undefined), '')
})

test('ledgerHint：有内容时列出未完成与改动文件', () => {
  const text = ledgerHint({
    pending: ['写测试', '跑验证'],
    files: ['C:\\work\\x\\index.js'],
    updatedAt: '2000-01-01T00:00:00.000Z',
  })
  assert.ok(text.includes('没干完的'))
  assert.ok(text.includes('写测试'))
  assert.ok(text.includes('跑验证'))
  assert.ok(text.includes('x/index.js'), '应只留末两段路径')
  // 「记于」按本地时区显示，断言不能写死 UTC 小时
  const d = new Date('2000-01-01T00:00:00.000Z')
  const pad = (n) => String(n).padStart(2, '0')
  const want = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
    + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes())
  assert.ok(text.includes(want), '本地时间应为 ' + want)
})

test('ledgerHint 限量：不会把整份清单塞进提示', () => {
  const text = ledgerHint({
    pending: new Array(30).fill('任务'),
    files: new Array(30).fill('C:\\a\\b\\c.txt'),
  }, { maxPending: 3, maxFiles: 2 })
  assert.equal((text.match(/任务/g) || []).length, 3)
})

test('shortPath 留末两段', () => {
  assert.equal(shortPath('C:\\work\\a\\b.md'), 'a/b.md')
  assert.equal(shortPath('/tmp/x.js'), 'tmp/x.js')
  assert.equal(shortPath(''), '')
})
