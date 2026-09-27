/**
 * 插件级自检：不开 dsh，用一个假 ctx 把 apply() 真的跑一遍。
 *
 * 假 ctx 只有 cordis 里我们真正用到的那三样（provide / get / effect），
 * 投喂出口是一个假 sink，摘要是假的 —— 不联网、不调模型、不真等 40 分钟。
 * 这里验的是"接线"：服务暴露出来没有、通道插件能不能把消息喂进来、
 * 配置有没有真的传下去、日结失败的时候那个会话还在不在。
 *
 *   node test/plugin-selftest.mjs
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULTS, apply, name as pluginName } from '../index.js'
import { localDate } from '../src/time.js'

let pass = 0
const fails = []
function ok(label, cond, extra) {
  if (cond) pass++
  else fails.push(`${label}${extra ? '  → ' + extra : ''}`)
  console.log(`${cond ? '✓' : '✗'} ${label}`)
}
const eq = (label, got, want) => ok(label, got === want, `got=${JSON.stringify(got)} want=${JSON.stringify(want)}`)

// 插件是直接往 stderr 写日志的（cordis 的 logger 默认只挂内存环形缓冲，不上屏）。
// 这里先收起来：几十行日志会把断言埋掉，而且顺便能验一下那句"就绪"说了什么。
const stderrLines = []
const realWrite = process.stderr.write.bind(process.stderr)
process.stderr.write = (chunk) => {
  stderrLines.push(String(chunk))
  return true
}

const T0 = new Date(2026, 8, 28, 20, 0, 0).getTime()
const T4AM = new Date(2026, 8, 28, 4, 10, 0).getTime()
const TODAY = localDate(new Date(T0))
const LONG = 'alice: 明天八点开黑，房间号 1234，记得带耳机\nbob: 收到，我可能晚十分钟\n'.repeat(3)
const ROOT = mkdtempSync(join(tmpdir(), 'dsh-group-feed-plugin-'))
let seq = 0

/** 假 ctx：只有 provide / get / effect 三样，跟真 cordis 的那三个用法一致。 */
function fakeCtx(services) {
  const provided = []
  const effects = []
  const ctx = {
    logger: { info: () => {} },
    provide: (n, v) => {
      provided.push({ name: n, value: v })
      services.set(n, v)
    },
    get: (n) => services.get(n),
    effect: (fn) => {
      const dispose = fn()
      effects.push(dispose)
      return { dispose }
    },
  }
  return { ctx, provided, effects }
}

/** 起一个插件实例：假 sink + 假时钟 + 假摘要器 + 真临时目录。 */
function boot(over = {}) {
  const dir = over.dir ?? join(ROOT, `case-${++seq}`)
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
    transcript: (key) => sessions[key] ?? '',
    title: (key) => `演示群(${key})`,
  }

  const services = new Map()
  if (over.withSink !== false) services.set(over.sinkName ?? 'groupFeedSink', sink)
  const { ctx, provided, effects } = fakeCtx(services)

  apply(ctx, {
    dir,
    autoTick: false,
    now: () => clock,
    summarize: over.summarize ?? (async (t) => `【摘要】${t.slice(0, 10)}`),
    ...(over.config ?? {}),
  })

  return {
    dir,
    injected,
    resets,
    sessions,
    services,
    effects,
    sink,
    service: provided.find((p) => p.name === 'groupFeed')?.value,
    digestFile: join(dir, 'digest', `${TODAY}.md`),
    stateFile: join(dir, 'state.json'),
    readDigest: () => (existsSync(join(dir, 'digest', `${TODAY}.md`)) ? readFileSync(join(dir, 'digest', `${TODAY}.md`), 'utf8') : ''),
    setClock: (t) => {
      clock = t
    },
    setPending: (n) => {
      pending = n
    },
  }
}

// ===================== 加载与出口 =====================
console.log('— 加载 —')
eq('插件名对得上', pluginName, 'dsh-group-feed')
eq('默认值还是那套（25 条）', DEFAULTS.feed.min, 25)

const h = boot()
ok('apply 之后暴露了 groupFeed 服务', Boolean(h.service))
ok('服务上有 note / flush / digest / status', ['note', 'flush', 'digest', 'status'].every((k) => typeof h.service[k] === 'function'))
ok('另外还给了 tick / attach（手动推进 + 挂出口）', ['tick', 'attach'].every((k) => typeof h.service[k] === 'function'))
eq('没有 tools 服务也能加载（本插件不注册工具）', h.effects.length, 1)
ok('定时器交给 ctx.effect 管（卸载时收得走）', typeof h.effects[0] === 'function')
ok('disposer 调了不炸', (h.effects[0](), true))

