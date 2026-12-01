# Changelog

## 0.1.1 (2026-12-02)

- When Google keeps answering HTTP 429 (`RESOURCE_EXHAUSTED`) to AGY's model requests for about a minute, pi-agy stops the turn with an error that says so: the subscription's quota may be used up (`/usage` in agy shows it), or Google refused the request, as its backend does for some system prompts. The host does not retry it. Before, agy retried for many minutes and said so only in its own log, and the bot was silent.
- agy acp writes its log to a file that pi-agy names (`--log-file`), in agy's own log folder: `~/.gemini/antigravity-cli/log/acp-server-<time>-pi-agy-<pid>.log`. pi-agy reads it while requests run. An agy without `--log-file` runs as before, without this check.

## 0.1.0 (2026-12-02)

First release. The models of a Google AI Pro or Ultra subscription for Pots and other hosts built on pi, through Google's unmodified Antigravity CLI (`agy acp`): one shared `agy acp` process, one AGY session per conversation, AGY's own tools for files, commands and web search, the host's other tools over MCP, the host's protected paths and secret masking applied to AGY's tools through AGY's hooks, Antigravity's own sign-in, and no run while AI credits are on.
