# Rigare AI Agent V10.4.0 — npm public bridge (Windows / macOS / Linux)

Windows / macOS / Linux, Node.js 20+, Python 3 with venv (3.12 recommended), Git for GitHub installs.

On Windows: install Node.js 20+ (`winget install OpenJS.NodeJS.LTS`), Python 3 with "Add python.exe to PATH" enabled, and Git. `raa` checks the Node version first and stops with upgrade instructions when it is older than 20. Only the public V10.1 client is included. The private engine and provider keys stay on the operator's cloud. No npm lifecycle scripts are used; setup is explicit.

macOS / Linux (bash, zsh):

```sh
npm install -g 'github:YOUR-ORG/rigare-ai-agent-mcp#v10.4.0'
raa setup
raa activate --server 'https://YOUR-STAGING-HOST' --email 'poc@example.com'
raa status
raa tools
claude mcp add --transport stdio --scope user raa -- "$(command -v raa)" mcp
codex mcp add raa -- "$(command -v raa)" mcp
```

Windows (PowerShell or Command Prompt) — **the quoting is different**. `cmd.exe` does not
treat `'` as a quote character and `$(...)` is POSIX shell syntax, so use `"` and `cmd /c`:

```bat
npm install -g "github:YOUR-ORG/rigare-ai-agent-mcp#v10.4.0"
raa setup
raa activate --server "https://YOUR-STAGING-HOST" --email "poc@example.com"
raa status
raa tools
claude mcp add --transport stdio --scope user raa -- cmd /c raa mcp
codex mcp add raa -- cmd /c raa mcp
```

`raa activate` strips a matching pair of surrounding quotes from `--server`, `--email`,
`--token` and `--label`, and says so on stderr. `cmd.exe` leaves `'...'` in the value, which
previously surfaced as a misleading "Rigare AI Agent requires HTTPS" error.

The password prompt hides what you type. Add `--show-password` to type it visibly, or skip
the prompt entirely with a portal-issued activation key:

```bat
raa activate --server "https://YOUR-HOST" --email "you@example.com" --token "mgk_..."
```

The key is single-use and expires 15 minutes after it is issued. The customer portal shows
the whole command with the key already embedded, so there is nothing to assemble by hand.

On Windows an MCP host cannot launch `raa` directly (npm installs it as `raa.cmd`, and
Node refuses to spawn `.cmd` without a shell), so the stdio command must go through `cmd /c`.
If `claude mcp list` shows the server failing to start, check that the stored args are
`["/c", "raa", "mcp"]`.

## Upgrading

```sh
raa-upgrade            # install the newest published version, then re-run setup
raa-upgrade --check    # only report whether a newer version exists
raa upgrade            # same as raa-upgrade
```

Inside Claude Code, type **`/raa-upgrade`** in a project where `raa init` has been run: the agent
runs `raa-upgrade` and reports the result. Restart Claude Code afterwards.

It reads the published tags of `kusao223/rigare-ai-agent-mcp`, compares them with the installed
version, and stops when there is nothing to do. The device registration and the key folder
are untouched, so no re-activation is needed after an upgrade.

## Releasing this device

One account may hold one active device. To move to a new machine, release the old one first:

```sh
raa deactivate
```

It signs the request with the device key, so no password and no activation key are needed.
The server marks the registration inactive and only then are `config.json` and the private
key deleted locally — never the other way round, or the device slot would stay used with no
key left to release it.

The same thing can be done from the customer portal (Devices page), per device or for all of
them, and the portal can release the old device and issue a fresh activation key in one step.

`--local-only` deletes the local files **without** releasing the server registration. Use it
only when the server cannot be reached at all; the slot then has to be freed in the portal.

## Work-start declaration (raa init)

To make this agent reliably announce **「Rigare AI Agentで作業を開始します。」** at the top of
every reply in a project, install the declaration hooks (project-scoped):

```sh
cd /path/to/your/project
raa init          # or: raa init /path/to/your/project
```

It writes `.claude/settings.json` (existing settings are merged, not replaced) and
`.claude/commands/raa-upgrade.md` (never overwritten if it already exists):

- declaration: a `UserPromptSubmit` hook that injects the requirement, and a `Stop` hook that
  sends the reply back once if the declaration is missing (a loop guard via `stop_hook_active`
  prevents retries). Override the sentence with the `RAA_DECLARATION` env var.
