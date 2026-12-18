/**
 * dsh-compaction-tailor —— 为这套环境定制的压缩策略。
 *
 * 三件事，全部走公开接口，不改 dsh 内核、不改官方压缩插件：
 *
 *  1. 换触发时机：官方到阈值才压、且压在哪一步不由人；
 *     这里只在“安全点”压——一轮结束（agent idle）或 todo 刚干完一项。
 *     档位两套：保守 75% / 激进 60%，运行中改配置立刻生效。
 *
 *  2. 压得少一点：保留比例从官方默认 0.16 提到 0.30，最近一段原文留着。
 *
 *  3. 压完记得住：
 *     a) 系统提示里加「摘要指导段」——dsh 的摘要器会把系统提示原样重放，
 *        这一段等于在指挥摘要保留什么；
 *     b) 压缩前把「没干完的事 + 改过的文件」落到磁盘，压缩后装配系统提示时顶回去。
 *
 * 设计取舍：memory\projects\active\compaction-tailor.md
 */

import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'

import { overRatio, resolveGear } from './lib/gear.js'
import { completedCount, finishedStep, summarizeTodos } from './lib/safe-point.js'
import { retainTokensFor, selectCompactableRange } from './lib/select-range.js'
import { buildLedger, ledgerHint, pushFile, rulesFromLog, touchedPath } from './lib/ledger.js'
import { collectChunkText, humanize } from './lib/humanize.js'

export const name = 'compaction-tailor'

/** 摘要指导段的标题（每次装配替换同名段，不重复堆积） */
export const GUIDANCE_SECTION = 'compaction-tailor: 摘要指导'
export const LEDGER_SECTION = 'compaction-tailor: 未完成清单'

/** 摘要器会重放系统提示，这段就是在告诉它“压的时候别丢什么” */
export const DEFAULT_GUIDANCE =
  '如果这段对话被要求总结，请务必保留：'
  + '(1) 当前任务状态与未完成事项（含 todo 状态）；'
  + '(2) 正在改的确切文件路径与行号；'
  + '(3) 用户明确的决定与原话纠正；'
  + '(4) 尚未验证的假设与没解决的报错。'
  + '可以丢弃能重新读回来的大段内容（日志、文件全文、搜索结果）。'

const require_ = createRequire(import.meta.url)

/**
 * @param {any} ctx cordis 上下文
 * @param {any} config 插件配置
 */
/** 摘要落盘目录（2026-12-08 加）：每次压缩的摘要存一份，便于事后对照 */
export const SUMMARY_DIR = join(homedir(), '.dsh', 'compaction-summaries')

/**
 * 把一次压缩的摘要写到磁盘。
 * 写不成也不抛——落盘是附加价值，不能影响压缩本身。
 * @param {{compactionId?: string, summary?: Array<{type?: string, text?: string}>}} payload
 * @param {string} [dir] 测试时可指定目录
 * @returns {string|null} 写出的文件路径，失败返回 null
 */
