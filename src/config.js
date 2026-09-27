// 配置与默认值 —— 默认值就是线上实跑的那一套：25 条 / 40 分钟 / 最多挂 3 段 /
// 单段 1200 字 / 40 行 / buffer 80 条 / 每天 04:10。
//
// 为什么旋钮都堆在这一个文件里：这些数字是互相牵制的（linesMax 调大，先撞上的往往是
// textMax；bufferMax 调大，超时投喂的等待时间就变长）。散在各处就没法一眼看出
// "现在到底按什么规则攒批"，出事时只能靠猜。
import { join } from 'node:path'

/**
 * 读一个「正数」配置：读不出来就退回默认。
 *
 * 刻意不返回 NaN —— NaN 参与比较永远是 false（`n >= NaN` 恒假），阈值会**静默失效**，
 * 表现成"插件在跑、日志也正常，就是永远不投喂"。这类坏最难查，所以在入口就掐掉：
 * 配置里手写 `min: '25条'` 这种错，宁可退回默认值，也别让它变成 NaN 流进去。
 */
export function num(raw, def) {
  const v = Number(raw)
  return Number.isFinite(v) && v > 0 ? v : def
}

/** 读开关：off / false / 0 / no 都算关；on / true / 1 / yes 都算开；别的值退回默认。 */
export function bool(raw, def) {
  if (raw === undefined || raw === null || raw === '') return def
  const s = String(raw).trim().toLowerCase()
  if (['off', 'false', '0', 'no', 'none', 'disable', 'disabled'].includes(s)) return false
  if (['on', 'true', '1', 'yes', 'enable', 'enabled'].includes(s)) return true
  return def
}

/** 默认配置。环境变量只是"懒得写配置文件"时的近路，cordis 里配的值优先级更高。 */
export const DEFAULTS = {
  /** 插件自己的工作目录：状态文件 + 日结文件默认都落这儿（会被自动创建）。 */
  dir: process.env.GROUP_FEED_DIR || join(process.cwd(), '.group-feed'),

  /** 日结写哪。留空 = `<dir>/digest`。 */
  digestDir: '',

  /** 内部 tick 的间隔（秒）。60 秒够用：攒批的判定精度本来就是分钟级。 */
  tickSeconds: num(process.env.GROUP_FEED_TICK, 60),

  /** 自己起 setInterval。嵌入别的进程（或自检里手动推时间）时设 false。 */
  autoTick: true,

  /**
   * 从哪个 cordis 服务上取「投喂出口」（见 README 的 sink 约定）。
   * 也可以运行时用 `ctx.get('groupFeed').attach(sink)` 直接挂上去 —— 通道插件比我们晚
   * 加载、或者热重载换过一次实现的时候，走 attach 更省事。
   */
  sink: process.env.GROUP_FEED_SINK || 'groupFeedSink',

  feed: {
    /** 投喂总开关。关掉 = note() 直接丢弃，一条都不攒（攒了也没人投，白占内存）。 */
    enabled: bool(process.env.GROUP_FEED, true),
    /** 攒够多少条就投。 */
    min: num(process.env.GROUP_FEED_MIN, 25),
    /** 或者最多等多少分钟就投（可以是小数，方便调）。 */
    windowMinutes: num(process.env.GROUP_FEED_WINDOW_MIN, 40),
    /** 同一会话还挂着几段没被读掉的群动态就先不投 —— 免得一次 @ 塞给她太多。 */
    maxPending: num(process.env.GROUP_FEED_MAXPEND, 3),
    /** 一段投喂最多多少字（超了只留最近的）。 */
    textMax: num(process.env.GROUP_FEED_MAX, 1200),
    /** 一段投喂最多多少条。 */
    linesMax: num(process.env.GROUP_FEED_LINES, 40),
    /** 每个会话的缓存上限（超了丢最旧的）。 */
    bufferMax: num(process.env.GROUP_FEED_BUF, 80),
    /** 单条消息落进缓存前先掐到多少字。200 保证一条长消息也不会独占整段投喂。 */
    lineMax: num(process.env.GROUP_FEED_LINE_MAX, 200),
  },

  digest: {
    /** 日结总开关。 */
    enabled: bool(process.env.GROUP_FEED_DIGEST, true),
    /** 每天几点做（本地时间 HH:MM）。 */
    at: process.env.GROUP_FEED_DIGEST_AT || '04:10',
    /**
     * 补跑窗口的上界（小时）。04:10 那会儿进程正好没在跑，只要还在这个点之前就补做。
     * 为什么要有上界：不定上界的话，某天晚上八点重启一次，就会突然把所有会话摘掉重开 ——
     * 会话是"人正在用的东西"，不能半夜以外的时间随便清。
     * 想改成别的时间点（比如 23:50），把它设成 24 就全天可补。
     */
    catchUpUntilHour: num(process.env.GROUP_FEED_CATCHUP_HOUR, 8),
    /**
     * 少于这么多字就不花摘要钱，直接开新会话。40 字这个门槛是"一两句寒暄"的量级：
     * 那种会话既没有信息，也不值得为它多留一天的上下文。
     */
    minChars: num(process.env.GROUP_FEED_DIGEST_MIN_CHARS, 40),
  },

  /** 摘要模型：任何 OpenAI 兼容的 `/chat/completions`（默认给了个便宜的）。 */
  summary: {
    baseUrl: process.env.GROUP_FEED_SUMMARY_URL || 'https://api.deepseek.com',
    apiKey: process.env.GROUP_FEED_SUMMARY_KEY || process.env.DEEPSEEK_API_KEY || '',
    model: process.env.GROUP_FEED_SUMMARY_MODEL || 'deepseek-chat',
    /** 喂进去的正文上限（字符）；太长就只留最后这一段。 */
    maxInputChars: num(process.env.GROUP_FEED_SUMMARY_MAX_IN, 60_000),
    maxTokens: num(process.env.GROUP_FEED_SUMMARY_MAX_TOKENS, 900),
    temperature: 0.3,
    timeoutMs: num(process.env.GROUP_FEED_SUMMARY_TIMEOUT, 120_000),
    /** 自定义摘要提示词；留空 = 用内置那份（见 src/summarize.js）。 */
    prompt: '',
  },
}

