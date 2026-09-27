// 攒批缓冲 + 阈值判定 + render（把一堆消息拼成"人话"）。
//
// 这个文件里没有任何 IO / 定时器 / 网络：时间由调用方给（`at` 是毫秒数），投喂由调用方做。
// 好处是自检可以拿假时钟把"攒够 25 条 / 等了 40 分钟 / 挂满 3 段"这几条路一条条走完，
// 秒级、不联网、不用真等 40 分钟。
import { clockOf } from './time.js'

/** 压成一行并掐长度。换行和连续空白对"群里在聊什么"没有信息量，留着只会撑爆额度。 */
export function oneLine(text, max = 200) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim()
  return s.length > max ? s.slice(0, max) : s
}

/**
 * 建一个攒批仓库。
 *
 * @param {object} cfg
 * @param {number} cfg.min            攒够多少条就投
 * @param {number} cfg.windowSeconds  或者说最多等多少秒
 * @param {number} cfg.textMax        一段最多多少字
 * @param {number} cfg.linesMax       一段最多多少条
 * @param {number} cfg.bufferMax      每个会话缓存上限（超了丢最旧的）
 * @param {number} cfg.lineMax        单条消息落缓存前的上限
 */
export function createBufferStore(cfg) {
  const { min, windowSeconds, textMax, linesMax, bufferMax, lineMax } = cfg
  /** key → { lines: [{t, text}], firstAt, lastAt } */
  const bufs = new Map()

  /** 群里来了一条非 @ 的消息，攒着。返回这个会话现在攒了几条（0 = 没要）。 */
  function note(key, who, text, at) {
    const k = String(key ?? '').trim()
    if (!k) return 0
    const body = oneLine(text, lineMax)
    if (!body) return 0
    const b = bufs.get(k) ?? { lines: [], firstAt: at, lastAt: at }
    b.lines.push({ t: at, text: `${oneLine(who, 40) || '某人'}: ${body}` })
    // 缓存满了丢最旧的：这些消息本来只是"背景"，淹掉的是最久远的那头，不是最新的。
    if (b.lines.length > bufferMax) b.lines.splice(0, b.lines.length - bufferMax)
    b.lastAt = at
    bufs.set(k, b)
    return b.lines.length
  }

  function length(key) {
    return bufs.get(key)?.lines.length ?? 0
  }

  function keys() {
    return [...bufs.keys()]
  }

  /**
   * 到点没有：够条数，或者等够时间。
   * 两个条件都返回，是为了日志里能说清"这次是因为什么投的"——调阈值的时候全靠这句话。
   */
  function dueFor(key, now) {
    const b = bufs.get(key)
    if (!b || !b.lines.length) return { due: false, enough: false, waited: false, count: 0 }
    const enough = b.lines.length >= min
    const waited = now - b.firstAt >= windowSeconds * 1000
    return { due: enough || waited, enough, waited, count: b.lines.length }
  }

  /**
   * 拼成一段人话。**从最新往旧取**，撞上任何一条上限就停 ——
   * 也就是说丢掉的是最早的、保住的是最新的。理由很实际：接话要接的是刚才那句，
   * 三段以前的寒暄早就不相干了。
   */
  function render(key, title = key) {
    const b = bufs.get(key)
    if (!b || !b.lines.length) return null
    const picked = []
    let len = 0
    for (let i = b.lines.length - 1; i >= 0; i--) {
      const line = b.lines[i]
      if (picked.length >= linesMax) break
      if (len + line.text.length > textMax) break
      picked.unshift(line)
      len += line.text.length + 1
    }
    // 极端配置（textMax 比单条上限还小）下有可能一条都放不进去。那样也别投一个空壳出去：
    // 至少带上最新那条，让 Agent 知道"刚才有人在说话"。
    if (!picked.length) picked.push(b.lines[b.lines.length - 1])

    const cut = picked.length < b.lines.length
    const from = clockOf(picked[0].t)
    const to = clockOf(picked[picked.length - 1].t)
    const text = [
      `【群里刚在聊 · ${title} · ${from}–${to}（${picked.length} 条${cut ? '，更早的略' : ''}）】`,
      '（这是背景，不用回这条；有人 @ 你的时候自然接上）',
      ...picked.map((l) => l.text),
    ].join('\n')
    return { text, count: picked.length, total: b.lines.length, cut, from, to, chars: len }
  }

  /** 拿走一段（投出去之后调用；投失败就别调用它，攒着下次再来）。 */
  function drop(key) {
    bufs.delete(key)
  }

  function clear() {
    bufs.clear()
  }

  return { note, length, keys, dueFor, render, drop, clear }
}