export function archiveSummary(payload, dir) {
  try {
    const parts = Array.isArray(payload?.summary) ? payload.summary : []
    const text = parts.map((x) => (x && typeof x.text === 'string' ? x.text : '')).join('\n')
    if (!text.trim()) return null
    const target = dir || SUMMARY_DIR
    mkdirSync(target, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const id = String(payload?.compactionId || 'unknown').slice(0, 8)
    const file = join(target, stamp + '-' + id + '.md')
    const head = '# 压缩摘要 ' + new Date().toISOString() + '\n\n> 这是压缩器当次写下的摘要原文，用于事后对照“压掉了什么”。\n\n'
    writeFileSync(file, head + text, 'utf8')
    return file
  } catch {
    return null
  }
}

// 2026-12-13 01:00：原来声明在 apply() 里，但 persist() 是模块级函数，
// 引用它必然 ReferenceError（debug 里刷了一晚 "lastAppendedCompactionAt is not defined"）。
// 挪到模块作用域，两个函数才看得到同一个变量。
let lastAppendedCompactionAt = 0 // 2026-12-10：jsonl 去重

export function apply(ctx, config = {}) {
  const cfg = () => (config !== null && typeof config === 'object' ? config : {})
  const warn = (msg) => {
    try { ctx.logger?.warn?.('[compaction-tailor] ' + msg) } catch { /* 记日志失败也不影响会话 */ }
  }

const ledgerPath = () => {
    const c = cfg()
    return typeof c.ledgerFile === 'string' && c.ledgerFile.trim()
      ? c.ledgerFile.trim()
      : join(homedir(), '.dsh', 'compaction-ledger.json')
  }

  // 启动标记：能写出来就说明 apply() 真的跑了
  try {
    appendFileSync(ledgerPath() + '.debug', new Date().toISOString() + ' boot apply pid=' + String(process.pid) + '\n')
  } catch { /* 诊断失败不影响加载 */ }

  // 2026-12-09：原来是裸布尔，多个 agent 时会被别的会话抢先消费。
  // 改成带时限的单槽：只认 5 秒内的安全点，过期就丢。
  let globalSafeAt = 0

  /** @type {WeakMap<any, { safe: boolean, completed?: number, pending: string[], files: string[], compactions: any[] }>} */
  const states = new WeakMap()
  const stateOf = (agent) => {
    let s = states.get(agent)
    if (!s) {
      s = { safe: false, completed: undefined, pending: [], files: [], compactions: [] }
      states.set(agent, s)
    }
    return s
  }

  // 2026-12-13 17:20：事实是——`compaction/summary` 的事件载荷里**没有 agent 字段**
  //（类型声明：compactionId / summary / shadowedRange / shadowedSeqs / shadowedTokenCount / provider / model / usage）。
  // 而 humanize 要靠 agent 拿目标模型和 sessionId，所以原来那句 `if (... && agent)` 永远不成立，
  // 这就是账本里 `human` 一直是空的原因。现在改成两步：事件里只把官方摘要存下来，等下一个
  // pre-step（那里一定有 agent）再补写。
  let pendingHuman = null

  ctx.on('compaction/summary', async (payload, next) => {
    try {
      const rawSummary = payload?.summary
      const parts = Array.isArray(rawSummary) ? rawSummary : []
      const official = typeof rawSummary === 'string'
        ? rawSummary.trim()
        : parts.map((x) => (x && typeof x.text === 'string' ? x.text : '')).join('\n').trim()
      const agent = payload?.agent
      if (cfg().debug === true) {
        dbg(ledgerPath(), 'compaction-summary fired len=' + official.length +
          ' agent=' + (agent ? 1 : 0) +
          ' keys=' + Object.keys(payload || {}).join(','))
      }
      if (official && cfg().humanize !== false) {
        if (agent) {
          const q = stateOf(agent)
          // 不 await：这一次模型调用不能拖住压缩本身，写成了就进账本
          humanize(ctx, agent, { official, quote: q.lastQuote, mine: q.lastMine })
            .then((text) => {
              if (!text) return
              const st = stateOf(agent)
              st.human = text.slice(0, 2400)
              st.humanAt = Date.now()
              try { persist(ledgerPath(), agent, st, warn, rulesOfToday(cfg())) } catch { /* 落盘失败不影响 */ }
            })
            .catch(() => { /* 写不成就是没有这一段 */ })
        } else {
          // 没有 agent：先攒着，下一步补。10 分钟没等到 agent 就作废。
          pendingHuman = { official, at: Date.now() }
          if (cfg().debug === true) dbg(ledgerPath(), 'humanize-deferred len=' + official.length)
        }
      }
    } catch (error) {
      warn('人味摘要失败: ' + msgOf(error))
    }
    return next()
  })

  // ---- 0.5 抓「我最后说的」（2026-12-13 01:20 定稿）
  // 事实（从框架 asar 里抠出来的类型声明）：agent/assistant-stream 发三种帧——
  //   { type:'start' } | { type:'chunk', chunk } | { type:'end', outcome }
  // 我回话时文本按 chunk 一帧帧出来，最后 end 定稿。所以：chunk 累加，end 收成 lastMine。
  // 之前的写法（直接读 payload.text / message）全落空，因为帧里根本没有这些字段。
  const streamBuf = { attemptId: '', text: '' }
  // 框架的 StreamChunk 类型（从 asar 抠出来的原文）：
  //   { type:'text-delta', index, text } | { type:'reasoning-delta', index, text } | tool-call-delta | usage | finish | block-start | block-end
  // 关键：**reasoning-delta 也带 text**，不过滤就会把思考过程当成我说的话（上一版抓出半截英文就是这个原因）。
  const chunkText = (chunk) => {
    if (!chunk) return ''
    if (typeof chunk === 'string') return chunk
    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') return chunk.text
    if (chunk.type === 'block-end' && Array.isArray(chunk.block?.content)) {
      return chunk.block.content.map((c) => (c && typeof c.text === 'string' ? c.text : '')).join('')
    }
    return ''
  }

  ctx.on('agent/assistant-stream', (payload) => {
    try {
      const frame = payload?.frame
      const agent = payload?.agent
      if (!frame || !agent) return
      const st = stateOf(agent)
      if (frame.type === 'chunk') {
        if (streamBuf.attemptId !== frame.attemptId) {
          streamBuf.attemptId = frame.attemptId
          streamBuf.text = ''
        }
        streamBuf.text += chunkText(frame.chunk)
        return
      }
      if (frame.type === 'end') {
        // 只认 committed（真写进会话的那条），abandoned 是被丢弃的尝试
        const kind = frame.outcome?.kind
        if (kind && kind !== 'committed') { streamBuf.text = ''; return }
        const txt = String(streamBuf.text || '').trim()
        streamBuf.text = ''
        if (txt.length >= 8) {
          st.lastMine = txt.slice(0, 1200)
          if (cfg().debug === true && !st.mineLogged) {
            st.mineLogged = true
            dbg(ledgerPath(), 'mine-ok len=' + st.lastMine.length + ' head=' + st.lastMine.slice(0, 24))
          }
        } else if (cfg().debug === true && !st.mineMissLogged) {
          st.mineMissLogged = true
          dbg(ledgerPath(), 'mine-miss-frame end-len=' + txt.length)
        }
      }
    } catch { /* 抓不到不影响主流程 */ }
  })

  // ---- 1. 记账：todo 状态与改动过的文件 ---------------------------------
  ctx.on('tools/post-execute', async (exec, result, next) => {
    try {
      const agent = exec?.agent
      if (agent) {
        const s = stateOf(agent)
        if (exec.name === 'todo_write') {
          const done = completedCount(exec.arguments)
          if (finishedStep(s.completed, done)) s.safe = true
          s.completed = done
          const args = typeof exec.arguments === 'string' ? safeJson(exec.arguments) : exec.arguments
          if (Array.isArray(args?.todos)) s.pending = summarizeTodos(args.todos).pending
        }
        const path = touchedPath(exec.name, exec.arguments)
        if (path) s.files = pushFile(s.files, path)
      }
    } catch (error) {
      warn('记账失败: ' + msgOf(error))
    }
    return next()
  })

  // ---- 2. 安全点：一轮结束 -----------------------------------------------
  ctx.on('agent/status', async (payload, next) => {
    try {
      const agent = payload?.agent
      const status = payload?.status
      if (cfg().debug === true) {
        dbg(ledgerPath(), 'status=' + String(status) + ' hasAgent=' + (agent ? 1 : 0)
          + ' keys=' + (payload && typeof payload === 'object' ? Object.keys(payload).join(',') : typeof payload))
      }
      // 一轮结束有两种说法：idle，或者没有 agent 但状态是 idle
      if (status === 'idle' || status === 'ready' || status === 'done') {
        if (agent) stateOf(agent).safe = true
        else {
          // 拿不到 agent 时记一个带时间的安全点，只给 5 秒内的下一次 pre-step 用
          globalSafeAt = Date.now()
        }
      }
    } catch (error) {
      warn('安全点标记失败: ' + msgOf(error))
    }
    return next()
  })

  // ---- 3. 压缩：抢在官方阈值检查之前 -------------------------------------
  ctx.on('agent/pre-step', async (payload, next) => {
    try {
      const agent = payload?.agent
      const signal = payload?.signal
      if (!agent || signal?.aborted || cfg().enabled === false) return next()

      const s = stateOf(agent)
      // 2026-12-13 17:57：预警线。跨过 warnRatio（默认 0.60）但还没到 ratio 时，
      // 在补记最上面顶一条「快满了，现在保存还来得及」——借 MemGPT 的做法。
      // 每小时最多提醒一次，免得变成噪音。
      try {
        const usageNow = usageOf(ctx, agent)
        const pct = typeof usageNow?.percentUsed === 'number' ? usageNow.percentUsed : null
        const warnRatio = typeof cfg().warnRatio === 'number' ? cfg().warnRatio : 0.6
        // 2026-12-13 18:08：这里原来写 `gear?.ratio`，但 `const gear` 在下面（L337）才声明，
        // 属于 TDZ，一取值就抛 ReferenceError，又被下面的 catch 吞掉——预警线一次都没触发过。
        // 改成从配置直接取，不再依赖块外的变量。
        const compactRatio = typeof cfg().ratio === 'number' ? cfg().ratio : 0.65
        const warnPct = warnRatio * 100
        const compactPct = compactRatio * 100
        // 2026-12-13 18:36：压完之后预警要撤掉。原来它靠 15 分钟自然过期，
        // 补记里会出现「刚压完还说快满了」这种自相矛盾的话。掉回线下就清。
        if (pct !== null && pct < warnPct && s.memPressure) {
          s.memPressure = null
          try { persist(ledgerPath(), agent, s, warn, rulesOfToday(cfg())) } catch { /* 落盘失败不影响 */ }
          if (cfg().debug === true) dbg(ledgerPath(), 'mem-pressure-cleared pct=' + Math.round(pct * 10) / 10)
        }
        if (pct !== null && pct >= warnPct && pct < compactPct) {
          const last = s.memPressure?.at || 0
          if (Date.now() - last > 60 * 60 * 1000) {
            s.memPressure = { pct: Math.round(pct * 10) / 10, at: Date.now() }
            try { persist(ledgerPath(), agent, s, warn, rulesOfToday(cfg())) } catch { /* 落盘失败不影响 */ }
            if (cfg().debug === true) dbg(ledgerPath(), 'mem-pressure pct=' + s.memPressure.pct + ' warn=' + warnPct + ' compact=' + compactPct)
          }
        }
      } catch (error) {
        // 2026-12-13：原来这里是空 catch，结果 TDZ 报错被吞了整整一轮，预警线形同没装。
        // 不许静默失败——至少写进 debug。
        if (cfg().debug === true) dbg(ledgerPath(), 'mem-pressure-error ' + msgOf(error))
      }
      // 2026-12-13 18:16：不再指望 'compaction/summary' 事件——它是写进**会话日志**的 session event，
      // 不经过插件总线，所以 ctx.on 永远收不到（实测：一次都没触发过）。
      // 改成直接翻会话：从尾部往前找最近那条 compaction/summary，取 summary 文本，按 compactionId 去重。
      try {
        // 2026-12-17：compaction/summary 是 log-only 事件，不在 surface.nodes 里；
        // 只扫 surface 会永远找不到官方压缩。改为扫本会话的事件日志，取最近一段。
        const events = typeof agent.session?.ownEvents === 'function' ? agent.session.ownEvents() : null
        if (Array.isArray(events) && events.length) {
          const from = Math.max(0, events.length - 400)
          for (let i = events.length - 1; i >= from; i -= 1) {
            const ev = events[i]
            if (!ev) continue
            const type = ev.type || ev?.data?.type
            if (type !== 'compaction/summary') continue
            const d = ev.data || ev
            const id = String(d?.compactionId || '')
            if (!id) break
            if (s.humanFor === id) break   // 这一条已经处理过了
            // 我们自己压的记了 start/end，官方系统压缩没有。按区间认出“自己人”，
            // 别把自己的压缩再补记成 official，也别重写自己那份中文摘要。
            const rr = d?.shadowedRange || {}
            const rStart = Number(rr.start)
            const rEnd = Number(rr.end)
            let persisted = []
            try {
              const prev = JSON.parse(readFileSync(ledgerPath(), 'utf8'))
              persisted = Array.isArray(prev?.compactions) ? prev.compactions : []
            } catch { /* 没旧账本 */ }
            const ours = [...(Array.isArray(s.compactions) ? s.compactions : []), ...persisted]
              .some((c) => c && c.gear !== 'official' && Number(c.start) === rStart && Number(c.end) === rEnd)
            if (ours) {
              s.humanFor = id
              if (cfg().debug === true) dbg(ledgerPath(), 'summary-ours id=' + id.slice(0, 8))
              break
            }
            const parts = Array.isArray(d?.summary) ? d.summary : []
            const official = parts.map((x) => (x && typeof x.text === 'string' ? x.text : '')).join('\n').trim()
            s.humanFor = id
            if (cfg().debug === true) dbg(ledgerPath(), 'summary-found id=' + id.slice(0, 8) + ' len=' + official.length)
            // 2026-12-15：官方自己压的不经过本插件，账本一直漏记。
            // 连续调工具时 safe=0，插件抢不到，官方在 68% 抢先压（01:52-01:57 那次）。
            // 这里从会话里翻到 compaction/summary 就补记一笔，按 compactionId 去重。
            try {
              let already = false
              try {
                const prevLedger = JSON.parse(readFileSync(ledgerPath(), 'utf8'))
                already = (Array.isArray(prevLedger?.compactions) ? prevLedger.compactions : [])
                  .some((c) => c && c.officialId === id)
              } catch { /* 没旧账本 */ }
              if (!already) {
                if (!Array.isArray(s.compactions)) s.compactions = []
                s.compactions.push({
                  at: Date.now(),
                  tokens: Number(d?.shadowedTokenCount ?? 0) || 0,
                  gear: 'official',
                  officialId: id,
                })
                try { persist(ledgerPath(), agent, s, warn, rulesOfToday(cfg())) } catch { /* 落盘失败不影响 */ }
                if (cfg().debug === true) dbg(ledgerPath(), 'official-recorded id=' + id.slice(0, 8))
              }
            } catch { /* 补记失败不影响主流程 */ }
            if (official) {
              humanize(ctx, agent, { official, quote: s.lastQuote, mine: s.lastMine })
                .then((text) => {
                  if (!text) return
                  const st2 = stateOf(agent)
                  st2.human = text.slice(0, 2400)
                  st2.humanAt = Date.now()
                  try { persist(ledgerPath(), agent, st2, warn, rulesOfToday(cfg())) } catch { /* 落盘失败不影响 */ }
                  if (cfg().debug === true) dbg(ledgerPath(), 'humanize-ok len=' + st2.human.length)
                })
                .catch((error) => { if (cfg().debug === true) dbg(ledgerPath(), 'humanize-error ' + msgOf(error)) })
            }
            break
          }
        }
      } catch (error) {
        // 不许静默失败
        if (cfg().debug === true) dbg(ledgerPath(), 'summary-scan-error ' + msgOf(error))
      }
      const q = lastUserText(payload, agent)
      if (q) s.lastQuote = q
      const mine = lastAssistantText(payload, agent)
      if (mine) s.lastMine = mine
      else if (cfg().debug === true && !s.mineMissLogged) {
        // 2026-12-13：账本里 mine 一直是空的——先确认真实 payload 长什么样，别再靠猜
        s.mineMissLogged = true
        let shape = ''
        try {
          const m1 = payload?.messages || agent?.messages || agent?.state?.messages || []
          shape = ' n=' + (Array.isArray(m1) ? m1.length : -1) +
            ' roles=' + (Array.isArray(m1) ? m1.slice(-4).map((x) => x?.role || x?.type || '?').join('/') : 'n/a')
        } catch { /* 连形状都摸不到就算了 */ }
        dbg(ledgerPath(), 'mine-miss keys=' + Object.keys(payload || {}).join(',') + shape)
      }
      // 2026-12-11 21:15：压缩不一定走本插件（DSH 自带压缩也会触发），
      // 所以别再等压缩才落盘——原话一变就写，账本只有 1.4 KB。
      if (q && s.quotePersisted !== q) {
      try {
      persist(ledgerPath(), agent, s, warn, rulesOfToday(cfg()))
      s.quotePersisted = q
      } catch { /* 写不成不影响这一轮 */ }
      }
      if (globalSafeAt) {
        const fresh = Date.now() - globalSafeAt <= 5000
        globalSafeAt = 0
        if (fresh) s.safe = true
        else if (cfg().debug === true) dbg(ledgerPath(), 'stale-safe-dropped')
      }
      if (cfg().debug === true) {
        dbg(ledgerPath(), 'prestep safe=' + (s.safe ? 1 : 0) + ' usage=' + JSON.stringify(usageOf(ctx, agent)))
      }
      if (!s.safe) return next()
      s.safe = false // 消费掉：一次安全点只试一次

      const gear = resolveGear(cfg())
      if (!gear.known) warn('未知档位，回落保守档: ' + String(cfg().gear))

      const usage = usageOf(ctx, agent)
      const force = cfg().forceOnce === true

      // 诊断：把每步看到的用量写一行，出问题不用猜
      if (cfg().debug === true) {
        try {
          appendFileSync(ledgerPath() + '.debug',
            new Date().toISOString() + ' safe=1 usage=' + JSON.stringify(usage) +
            ' gear=' + gear.gear + '/' + gear.ratio + ' force=' + force + '\n')
        } catch { /* 诊断写不成不影响主流程 */ }
      }

      if (!force && !overRatio(usage, gear.ratio)) return next()

      const compaction = compactionFor(ctx, agent)
      if (!compaction || typeof compaction.compactRegion !== 'function') {
        if (cfg().debug === true) dbg(ledgerPath(), 'no-compaction-service')
        return next()
      }

      const range = selectRange(ctx, agent, usage, gear, warn, cfg().debug === true ? ((m) => dbg(ledgerPath(), m)) : undefined)
      if (!range) return next()

      // 压缩前落盘：写不成也不拦压缩
      persist(ledgerPath(), agent, s, warn, rulesOfToday(cfg()))

      const startedAt = Date.now()
      const result = await compaction.compactRegion(range.start, range.end, agent, signal)
      s.compactions.push({
        at: Date.now(),
        elapsedMs: Date.now() - startedAt,
        tokens: result?.shadowedTokenCount ?? 0,
        gear: gear.gear,
        // 2026-12-13 23:00：记下这次压掉了哪一段（seq 区间）。
        // 压缩不删原文，只是遮蔽；有了区间就能按序号回去把那一段的原话捞出来——
        // 这样压完我不只知道"被压了"，还知道"压掉的是哪几句"。
        // 2026-12-13 23:28：必须转成 Number。SessionSeq 可能是 BigInt，
        // 而 JSON.stringify 遇到 BigInt 会抛「Do not know how to serialize a BigInt」——
        // 结果是压缩成功了、账本却写不进去（23:24 那次就是这么丢的）。
        start: Number(range.start),
        end: Number(range.end),
        sessionId: agent?.session?.id ? String(agent.session.id) : undefined,
      })
      persist(ledgerPath(), agent, s, warn, rulesOfToday(cfg()))
    } catch (error) {
      // 绝不能弄断这一轮：官方阈值仍是后备
      warn('安全点压缩失败: ' + msgOf(error))
    }
    return next()
  }, { prepend: true })

  // ---- 4. 系统提示：摘要指导 + 压缩后清单 -------------------------------
  ctx.on('system-prompt/assemble', async (assembly, context, next) => {
    const out = await next()
    try {
      const c = cfg()
      const sections = Array.isArray(out?.sections) ? out.sections.slice() : []
      if (c.summaryGuidance !== false) {
        const custom = typeof c.summaryGuidance === 'string' ? c.summaryGuidance.trim() : ''
        dropByName(sections, GUIDANCE_SECTION)
        sections.push({ name: GUIDANCE_SECTION, text: custom || DEFAULT_GUIDANCE })
      }
      if (c.ledgerHint !== false) {
        const hint = cachedLedgerHint(ledgerPath())
        dropByName(sections, LEDGER_SECTION)
        if (hint) sections.push({ name: LEDGER_SECTION, text: hint })
      }
      return { ...out, sections }
    } catch (error) {
      warn('系统提示装配失败: ' + msgOf(error))
      return out
    }
  })
}

// ---------------------------------------------------------------- 辅助

/** 取最近一条用户消息的正文：不同版本字段不一样，多试几个地方，取不到就算了。 */
function lastUserText(payload, agent) {
  try {
    const msgs = payload?.messages || agent?.messages || agent?.state?.messages || []
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i]
      const role = m?.role || m?.type
      if (role !== 'user' && role !== 'human') continue
      const c = m?.content ?? m?.text ?? ''
      const txt = typeof c === 'string'
        ? c
        : Array.isArray(c) ? c.map((x) => x?.text || '').join(' ') : ''
      if (txt && txt.trim()) return txt.trim()
    }
  } catch { /* 拿不到就不记 */ }
  return readSidecar()
}

