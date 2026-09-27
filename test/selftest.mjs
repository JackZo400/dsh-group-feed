/**
 * 逻辑自检 —— 不联网、不调模型、不真等 40 分钟。
 *
 * 时间、投喂、摘要、清会话全是注入的假货（假时钟 + 假 inject + 假摘要器），
 * 但状态文件与日结文件是**真写**的（写文件这条路必须真跑，不然"摘要失败不许清"
 * 就没法验）。每一格都是真断言，挂了 exit code 就是 1。
 *
 *   node test/selftest.mjs
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBufferStore } from '../src/buffer.js'
import { DEFAULTS, resolveConfig } from '../src/config.js'
import { runDailyDigest } from '../src/digest.js'
import { createGroupFeed } from '../src/feed.js'
import { emptyState, readState, stateFileOf, writeState } from '../src/state.js'
import { clockOf, isDigestDue, localDate, minutesOfDay } from '../src/time.js'

let pass = 0
const fails = []
function ok(name, cond, extra) {
  if (cond) pass++
  else fails.push(`${name}${extra ? '  → ' + extra : ''}`)
  console.log(`${cond ? '✓' : '✗'} ${name}`)
}
const eq = (name, got, want) => ok(name, got === want, `got=${JSON.stringify(got)} want=${JSON.stringify(want)}`)

// 假时钟的基准点：一律用本地时间构造，日结的"几点"是本地时钟的事。
const T0 = new Date(2026, 8, 28, 20, 0, 0).getTime() // 9/28 20:00
const T4AM = new Date(2026, 8, 28, 4, 10, 0).getTime() // 9/28 04:10
const TODAY = localDate(new Date(T0))
const LONG = 'alice: 明天八点开黑，房间号 1234，记得带耳机\nbob: 收到，我可能晚十分钟\n'.repeat(3)

const ROOT = mkdtempSync(join(tmpdir(), 'dsh-group-feed-'))
let seq = 0

/**
 * 一套假环境：假时钟、假投喂出口、假摘要器 + 真临时目录。
 * 每个 case 一个独立目录 —— 不然状态文件会串味，上一格"今天做过了"会把下一格带歪。
 */
function harness(over = {}) {
  const dir = join(ROOT, `case-${++seq}`)
  mkdirSync(dir, { recursive: true })
  const injected = []
  const resets = []
  const sessions = { ...(over.sessions ?? { 'group:demo': LONG }) }
  let pending = over.pending ?? 0
  let clock = over.clock ?? T0

  const sink = {
    inject: (key, text) => {
      injected.push({ key, text })
      return over.injectOk !== false
    },
    pending: () => pending,
    reset: (key) => {
      resets.push(key)
      return over.resetOk !== false
    },
    keys: () => Object.keys(sessions),
    title: (key) => `演示群(${key})`,
  }
  if (over.withTranscript !== false) sink.transcript = (key) => sessions[key] ?? ''

  const summaries = []
  const impl = over.summarize ?? (async (text) => `【摘要】${text.slice(0, 20)}`)
  const summarize = async (text, ctx) => {
    summaries.push({ key: ctx?.key, chars: text.length })
    return impl(text, ctx)
  }

  const feed = createGroupFeed({
    config: resolveConfig({ dir, autoTick: false, ...(over.config ?? {}) }),
    sinkOf: () => (over.noSink ? null : sink),
    summarize,
    stateFile: stateFileOf(dir),
    mkdirp: (d) => mkdirSync(d, { recursive: true }),
    writeFile: over.writeFile ?? ((f, t) => writeFileSync(f, t)),
    now: () => clock,
    log: () => {},
  })

  return {
    dir,
    feed,
    sink,
    injected,
    resets,
    summaries,
    sessions,
    digestDir: join(dir, 'digest'),
    stateFile: stateFileOf(dir),
    setClock: (t) => {
      clock = t
    },
    setPending: (n) => {
      pending = n
    },
    digestText: () => (existsSync(join(dir, 'digest', `${localDate(new Date(clock))}.md`)) ? readFileSync(join(dir, 'digest', `${localDate(new Date(clock))}.md`), 'utf8') : ''),
  }
}

/** 攒 n 条消息，每条隔 1 秒（免得都被算成同一时刻）。 */
function notes(feed, n, key = 'group:demo', at = T0) {
  for (let i = 1; i <= n; i++) feed.note(key, 'alice', `m${String(i).padStart(3, '0')}`, at + i * 1000)
}

