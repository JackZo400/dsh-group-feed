// 摘要：把一段聊天原文压成"留给明天看的便条"。
//
// 这里只放**默认实现**（一个 OpenAI 兼容的 /chat/completions 调用）。
// 摘要是可注入的：`createGroupFeed()` 收的是一个 `summarize(正文, ctx)` 函数，
// 想换成自己的本地模型、自己的提示词、或者干脆只做关键词抽取，都不用碰别的文件。
//
// 没配 key 时**抛错**，别返回空串 —— 空串在上层会被当成"摘要成功但没内容"。
// 抛错才会走到"这个会话不清"那条路上，那才是没 key 时该有的行为。

/** 内置提示词。要点都是踩出来的，改之前先读一遍注释。 */
export const DEFAULT_SUMMARY_PROMPT = [
  '下面是一个聊天会话当天的记录。请把它压成一段给「明天接手的人」看的记忆笔记。',
  '要求：',
  '- 中文，200~400 字，分三小块：聊了什么 / 定了什么（结论·约定） / 还没完的事。',
  '- 只写记录里真有的东西，别补、别猜、别编。没提到的就不要提。',
  // 人名、时间、数字是"以后还能查回去"的钩子。摘要一虚，这段记录就永久废了。
  '- 人名、时间、数字、文件名、链接、结论这些具体的东西要留下。',
  // 语体也是会被继承的：摘要写成公文，下一个会话就跟着说公文话。
  '- 写成给熟人看的便条，不要公文腔、不要档案腔。',
  '- 不要复述"谁说了什么"的流水账，也不要说"作为一个 AI"这类话。',
].join('\n')

/**
 * 造一个走 HTTP 的摘要器。
 *
 * @param {object} opts
 * @param {string} opts.baseUrl  OpenAI 兼容的根地址（不带 /chat/completions）
 * @param {string} opts.apiKey
 * @param {string} opts.model
 * @param {number} [opts.maxInputChars] 正文上限，超了只留最后这段
 * @param {string} [opts.prompt] 自定义提示词；留空用 {@link DEFAULT_SUMMARY_PROMPT}
 * @param {Function} [opts.fetchImpl] 换掉 fetch（自检/代理用）
 * @param {Function} [opts.log]
 */
export function createHttpSummarizer(opts) {
  const {
    baseUrl,
    apiKey,
    model,
    maxInputChars = 60_000,
    maxTokens = 900,
    temperature = 0.3,
    timeoutMs = 120_000,
    prompt = '',
    fetchImpl = globalThis.fetch,
    log = () => {},
  } = opts ?? {}

  return async function summarize(transcript, ctx = {}) {
    if (!apiKey) {
      throw new Error('没配摘要模型的 apiKey（summary.apiKey / GROUP_FEED_SUMMARY_KEY / DEEPSEEK_API_KEY）')
    }
    if (typeof fetchImpl !== 'function') throw new Error('这个 node 没有 fetch，请用 summary 注入自己的摘要器')

    const body = String(transcript ?? '')
    // 只留最后一段：一天聊了几万字的时候，最近的那部分才是"明天还接得上的"部分。
    const input = body.length > maxInputChars ? `（更早的内容已省略）\n${body.slice(-maxInputChars)}` : body
    const head = ctx.title ? `【会话：${ctx.title}】\n` : ''
    const res = await fetchImpl(`${String(baseUrl).replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: prompt || DEFAULT_SUMMARY_PROMPT },
          { role: 'user', content: `${head}${input}` },
        ],
        max_tokens: maxTokens,
        temperature,
        stream: false,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) throw new Error(`摘要接口 ${res.status} ${String(await res.text()).slice(0, 200)}`)
    const json = await res.json()
    const text = String(json?.choices?.[0]?.message?.content ?? '').trim()
    if (!text) throw new Error('摘要接口返回空')
    log(`摘要 ${ctx.key ?? ''} 正文 ${body.length} 字 → ${text.length} 字`)
    return text
  }
}