/**
 * 把用户给的（YAML 里手写的）配置和默认值合起来，顺手把每个数字过一遍 {@link num}。
 * 不这么干的话，`min: '25'`（字符串）能靠隐式转换碰巧跑对，`min: '二十五'` 就变成 NaN 了。
 */
export function resolveConfig(raw) {
  const r = raw ?? {}
  const rf = r.feed ?? {}
  const rd = r.digest ?? {}
  const rs = r.summary ?? {}
  const dir = r.dir ? String(r.dir) : DEFAULTS.dir
  return {
    dir,
    digestDir: r.digestDir ? String(r.digestDir) : join(dir, 'digest'),
    tickSeconds: num(r.tickSeconds, DEFAULTS.tickSeconds),
    autoTick: bool(r.autoTick, DEFAULTS.autoTick),
    sink: r.sink ? String(r.sink) : DEFAULTS.sink,
    feed: {
      enabled: bool(rf.enabled, DEFAULTS.feed.enabled),
      min: num(rf.min, DEFAULTS.feed.min),
      windowMinutes: num(rf.windowMinutes, DEFAULTS.feed.windowMinutes),
      maxPending: num(rf.maxPending, DEFAULTS.feed.maxPending),
      textMax: num(rf.textMax, DEFAULTS.feed.textMax),
      linesMax: num(rf.linesMax, DEFAULTS.feed.linesMax),
      bufferMax: num(rf.bufferMax, DEFAULTS.feed.bufferMax),
      lineMax: num(rf.lineMax, DEFAULTS.feed.lineMax),
    },
    digest: {
      enabled: bool(rd.enabled, DEFAULTS.digest.enabled),
      at: rd.at ? String(rd.at) : DEFAULTS.digest.at,
      catchUpUntilHour: num(rd.catchUpUntilHour, DEFAULTS.digest.catchUpUntilHour),
      minChars: num(rd.minChars, DEFAULTS.digest.minChars),
    },
    summary: {
      baseUrl: rs.baseUrl ? String(rs.baseUrl) : DEFAULTS.summary.baseUrl,
      apiKey: rs.apiKey !== undefined ? String(rs.apiKey) : DEFAULTS.summary.apiKey,
      model: rs.model ? String(rs.model) : DEFAULTS.summary.model,
      maxInputChars: num(rs.maxInputChars, DEFAULTS.summary.maxInputChars),
      maxTokens: num(rs.maxTokens, DEFAULTS.summary.maxTokens),
      temperature: Number.isFinite(Number(rs.temperature)) ? Number(rs.temperature) : DEFAULTS.summary.temperature,
      timeoutMs: num(rs.timeoutMs, DEFAULTS.summary.timeoutMs),
      prompt: rs.prompt ? String(rs.prompt) : DEFAULTS.summary.prompt,
    },
  }
}
