import { assert, test } from 'orca/testing'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as zlib from 'node:zlib'
import { dshSessionFile, parseDshSessionLog, readDshSession } from './dsh-source'
import { attachUsage } from './usage-source'
import { liveRate, meanLabel, speedNote } from './presentation'
import type { FocusedConversation } from './protocol'

const id = '22222222-2222-4222-8222-222222222222'
const focus: FocusedConversation = { orcaSession: 'orca-dsh', session: id, workspace: 'workspace',
  title: 'DSH 原生测试', agent: 'dsh', model: 'deepseek-v4-flash', effort: 'high' }
const event = (value: object) => Buffer.from(JSON.stringify(value) + '\n')
function frames(events: object[]): Buffer {
  const compress = (zlib as unknown as { zstdCompressSync?: (value: Buffer) => Buffer }).zstdCompressSync
  if (!compress) throw new Error('zstd unavailable in test runtime')
  return Buffer.concat(events.map(value => compress(event(value))))
}

test('DSH session log frames aggregate tokens, cache reads and request-duration speed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'magpie-dsh-')), home = join(root, 'dsh-home')
  const sessionDir = join(home, 'sessions', '--workspace-project--', id)
  mkdirSync(sessionDir, { recursive: true })
  try {
    const store = new DatabaseSync(join(root, 'agent-session-domain.db'))
    store.exec('CREATE TABLE agent_session_records(session_id TEXT,record_json TEXT)')
    store.prepare('INSERT INTO agent_session_records VALUES(?,?)').run(focus.orcaSession, JSON.stringify({
      provider: 'dsh', location: { executionHostId: 'local' }, accountHome: { variable: 'DSH_HOME', path: home },
      providerHandleChain: [{ handle: { nativeId: id } }], lastTurn: { state: 'open' },
      options: { model: '["deepseek-official","deepseek-v4-flash"]', effort: 'high' },
    }))
    store.close()
    const log = frames([
      { type: 'session', version: 4, id, createdAt: 1000, cwd: '/workspace/project' },
      { type: 'step/start', seq: 1, time: 1000, data: { turn: 1, step: 1 } },
      { type: 'assistant/message', seq: 2, time: 2000, data: { turn: 1, step: 1,
        message: { role: 'assistant', source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-v4-flash' } },
        usage: { inputTokens: 100, outputTokens: 100, cacheReadTokens: 900, cacheWriteTokens: 50 } } },
      { type: 'tool/result', seq: 3, time: 2100, data: { message: { content: [{ type: 'text', text: 'x'.repeat(2 * 1024 * 1024) }] } } },
      { type: 'step/start', seq: 4, time: 3000, data: { turn: 1, step: 2 } },
      { type: 'assistant/message', seq: 5, time: 4000, data: { turn: 1, step: 2,
        message: { role: 'assistant', source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-v4-flash' } },
        usage: { inputTokens: 200, outputTokens: 300, cacheReadTokens: 100 } } },
      { type: 'assistant/message', seq: 6, time: 4500, data: { turn: 1, step: 3,
        message: { role: 'assistant', source: { kind: 'model', model: 'deepseek-v4-flash' } }, usage: {} } },
    ])
    writeFileSync(join(sessionDir, 'session.v4.jsonl.zstd'), Buffer.concat([log, Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x04])]))
    const result = (await readDshSession(focus, 5000, root))!
    assert.equal(result.averageTPS, 200)
    assert.equal(result.requests, 2); assert.equal(result.measuredRequests, 2)
    assert.equal(result.measuredOutput, 400); assert.equal(result.generationMs, 2000)
    assert.equal(result.output, 400); assert.equal(result.totalTokens, 1750)
    assert.ok(Math.abs((result.cacheHitRate || 0) - 1000 / 1350) < 1e-9)
    assert.equal(result.startedAt, new Date(1000).toISOString())
    assert.equal(result.model, 'deepseek-v4-flash')
    assert.equal(result.folder, '/workspace/project')
    assert.equal(result.conversation?.running, true)
    assert.equal(result.conversation?.model, 'deepseek-v4-flash')
    assert.equal(result.statsSource, 'dsh-native')
    assert.equal(meanLabel(result), '原生请求均速'); assert.equal(liveRate(result), '—T/s')
    assert.ok(speedNote(result).includes('DSH 原生记录'))
    assert.equal(attachUsage([result], new Map())[0].averageTPS, 200)
    assert.equal(await dshSessionFile(home, id), join(sessionDir, 'session.v4.jsonl.zstd'))
    assert.equal(await readDshSession({ ...focus, orcaSession: 'different' }, 0, root), null)
    assert.equal(await readDshSession({ ...focus, session: '../../other' }, 0, root), null)
    assert.equal(await readDshSession({ ...focus, agent: 'codex' }, 0, root), null)
    assert.equal(parseDshSessionLog(log, id)?.requests, 2)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('DSH accepts the legacy session- directory prefix and rejects wrong identities or bad counters', async () => {
  const root = mkdtempSync(join(tmpdir(), 'magpie-dsh-errors-')), home = join(root, 'dsh-home')
  const legacy = 'session-33333333-3333-4333-8333-333333333333'
  const legacyDir = join(home, 'sessions', '--workspace--', legacy)
  mkdirSync(legacyDir, { recursive: true })
  try {
    const log = frames([
      { type: 'session', version: 4, id: legacy, createdAt: 1, cwd: '/workspace' },
      { type: 'step/start', seq: 1, time: 100, data: { turn: 1, step: 1 } },
      { type: 'assistant/message', seq: 2, time: 300, data: { turn: 1, step: 1,
        message: { role: 'assistant', source: { model: 'deepseek-v4-flash' } }, usage: { inputTokens: 10, outputTokens: 20 } } },
    ])
    writeFileSync(join(legacyDir, 'session.v4.jsonl.zstd'), log)
    assert.equal(await dshSessionFile(home, legacy.slice(8)), join(legacyDir, 'session.v4.jsonl.zstd'))
    const result = parseDshSessionLog(log, legacy.slice(8))!
    assert.equal(result.requests, 1); assert.equal(result.lastTPS, 100)
    assert.equal(result.measuredOutput, 20); assert.equal(result.generationMs, 200)
    assert.equal(result.input, 10); assert.equal(result.output, 20)
    const wrong = frames([{ type: 'session', version: 4, id: '44444444-4444-4444-8444-444444444444' }])
    assert.throws(() => parseDshSessionLog(wrong, id), /identity/)
    const version = frames([{ type: 'session', version: 3, id }])
    assert.throws(() => parseDshSessionLog(version, id), /version/)
    const bad = frames([{ type: 'session', version: 4, id },
      { type: 'assistant/message', seq: 2, time: 300, data: { turn: 1, step: 1, usage: { outputTokens: -1 } } }])
    assert.throws(() => parseDshSessionLog(bad, id), /counters/)
    assert.equal(parseDshSessionLog(frames([{ type: 'session', version: 4, id }]), id), null)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