// ===================== 默认值：必须和线上那套一致 =====================
console.log('\n— 默认值 —')
eq('默认 25 条', DEFAULTS.feed.min, 25)
eq('默认 40 分钟', DEFAULTS.feed.windowMinutes, 40)
eq('默认最多挂 3 段', DEFAULTS.feed.maxPending, 3)
eq('默认单段 1200 字', DEFAULTS.feed.textMax, 1200)
eq('默认单段 40 行', DEFAULTS.feed.linesMax, 40)
eq('默认 buffer 80 条', DEFAULTS.feed.bufferMax, 80)
eq('默认日结 04:10', DEFAULTS.digest.at, '04:10')
eq('默认补跑窗口 8 点前', DEFAULTS.digest.catchUpUntilHour, 8)
eq('40 分钟 = 2400 秒', DEFAULTS.feed.windowMinutes * 60, 2400)

// ===================== 配置归一化：坏值不许变成 NaN =====================
console.log('\n— 配置归一化 —')
const bad = resolveConfig({ feed: { min: '二十五', windowMinutes: -3, textMax: 0 }, digest: { at: '25:99' } })
eq('坏条数退回 25（不是 NaN）', bad.feed.min, 25)
eq('负数分钟退回 40', bad.feed.windowMinutes, 40)
eq('0 字上限退回 1200', bad.feed.textMax, 1200)
eq('坏时刻退回 04:10', minutesOfDay(bad.digest.at), 250)
ok('digestDir 空的时候落在 dir 下面', resolveConfig({ dir: '/tmp/x' }).digestDir === join('/tmp/x', 'digest'))
eq("'off' 是关", resolveConfig({ feed: { enabled: 'off' } }).feed.enabled, false)
eq("'on' 是开", resolveConfig({ feed: { enabled: 'on' } }).feed.enabled, true)

// ===================== 时间判定 =====================
console.log('\n— 日结时刻 —')
eq('04:09 不跑', isDigestDue({ now: new Date(2026, 8, 28, 4, 9), at: '04:10', lastDate: '' }), false)
eq('04:10 跑', isDigestDue({ now: new Date(2026, 8, 28, 4, 10), at: '04:10', lastDate: '' }), true)
eq('07:59 补跑', isDigestDue({ now: new Date(2026, 8, 28, 7, 59), at: '04:10', lastDate: '' }), true)
eq('08:00 过了窗口不跑', isDigestDue({ now: new Date(2026, 8, 28, 8, 0), at: '04:10', lastDate: '' }), false)
eq('今天做过了就不跑', isDigestDue({ now: new Date(2026, 8, 28, 5, 0), at: '04:10', lastDate: TODAY }), false)
eq('昨天做过的，今天照跑', isDigestDue({ now: new Date(2026, 8, 28, 5, 0), at: '04:10', lastDate: '2026-09-27' }), true)
eq('晚上八点绝不跑（怕白天清会话）', isDigestDue({ now: new Date(2026, 8, 28, 20, 0), at: '04:10', lastDate: '' }), false)
eq('本地日期格式', localDate(new Date(2026, 0, 5, 9, 0)), '2026-01-05')
eq('时刻格式化', clockOf(new Date(2026, 8, 28, 9, 5).getTime()), '09:05')

// ===================== 缓冲：上限与单条截断 =====================
console.log('\n— 缓冲 —')
const store = createBufferStore({ min: 25, windowSeconds: 2400, textMax: 1e9, linesMax: 80, bufferMax: 80, lineMax: 200 })
for (let i = 1; i <= 100; i++) store.note('g', 'alice', `m${String(i).padStart(3, '0')}`, T0 + i * 1000)
eq('缓存上限 80 条', store.length('g'), 80)
const storeBody = store.render('g', 't').text.split('\n').slice(2)
eq('丢的是最旧的（第一条已经是 m021）', storeBody[0], 'alice: m021')
eq('保住的是最新的（最后一条是 m100）', storeBody[79], 'alice: m100')