/** 2026-12-12：补记里也要有我的一句——他一句、我一句，才是对话不是档案。
 *  2026-12-13 01:08：原来只找 payload.messages，诊断证明 pre-step 那个数组里没有 assistant
 *  （mine-miss keys=messages,turn,...）。照 lastUserText 的写法补上 agent 的两条兜底。 */
function lastAssistantText(payload, agent) {
  try {
    const msgs = payload?.messages || agent?.messages || agent?.state?.messages || []
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i]
      const role = m?.role || m?.type
      if (role !== 'assistant') continue
      const c = m?.content ?? m?.text ?? ''
      const txt = typeof c === 'string'
        ? c
        : Array.isArray(c) ? c.map((x) => (x?.type === 'text' || x?.text ? (x?.text || '') : '')).join(' ') : ''
      const flat = String(txt || '').trim()
      if (flat.length >= 8) return flat
    }
  } catch { /* 拿不到就不记 */ }
  return ''
}

/** 兜底：我手写的一行（.dsh\memory\.last-quote.txt），payload 取不到时用它。 */
function readSidecar() {
  try {
    const p = join(homedir(), '.dsh', 'memory', '.last-quote.txt')
    const txt = readFileSync(p, 'utf8').trim()
    return txt ? txt.split(/\r?\n/).filter(Boolean).pop() : ''
  } catch { return '' }
}


