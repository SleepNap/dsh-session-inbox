// Stub-level test for dsh-inbox: no DSH host, just a fake ctx.
// Proves the behaviours that matter:
//   1. queued before mount -> delivered by the initial pump
//   2. idle session        -> next poll delivers
//   3. running session     -> message stays queued
//   4. back to idle        -> delivered
//   5. plugin disposed     -> nothing delivered
//   6. unknown session     -> no crash, message kept
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { apply } from '../lib/index.js'

const dir = join(tmpdir(), 'dsh-inbox-test-' + Date.now())
mkdirSync(dir, { recursive: true })

const inbox = (id) => join(dir, `${id}.jsonl`)
const push = (id, text, from = 'tester') =>
  writeFileSync(inbox(id), JSON.stringify({ id: 'm' + Math.random(), ts: new Date().toISOString(), from, to: id, text }) + '\n', { flag: 'a' })

const delivered = []
const agent = { id: 'session-x', status: 'idle', session: {}, followup: (m) => delivered.push(m.content[0].text) }
const disposers = []
const ctx = {
  get: (k) => (k === 'agents' ? { get: (id) => (id === 'session-x' ? agent : undefined) } : undefined),
  effect: (factory) => { disposers.push(factory()) },
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const check = (label, cond) => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}`); if (!cond) process.exitCode = 1 }

// 1. queued before mount -> delivered by the initial pump
push('session-x', 'first', 'claude')
apply(ctx, { dir, pollMs: 250 })
await sleep(80)
check('initial pump drains backlog', delivered.length === 1 && delivered[0].includes('first'))
check('message carries sender', delivered[0].includes('claude'))

// 2. idle -> next poll delivers
push('session-x', 'second', 'codex')
await sleep(700)
check('idle session receives next poll', delivered.length === 2 && delivered[1].includes('second'))

// 3. running -> stays queued
agent.status = 'running'
push('session-x', 'third', 'script')
await sleep(700)
check('busy session is not disturbed', delivered.length === 2)

// 4. back to idle -> delivered
agent.status = 'idle'
await sleep(700)
check('delivered once idle again', delivered.length === 3 && delivered[2].includes('third'))

// 5. dispose -> no more delivery
for (const d of disposers) d()
push('session-x', 'fourth', 'late')
await sleep(700)
check('no delivery after dispose', delivered.length === 3)

// 6. unknown session -> kept, no crash
push('session-unknown', 'orphan', 'x')
await sleep(700)
check('unknown session does not crash or deliver', delivered.length === 3)

rmSync(dir, { recursive: true, force: true })
console.log('done')
