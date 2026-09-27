// 编排层：把攒批缓冲、投喂出口（sink）、日结、状态文件、定时器串起来。
//
// 这里不碰任何通道协议，也不自己读会话轨迹 —— 那两件事都是通道插件的活儿，
// 通过 `sink` 交进来（约定了五个方法，见 index.js 顶部注释）。
//
// 时间一律走 `now()`（可注入）：自检里给个假时钟，"等了 40 分钟"就能在毫秒内走完。
import { createBufferStore } from './buffer.js'
import { digestFileOf, runDailyDigest } from './digest.js'
import { readState, writeState } from './state.js'
import { isDigestDue, localDate } from './time.js'

/** 允许传 Date、毫秒数、或什么都不传（用 now()）。 */
function msOf(v, fallback) {
  if (v instanceof Date) return v.getTime()
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

function errText(e) {
  return String(e?.message ?? e).slice(0, 200)
}

/**
 * @param {object} opts
 * @param {object} opts.config      {@link import('./config.js').resolveConfig} 的结果
 * @param {() => object|null} opts.sinkOf  惰性取投喂出口（通道插件可能后加载 / 热重载换过）
 * @param {(text: string, ctx: object) => Promise<string>} opts.summarize 摘要器
 * @param {string} opts.stateFile   状态文件路径
 * @param {(dir: string) => void} opts.mkdirp
 * @param {(file: string, text: string) => void} opts.writeFile
 * @param {() => number} opts.now
 * @param {(...a: unknown[]) => void} opts.log
 */
export function createGroupFeed(opts) {
  const { config, sinkOf, summarize, stateFile, mkdirp, writeFile, now, log } = opts
  const store = createBufferStore({
    min: config.feed.min,
    windowSeconds: config.feed.windowMinutes * 60,
    textMax: config.feed.textMax,
    linesMax: config.feed.linesMax,
    bufferMax: config.feed.bufferMax,
    lineMax: config.feed.lineMax,
  })

  let state = readState(stateFile)
  /** 投喂/日结的账。出问题时不用猜，`status()` 一看就知道卡在哪一环。 */
  const stat = { notes: 0, fed: 0, blocked: 0, digests: 0, digestFailures: 0 }
  let digesting = false
  let warnedNoSink = false
  let warnedNoDigestSink = false

  function sink() {
    try {
      return sinkOf() ?? null
    } catch {
      return null
    }
  }

  function titleOf(s, key) {
    try {
      return String(s?.title?.(key) ?? key)
    } catch {
      return key
    }
  }

  /** 还挂着几段没被读到的。通道答不上来时当 0 —— 不能用"读不到"当成"挂满了"把投喂永久堵死。 */
  function pendingOf(s, key) {
    try {
      const n = Number(s?.pending?.(key))
      return Number.isFinite(n) && n > 0 ? n : 0
    } catch {
      return 0
    }
  }

  /**
   * 试着投一段。
   * @returns 'fed' | 'not-due' | 'pending-full' | 'inject-failed' | 'empty' | 'no-sink'
   */
  function tryFlush(key, at, force = false) {
    const s = sink()
    if (!s || typeof s.inject !== 'function') {
      if (!warnedNoSink) {
        warnedNoSink = true
        log(`还没有投喂出口（服务 '${config.sink}' 不存在）——群消息先攒着，投不出去。`)
      }
      return 'no-sink'
    }
    warnedNoSink = false
    warnedNoDigestSink = false
    if (!force) {
      const d = store.dueFor(key, at)
      if (!d.due) return 'not-due'
    }
    // 攒够/超时都不算数：她已经挂着好几段没读，再投只是把 @ 那一轮的输入撑爆。
    // 缓存继续留着，等她读掉一段再投（这一段不会丢）。
    const pend = pendingOf(s, key)
    if (pend >= config.feed.maxPending) {
      stat.blocked++
      return 'pending-full'
    }
    const r = store.render(key, titleOf(s, key))
    if (!r) return 'empty'
    let ok = false
    try {
      ok = s.inject(key, r.text) === true
    } catch (e) {
      log(`投喂 ${key} 报错：${errText(e)}`)
    }
    // 投不进去就把攒的留着：下一轮重投的代价，比丢一段消息小得多。
    if (!ok) {
      stat.blocked++
      return 'inject-failed'
    }
    store.drop(key)
    stat.fed++
    log(`群动态投喂 ${key}（${r.count}/${r.total} 条${r.cut ? '，更早的略' : ''}）`)
    return 'fed'
  }

  /** 群里来了一条非 @ 的消息。返回这个会话现在攒了几条。 */
  function note(key, who, text, at) {
    if (!config.feed.enabled) return 0
    const n = store.note(key, who, text, msOf(at, now()))
    if (n) stat.notes++
    return n
  }

  /** 立刻投（跳过"够不够 25 条 / 等没等够 40 分钟"的判定，但"挂满 3 段"这道闸还在）。 */
  function flush(key, at) {
    const t = msOf(at, now())
    const keys = key ? [String(key)] : store.keys()
    const results = {}
    let fed = 0
    for (const k of keys) {
      const r = tryFlush(k, t, true)
      results[k] = r
      if (r === 'fed') fed++
    }
    return { fed, results }
  }

  /**
   * 立刻做一次日结（不看时刻）。手动触发（比如给个 `/digest` 命令）走这里。
   * 日期一样落盘，所以做完之后当天的定时任务不会再做一遍。
   */
  async function digest(at) {
    const t = msOf(at, now())
    const date = localDate(new Date(t))
    // 已经在跑就直说。tick 每 60 秒一次，而摘要可能跑好几分钟 ——
    // 不挡的话会叠起两批：同一批会话被摘两遍，甚至被清两遍。
    if (digesting) return { busy: true, date, file: digestFileOf(config.digestDir, date), written: false, items: [] }

    const s = sink()
    // 一个会话都看不见（出口还没挂上）的时候，什么都不做、也**不许记日期**。
    // 记了就等于白白跳过一天：等通道插件起来的时候，今天这份日结已经"做过了"。
    if (!s) {
      if (!warnedNoDigestSink) {
        warnedNoDigestSink = true
        log('还没有投喂出口，读不到任何会话 —— 这次日结先不做（也不记日期，等出口上来再说）')
      }
      return { date, file: digestFileOf(config.digestDir, date), written: false, items: [], skipped: 'no-sink' }
    }

    // 先把日期记下来再动手：摘要失败时会话没清、内容还在，明天照样摘得到；
    // 而同一批会话一分钟重试一次，只会反复烧摘要钱。跑挂了明天再说。
    state = { ...state, lastDigestDate: date, lastDigestAt: new Date(t).toISOString() }
    writeState(stateFile, state)

    const hasTranscript = typeof s?.transcript === 'function'
    digesting = true
    try {
      const report = await runDailyDigest(
        {
          keys: () => (typeof s?.keys === 'function' ? s.keys() : []),
          title: (key) => titleOf(sink(), key),
          // 通道没给 transcript 就不给这个函数 —— 上层会走"读不到内容，不清会话"那条路。
          // 传个返回空串的函数反而危险：空内容会被当成"今天没什么可整理的"，会话就清了。
          // 同理，读到一半出口掉线也要抛（抛 = kept = 不清），绝不能返回空串。
          transcript: hasTranscript
            ? (key) => {
                const live = sink()
                if (typeof live?.transcript !== 'function') throw new Error('投喂出口掉线了，读不到当天内容')
                return live.transcript(key)
              }
            : undefined,
          summarize,
          reset: (key) => sink()?.reset?.(key) === true,
          digestDir: config.digestDir,
          minChars: config.digest.minChars,
          mkdirp,
          writeFile,
          log,
        },
        new Date(t),
      )
      stat.digests++
      if (report.written) {
        state = { ...state, lastDigestFile: report.file }
        writeState(stateFile, state)
      } else {
        stat.digestFailures++
      }
      return report
    } catch (e) {
      // 编排层自己炸了（基本只可能是注入的依赖抛了）：记一笔，别把 tick 带下水。
      stat.digestFailures++
      log(`日结失败：${errText(e)}`)
      return { date, file: digestFileOf(config.digestDir, date), written: false, writeError: errText(e), items: [] }
    } finally {
      digesting = false
    }
  }

  /** 心跳：先把到点的群动态投出去，再看该不该日结。 */
  async function tick(at) {
    const t = msOf(at, now())
    if (config.feed.enabled) {
      for (const key of store.keys()) tryFlush(key, t)
    }
    if (!config.digest.enabled) return null
    const due = isDigestDue({
      now: new Date(t),
      at: config.digest.at,
      catchUpUntilHour: config.digest.catchUpUntilHour,
      lastDate: state.lastDigestDate,
    })
    if (!due) return null
    return digest(t)
  }

  let timer = null

  function stop() {
    if (timer) clearInterval(timer)
    timer = null
  }

  /** 起内部定时器。默认开；`autoTick: false` 时不动作（自检和嵌入别人的进程时用）。 */
  function start() {
    if (timer || !config.autoTick) return stop
    // 最短 5 秒：再密也没意义，判定精度本来就是分钟级，白白唤醒进程。
    const ms = Math.max(5, config.tickSeconds) * 1000
    timer = setInterval(() => {
      void tick().catch((e) => log(`tick 出错：${errText(e)}`))
    }, ms)
    // 我们是插件，不能拽着宿主的进程不让退。
    timer.unref?.()
    return stop
  }

  /** 现在什么状态（人问"投喂到底在不在跑"时看这个）。 */
  function status() {
    const buffered = {}
    for (const k of store.keys()) buffered[k] = store.length(k)
    return {
      feed: {
        enabled: config.feed.enabled,
        min: config.feed.min,
        windowMinutes: config.feed.windowMinutes,
        maxPending: config.feed.maxPending,
        buffered,
        notes: stat.notes,
        fed: stat.fed,
        blocked: stat.blocked,
      },
      digest: {
        enabled: config.digest.enabled,
        at: config.digest.at,
        catchUpUntilHour: config.digest.catchUpUntilHour,
        minChars: config.digest.minChars,
        lastDate: state.lastDigestDate,
        lastAt: state.lastDigestAt,
        lastFile: state.lastDigestFile,
        digests: stat.digests,
        failures: stat.digestFailures,
        running: digesting,
      },
      sink: sink() ? 'ok' : 'missing',
    }
  }

  return { note, flush, digest, tick, status, start, stop, stat }
}