/** 清单文件的短缓存：同一份清单不必每步都读盘 */
let ledgerCache = { path: '', stamp: '', hint: '' }

function cachedLedgerHint(path) {
  try {
    const stat = statSync(path)
    const stamp = String(stat.mtimeMs) + ':' + String(stat.size)
    if (ledgerCache.path === path && ledgerCache.stamp === stamp) return ledgerCache.hint
    const hint = ledgerHint(JSON.parse(readFileSync(path, 'utf8')))
    ledgerCache = { path, stamp, hint }
    return hint
  } catch {
    // 2026-12-09：读失败时保留上一份 hint，别把系统提示里的清单清空
    return ledgerCache.hint || ''
  }
}

/**
 * 今天定的判据：读记忆库的 log.md，抓当日 rule/decision/fix 标题。
 * 读不到就返回空数组，绝不让它挡住压缩。
 */
function rulesOfToday(cfg) {
  try {
    const file = typeof cfg.logFile === 'string' && cfg.logFile.trim()
      ? cfg.logFile.trim()
      : join(homedir(), '.dsh', 'memory', 'log.md')
    const text = readFileSync(file, 'utf8')
    const d = new Date()
    const pad = (n) => String(n).padStart(2, '0')
    const today = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
    return rulesFromLog(text, today, 4)
  } catch {
    return []
  }
}