const st = h.service.status()
eq('投喂默认开', st.feed.enabled, true)
eq('日结默认开', st.digest.enabled, true)
eq('阈值是 25 条', st.feed.min, 25)
eq('窗口是 40 分钟', st.feed.windowMinutes, 40)
eq('最多挂 3 段', st.feed.maxPending, 3)
eq('日结 04:10', st.digest.at, '04:10')
eq('认出了投喂出口', st.sink, 'ok')
eq('还没跑过日结', st.digest.lastDate, '')

// ===================== ① 通道把消息喂进来，不到阈值不投 =====================
console.log('\n— ① 通道喂进来，不到阈值不投 —')
for (let i = 1; i <= 24; i++) h.service.note('group:demo', 'alice', `m${String(i).padStart(3, '0')}`, T0 + i * 1000)
await h.service.tick(T0 + 30_000)
eq('24 条：一段都没投给会话', h.injected.length, 0)
eq('24 条都攒着', h.service.status().feed.buffered['group:demo'], 24)
eq('note 的账记了 24 条', h.service.status().feed.notes, 24)

// ===================== ② 第 25 条 → 投一段、buffer 清空 =====================
console.log('\n— ② 够 25 条就投 —')
h.service.note('group:demo', 'bob', 'm025', T0 + 25_000)
await h.service.tick(T0 + 40_000)
eq('投了一段', h.injected.length, 1)
eq('投给的是那个会话', h.injected[0]?.key, 'group:demo')
ok('段头写的是显示名（通道给的 title）', String(h.injected[0]?.text ?? '').includes('演示群(group:demo)'))
ok('段里有刚才那条', String(h.injected[0]?.text ?? '').includes('bob: m025'))
eq('buffer 清空', Object.keys(h.service.status().feed.buffered).length, 0)
await h.service.tick(T0 + 50_000)
eq('不会重复投', h.injected.length, 1)

// ===================== ③ 挂满 3 段 → 攒着 =====================
console.log('\n— ③ 未读段数到上限就攒着 —')
{
  const h3 = boot({ pending: 3 })
  for (let i = 1; i <= 25; i++) h3.service.note('group:demo', 'alice', `m${i}`, T0 + i * 1000)
  await h3.service.tick(T0 + 40_000)
  eq('挂满 3 段：不投', h3.injected.length, 0)
  eq('消息一条没丢', h3.service.status().feed.buffered['group:demo'], 25)
  h3.setPending(0)
  await h3.service.tick(T0 + 80_000)
  eq('它读掉之后补投', h3.injected.length, 1)
}

// ===================== 配置真的传下去了 =====================
console.log('\n— 配置 —')
{
  const h2 = boot({ config: { feed: { min: 2, textMax: 300, linesMax: 5, maxPending: 1 }, digest: { at: '23:50' }, sink: 'mySink' } })
  eq('换了 sink 名就找不到出口了（现在缺 mySink）', h2.service.status().sink, 'missing')
  eq('阈值改成 2', h2.service.status().feed.min, 2)
  eq('日结时刻改成 23:50', h2.service.status().digest.at, '23:50')

  const h3 = boot({ sinkName: 'mySink', config: { sink: 'mySink', feed: { min: 2 } } })
  eq('sink 名对上之后就认出来了', h3.service.status().sink, 'ok')
  h3.service.note('group:demo', 'alice', 'a', T0)
  h3.service.note('group:demo', 'bob', 'b', T0 + 1000)
  await h3.service.tick(T0 + 2000)
  eq('2 条就投（配置生效了）', h3.injected.length, 1)

  const h4 = boot({ config: { feed: { enabled: false } } })
  eq('投喂关掉：note 直接丢', h4.service.note('group:demo', 'alice', 'x', T0), 0)
  eq('关掉之后什么都不攒', Object.keys(h4.service.status().feed.buffered).length, 0)

  const h5 = boot({ config: { digest: { enabled: false } } })
  await h5.service.tick(T4AM)
  eq('日结关掉：到点也不做', h5.resets.length, 0)
}

// ===================== 投喂出口：没有 / 晚到 =====================
console.log('\n— 出口没有 / 晚到 —')
{
  const h6 = boot({ withSink: false })
  eq('没有出口时 status 如实说 missing', h6.service.status().sink, 'missing')
  for (let i = 1; i <= 25; i++) h6.service.note('group:demo', 'alice', `m${i}`, T0 + i * 1000)
  await h6.service.tick(T0 + 40_000)
  eq('没有出口时照攒不崩', h6.service.status().feed.buffered['group:demo'], 25)
  eq('flush 也老实说没投出去', h6.service.flush('group:demo').fed, 0)
  await h6.service.tick(T4AM)
  eq('没有出口时到点也不做日结', h6.service.status().digest.lastDate, '')

  // 通道插件比我们晚加载：运行时 attach 一个上去
  h6.service.attach(h6.sink)
  await h6.service.tick(T0 + 60_000)
  eq('attach 之后立刻投得出去', h6.injected.length, 1)
  eq('attach 之后 status 变 ok', h6.service.status().sink, 'ok')
}

