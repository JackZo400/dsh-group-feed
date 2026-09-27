// 日结编排：对每个会话「先摘要成文件、再清会话」。
//
// 顺序是这个文件里唯一真正重要的东西，两处顺序都不能动：
//
//   1. **先摘要，后清会话。** 摘要失败的会话一个字都不许动 —— 宁可不整理、多留一天，
//      也不能出现"会话没了、摘要也没有"的情况。话丢了是找不回来的。
//   2. **先落盘，后清会话。** 所有会话的摘要先写进当天的 md，写成功了才回头清会话。
//      如果先清后写（或边清边写），写到一半磁盘满了 / 目录没权限，就正好把唯一一份
//      记录丢在内存里，进程一退就没了。
//
// 这个文件只做编排：读原文、写文件、摘要、清会话全是注入进来的（deps），
// 所以自检能用假的摘要器 + 假的 reset，把"失败不清"那条路真的走一遍。
import { clockOf, localDate } from './time.js'

/** 摘要都回来了，但文件没写成功时，会话一律不许清。 */
const KEPT_BY_WRITE = '摘要文件没写成功，所以这个会话没清'

function err(e) {
  return String(e?.message ?? e).slice(0, 200)
}

/** 当天日结文件放哪。 */
export function digestFileOf(digestDir, date) {
  return `${String(digestDir).replace(/[/\\]+$/, '')}/${date}.md`
}

function statusText(it) {
  // kept 一律写成"没清"，别写成"已开新"——这是整个文件里最不能被读错的一行。
  if (it.status === 'kept') return '⚠️ 摘要失败，会话没清'
  if (it.writeBlocked) return '⚠️ 摘要没落盘，会话没清'
  // 落盘那一刻还没轮到清会话（顺序不能反），所以第一版按"计划"写；
  // 真清的时候没清成，会在清完之后补写一遍，那时这里才会变成 ⚠️。
  if (it.attempted && !it.cleared) return '⚠️ 摘要写好了，但会话没清掉'
  return it.status === 'empty' ? '⏭️ 没几句话，直接开了新会话' : '✅ 整理完、会话已开新'
}

/** 拼当天那份 markdown。给人看，也给下一个跑日结的人排查用。 */
export function renderDigestMarkdown({ date, stamp, items }) {
  const lines = [
    `# 群日结 · ${date}`,
    '',
    `（${stamp} 自动整理：把每个会话当天的话压成一段摘要，然后开新会话。`,
    '摘要失败的那个会话不清 —— 宁可多留一天，也不丢话。）',
    '',
  ]
  if (!items.length) lines.push('（今天没有需要整理的会话。）', '')
  for (const it of items) {
    lines.push(`## ${it.title} · ${it.key}`)
    lines.push(`- 状态：${statusText(it)}`)
    lines.push(`- 字数：正文 ${it.chars} → 摘要 ${it.summaryChars}`)
    if (it.note) lines.push(`- 备注：${it.note}`)
    lines.push('')
    lines.push(it.summary || '（今天这个会话没什么可整理的）')
    lines.push('')
  }
  return lines.join('\n')
}

/**
 * 跑一次日结。
 *
 * @param {object} deps
 * @param {() => string[]} deps.keys            要整理的会话
 * @param {(key: string) => string} deps.title  显示名（日志和标题用）
 * @param {(key: string) => string|Promise<string>} deps.transcript 这个会话当天的原文（通道提供）
 * @param {(text: string, ctx: object) => Promise<string>} deps.summarize 摘要器（失败请抛错）
 * @param {(key: string) => boolean} deps.reset 清会话（= /new），成功返回 true
 * @param {string} deps.digestDir
 * @param {(dir: string) => void} deps.mkdirp
 * @param {(file: string, text: string) => void} deps.writeFile 写不进去请抛错
 * @param {(msg: string) => void} [deps.log]
 * @param {number} [deps.minChars] 少于这么多字就不花摘要钱，直接开新会话（默认 40）
 * @param {Date} [now]
 */
