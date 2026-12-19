# context-handoff

`context-handoff` reads a Claude Code, Codex, Pi, or OpenCode session from disk, keeps the user and assistant messages that fit a 16,000-token budget, and hands them to another of those agents as background context. This includes local sessions from the Claude, Codex, and OpenCode desktop apps. Inside an agent, the [skill](skills/context-handoff/SKILL.md) runs it. In a terminal, `context-handoff to <cli>` starts the target CLI with the handoff.

## Install for a user

1. Run `node --version`. The tool needs Node 24 or later. If Node is older or missing, tell the user and stop. The launcher also finds Node installed by nvm or mise, or at the path in `CONTEXT_HANDOFF_NODE`.
2. Clone the repository to `~/.local/share/context-handoff`, unless the user named another place, and run `npm ci` in it.
3. Link `bin/context-handoff` into a directory on `PATH`, such as `~/.local/bin`. The step is done when `context-handoff --version` prints a version from a new shell.
4. Link the `skills/context-handoff` folder into the skill folder of each CLI the user has (`command -v claude codex pi opencode`). Create the skill folder when it is missing.
   - Claude Code: `~/.claude/skills/context-handoff`
   - Codex, Pi, and OpenCode: `~/.agents/skills/context-handoff`
   
   For Pi, also link `pi/prompts/context-handoff.md` into `~/.pi/agent/prompts/`. The template gives Pi a `/context-handoff` command that shows its arguments as you type.

   If a `context-handoff` entry already exists there, leave it and tell the user.
5. Tell the user:
   - To pick up a session, type `/context-handoff` in Claude Code or Pi, or `$context-handoff` in Codex. Add `list` to pick from the sessions, or a CLI name for that CLI's newest session. In OpenCode, ask "Use context-handoff to take over Claude's session." Sessions started before the install need a restart to load the skill.
   - To move a session from a terminal, run `context-handoff to <claude|codex|pi|opencode>` in the project directory.
   - `to` passes the handoff as a command-line argument, so other processes on the machine can read it with `ps` while the target CLI runs.

To update, run `git pull && npm ci` in the clone.

## Behavior

`context-handoff <command> --help` lists the flags. The rest of this section is what the help does not say.

A reference names a session in any source: `claude:<sessionId>`, `codex:<threadId>`, `pi:<sessionId>`, or `opencode:<sessionId>`.

The skill reads an optional argument after its name: `list`, a source, or a reference. [SKILL.md](skills/context-handoff/SKILL.md) maps each one to a command.

The handoff holds user and assistant messages only. Tool calls, tool output, attached files, and reasoning are left out. The selection keeps the latest user message, the latest assistant message, and the first user message, then fills the budget from newest to oldest. It lists the IDs of messages that did not fit, and `read` fetches one. For Codex sessions, the tool strips the `AGENTS.md` and environment blocks that Codex puts at the start of the first request.

| Source | Session storage |
| --- | --- |
| Claude Code | `$CLAUDE_CONFIG_DIR/projects`, or `~/.claude/projects` |
| Codex | `$CODEX_HOME/sessions`, or `~/.codex/sessions`, including `.jsonl.zst` rollouts |
| Pi | `$PI_CODING_AGENT_SESSION_DIR`, `$PI_CODING_AGENT_DIR/sessions`, or `~/.pi/agent/sessions` |
| OpenCode 2 | Local sessions from `opencode session list` and `opencode session export` with `--standalone` |

OpenCode requires the CLI on PATH. Searching all sources or selecting OpenCode can register the project in its local database even when the project has no sessions. The adapter filters top-level sessions by exact directory. It uses the session reference for the JSON `file` field. The 32 MiB limit applies to the entire OpenCode export, including tool output.

A file-backed session belongs to a directory when one of its records names that directory in its own `cwd` field. For Pi, that record is the session header. Claude Code subagent sessions and Codex subagent rollouts never appear.
`list`, `build`, and `to` skip the session of the agent that runs them. They find it through `CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`, `PI_SESSION_ID`, or `OPENCODE_SESSION_ID`.

Limits:

- A session whose selected text passes 32 MiB is skipped, and `list` names it.
- The parser keeps the first user message and the latest 200 messages. Older messages count toward the omitted total but get no IDs.
- `--tokens` can only lower the budget. The handoff never exceeds 64,000 bytes.
- `to` refuses a handoff and prompt longer than 128 KiB, the Linux limit for one argument.

## Work on the code

- Run `npm test` and `npm run typecheck`. There is no build step.
- `src/upstream/` is code copied from T3 Code. Read [UPSTREAM.md](UPSTREAM.md) before you edit it. Mark every local change with a `// local:` comment and record it in UPSTREAM.md.
- When behavior changes, update this file, the README, and the skill in the same commit.
