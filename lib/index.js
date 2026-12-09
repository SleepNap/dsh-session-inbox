/**
 * dsh-session-inbox — a mailbox for DSH sessions.
 *
 * External processes (another DSH session, Claude Code, Trae, a script, or the
 * user) drop one JSON object per line into ~/.dsh/inbox/<sessionId>.jsonl.
 * This plugin polls those files and, whenever the target session is live, hands
 * each message to that agent's inbox:
 *
 *   - mode "queue" (default): agent.followup(). The message waits for the next
 *     turn. While the agent is busy it is an ordinary Host queue row, so the
 *     composer shows it in the queue strip (QueueDock) and the user can edit,
 *     remove, or steer it like a prompt they queued themselves.
 *   - mode "steer": agent.steer(). The message is inserted at the next step of
 *     the running turn. An idle target has no running turn, so steer falls back
 *     to queue, exactly like the composer's busy-send policy.
 *
 * Delivery never rewrites the file: the cursor in ~/.dsh/inbox/.state/ only moves
 * forward, one line at a time, after the agent accepted that line. A message
 * whose session is closed waits; a delivery error leaves the line in place for
 * the next poll.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'

export const name = 'dsh-session-inbox'

/** Only the agent registry is required; timers come from the host runtime. */
export const inject = ['agents']

const DEFAULT_DIR = join(homedir(), '.dsh', 'inbox')
const POLL_MS = 1500

/**
 * Handle the inbox files.
 * @param ctx - plugin context carrying the agent registry.
 * @param config - optional { dir, pollMs } overrides.
 */
export function apply(ctx, config) {
  const dir = (config && typeof config.dir === 'string' && config.dir !== '') ? config.dir : DEFAULT_DIR
  const pollMs = (config && Number.isFinite(config.pollMs) && config.pollMs > 200) ? config.pollMs : POLL_MS
  const stateDir = join(dir, '.state')

  const ensure = () => {
    for (const d of [dir, stateDir]) if (!existsSync(d)) mkdirSync(d, { recursive: true })
  }

  const cursorPath = (file) => join(stateDir, file.replace(/\.jsonl$/, '.json'))
  const readCursor = (file) => {
    const p = cursorPath(file)
    if (!existsSync(p)) return 0
    try { return Number(JSON.parse(readFileSync(p, 'utf8')).offset) || 0 } catch { return 0 }
  }

  // Cursor only moves forward. Two hosts (or a future headless profile) must
  // never rewind a peer that already advanced, or messages get re-delivered.
  const advanceCursor = (file, offset) => {
    if (offset <= readCursor(file)) return false
    writeFileSync(cursorPath(file), JSON.stringify({ file, offset, updatedAt: new Date().toISOString() }, null, 2), 'utf8')
    return true
  }

  /** Build the user message shape agent.followup/agent.steer expect. */
  const userMessage = (text) => ({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  })

  const format = (row) => {
    const from = typeof row.from === 'string' && row.from !== '' ? row.from : 'inbox'
    return `[inbox] 来自 ${from} 的消息：\n${String(row.text)}`
  }

  /**
   * Hand one row to the agent's inbox.
   *
   * "queue" is the safe default: followup() lands in the next-turn slot, which
   * the host renders as a QueueDock row while the agent is busy and as a normal
   * next turn otherwise. "steer" is best-effort and only meaningful mid-turn;
   * with no running turn it degrades to queue, matching the composer policy.
   * @param agent - live agent handle from the registry.
   * @param row - parsed inbox row.
   * @returns the mode that was actually used.
   */
  const deliver = (agent, row) => {
    const message = userMessage(format(row))
    const steered = row.mode === 'steer'
      && agent.status === 'running'
      && typeof agent.steer === 'function'
    if (steered) {
      agent.steer(message)
    } else {
      if (typeof agent.followup !== 'function') throw new Error('agent does not expose followup()')
      agent.followup(message)
    }
    return steered ? 'steer' : 'queue'
  }

  /**
   * Deliver everything we may deliver right now, then stop. Returns true when
   * this pass consumed at least one message.
   */
  function pump() {
    ensure()
    const agents = ctx.get('agents')
    if (agents === undefined) return false
    let delivered = false

    for (const file of readdirSync(dir)) {
      if (!file.endsWith('.jsonl')) continue
      const sessionId = file.replace(/\.jsonl$/, '')
      const agent = typeof agents.get === 'function' ? agents.get(sessionId) : undefined
      // Session not live: keep the mail on disk until that session exists.
      if (agent === undefined) continue

      const path = join(dir, file)
      let buffer
      try { buffer = readFileSync(path) } catch { continue }
      let offset = readCursor(file)
      if (buffer.length <= offset) continue

      const lines = buffer.subarray(offset).toString('utf8').split('\n')
      // The final element is either '' (clean EOF) or a partial line: never consume it.
      for (let i = 0; i < lines.length - 1; i++) {
        const line = lines[i]
        const bytes = Buffer.byteLength(line + '\n', 'utf8')
        let row
        try { row = JSON.parse(line.trim()) } catch { row = null }
        if (row === null || typeof row.text !== 'string') {
          // Malformed line: skip it permanently so it cannot block the queue.
          offset += bytes
          advanceCursor(file, offset)
          continue
        }
        let mode
        try {
          mode = deliver(agent, row)
        } catch (error) {
          // Leave the line unconsumed: the next poll retries the same delivery.
          console.warn(`[dsh-session-inbox] delivery failed for ${sessionId} (${row.id ?? 'no-id'}):`,
            error instanceof Error ? error.message : String(error))
          break
        }
        offset += bytes
        advanceCursor(file, offset)
        delivered = true
        console.log(`[dsh-session-inbox] ${mode} -> ${sessionId} (${row.id ?? 'no-id'})`)
      }
    }
    return delivered
  }

  // Poll rather than watch: no watcher to lose across sleep/rename, and the
  // cost is one stat per inbox file per tick.
  const timer = setInterval(() => {
    try { pump() } catch (error) {
      console.warn('[dsh-session-inbox] pump failed:', error instanceof Error ? error.message : String(error))
    }
  }, pollMs)
  // Unref so an idle timer never keeps the host process alive on its own.
  if (typeof timer.unref === 'function') timer.unref()

  ctx.effect(() => () => clearInterval(timer))

  // Run once at mount so messages queued while the app was closed are not
  // delayed by a full poll interval.
  try { pump() } catch (error) {
    console.warn('[dsh-session-inbox] initial pump failed:', error instanceof Error ? error.message : String(error))
  }

  console.log(`[dsh-session-inbox] watching ${dir} (poll ${pollMs}ms)`)
}
