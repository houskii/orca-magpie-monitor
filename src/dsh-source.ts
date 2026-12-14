import { execFile } from 'node:child_process'
import { readFile, readdir, stat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import * as zlib from 'node:zlib'
import { hostDataRoot, readSQLite, sessionDatabase } from './conversations'
import type { FocusedConversation, Session } from './protocol'

const ZSTD_MAGIC = 0xfd2fb528
const MAX_LOG_BYTES = 64 * 1024 * 1024
const MAX_DECOMPRESSED_BYTES = 128 * 1024 * 1024
const MAX_LINE_BYTES = 16 * 1024 * 1024
const MAX_SESSION_DIRECTORIES = 1024
const SESSION_NAME = /^(?:session-)?[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i

type ZstdDecode = (buffer: Buffer, options?: { maxOutputLength?: number }) => Buffer
type Obj = Record<string, unknown>
const object = (value: unknown): Obj => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Obj : {}
const text = (value: unknown, limit: number): string => typeof value === 'string'
  ? value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').slice(0, limit) : ''
const time = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null

/** Locate the exact native session's v4 log inside this DSH account home. */
export async function dshSessionFile(home: string, session: string): Promise<string> {
  if (!isAbsolute(home) || !SESSION_NAME.test(session)) throw new Error('Invalid DSH session location')
  const directories = await readdir(join(home, 'sessions'), { withFileTypes: true })
    .catch(() => { throw new Error('DSH session store not found') })
  const names = new Set([session])
  names.add(session.startsWith('session-') ? session.slice(8) : 'session-' + session)
  let seen = 0
  for (const directory of directories) {
    if (!directory.isDirectory()) continue
    if (++seen > MAX_SESSION_DIRECTORIES) throw new Error('DSH session store has too many directories')
    for (const name of names) {
      const file = join(home, 'sessions', directory.name, name, 'session.v4.jsonl.zstd')
      try {
        if ((await stat(file)).isFile()) return file
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error
      }
    }
  }
  throw new Error('DSH session log not found')
}

/** Walk zstd frames so incremental DSH flushes are all decoded. Returns -1 for a trailing partial frame. */
function zstdFrameEnd(data: Buffer, start: number, limit: number): number {
  if (start + 4 > limit) return -1
  if (data.readUInt32LE(start) !== ZSTD_MAGIC) throw new Error('Invalid DSH session log compression frame')
  let at = start + 4
  if (at + 1 > limit) return -1
  const descriptor = data[at++]
  const singleSegment = (descriptor & 0x20) !== 0
  const checksum = (descriptor & 0x04) !== 0
  const dictionary = descriptor & 0x03
  const contentSize = descriptor >> 6
  if (!singleSegment) at += 1
  at += [0, 1, 2, 4][dictionary]
  at += singleSegment ? [1, 2, 4, 8][contentSize] : [0, 2, 4, 8][contentSize]
  if (at > limit) return -1
  for (let blocks = 0; ; blocks++) {
    if (blocks > 1_000_000) throw new Error('Invalid DSH session log compression frame')
    if (at + 3 > limit) return -1
    const header = data[at] | data[at + 1] << 8 | data[at + 2] << 16
    at += 3
    const last = header & 1, type = (header >> 1) & 3, size = header >>> 3
    if (type === 3) throw new Error('Invalid DSH session log compression block')
    at += type === 1 ? 1 : size
    if (at > limit) return -1
    if (last) break
  }
  if (checksum) at += 4
  return at <= limit ? at : -1
}

function sameSessionId(logId: string, session: string): boolean {
  return logId === session || (logId.startsWith('session-') && logId.slice(8) === session)
    || (session.startsWith('session-') && session.slice(8) === logId)
}

type DshLog = {
  requests: number; measuredRequests: number; input: number; output: number;
  cacheRead: number; cacheWrite: number; measuredOutput: number; generationMs: number;
  first: number | null; lastAt: number; lastTPS: number | null; model: string; folder: string
}

type DshParser = { consume(chunk: string): void; finish(): DshLog | null }

function createDshParser(session: string): DshParser {
  const steps = new Map<string, number>()
  const result: DshLog = { requests: 0, measuredRequests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0,
    measuredOutput: 0, generationMs: 0, first: null, lastAt: 0, lastTPS: null, model: '', folder: '' }
  let contextModel = '', pending = '', dropping = false, hasSession = false

  const parse = (line: string): Obj => {
    try { return object(JSON.parse(line)) } catch { throw new Error('DSH session log entry is malformed') }
  }
  const stepKey = (turn: unknown, step: unknown): string | null =>
    typeof turn === 'number' && Number.isFinite(turn) && typeof step === 'number' && Number.isFinite(step)
      ? `${turn}:${step}` : null
  const handleLine = (line: string): void => {
    const kind = /^\{\s*"type"\s*:\s*"([^"]+)"/.exec(line.slice(0, 128))?.[1]
    if (kind === 'session') {
      const event = parse(line)
      if (event.version !== 4) throw new Error('Unsupported DSH session log version')
      const id = typeof event.id === 'string' ? event.id : ''
      if (!sameSessionId(id, session)) throw new Error('DSH session log identity mismatch')
      hasSession = true
      result.folder = text(event.cwd, 256)
      return
    }
    if (kind === 'step/start') {
      const event = parse(line), body = object(event.data), key = stepKey(body.turn, body.step), at = time(event.time)
      if (key && at !== null) steps.set(key, at)
      return
    }
    if (kind === 'request/context') {
      const event = parse(line), model = text(object(event.data).model, 256)
      if (model) contextModel = model
      return
    }
    if (kind !== 'assistant/message') return
    const event = parse(line), body = object(event.data), rawUsage = body.usage
    if (!rawUsage || typeof rawUsage !== 'object' || Array.isArray(rawUsage)) return
    const usage = rawUsage as Obj
    const fields = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const
    if (!fields.some(field => field in usage)) return
    const counter = (field: typeof fields[number]): number => {
      const value = usage[field]
      if (value === undefined || value === null) return 0
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new Error('Invalid DSH usage counters')
      return value
    }
    const input = counter('inputTokens'), output = counter('outputTokens')
    const cacheRead = counter('cacheReadTokens'), cacheWrite = counter('cacheWriteTokens')
    const source = object(object(body.message).source)
    if (typeof source.model === 'string') {
      const name = text(source.model, 256)
      if (name) result.model = name
    }
    const key = stepKey(body.turn, body.step), start = key ? steps.get(key) : undefined
    const end = time(event.time)
    result.requests++
    result.input += input; result.output += output; result.cacheRead += cacheRead; result.cacheWrite += cacheWrite
    if (start !== undefined) result.first = result.first === null ? start : Math.min(result.first, start)
    if (end !== null) result.lastAt = Math.max(result.lastAt, end)
    if (start !== undefined && end !== null && end > start && output > 0) {
      const elapsed = end - start
      result.measuredRequests++; result.measuredOutput += output; result.generationMs += elapsed
      result.lastTPS = output * 1000 / elapsed
    }
  }
  const consume = (chunk: string): void => {
    pending += chunk
    let start = 0
    for (;;) {
      const newline = pending.indexOf('\n', start)
      if (newline === -1) break
      if (!dropping) handleLine(pending.slice(start, newline))
      else dropping = false
      start = newline + 1
    }
    if (start) pending = pending.slice(start)
    if (pending.length > MAX_LINE_BYTES) {
      const relevant = /^\{\s*"type"\s*:\s*"(?:session|step\/start|assistant\/message|request\/context)"/.test(pending.slice(0, 128))
      if (relevant) throw new Error('DSH session log entry is too large')
      pending = ''; dropping = true
    }
  }
  return {
    consume,
    finish() {
      if (pending && !dropping) handleLine(pending)
      if (!hasSession) throw new Error('DSH session log header is missing')
      if (!result.model) result.model = contextModel
      return result.requests ? result : null
    },
  }
}

export function parseDshSessionLog(data: Buffer, session: string): DshLog | null {
  const decode = (zlib as unknown as { zstdDecompressSync?: ZstdDecode }).zstdDecompressSync
  if (!decode) throw new Error('DSH session log decompression is unavailable on this runtime')
  const parser = createDshParser(session), decoder = new TextDecoder()
  let at = 0, frames = 0, total = 0
  while (at < data.length) {
    const end = zstdFrameEnd(data, at, data.length)
    if (end < 0) break
    let decoded: Buffer
    try { decoded = decode(data.subarray(at, end), { maxOutputLength: MAX_LINE_BYTES }) }
    catch { throw new Error('DSH session log decompression failed') }
    total += decoded.length
    if (total > MAX_DECOMPRESSED_BYTES) throw new Error('DSH session log is too large')
    parser.consume(decoder.decode(decoded, { stream: true }))
    at = end; frames++
  }
  if (!frames) throw new Error('DSH session log has no complete compression frame')
  parser.consume(decoder.decode())
  return parser.finish()
}

async function readDshLog(file: string, session: string): Promise<DshLog | null> {
  const info = await stat(file)
  if (!info.isFile()) throw new Error('DSH session log is not a file')
  if (info.size > MAX_LOG_BYTES) throw new Error('DSH session log is too large')
  const data = await readFile(file)
  const decode = (zlib as unknown as { zstdDecompressSync?: ZstdDecode }).zstdDecompressSync
  if (decode) return parseDshSessionLog(data, session)
  // Older worker runtimes without node:zlib zstd support fall back to the local zstd CLI.
  const output = await new Promise<Buffer>((resolve, reject) => {
    execFile('zstd', ['-dc', file], { encoding: 'buffer', timeout: 5000, maxBuffer: MAX_DECOMPRESSED_BYTES },
      (error, stdout) => error ? reject(new Error('DSH session log decompression is unavailable')) : resolve(stdout))
  })
  if (output.length > MAX_DECOMPRESSED_BYTES) throw new Error('DSH session log is too large')
  const parser = createDshParser(session)
  parser.consume(new TextDecoder().decode(output))
  return parser.finish()
}

export async function readDshSession(focus: FocusedConversation, now: number, root = hostDataRoot()): Promise<Session | null> {
  if (focus.agent !== 'dsh' || !focus.session || !SESSION_NAME.test(focus.session)) return null
  const quote = (value: string) => "'" + value.replace(/'/g, "''") + "'"
  const rows = await readSQLite(await sessionDatabase(root), `SELECT
    json_extract(record_json,'$.accountHome.path') AS home,
    json_extract(record_json,'$.accountHome.variable') AS variable,
    (json_extract(record_json,'$.lastTurn.state')='open') AS running
    FROM agent_session_records WHERE session_id=${quote(focus.orcaSession)}
    AND json_extract(record_json,'$.provider')='dsh'
    AND json_extract(record_json,'$.location.executionHostId')='local'
    AND coalesce(json_extract(record_json,'$.providerHandleChain[#-1].handle.threadId'),
      json_extract(record_json,'$.providerHandleChain[#-1].handle.sessionId'),
      json_extract(record_json,'$.providerHandleChain[#-1].handle.nativeId'))=${quote(focus.session)} LIMIT 1;`, 8192)
  const record = rows[0] as { home?: string; variable?: string; running?: number } | undefined
  if (!record || record.variable !== 'DSH_HOME' || typeof record.home !== 'string' || !isAbsolute(record.home)) return null
  // Only the exact DSH session's own log is decoded. Prompt, reply and tool bodies are never retained.
  const parsed = await readDshLog(await dshSessionFile(record.home, focus.session), focus.session)
  if (!parsed) return null
  const prompt = parsed.input + parsed.cacheRead + parsed.cacheWrite
  const output = parsed.output
  const model = parsed.model || focus.model || ''
  const averageTPS = parsed.measuredRequests && parsed.generationMs > 0 ? parsed.measuredOutput * 1000 / parsed.generationMs : null
  return { key: 'native:' + JSON.stringify([focus.agent, focus.session]), session: focus.session, agent: focus.agent,
    folder: parsed.folder, model, requestedModel: focus.model, provider: '', quotaProvider: '', subagent: '',
    active: 0, liveTPS: null, runningTPS: null, averageTPS, lastTPS: parsed.lastTPS,
    measuredRequests: parsed.measuredRequests, requests: parsed.requests, output, lastAt: parsed.lastAt || now,
    measuredOutput: parsed.measuredOutput, generationMs: parsed.generationMs,
    startedAt: parsed.first === null ? null : new Date(parsed.first).toISOString(),
    statsSource: 'dsh-native', statsError: null,
    totalTokens: prompt + output, cacheHitRate: prompt > 0 ? parsed.cacheRead / prompt : null,
    state: record.running ? 'waiting' : 'idle',
    conversation: { ...focus, ...(model ? { model } : {}), prompt: '', updatedAt: now, running: record.running === 1 } }
}
