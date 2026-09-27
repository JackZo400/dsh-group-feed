/**
 * dsh-group-feed —— 让 Agent 在群里**不当聋子**，又不用为每一句话醒一次。
 *
 * 群里一个 Agent 通常只在被 @ 时才醒。问题是它醒来时完全不知道刚才在聊什么，
 * 于是接不上话、答得驴唇不对马嘴。这个插件管两件事：
 *
 * **1. 攒批投喂。** 非 @ 的消息不唤醒模型、不花钱，先攒着；攒够 N 条（默认 25）
 *    或等了 T 分钟（默认 40），合成一段挂进那个会话的**上下文**（`sink.inject`，
 *    零 token、不唤醒模型）。等它下次真被 @ 的时候一起读到。
 *    · 为什么不每条都投给模型：群里绝大多数消息不是给它的，逐条喂 ≈ 30 倍的钱。
 *    · 为什么用 inject 而不是"再触发一轮"：后者每投一次就烧一次调用，
 *      inject 只是往下一轮的输入里塞几行字，没人被唤醒。
 *
 * **2. 每日日结。** 每天固定时刻（默认 04:10）把每个会话当天的内容压成一段 markdown
 *    摘要落盘，然后把那个会话开新的。摘要失败的那个会话**一个字都不许清** ——
 *    宁可不整理，也不丢话。日结文件本身就是"昨天群里发生了什么"的那份记录。
 *
 * **这个插件不认识任何聊天协议。** 它只认一个"会话 key"（`group:demo` 这种字符串）：
 *    · 进来的方向：通道插件收到非 @ 的消息 → `ctx.get('groupFeed').note(key, who, text)`
 *    · 出去的方向：通道插件实现下面这个 sink，注册成 cordis 服务（默认名 `groupFeedSink`），
 *      或者在运行时 `ctx.get('groupFeed').attach(sink)` 挂上来
 *
 * ```js
 * // 通道插件要实现的 sink（六个方法都是"能答就答"，答不了按注释里的兜底走）
 * const sink = {
 *   inject(key, text) -> boolean   // 把一段背景挂进那个会话的上下文（不唤醒模型）；成功 true
 *   pending(key) -> number         // 那个会话里还挂着几段没被读到的（答不上来返回 0）
 *   reset(key) -> boolean          // 清会话 = 开新会话；没清成请返回 false
 *   keys() -> string[]             // 现在有内容的会话（日结整理哪些）
 *   transcript(key) -> string      // 那个会话当天的原文（日结用）。**没有就别提供这个函数**，
 *                                  //   插件会退成"读不到内容，不清会话"，比清错了强
 *   title?(key) -> string          // 显示名，日志和日结标题用
 * }
 * ```
 *
 * 出口：
 *   · 服务 `groupFeed`：`note / flush / digest / status / tick / attach`
 *   · 日结文件：`<dir>/digest/<YYYY-MM-DD>.md`（默认 `<工作目录>/.group-feed/digest/`）
 *   · 状态文件：`<dir>/state.json`（只记"日结今天做过没有"，重启不重复做）
 *
 * 为什么不注册工具：这套东西的输入是"群里别人说的话"，不是模型提出的问题；
 * 它唯一值得模型看见的产出（日结）本来就该出现在下一轮的上下文里。
 * 想人肉看一眼，读日结文件或者 `status()` 就够了 —— 少一个工具就少一份常驻的提示词开销。
 *
 * @module dsh-group-feed
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { DEFAULTS, resolveConfig } from './src/config.js'
import { createGroupFeed } from './src/feed.js'
import { stateFileOf } from './src/state.js'
import { createHttpSummarizer } from './src/summarize.js'

/** Cordis 插件名。 */
export const name = 'dsh-group-feed'

