# context-handoff

Hit a usage limit mid-task? Pick up where you left off in Claude Code, Codex, Pi, or OpenCode.

![A fresh Codex session is told that Claude ran out of usage. Codex loads the context-handoff skill, runs context-handoff build --from claude, checks git diff, and says in a few lines where Claude stopped.](docs/demo.gif)

## Install

Ask your agent to install the skill.

```
Install context-handoff by following https://raw.githubusercontent.com/adreastrian/context-handoff/main/AGENTS.md
```

To install it yourself, use Node 24 or later.

```sh
git clone https://github.com/adreastrian/context-handoff.git && cd context-handoff && npm ci
ln -s "$PWD/bin/context-handoff" ~/.local/bin/
ln -s "$PWD/skills/context-handoff" ~/.agents/skills/   # Codex, Pi, OpenCode 2 (CLI on PATH)
ln -s "$PWD/skills/context-handoff" ~/.claude/skills/   # Claude Code
ln -s "$PWD/pi/prompts/context-handoff.md" ~/.pi/agent/prompts/   # Pi's /context-handoff command
```

## Inside an agent

Open the same project and ask "Use context-handoff to list my sessions." Pick a number to continue.

You can also type `/context-handoff` in Claude Code or Pi, or `$context-handoff` in Codex.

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
```

![In a terminal, context-handoff list shows the sessions for the project, then context-handoff to codex opens Codex, which reads the earlier conversation, checks git, and summarizes where the work stands.](docs/demo-terminal.gif)

`to` passes the handoff on the command line, so other processes on your machine can read it with `ps` while the agent runs.

---

Ported from [T3 Code](https://github.com/pingdotgg/t3code). [UPSTREAM.md](UPSTREAM.md) tracks the copied code. MIT licensed.
