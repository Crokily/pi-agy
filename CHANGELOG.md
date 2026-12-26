# Changelog

## 0.1.5 (2026-12-26)

Use this version with Pots 0.9.13 or newer. With an older Pots, a bot whose model's quota is used up waits until the time Google named, and starts no child on that model before it, also when Google resets the quota earlier.

- When the quota is used up and Google names when it resets ("Resets in 87h37m40s"), pi-agy gives pi that time. Pots waits until then; the bot goes on by itself, and is woken when its children stopped for the quota, so it can let them go on. Before, Pots asked every 5 minutes for 6 hours, and then stopped asking. Signing in again ends the wait, also with another Google account. (#3)
- A turn that `agy acp` cuts because it was told to stop (SIGTERM) is an error that pi retries: the next request starts a new `agy acp`, and the conversation goes on where it was. Before, the cut turn counted as a finished answer.
- Known secrets are masked in what a command printed when it goes to the background (not on Windows), and in outputs over 1 MB. Before, AGY's model could see them there.
- A very large output of a command no longer holds up the host.
- Where the host masks secrets, commands now write to a pipe, not to a terminal, and each takes about 0.16 seconds longer (not on Windows). The README says what that changes.

## 0.1.4 (2026-12-23)

- When AGY is signed in already, the sign-in offers to keep the Google account or to sign in with a different one. After a switch, pi-agy restarts its `agy acp`: replies in progress go on by themselves on the new account, and conversations keep their AGY sessions. A cancelled or failed sign-in keeps the old account. (#2, thanks to @willhaveconsequences)
- pi-agy signs in with `agy login --no-browser` and passes on agy's question for the plan. Before, it used `agy acp --login`, which agy refuses when the computer was signed in with `agy login` or in agy's own terminal. An agy before 1.5.28, which has no `agy login`, still signs in with `agy acp --login`.

## 0.1.3 (2026-12-04)

- When Google keeps answering an AGY model request with HTTP 503 (`UNAVAILABLE`, "No capacity available for model …") or another server error for about a minute, pi-agy stops the turn, as it does for HTTP 429, with an error that names Google's answer as a server error; the host's retry rules decide when to try again (pi retries it a few times). Another failure in between, such as a network error, starts the minute again. Before, `agy` made 9 attempts in about 2.5 minutes, each sending the whole request again, and said so only in its log.
- A turn that `agy acp` reports as failed is an error for the host, not the model's answer. `agy acp` ends such a turn as if the model had answered, with the error as its last words (`\n⚠ <error>\n`), for example after its retries of a 503 end. Before, pi-agy gave those words to the host as the answer: in Pots the run ended as answered, and the bot was silent. pi-agy takes such a last chunk for AGY's report when the turn ends with `end_turn` and agy's log reported the error too (or there is no log). A used-up quota ("Individual quota reached") is final; anything else the host's retry rules judge.

## 0.1.2 (2026-12-02)

Windows, tested on Windows 11 with agy 1.5.21 and Pots 0.8.15:
- pi-agy finds agy where Google's Windows install script puts it, `%LOCALAPPDATA%\agy\bin\agy.exe`. Before, `pots login` failed right after it installed agy ("agy is not in ~/.local/bin or on PATH"), and a gateway that runs as a service, with the PATH it was installed with, said agy was not installed.
- pi-agy's hooks run on Windows. agy runs a hook's command with cmd.exe, which did not take the quoting pi-agy wrote, so every call of the host's tools failed, and on a Chinese Windows agy ended the turn.
- AGY's commands get the host's environment for their session on Windows too (in Pots: POTS_BOT, POTS_CHILD and the bot's PATH), so `pots wake` from such a command reaches the right bot and child. PowerShell has nothing like BASH_ENV: pi-agy's hook puts the settings at the start of the command.
- Paths the host protects are compared without case on Windows: a path with other capitals got past the check.
- A host process that exits on Windows no longer crashes with EPERM while it deletes the folder agy acp still runs in; the folder goes at the next start.

## 0.1.1 (2026-12-02)

- When Google keeps answering HTTP 429 (`RESOURCE_EXHAUSTED`) to AGY's model requests for about a minute, pi-agy stops the turn with an error that says so: the subscription's quota may be used up (`/usage` in agy shows it), or Google refused the request, as its backend does for some system prompts. The host does not retry it. Before, agy retried for many minutes and said so only in its own log, and the bot was silent.
- agy acp writes its log to a file that pi-agy names (`--log-file`), in agy's own log folder: `~/.gemini/antigravity-cli/log/acp-server-<time>-pi-agy-<pid>.log`. pi-agy reads it while requests run. An agy without `--log-file` runs as before, without this check.

## 0.1.0 (2026-12-02)

First release. The models of a Google AI Pro or Ultra subscription for Pots and other hosts built on pi, through Google's unmodified Antigravity CLI (`agy acp`): one shared `agy acp` process, one AGY session per conversation, AGY's own tools for files, commands and web search, the host's other tools over MCP, the host's protected paths and secret masking applied to AGY's tools through AGY's hooks, Antigravity's own sign-in, and no run while AI credits are on.