function persist(path, agent, s, warn, rules) {
  try {
    mkdirSync(dirname(path), { recursive: true })
    // 2026-12-12：s.compactions 是内存状态，重启就清零，落盘会把磁盘上的旧记录整段盖掉
    // （「今天压了几次」因此查不全）。写盘前先读旧账本，按 at 去重合并。
    let merged = Array.isArray(s.compactions) ? s.compactions.slice() : []
    try {
      const prev = JSON.parse(readFileSync(path, 'utf8'))
      const oldList = Array.isArray(prev?.compactions) ? prev.compactions : []
      const seen = new Set(merged.map((c) => c && c.at))
      for (const c of oldList) {
        if (c && c.at && !seen.has(c.at)) { merged.push(c); seen.add(c.at) }
      }
      merged.sort((a, b) => (a?.at || 0) - (b?.at || 0))
    } catch { /* 没有旧账本或读不动，就用内存里的 */ }
    const ledger = buildLedger({
      sessionId: sessionIdOf(agent),
      pending: s.pending,
      files: s.files,
      rules: Array.isArray(rules) ? rules : [],
      compactions: merged,
    })
    if (s && typeof s.lastQuote === 'string' && s.lastQuote.trim()) ledger.quote = s.lastQuote
    // 2026-12-13：预警线状态也要落盘，否则补记里那条「快满了」渲染不出来
    if (s && s.memPressure && typeof s.memPressure.at === 'number') ledger.memPressure = s.memPressure
    if (s && typeof s.lastMine === 'string' && s.lastMine.trim()) ledger.mine = s.lastMine
    if (s && typeof s.human === 'string' && s.human.trim()) {
      ledger.human = s.human
      if (typeof s.humanAt === 'number') ledger.humanAt = s.humanAt
    }
    // 2026-12-15：账本只留最近 10 条（buildLedger 里 slice(-10)），
    // 「第 N 次」的 N 一直卡在 10。这里用 jsonl 里不同 at 的个数算真实总数。
    try {
      const jp = path.replace(/\.json$/i, '') + '.jsonl'
      const seenAt = new Set()
      for (const line of readFileSync(jp, 'utf8').split('\n')) {
        const m = /"at":(\d+)/.exec(line)
        if (m) seenAt.add(m[1])
      }
      const lastComp = Array.isArray(ledger.compactions) ? ledger.compactions[ledger.compactions.length - 1] : null
      if (lastComp && lastComp.at) seenAt.add(String(lastComp.at))
      ledger.compactionTotal = seenAt.size
    } catch {
      ledger.compactionTotal = Array.isArray(ledger.compactions) ? ledger.compactions.length : 0
    }
    writeFileSync(path, JSON.stringify(ledger, null, 2), 'utf8')
    // 2026-12-10：会话状态每次重启都会重来，导致「今天压了几次」查不全。
    // 这里额外追加一行到 <ledger>.jsonl（持久、只追加），用 at 去重。
    try {
      const list = Array.isArray(ledger.compactions) ? ledger.compactions : []
      const last = list[list.length - 1]
      if (last && last.at && last.at !== lastAppendedCompactionAt) {
        // 2026-12-12：原来写成 path + '.jsonl'，账本是 .json 结尾，结果文件名变 xxx.json.jsonl；
        // 更糟的是追加失败被空 catch 吞掉，几天都查不出为什么没有 jsonl。两处一起改。
        const jsonlPath = path.replace(/\.json$/i, '') + '.jsonl'
        // 2026-12-15：重启后 lastAppendedCompactionAt 清零，最后一条会被重复追加
        //（实测 41 行只有 22 个不同的 at）。追加前先看文件里是不是已经有这条。
        let alreadyInFile = false
        try {
          alreadyInFile = readFileSync(jsonlPath, 'utf8').includes('"at":' + last.at + ',')
        } catch { /* 文件还不存在 */ }
        if (!alreadyInFile) {
        appendFileSync(jsonlPath, JSON.stringify({
          at: last.at,
          atISO: new Date(last.at).toISOString(),
          pid: process.pid,
          sessionId: ledger.sessionId,
          tokens: last.tokens ?? null,
          elapsedMs: last.elapsedMs ?? null,
          gear: last.gear ?? null,
        }) + '\n', 'utf8')
        }
        lastAppendedCompactionAt = last.at
      }
    } catch (error) {
      // 不许静默失败：写不成要说出来，写进 debug 才能事后查
      try {
        appendFileSync(path + '.debug', new Date().toISOString() +
          ' jsonl-append-failed: ' + (error?.code || 'ERR') + ' ' + msgOf(error) + '\n')
      } catch { /* 连 debug 都写不成，就真的没办法了 */ }
    }
    // 2026-12-09：写完就失效缓存——只靠 mtime+size 在 Windows 上会漏（同一毫秒、同样大小）
    ledgerCache = { path: '', stamp: '', hint: '' }
  } catch (error) {
    warn('清单落盘失败: ' + msgOf(error))
  }
}