- 「究極並列実行」: a `UserPromptSubmit` hook (see below).
- 「テスト駆動開発」: a `UserPromptSubmit` hook and a `Stop` gate (see below).
- usage quota: a `UserPromptSubmit` and a `PostToolUse` hook that tell the agent when the quota
  is running low, and a `PreToolUse` (`Agent|Task`) and a `Stop` hook that hold it back (see below).
- `/raa-upgrade`: a slash command that runs `raa-upgrade`.

Restart Claude Code in that folder for the hooks to take effect. Running `raa init` again is
safe. If you installed an earlier version, run `raa init` once more after upgrading to get the
new hooks and the slash command.

The hooks keep their state and a small decision log (hook name, kind, short code, time — no
prompt text, file names or commands) under `<project>/.raa-guard/`. Add `.raa-guard/` to your
`.gitignore`.

## 「究極並列実行」 (parallel work)

Say 「究極並列実行で進めて」 in a project where `raa init` has been run. The hook measures how
many tasks this machine can run at once and gives the agent the procedure below. Mentioning the
phrase inside a question, a negation or a condition does not trigger it.

```sh
node <package>/bin/parallel.cjs limit [--want N]            # cores − 1, free memory ÷ 1.5 GB, hard cap 8; 1 when swap is busy or a reading fails
node <package>/bin/parallel.cjs plan <plan.json>            # validates the plan, returns the waves and the longest-path minutes
node <package>/bin/parallel.cjs prepare <root> <run> <plan.json>   # one git worktree per task under .raa-guard/parallel/<run>/
node <package>/bin/parallel.cjs settle <plan.json> <results.json>  # exit 0 only when every task is done
node <package>/bin/parallel.cjs cleanup <root> <run> [--force]
```

Plan: `{"failure":"abort","tasks":[{"id":"a","title":"…","dependencies":[],"minutes":10}]}`.
`failure` is required: `abort` (stop the rest after one failure) or `continue` (independent tasks
go on). Results: `{"a":"done"}` or `{"a":"failed"}`. A task with no result is never counted as
done. Each child worktree gets a hook that blocks destructive git operations, privilege
escalation and writes outside the worktree.

Limits: the package does not start the child agents itself — the agent does, following the
procedure. `prepare` refuses to run when the parent has uncommitted changes.

## 「テスト駆動開発」 (test-driven enforcement)

Say 「テスト駆動開発で進めて」 or 「完璧AIテスト駆動開発で進めて」 (both start the same
mechanism). To stop it: 「テスト駆動開発を解除して」.

Definition: for every arrow of the project's Mermaid sequence diagrams, evidence for all five
phases — root cause, fix, unit test, deploy, browser verification.

```sh
node <package>/bin/tdd.cjs freeze <project> <folder-with-diagrams>   # counts the arrows and freezes the scope (it cannot shrink later)
node <package>/bin/tdd.cjs record <project> <arrow> --root-cause … --fix … --unit-test … --deploy … --browser-verify …
node <package>/bin/tdd.cjs status <project>
node <package>/bin/tdd.cjs report <project>                          # record "not complete" honestly (valid 12 h, while the numbers still match)
```

While the mode is on, the `Stop` gate decides in this order: everything complete → pass; an
affirmative claim in the reply (「完璧」「合格」「問題なし」「PASS」…) → block; a valid
"not complete" report → pass; no frozen scope → block; otherwise → block and show the progress.
Negations such as 「完璧には達していません」 are not treated as claims. After three blocks in a
row the gate lets the reply through and prints one line on screen. The mode expires after 24 h.

Limits: the gate checks that evidence exists for all five phases, not that the evidence is true.

`node <package>/bin/check-tests.cjs <test files…>` runs `node --test` and exits 1 when a test
fails **or when no test ran at all**.

## Usage quota (利用枠)

Claude Code hands its usage figures (percentage used and reset time per window) to the status
line. `raa-statusline` notes them in `<project>/.raa-guard/quota.json` and the hooks act on them.
**This needs both the status line (below) and `raa init`.** Without the status line nothing is
noted, the state is "unknown", and the hooks do nothing.