const s2 = createBufferStore({ min: 25, windowSeconds: 2400, textMax: 1200, linesMax: 40, bufferMax: 80, lineMax: 200 })
s2.note('g', 'bob', 'x'.repeat(500), T0)
eq('单条掐到 200 字（长消息不许独占一整段）', s2.render('g', 't').text.split('\n')[2].length, 'bob: '.length + 200)
eq('空白消息不加进缓存', s2.note('g', 'bob', '   \n  ', T0), 0)
eq('空白消息之后缓存还是 1 条', s2.length('g'), 1)
eq('没内容的会话不 render', s2.render('nope', 't'), null)
eq('没 key 的消息直接丢', s2.note('', 'bob', '喂', T0), 0)

// ===================== ① 不足 25 条且未超时 → 不注入 =====================
console.log('\n— ① 不到阈值不投 —')
{
  const h = harness()
  notes(h.feed, 24)
  await h.feed.tick(T0 + 30_000)
  eq('24 条 + 30 秒：一段都没投', h.injected.length, 0)
  eq('24 条还老老实实攒着', h.feed.status().feed.buffered['group:demo'], 24)
  eq('账上记着投了 0 段', h.feed.status().feed.fed, 0)

  // 或者"等够时间"：1 条 + 41 分钟
  const h2 = harness()
  h2.feed.note('group:demo', 'alice', '有人吗', T0)
  await h2.feed.tick(T0 + 39 * 60_000)
  eq('39 分钟还不投', h2.injected.length, 0)
  await h2.feed.tick(T0 + 41 * 60_000)
  eq('41 分钟投了（超时这条路）', h2.injected.length, 1)
}

// ===================== ② 攒够 25 条 → 投一次、buffer 清空 =====================
console.log('\n— ② 够 25 条就投 —')
{
  const h = harness()
  notes(h.feed, 25)
  await h.feed.tick(T0 + 40_000)
  eq('投了一段', h.injected.length, 1)
  eq('投给的是那个会话', h.injected[0]?.key, 'group:demo')
  eq('buffer 清空了', Object.keys(h.feed.status().feed.buffered).length, 0)
  const seg = String(h.injected[0]?.text ?? '')
  ok('段头写了标题和条数', seg.includes('演示群(group:demo)') && seg.includes('25 条'))
  ok('段里带上了最后一条', seg.includes('m025'))
  eq('投完不重复投', await h.feed.tick(T0 + 60_000).then(() => h.injected.length), 1)
}

// ===================== ③ 挂满 3 段 → 先攒着 =====================
console.log('\n— ③ 未读段数到上限就攒着 —')
{
  const h = harness({ pending: 3 })
  notes(h.feed, 25)
  await h.feed.tick(T0 + 40_000)
  eq('挂满 3 段：不投', h.injected.length, 0)
  eq('但一条都没丢，还在缓存里', h.feed.status().feed.buffered['group:demo'], 25)
  ok('账上记着被挡了一次', h.feed.status().feed.blocked >= 1)
  h.setPending(0)
  await h.feed.tick(T0 + 80_000)
  eq('它读掉之后立刻补上', h.injected.length, 1)
  eq('补上之后缓存才清', Object.keys(h.feed.status().feed.buffered).length, 0)
}

// ===================== ④ 单段超限 → 截断，保新丢旧 =====================
console.log('\n— ④ 截断：从最新往旧留 —')
{
  const h = harness()
  for (let i = 1; i <= 60; i++) h.feed.note('group:demo', 'alice', `${'x'.repeat(40)} [m${String(i).padStart(3, '0')}]`, T0 + i * 1000)
  await h.feed.tick(T0 + 90_000)
  const segText = String(h.injected[0]?.text ?? '')
  const body = segText.split('\n').slice(2)
  ok('正文不超过 1200 字', body.join('\n').length <= 1200, `实际 ${body.join('\n').length}`)
  ok('正文不超过 40 行', body.length <= 40, `实际 ${body.length}`)
  ok('最新的那条在里面', segText.includes('[m060]'))
  ok('最早的已经被丢掉', !segText.includes('[m001]'))
  ok('段头说明了"更早的略"', segText.includes('更早的略'))

  const h2 = harness()
  for (let i = 1; i <= 60; i++) h2.feed.note('group:demo', 'bob', `m${String(i).padStart(3, '0')}`, T0 + i * 1000)
  await h2.feed.tick(T0 + 90_000)
  const body2 = String(h2.injected[0]?.text ?? '').split('\n').slice(2)
  eq('短消息时撞的是 40 行上限', body2.length, 40)
  eq('保住的是最后 40 条', body2[0], 'bob: m021')
  eq('最新的还在', body2[39], 'bob: m060')
}