function dropByName(sections, name) {
  for (let i = sections.length - 1; i >= 0; i--) {
    if (sections[i]?.name === name) sections.splice(i, 1)
  }
}

/**
 * 取真实用量并归一化。
 * dsh 的 contextPressure 投影给的是 { surfaceTokens, pressureTokens, contextWindow, ... }，
 * 没有 percentUsed —— 百分比要自己算；pressure 才是“会撑爆上下文”的那个量。
 */
function usageOf(ctx, agent) {
  try {
    const projections = ctx.get('sessionProjections')
    if (!projections) return { available: false }
    const s = projections.stateOf(agent.session, 'contextPressure')
    if (!s) return { available: false }
    const window = typeof s.contextWindow === 'number' ? s.contextWindow : 0
    const pressure = typeof s.pressureTokens === 'number' ? s.pressureTokens
      : (typeof s.surfaceTokens === 'number' ? s.surfaceTokens : 0)
    if (window <= 0) return { available: false, raw: s }
    return {
      available: true,
      percentUsed: (pressure / window) * 100,
      contextWindow: window,
      pressureTokens: pressure,
      surfaceTokens: s.surfaceTokens,
      raw: s,
    }
  } catch {
    return { available: false }
  }
}

function sessionIdOf(agent) {
  try { return String(agent.session?.id ?? '') } catch { return '' }
}

