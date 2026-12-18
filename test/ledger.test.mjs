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
  const log = [
    '## [2026-12-06] rule | 触发词：五类问法先跑命令',
    '',
    '- 细节',
    '## [2026-12-06] fix | 轮数回来：performanceUsage 改 detailed',
    '## [2026-12-06] mistake | 没查就下结论',
    '## [2026-12-06] note | 这条不算判据',
    '## [2026-12-05] rule | 昨天的，不该抓',
    '## [2026-12-06] rule | 触发词：五类问法先跑命令',
    '## [2026-12-06] decision | 容量先不扩',
  ].join('\n')

  const got = rulesFromLog(log, '2026-12-06', 4)
  // 当天 rule/fix/decision 共三条（重复的 rule 只留一条；mistake/note/昨天的不抓）
  assert.equal(got.length, 3)
  assert.equal(got.some(x => x.includes('触发词')), true)
  assert.equal(got.some(x => x.includes('轮数回来')), true)
  assert.equal(got.some(x => x.includes('容量先不扩')), true)
  assert.equal(got.some(x => x.includes('没查就下结论')), false)
  assert.equal(got.some(x => x.includes('这条不算判据')), false)
  assert.equal(got.some(x => x.includes('昨天的')), false)
})

test('ledgerHint：有判据时列出「今天定下的」', () => {
  const hint = ledgerHint({ pending: [], files: [], rules: ['A 规矩', 'B 规矩'], updatedAt: new Date().toISOString() })
  assert.ok(hint.includes('今天定下的'))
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
    files: ['C:\\data\\tester\\x\\index.js'],
    updatedAt: '2026-12-05T09:30:00.000Z',
  })
  assert.ok(text.includes('没干完的'))
  assert.ok(text.includes('写测试'))
  assert.ok(text.includes('跑验证'))
  assert.ok(text.includes('x/index.js'), '应只留末两段路径')
  // 「记于」按本地时区显示，断言不能写死 UTC 小时
  const d = new Date('2026-12-05T09:30:00.000Z')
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
  assert.equal(shortPath('C:\\data\\Documents\\a\\b.md'), 'a/b.md')
  assert.equal(shortPath('/tmp/x.js'), 'tmp/x.js')
  assert.equal(shortPath(''), '')
})
