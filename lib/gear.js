/**
 * 档位换算（纯函数，不碰 ctx，方便单测）
 *
 * 两档：
 *   conservative —— 到上下文 75% 才压（压得晚，省得少，但打断少）
 *   aggressive   —— 到 60% 就压（压得早，留得多，但摘要次数多）
 *
 * 所有值都能被 config 覆盖；`gear` 每次调用都重新读，
 * 所以运行中改配置就生效，不需要重启。
 */

export const GEARS = Object.freeze({
  conservative: Object.freeze({ ratio: 0.75, retainRatio: 0.30, label: '保守 75%' }),
  aggressive: Object.freeze({ ratio: 0.60, retainRatio: 0.30, label: '激进 60%' }),
})

export const DEFAULT_GEAR = 'conservative'

/**
 * @param {unknown} config - 插件的 config 对象（可能缺字段、可能是脏值）
 * @returns {{ gear: string, ratio: number, retainRatio: number, label: string, known: boolean }}
 */
export function resolveGear(config) {
  const cfg = config !== null && typeof config === 'object' ? config : {}
  const name = typeof cfg.gear === 'string' && cfg.gear in GEARS ? cfg.gear : DEFAULT_GEAR
  const preset = GEARS[name]
  const known = typeof cfg.gear === 'string' ? cfg.gear in GEARS : true

  const ratio = clamp01(cfg.ratio, preset.ratio)
  const retainRatio = clamp01(cfg.retainRatio, preset.retainRatio)
  // 保留比必须落在触发比之内，否则一次压缩会无止境重试（官方也是这条约束）
  const safeRetain = Math.min(retainRatio, Math.max(0.05, ratio - 0.05))

  return {
    gear: name,
    ratio,
    retainRatio: safeRetain,
    label: preset.label,
    known,
  }
}

/** @param {unknown} v @param {number} fallback */
export function clamp01(v, fallback) {
  const n = typeof v === 'number' ? v : Number(v)
  if (!Number.isFinite(n)) return fallback
  if (n <= 0) return fallback
  if (n >= 1) return 0.99
  return n
}

/**
 * 用档位算“够不够压”。
 * @param {{ available: boolean, percentUsed?: number }} usage
 * @param {number} ratio 0..1
 */
export function overRatio(usage, ratio) {
  if (!usage || usage.available !== true) return false
  if (typeof usage.percentUsed !== 'number') return false
  return usage.percentUsed >= ratio * 100
}
