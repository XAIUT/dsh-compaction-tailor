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
// design notes: see the README section on trade-offs
 */

import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'

import { overRatio, resolveGear } from './lib/gear.js'
import { completedCount, finishedStep, summarizeTodos } from './lib/safe-point.js'
import { retainTokensFor, selectCompactableRange } from './lib/select-range.js'
import { buildLedger, ledgerHint, pushFile, rulesFromLog, touchedPath } from './lib/ledger.js'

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

  let globalSafe = false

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
          // 拿不到 agent 时记一个全局标记，下一回合谁先来谁用
          globalSafe = true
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
      if (globalSafe) { s.safe = true; globalSafe = false }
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
    return ''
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
    writeFileSync(path, JSON.stringify(buildLedger({
      sessionId: sessionIdOf(agent),
      pending: s.pending,
      files: s.files,
      rules: Array.isArray(rules) ? rules : [],
      compactions: s.compactions,
    }), null, 2), 'utf8')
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
      return prev?.type === 'user/message' || prev?.type === 'tool/result'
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

let warnedNoPairing = false
function warnOnce(warn, message) {
  if (warnedNoPairing) return
  warnedNoPairing = true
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
    const range = selectCompactableRange(agent.session, toolPairingBalancedBefore, { nodes, retainTokens })
    if (dbgFn) {
      dbgFn('range ' + (range ? 'ok start=' + String(range.start) + ' end=' + String(range.end) : 'null')
        + ' nodes=' + (Array.isArray(nodes) ? nodes.length : 'none')
        + ' surface=' + (agent.session?.surface?.nodes?.length ?? '?')
        + ' retainTokens=' + retainTokens + ' window=' + window)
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