| State | When | What happens |
|---|---|---|
| 通常 (normal) | more than 20% left | nothing |
| 節約 (save) | 20% or less left in the tightest window | a child agent starts only with `model: haiku`; no model, another model or `fork` is refused with the reason. Parallel limit 2 |
| 停止 (stop) | 5% or less left | no child agent starts. The agent is told to start no new work and to write a resume note. If it used tools and tries to finish without the note, the reply is sent back once. Parallel limit 1 |
| 不明 (unknown) | no note, a note older than 15 minutes, or only windows past their reset | nothing |

```sh
node <package>/bin/quota.cjs status [folder]                                   # the state as JSON
node <package>/bin/quota.cjs resume <folder> --done … --remaining … --next …   # write the resume note (--next is required, 600 characters each)
node <package>/bin/quota.cjs resume <folder>                                   # show the current note
```

The resume note stays on this machine (`.raa-guard/quota-resume.json`). It is handed to the
agent once, on the first prompt after the state reads normal or save again. The status line
shows the state next to the rate limit (`枠:通常` / `枠:節約` / `枠:停止`) when Claude Code
reports usage figures.

- `RAA_QUOTA_GATE=0` turns the holding-back off (child limits and the send-back).
- `RAA_QUOTA_LIGHT_MODELS=haiku,sonnet` changes which models pass while saving.

Limits: the parent agent's own tools are never blocked — only child agents started through the
`Agent` / `Task` tool are. Whether Claude Code reports usage figures on every plan has not been
verified; where it does not, the state stays "unknown". The content of the resume note is written
by the agent and is not checked.

## Status line (set automatically)

`raa-statusline` renders the Rigare AI Agent version and the device state in the Claude Code
status line.

**From 11.15.0, `raa setup`, `raa activate` and `raa init` set it for you** in
`~/.claude/settings.json` (`%USERPROFILE%\.claude\settings.json` on Windows). `raa-upgrade` runs
`raa setup`, so an existing installation gets it on upgrade. Reopen Claude Code to see it.

- If another status line is configured, the original settings file is first copied to
  `settings.json.before-raa-statusline`, then the entry is replaced.
- An existing Rigare AI Agent status line is left as it is. A settings file that cannot be read
  is not touched, and a failure never stops the installation.
- Pass `--no-statusline` to skip it.

To set it by hand instead:

```json
{
  "statusLine": { "type": "command", "command": "raa-statusline", "refreshInterval": 10 }
}
```

```
[high] ▊ ● Rigare AI Agent 稼働中 v11.2.0 ● A.Name │ Opus 5
  ●Enterprise │ my-project
🔧 MCP ●my-server │ Rigare AI Agent v11.2.0 ●mcp.your-host.example(local)
  RAAI ●3時間前 │ 残383日 │ TOOLS:12 │ CTX:79% │ $12.34 │ Rate:38%
💻 CPU:10% RAM:6.7/8G DISK:120G 47°C
```

Line by line:

1. Thinking effort, run state, product and version, user, Claude model.
   Run state is measured, not assumed: **稼働中** (green) the MCP server process is up,
   **待機** (yellow) this device is activated but the server is not running,
   **停止** (red) no device is activated here.
   The user name comes from `git config --global user.name`, then the OS full name,
   then the OS user name.
2. Plan and working folder.
3. MCP servers (● running / ○ not running) and this device.
4. `RAAI` how long since this client last served an MCP tool call; days left on the
   subscription; the number of tools the gateway offers; then the session figures Claude Code
   reports (context used, spend, rate limit).
5. The machine itself.

It reads only local files and the data Claude Code hands it — **no network call**, so it never
polls the gateway. CPU is a delta between refreshes, so it appears from the second refresh on.
Plan, `RAAI` and `TOOLS` come from small local notes written by `raa subscription` and by the
MCP server as it serves calls; without those notes the fields are omitted rather than guessed.

CPU temperature: macOS has no public API for it without elevated privileges, so a small
bundled Swift helper (`client/system/raa_mac_temp.swift`) reads the sensors through IOKit.
It is compiled once in the background on first run and cached under the client home, so the
temperature appears from the second refresh on. Without `swiftc` (Xcode Command Line Tools)
nothing is built and no temperature is shown. On Linux it is read from `/sys/class/thermal`.
No value is ever guessed.

Inside a project that has a local install under `.raa-runtime/.raa-client`, it shows that
registration (●host + `(local)`) rather than the global `~/.raa-client`.

