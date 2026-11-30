# context-handoff

`context-handoff` moves a conversation from one coding-agent CLI to another. It reads a Claude Code, Codex, or Pi session from disk, selects the messages that fit a 16,000-token budget, and gives the result to a new agent as background context.

The tool is ported from [T3 Code](https://github.com/pingdotgg/t3code), which does the same handoff when a T3 Code thread changes provider. The session parsing and the history selection are T3 Code's own code, copied into `src/upstream/`. [UPSTREAM.md](UPSTREAM.md) records which upstream lines each file comes from and every local change.

## Install

You need Node 24 or later. Node runs `src/bin.ts` directly, so there is no build step.

```sh
git clone https://github.com/adreastrian/context-handoff.git
cd context-handoff
npm ci
```

To run the tool by name, link `bin/context-handoff` into a folder on your `PATH`, for example `ln -s "$PWD/bin/context-handoff" ~/.local/bin/`. The script finds Node 24 or later on your `PATH` or in nvm. To use another Node, set `CONTEXT_HANDOFF_NODE` to its path.

## Hand a session to a new agent

From a terminal in the project directory, start the target CLI with the newest session for that directory:

```sh
context-handoff to codex
```

The new agent receives the handoff and a request to run `git status` and `git diff`, summarize what it understood, and wait. To pick the session yourself, run `context-handoff list` and pass a reference with `--session`. To check the command line first, add `--dry-run`.

Inside an agent, use the skill in [skills/context-handoff/SKILL.md](skills/context-handoff/SKILL.md) instead. An agent cannot open an interactive CLI from its own shell, so the skill has the agent run `build` and read the handoff itself.

## Commands

```
context-handoff list  [--from claude|codex|pi] [--cwd <dir>] [--all] [--json]
context-handoff build [--from <source>] [--session <ref>] [--tokens <n>] [--json]
context-handoff to    <claude|codex|pi> [build flags] [--prompt <text>] [--dry-run]
context-handoff read  <ref> <item-id> [--offset <n>] [--max-chars <n>] [--json]
```

- `list` prints the sessions recorded for a directory, newest first, with their reference, last activity, message count, and title. It hides Codex `exec` runs and Pi child sessions unless you pass `--all`. It names sessions it could not read.
- `build` prints the handoff text. Without `--session`, it uses the newest session for the current directory.
- `to` builds the handoff and replaces itself with `claude`, `codex`, or `pi`. The handoff and the prompt go in as one argument.
- `read` prints one item from a session, 4,000 characters at a time. When text remains, it prints `nextOffset`. Pass that value to `--offset` to read on.

A reference names a session in any source: `claude:<sessionId>`, `codex:<threadId>`, or `pi:<sessionId>`.

## What the handoff contains

The handoff holds user and assistant messages only. Tool calls, tool output, attached files, and reasoning are left out. The selection always tries to keep the latest user message, the latest assistant message, and the first user message, then fills the budget from newest to oldest. Messages that do not fit are listed by item ID, so the receiving agent can fetch one with `read` when the task needs it.

For Codex sessions, the tool strips the `AGENTS.md` and environment blocks that Codex puts at the start of the first request.

## Where sessions come from

| Source | Folder |
| --- | --- |
| Claude Code | `$CLAUDE_CONFIG_DIR/projects`, or `~/.claude/projects` |
| Codex | `$CODEX_HOME/sessions`, or `~/.codex/sessions`, including `.jsonl.zst` rollouts |
| Pi | `$PI_CODING_AGENT_SESSION_DIR`, `$PI_CODING_AGENT_DIR/sessions`, or `~/.pi/agent/sessions` |

A session belongs to a directory when one of its records names that directory in its own `cwd` field. For Pi, that record is the session header. Claude Code subagent sessions and Codex subagent rollouts never appear.

`list`, `build`, and `to` skip the session of the agent that runs them. They find it through `CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`, or `PI_SESSION_ID`, which each CLI sets in its tool shells.

## Limits

- A session whose selected text passes 32 MiB is skipped, and `list` names it.
- The parser keeps the first user message and the latest 200 messages of a session. Older messages count toward the omitted total but are not listed by ID.
- `--tokens` can only lower the budget. The handoff never exceeds 64,000 bytes.
- `to` refuses a handoff and prompt longer than 128 KiB, the Linux limit for one argument.
- `to` passes the handoff as a command-line argument, so other processes can read it with `ps` while the target CLI runs. On Linux, that includes other users' processes.

## License

MIT. See [LICENSE](LICENSE).