// ===================== 投喂的其它几条路 =====================
console.log('\n— 投喂的边角 —')
{
  const h = harness()
  notes(h.feed, 3)
  const r = h.feed.flush('group:demo')
  eq('flush 能强制投（不等阈值）', r.fed, 1)
  eq('强制投之后缓存也清了', h.feed.status().feed.buffered['group:demo'], undefined)

  const h2 = harness({ injectOk: false })
  notes(h2.feed, 25)
  await h2.feed.tick(T0 + 40_000)
  eq('投不进去就一段都没算投', h2.injected.length, 1)
  eq('投不进去时缓存不许丢', h2.feed.status().feed.buffered['group:demo'], 25)

  const h3 = harness({ noSink: true })
  notes(h3.feed, 25)
  await h3.feed.tick(T0 + 40_000)
  eq('没有投喂出口时不崩、照攒', h3.feed.status().feed.buffered['group:demo'], 25)
  eq('状态里如实写 missing', h3.feed.status().sink, 'missing')
  const rNoSink = await h3.feed.digest(T4AM)
  eq('没有出口时不做日结', rNoSink.items.length, 0)
  eq('也不记"今天做过了"（免得白跳一天）', h3.feed.status().digest.lastDate, '')

  const h4 = harness({ config: { feed: { enabled: false } } })
  eq('投喂关掉之后 note 直接丢', h4.feed.note('group:demo', 'alice', '没人理我', T0), 0)
  eq('关掉之后什么都不攒', Object.keys(h4.feed.status().feed.buffered).length, 0)
}

// ===================== ⑤ 日结成功 → 清会话 + 写好文件 =====================
console.log('\n— ⑤ 日结成功 —')
{
  const h = harness({ sessions: { 'group:demo': LONG, 'group:two': LONG } })
  const report = await h.feed.digest(T4AM)
  eq('两个会话都整理了', report.items.length, 2)
  ok('文件写成功了', report.written === true)
  ok('两个会话都被清', h.resets.length === 2 && h.resets.includes('group:demo') && h.resets.includes('group:two'))
  ok('每个条目都标了 cleared', report.items.every((i) => i.cleared === true))
  const text = h.digestText()
  ok('日结文件真写出来了', text.length > 0 && existsSync(join(h.digestDir, `${TODAY}.md`)))
  ok('文件里有标题', text.includes(`# 群日结 · ${TODAY}`))
  ok('文件里有摘要正文', text.includes('【摘要】'))
  ok('文件里有状态行', text.includes('状态：') && text.includes('会话已开新'))
  eq('状态文件记下了今天', readState(h.stateFile).lastDigestDate, TODAY)

  // 定时那条路（不是手动 digest）：04:10 的心跳应该自己跑
  const h2 = harness()
  await h2.feed.tick(T4AM)
  eq('心跳到点自己跑日结', h2.resets.length, 1)
  eq('同一天再心跳一次不重跑', await h2.feed.tick(T4AM + 60_000).then(() => h2.resets.length), 1)

  // 重启（新实例、同一个目录）不重复做
  const h3 = harness({ sessions: { 'group:demo': LONG } })
  writeState(h3.stateFile, { lastDigestDate: TODAY })
  const feed2 = createGroupFeed({
    config: resolveConfig({ dir: h3.dir, autoTick: false }),
    sinkOf: () => h3.sink,
    summarize: async () => '【摘要】重启之后不该再摘一遍',
    stateFile: h3.stateFile,
    mkdirp: (d) => mkdirSync(d, { recursive: true }),
    writeFile: (f, t) => writeFileSync(f, t),
    now: () => T4AM,
    log: () => {},
  })
  await feed2.tick(T4AM + 120_000)
  eq('重启之后同一天不再做第二遍', h3.resets.length, 0)

  // 一个会话都没有的早上：照样留一份文件（证明"日结真的跑过"）
  const h5 = harness({ sessions: {} })
  const r5 = await h5.feed.digest(T4AM)
  ok('没有会话时也留一份文件', r5.written === true && h5.digestText().includes('今天没有需要整理的会话'))
}

