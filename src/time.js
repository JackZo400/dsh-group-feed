// 时间这块只做三件事：本地日期、本地时分、以及"现在该不该做日结"。
//
// 为什么不用 `toLocaleDateString('sv-SE')` 那个偏方（它能一行拿到 YYYY-MM-DD）：
// 结果依赖 node 的 ICU。哪天跑在一个 `--with-intl=none` 的构建上，格式就悄悄变了，
// 而这里的日期是**状态文件的键**——格式一变，今天就会被当成"没做过"，日结再跑一遍，
// 再清一次会话。这种账不能赌在一个 locale 的巧合上。

/** 本地日期 YYYY-MM-DD。用本地时间而不是 UTC：日结是"凌晨四点"这种人类时钟的事。 */
export function localDate(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

/** 本地 HH:MM（投喂段落头上写的"从几点聊到几点"）。 */
export function clockOf(ts) {
  const d = new Date(ts)
  const p = (n) => String(n).padStart(2, '0')
  return `${p(d.getHours())}:${p(d.getMinutes())}`
}

/** '04:10' → 250（当天第几分钟）。写歪了退回 04:10，别让一个手滑的配置把日结废掉。 */
export function minutesOfDay(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm ?? '').trim())
  if (!m) return 4 * 60 + 10
  const h = Number(m[1])
  const min = Number(m[2])
  if (h > 23 || min > 59) return 4 * 60 + 10
  return h * 60 + min
}

/**
 * 现在到点了吗？
 *
 * 三个条件缺一不可：
 *   1. 今天还没做过（状态文件里的日期说了算 —— 重启不重复做，也不会重复花摘要那笔钱）
 *   2. 已经过了设定时刻（04:10 之前不做）
 *   3. 还在补跑窗口里（默认 08:00 之前）。进程昨晚没跑、今早九点才起来，那就今天不做了：
 *      宁可少做一次，也不要在白天把人正在用的会话清掉。
 */
export function isDigestDue({ now = new Date(), at = '04:10', catchUpUntilHour = 8, lastDate = '' } = {}) {
  if (lastDate && lastDate === localDate(now)) return false
  const mins = now.getHours() * 60 + now.getMinutes()
  if (mins < minutesOfDay(at)) return false
  return now.getHours() < catchUpUntilHour
}
