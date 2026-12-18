/**
 * 清单（ledger）：压缩会省掉细节，清单负责把“还没干完的事”留在外面。
 *
 * 三样东西进清单：
 *   1. 未完成的 todo（来自最近一次 todo_write 的 arguments）
 *   2. 这次会话里改过的文件（来自 write/edit 工具的路径）
 *   3. 压缩历史（第几次、什么时候、压掉多少 token）
 *
 * 纯函数在这里；读写文件在 index.js（它才拿得到路径与时机）。
 */

const MAX_FILES = 12
const MAX_PENDING = 12
const MAX_RULES = 8

/**
 * 从工具调用参数里抠出被改动的路径
 * @param {string} name 工具名
 * @param {unknown} args 工具参数（可能是对象或 JSON 字符串）
 * @returns {string | null}
 */
export function touchedPath(name, args) {
  if (name !== 'write' && name !== 'edit') return null
  const a = typeof args === 'string' ? safeParse(args) : args
  if (a === null || typeof a !== 'object') return null
  const p = /** @type {any} */ (a).file_path ?? /** @type {any} */ (a).path
  return typeof p === 'string' && p.trim() ? p.trim() : null
}

/** @param {string} s */
function safeParse(s) {
  try { return JSON.parse(s) } catch { return null }
}

/**
 * 维护“改过的文件”列表（最近的在前，去重，限量）
 * @param {string[]} prev
 * @param {string} path
 */
export function pushFile(prev, path) {
  const list = Array.isArray(prev) ? prev.filter(p => p !== path) : []
  list.unshift(path)
  return list.slice(0, MAX_FILES)
}

/**
 * 生成清单对象（写文件用）
 * @param {{ sessionId?: string, pending?: string[], files?: string[], compactions?: { at: number, turn?: number|null, tokens?: number }[] }} input
 */
export function buildLedger(input) {
  const pending = Array.isArray(input?.pending) ? input.pending.slice(0, MAX_PENDING) : []
  const files = Array.isArray(input?.files) ? input.files.slice(0, MAX_FILES) : []
  const rules = Array.isArray(input?.rules) ? input.rules.slice(0, MAX_RULES) : []
  const compactions = Array.isArray(input?.compactions) ? input.compactions.slice(-10) : []
  return {
    version: 2,
    updatedAt: new Date().toISOString(),
    sessionId: input?.sessionId ?? '',
    pending,
    files,
    rules,
    compactions,
  }
}

/**
 * 从 log.md 里抠出“今天定的判据”——rule / decision / fix 三类条目的标题。
 * 为什么从这里取：压缩最怕丢的是“刚商量好的规矩”，而它一定会先写进 log。
 * @param {string} logText log.md 全文
 * @param {string} today 'YYYY-MM-DD'
 * @param {number} [max]
 */
export function rulesFromLog(logText, today, max = 6) {
  if (typeof logText !== 'string' || !logText) return []
  const out = []
  const seen = new Set()
  const re = /^##\s*\[(\d{4}-\d{2}-\d{2})\]\s*(rule|decision|fix)\s*\|\s*(.+)$/gm
  let m
  while ((m = re.exec(logText)) !== null) {
    if (m[1] !== today) continue
    const title = squeeze(m[3]).replace(/（[^）]*）/g, '').split('：')[0].slice(0, 40)
    if (!title || seen.has(title)) continue
    seen.add(title)
    out.push(title)
  }
  // 新的在后：倒过来取最近的 max 条，再正序返回
  return out.slice(-max)
}

/** 压掉多余空白 */
function squeeze(s) {
  return String(s || '').replace(/\s+/g, ' ').trim()
}

/**
 * 把清单压成一段给系统提示用的文字（空清单返回空串，不占位）
 * @param {{ pending?: string[], files?: string[], updatedAt?: string }} ledger
 * @param {{ maxPending?: number, maxFiles?: number }} [opts]
 */