// ===================== ⑥ 日结失败 → 一个字节都不许清 =====================
console.log('\n— ⑥ 摘要失败不清会话 —')
{
  const h = harness({
    sessions: { 'group:demo': LONG, 'group:two': LONG },
    summarize: async (text, ctx) => {
      if (ctx.key === 'group:two') throw new Error('摘要接口 500')
      return '【摘要】这个成功了'
    },
  })
  const report = await h.feed.digest(T4AM)
  eq('成功的那个被清了', h.resets.join(','), 'group:demo')
  ok('失败的那个没被清', !h.resets.includes('group:two'))
  const bad = report.items.find((i) => i.key === 'group:two')
  eq('失败的那个状态是 kept', bad?.status, 'kept')
  eq('失败的那个 cleared=false', bad?.cleared, false)
  ok('备注里说清了原因', String(bad?.note ?? '').includes('500'))
  const text = h.digestText()
  ok('文件照样写出来了（当天有记录）', text.includes('⚠️ 摘要失败，会话没清'))
  ok('失败那个的段落没被当成整理好的写', String(text.split('## 演示群(group:two)')[1] ?? '').includes('⚠️ 摘要失败'))

  // 摘要器返回空串 = 也要当成失败（清了会话却什么都没留下，就是纯丢话）
  const hEmpty = harness({ sessions: { 'group:demo': LONG }, summarize: async () => '   ' })
  const rEmpty = await hEmpty.feed.digest(T4AM)
  eq('空摘要也算失败', rEmpty.items[0]?.status, 'kept')
  eq('空摘要不清会话', hEmpty.resets.length, 0)

  // 通道没提供 transcript：读不到内容 → 不清（绝不能猜成"今天没内容"）
  const hNo = harness({ withTranscript: false })
  const rNo = await hNo.feed.digest(T4AM)
  eq('没 transcript 时不清会话', hNo.resets.length, 0)
  ok('并且说明了原因', String(rNo.items[0]?.note ?? '').includes('transcript'))

  // 读原文的时候炸了 → 一样不清
  const hBoom = harness({
    sessions: { 'group:demo': LONG, 'group:two': LONG },
    summarize: async () => '【摘要】',
  })
  hBoom.sink.transcript = (key) => {
    if (key === 'group:two') throw new Error('轨迹文件坏了')
    return LONG
  }
  const rBoom = await hBoom.feed.digest(T4AM)
  ok('读原文失败的那个不清', !hBoom.resets.includes('group:two') && rBoom.items.find((i) => i.key === 'group:two')?.status === 'kept')

  // 文件写不进去 → 一个会话都不许清（摘要只在内存里，进程一退就没了）
  const hNoWrite = harness({
    sessions: { 'group:demo': LONG, 'group:two': LONG },
    writeFile: () => {
      throw new Error('磁盘满了')
    },
  })
  const rNoWrite = await hNoWrite.feed.digest(T4AM)
  eq('写文件失败了', rNoWrite.written, false)
  eq('写文件失败时一个会话都不清', hNoWrite.resets.length, 0)
  ok('备注里说了是写文件的问题', rNoWrite.items.length === 2 && rNoWrite.items.every((i) => i.note.includes('没写成功')))
  eq('账上记了一次失败', hNoWrite.feed.status().digest.failures, 1)

  // 清会话本身报错 → 如实记，不静默成功；文件还会补写一遍说明没清成
  const hResetNo = harness({ resetOk: false })
  const rResetNo = await hResetNo.feed.digest(T4AM)
  ok('清会话没成功时 cleared=false 且有备注', rResetNo.items[0]?.cleared === false && String(rResetNo.items[0]?.note ?? '').includes('清会话'))
  ok('清会话没成功会补写进文件（不是只在内存里）', hResetNo.digestText().includes('但会话没清掉'))
}

// ===================== 没几句话的会话：不花摘要钱 =====================
console.log('\n— 没几句话的会话 —')
{
  const h = harness({ sessions: { 'group:demo': 'alice: 早' } })
  const r = await h.feed.digest(T4AM)
  eq('不到 40 字不摘要', r.items[0]?.status, 'empty')
  eq('但会话照开新（内容本来也不值得留）', h.resets.length, 1)
  eq('一次摘要都没花', h.summaries.length, 0)
}