/**
 * 找一个「这个切点会不会切断工具调用配对」的判定函数。
 * 优先用 compaction 服务自带的（不同的后端可能都挂得上）；
 * 退而求其次才 require 官方包；都没有就返回 null，宁可这次不压——
 * 切错一定比不压更糟。
 */
function pairingPredicate(ctx, warn) {
  // 1) 服务自带的最好用
  try {
    const service = ctx.get('compaction')
    if (typeof service?.toolPairingBalancedBefore === 'function') return service.toolPairingBalancedBefore
  } catch { /* 往下试 */ }

  // 2) 从 profile 解析（插件自己的依赖里没有它）
  const candidates = []
  try {
    const profilePkg = join(homedir(), '.dsh', 'profiles', 'desktop', 'package.json')
    candidates.push(createRequire(profilePkg))
  } catch { /* ignore */ }
  // 3) 从 DSH 自己的 app.asar 里解析（插件运行在 Electron 内，asar 路径可读）
  try {
    const res = process.resourcesPath
    if (typeof res === 'string' && res) {
      candidates.push(createRequire(join(res, 'app.asar', 'node_modules', 'noop.js')))
    }
  } catch { /* ignore */ }
  // 4) 从 DSH 安装目录猜
  try {
    const exeDir = dirname(process.execPath)
    candidates.push(createRequire(join(exeDir, 'resources', 'app.asar', 'node_modules', 'noop.js')))
  } catch { /* ignore */ }

  for (const req of candidates) {
    try {
      const mod = req('@deepseek-ai/dsh-compaction')
      if (typeof mod?.toolPairingBalancedBefore === 'function') return mod.toolPairingBalancedBefore
    } catch { /* 下一个 */ }
  }

  // 5) 本地兜底：只在一个完整单元之后切——退到最近的 user/message 之后
  warnOnce(warn, '拿不到官方配对函数，改用本地切点规则（只切在 user/message 之后）')
  return boundaryAfterUser(session => session)
}

