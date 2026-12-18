# context-handoff

Your agent ran out of usage mid-task? Pick the conversation up in another one. Works between Claude Code, Codex, Pi, and OpenCode.

![A fresh Codex session is told that Claude ran out of usage. Codex loads the context-handoff skill, runs context-handoff build --from claude, checks git diff, and says in a few lines where Claude stopped.](docs/demo.gif)

## Install

Paste this into your agent:

```
Install context-handoff by following https://raw.githubusercontent.com/adreastrian/context-handoff/main/AGENTS.md
```

Or do it yourself with Node 24 or later:

```sh
git clone https://github.com/adreastrian/context-handoff.git && cd context-handoff && npm ci
ln -s "$PWD/bin/context-handoff" ~/.local/bin/
ln -s "$PWD/skills/context-handoff" ~/.agents/skills/   # Codex, Pi, and OpenCode
ln -s "$PWD/skills/context-handoff" ~/.claude/skills/   # Claude Code
ln -s "$PWD/pi/prompts/context-handoff.md" ~/.pi/agent/prompts/   # Pi's /context-handoff command
```

For OpenCode, put the OpenCode 2 CLI on your PATH. The skill reads local sessions through the CLI. When you search all agents or select OpenCode, OpenCode can register the project in its local database even if it has no sessions.

## Inside an agent

In OpenCode, ask "Use context-handoff to list my Claude Code sessions." Pick a number to continue.

Type `/context-handoff` in Claude Code or Pi, or `$context-handoff` in Codex.

```
/context-handoff                # the newest session from any agent
/context-handoff codex          # the newest Codex session
/context-handoff list           # pick one from a numbered list
/context-handoff claude:<id>    # that exact session
```

## From a terminal

```sh
context-handoff list       # sessions for this directory
context-handoff to codex   # open Codex with the newest one
context-handoff to codex --from opencode
context-handoff to opencode --from claude
```

![In a terminal, context-handoff list shows the sessions for the project, then context-handoff to codex opens Codex, which reads the earlier conversation, checks git, and summarizes where the work stands.](docs/demo-terminal.gif)

`to` passes the handoff on the command line, so other processes on your machine can read it with `ps` while the agent runs.

---

Ported from [T3 Code](https://github.com/pingdotgg/t3code). [UPSTREAM.md](UPSTREAM.md) tracks the copied code. MIT licensed.
