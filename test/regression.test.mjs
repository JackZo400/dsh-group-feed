import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readState, writeState } from '../src/state.js'

test('保留未来字段，不覆盖外部临时文件', (t) => {
  const file = join(tempDir(t), 'state.json')
  writeFileSync(file, JSON.stringify({ schema: 2, extra: { count: 8 } }))
  writeFileSync(file + '.tmp', 'other')
  assert.equal(writeState(file, { lastDigestDate: '2026-12-26' }), true)
  assert.equal(readState(file).lastDigestDate, '2026-12-26')
  assert.equal(JSON.parse(readFileSync(file)).extra.count, 8)
  assert.equal(readFileSync(file + '.tmp', 'utf8'), 'other')
})

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
