/**
 * 安全点判定（纯函数）
 *
 * 为什么要有“安全点”：压缩会重写历史、打掉 KV 前缀缓存。
 * 在模型正干到一半时压，等于把它手里的活抽走。
 * 所以只在两种干净边界上压：
 *   1. 一轮结束、agent 变 idle
 *   2. todo 里刚有一项变成 completed（一个活干完了）
 */

/**
 * todo_write 参数里有几项 completed（脏输入返回 0）
 * @param {unknown} args
 */
export function completedCount(args) {
  const todos = args !== null && typeof args === 'object' ? /** @type {any} */ (args).todos : undefined
  if (!Array.isArray(todos)) return 0
  return todos.filter(t => t !== null && typeof t === 'object' && t.status === 'completed').length
}

/**
 * 这一下是不是“又干完一件”（计数上升）。下降只重置基线，不算安全点。
 * @param {number | undefined} before
 * @param {number} after
 */
export function finishedStep(before, after) {
  return after > (before ?? 0)
}

/**
 * 从一堆事件里挑未完成项（给清单用）。形状：{ content, status }
 * @param {unknown} todos
 * @returns {{ total: number, done: number, pending: string[] }}
 */
export function summarizeTodos(todos) {
  if (!Array.isArray(todos)) return { total: 0, done: 0, pending: [] }
  let done = 0
  const pending = []
  for (const t of todos) {
    if (t === null || typeof t !== 'object') continue
    const content = typeof t.content === 'string' ? t.content.trim() : ''
    if (!content) continue
    if (t.status === 'completed') done += 1
    else pending.push(content)
  }
  return { total: done + pending.length, done, pending }
}
