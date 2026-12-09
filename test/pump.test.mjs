// Stub-level test for dsh-session-inbox: no DSH host, just a fake ctx.
// Proves the behaviours that matter after the queue/steer change:
//   1. queued before mount      -> delivered by the initial pump, as followup
//   2. sender rendered          -> the [inbox] 鏉ヨ嚜 <who> 鐨勬秷鎭?prefix survives
//   3. busy + default mode      -> followup immediately, so the host queue shows it
//   4. busy + mode steer        -> steer(), not followup()
//   5. idle + mode steer        -> falls back to followup (no running turn)
//   6. delivery error           -> line kept, retried, delivered once
//   7. malformed line           -> skipped permanently, later lines still delivered
//   8. unknown session          -> kept, no crash, no cursor
//   9. plugin disposed          -> nothing delivered
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { apply } from '../lib/index.js'

const dir = join(tmpdir(), 'dsh-inbox-test-' + Date.now())
mkdirSync(dir, { recursive: true })

const agents = new Map()
function makeAgent(id) {
  const agent = {
    id,
    status: 'idle',
    failures: 0,
    followups: [],
    steers: [],
    followup(message) {
      if (agent.failures > 0) { agent.failures--; throw new Error('simulated failure') }
      agent.followups.push(message.content[0].text)
    },
    steer(message) { agent.steers.push(message.content[0].text) },
  }
  agents.set(id, agent)
  return agent
}

const inbox = (id) => join(dir, `${id}.jsonl`)
const queue = (id, text, extra = {}) =>
  appendFileSync(inbox(id), JSON.stringify({ id: 'm' + Math.random(), ts: new Date().toISOString(), from: 'tester', to: id, ...extra, text }) + '\n')
const cursorOf = (id) => JSON.parse(readFileSync(join(dir, '.state', `${id}.json`), 'utf8')).offset

const backlog = makeAgent('session-backlog')
const busy = makeAgent('session-busy')
const steered = makeAgent('session-steer')
const idleSteer = makeAgent('session-idle-steer')
const retry = makeAgent('session-retry')
const broken = makeAgent('session-broken')
const late = makeAgent('session-late')

const disposers = []
const ctx = {
  get: (k) => (k === 'agents' ? { get: (id) => agents.get(id) } : undefined),
  effect: (factory) => { disposers.push(factory()) },
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const check = (label, cond) => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}`); if (!cond) process.exitCode = 1 }

// 1. backlog before mount -> delivered by the initial pump
queue('session-backlog', 'first', { from: 'claude' })
apply(ctx, { dir, pollMs: 250 })
await sleep(80)
check('initial pump drains backlog', backlog.followups.length === 1 && backlog.followups[0].includes('first'))
check('message carries sender', backlog.followups[0].includes('claude'))

// 2. busy + default (no mode) -> followup immediately, cursor consumes the line
busy.status = 'running'
queue('session-busy', 'second')
await sleep(400)
check('busy session is queued immediately (host queue row)', busy.followups.length === 1 && busy.followups[0].includes('second'))
check('cursor advanced past the delivered line', cursorOf('session-busy') === statSync(inbox('session-busy')).size)

// 3. busy + mode steer -> steer(), not followup()
steered.status = 'running'
queue('session-steer', 'third', { mode: 'steer' })
await sleep(400)
check('steer used while running', steered.steers.length === 1 && steered.followups.length === 0)
check('steer carries the text', steered.steers[0].includes('third'))

// 4. idle + mode steer -> degrades to queue
queue('session-idle-steer', 'fourth', { mode: 'steer' })
await sleep(400)
check('steer falls back to queue when idle', idleSteer.followups.length === 1 && idleSteer.steers.length === 0)

// 5. delivery error -> line kept and retried
retry.failures = 1
queue('session-retry', 'fifth')
await sleep(350)
check('failed delivery is not consumed', retry.followups.length === 0)
await sleep(500)
check('failed line is retried on the next poll', retry.followups.length === 1 && retry.followups[0].includes('fifth'))
await sleep(300)
check('retried line is delivered only once', retry.followups.length === 1)

// 6. malformed line skipped, following good line delivered
writeFileSync(inbox('session-broken'), 'not json\n')
queue('session-broken', 'sixth')
await sleep(500)
check('malformed line does not block the queue', broken.followups.length === 1 && broken.followups[0].includes('sixth'))

// 7. unknown session kept, no cursor, no crash
queue('session-ghost', 'orphan')
await sleep(300)
check('unknown session writes no cursor', !existsSync(join(dir, '.state', 'session-ghost.json')))

// 8. dispose -> no more delivery
for (const d of disposers) d()
queue('session-late', 'seventh')
await sleep(400)
check('no delivery after dispose', late.followups.length === 0)

rmSync(dir, { recursive: true, force: true })
console.log('done')