export async function runDailyDigest(deps, now = new Date()) {
  const date = localDate(now)
  const stamp = `${date} ${clockOf(now.getTime())}`
  const file = digestFileOf(deps.digestDir, date)
  const minChars = Number.isFinite(Number(deps.minChars)) ? Number(deps.minChars) : 40
  const log = deps.log ?? (() => {})
  const keys = [...new Set((deps.keys?.() ?? []).map((k) => String(k ?? '').trim()).filter(Boolean))]
  const items = []

  for (const key of keys) {
    const title = typeof deps.title === 'function' ? String(deps.title(key) ?? key) : key
    /** status: done=整理好了 / empty=没几句话 / kept=出了岔子，这个会话不许动 */
    const item = {
      key,
      title,
      status: 'done',
      chars: 0,
      summaryChars: 0,
      summary: '',
      cleared: false,
      /** 走到过"清会话"这一步没有（用来区分"还没轮到"和"清了但没清成"） */
      attempted: false,
      /** 摘要没落盘（这种情况一个会话都不许清） */
      writeBlocked: false,
      note: '',
    }
    items.push(item)

    if (typeof deps.transcript !== 'function') {
      item.status = 'kept'
      item.note = '通道没提供 transcript（读不到当天内容），这个会话不清'
      continue
    }

    let transcript = ''
    try {
      transcript = String((await deps.transcript(key)) ?? '')
    } catch (e) {
      item.status = 'kept'
      item.note = `当天记录读不出来：${err(e)}`
      continue
    }
    item.chars = transcript.length

    // 就一两句寒暄的会话，不值得花一次摘要的钱；内容本来也没什么可留下的。
    if (transcript.replace(/\s/g, '').length < minChars) {
      item.status = 'empty'
      item.note = `不到 ${minChars} 字，不值得花一次摘要钱，直接开新会话`
      continue
    }

    try {
      const summary = String((await deps.summarize(transcript, { key, title, date })) ?? '').trim()
      // 空摘要当成失败：清掉会话之后没有任何东西留下，那是纯丢话。
      if (!summary) throw new Error('摘要回来是空的')
      item.summary = summary
      item.summaryChars = summary.length
    } catch (e) {
      item.status = 'kept'
      item.note = `摘要没成功（${err(e)}），这个会话一个字节都没清`
    }
  }

  // ---- 先落盘 ----
  let written = false
  let writeError = ''
  try {
    deps.mkdirp(deps.digestDir)
    deps.writeFile(file, renderDigestMarkdown({ date, stamp, items }))
    written = true
  } catch (e) {
    writeError = err(e)
    log(`日结文件写不进去：${writeError}`)
  }

  // ---- 再清会话 ----
  for (const it of items) {
    if (it.status === 'kept') continue // ← 摘要失败的那个会话，一个字节都不许清
    if (!written) {
      it.writeBlocked = true
      it.note = KEPT_BY_WRITE
      continue
    }
    it.attempted = true
    try {
      it.cleared = deps.reset(it.key) === true
      if (!it.cleared) it.note = '清会话没成功（通道那边返回了假值）'
    } catch (e) {
      it.cleared = false
      it.note = `清会话报错：${err(e)}`
    }
    log(`日结 ${it.key} status=${it.status} 正文${it.chars}字 摘要${it.summaryChars}字 清会话=${it.cleared}`)
  }

  // 清完之后如果有"说好了开新会话、结果没开成"的，把文件补写一遍 ——
  // 上面那一版是先落盘才清的（顺序不能反），所以这一版只是补结果，不是重来。
  // 补写失败也就那样：报告和日志里都有，那份文件顶多少一句备注。
  if (written && items.some((it) => it.attempted && !it.cleared)) {
    try {
      deps.writeFile(file, renderDigestMarkdown({ date, stamp, items }))
    } catch (e) {
      log(`日结文件补写失败（真实结果见日志）：${err(e)}`)
    }
  }

  log(`日结完成：${file}（${items.length} 个会话，落盘=${written}）`)
  return { date, stamp, file, written, writeError, items }
}
