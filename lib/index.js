/**
 * dsh-inbox — a mailbox for DSH sessions.
 *
 * External processes (another DSH session, Claude Code, Codex, a script, or the
 * user) drop one JSON object per line into ~/.dsh/inbox/<sessionId>.jsonl.
 * This plugin polls those files and, when the target session is live AND idle,
 * hands the message to that agent as a normal user turn.
 *
 * Semantics deliberately mirror Codex's queue:
 *   - delivery is decoupled from execution: writing never disturbs a running turn;
 *   - the message is plain text plus a sender, never a context transfer;
 *   - a message whose session is closed simply waits; nothing to reconnect;
 *   - the model is whatever that session already uses: the sender cannot pick it.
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

  /** Build the user message shape agent.followup expects. */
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
      // Not live, or mid-turn: leave the messages where they are.
      if (agent === undefined) continue
      if (agent.status !== 'idle') continue

      const path = join(dir, file)
      const size = existsSync(path) ? readFileSync(path).length : 0
      let offset = readCursor(file)
      if (size <= offset) continue

      const chunk = readFileSync(path).subarray(offset).toString('utf8')
      const lines = chunk.split('\n')
      // The final element is either '' (clean EOF) or a partial line: never consume it.
      for (let i = 0; i < lines.length - 1; i++) {
        const line = lines[i].trim()
        let row
        try { row = JSON.parse(line) } catch { row = null }
        if (row === null || typeof row.text !== 'string') {
          // Malformed line: skip it permanently so it cannot block the queue.
          offset += Buffer.byteLength(lines[i] + '\n', 'utf8')
          advanceCursor(file, offset)
          continue
        }
        agent.followup(userMessage(format(row)))
        offset += Buffer.byteLength(lines[i] + '\n', 'utf8')
        advanceCursor(file, offset)
        delivered = true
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