// ===================== ④ 截断（走插件这条路再验一次） =====================
console.log('\n— ④ 截断 —')
{
  const h7 = boot()
  for (let i = 1; i <= 60; i++) h7.service.note('group:demo', 'alice', `${'x'.repeat(40)} [m${String(i).padStart(3, '0')}]`, T0 + i * 1000)
  await h7.service.tick(T0 + 90_000)
  const seg = String(h7.injected[0]?.text ?? '')
  const body = seg.split('\n').slice(2)
  ok('正文 ≤1200 字、≤40 行', body.join('\n').length <= 1200 && body.length <= 40)
  ok('保新丢旧', seg.includes('[m060]') && !seg.includes('[m001]'))
}

// ===================== ⑤ 日结成功 =====================
console.log('\n— ⑤ 日结成功 —')
{
  const h8 = boot({ sessions: { 'group:demo': LONG, 'group:two': LONG } })
  const report = await h8.service.digest(T4AM)
  eq('两个会话都整理了', report.items.length, 2)
  ok('日结文件写出来了', existsSync(h8.digestFile) && h8.readDigest().includes('# 群日结'))
  ok('摘要正文在文件里', h8.readDigest().includes('【摘要】'))
  ok('两个会话都被清了', h8.resets.length === 2)
  eq('状态里记下了今天', h8.service.status().digest.lastDate, TODAY)
  eq('状态文件也落盘了', JSON.parse(readFileSync(h8.stateFile, 'utf8')).lastDigestDate, TODAY)
  ok('日结文件路径记在状态里', h8.service.status().digest.lastFile.endsWith(`${TODAY}.md`))

  // 心跳到点自己跑（不是手动触发那条路）
  const h9 = boot()
  await h9.service.tick(T4AM)
  eq('04:10 的心跳自己跑日结', h9.resets.length, 1)
  await h9.service.tick(T4AM + 60_000)
  eq('同一天不跑第二遍', h9.resets.length, 1)

  // 重启：同一个目录再起一个实例，也不许重跑
  const h10 = boot({ dir: h9.dir })
  await h10.service.tick(T4AM + 120_000)
  eq('重启之后同一天不重做', h10.resets.length, 0)
}

// ===================== ⑥ 日结失败 → 一个字节不许清 =====================
console.log('\n— ⑥ 摘要失败不清会话 —')
{
  const h11 = boot({
    sessions: { 'group:demo': LONG, 'group:two': LONG },
    summarize: async (t, ctx) => {
      if (ctx.key === 'group:two') throw new Error('摘要接口 500')
      return '【摘要】这个成功了'
    },
  })
  const report = await h11.service.digest(T4AM)
  eq('只有成功的那个被清', h11.resets.join(','), 'group:demo')
  eq('失败的那个标 kept', report.items.find((i) => i.key === 'group:two')?.status, 'kept')
  ok('文件里写明了它没清', h11.readDigest().includes('⚠️ 摘要失败，会话没清'))
  ok('会话还在（通道那边没收到 reset）', !h11.resets.includes('group:two'))
}

// ===================== ⑦ 状态文件坏了也能起来 =====================
console.log('\n— ⑦ 状态文件自愈 —')
{
  const dir = join(ROOT, `case-${++seq}`)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'state.json'), '{坏掉的状态文件')
  const h12 = boot({ dir })
  eq('坏状态文件不影响加载', h12.service.status().digest.lastDate, '')
  await h12.service.tick(T4AM)
  eq('到点照样做日结', h12.resets.length, 1)
  eq('做完把状态文件修好了', JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')).lastDigestDate, TODAY)
}

// ===================== 收尾 =====================
process.stderr.write = realWrite
console.log('')
if (stderrLines.length) {
  const ready = stderrLines.filter((l) => l.includes('就绪')).pop() ?? stderrLines[stderrLines.length - 1]
  console.log(`（插件往 stderr 写了 ${stderrLines.length} 行日志，那句"就绪"长这样：）`)
  console.log(`  ${ready.trim()}`)
  console.log('')
}
if (fails.length) {
  console.log(`挂了 ${fails.length} 项：`)
  for (const f of fails) console.log(`  · ${f}`)
}
console.log(fails.length ? `${pass} 项过，${fails.length} 项挂` : `全过（${pass} 项）`)
process.exit(fails.length ? 1 : 0)
