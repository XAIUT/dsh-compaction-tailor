/**
 * 选可压缩区间。
 *
 * 官方 core 的 `selectCompactableRange` 在 `dsh-compaction-basic` 内部（region.ts），
 * 不在公开导出里；这里按它的行为、只用公开 API 重写一遍：
 *   - 从 surface 的头开始（若头是 system/message 则跳过它）
 *   - 永远至少保留最后一个节点
 *   - 给了 token 预算时，从尾部往前攒够 retainTokens 就停
 *   - 切点必须满足 toolPairingBalancedBefore，否则往回退一格
 *   - 退到没有可压的就返回 null
 *
 * 思路来自 smart-compaction@0.5.0 的 select-range.js（MIT），
 * 这份实现自己写、注释自己写，行为对齐官方；差异只在：额外把“保留的起点”返回出来，
 * 方便把保留段也记进清单。
 *
 * @param {any} session
 * @param {(session: any, seq: any) => boolean} toolPairingBalancedBefore
 * @param {{ nodes?: readonly any[], retainTokens?: number }} [retain]
 * @returns {{ start: any, end: any, keptFrom: any } | null}
 */
export function selectCompactableRange(session, toolPairingBalancedBefore, retain = {}) {
  const nodes = session?.surface?.nodes
  if (!Array.isArray(nodes) || nodes.length === 0) return null

  const headEvent = typeof session.eventAt === 'function' ? session.eventAt(nodes[0]) : undefined
  const firstIdx = headEvent !== undefined && headEvent !== null && headEvent.type === 'system/message' ? 1 : 0

  // 至少留最后一个节点原文
  let keepFromIdx = nodes.length - 1
  if (keepFromIdx <= firstIdx) return null

  const priced = retain?.nodes
  const retainTokens = typeof retain?.retainTokens === 'number' ? retain.retainTokens : 0
  if (retainTokens > 0 && Array.isArray(priced) && priced.length === nodes.length
    && priced.every((node, i) => node?.seq === nodes[i])) {
    let kept = 0
    for (let i = nodes.length - 1; i > firstIdx; i -= 1) {
      kept += typeof priced[i]?.tokens === 'number' ? priced[i].tokens : 0
      keepFromIdx = Math.min(keepFromIdx, i)
      if (kept >= retainTokens) break
    }
    // 整段历史都在保留预算里：没什么可压的
    if (kept < retainTokens) return null
  }

  // 切点不能切断工具调用配对
  while (keepFromIdx > firstIdx) {
    if (toolPairingBalancedBefore(session, nodes[keepFromIdx])) break
    keepFromIdx -= 1
  }
  if (keepFromIdx <= firstIdx) return null

  return {
    start: nodes[firstIdx],
    end: nodes[keepFromIdx - 1],
    keptFrom: nodes[keepFromIdx],
  }
}

/**
 * 给 retainTokens 用：从 tokenMeter 的定价里算一个“保留尾部”的绝对预算。
 * 档位里存的是比例（相对窗口），这里换算成 token。
 * @param {number} contextWindow
 * @param {number} retainRatio
 */
export function retainTokensFor(contextWindow, retainRatio) {
  const w = typeof contextWindow === 'number' && contextWindow > 0 ? contextWindow : 0
  const r = typeof retainRatio === 'number' && retainRatio > 0 ? retainRatio : 0
  return Math.floor(w * r)
}