// ===================== ⑦ 状态文件坏了 / 不在 → 自愈 =====================
console.log('\n— ⑦ 状态文件自愈 —')
{
  const h = harness()
  eq('文件不存在时读回空状态', JSON.stringify(readState(join(h.dir, 'nope.json'))), JSON.stringify(emptyState()))
  writeFileSync(h.stateFile, '{这不是 JSON')
  eq('坏 JSON 读回空状态（不抛）', readState(h.stateFile).lastDigestDate, '')
  writeFileSync(h.stateFile, '"字符串"')
  eq('类型不对也读回空状态', readState(h.stateFile).lastDigestDate, '')
  eq('写状态成功', writeState(h.stateFile, { lastDigestDate: '2026-09-28' }), true)
  eq('写进去能读回来', readState(h.stateFile).lastDigestDate, '2026-09-28')
  eq('合并写不丢别的字段', (writeState(h.stateFile, { lastDigestFile: '/x/y.md' }), readState(h.stateFile).lastDigestDate), '2026-09-28')
  writeFileSync(join(h.dir, 'blocker'), 'x')
  eq('路径写不进去时返回 false（不抛）', writeState(join(h.dir, 'blocker', 'state.json'), { lastDigestDate: T0 }), false)

  // 坏状态文件 + 到点的心跳：该修好状态文件，并且该做的日结照做
  const h2 = harness()
  writeFileSync(h2.stateFile, '{坏掉了')
  await h2.feed.tick(T4AM)
  eq('坏状态文件不影响日结照跑', h2.resets.length, 1)
  eq('跑完把状态文件修好了', readState(h2.stateFile).lastDigestDate, TODAY)
  eq('修好之后同一天不再跑', await h2.feed.tick(T4AM + 60_000).then(() => h2.resets.length), 1)

  // 状态文件整个写不进去（比如被换成了目录 / 只读挂载）→ 不许崩，最多是"下次多做一次"
  const h3 = harness()
  rmSync(h3.stateFile, { force: true })
  mkdirSync(h3.stateFile)
  const r3 = await h3.feed.digest(T4AM)
  ok('状态文件写不进去也照样把日结跑完', r3.written === true && h3.resets.length === 1)
  eq('状态文件读不出来时当"没跑过"', readState(h3.stateFile).lastDigestDate, '')
}

// ===================== ⑧ 同一时刻只有一份日结在跑 =====================
console.log('\n— ⑧ 并发保护 —')
{
  let release
  const gate = new Promise((r) => {
    release = r
  })
  const h = harness({
    sessions: { 'group:demo': LONG },
    summarize: async () => {
      await gate
      return '【摘要】慢吞吞'
    },
  })
  const first = h.feed.digest(T4AM)
  const second = await h.feed.digest(T4AM)
  eq('第二次被挡（busy）', second.busy, true)
  release()
  const r1 = await first
  eq('第一次照常做完', r1.items.length, 1)
  eq('只清了一次', h.resets.length, 1)
  ok('跑完之后锁放开了', h.feed.status().digest.running === false)
}

// ===================== 直接调编排层（不经 feed）也要守规矩 =====================
console.log('\n— 编排层直接调 —')
{
  const dir = join(ROOT, `case-${++seq}`)
  const cleaned = []
  const report = await runDailyDigest(
    {
      keys: () => ['group:a', 'group:b'],
      title: (k) => k,
      transcript: () => LONG,
      summarize: async (t, ctx) => {
        if (ctx.key === 'group:b') throw new Error('网络断了')
        return '摘要正文'
      },
      reset: (k) => {
        cleaned.push(k)
        return true
      },
      digestDir: dir,
      minChars: 40,
      mkdirp: (d) => mkdirSync(d, { recursive: true }),
      writeFile: (f, t) => writeFileSync(f, t),
      log: () => {},
    },
    new Date(T4AM),
  )
  ok('落盘成功', report.written === true)
  eq('只清成功的那个', cleaned.join(','), 'group:a')
  const text = readFileSync(join(dir, `${TODAY}.md`), 'utf8')
  ok('md 里两个会话都有段落', text.includes('## group:a') && text.includes('## group:b'))
  ok('md 里写明了失败的那个没清', text.includes('⚠️ 摘要失败，会话没清'))
}

// ===================== 收尾 =====================
console.log('')
if (fails.length) {
  console.log(`挂了 ${fails.length} 项：`)
  for (const f of fails) console.log(`  · ${f}`)
}
console.log(fails.length ? `\n${pass} 项过，${fails.length} 项挂` : `\n全过（${pass} 项）`)
process.exit(fails.length ? 1 : 0)
