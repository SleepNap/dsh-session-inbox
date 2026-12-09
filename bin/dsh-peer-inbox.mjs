#!/usr/bin/env node
// Drop a message into a DSH session's inbox, or inspect pending mail.
//
//   dsh-peer-inbox send --to <sessionId> --text "..." [--from <who>] [--mode queue|steer]
//   dsh-peer-inbox pending [--to <sessionId>]
//   dsh-peer-inbox list
//
// Writing is just an append; it works whether or not DSH is running. The plugin
// picks the message up as soon as that session is live: `queue` (default) waits
// for the next turn and shows up in the composer queue while the agent is busy,
// `steer` is inserted at the next step of the running turn.

import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'

const DIR = process.env.DSH_INBOX_DIR || join(homedir(), '.dsh', 'inbox')
const STATE = join(DIR, '.state')

function ensure() {
  for (const d of [DIR, STATE]) if (!existsSync(d)) mkdirSync(d, { recursive: true })
}

const safe = (id) => id.replace(/[^A-Za-z0-9._-]+/g, '_')
const inboxPath = (id) => join(DIR, `${safe(id)}.jsonl`)

function cursorOf(id) {
  const p = join(STATE, `${safe(id)}.json`)
  if (!existsSync(p)) return 0
  try { return Number(JSON.parse(readFileSync(p, 'utf8')).offset) || 0 } catch { return 0 }
}

function pendingOf(id) {
  const p = inboxPath(id)
  if (!existsSync(p)) return { id, pending: 0, bytes: 0 }
  const buf = readFileSync(p)
  const offset = cursorOf(id)
  const rest = buf.subarray(offset).toString('utf8')
  const pending = rest.split('\n').filter((l) => l.trim() !== '').length
  return { id, pending, bytes: buf.length - offset }
}

function parseArgs(argv) {
  const out = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith('--')) {
      const next = argv[i + 1]
      if (next !== undefined && !next.startsWith('--')) { out[a.slice(2)] = next; i++ }
      else out[a.slice(2)] = true
    } else out._.push(a)
  }
  return out
}

const argv = parseArgs(process.argv.slice(2))
const cmd = argv._[0]

try {
  if (cmd === 'send') {
    const to = argv.to
    const text = argv.text ?? argv._[1]
    if (!to || !text) throw new Error('usage: send --to <sessionId> --text "..." [--from <who>] [--mode queue|steer]')
    const mode = argv.mode === undefined ? 'queue' : String(argv.mode)
    if (mode !== 'queue' && mode !== 'steer') throw new Error(`invalid --mode "${mode}" (expected queue or steer)`)
    ensure()
    const row = {
      id: randomUUID(),
      ts: new Date().toISOString(),
      from: typeof argv.from === 'string' ? argv.from : 'cli',
      to,
      mode,
      text,
    }
    appendFileSync(inboxPath(to), JSON.stringify(row) + '\n', 'utf8')
    if (argv.json) console.log(JSON.stringify(row, null, 2))
    else console.log(`queued ${row.id} (${mode}) -> ${to}`)
  } else if (cmd === 'pending') {
    if (argv.to) console.log(JSON.stringify(pendingOf(argv.to), null, 2))
    else console.log(JSON.stringify(listIds().map(pendingOf), null, 2))
  } else if (cmd === 'list') {
    console.log(JSON.stringify(listIds(), null, 2))
  } else {
    console.log('usage:\n  dsh-peer-inbox send --to <sessionId> --text "..." [--from <who>] [--mode queue|steer]\n  dsh-peer-inbox pending [--to <sessionId>]\n  dsh-peer-inbox list')
    process.exitCode = 2
  }
} catch (e) {
  console.error('error: ' + (e && e.message ? e.message : String(e)))
  process.exitCode = 1
}

function listIds() {
  if (!existsSync(DIR)) return []
  return readdirSync(DIR).filter((f) => f.endsWith('.jsonl')).map((f) => f.replace(/\.jsonl$/, ''))
}