**With CCAGI SDK installed**, its status line is used as the base and the Rigare AI Agent part is
appended to the line that mentions MCP, instead of replacing it. To see the standalone layout
above on such a machine — the same one your customers get — set:

```bash
RAA_STATUSLINE_SOLO=1        # also accepts true / yes / on (any case)
```

With it set, CCAGI SDK is not invoked at all and only the Rigare AI Agent status line is drawn.

If the command cannot be resolved on Windows, use `cmd /c raa-statusline`.

## Renamed from AIMCP (v10.2.0)

The product is **Rigare AI Agent**. The former `aimcp` naming is gone:

| Before (≤ v10.1.4) | Now (v10.2.0) |
|---|---|
| `aimcp` | **`raa`** |
| `@rigare-japan/aimcp` | **`@mgf/rigare-ai-agent`** |
| `github:kusao223/aimcp-mcp` | **`github:kusao223/rigare-ai-agent-mcp`** (the old URL redirects) |
| `~/.aimcp-client` | **`~/.raa-client`** — moved automatically on first run |
| MCP server name `aimcp` | **`raa`** |
| project-local `.aimcp/` | **`.raa/`** |

Coming from v10.1.x:

```bat
npm uninstall -g @rigare-japan/aimcp
npm install -g "github:kusao223/rigare-ai-agent-mcp#v10.4.0"
raa setup
raa status
claude mcp remove aimcp
claude mcp add --transport stdio --scope user raa -- cmd /c raa mcp
```

The device key is moved from `~/.aimcp-client` to `~/.raa-client` the first time `raa`
runs, so **the device does not have to be registered again**. Only the MCP host entry has to
be re-pointed, because the command name changed. The leftover `~/.aimcp-npm` folder holds the
old Python virtualenvs and can be deleted.

## Key storage permissions

NTFS ignores POSIX mode bits, so `0600` alone does not protect the device key on Windows.
`raa activate` therefore resets the ACL on `%USERPROFILE%\.raa-client`: inheritance is
removed and only the current user's SID keeps full control. If that step cannot run, the
client prints a warning instead of failing silently.

```sh
raa harden     # re-apply owner-only permissions and print the resulting ACL / mode bits
```

`raa harden` is a purely local command; it works before activation and makes no network call.
On macOS/Linux it reports the POSIX mode bits (`0700` folder, `0600` files), which are already
effective there.

## Device signing keys

| `--key-type` | Platform | Where the private key lives |
|---|---|---|
| `ed25519` (default) | Windows / macOS / Linux | PKCS#8 file, `0600` + owner-only ACL |
| `secure-enclave` | macOS only | Apple Secure Enclave, non-exportable |
| `windows-tpm` | Windows only | TPM 2.0 via CNG "Microsoft Platform Crypto Provider", non-exportable |

```sh
raa activate --server https://YOUR-HOST --email YOU@example.com --key-type windows-tpm
```

Hardware-backed key types are opt-in. Before any registration is sent, the client signs a
random challenge locally and verifies it against the exported public key; if that self-test
fails, nothing is registered and the device slot is not consumed. `windows-tpm` requires a
TPM 2.0 chip exposed through the Platform Crypto Provider; where it is unavailable, use the
default `ed25519`. The server verifies both hardware types as wire type `p256` and cannot
attest that a key is hardware-backed.

## Project-local installation

`raa-bootstrap --project` writes a launcher under `.raa/`. On Windows it is `raa.cmd`
(a batch wrapper); on macOS/Linux it is `raa` (`#!/bin/sh`, mode `0755`).

Replace placeholders with operator-issued values. Activation asks for the account password interactively. It stores device credentials outside the project (`~/.raa-client` by default); do not delete or share them. Existing device registrations may require administrator-assisted migration. The inherited client automatically installs/checks the Rigare AI Agent-authored OmniRoute skill on status/tools/MCP startup; it refuses collisions and does not install the upstream router. The npm installation itself does not modify agent configuration. Do not point hosts directly at `/v1/mcp/execute`: it uses an Rigare AI Agent-specific signed HTTPS protocol, not a standard remote MCP transport. The local bridge presents stdio MCP. Normal host conversations are not automatically verified. Only share synthetic or explicitly authorized sources during PoC. Provider calls can incur charges. The client is published as a public GitHub repository and installed with `npm install -g github:...`; it is not published to the npm registry.
