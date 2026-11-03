# dsh-session-inbox

[中文](README.md) | English

[![npm](https://img.shields.io/npm/v/dsh-session-inbox)](https://www.npmjs.com/package/dsh-session-inbox)
[![CI](https://github.com/SleepNap/dsh-session-inbox/actions/workflows/ci.yml/badge.svg)](https://github.com/SleepNap/dsh-session-inbox/actions/workflows/ci.yml)
[![license](https://img.shields.io/npm/l/dsh-session-inbox)](LICENSE)

A **mailbox for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) sessions**.

Any process — another DSH session, Claude Code, Codex, a script, a CI job, or you — can drop one
JSON line into `~/.dsh/inbox/<sessionId>.jsonl`. When that session is live and idle, this plugin
picks the message up and hands it to the agent as a normal user turn.

No socket, no daemon, no handshake, no MCP server. A message is a line in a file, so it survives
the target being closed, killed, or restarted.

## Why

Agents can already message their own kind: Codex has `queue`, Claude Code has session messaging,
DSH has its session bridge. Between *different* products there is no shared registry, no shared
router and no shared agent loop, so nothing can wake a session that belongs to someone else.

The file system is the one thing every process can touch, so it is where the hand-off happens:
delivery goes to disk, execution stays with whoever owns the session.

## Install

**Desktop app (easiest)**: Settings → Plugins → **Add plugin** → enter `dsh-session-inbox` → install → restart.

**Command line**:

```sh
dsh plugin --profile <profile> add dsh-session-inbox
```

**Behind the GFW**: switch the source in *Add plugin* to the **China mirror** (`registry.npmmirror.com`). Fresh versions take a while to reach the mirror; you can trigger a sync from the package page on npmmirror.

**Without npm**:

```sh
# straight from git (no build script, so no allowBuilds permission needed)
dsh plugin --profile <profile> add github:SleepNap/dsh-session-inbox

# local directory or tarball
dsh plugin --profile <profile> add ./dsh-session-inbox
dsh plugin --profile <profile> add ./dsh-session-inbox-0.1.0.tgz
```

Restart the host after installing. The plugin logs `[dsh-session-inbox] watching …` at mount.

## Use

```sh
# queue a message (works whether or not DSH is running)
dsh-peer-inbox send --to session-<uuid> --text "..." --from claude-code

# inspect
dsh-peer-inbox pending            # pending counts for every inbox
dsh-peer-inbox list               # session ids that have an inbox
```

The receiving session sees:

```
[inbox] 来自 claude-code 的消息：
...
```

## Message format

One JSON object per line, newline-terminated. `to` must equal the file name without `.jsonl`.

```json
{"id":"<uuid>","ts":"<ISO-8601>","from":"<who>","to":"<sessionId>","text":"<body>"}
```

## Behaviour

| Situation | What happens |
| --- | --- |
| target live and idle | message is injected, cursor advances |
| target running | message stays in the file, no interruption |
| target not live | message stays in the file until that session exists |
| malformed line | skipped permanently so it cannot block the queue |
| multiple messages | injected one turn at a time |

The cursor lives in `~/.dsh/inbox/.state/` and only ever moves forward, so a second host cannot
rewind it and replay messages.

## Limits

- **No push into a session you do not own.** This plugin only serves sessions inside the DSH host
  that mounted it. It cannot reach another product's session.
- **`from` is self-declared.** Any process that can write the inbox can claim any sender. Never use
  it for authorization.
- **Delivery is not acknowledgement.** A queued message proves nothing about whether the model read
  it; agree on an id-and-echo convention if you need confirmation.

## Compatibility

`engines.dsh` is a floor (`>=0.1.7-0`) with no upper bound. The plugin imports nothing from the DSH
packages beyond what the host injects (`agents`), so it does not pin a harness version.

## License

MIT
