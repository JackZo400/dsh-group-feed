// 状态文件：就记一件事——"日结今天做过了没有"。
//
// 为什么值得单开一个文件：日结是**清会话**这种不可逆的动作，跑重了的代价不是多花几毛钱，
// 是把人正在用的上下文又断一次。所以日期必须落盘，重启之后接着算。
//
// 两条纪律：
//   1. 读：文件不存在 / 是坏 JSON / 权限不对，一律当"没跑过"，绝不抛。
//      宁可偶尔多做一次（内容还在，多做一次不会丢东西），也别因为一个坏文件把插件带崩。
//   2. 写：先写 .tmp 再 rename。半截写会留下一个坏 JSON，虽然有自愈兜着，
//      但"今天已做"这个信息会一起丢掉 —— 于是重启就再摘一遍、再花一遍钱。
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/** 状态文件的空壳。 */
export function emptyState() {
  return { lastDigestDate: '', lastDigestAt: '', lastDigestFile: '' }
}

function str(v) {
  return v === undefined || v === null ? '' : String(v)
}

/** 默认状态文件放哪（`<dir>/state.json`）。 */
export function stateFileOf(dir) {
  return `${String(dir).replace(/[/\\]+$/, '')}/state.json`
}

/** 读状态。永远不会抛。 */
function readRecord(file) {
  try {
    const j = JSON.parse(readFileSync(file, 'utf8'))
    if (!j || typeof j !== 'object' || Array.isArray(j)) return emptyState()
    return {
      ...j,
      lastDigestDate: str(j.lastDigestDate),
      lastDigestAt: str(j.lastDigestAt),
      lastDigestFile: str(j.lastDigestFile),
    }
  } catch {
    return emptyState()
  }
}

// 公开接口只返回约定字段；写回时保留其他版本添加的字段。
export function readState(file) {
  const { lastDigestDate, lastDigestAt, lastDigestFile } = readRecord(file)
  return { lastDigestDate, lastDigestAt, lastDigestFile }
}

/**
 * 写状态（**合并**，不是覆盖：以后加字段就不容易漏）。
 * 写不进去也返回 false 而不是抛 —— 状态文件写不了是"下次可能重复做一次日结"，
 * 不值得把这一轮 tick 打断。
 */
export function writeState(file, patch) {
  const tmp = file + '.' + randomUUID() + '.tmp'
  const next = { ...readRecord(file), ...patch }
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
    renameSync(tmp, file)
    return true
  } catch {
    try {
      unlinkSync(tmp)
    } catch {}
    return false
  }
}