export function ledgerHint(ledger, opts = {}) {
  if (ledger === null || typeof ledger !== 'object') return ''
  const maxPending = opts.maxPending ?? 8
  const maxFiles = opts.maxFiles ?? 6
  const pending = Array.isArray(ledger.pending) ? ledger.pending.slice(0, maxPending) : []
  const files = Array.isArray(ledger.files) ? ledger.files.slice(0, maxFiles) : []
  const rules = Array.isArray(ledger.rules) ? ledger.rules.slice(0, opts.maxRules ?? 4) : []
  const compactions = Array.isArray(ledger.compactions) ? ledger.compactions : []
  if (pending.length === 0 && files.length === 0 && rules.length === 0 && compactions.length === 0) return ''

  const lines = ['【补记｜上一段压掉了，这些是我从自己本子上捞回来的】']
  // 2026-12-13 17:55：借 MemGPT 的 memory pressure warning。
  // 它在驱逐前先喊一声「快满了，现在保存还来得及」；我们原来是直接删。
  // 这里在跨过预警线时顶一条在最上面。
  // 2026-12-15：原来 15 分钟就过期，一拖就看不见了（那天在 68% 上又玩了十几分钟）。
  // memPressure 在掉回 60% 以下时会被清掉，所以有它就说明还在线上，一直顶到清掉为止。
  const pressure = ledger.memPressure
  if (pressure && typeof pressure.at === 'number') {
    const pct = typeof pressure.pct === 'number' ? pressure.pct.toFixed(1) : '?'
    lines.push('【快满了】现在 ' + pct + '%，再撑就要压了。先停手：把要紧的写进文件，跟用户说一声，别再开新活——压完只剩摘要。')
  }
  if (compactions.length) {
    // 最近一次压缩：什么时候、砍掉多少 —— 让 agent 每步都能自己看见，不用去翻账本
    const last = compactions[compactions.length - 1]
    const when = typeof last?.at === 'number' ? localStamp(new Date(last.at)) : ''
    const tokens = typeof last?.tokens === 'number' ? last.tokens : 0
    const wan = tokens > 0 ? (tokens / 10000).toFixed(1) + ' 万 token' : '量未知'
    // 2026-12-15：compactions 只留最近 10 条，直接拿 length 当「第几次」会永远卡在 10。
    const total = typeof ledger.compactionTotal === 'number' && ledger.compactionTotal > compactions.length
      ? ledger.compactionTotal
      : compactions.length
    lines.push('上一回压是 ' + (when || '时间未知') + '，砍掉 ' + wan + '（第 ' + total + ' 次）')
  }
  if (typeof ledger.human === 'string' && ledger.human.trim()) {
    // 2026-12-12：官方摘要改不了格式，我们自己补一份中文的，顶在补记里
    const rows = ledger.human.trim().split(/\r?\n/).map((x) => x.trim()).filter(Boolean)
    lines.push('我自己重写的版本：')
    for (const r of rows.slice(0, 16)) lines.push('  ' + r)
  }
  if (pending.length) {
    lines.push('还没干完的：')
    for (const p of pending) lines.push('  - ' + p)
  }
  if (typeof ledger.quote === 'string' && ledger.quote.trim()) {
    // 2026-12-11：补记里带一句他的原话——只列文件等于把人抽掉
    lines.push('他上回说：「' + ledger.quote.trim().slice(0, 60) + '」')
  }
  if (typeof ledger.mine === 'string' && ledger.mine.trim()) {
    // 2026-12-12：也带我最后说的一句——一问一答，语气才留得住
    lines.push('我上回说：「' + ledger.mine.trim().slice(0, 60) + '」')
  }
  if (files.length) {
    lines.push('这几步动过：' + files.map(f => shortPath(f)).join('、'))
  }
  if (rules.length) {
    lines.push('今天定下的：')
    for (const r of rules) lines.push('  · ' + r)
  }
  if (typeof ledger.updatedAt === 'string' && ledger.updatedAt) {
    const u = new Date(ledger.updatedAt)
    lines.push('（记于 ' + (isNaN(u.getTime()) ? ledger.updatedAt : localStamp(u)) + '）')
  }
  return lines.join('\n')
}


/** 本地时间 YYYY-MM-DD HH:MM（toISOString 是 UTC，会差 8 小时） */
function localStamp(d) {
  const pad = (n) => String(n).padStart(2, '0')
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
    + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes())
}

/** 只留末两段的短路径，省 token 又够认得出来 */
export function shortPath(p) {
  if (typeof p !== 'string') return ''
  const parts = p.split(/[\\/]+/).filter(Boolean)
  return parts.slice(-2).join('/')
}