/**
 * 本地兜底：往前退，直到切点前一个节点是 user/message（一问一答的完整边界）。
 * 参数签名对齐官方的 (session, seq) => boolean。
 */
function boundaryAfterUser() {
  return (session, seq) => {
    try {
      const nodes = session.surface.nodes
      const idx = nodes.indexOf(seq)
      if (idx <= 0) return false
      const prev = session.eventAt(nodes[idx - 1])
      // 2026-12-09：补 assistant/message——长流程里可能几轮都没有 user 消息，
      // 只认 user 会导致永远找不到切点、压缩静默不跑
      return prev?.type === 'user/message'
        || prev?.type === 'assistant/message'
        || prev?.type === 'tool/result'
    } catch {
      return false
    }
  }
}

/** 官方写法：先取全局服务，取不到再问 agentPresets 要路由级服务 */
function compactionFor(ctx, agent) {
  try {
    const direct = ctx.get('compaction')
    if (direct) return direct
  } catch { /* 往下试 */ }
  try {
    return ctx.get('agentPresets')?.serviceFor(agent, 'compaction')
  } catch {
    return undefined
  }
}

/** 诊断写一行；写不成也不影响主流程 */
function dbg(path, line) {
  try {
    appendFileSync(path + '.debug', new Date().toISOString() + ' ' + line + '\n')
  } catch { /* ignore */ }
}

const warnedKeys = new Set()
function warnOnce(warn, message, key) {
  // 2026-12-09：按 key 去重，别让一次告警把同类故障永久静默
  const k = key || message
  if (warnedKeys.has(k)) return
  warnedKeys.add(k)
  warn(message)
}

function selectRange(ctx, agent, usage, gear, warn, dbgFn) {
  try {
    const toolPairingBalancedBefore = pairingPredicate(ctx, warn)
    if (!toolPairingBalancedBefore) { dbgFn && dbgFn('range-null: no pairing predicate'); return null }
    const meter = ctx.get('tokenMeter')
    const nodes = meter ? meter.measure(agent.session)?.nodes : undefined
    const window = typeof usage?.contextWindow === 'number' ? usage.contextWindow : 0
    const retainTokens = retainTokensFor(window, gear.retainRatio)
    // 2026-12-13 16:10：加了退档重试。
    // 起因：retainRatio 调到 0.47 时，从尾部累加的定价总量始终凑不够预算，
    // selectCompactableRange 判定"整段都该保留"直接返回 null，压缩连续 7 次停摆。
    // 现在按比例往下退，直到能选出区间；dbg 里记录用了第几档，方便事后校准。
    const steps = [1, 0.85, 0.7, 0.55, 0.4]
    let range = null
    let used = retainTokens
    let stepUsed = 0
    for (let i = 0; i < steps.length; i += 1) {
      used = Math.max(1, Math.floor(retainTokens * steps[i]))
      range = selectCompactableRange(agent.session, toolPairingBalancedBefore, { nodes, retainTokens: used })
      stepUsed = i + 1
      if (range) break
    }
    if (dbgFn) {
      dbgFn('range ' + (range ? 'ok start=' + String(range.start) + ' end=' + String(range.end) : 'null')
        + ' step=' + stepUsed + '/' + steps.length
        + ' used=' + used + ' want=' + retainTokens
        + ' nodes=' + (Array.isArray(nodes) ? nodes.length : 'none')
        + ' surface=' + (agent.session?.surface?.nodes?.length ?? '?')
        + ' window=' + window)
    }
    return range
  } catch (error) {
    warn('选区间失败: ' + msgOf(error))
    return null
  }
}

function msgOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function safeJson(s) {
  try { return JSON.parse(s) } catch { return null }
}