// 刻意不写 `export const inject = [...]`：
// 投喂出口是**可选**依赖（没通道插件时，攒批照样能跑、日结文件照样能写），
// 而 cordis 的 inject 是"缺了就不加载"。真写成 inject: ['groupFeedSink']，
// 没装通道插件的机器上这个插件会直接不启动，排查起来还以为是没装上。
// 所以出口是惰性解析的：每次用的时候现取，取不到就攒着（见 src/feed.js）。

export { DEFAULTS }

export function apply(ctx, rawConfig) {
  const raw = rawConfig ?? {}
  const config = resolveConfig(raw)

  // 直接写 stderr，不走 ctx.logger —— cordis 的 logger 默认只挂一个内存环形缓冲，
  // info 既不落文件也不上屏，插件看着像根本没加载。
  const log = (...args) => {
    try {
      process.stderr.write(`${new Date().toISOString()} [dsh-group-feed] ${args.join(' ')}\n`)
    } catch {
      // stderr 都没了就算了
    }
  }

  // 这三样允许从配置里注入（自检、嵌进别的进程、换成本地模型时用）。
  // 从 rawConfig 上取而不是从 resolveConfig 的结果上取：函数不是配置项，
  // 不该混进那套"每个字段都过一遍 num()"的归一化里。
  const nowFn = typeof raw.now === 'function' ? raw.now : Date.now
  const summarize =
    typeof raw.summarize === 'function'
      ? raw.summarize
      : createHttpSummarizer({ ...config.summary, log })

  /** 运行时挂上来的出口（attach 用），优先于服务查找。 */
  let attached = null
  const sinkOf = () => {
    if (attached) return attached
    try {
      return ctx.get?.(config.sink) ?? null
    } catch {
      return null
    }
  }

  const feed = createGroupFeed({
    config,
    sinkOf,
    summarize,
    stateFile: stateFileOf(config.dir),
    mkdirp: (dir) => mkdirSync(dir, { recursive: true }),
    writeFile: (file, text) => writeFileSync(file, text),
    now: nowFn,
    log,
  })

  ctx.provide('groupFeed', {
    /** 群里来了一条非 @ 的消息。零成本，放心调。返回这个会话现在攒了几条。 */
    note: (key, who, text, at) => feed.note(key, who, text, at),
    /** 立刻把攒着的投出去（跳过条数与等待判定）。通道知道"它刚读完"时调。 */
    flush: (key, at) => feed.flush(key, at),
    /** 立刻做一次日结（不看时刻）。做完当天不会再做第二遍。 */
    digest: (at) => feed.digest(at),
    /** 手动推一次心跳（自检 / 嵌入别人的定时器时用）。 */
    tick: (at) => feed.tick(at),
    /** 现在什么状态：攒了多少、投了几段、日结上次什么时候跑的。 */
    status: () => feed.status(),
    /** 运行时挂投喂出口（通道插件比我们晚加载时用）。传 null 摘掉。 */
    attach: (sink) => {
      attached = sink ?? null
      return attached
    },
  })
  log(`已暴露服务 groupFeed（出口服务名 '${config.sink}'，现在${sinkOf() ? '在' : '还没挂上'}）`)

  // 定时器交给 ctx.effect 管：插件卸载 / 热重载时会被收走。
  // 不这么干的话，每重载一次就多一个定时器在后台跑，攒批会被重复投喂。
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => feed.start(), 'dsh-group-feed tick')
  } else {
    feed.start()
  }

  log(
    `就绪：投喂${config.feed.enabled ? '开' : '关'}（${config.feed.min} 条 / ${config.feed.windowMinutes} 分钟，` +
      `最多挂 ${config.feed.maxPending} 段，单段 ${config.feed.textMax} 字 / ${config.feed.linesMax} 行，` +
      `buffer ${config.feed.bufferMax} 条）；日结${config.digest.enabled ? '开' : '关'}（每天 ${config.digest.at}，` +
      `上次 ${feed.status().digest.lastDate || '没跑过'}）；目录 ${config.dir}`,
  )
}
