# pi-agy

The models of a Google AI Pro or Ultra subscription (Gemini 4 Neon, Carbon, Hydrogen, the Orchestrators, and the Claude models Antigravity gives the account) in [pi](https://github.com/earendil-works/pi) and [Pots](https://github.com/Crokily/pi-durable-bot), through Google's own Antigravity CLI (`agy`).

pi-agy does what [Antigravity's terms](https://antigravity.google/terms) allow: it runs the unmodified CLI as the user installed it, talks to it over the Agent Client Protocol as a third-party interface (`agy acp`), and gives it the host's tools as an MCP server. It never reads Antigravity's sign-in, and it never turns on AI credits.

## How it works

- **AGY runs the agent loop.** One run of pi is one turn of AGY's own agent. When AGY calls one of the host's tools, the call waits; pi's model request ends with that tool call; pi runs the tool; the next request brings the result back to the waiting call, and the same AGY turn goes on. Messages that arrive meanwhile steer the turn.
- **AGY's own tools for files and commands** (read_file, write_file, edit_file, run_command, search_web) replace the host's read, write, edit, bash, grep and find. The host's other tools (in Pots: send, react, call, task, screen, codemode) go to AGY over MCP, as `mcp_pi_<name>`. A host can turn AGY's own tools off for a conversation (`native: false`, below); its own tools then go over MCP too.
- **One `agy acp` process** serves every conversation of the host process, each in an AGY session of its own. A conversation keeps its session across restarts (`session/resume`); a conversation that pi rewrites (compaction, a new page) gets a new one with pi's whole view of it.
- **The host's system prompt** goes to AGY as an appended system prompt (`_meta.antigravity.systemPrompt.append`); changes during a conversation reach AGY as pi words them for models that take system messages mid-conversation.
- **pi-agy's hooks** (`.agents/hooks.json` in the folder `agy acp` runs in, so they apply to its sessions only): AGY's own tools may not read or change the paths the host protects; AGY's subagents, workflows, schedules and swarms are off (setting `agyAgents`); the host's masking of known secrets applies to the output of AGY's commands and file reads.
- **The host's command environment** reaches AGY's commands through `BASH_ENV`, per session.

## Use it

In Pots: `pots login` → "Sign in with a subscription" → "Google AI Pro or Ultra: Gemini and more through Antigravity". It adds pi-agy, installs `agy` with Google's own script when it is missing, and signs in with Antigravity's own sign-in. Then `pots service restart`, and a bot uses `"model": "agy/gemini-4-neon"`.

In pi: `pi -e npm:pi-agy`, then `/login agy`.

### Tool environment (for hosts)

A host that runs several agents in one process passes `toolEnvironment` with each request:

```ts
{ conversation, cwd, env, mask, protect, native }
```

`conversation` keeps forks of one session apart; `cwd` and `env` are where and with what the host's own commands run; `mask` masks known secrets in text; `protect` lists paths AGY's own tools must not touch; `native: false` turns AGY's own file and command tools off for the conversation. Without it, AGY works in the host process's folder and environment.

### Settings

Optional, in `~/.pi/agent/pi-agy/settings.json` (or `$PI_AGY_HOME/settings.json`): `command` (the agy command), `agyAgents` (true: AGY's own subagents, workflows, schedules and swarms may run), `nativeTools` (the host tools AGY's own replace), `protect` (more paths to keep AGY's own tools away from).

## What to know

- **Speed.** Each request runs as a turn of Google's agent. AGY adds its own steps, such as a closing summary after the last tool call, and checks every call of a host tool with its own safety monitor (about 1 to 1.5 seconds, more when the call looks risky).
- **Long host tools.** AGY gives up on a tool call after 3 minutes. pi-agy tells AGY at 150 seconds that the tool still runs, and the result comes to AGY later as a message.
- **Quota.** All conversations, and the person's own use of Antigravity, share the account's quota. `/usage` in `agy` shows it.
- **Data.** Google receives what the agent sees, under Antigravity's terms.
- **Not the host's tools.** AGY's own commands do not run under the host's own command machinery (in Pots, a systemd scope per command), and the host sees them only as records: in pi's trace and as notes in the answer.

## Develop

```sh
npm install
npm run check
npm test   # with a scripted stand-in for agy acp, no account needed
```

MIT license.
