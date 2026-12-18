/**
 * humanize.js —— 压缩之后，我们自己再写一份中文版摘要（2026-12-12 加）
 *
 * 为什么：官方 dsh-compaction-basic 把摘要指令写死在代码里（最后一条 user 消息，八个英文标题、
 * 英文工程散文），我们在系统提示里塞的 summaryGuidance 压不过它。改不动它，就自己补一层：
 * 压缩完拿官方那份摘要，再调一次模型按我们的规矩重写，写进账本，补记里顶着「我自己的版本」。
 *
 * 设计取舍：
 *  - 不 import 任何 @deepseek-ai 内部包（profile 里解析不到），流自己收。
 *  - 全程失败即放弃：拿不到模型、拿不到文本、超时——都只是没有这一段，绝不挡压缩。
 */

/** 我们自己那份摘要的规矩（改这里就是改口径） */
export const HUMAN_RULES = [
  '把下面这份英文压缩摘要改写成中文版，给"下一个我"看。规矩：',
  '1. 第一句用第一人称：「我是助手，用户叫我助手，这段从 X 聊到 Y」。',
  '2. 留三句原话当语气样本：他说的、我说的、一来一回的一小段。（下面给了候选，照抄即可）',
  '3. 然后写事实：现在在做什么、动过哪些文件（带路径）、他定了什么、还没验的是什么。',
  '4. 短句、中文、不要技术文档标题（不许出现 Primary Request / Key Technical Concepts 这类词）。',
  '5. 不超过 800 字。只输出这份摘要，不要解释你在做什么。',
].join('\n')

function cleanQuote(v) {
  return String(v ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/[「」『』]/g, '”')
    .slice(0, 80)
}

/**
 * 从流里尽量多地捞文本。不同适配器块形状不一样，这里多路兜底。
 * @param {any} chunk
 * @param {{out: string[]}} bucket
 */
export function collectChunkText(chunk, bucket) {
  try {
    if (!chunk || typeof chunk !== 'object') return
    if (typeof chunk.text === 'string' && chunk.text) bucket.out.push(chunk.text)
    const d = chunk.delta
    if (d && typeof d.text === 'string' && d.text) bucket.out.push(d.text)
    const c = chunk.content
    if (Array.isArray(c)) {
      for (const part of c) {
        if (part && typeof part.text === 'string' && part.text) bucket.out.push(part.text)
      }
    }
  } catch { /* 捞不到就算 */ }
}

/**
 * 调一次模型，把官方摘要重写成中文版。
 * @param {any} ctx cordis 上下文
 * @param {any} agent
 * @param {{official?: string, quote?: string, mine?: string}} seed
 * @param {AbortSignal} [signal]
 * @returns {Promise<string|null>}
 */
export async function humanize(ctx, agent, seed, signal) {
  try {
    const llm = ctx?.llm
    if (!llm || typeof llm.stream !== 'function') return null

    // 目标模型：跟官方一样的取法——本次请求的路由配置优先，其次 agent 自己的
    const routed = agent?.session?.requestHeader?.()?.config
    const target = (routed && routed.provider && routed.model)
      ? { provider: routed.provider, model: routed.model }
      : (agent?.options?.provider && agent?.options?.model
        ? { provider: agent.options.provider, model: agent.options.model }
        : null)
    if (!target) return null

    const official = String(seed?.official ?? '').trim()
    if (!official) return null

    const quoted = []
    if (seed?.quote) quoted.push('他说的：「' + cleanQuote(seed.quote) + '」')
    if (seed?.mine) quoted.push('我说的：「' + cleanQuote(seed.mine) + '」')

    const messages = [{
      role: 'user',
      content: [{
        type: 'text',
        text: HUMAN_RULES + '\n\n【原话候选】\n' + (quoted.length ? quoted.join('\n') : '（没有，就凭摘要里出现的引号写）')
          + '\n\n【官方英文摘要】\n' + official,
      }],
    }]

    const bucket = { out: [] }
    const options = {
      provider: target.provider,
      model: target.model,
      messages,
      maxTokens: 1200,
      purpose: 'compaction',
      ...(signal === undefined ? {} : { signal }),
    }
    for await (const chunk of llm.stream(options)) {
      if (signal?.aborted) return null
      collectChunkText(chunk, bucket)
    }
    if (signal?.aborted) return null
    const text = bucket.out.join('').trim()
    return text.length > 0 ? text.slice(0, 800) : null
  } catch (error) {
    try { ctx.logger?.debug?.('[compaction-tailor] humanize-error ' + (error?.message || String(error))) } catch { /* 日志失败也不挡压缩 */ }
    return null
  }
}
