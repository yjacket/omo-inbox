# omo-inbox

English | [한국어](README.ko.md)

One phone inbox for everything your omo agent sessions need from you. Each session is a thread. Questions, permission prompts, finished turns, blocked goals and visual boards arrive there as short Korean summaries, and you answer from the PC or the phone. The answer goes back into the session that asked. Node 24, plain ESM, zero npm dependencies, no build step.

## What it does
Every root interactive session (`ctx.mode === "tui"`) becomes a thread. Print, json and rpc runs and child sessions capture nothing. What lands in a thread:

| Kind | Comes from | You can |
| --- | --- | --- |
| `question` | the question tool (`ask-user:asked`) | pick options, write text, or comment |
| `permission` | a `Permission required:` dialog | allow once, deny, or deny with feedback |
| `turn` | a turn that ended and is waiting on you | reply, or tap 계속해 / 승인 / 진행 / 멈춰; or a next action (see Next actions) |
| `blocked` | a goal marked blocked | reply, or a next action |
| `done` | a goal marked complete | reply, or a next action |
| `progress` | each assistant message with text while a work span (episode, see Capture) is open | read; one gray line per message, never pushed, never unread |
| `board` | a visual board of this inbox (the proposal flow below) | open it |
| `notice` | another extension through `inbox:notice` or `inbox notify` | read, open |

- An agent run starting, or you typing in the terminal, moves the thread on: open `turn`, `blocked`, `done`, `progress` and `board` items close as `superseded` (`다음 작업으로 넘어감`). Questions and permissions close only when they are answered, time out or are cancelled. Progress lines stay visible in the thread whatever their status.
- One request is one episode: it gets one gray line per assistant message and one final message (`turn`, `blocked` or `done`) when the work really stops. Waiting on background work or a board is a line, not your turn. In trial mode there is no quiet `board` item; a desk board the session waits on shows on the newest line instead.
- Quitting omo or switching to another session (anything but `/reload`) closes every open item of that thread as `session-closed` (`세션 닫힘`). The thread moves to 끝남 and leaves 🙋, pushes and cache reminders. A reply sent to it waits in the mailbox and is delivered when that session is opened again.
- A phone answer to an open question is fed straight into the waiting question tool. If you answered in the terminal first, the phone answer is dropped and the thread shows the terminal's answer. A question that is no longer waiting gets the phone answer as one follow-up message.
- Each item gets a summary written for someone who didn't watch the session: headline, what the session was doing, the ask, the recommendation when the source has one, and what happens without an answer (see Summaries).
- Visual boards work exactly as in omo-desk: `inbox submit <boardDir>` validates a board folder, keeps a permanent record and prints a URL; the proposal page lets you mark frames, answer questions, comment, ask for a revision (`재요청`) or approve (`승인`); sessions answer with `inbox reply`, `inbox revise` and `inbox close`.
- The owner sees the board concept as **Review**: the Inbox button, the Review list, kind chips, link lines, wait labels, error texts and pushes all say Review. Identifiers keep their names (`board.json`, `visual-board`, `/p/<id>`, `/boards`, `/api/proposals`, the CLI verbs, item kind `board`).
- Whose turn it is. A thread reads 내 차례 when it has an open needs-you item and its session is live. When the session is off, it stays in 내 차례 with a gray `세션 꺼짐` chip only if something still asks: an open question, permission, blocked, notice or board item, a turn or done item whose summary `ask` is non-empty or whose model summary's headline or body still asks a question or names something for you to do (summaries written before `ask` carried to-dos), a turn or done item without a model summary whose final text ends with a question or a to-do, or a stalled-episode final. Otherwise it moves to 끝남. The items stay open, so a session that reconnects puts the thread back in 내 차례 by itself.
- Next actions. Every final (`turn`, `blocked`, `done`) gets a verdict on what's left: `done` (nothing left), `plan` (a plan waits to run), `ship` (uncommitted or unpushed work, or wrap-up), `ask` (it asks you), `blocked` or `stalled`. The thread page turns it into buttons: `세션 닫기`, `새 세션에서 실행`, `커밋·푸시`, `푸시`, up to two model suggestions and actions other extensions register. See Next actions.
- Over Tailscale the same pages are served on `https://<machine>.<tailnet>.ts.net:4388`.

## Install
```powershell
omo install git:github.com/yjacket/omo-inbox
```

That is the normal install. Node 24+ is required.

The first omo session sets up by itself within about a minute. The extension runs `inbox install --from-package` in the background under a lock (`<home>/setup.lock`). Setup copies the clone to `<home>/app`, writes `<home>/app/source.json` (channel `package`, source, sha, version), the launcher, the Run autostart value, the skill copies, the rule and the tailscale 4388 serve handler (behind the 443 guard), then starts the server. Only one setup runs however many sessions start. A failed setup is retried after 10 minutes; the state is in `<home>/setup-state.json` and each run leaves a line in `<home>/logs/install.log`.

Update every git-installed extension with `omo update --extensions` (only this one: `omo update --extension git:github.com/yjacket/omo-inbox`). Within about a minute the next session tick replaces the app and restarts the server, and idle sessions reload onto the new extension.

Remove in two steps. First `/inbox uninstall`: it removes the server, autostart, launcher, app, skills, rule and the 4388 handler, keeps `<home>/data`, and writes `<home>/disabled` so the package stays inert: while it exists, sessions show no footer and never set up or start the server. Then `omo remove git:github.com/yjacket/omo-inbox`. `/inbox install` re-enables a disabled package. If the package is removed without `/inbox uninstall`, the server notices the missing clone and uninstalls itself after 20 minutes (`INBOX_ORPHAN_GRACE_MS`).

Migration. An earlier install made by `install.ps1` or `inbox install` is taken over. While the old `<agentDir>/extensions/omo-inbox.ts` copy exists, the package extension only runs setup. Setup deletes the old copy and sessions reload.

Developer install, for development checks only. `inbox install` from a checkout (or `install.ps1`) still works and records channel `checkout` in `source.json`. The package never overrides it. Run `inbox uninstall` to hand over to the package, and switch back to the git install when you are done.

One line in Windows PowerShell installs from GitHub `main` without a checkout, as a developer install. No login is needed; a token from `GITHUB_TOKEN` or `gh auth token` is used only if present:

```powershell
irm https://raw.githubusercontent.com/yjacket/omo-inbox/main/install.ps1 | iex
```

Piped like this, `install.ps1` downloads `main` into a temp folder, runs the same `inbox install` as below and deletes the folder. It stops with one line when Node is older than 24. The options below need the checkout form.

From a checkout:

```powershell
.\install.ps1                 # = node bin\inbox.mjs install
.\install.ps1 --no-tailscale  # skip tailscale serve
.\install.ps1 --no-autostart  # skip the HKCU Run value
```

Install copies from the checkout the CLI lives in, not the current directory. Run from the installed copy (`<home>/app`), it refuses before stopping anything.

Steps, in order, each reporting `written | unchanged | skipped | failed:<reason>`:

| # | Step | What happens |
| --- | --- | --- |
| 0 | `stop` | If `/api/health` answers as omo-inbox (its body names `omo-inbox`), POST `/api/shutdown` and wait until health fails and the port is free (up to 30 s; a server shutting down keeps its port until its work has settled). Each health check and the shutdown request give up after 2 s or at the limit, whichever comes first; no check starts after the limit and an answer that comes after it does not count. A port that another program holds (any HTTP answer other than an omo-inbox health answer or an omo-inbox 503 `starting`/`closing`, including a 200 that names another program) is left alone: `stop: skipped`. A server whose port accepts connections but that does not answer health yet (busy, or still reading its threads) is waited for first, up to 180 s, until it answers or the port is free; still held and silent at the limit gives `failed:port <port> is held but does not answer`, and nothing else is touched; a package setup that stops here or at `failed:server did not stop` keeps its `source.json`, so the next one installs. |
| 1 | `app` | Move `<home>/app` to `<home>/app.prev` (delete it when the move fails), copy `bin src web extension skill rules org-skills package.json` into a new `<home>/app`. |
| 2 | `launcher` | Write `<home>/launch-hidden.vbs`, which runs node with `--max-semi-space-size=1 --max-old-space-size=1024 --report-exclude-env --report-exclude-network` on `<home>\app\src\server.mjs`, hidden. |
| 3 | `autostart` | `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` value `omo-inbox` = `wscript.exe "<home>\launch-hidden.vbs"`. |
| 4 | `extension` | Copy to `<agentDir>/extensions/omo-inbox.ts`. A package setup instead removes that old copy (`legacy removed\|absent`). |
| 4b | `mode` | Pick `trial` or `primary` (see Modes) and print `mode: <mode>`. |
| 5 | `skill` | Replace `~/.agents/skills/visual-board/` and `~/.claude/skills/visual-board/` with `<app>/skill/`. Skipped in trial mode. |
| 6 | `rule` | Copy `rules/visual-board.md` to `~/.claude/rules/visual-board.md`. Skipped in trial mode. |
| 7 | `config` | Read `tailscale status --json` into `publicBase`, `pcTailnetIps`, `owner`. Tailscale missing or not Running gives `null`, `[]`, `null`. |
| 8 | `tailscale` | Add the 4388 serve handler with the 443 guard (see Tailnet). |
| 9 | `server` | Start with `launchServer()` and wait for `/api/health` while the started process lives (up to 180 s; the server reads every thread before it listens). A server another launcher is already starting is waited for instead: setup follows the pid `server-bound.json` or the start lock names (the other launcher hands it to its server and quits), and starts the server itself when nothing is starting any more; `started:<pid>` names that server. `started:<pid>` deletes `app.prev`. A server setup started that exits first gives `failed:exited (<its last new server.log line>)`; with an `app.prev` that copy is put back and started the same way (`; previous app restored, started:<pid>`), and a package setup keeps its `source.json`, so the new sha is retried. Still no answer at the limit gives `failed:health timeout after 180 s (pid <pid> still starting)`. |

A package setup that finds the same sha already in `<home>/app` does nothing and prints `app: current`. The extension starts the server if it is down.

The last line is `열린 omo 세션에서 /reload 하면 확장이 반영됩니다.` Run `/reload` in open omo sessions.

`<home>` is `OMO_INBOX_HOME` or `~/.omo-inbox`. `<agentDir>` is `INBOX_AGENT_DIR`, `OMO_CODING_AGENT_DIR`, `SENPI_CODING_AGENT_DIR`, `PI_CODING_AGENT_DIR` or `~/.omo/agent`.

`inbox uninstall` shuts the server down (also one that holds the port without answering health, such as a server shutting down: it waits until the port is free, up to 30 s; one that does not stop in time gives `server: failed:server did not stop` and uninstall removes nothing; a port another program holds counts as `server: not-running` and gets no shutdown), deletes the Run value, removes the extension, both skill dirs and the rule, turns the 4388 handler off with the same guard, removes `<home>/app`, the launcher, `config.json`, `server.json`, `server-bound.json` and `server-start.lock`. It keeps `<home>/data` and prints `data kept: <path>`. When the removed app was a package install, it also writes `<home>/disabled`.

Overrides for tests and sandboxes: `INBOX_USER_HOME` (user home, default `os.homedir()`), `INBOX_RUN_VALUE` (Run value name, default `omo-inbox`), `INBOX_NO_TAILSCALE=1` (install, uninstall and doctor skip every tailscale call), `INBOX_AGENT_DIR` (checked first for `<agentDir>`), `INBOX_ORPHAN_GRACE_MS` (orphan uninstall delay, default 20 minutes).

`inbox uninstall` and `/inbox uninstall` never touch omo-desk.

`inbox doctor` checks health, the Run value, the launcher, the extension matching the app copy (for a package install: the clone's `extension/omo-inbox.ts` equals the app copy and the old `<agentDir>/extensions/omo-inbox.ts` is absent), skill and rule present, the 4388 handler present, no 4388 key in AllowFunnel, and the current 443 Web entry and AllowFunnel deep-equal `config.baseline443`. It prints `<check>: ok|fail <detail>` and exits 0 only when every check is ok.

### Modes, takeover and handback

`config.json` has `"mode": "trial" | "primary"`. `inbox mode` prints it.

- Install picks `primary` when no active omo-desk exists (no `<deskHome>/app/bin/desk.mjs`, or `<deskHome>/disabled` exists) and `trial` otherwise. `<deskHome>` is `INBOX_DESK_HOME` or `~/.omo-desk`.
- Trial runs next to omo-desk. Install prints `skill: skipped (trial)` and `rule: skipped (trial)` and writes neither, so agents keep using desk for boards. Turns that end while desk is holding a board become quiet `board` items, because desk already pushes for them.
- Primary writes the skill and rule. `inbox doctor` checks them only in primary mode, together with `<home>/takeover.json` (or no desk installed).

`inbox takeover` switches from desk to inbox. It needs trial mode and an active desk, else it prints `takeover: skipped (<reason>)`. Steps, one `<step>: <result>` line each:

1. Write `<home>/takeover.json` with the time and desk's `source.json`.
2. Copy every desk proposal missing in `<home>/data/proposals/` and every desk mailbox file into `<home>/mailbox/` (`import: <n> proposals, <m> mailbox files`). Nothing is moved; desk's data stays where it is.
3. Run `desk uninstall`. If it fails, takeover stops with `takeover: failed (desk uninstall)`; the import is harmless.
4. Write `<deskHome>/disabled`, and a shim `<deskHome>/app/bin/desk.mjs` (marker `SHIM.json` `{by: "omo-inbox"}`) that runs the inbox CLI, so old `desk` commands keep working.
5. Set mode primary and install the skill and rule.

`inbox handback` undoes it. It needs `takeover.json` and primary mode. It removes `<deskHome>/app` only when `SHIM.json` names omo-inbox, removes the skill and rule only when they are byte-equal to inbox's copies (else `kept (modified)`), removes `<deskHome>/disabled`, reinstalls desk from its recorded source (package: `install --from-package`; checkout: `install`; unknown: `desk: manual (/desk install)`), sets mode trial and renames `takeover.json` to `takeover-<epochMs>.json`. Boards created while inbox was primary stay in inbox and are not copied back.

## Use (CLI table)
`inbox` isn't on PATH. Agents run `node "<home>/app/bin/inbox.mjs" <command>`; the server and CLI print that exact prefix in their hints. `--json` prints the raw response JSON instead of the human lines.

| Command | Human stdout | Exit |
| --- | --- | --- |
| `submit <boardDir> [--title t] [--note n] [--new] [--session id] [--session-file path]` | `id: <id>`, `url: <url>`, `owner: <id>` or `owner: none` (plus `note: already submitted` when the server returned `existing`) | 0; 1 usage error; 2 invalid board (each error on stderr); 3 server unreachable; 8 duplicate open proposal with different content |
| `revise <id> <boardDir> [--note n] [--default text --kind k] [--session id] [--session-file path]` | `id: <id>` `rev: <n>` `url: <url>` `owner: <id>` or `owner: none` | 0; 1; 2; 3; 4 not found; 5 closed |
| `reply <id> <text...>` (or `--file <path>`, or `-` = stdin) `[--session id] [--session-file path]` | `ok <id> <status>` | 0; 1; 3; 4; 5 |
| `close <id> <summary...> [--session id] [--session-file path]` | `ok <id> closed`, then `record: VISUAL-APPROVED <YYYY-MM-DD> <id> <url>` when the latest feedback verdict is approve, else `record: VISUAL-CLOSED <YYYY-MM-DD> <id> <url>` | 0; 1; 3; 4; 5 |
| `show <id>` | `<title> (<id>) <status> <rev>안`, `url: <url>`, then one block per event (a report board reads `<status> 갱신 <n> report` and its `feedback` block reads `ack`) | 0; 3; 4 |
| `list [--product p] [--feature f] [--status s]` | `<id>\t<status>\t<product.name>\t<branch>\t<title>` per item | 0; 3 |
| `pending [--session id] [--session-file path]` | the pending notice text, or `none` | 0; 1; 3 |
| `wait <id> [--timeout sec]` | `WAITING <id>`; then `FEEDBACK <id> <seq>` + the feedback message, or `CLOSED <id>` | 0; 4; 6 timeout |
| `server status\|start\|stop\|restart` | `running pid=<pid> port=<port> version=<v>` or `stopped` | 0; 7 stopped (status) |
| `notify --producer p --key k --title t [--body b] [--urgency now\|soon\|fyi] [--session id] [--expires iso]` | `ok <itemId>` | 0; 1 usage error; 2 invalid notice (each detail on stderr); 3 server unreachable |
| `threads [--status s]` | `<status>\t<title>\t<product>\t<branch>\t<headline>` per thread | 0; 3 |
| `brief` | the brief text (see Brief) | 0; 3 |
| `defer <text...> [--session id] [--session-file path]` | `ok <deferId>` | 0; 1 usage error (no text, text over 300 characters, or no session); 3 |
| `undefer <deferId>` | `ok <deferId> done` | 0; 1; 3; 4 not found |
| `mode` | `trial` or `primary` | 0 |
| `takeover` | `<step>: <result>` lines (see Modes) | 0 switched; 1 skipped or failed |
| `handback` | `<step>: <result>` lines | 0 switched; 1 skipped or failed |
| `install [--from-package] [--no-tailscale] [--no-autostart]`, `uninstall`, `doctor` | `<step>: <result>` lines | 0 ok; 1 any failed |
| `org init --chief <id>:<name> [--org <id>:<name>:<headId>:<headName> ...] [--model <id>] [--thinking <level>] [--confidential] [--paused]` | `ok <home>`; without `--org` the home holds only the chief | 0; 1 refused (code on stderr); 2 usage error |
| `org owner observe [--json]` | `ok <sessions> sessions <ownerMessages> messages <projects> projects <n> sources <m> unavailable`; with `--json` the summary. Runs here, never calls the server; also reads `office/owner/sources.json` of the org home and `SCREENPIPE_API_KEY` of its own environment | 0; 1 |
| `org owner learn --file <items.json>` | `ok <added> added` or `ok unchanged` (`owner.learn` with the file's `preferences` and `corrections`; the chief only) | 0; 1; 2 |
| `org owner forget --list <preferences\|corrections> --text <text>` | `ok` | 0; 1; 2 |
| `org week place --file <plan.json>` | `ok <week> <placements> placements <minutes> minutes`; a refusal prints `<code> <index>` | 0; 1; 2 |
| `org inquiry answer <docketId> --file <file>` | `ok <docketId>`; a refusal prints its code | 0; 1; 2 |
| `org inquiry progress <docketId> --text <line>` | `ok <docketId> <n>`; a refusal prints its code | 0; 1; 2 |
| `org survey report --file <report.json>` | `ok <surveyId>` | 0; 1; 2 |
| `org consultant hire --name <name> [--mission <text>]` | `ok <personaId>` | 0; 1; 2 |
| `org plan propose --file <plan.json>` | `ok <proposalId> <revision>`; a refusal prints `<code> <path>`, the place in the plan that broke the rule (`teams[0].roles[1]`) | 0; 1; 2 |
| `org team add --name <name> --head <name> [--id <id>] [--budget <usd>]` | `ok <orgId> <headId>` | 0; 1; 2 |
| `org team rename <orgId> <name>` | `ok <orgId>` | 0; 1; 2 |
| `org team remove <orgId>` | `ok <orgId>`; `busy` prints work, persona, proposal and session IDs, as `org fire` does | 0; 1; 2 |
| `org startup resume` | `ok <epoch>` | 0; 1; 2 |
| `org status [--json]` | while a start-up runs, a first line `startup\t<stage>\t<held or ->\tround <n>`; then one line per organization and persona: id, state, open work, and budget as used/cap in USD with the level (`ok`, `warn`, `stop`) | 0; 1; 2 |
| `org rename <id> <name>` | `ok <id>` | 0; 1; 2 |
| `org hire --org <orgId> --name <name> --job <one line> [--model <id>] [--thinking <level>] [--budget <USD/week>] [--preset <id>]` | `ok <personaId>` | 0; 1; 2 |
| `org fire <personaId>` | `ok <personaId>` (a role or the consultant); `busy` includes work and session IDs | 0; 1; 2 |
| `org order show <workId>`, `org order ack <workId>` | the order as JSON (also without `--json`), or `ok` | 0; 1; 2 |
| `org order progress <workId> --text <text> [--next-check <ISO time>]`, `org order coord <workId> --need --reason`, `org order report <workId> --file <report.json>` | `ok <workId> <state>` | 0; 1; 2 |
| `org docket show <id>`, `org docket done <id> [--note <text>] [--ask <question>]` | the docket as JSON (also without `--json`), or `ok`; the note is stored as the docket's result; a head can use `--ask` on an unassigned route to ask the owner | 0; 1; 2 |
| `org assign <workId> --to <personaId> [--goal <goalId>]`, `org split <workId> --file <children.json>` (the file holds the children array), `org check <workId> --accept` or `--rework <gap>` | `ok <workId> <state>` | 0; 1; 2 |
| `org demand <id> --to <headId> --defect --want` | `ok` | 0; 1; 2 |
| `org decide <proposalId> --choice <value> --reason <text>` or `--to-owner` | `ok` (the chief secretary's proxy answer is `proposal.answer`; `--to-owner` is `proposal.escalate`) | 0; 1; 2 |
| `org propose-revise <proposalId> --form --file` (the file holds wording: `{question?, text?, speakable?}`; an attempt to change options or targets returns `bad_revision`) | `ok <proposalId> <n>` | 0; 1; 2 |
| `org goal set --org --file`, `org goal rm --org <org> <goalId>` | `ok`, or `ok <proposalId>` when a head asked. The goal file may carry `ownerMinutes` and `channel`. | 0; 1; 2 |
| `org budget set <orgOrPersonaId> <usd>` | `ok` | 0; 1; 2 |
| `org calendar put --file`, `org calendar rm <id>`, `org calendar sync --org <id>` | `ok` (`sync` pulls that remote organization's export now) | 0; 1; 2 |
| `org export --org <id>` | the export JSON | 0; 1; 2 |
| `org metrics [--json]` | one line per metric | 0; 1 |
| `org improve run`, `org improve show`, `org improve rollback` | `ok started`, `ok running` or `ok hold`; last change or `none`; `ok <cycle>` | 0; 1; 2 |
| `org add-remote --id <id> --name <name> --base <scheme://host:port>` | `ok <id>` | 0; 1; 2 |
| `org update <personaId> --file <patch.json>` | `ok <personaId> <rev>` | 0; 1; 2 |
| `org skill list [--persona <id>] [--json]` | one line per catalog skill: `*` when the persona carries it (else `-`), name, source (`app`, `home`, `path`), the presets that hold it, description; a persona's session marks its own; `--json` the catalog | 0; 1; 2 |
| `org skill presets [--json]` | one line per preset: id, name, source, its skills | 0; 1; 2 |
| `org skill add <name>`, `org skill remove <name>`, `org skill preset <id>` (`--persona <id>` for the owner) | `ok <personaId> <count>` or `ok <personaId> unchanged` | 0; 1; 2 |
| `org open <workId>` | `ok <via>` (`work.open` reopens that order's session in a terminal tab) | 0; 1; 2 |
| `org signal <proposalId> <kind>` | `ok` | 0; 1; 2 |
| `org pause`, `org resume` | `ok paused` or `ok running` | 0; 1 |
| `org doctor` | `ok` or `fail` lines: registry validates, every persona home has AGENTS.md starting with the marker, the org home is a git repository, policy validates, each persona's durable memory exists (`first run pending` when not), the skill catalog has no problem, every active persona's skills are in the catalog | 0; 1 any failed |

`inbox org` sends one command to `POST /api/org/cmd` or reads a GET route, and exits 3 when the server can't be reached. The CLI sends its session id (the `sessionOf` rule above) and the server maps it through the work item or docket to the acting persona. `--owner` marks an owner command; a session id that maps to nobody without `--owner` is refused with code `unknown_actor`; a call with no session id at all is the owner.

Exit 8 prints `open proposal exists: <id> <url> - use: inbox revise <id> <boardDir>, or inbox submit --new` on stderr.

`submit` and `revise` send the absolute board dir and the identity of the current directory; the server validates. Before talking to the server the CLI runs `ensure`: GET `/api/health` (1500 ms timeout). A foreign answer exits 3. On a version mismatch the CLI restarts the server (`/api/shutdown`, then a relaunch) only when the installed app's version equals the CLI's. Otherwise it warns `server version <x> differs from cli <y>; run install to update` and keeps using the running server. No answer launches the server unless one is already starting (see Server start below) or the port still accepts a connection: a server that holds the port but does not answer in time is busy, not gone, and a second one could not bind the port anyway; the CLI then writes `port <port> is held but does not answer; not starting another server` to stderr, and launches the server once the port is free during the health checks that follow (a server shutting down keeps its port until its work has settled). A 503 from a server that is starting or shutting down counts as no answer. Either way up to 20 health checks follow. `INBOX_URL` overrides the base URL, `INBOX_NO_ENSURE=1` skips launching, `INBOX_WAIT_POLL_MS` (default 2000) and `INBOX_ENSURE_POLL_MS` (default 500) set poll intervals.

Caller identity. `--session <id>` and `--session-file <path>` name the calling session explicitly. The session ID resolves as: explicit `--session` > `INBOX_SESSION` > `PI_SESSION_ID` > null. Without either option the env behavior is unchanged. `--session` alone records the file as null; `--session-file` is recorded exactly as given, and alone it keeps the ID resolution above. Paths are never read or inferred. A missing or blank value, or a value that starts with `--` (it would eat the next option), is a usage error: exit 1, checked before `ensure` and before any network call. Other option parsing, unknown options and accepted ID formats don't change. `sessionOf` is the CLI's single ownership resolution point: `submit` sends it as `identity.session`, `revise`, `reply` and `close` send it as `session`, `pending` queries with it. `submit` and `revise` print `owner:` from the server's `summary.owner`; `--json` output is unchanged.

Ownership. An unchanged resubmit (same hash, `existing`) keeps the existing owner, revision and event count, even when it's ownerless. An explicit `revise` from another session may move ownership; nothing takes it over automatically. Manual use without any session stays allowed and leaves the board ownerless. Env vars don't always cross process boundaries (a monitor lane or a stripped shell may lose `INBOX_SESSION`), so agents in such lanes pass `--session` themselves. `pending --session <id>` calls `/api/here` with that id, so it also counts that session as live (a session is live when it called `/api/here` within 90 s). The cwd identity is still the existing product key (`dir/<name>` without a remote). Source changes reach real sessions only after the installed copy is updated (`inbox install`, then `/reload` or restart).

On Windows the server is created through `Win32_Process.Create` (PowerShell, hidden) so it outlives the caller's terminal. If WMI fails, or any env key starts with `OMO_INBOX_` or `INBOX_`, it falls back to a detached `spawn`.

Server start. The port decides which server runs, and a launch never starts a server while another one is still loading. A server binds its port before it reads a single thread and keeps that socket to serve on; a copy that cannot bind it logs who holds the port and exits at once (see below), and removes the start lock if it names the copy or its launcher (the launcher passes `--launched-by <pid>`). So two servers never both read their threads. The config port must be a fixed port 1-65535; anything else logs `config port <port> is not a fixed port 1-65535; this copy exits` and exits 1, since every copy would get a port of its own. On shutdown the server answers new requests 503 `{ error: "closing" }`, drops the requests whose body has not fully arrived and cancels its push, reminder and stall timers; none is armed after that, also not by a request it is still handling. It waits for the requests it is still handling and for the work they or its timers started that can still write: next-action computations, pushes being sent (with their `pushed` mark) and the organization runtime closing, for up to 5 s. Then it stops writing threads, packs, proposals and drafts (a later write fails with `closing`, so work still running then, such as a fetch with no deadline, cannot write a thread any more and logs `shutdown: work still running after 5000 ms can no longer write threads`), and only then gives up the port, so the next server never writes beside it. Requests that come while the server reads its threads wait for it; one answered before its handler is set gets 503 `{ error: "starting" }`. `launchServer()` (used by `ensure`, `inbox server start` and setup) creates `<home>/server-start.lock` `{ pid, startedMs }` exclusively, then puts the started server's pid in it, and the server that binds the port names itself in it, whoever held it, so the lock no longer counts once that server listens. That server also writes `<home>/server-bound.json` `{ pid, port, boundMs }` before it reads a thread; only the process that holds the port writes it, so no launcher or other copy can change or remove it. While `server-bound.json` (only while its port accepts a connection, since a pid can outlive its server) or the lock names a live pid, under 10 minutes old, that `server.json` does not name yet (the server is still reading its threads), another launch starts nothing and answers `{ via: "starting", pid }`, with the pid `server-bound.json` names first; the CLI then only waits for health. A lock whose pid is gone, that is 10 minutes old or whose server already listens is taken over; one with no readable owner counts as held for 10 s after it was last written. The lock is created through a hard link from a temporary file and replaced by a rename, so a reader never finds it half written (a file system without hard links gets it created in place). The lock only saves starting copies that would leave at once, and any launcher may take it over or remove it: two launches that both take over one stale lock start two copies, and the one that does not get the port leaves. Once a server holds the port, `server-bound.json` names it whatever happened to the lock. Setup follows the pid the lock names when the launcher it waited for has handed over and quit, and starts the server itself when nothing is starting any more.

The server runs with `--max-semi-space-size=1 --max-old-space-size=1024 --report-exclude-env --report-exclude-network`: it keeps every thread event in memory, about 1 KB of heap each (125 MB at 121,000 events; the earlier 128 MB limit ran out while it served a large thread). It writes to `<home>/logs/server.log`: `server pid <pid> starting (node <v>, heap <used> MB of <limit> MB)`, `server pid <pid> listening on <port> after <ms> ms (heap ...)`, `shutdown requested (<access>)`, `port <port> is held by server pid <pid>; this copy exits`, `port <port> already answers as omo-inbox; this copy exits`, `port <port> is held by another process`, `port <port> is held by server pid <pid>, still starting; this copy exits` and `server pid <pid> exit code <code>`. Its stderr goes nowhere (WMI and the Run value start it hidden), so a fatal error that ends the process before any JavaScript runs, such as running out of heap, writes Node's diagnostic report to `<home>/logs/fatal-report.json` (compact; the two `--report-exclude-*` flags leave environment variables and network interfaces out). The next server to start turns it into `server pid <pid> died at <time>: <event> (heap <used> MB of <limit> MB; logs/fatal-report.prev.json)` and keeps the report as `fatal-report.prev.json`. A previous server named in `server.json` that is gone without an exit or died line gets `server pid <pid> (listening since <time>) ended without a line: killed, or crashed outside JavaScript`.

## Board format
A board is a folder with `board.json` (schema `visual-board/1`) and the files it references.

```
{ title: string (required, non-empty),
  lead?: string,
  sections?: [{ title: string, desc?: string,
    cards: [{ badge?, title?, layout?: 'one'|'two'|'', diagram?: boolean, gray?: boolean, note?, say?,
              frames: [[label, path], ...] (>= 1) }] }],
  questions?: [{ id: /^[A-Za-z0-9_-]{1,40}$/ unique, text, help?,
    options: [{ value: /^[A-Za-z0-9_.-]{1,60}$/ unique in the question, label, rec?: boolean, why? }] (>= 2) }],
  commentPlaceholder?: string,
  kind?: 'decision'|'report' }
```

- `kind` is `decision` when absent. Any other value is an error naming `kind`. A `report` board is a question-less completion report: any `questions` entry makes it invalid, with an error naming `questions`.

- Strict: any other key is an error. The prototype's top-level `id` is ignored and `sideSession` (string) shows as a gray note above `정할 것`.
- Frame labels are unique across the whole board; marks reference frames by label.
- `say` (card) is what `듣기` says for the card after its title, instead of its note: the pictures explained for the ear, in Korean.
- Up to 60 frames and 30 questions. A board needs at least one frame or one question.
- Frame paths are local files only. URLs and absolute paths are errors (`download the image into the board dir`), so the record keeps every picture it showed. Relative, forward slashes, no `:`, no empty / `.` / `..` segment, at most 200 chars, extension `.png .jpg .jpeg .gif .webp .svg .mmd`, a regular file inside the board dir.
- Collected files: `board.json`, every referenced frame, and for each `x.svg` its sibling `x.mmd` if it exists. The folder is never walked. Each file at most 20 MiB, total at most 100 MiB.
- Errors are English, one per line, prefixed with the JSON path, e.g. `questions[1].options: must have at least 2 options`.
- Every question gets one more option after its own, `직접 입력` with value `custom`. The value is reserved: an author option named `custom` is an error. Picking it opens a text field under the question, and the typed text is that question's answer.

See `skill/example/` for a working board.

## Inbox pages
### Threads list (`/`)

The header has `Inbox`, the `알림 받기` button, a **Review** button, `🙋 N` (threads in 내 차례, hidden ones not counted), and the links 대화 (`/live`) and 팀 (`/org`). The Review button carries a round badge with the number of Reviews waiting on you (`reviews.mine`, report Reviews included); there's no badge at 0, and it refreshes with the 5 s list poll. One row per thread: title, product and branch, status (chip `🙋 내 차례`, or `⛔ 막힘` when the newest item is blocked and `🔔 알림` for a notice, plus a gray `세션 꺼짐` chip when the session is off), the newest item's headline and time, unread count and a 🔥 badge while the prompt cache is warm. Threads that need you come first (oldest waiting first), then working, then ended (newest first). The section of threads that need you is titled `내 차례`. Hidden threads appear only in a last group `숨긴 대화 N`, folded by default; `펼치기` / `접기` toggles it and the open state is kept per browser in `localStorage` key `inbox.hiddenOpen`. A 내 차례 row with a next verdict gets a gray chip right after the status chip: `할 일 없음` (done), `실행 대기` (plan) or `마무리 남음` (ship). An ended row whose session quit with a plan or ship verdict gets the same chip. Ask, blocked and stalled rows get none.

Above the sections sits the brief card `브리핑` (see Brief): each part's line, then its items. An item is a link: a session to its thread, a Review to `/p/<id>`, a question or permission to its message, a deferred item to its thread. A deferred item also has `완료`, which closes it. `접기` / `펼치기` folds the card to the part lines; the state is kept per browser in `localStorage` key `inbox.briefOpen` (open by default). The card refreshes with the 5 s list poll.

A thread's title is the session name when it is Korean, else a model-written Korean title of your first request (omo names sessions in English, so this is the usual case), else `요청: <first request>` clipped to 24 characters. Notices without a session go to the `알림` thread.

Split view. A window at least 720 CSS px wide (`min-width: 720px`) is wide; anything narrower is narrow (phones, a folded Galaxy Z Fold). On a wide window `/` shows two panes across the full width: the list on the left at a fixed 340 px with its own scroll, and an `<iframe>` with `/s/<sid>` of the selected thread filling the rest, borderless and full height. The selection lives in the URL as `/?s=<sid>`, and a hash is kept (`/?s=<sid>#<itemId>` loads `/s/<sid>#<itemId>`). A row tap doesn't navigate the page: it pushes `/?s=<sid>` with `history.pushState`, loads the frame and marks the row selected (`aria-current="page"`), so back walks through earlier selections. The selection survives the 5 s poll. Without `?s=` the first row is selected (`history.replaceState`); an empty list leaves the right pane empty. A `?s=` not in the list still loads, and the thread page shows its own not-found state. On a narrow window `/` is the single list as before, and a URL with `?s=<sid>` is replaced by `/s/<sid>` plus its hash. Only threads split: Reviews (`/boards`, `/p/<id>`) stay full-page pages at every width.

### Thread page (`/s/<sid>`)

- Top bar: `‹ Inbox`, the title, a product·branch chip, the status chip (`🙋 내 차례` when it's your move, `⛔ 막힘` when the newest item is blocked), a gray `세션 꺼짐` chip when the session is off, and the 🔥 badge. A **숨기기** button sits left of `과정 보기`; on a hidden thread it reads **숨김 해제**.
- Agent bubbles (left, white): kind chip (질문 / 승인 요청 / 권한 요청 / 보고 / 막힘 / 끝남 / 진행 / 알림 / Review), bold headline, gray `하던 일 · <context>`, the body, the ask, option buttons (★권장 first with its reason; multi-select questions use checkboxes plus 보내기; each question has a 직접 쓰기 field), a gray `답이 없으면 · ...` line, and a footer with 듣기, 원문 보기 (the raw text rendered as Markdown: headings, lists, quotes, tables, code, bold, italic and https links; HTML in it stays literal text), 더 쉽게 (asks for a simpler summary) and the time.
- Your bubbles (right, yellow): what you sent and its state: `보내는 중`, `전달됨 ✓`, `늦게 전달됨`, or `세션이 꺼져 있어 다시 열면 전달됩니다`. A message the session queued while it holds new turns reads `세션이 멈춰 있어 터미널에서 재개하면 처리됩니다` (after Esc/Stop) or `세션이 중단됐다 다시 열려 터미널에서 재개하면 처리됩니다` (a session reopened after it died mid-run); it runs after terminal input or `/resume`. An answer still unconfirmed after 60 s offers 다시 보내기.
- System lines (center, gray): `터미널에서 답함`, `다음 작업으로 넘어감`, `시간 초과`, `Review · 열기`. Each progress item is one gray line `<headline>` without a background, shown whatever its status, so the lines of an episode stay above its final message.
- More system lines: a close as `closed-by-owner` reads `닫음`, as `handed-off` reads `새 세션으로 넘어감`. After a new-session launch the thread shows `새 세션을 여는 중`, and once the new session connects, `새 세션에서 이어감 · 열기` linking `/s/<new sid>`.
- The header toggle `과정 보기` (default on, kept in `localStorage` key `inbox.progressLines`) hides or shows the progress lines.
- While the session waits, the newest line gets ` · 기다리는 중: <label>` (백그라운드 작업, 모니터, 분리 실행 작업, 하위 작업, 작업 흐름, Review 답, 질문 답, 권한 답, 목표 이어가기, 다시 불러온 뒤 확인; a hold `hold:<source>` reads as its source; any other reason reads 다음 신호) and, for each desk board it waits on, `<title> · 열기` opening the board in a new tab.
- 원문 보기 of an episode final fetches the episode and lists every message of the span in order, each with its time and rendered as Markdown; a failed fetch shows `다시 시도`. Items without `meta.episode` show their own raw text as before.
- Composer at the bottom: quick chips 계속해 / 승인 / 진행 / 멈춰 (when the newest open item is a turn, blocked or done item, or the thread is working), a `답장` box and 보내기. It answers the newest open item that needs you (a question gets a comment, a turn gets a reply), or sends a free message when none is open.
- Next line: the bubble of the newest open final whose next state is done, plan, ship, blocked or stalled shows `다음 · <reason>` after the ask line. Ask finals get no next line.
- Next actions bar: for done, plan and ship the four chips are hidden and the next actions take their place, the primary one in the accent color. For ask, blocked and stalled the chips stay, followed by the provider actions and a ghost (outline) `세션 닫기` set apart by a gap. A tap locks every next button until the reply. They share the chips' row, size and shape.
- A continue action (`커밋·푸시`, `푸시`, model and provider prompts) is sent like a reply, so the session's next run supersedes the final and the composer returns to the working chips. On an off session it opens the reopen sheet first.
- Close sheet: a close with warnings, or a server answer `confirm_required`, opens `세션을 닫을까요?` listing each warning, with `닫기` and `취소`. Without warnings close posts at once. Status `세션을 닫는 중입니다.` (live session) or `세션을 닫았습니다.` (session off).
- New-session sheet: always asks `새 세션에서 실행할까요?` with `폴더 · <dir>`, `첫 메시지 · /skill:ulw-execute <slug>`, `실행` and `취소`. Status `새 세션을 여는 중입니다.`, then `새 세션을 열었습니다.` with `열기` to the new thread.
- Action errors: `계획 파일을 찾지 못했습니다.` (plan_missing), `상황이 바뀌었습니다. 다시 확인해 주세요.` (stale, the page refreshes at once), and the reopen texts `세션 폴더가 없어 열지 못했습니다.`, `터미널을 찾지 못했습니다.`, `세션을 열지 못했습니다.`, `이 기기에서는 열 수 없습니다.`. An action bubble still unconfirmed after 60 s reads `세션이 응답하지 않습니다` instead of offering 다시 보내기.
- A session that quit (the actionable closed final, see Next actions) keeps its plan and continue actions in the composer area until a handoff exists; continue goes through the reopen sheet.
- Terms: each summary term that appears in the headline, `하던 일`, body or ask is a dotted-underlined button. A tap opens a popover with its meaning just under the term, inside the bubble. Another tap, a tap outside or Escape closes it and focus returns to the term. Only one is open at a time, and it stays open across the poll re-render. There is no `용어 ·` line.
- 듣기 comes first in every agent bubble footer. A tap reads the headline, `하던 일` with its context, the body, the ask and the choices the bubble shows (each question's text, then number, label, 추천 and why; permission buttons by name) in Korean (ko-KR); the button reads 멈추기 while it speaks and 듣기 again at the end. Starting another message stops the first, so only one plays. Nothing plays without a tap, and the button is hidden when the browser has no speech.
- Reopen sheet: sending anything to a thread whose session is off (composer, quick chips, option picks, permission buttons, feedback or reply, 다시 보내기) first opens a sheet titled `세션이 꺼져 있습니다` with the line `다시 열면 이 답을 바로 전달합니다.` and two buttons, `다시 열고 보내기` and `나중에 전달`. Escape or a tap on the dim area closes it without sending and keeps the typed text. `나중에 전달` stores the reply as before. `다시 열고 보내기` stores it the same way and, only when that worked, asks the PC to reopen the session (see Session wake and capture). The composer status then reads `세션을 여는 중입니다.` and then one of: `세션을 열었습니다. 연결되면 전달됩니다.`, `세션 폴더가 없어 열지 못했습니다. 답은 다음에 열 때 전달됩니다.`, `열 세션을 찾지 못했습니다. 답은 다음에 열 때 전달됩니다.`, `터미널을 찾지 못했습니다. 답은 다음에 열 때 전달됩니다.`, `세션을 열지 못했습니다. 답은 다음에 열 때 전달됩니다.` or `이 기기에서는 열 수 없습니다. 답은 다음에 열 때 전달됩니다.`; it is empty when the session turned out to be live. 더 쉽게 is not gated. A failed hide shows `숨기지 못했습니다.` there.
- The page polls `GET /api/threads/<sid>?since=` every 3 s while visible. Session text is always set as text, never as HTML.
- Loaded as the top window on a wide window (at load or when the width changes), the page replaces itself with `/?s=<sid>` plus its hash, so notification taps land in the split view. Inside the split frame it's embedded: `<html>` gets `data-embed`, `‹ Inbox` is hidden, and links to other pages (`/p/...`, `/boards`) open in the top window (`<base target="_top">`; `target="_blank"` links keep it). The embedded page never redirects. Everything else works as above.
- When the question tool can't be reached from the phone, the bubble says `터미널에서 답해 주세요`; after a reload it says `리로드 후에는 터미널에서 답해 주세요`, and a phone answer becomes a follow-up message.

New pages send `Content-Security-Policy: default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'self'`.

### Proposal page (`/p/<id>`)

The Review list lives at `/boards` (title and heading `Review`, tab title `(N) Review`, status filter and chip `🙋 내 차례`). The page names Reviews as Review in its texts (`이 Review를 AI와 이야기하기`, `이미 끝난 Review입니다.`, `Review를 찾을 수 없습니다.`). A proposal page whose owner session is known has a `‹ 대화` link to that thread.

- Inline frames: a mouse or pen drag on a frame draws a numbered box right there; the other tools are in the viewer. Touch never draws inline, so a finger over a frame scrolls the page.
- Tap or click a frame without dragging (under 8 px of movement) and the frame opens full screen in the viewer. It works for pictures and for rendered `.mmd` diagrams.
- The viewer is a dialog over the page with a top bar: the frame label, `표시하기` and `닫기`. The picture starts fitted to the screen. Two fingers pinch-zoom (1x to 8x) around the midpoint, one finger or a mouse drag pans, the mouse wheel zooms around the cursor. The picture can't be dragged off the screen.
- With more than one picture or diagram on the board, the viewer steps through all of them in page order without closing: `‹` and `›` buttons at the stage's left and right edges, the ← and → keys (not while typing in the sheet's field), or a one-finger swipe left or right, mostly sideways and at least 60 px long, while the picture is at 1x and no drag tool is drawing. The top bar shows the place as `2 / 5`. It stops at the first and the last picture: the button on that side is disabled and not shown. Each step opens the next picture fitted, keeps `표시하기` and its tool as they were, and shows that picture's marks; marks are saved as you go (see Draft), so stepping away loses none.
- `표시하기` turns drawing on and shows a tool row under the top bar: `네모` (box), `동그라미` (ellipse), `화살표` (arrow), `번호` (number pin), `글자` (text) and `되돌리기`. Drawing stays on until `표시하기` is pressed again, so several marks go down in a row; two fingers still pinch and pan. 네모, 동그라미 and 화살표 are drawn with one finger or the mouse (the arrow points where the drag ends); 번호 and 글자 are placed with a tap or click. A tap on an existing mark selects it instead. `되돌리기` removes the newest mark made on this page that is still there. A mark made here is listed under `표시한 곳` with the inline boxes: normalized to the picture, numbered, sent with the feedback with its crop.
- Marks of this frame are drawn in the viewer. Tap one to select it; a new mark starts selected. The bottom of the viewer then shows its number, one field and `지우기`. The field is the mark's comment (`의견`), except on a 글자 mark, where it is the text drawn on the picture (`글자`; a new 글자 mark puts the cursor there). It is the same field the `표시한 곳` list shows, and `지우기` removes the mark everywhere. Tap outside every mark to put the sheet away. When the on-screen keyboard opens, the sheet moves above it.
- On a past revision or a closed proposal the viewer still opens for zoom and pan, but has no `표시하기` and no sheet.
- From revision 2 on, a `이 안이 나온 이유` card (report boards: `이 갱신이 나온 이유`) sits between the title and the lead. For the revision on screen it lists what led to it, in order: your feedback on the previous revision, the session's replies, then the revise note, in the same rows as `대화`, which still lists every event at the bottom. Revision 1 has no card, nor does a revision with no feedback, reply or note before it.
- `대화` and the `이 안이 나온 이유` card read like a chat on a light-blue background: your feedback (answers, comment, boxes) in yellow bubbles on the right without a name, the session's replies in white bubbles on the left headed `🤖 세션 답`, and submitted, revised and closed as small centered lines with their note in a gray pill.
- `재요청` sends your answers, comment and boxes and asks the session for a revised board; it needs at least one of them. A `직접 입력` answer counts once its field has text; picked with an empty field, both buttons stop with `직접 입력 칸이 비어 있습니다.` and move to that field. A 글자 mark without text stops them the same way with `글자 칸이 비어 있습니다.`. `승인` sends the same and approves the proposal: the session does the work without showing it again and closes it. Only an approval is tagged in the conversation. Both buttons lock on the first press, so one press sends once; a successful send goes back to the inbox, a failed one stays on the page with the reason. There is no close button: the session closes the proposal with `inbox close` when the work is done.
- Draft. Marks (frame, tool, place, text and note, from the list or the viewer), the overall comment and picked options are saved as you go: at once in this tab's `localStorage` copy (`inbox.draft.<id>.<tab>`, one per tab, kept only while the server has not confirmed it), and 0.7 s after the last change on the server (`draft.json` beside the proposal), so the same Review opened again on any device or after a browser restart shows them with `초안을 불러왔습니다.`. A line under the send row reads `저장 중…`, `저장됨` or `저장하지 못했습니다.` (retried every 5 s); while the server has not confirmed a change, leaving the page asks first. Each save names the server version it builds on. When another tab or device saved in between, nothing is overwritten: the line reads `다른 창에서 고친 초안이 있습니다.` with `불러오기` (take the other one) and `덮어쓰기` (keep this one). The draft records the revision it was written for and each box keeps its revision; a new revision never touches it, the comment and options come back on the new revision, and older boxes stay on their tab (`1안 · 표시 1`); boxes left only there do not bring up `초안을 불러왔습니다.`. While the conflict line shows, `재요청`, `승인` and `확인` are off. A send first saves pending changes and names the draft version it carries; a confirmed send clears the comment, the options and the boxes of the sent revision only when the server draft is still that version, so another tab's or device's newer draft stays. A failed send clears nothing, and closing the proposal deletes the draft.
- Report boards (`kind: report`) show one `확인` button instead of `재요청` and `승인`. It sends verdict `ack` with your comment and boxes. The header shows a `보고` chip, revision tabs, event tags and the new-revision banner read `갱신 n` instead of `n안`, and the `정할 것` card reads `확인` with no questions. A summary without `kind` renders as a decision board.
- The inbox shows a `보고` chip and `갱신 n` on report boards, a `보고 N` count, and groups open report boards under their own heading after the decision boards.
- Close with `닫기`, Esc or the phone's back gesture. The viewer is one history entry, so back closes it and the page stays where it was.
- `듣기` next to the title reads the open revision aloud with the device's own voice (Web Speech `speechSynthesis`, Korean). Order: the session's reply when it is the newest event; from revision 2 on, the `이 안이 나온 이유` card (each feedback and reply in it, then the revise note); the title; the lead; each section title, then each card's title and its `say` (else its note); each question with its options, saying which one is recommended and its `why`; then `여기까지입니다`. While it reads, the button says `멈추기` and a floating `멈추기` at the bottom left stays on screen as the page scrolls; the card being read is outlined and scrolled into view. When reading stops partway (`멈추기`, a speech-engine error, or the engine going silent while the page was in the background), the button says `이어 듣기` and goes on from the piece it was reading, and `처음부터` next to it reads from the top. Reading to the end returns it to `듣기`. Switching revision stops it and forgets the place.
- To answer by voice, use the phone keyboard's microphone in `전체 의견`. One comment can answer every question.

### Live (`/live`)

One page for talking with the voice assistant. Tap the big button once to start. Tap the state chip to interrupt an answer. A text box under the button sends typed text into the same conversation; typed text with no vendor running starts the `text` vendor. Above it sit the state chip (대기 중, 연결 중, 듣는 중, 생각 중, 말하는 중, 대화 중, 마이크 막힘, 오프라인, plus the vendor in use; `연결 중` and `생각 중` add their whole seconds once they last 3 seconds, as `연결 중 4초`), a GPT-Live talk's use under it (see Live voice), the topic line, and the cards the conversation shows: the draft panel with the full read-back, body and buttons, decision cards, `show` cards, and one card for each request handed to the chief (see Live voice). The open topics on the topic line are buttons; a tap returns to that topic (`topic.move` with move `resume`). A decision answer drafted in conversation gets its own confirmation card. A message to a session that wasn't delivered shows a card `보내지 못했습니다 · <세션>`. An error a vendor reports after it first listened adds a line `<vendor> 오류: <code>` to the conversation; a refused microphone shows as 마이크 막힘 instead. The roster lists an inbox session only when it doesn't belong to a persona (`state.personaSessions`).

`주머니 잠금` covers the page so a phone in a pocket can't tap anything; a long press of 1.5 s unlocks it (`?hold=<ms>` can only shorten the hold, for QA). The page resumes the conversation named by `?c=<convId>`, else the last one of this browser. See Live voice.

### Organization (`/org`)

The organization board starts with a form that asks only the chief's name, plus a confidentiality switch. While the organization starts itself, a stage line above the columns shows `조사`, `컨설팅`, `조직안` or `끝`, with a `대기` chip and a `다시 진행` button when the flow is held. The organization-plan card lists every team with its head, weekly budget and final goals, every person with one line of work, and every goal under its parent. Each local team block has `이름 바꾸기` and `없애기` (with an inline confirm; a `busy` answer shows its IDs in the block). After setup it shows each head, budget and quarterly, monthly and weekly goals as a tree. When no such goals exist for an organization, use `설정` to add them. The persona list shows budgets and skills, and lets the owner change the model and thinking level. The organization-plan card shows the preset each person starts with: the plan's, or the kind's (`head` for a head, `common` for a role) when the plan gives none. The hire form has `프리셋` (default `공통`). The board also shows open decisions (first on phones), open work, the calendar with conflicts, voice settings, and pause/resume.

The `나` section shows the owner's routine lines (`아직 모름` while the routine is unknown), what the chief learned (each preference and correction with `삭제`), each source with its state and reason, and a line for own time that couldn't be placed. In `일정` the week plan's items carry the chip `내 시간` with the goal's title and the team's name. The goal form has `내 시간(분)` for a week goal.

### Operations (`/ops`)

A full-screen view of the sessions the organization runs, opened from `운영 현황` in the `/org` header. It lists every persona session launched in the last 7 days or still running, newest first, under four counts: `진행 중` (its process runs), `대기` (its work item is on hold, waits for a check, coordination or decision, or has a next check ahead), `멈춤` (no process while its work is still open) and `끝남` (its work item or docket finished, or the work moved to another session). A tap on a count or a team filters the list. Each session shows its work title, team, persona, thread name, launch time, its task children as a tree, and the worktrees tied to it. The side column lists every known worktree with its repository, branch, GitHub link and tied sessions. A session is tied to a worktree only when it or a child runs inside it or wrote a file there with `edit`/`write`; a worktree used only through shell commands shows no session. Nothing is inferred: a value the server can't read shows `확인 안 됨`.

## Brief
The brief answers three things in a few short lines, written to be read on the phone or heard: where each session stands, what waits on your decision, and what was put off. `inbox brief`, `GET /api/brief` and the card on `/` show the same text.

- `지금 상태`: one item per thread, `<title>, <state>. <detail>`. Hidden threads and the `알림` thread are left out. A session appears if it has an item or owner activity within the last 48 hours, or still needs you, subject to the cutoff for final asks below. Items are ordered by the states below, then by most recent activity. The line reads `지금 상태: 세션 N개, 결정 기다림 a, 멈춤 b, 진행 중 c, 끝남 d.` and counts only sessions included in the list, with only non-zero counts and with `없음` when none qualify. The same line adds `그 밖에 오래된 세션 N개.` for omitted inactive sessions and `오래된 질문 N개.` for omitted final asks, when applicable. Thread titles use the stored title, including inbox-generated titles, or `이름 없는 세션` when missing, never the first prompt.
  - `결정 기다림`: an open question or permission request (its ask or headline), a decision Review waiting on you (its title), or an open final with next state `ask` (its ask or next reason) or `plan` (its next reason), in that order. A session waiting only on an open final is counted under `오래된 질문` instead of listed if its last item or owner activity was more than 7 days ago. Open questions, permission requests and decision Reviews have no brief age cutoff.
  - `멈춤`: an open blocked or stalled final still needs you. The detail is `막힘: ` or `진행 없음: ` and its headline. A recent final stopped by the owner also reads `멈춤`, with `중단함: ` and its headline.
  - `진행 중`: active work, with `지금: ` and the latest headline if available.
  - `끝남`: a finished report or turn even if the session is still open, with `다음: ` and the row's next label if it isn't `done`, otherwise the latest headline.
  - Only the session headlines used for stopped, active or finished work discard stray text after a broken separator chain such as `, :`; asks and deferred notes keep that text.
- `내 결정 기다림`: open decision Reviews waiting on you (status `mine`; report Reviews are left out) and open question and permission items of threads that aren't hidden, oldest first. Items read `Review, <title>. <wait>.`, `질문, <thread title>. <ask or headline>. <wait>.` and `권한 요청, <thread title>. <ask or headline>. <wait>.`, where the wait is `방금`, `<n>분째`, `<n>시간째` or `<n>일째`, counted from the Review's last submitted, revised or feedback event or the item's creation. The part line reads `내 결정 기다림: N건.`
- `미뤄 둔 일`: items an agent recorded with `inbox defer`, oldest first, `<text>. <product name>, <thread title>, <M월 D일>.`. The record belongs to the session's thread and stays when the session quits. `완료` on the card or `inbox undefer <deferId>` closes it. The part line reads `미뤄 둔 일: N건.`
- A part without items reads `<part>: 없음.`. Each part lists at most 5 items, then `외 N건.`.
- Item text never holds paths, URLs, item, Review or deferred ids, code or tables: they are removed, and each piece is clipped (title 24 characters, detail 60, deferred text 80). Ids stay as links on the card.
- Each item in `/api/brief` also carries `product`, the product key of its thread or Review (the key the lists use, such as `github.com/<owner>/<repo>`; null when unknown), so the items can be grouped by project. The card and `text` don't use it.
- `text` is each part's line followed by one `- <item>` line per item (and `- 외 N건.`), parts in the order above, one per line.
- Agents record a deferred item when you put something off (`나중에`, a parked branch): `node "<home>/app/bin/inbox.mjs" defer <text>`. The session comes from `--session`, `INBOX_SESSION` or `PI_SESSION_ID`, as for the other commands.

## Data layout
```
<home>/
  app/                 installed copy of the repo
  data/proposals/<id>/ the record (the server is its only writer)
    proposal.json      { v: 1, id, title, created, product, feature, session, kind }, written once and last
    revs/<n>/...       copied board files per revision
    events/<seq6>-<type>.json
    crops/<seq6>-<n>.png
    crops/<seq6>-v<i>.png   a marked frame drawn whole with its marks
    draft.json         { v, rev, at, comment, answers, answerTexts, marks: [{ rev, tool, frame, x, y, w, h | x2, y2 | text, comment }] }, the unsent draft; deleted on close
  data/threads/<sid>/  one folder per session thread
    thread.json        { v: 1, session, cwd, product, feature, worktree, branch, title, titleSource, firstRequest, created, ended, sessionFile, hidden }
    events/<seq6>-<type>.json   item, summary, answer, delivered, bridge, state, pushed, closed, activity, cache, read, next, actions, handoff, deferred, undeferred, followup
    events.pack.json   { v: 2, names, events }: the events of the event files it names, in one file (see Threads)
  data/live.json       session -> last /api/here time (epoch ms), restores liveness after a server restart
  data/views.json      { v: 1, views: { <proposal id>: <ISO time> }, shown: { <proposal id>: { rev, at } } }: the newest owner view of each Review page and when a revision's default was first shown (see Follow-ups, Board wake)
  data/board-followups.json   { v: 1, boards: { <proposal id>: [{ at, why, guess, form, reason }] } }: follow-ups sent for Reviews
  mailbox/<session>/<file>.json   answers and board feedback waiting for the extension, deleted after delivery
  ledger/<session>.json   delivery ids the extension already handled
  control/<session>/<deliveryId>.json   session-control files (close, run) waiting for the extension
  takeover.json        written by takeover, renamed by handback
  push/vapid.json      the server's VAPID key pair, created once
  push/subscriptions.json   browsers that turned notifications on
  server-start.lock    { pid, startedMs }: the server being started (see Server start)
  server-bound.json    { pid, port, boundMs }: the server that holds the port (see Server start)
  logs/server.log  logs/fatal-report.json   the server's lines and a fatal error's report (see Server start)
  logs/  config.json  server.json  launch-hidden.vbs
```

Threads:

- Item ids are `i-YYMMDD-xxxxxx`. Kinds `question permission turn blocked done progress board notice`; policies `needs-you progress quiet fyi`. The `_notices` thread holds notices without a session.
- Packs. A thread is read from its `events.pack.json` `{ v: 2, names, events }` plus every event file the pack does not name; on Windows one read per event file took 85-134 s at 128,000 events, the packs about 1 s. Event files are written once and never changed, so a pack is their copy and is not compared with them. It counts only when `v` is 2 and every name is a distinct event file that is still there, beside an event whose seq is the one that name starts with; any other pack counts as none, and every event file is read. Events are sorted by seq, then file name, and a new event's seq follows the highest seq any event file name starts with, read or not. After it listens the server packs every thread that has events and no pack, and every packed thread with 50 or more events outside its pack, from the events in memory, each with the file it was read from or written to: an event file a start could not read is not in memory, so no pack names it and the next start reads it. So a start reads only the event files outside the thread's pack: those written since it was packed, and any its last start could not read. It packs one thread per turn of the event loop, through a temporary file and a rename (a write that died leaves only the temporary file, which nothing reads), and logs `packed <n> threads in <ms> ms`, and `pack <sid> failed: <why>` for a write that failed, which leaves the previous pack in place.
- Episode items carry `meta.episode`. A line (`progress`) has `{key, seq, opener, openedAt}`; a final has `{key, opener, openedAt, closedAt, closeReason, lines, turns, interjections, questions}`. The key is `e:<sid>:<stamp of the last transcript entry when the episode opened>`, so every copy of the extension derives the same one.
- A `state` event `{state: "waiting"|"resumed", reasons, boards}` records why a line waits; the item exposes the latest one as `item.state`. A `pushed` event records that an item's push was sent, so a server restart never pushes it again.
- An `activity` event stores `cause` (`owner` or `system`; missing reads as `owner`).
- Item status: `closed` when closed; else `answered` when an answer has no matching `delivered`; else `delivered`; else `open`. Questions and permissions still open after 24 h read as closed `expired`.
- `thread.json` keys `sessionFile` (string or null, default null; the session file the extension reported, used by reopen) and `hidden` (boolean, default false). An older thread.json without them reads as null and false.
- `thread.json` key `executes` (string or null, default null): the plan slug this session runs itself, seen in its raw first input. A `next` event `{itemId, next}` stores a final's verdict, an `actions` event `{producer, actions}` a provider's list, and a `handoff` event `{itemId, to, via, status, slug}` a new-session launch (`via` `orca`, `wt` or `sink`; `status` `launching` or `connected`).
- A `deferred` event `{deferId, text}` records an item put off for later (id `d-YYMMDD-xxxxxx`, text 1 to 300 characters), and an `undeferred` event `{deferId, by}` (`owner` or `session`) closes it. Closing a session or its items never touches them.
- Close reasons add `closed-by-owner` (`닫음`) and `handed-off` (`새 세션으로 넘어감`) to `session-closed` (`세션 닫힘`).
- Thread status. A session is live when it called `/api/here` within 90 s, or sent a plain bye (`/reload`) within 90 s. `needs-you` when an open needs-you item exists and the session is live, or when the session is off and an open item still asks (see What it does); else `working` when live; else `ended`. Rows and the thread view carry `live`, `off` (needs-you while not live, never for `_notices`) and `hidden`.
- `delivered.how` is `bridge`, `message`, `late-message`, `dropped` (the terminal answered first), `refused` or `control` (a session-control file was applied). A message with the engine's `held` verdict is already admitted and is acked without resending. The detail is `held:refused` when the model refused the conversation twice in a row (a `blocked_by_history` hold, released by terminal input or a model switch) without Stop or an inherited hold, `held:interrupted` when `ctx.getPauseState()` identifies an `interrupted-run` hold without any of those, and `held:stop` otherwise. Older engines that report a hold only through `ctx.getPauseState()` use the same details.
- Mailbox files are `{v:1, type, ...}`: `item-answer` (itemId, kind, deliveryId, payload, text), `explain` (itemId), `followup` (itemId or proposalId, tier, form, why, guess, reason; see Follow-ups), or `board-feedback` (desk's payload; a file without `type` is board feedback).

Proposals:

- Ids are `YYMMDD-xxxx`. Every JSON write goes through a temp file and a rename. A revision is copied into `revs/<n>.tmp-<rand>` and renamed when complete; index rebuild ignores dirs without `proposal.json` and `*.tmp-*` dirs.
- Events: `submitted`, `feedback`, `reply`, `revised`, `closed`, numbered from 1 and never reused. `submitted` and `revised` carry a content `hash`.
- Status: any `closed` gives `closed`; otherwise, skipping session replies, a last `feedback` gives `theirs` (your feedback is waiting on the session, `approved` if the verdict was approve) and anything else gives `mine` (waiting on you). A reply never changes the status: after feedback the proposal stays `theirs` until the session revises or closes it. The pages show them as `끝남`, `🤖 처리 중` and `🙋 내 차례`.
- Owner is the session id of the latest event that has one.
- `kind` is written to `proposal.json` at submit and shown as `kind` in every summary; records without it read as `decision`. A revise keeps the kind; a revise whose board has a different kind is 400 `bad_input`.
- A feedback event's `answers` maps question id to the picked option value. A `custom` answer also has its text in `answerTexts` under the same id (trimmed, 1 to 2000 characters); `answerTexts` holds nothing else. The feedback message reads it as `<question> -> 직접 입력: <text>`, and `inbox show` prints each answer under its event.
- A feedback event's `marks` are `{ n, tool, frame, ..., comment, crop, where }`. `tool` is `box` or `ellipse` (`x y w h`), `arrow` (`x y` start, `x2 y2` end), `pin` (`x y`, shown as its number `n`) or `text` (`x y` and `text`, 1 to 200 characters); a mark without `tool` is a `box`. Coordinates are fractions 0 to 1 of the frame from its top-left corner, and `where` gives the place in percent: `x 12-32%, y 30-40%`, `(12%, 30%) -> (40%, 55%)` or `(12%, 30%)`. `views` lists `{ frame, image, marks }`: each marked frame drawn whole with all its marks and numbers (at most 1600 px on the long edge). The feedback message and `inbox show` print one line per mark, `표시 <n> (<frame>) <네모|동그라미|화살표|번호|글자> ["<text>" ]<where>[: <comment>][ | 그림: <crop>]`, and one `전체 그림 (<frame>, 표시 <n>, ...): <image>` line per view, with paths under the proposal folder.
- Verdicts: `change` and `approve` on decision boards, `ack` on report boards only (optional comment and marks, no answers). Any other pairing is 400 `bad_input`. An `ack` without comment and marks writes the feedback event, then a `closed` event `{ by: "user", summary: null }` in the same call, and writes no inbox file. Its feedback `delivery` is `none` because there is nothing to deliver. An `ack` with a comment or a mark writes only the feedback event: status becomes `theirs`, it's routed and delivered through the usual inbox and pending-notice path, and the owning or next session closes it with `inbox close`.
- Submitting the same feature + title again while open returns the existing proposal when the content hash matches, otherwise exit 8. `--new` always creates.
- Feedback `delivery` is computed: `none` (no owner, nothing to deliver (an `ack` without comment and marks), or the inbox write failed: the event is stored, the server retried once and logged it), `pending` (inbox file present), `delivered`.
- The delivered text (the inbox file's `text`, which `inbox wait` prints too) ends with a `처리:` line. After a `재요청` it tells the session to answer with `inbox revise` and that a 재요청 is not an approval, so the session neither calls the decision final nor starts the work. After `승인` or `확인` it lists `reply / revise / close`.
- Product key comes from the normalized `origin` remote (lowercased `host/path`), feature key is `<product key>#<branch>`, and the worktree path scopes counts and notices.

Older versions kept reports in `data/reports` and `data/issues`. The server no longer reads them, and `uninstall` keeps them like the rest of `data`.

`config.json`: `{ "v": 1, "port": 4387, "publicBase": "https://<machine>.<tailnet>.ts.net:4388" | null, "pcTailnetIps": [...], "owner": "<tailscale login>" | null, "baseline443": {...}, "mode": "trial" | "primary", "summary": { "enabled": true, "models": [...] }, "cacheLeadMinutes": 5, "progress": { "modelLines": true }, "episode": { "stallMinutes": 60 } }`. `server.json` is written only by the server: `{ "v", "name", "port", "pid", "started", "version" }`. Install doesn't write it. `next.closeTab` (default true) lets a close also close the Orca tab; `false` leaves the tab open.

Live conversations: `<home>/data/live/<convId>/events.jsonl`, one line per turn, tool call and state change, so a reloaded page resumes the same conversation.

The organization lives in its own home (see Organization, Org home):
```
<org home>/                  a private local git repository
  registry.json  policy.json  voice.md  AGENTS.md          (AGENTS.md: layer 1, every persona)
  office/chief/AGENTS.md                                   the chief secretary's home
  office/<consultantId>/AGENTS.md                          the consultant's home
  office/survey/<id>.json                                  survey reports (tracked)
  office/startup.json                                      start-up state (not tracked)
  office/owner/observe.json  office/owner/observe-state.json   survey summary and observer state (not tracked)
  office/owner/sources.json                                the owner's screen sources (not tracked)
  office/owner/profile.json                                what the chief learned about the owner (tracked)
  office/owner/routine.json  office/owner/duty.json  office/owner/weekplan.json   routine, duty marks, week plan record (not tracked)
  <org>/AGENTS.md  <org>/goals.json                        layer 2 and the goals
  <org>/<personaId>/AGENTS.md                              layer 3: the persona home and session cwd
  skills/<name>/SKILL.md  skills.json                      the owner's skills, skill paths and presets (never written by the server)
  calendar.json
  ledger/work/<id>.json  ledger/events-<YYYY-MM>.jsonl  ledger/commands-<YYYY-MM>.jsonl
  drafts/<id>.json  dockets/<id>.json  proposals/<id>.json
  reminders/<key>.json     {key, at, org, from, speakable, card}
  sessions.jsonl           {sessionId, personaId, workId|docketId, at}
  topics/events.jsonl  telemetry/<YYYY-MM>.jsonl  imports/<org>.json
  improve/state.json  improve/cycles/<n>.json
  paused                   present = no tick
  .gitignore
```
Git tracks only the definition files (`registry.json`, `policy.json`, `voice.md`, every `AGENTS.md`, `goals.json`, `improve/`) the survey reports (`office/survey/`) and the owner profile (`office/owner/profile.json`); `.gitignore` lists the record paths, and every commit names its paths. It also lists `office/startup.json` and the untracked `office/owner/` files. The server brings `.gitignore` up to date at every start, so a home an older version made ignores them too. Lines the owner added stay. A calendar item with `source: "chief"` is the owner's own time from the week plan and also carries `goalId` and `week`.

Each charter layer file carries a version marker. When a newer app ships a higher version, the file is rewritten with the new text, and git keeps the old text. With the same version only the facts are merged. The server runs this check once when the organization starts.

`config.json` key `live` holds the voice page settings: `vendor`, `openaiModel` (default `gpt-live-1.1`), `openaiVoice` (default `noeul`), `openaiBackendModel` and `geminiModel` (default `gemini-4-live`); keys of voice vendors never go into `config.json`.

## HTTP API
Server on `127.0.0.1:4387`. All POSTs need `content-type: application/json` and `x-inbox: 1` (else 403). Body limit 30 MiB (else 413). `/api/*` responses are `cache-control: no-store`; revision files are `public, max-age=31536000, immutable`.

| Method | Path | Access | Response |
| --- | --- | --- | --- |
| GET | `/` | read | threads list page |
| GET | `/s/<sid>`, `/boards` | read | thread page, proposal list page |
| GET | `/p/<id>` | read | proposal page |
| GET | `/web/<file>` | read | static file |
| GET | `/sw.js` | read | the service worker (`Service-Worker-Allowed: /`, `cache-control: no-cache`) |
| GET | `/files/<id>/revs/<n>/<path>`, `/files/<id>/crops/<file>` | read | file; traversal -> 403 |
| GET | `/api/health` | read | `{ ok, name: 'omo-inbox', version, pid, port }` |
| GET | `/api/caps` | read | `{ access, open, targets }` |
| GET | `/api/proposals?product=&feature=&status=` | read | `{ items, facets, counts }` (counts = unfiltered `{ mine, theirs, closed, reports }`; `reports` = open report boards) |
| GET | `/api/p/<id>?since=<seq>` | read | `{ proposal, summary, url, revs, events, draft }`; `draft` is `{ v: 0 }` before the first save |
| POST | `/api/p/<id>/feedback` | feedback | `{ ok, seq, status, routed, delivery, draft }`; verdict `change`, `approve` or `ack` (see Data layout); body `draftBase` is the draft version the page sent from, and `draft` is `cleared` or `kept` |
| POST | `/api/p/<id>/shown` | feedback | body `{ rev, source, proceedAt }` -> `{ ok, proceedAt }`; `source` is `display` (the service worker, once the phone displayed a revise notification that carries a default) or `page` (the Review page, once the default line it drew has been painted); `proceedAt` is the time that notification or line showed; only the newest revision counts, the first confirmation wins, and the stored proceed time is the later of the shown time and the rule's time (see Board wake) |
| POST | `/api/p/<id>/viewed` | feedback | `{ rev }` -> `{ ok, proceedAt, offer }`; records the newest owner view of the Review page in `data/views.json` and never marks a default shown; `proceedAt` is the stored proceed time of the newest revision's shown default, else null; `offer` is the time the page draws for a newest-revision default not shown yet (now plus `nudge.vetoMin`), else null; the page sends it on load and again when a newer revision arrives |
| POST | `/api/p/<id>/draft` | feedback | body `{ base, rev, comment, answers, answerTexts, marks: [{ rev, frame, x, y, w, h, comment }] }` → `{ v, at }`; a `base` other than the saved `v` is 409 `{ error: "conflict", draft }`; at most 100 answers, ids up to 200 and values up to 1000 characters; `answerTexts` the same ids with texts up to 2000 characters |
| GET | `/api/push/key` | read | `{ publicKey }` (VAPID, base64url) |
| POST | `/api/push/subscribe` | feedback | `{ ok }`, then a welcome push to that browser |
| POST | `/api/push/unsubscribe` | feedback | `{ ok }` |
| POST | `/api/open` | open | `{ ok, cmd }` |
| POST | `/api/proposals` | session | `{ summary, url, existing }` |
| POST | `/api/p/<id>/revise` | session | `{ summary, url }`; body `default` (text, at most 200 characters) with `kind` shows a default with a proceed time (see Board wake); 400 `owner_only` when `autonomyAllowed` refuses it |
| POST | `/api/p/<id>/reply` | session | `{ summary }` |
| POST | `/api/p/<id>/close` | session | `{ summary }` |
| GET | `/api/here?cwd=&session=[&start=1][&idle=0\|1]` | session | `{ product, feature, mine, theirs, pending, waiting, notice, noticeKeys, footer }` |
| GET | `/api/reported?session=&since=<epoch ms>` | session | `{ board, reply }`: the newest submit or revise time and the newest reply time (ISO) of that session at or after `since`, each `null` when none; 400 without `session` or `since` |
| POST | `/api/bye` | session | `{session, closed?}` -> `{ ok }`; `closed: true` closes the thread's open items as `session-closed` |
| POST | `/api/shutdown` | session | `{ ok }`, then exit |
| POST | `/api/threads/<sid>/items` | session | `{kind, policy, dedupeKey, raw, meta}` -> `{item, created, summaryRequest\|null, summaryConfig}` |
| POST | `/api/items/<itemId>/summary` | session | `{text, model, simpler, followup?}` -> `{ok, summary}`; an invalid summary keeps the heuristic one and answers `{ok: false}`; `followup: true` marks a follow-up rewrite (see Follow-ups) |
| POST | `/api/items/<itemId>/close` | session | `{reason, resolvedBy}` |
| POST | `/api/threads/<sid>/activity` | session | `{source, cause}`; `cause` `owner` (default) or `system` |
| POST | `/api/items/<itemId>/state` | session | `{state: "waiting"\|"resumed", reasons (<= 10, each <= 40 chars), boards (<= 5 `{id, title <= 80, url}` with an http(s) url)}` -> `{ok}`; anything else 400 |
| POST | `/api/threads/<sid>/cache` | session | `{warmUntil, ttlSec}` |
| POST | `/api/threads/<sid>/meta` | session | `{title?, ended?, sessionFile?, ...meta}` |
| POST | `/api/items/<itemId>/answer` | feedback | `{answers?, text?, comment?, choice?, feedbackText?}` -> `{ok, deliveryId}`; 409 `{error: "closed", reason}`; 400 `question_incomplete` / `invalid_answer` |
| POST | `/api/threads/<sid>/message` | feedback | `{text}`; a free message, on a new `turn` item when none is open |
| POST | `/api/items/<itemId>/explain` | feedback | `{ok}`; 409 when the session is not live |
| POST | `/api/items/<itemId>/delivered` | session | `{deliveryId, how, detail}`; how `control` acks a session-control file, `dropped` with detail `item closed` or `stale` |
| POST | `/api/threads/<sid>/read` | feedback | `{seq}` |
| POST | `/api/notices` | session | a v1 notice (see Notices for other extensions); 400 with `details` |
| GET | `/api/threads?status=` | read | `{items: rows, counts: {needsYou, working, ended, hidden}, reviews: {mine}}`; rows carry `live`, `off`, `hidden` and include hidden threads with `hidden: true` (so does `inbox threads --json`); `needsYou` leaves hidden threads out |
| GET | `/api/brief` | read | `{at, parts: [{key: "sessions"\|"decisions"\|"deferred", title, line, items: [{text, href, product, deferId?}], more}], text}` (see Brief) |
| POST | `/api/threads/<sid>/deferred` | session | `{text}` -> `{ok, deferId}`; 400 `bad_input` |
| POST | `/api/deferred/<deferId>/done` | feedback | `{by?}` (`owner`, the default, or `session`) -> `{ok}`, also for one already closed; 400 `bad_input` for another `by`; 404 `not_found` |
| POST | `/api/threads/<sid>/hide` | feedback | `{hidden: boolean}` -> `{ok, hidden}`; 400 `bad_input`; 404 `not_found` |
| GET | `/api/threads/<sid>/followup` | read | `{rewrite, autoProceed}`, each `{on: boolean, source: "session"\|"policy", policy: boolean}` (`policy` is the organization's value) (see Follow-ups, Switches) |
| POST | `/api/threads/<sid>/followup` | feedback or session | `{rewrite?, autoProceed?}`, each `true`, `false` or `null` (back to the policy) -> the same shape as GET; 400 `bad_input` |
| POST | `/api/threads/<sid>/reopen` | reopen | `{}` -> `{ok, via: "orca"\|"wt"\|"sink", already?}`; 409 `{error: "live"\|"cwd_missing"\|"no_session"}`; 503 `no_launcher`; 502 `launch_failed`; 404 `not_found`; 400 for the `_notices` thread |
| POST | `/api/items/<itemId>/action` | reopen | `{action, confirm?}` -> `{ok, via: "message"\|"session"\|"offline"\|"orca"\|"wt"\|"sink", deliveryId?, off?, session?}`; 404 `not_found`; 400 `bad_input` (no such action id); 409 `{error: "closed", reason}`, `busy`, `off`, `confirm_required` `{warnings}`, `stale` `{next}`, `plan_missing`, `cwd_missing`; 503 `no_launcher`; 502 `launch_failed`; 403 `forbidden` |
| POST | `/api/threads/<sid>/actions` | session | `{producer, actions}` -> `{ok}`; 400 `bad_input` with `details` |
| GET | `/api/threads/<sid>?since=` | read | `{thread, items: [item + status + summary + answers], events}`; progress items come without `raw.text` |
| GET | `/api/threads/<sid>/episodes/<key>` | read | `{request, lines: [{id, at, text, headline}], final: {id, at, text} \| null}` in order; a last line equal to the final is not repeated |
| GET | `/api/items/<itemId>` | read | the item with its status and delivered deliveryIds |
| GET | `/live`, `/org` | read | live page, organization page |
| GET | `/api/org/state` | read | `{exists, paused, policy, orgs, personas, personaSessions, counts, openProposals, oldestWaitMs, waiting, startup, owner, modelOptions, inputVendors, liveModels, chief}`: `startup` is `null` or `{stage, held, epoch, since, round, consultantId, proposalId, surveyId, observedAt}`; each organization with `goals`, `usedUsd` and `budgetLevel`, each persona with `usedUsd`, `budgetLevel`, `running` and `memoryReady`; `owner` is `{routine: {known, at, lines, quiet, channels}, now, day, sources, profile, week}`: `now` is `active`, `quiet`, `other` or `unknown`, `sources` holds `{id, kind, state, reason}`, and `week` holds this week's placements and what couldn't be placed; `modelOptions` is `{models, thinkingLevels}`, the choices for a persona and for the browser voice model; `inputVendors` lists the vendors a card's voice input can use now; `liveModels` holds the paid vendors' models, `{"openai-live": {model, backend}, "gemini-live": {model}}`. It holds no table of counts; `chief` is `null` without an active chief, else `{open: [{id, kind, state, createdAt, launchedAt, intent, progress}], recent: [{id, intent, state, reason, at}]}`: `open` is every queued or launched docket of the chief, oldest first (`intent` only for an inquiry, `progress` its last progress line `{n, text, at}` or `null`), `recent` the inquiries closed in the last 30 minutes (`answered` or `unanswered`, with `reason` `silent`, `overdue` or `ended` when unanswered, else `null`), newest first, at most 5 |
| GET | `/api/org/skills` | read | `{defaults, skills: [{name, description, source, presets}], presets: [{id, name, for, source, skills}], problems: [{code, path}], mine}`: `defaults` is the preset each kind gets without one; `mine` is the skills of the persona of `?session=<sid>` or `?persona=<id>`, else `null` |
| GET | `/api/org/sessions` | read | `{at, sessions, worktrees}`: the sessions of `/ops`, newest first, each `{sessionId, name, personaId, personaName, org, orgName, launchedAt, workId, docketId, docketKind, title, status, via, cwd, children, worktrees}`; `via` is how the session was launched (`orca`, `hc` (also for `orca+hc`, whose Orca tab only shows it), `herdr`, `headless`, or `wt` for a Windows Terminal tab) and `null` for a session recorded before that; `status` is `running`, `waiting`, `stopped` or `done`, or `null` when its work item or docket is gone; `children` is the task tree `[{taskId, sessionId, title, status, cwd, children, worktrees}]` (`status` as above, from the task record), or `null` when the task store can't be read; a session's or child's `worktrees` is `[{path, via}]` with `via` `cwd` or `edit`; `name` and `cwd` are `null` when the transcript can't be read. Each worktree is `{path, repo, branch, main, url, sessions}` for the checkouts under `<agentDir>/git/<host>/<owner>/<repo>`, the repositories holding a session's or child's folder outside the org home, and every worktree `git worktree list` reports for them; `url` is the branch's GitHub page, or `null` without a GitHub `origin` |
| GET | `/api/org/work` | read | `{items}` in the server's rank order; `?state=`, `?org=`, `?assignee=` filter |
| GET | `/api/org/work/<id>` | read | one work item; with `?session=<sid>` only for that record's session, else 403 |
| GET | `/api/org/dockets/<id>` | read | the docket; `?session=<sid>` as above |
| GET | `/api/org/topics` | read | the topic tree |
| GET | `/api/org/digest` | read | `{items}`, the digest; `?limit=` |
| GET | `/api/org/proposals` | read | `{items}`; `?state=`, `?org=`, `?workId=`, `?family=` filter |
| GET | `/api/org/calendar` | read | `{items, conflicts}`; `?from=`, `?to=`; an item may carry `source: "chief"`, `goalId` and `week` |
| GET | `/api/org/export` | read | busy slots and counts for the other PC (titles only when `export.titles` is true) |
| GET | `/api/org/metrics` | read | metrics; `?from=`, `?to=` in epoch ms |
| GET | `/api/org/cycles` | read | `{items}`, the improvement cycles |
| GET | `/api/live/conversation/<id>` | feedback | the conversation's events, for resume, and `inquiries`: the chief's answers already delivered to it, each with `told`, then its open requests as `/api/live/inquiries` gives them |
| POST | `/api/org/cmd` | feedback | `{commandId, sessionId?, owner?, verb, args, confirm?}` -> `{ok: true, result}` or `{ok: false, code, message}`, plus `index` for a refused week place and `path` for a refused plan. A confirmed message to a session is sent by the server, once, and its result carries `delivered`. Start-up verbs: `survey.report {report}` -> `{surveyId}`, `consultant.hire {name, mission?}` -> `{personaId}`, `plan.propose {plan}` -> `{proposalId, revision}`, `team.add {name, head: {name, id?, mission?, model?, thinking?, budget?}, id?, finalGoals?, budget?}` -> `{orgId, headId}`, `team.rename {org, name}` -> `{orgId}`, `team.remove {org}` -> `{orgId, headId}`, `startup.resume {}` -> `{epoch}`. An orgplan `proposal.answer` needs a confirm grant for the displayed `cardEpoch` Owner verbs: `owner.learn {preferences?, corrections?}` (the chief) -> `{changed, added, skipped}`, `owner.forget {list, text}` (the owner) -> `{removed}`, `week.place {week, placements: [{org, goalId, start, end}]}` (the chief with its launched weekplan docket, or the system) -> `{week, placements, minutes, unplaced}`; a refused `week.place` carries `index`. `goal.set` takes `ownerMinutes` and `channel` on a week goal; `policy.set` takes `nudge.quiet`, `owner.minutesPerDay` and `owner.slotMinutes`. Inquiry verbs: `inquiry.open {convId, intent, talk}` (owner) -> `{docketId, state, existing}`, refused with `bad_inquiry`, `no_chief`, `paused`, `chief_budget` or `inquiry_limit`; `inquiry.answer {docketId, text}` (the chief, from the session launched for that docket only) -> `{docketId, state: "done"}`, refused with `not_found`, `bad_answer` (empty or over 8000 characters) or `bad_state`; `inquiry.progress {docketId, text}` (the chief, from the session launched for that docket only, while the docket is launched) -> `{docketId, n}`, refused with `not_found`, `bad_progress` (blank after trimming, over 120 characters, or holding a control character or a line or paragraph separator) or `bad_state`, and only the newest 5 lines are kept; `inquiry.expire {docketId, reason}` (system; `reason` is `silent` or `overdue`, else `bad_inquiry`) -> `{docketId, state: "failed"}`, `bad_state` when not open; `inquiry.heard {docketId, state, speak?}` (owner; `state` is the `answered` or `unanswered` the page holds) -> `{docketId, toldAt, speak}`: a state the docket has left changes nothing and adds `stale: true`, and `speak: true` only reserves the voice, once per state, without setting `toldAt`; `not_found`, `bad_inquiry` without a valid `state`, or `bad_state` while still open; `inquiry.noticed {docketId}` (system) -> `{docketId}`, `not_found` |
| POST | `/api/org/confirm` | feedback | `{subject: {type, id}, revision, choice}` -> `{token, expiresAt}`; refused with a session id |
| POST | `/api/live/vendor` | feedback | `{convId}` -> `{vendor, limits, fallback}` (the choice only; no vendor is contacted; `fallback` is `{from, reason}` or `null`) |
| POST | `/api/live/session` | feedback | `{convId, vendor, sdp?}`: openai-live gets the answer SDP, gemini-live gets `token`, `wsUrl` and `setup`; a vendor that isn't the current choice is refused with `vendor_changed`, and a paid vendor is refused with `no_watch` unless `/api/live/watch` was called for the conversation within the last 90 s |
| POST | `/api/live/inquiries` | feedback | `{convId, known?}` -> `{items}`: the chief's answers for this conversation not yet heard, and its open requests, that are not in `known` (the keys of the items the page already holds). An answer is `{id, key: "<id>:<state>", state: "answered"\|"unanswered", intent, say, card, turnId: "chief-<id>-<state>"}`; an open request is `{id, key: "<id>:<state>:<n>", state: "queued"\|"launched", intent, createdAt, launchedAt, progress, card}` with `n` the number of its last progress line (0 for none). Every card carries `inquiry: <id>`. With none it's held up to 25 s and answers `{items: []}`; a hand-over, a progress line, an answer or a tick settles it early. The page keeps one open from load and acknowledges an answered or unanswered item with `inquiry.heard` through `/api/org/cmd`; an open request is never acknowledged |
| POST | `/api/live/tool` | feedback | `{convId, id, name, args}` -> the tool result |
| POST | `/api/live/turns` | feedback | `{convId, turnId, role, via, text, final}` -> `{seq, vendorAllowed}` |
| POST | `/api/live/turn` | feedback | `{convId, turnId, text}` -> the answer; a repeated `turnId` gets the stored answer and runs nothing twice |
| POST | `/api/live/greet` | feedback | `{convId}` -> `{say}`: the chief's greeting, recorded as an assistant turn; `say` is `말씀하세요.` when the conversation had a turn in the last 10 minutes |
| POST | `/api/live/watch` | feedback | `{convId, vendor}` -> `{vendorAllowed}`, held open until the allow list changes, else answered after 25 s. The page opens it before `/api/live/session` and keeps one open while a vendor runs; the server measures a paid session's minutes by these calls |
| POST | `/api/live/end` | feedback | `{convId}` -> `{ok, ended}`: ends the metering of that conversation's voice session, with or without an organization |

Items and their views carry `next` (the contract shape, or null). 내 차례 rows and ended rows with an actionable closed final carry `next: {state, label}` or null. The thread view adds `handoff` (`{to, via, status, slug, at}` or null) and `actions` (the provider actions). `/api/here` takes `watch=<n>`, the session's live count of standing monitors.

`waiting` lists the calling session's open decision boards that wait on the owner: status `mine`, or `theirs` while the latest feedback is still undelivered (delivery `pending`). Each entry is `{ id, title, url, status, since, seq }`, where `since` is the time of the board's last submitted, revised or feedback event (a session reply never moves it) and `seq` is the latest feedback's seq for `theirs`, else `null`. Report boards, ownerless boards and other sessions' boards are never listed, and without `session` it's `[]`.

`idle=1` tells the server the session is idle and `idle=0` that it's busy; the stall watchdog (see Notifications) counts only idle time. Reading `/api/here` without `start=1` has no effect beyond the liveness touch.

Dedupe: an item post whose `dedupeKey` starts with `line:`, `turn:` or `episode:` returns the existing item of any status with `created: false`. Other keys, notices included, match open items only.

Errors: `not_found` 404, `closed` 409, `duplicate` 409 `{ error, id, url }`, `bad_rev` / `bad_input` 400, `invalid_board` 400 with `details`, access denied 403 `{ error: 'forbidden' }`, `/api/open` URL over 30000 chars 413 `{ error: 'too_long' }`, `/api/open` with the Aside exe missing 404 `{ error: "not_installed" }`.

`/api/open` targets come from `web/targets.json` (ChatGPT, Claude, Claude app, Aside, copy). PC-only targets need `open` access. Aside gets the board URL with `--single-argument`; others go through `rundll32 url.dll,FileProtocolHandler`.

An answer to a question is checked against the question: a non-blank comment is `comment-submitted`; else at least one question must be answered (else 400 `question_incomplete`); labels must be exact option labels and a single-select question takes one (else 400 `invalid_answer`). An answer with no `delivered` after 60 s is reported with `deliveryUnconfirmed: true`.

If the port is already held, `node src/server.mjs` exits before it reads any thread: 0 when the holder is an omo-inbox server (`server.json` names a live pid on that port, `server-bound.json` or the start lock names a server that is still starting other than the copy or its own launcher, or the port answers `/api/health` as omo-inbox), else it logs `port <port> is held by another process` and exits 3.

## Access
Each request is classified as `local`, `pc`, `tailnet` or `reject`:

1. Remote address not loopback -> reject.
2. `tailscale-funnel-request` header present -> reject.
3. No `x-forwarded-for`: Host `127.0.0.1` or `localhost` -> local, else reject.
4. First XFF entry in `pcTailnetIps` -> pc (checked before identity, since tailscaled may omit identity headers for the machine's own traffic).
5. No `tailscale-user-login`, or a login other than `owner` -> reject; else tailnet.

| Access | Allowed |
| --- | --- |
| read, feedback | local, pc, tailnet |
| open | local, pc |
| reopen | local, pc, tailnet |
| session | local |

So a phone on your tailnet can read and send feedback, but can't submit, post items, close as a session, or launch programs on the PC, except `POST /api/threads/<sid>/reopen`, which resumes only that thread's stored session.

Organization and live routes. While `config.owner` isn't set, every `/live`, `/org`, `/api/org/*` and `/api/live/*` route is served to the local class only (pc and tailnet are refused). With an owner, GET is `read`, `/api/live/*` is `feedback`, and `POST /api/org/cmd` is `feedback` with the actor resolved by the server: a non-local request is the owner; a local request whose `sessionId` belongs to a work item or docket is that persona; a local request with an unmapped `sessionId` and without `owner: true` is refused with `unknown_actor`; a local request without `sessionId` is the owner. Actor kind `system` is never accepted over HTTP. `POST /api/org/confirm` is `feedback` and is refused when the request carries a session id. A command gets `tap: true` only from an unused, unexpired (2 minutes) confirm token bound to the same subject, revision and choice; a `tap` field in a request body is dropped.

## Session wake and capture
### Capture

The extension (`extension/omo-inbox.ts` with `extension/inbox/*.ts`) captures only in root interactive sessions. It never registers `before_agent_start`.

- Questions: `ask-user:asked` creates a `question` item; `ask-user:closed` closes it as `answered-phone`, `answered-terminal`, `timed-out` or `cancelled`.
- Permissions: a `Permission required:` select during a run creates a `permission` item.
- Episodes: an agent start with no open episode opens one. Every agent start while it is open extends it (job wakes, goal continuations, phone replies, answers, board feedback, terminal input); an owner-caused start only counts an interjection. After the final, the next start opens a new episode.
- Lines: each assistant message with text posts a `progress` line, dedupe `line:<sid>:m<message stamp>`, raw text up to 8192 characters. Captured message text (lines, finals, requests) leaves out omo-health's `<omo-budget>` blocks outside code fences; they are for the health daemon, not the phone.
- Will it wake: at a turn end the session will wake again when a question or dialog is open, a wake source other than `omo-inbox` counts, a monitor runs, a hold is active (its own `omo-inbox` hold counts), a continuation is scheduled (`goal_continuation_timer_state` `armed`), or it was restored within the last 60 s. Terminal background sessions and monitors count only when they started after the episode opened and are not persistent or paused. Wake counts are level state and survive turn ends and reloads.
- Close: a turn end that will wake adds only the line. Otherwise the episode closes, checked in this order: you aborted -> quiet `turn`; goal blocked in this run -> `blocked` (a goal that was already blocked before the run does not close later work); goal completed (or completed by `update_goal` in this episode) -> `done`; goal still active -> `turn` marked stalled; else -> `turn` that needs you. The final's dedupe key is `episode:<sid>:<opener stamp>:<close reason>:m<last stamp>` and its raw holds `{final, request, lastRequest, goal?}`.
- Flip: while idle with an episode open, a signal that turns waking off arms a 10 s timer; if it's still idle and nothing would wake it when the timer fires, the episode closes (stalled when a goal is active).
- Goals: `update_goal` blocked or complete inside an episode closes it at the turn end (pending close); outside an episode, or the goal file changing, creates `blocked` or `done` as before.
- Reopen: when a start opens an episode with no line yet and the session's newest episode item is a stalled final or a final not pushed yet, the server continues that episode under the same key instead of starting a new one.
- Owner causes: a phone delivery, a question answer and board feedback mark the next agent start as owner-caused, once, for up to 30 minutes; terminal input is owner-caused. Every other start is `system`.
- Restore: on every session start (startup, resume, reload) the extension reads the thread's newest item with `meta.episode` and continues an episode that has no final, counting as waking for a 60 s grace.
- Log: every verdict writes `capture: <verdict> <reasons>` to `extension.log`.
- A turn item's dedupe key is `turn:<sid>:m<send time of the last assistant reply>`, the same in every copy of the extension. A `/reload` inside the 2.5 s wait drops the old copy's classification; on a reload start the new copy reads the transcript, and when it ends on a finished assistant reply with no item in the thread after that reply, it classifies that reply once.
- Activity: terminal input and agent starts are posted with their `cause`, which closes stale turn items.
- Thread meta (cwd, session file, session name, first and last request, model) is sent on the first post and at session start.
- Prompt cache: every assistant message start moves the warm-until time from the model's cache lifetime; it is posted when it moves by more than 30 s.

### Answer delivery

- The question bridge wraps the session's question UI. A phone answer resolves the waiting question and closes the terminal overlay; a terminal answer wins if it comes first. After `/reload` the wait is gone, so the item says `리로드 후에는 터미널에서 답해 주세요`. A runtime without the hook leaves the item terminal-only (`터미널에서 답해 주세요`).
- A late phone answer to a closed question is dropped when another surface answered it, and otherwise sent once as `[omo-inbox] 폰에서 늦게 온 답 (질문 "<header>"): <answer>`.
- Permission answers map to `Allow once`, `Deny` and `Deny with feedback` (the feedback text answers the following feedback prompt). A closed dialog acks `refused`.
- Every 3 s, and after each status refresh, the extension drains `<home>/mailbox/<session>/`, records each delivery id in `<home>/ledger/` first, and acks `/api/items/<itemId>/delivered`. Replies to turns, blocked, done and notice items and free messages are admitted as follow-ups while the session is idle and as steers into the running turn while it is busy (`admitExternalMessage` with the current turn epoch, else `sendUserMessage`); a `turn_conflict` or held draft keeps the file for the next tick. Question answers never steer. A delivery id already in the ledger is re-acked with its recorded how before the file is deleted. `explain` reruns the summary in simpler words.
- Reopen. `POST /api/threads/<sid>/reopen` resumes a session that is off, from fixed launcher commands built on the PC out of thread.json. The target is the stored `sessionFile` when it is a safe path to an existing `.jsonl`, else the sid. The session folder must be a safe absolute path that exists. When `orca.exe worktree list --json` lists that folder, it opens an Orca terminal tab (`orca.exe terminal create --worktree path:<folder> --title <title> --command 'omo --session "<target>"' --focus --json`); otherwise, or when Orca exits with an error, a Windows Terminal window (`wt.exe -w -1 new-tab -d <folder> --title <title> <omo> --session <target>`). An Orca timeout or an unreadable reply stops there (`launch_failed`) instead of trying Windows Terminal, because Orca may already have opened the tab. Processes are spawned with an argument list, never a shell. A second reopen of the same session within 60 s opens nothing and answers `already: true`. The reply stays in the mailbox and is delivered once the session connects. `INBOX_REOPEN_SINK=<file>` writes each planned attempt as one JSON line instead of launching (tests and QA).

### Board wake

For visual boards the extension keeps omo-desk's behavior. It does nothing in child or task-member sessions. In a normal session:

- Every 3 s it reads `<home>/mailbox/<session>/*.json` board feedback. When the proposal is still `theirs` (or the server is unreachable) it delivers the text as a follow-up message that starts a turn, then deletes the file. An in-memory set prevents double delivery.
- Every 30 s, at session start and after each delivery it calls `/api/here`. The footer shows `🙋 {mine} 🤖 {theirs}`, leaving out a side whose count is 0. If the server does not answer it shows `Inbox 서버 꺼짐` and runs `inbox server start` at most once per 120 s, unless the port `server.json` names still accepts a connection: the server there is slow, not gone, and is left alone, even when the pid `server.json` names is gone (a new server could not bind that port). It logs `ensure: server pid <pid> still holds port <port>; not starting another`, or `ensure: port <port> still accepts connections (server pid <pid> is gone); not starting another`. A start it does run logs `ensure: no server answers or is starting; running inbox server start`. Nor while a setup holds `<home>/setup.lock` (live pid, under 10 minutes old): setup starts the server itself. Nor while `<home>/server-start.lock` names a server that is still starting (see Server start); it logs `ensure: server pid <pid> is starting (<s> s); not starting another`.
- Notices: feedback waiting in this worktree whose owner isn't live (no `/api/here` call in 90 s, ended, child, or no id) is announced once per session. A resumed session is reminded of its own unanswered feedback at start.
- On shutdown it calls `/api/bye` so the owner counts as gone at once; when the shutdown reason is not `reload` it adds `closed: true`. A plain bye (`/reload`) keeps the session counted as live for 90 s, and the server keeps the last `/api/here` time per session in `<home>/data/live.json` and restores entries younger than 90 s at start. Since extensions touch `/api/here` every 30 s, a live thread never flickers to 끝남 or `세션 꺼짐`.
- Waiting boards: after every successful `/api/here` refresh it reports the `waiting` boards inside the answer window to senpi as wake source `omo-inbox` (`wake_source_state` `{ source: "omo-inbox", activeCount }`, emitted before the hold) and holds goal continuation (`continuation_hold_state` `{ source: "omo-inbox", active }`). Without this, a goal re-prompts at once and the agent mirrors the board with the question tool, which a board answer can't settle. senpi reads only `source`/`activeCount` and `active`.
- Release (hold false, then count 0) happens when no board is left, and at shutdown. While the server is unreachable, the last known waiting list is re-evaluated against the local clock on every tick: boards inside the window keep counting, expired ones release.
- The answer window is senpi's `askUser.timeoutMinutes` (default 30), clamped to 1-120 minutes. It's measured from `since`, the board's last submitted, revised or feedback event, never a session reply. Viewing the page doesn't restart it, unlike the question tool's idle timer. An unparsable `since` counts as expired. Boards with status `theirs` always count.
- It also refreshes after every tool execution (single-flight, with one rerun when a refresh was requested mid-flight), so a board submitted during a turn counts before the turn ends.
- No answer: when a `mine` board without a shown default passes the window it stops counting and the session gets one follow-up message `[omo-inbox] 답이 없습니다: <title> (<id>), <n>분` that starts a turn, once per board and last-event time. It tells the session not to proceed yet: when the decision is reversible and has a recommendation, restate it conclusion-first and show the default with `inbox revise <id> <boardDir> --default "<text>" --kind <kind>`; otherwise stop and wait. After a session start or reload, a board that's already past the window gets no notice.
- Shown default: a revise with `--default` and `--kind` stores `default: { text, kind }` on its `revised` event. It's refused with 400 `owner_only` (the CLI prints `이 결정은 오너만 정합니다: 기본값 없이 답을 기다리세요` and exits 2) unless `autonomyAllowed({ kind, text })` in `src/followup.mjs` holds: the kind is `plain` (the only kind a default may declare) and the organization's loaded policy leaves `plain` to agents (`classify` in `src/org/policy.mjs`; `decision.owner` lists `spend`, `irreversible`, `public`, `hire`, `retire`, `merge`, `goal_change`, `budget_change`), and none of the default, the Review's shown title, the board title or the note uses owner-only wording (`OWNER_ONLY_RE`: merge, deploy, release, tag, version, payment, pay, purchase, billing, cost, price, account, password, credential, token, secret, permission, firewall, delete, remove, wipe, reset, restart, reboot, shutdown, force push, publish, spend, transfer, refund, invoice, buy, order, subscribe, top up, charge, any money amount: a sign or currency code before or after a number (`$100`, `USD 100`, `5 만 $`), an English currency word after a number (`20 dollars`), a number or Korean numeral before a Korean currency word (`10만 원`, `십만 원`, `5백 원`) and any number of 억 (`3억`); a bare 만 or 천 (`1만 줄`) and words that only start like a currency (`원래`, `불러오기`) are not money; cost words (`광고비`, `이용료`, `수수료`, `상품권`, `예산`, `집행`, `유료`, `paid`, `budget`); `order` as a purchase after a count (`order two more licenses`) or after `a`/`an`/`some`/`new` unless what follows is something you sort (`order a list alphabetically` is not one, `order a new server` is), and `place an order`; `delete`, `remove`, `wipe`, `drop` only with data to lose as their object (`remove the old file`, `delete all databases`), so `remove extra spaces` and `remove unused imports from files` are not one, and in Korean `삭제`, or `제거`/`지우기` after such data (`브랜치 제거`), so `공백 제거` is not one; fees such as `배송비`; `머지` inside `나머지` is not a merge, and their Korean words). A missing kind is refused. The default counts as shown at the first of: the phone displaying the revise notification (the service worker posts `POST /api/p/<id>/shown` `{ rev }` once `showNotification` succeeds), or the Review page confirming it drew the line for the newest revision (it posts `POST /api/p/<id>/shown` `{ rev, source: "page" }` after drawing; a page showing an older revision, or one that never got the time to draw, confirms nothing). A push the service accepted but the phone never displayed doesn't count. That time and the proceed time go to `shown` in `data/views.json`: the later of the time the owner was shown (the line's time, or the time the notification promised) and the rule's time below, so a policy change between sending and showing never makes it earlier, and a later change never moves it. The page confirms only after the line has been painted (two animation frames), and if the confirmation's answer is lost it keeps the line it drew, since the stored time is never earlier than that. `proceedAt` is the page confirmation time plus `nudge.vetoMin` (60) minutes (from the organization's `policy.json` when it exists); a display receipt inside your quiet hours counts from their end, so it proceeds `nudge.vetoMin` after that (`proceedTime` in `src/followup.mjs`). The revise push body starts with `답이 없으면 HH:MM에 <text>로 진행해요` (HH:MM = the send time plus `nudge.vetoMin`, rounded down to the minute, so never later than `proceedAt`), and the Review page shows the same line with the time `POST /api/p/<id>/viewed` returns. `/api/here` `waiting` items carry `defaultText` and `proceedAt` (null until shown). A board with a shown default keeps counting until `proceedAt` and gets no `답이 없습니다`. While its default isn't shown it stops counting at the revise time plus the window, and the session gets one message `[omo-inbox] 기본값이 아직 전달되지 않았습니다: <title> (<id>)` telling it not to proceed and to wait for your answer. At `proceedAt` the session gets one message `[omo-inbox] 진행 시각입니다: <title> (<id>)` that starts a turn and tells it to proceed with the shown default and say so with `inbox reply`, or to stop if it turns out irreversible. Feedback or another revise before `proceedAt` cancels it. The extension sends `진행 시각입니다` only from a wait list it has just read from the server: when a refresh fails it keeps the hold but sends nothing. After a session start or reload, a `proceedAt` already past gets no message. So nothing tells a session to proceed on a Review before a time you were shown, and never less than `nudge.vetoMin` after you were shown it.
- While a board counts, senpi treats it as background work, so a Stop hook for that turn is deferred until the answer turn (the omo-inbox push notification is what tells the owner). While held, senpi shows no goal countdown; the footer `🙋 N` is the indicator. Child sessions and non-senpi sessions get neither the hold nor the notice.
- After `/reload` the replaced copy of the extension stops its timers the first time senpi reports its generation as stale, so only the current copy polls and wakes the session.
- One copy runs per omo process. A reload loads the new copy before it shuts the old one down, so a copy that already got its session start, or one from a release before #64, belongs to the previous generation and the new copy takes over; the old copy's shutdown leaves it running. A second copy loaded before the first one's session start registers nothing.

Session ids come from `INBOX_SESSION` or `PI_SESSION_ID`. The extension isn't changed by board kinds: it already delivers `theirs` boards, including a report acked with a comment.

Two paths differ. The inbox follow-up is automatic: it starts a turn in the owning session. The pending notice (`inbox pending`, `/api/here`) is passive: it only tells a session that feedback is waiting, so an ownerless board is seen but never delivered as a turn.

### Report reminder

When a request changed something visible but no board was submitted, the session gets one reminder before the final goes to the phone. Root interactive sessions only, under the same guard as Board wake (nothing in child or task-member sessions, a stale generation after `/reload`, or setup-only mode).

- Window: a window starts at session start, at every owner request (terminal input, phone delivery, board feedback) and right after a final is posted, and lasts until the next start. Inputs an extension sends (job wakes, monitor events, other extensions) continue the window. Each window keeps its start time and starts with skip and reminded false.
- Visual: decided at the turn end from git, never from what the session looked at. A visual file is a path ending in `.html .htm .css .scss .sass .less .vue .svelte .jsx .tsx` or under a `templates`, `static`, `public` or `web` directory. The worktrees checked are every worktree of the repository holding the session cwd and of each repository holding a visual file an edit or write tool touched in the window. Visual is true when one of them has a visual file that is uncommitted (`git status`, untracked included) and was modified at or after the window start, or a commit dated at or after the window start (committer date, merges left out) that touches one. The change time is the latest such modification or commit time. Images in tool results (screenshots, computer use, an image file read) and words such as "screenshot" never count, and neither does a folder outside git.
- Board: decided at the turn end from the server (`GET /api/reported`): true when the session submitted or revised a board at or after the window start, or replied to a board at or after the change time. A reply sent before the last change (acknowledging feedback, say) doesn't cover it. An event recorded without a session counts for the board's owner. How the command was run doesn't matter. When the server can't answer, there is no reminder.
- Skip: set when any input text in the window contains `Review 생략` or `보드 생략`.
- Trigger: when a turn end would close the episode with a final, the close reason is not "you aborted" or "goal blocked", skip and reminded are off, visual is true and board is false, the final is not posted. Instead the session gets one follow-up message that starts a turn, `[omo-inbox] 화면이 바뀐 작업인데 보고 Review가 없습니다. 바뀐 화면을 보고 Review로 올리세요(visual-board 스킬). 화면이 바뀌지 않았거나 사용자가 Review에서 이미 본 화면이면 그 이유를 한 줄로 적고 끝내세요.` (`details: { reviewReminder: true }`), reminded is set, and the turn end counts as waking: the episode stays open and the next agent start continues it as a system start. The next turn end closes the episode as usual, board or not. Its final is the held final, a blank line, then the new turn's text, so the reply to the reminder never replaces the report.
- Log: each check writes `capture: review check visual=<yes|no> board=<yes|no|unknown|->` to `extension.log` (`-` when visual was no and the server wasn't asked), and a reminder writes `capture: review reminder`.

## Next actions
The server computes a verdict for every needs-you final (`turn`, `done`, `blocked`, stall finals included) when it arrives, when its model summary arrives, when a provider list changes, and on a thread open when the stored one is older than 30 s. At server start it backfills finals stored before this update. Progress items get none.

- Shape: `{v: 1, state, reason, actions, warnings, facts: {git, plan, watch}, source: "heuristic"|"model", at}`.
- Precedence: `blocked` (kind blocked) -> `stalled` (a stall final) -> `ask` (the final asks something that isn't a wrap-up or plan question) -> `plan` (an open plan was found) -> `ship` (dirty or unpushed git, a wrap-up marker in the text, a wrap-up ask, or a model `ship` hint) -> `done`.
- Reasons: done `남은 일이 없습니다`; plan `계획 <slug> 실행 대기`; ship `커밋 안 된 변경 N개 · 푸시 안 된 커밋 N개` (only the parts that apply) or `마무리 작업이 남았습니다`; ask `답을 기다립니다`; blocked `막힌 목표를 풀어야 합니다`; stalled `멈춘 작업을 이어가야 합니다`.
- Detectors read the last 1500 characters of the final (a plan slug the final does not name is also looked up in the last three lines of the same work span, since an agent often names the next step and then closes with a short report): a plan slug (`/skill:ulw-execute`, `/ulw-execute` or `$ulw-execute` followed by the slug), a nothing-left line (`Next: 없음`, `남은 작업 없음`, `할 일이 없습니다`), and wrap-up markers (not committed, not pushed, not installed, `/reload` needed).
- Git facts: `git status --porcelain=v1 --branch` in the worktree, else the cwd (`git -C <dir>`), no shell, 3 s timeout. A folder that isn't a repository gives `git: null`; any other failure or the timeout gives `{unknown: true}` with the warning `git 상태를 확인하지 못했습니다` and no git action.
- Plan detection: the slug from the final's tail is looked up as `.omo/plans/<slug>.md` in the worktree, then the cwd, then the main checkout; `root` is the folder holding `.omo/plans`. The plan is open when it still has an unchecked `- [ ]` row. A session that executes that plan itself (its `executes`, or the slug it was handed off with) never gets a plan offer.
- Model hint: a model summary may carry `next` (see Summaries); it's used only when the summary came from the model.
- Warnings, in order: `커밋 안 된 변경 N개`, `푸시 안 된 커밋 N개`, `상시 감시 N개가 함께 꺼집니다`, `git 상태를 확인하지 못했습니다`.
- Actions (at most 5, at most one primary, primary first):

| id | kind | label | prompt | when |
| --- | --- | --- | --- | --- |
| `close` | close | `세션 닫기` | - | every state; primary for done |
| `new-session` | new-session | `새 세션에서 실행` | `/skill:ulw-execute <slug>` | plan, primary |
| `commit-push` | continue | `커밋·푸시` | `변경을 커밋하고 푸시해` | ship with uncommitted changes, primary |
| `push` | continue | `푸시` | `커밋을 푸시해` | ship with only unpushed commits, primary |
| `m1`, `m2` | continue | model label (12 chars) | model prompt (200 chars) | done, ship |
| `p:<producer>:<key>` | continue or run | provider label | provider prompt | done, ship, ask, blocked, stalled; run only while live |

- A session that quit. The thread's newest needs-you final, closed as `session-closed` with no newer needs-you item and no handoff, is the actionable closed final. Its next is computed with close and run actions left out, so it offers only the plan and continue actions; continue is stored in the mailbox until the session is reopened.
- Tap-time re-check: before close, commit-push, push and new-session the server probes git and the plan again. A new-session whose plan file is gone answers `plan_missing`; any other action that disappeared answers `stale` with the fresh next; a close whose fresh warnings aren't empty needs `confirm: true`, else `confirm_required` with the warnings.
- Delivery: continue goes through the mailbox like a reply. Close and run on a live session write `<home>/control/<sid>/<deliveryId>.json` `{v: 1, type: "session-control", action, itemId, deliveryId, issuedAt, producer?, key?}`. The extension reads them after the mailbox, records the delivery id in the ledger, and acks `control`; a control whose item is closed acks `dropped` `item closed`, and one older than 10 minutes `dropped` `stale`. Close calls `ctx.shutdown()` and the bye closes the items as `closed-by-owner`. Close on an off session closes them at once. Run emits `inbox:action` (see Actions for other extensions).
- Standing monitors: the extension counts persistent, unpaused monitors on each final (`meta.watch`) and sends the live count on every `/api/here?watch=<n>`. Close warnings use the live count.
- Fresh session: new-session launches `omo --session-id <uuidv7> "/skill:ulw-execute <slug>"` in the plan root, in an Orca tab when Orca lists that folder, else in Windows Terminal, the same way as reopen. When the new session first calls `/api/here`, the handoff turns `connected` and the old session is closed as `handed-off` (a control file when live, at once when off).
- Orca tab: when the session runs in Orca (`ORCA_TERMINAL_HANDLE` set), close starts `bin/close-tab.mjs`, which waits for omo to exit and then runs `orca terminal close --tab`. `config.json` `next.closeTab: false` turns that off.
- Rollout: sessions started before this update don't read control files; run `/reload` in them before close works.

## Summaries
The server builds the summary request and checks the result; the extension only runs the model.

- Models: `config.json` `summary.models`, default `anthropic-subscription/claude-sonnet-5`, then `chatgpt-subscription/gpt-6-luna-fast`, then `anthropic-subscription/claude-haiku-4-5`. The first configured and authenticated one is used, with a 60 s timeout. When the first model has not answered within 30 s, the next one starts and the first usable answer wins. The session's own model is never used. `summary.enabled: false` keeps heuristic summaries only.
- Fallback: until a model summary arrives, or when the model fails or returns something invalid, the item shows a heuristic summary: the handoff block's `For you` line or the first line as headline, `요청: <first request>` as context, the text without paths and code as body, the last question sentence as the ask (or, without a question, the last sentence that gives you a to-do, such as `직접 실행해야 해요`), and a no-answer line from the item kind.
- Shape: headline up to 40 characters, context up to 120, body up to 300, ask up to 120, up to 4 options with reasons, a no-answer line, up to 3 explained terms, and a thread title (24 characters) when the thread has none. A recommendation appears only when the source has one; the prompt forbids inventing it.
- Ask and terms: `ask` holds the question to you or a to-do the source says you must do yourself (run, install, check, close a window, start a session); it's null only when there is neither. A term must appear word for word in the headline, context, body or ask; any other term is dropped. The wait label for a board is `Review 답` and the close label for needs-you is `내 차례`.
- Check and repair: before clipping, the server checks a model summary for code-like or English tokens outside the known terms, fields over their limit, a headline that only names a process step, a closing question the summary dropped, a closing to-do left out of an empty ask, and a question summary without the recommendation the source makes. If anything is found, it keeps the clipped draft and asks the extension for one repair pass with the issues listed; the repaired summary is stored without another check.
- No-answer line: the model never writes it. The server sets it from runtime facts: a required question waits (`답이 없으면 그 작업은 하지 않고 기다립니다`), an optional one proceeds on the agent's own judgment after the timeout, an answer-later question (`waitForAnswer: false`) says the agent keeps working, a permission prompt waits, a waiting turn says the session waits (or that the goal is stuck when it stalled), a blocked goal stays blocked, and reports, progress, notices and boards have none.
- Recommendation of a question-tool item: when an option is marked recommended (`권장`, `추천`, `Recommended`) and the summary does not name it, the server puts `권장: <option>` at the start of the body.
- `더 쉽게` asks for the same summary in simpler words.
- Lines: a progress line gets a heuristic headline at once (the handoff `Now:` slot, else the first sentence after a routing sentence, else the first line, up to 40 characters; English falls back to `대기: <label>` or `진행 중`), then a Korean model one-liner of 40 characters or fewer replaces it. `progress.modelLines: false` turns the model call off. Line requests never delay a needs-you summary, and only the newest 3 waiting lines get one.
- Next hint: for turn, done and blocked items the model may add `next: {state: "done"|"ship"|"ask", actions: [{label (12 chars), prompt (200 chars)}]}` or null; actions are only follow-ups the final names itself (install, reload, test server, deploy, check), at most 2.
- Episode finals: the request holds the span (`이번 작업 구간`: message count, times, close reason, questions, interjections), the opener request, each line's one-liner with its time (newest 30), and the final message (head 3000, tail 1500), 8000 characters at most. The final message's outcome is the conclusion; a waiting line is never a result. Stalled wording appears only for a real stall.
- Context: the session's folder is labeled `세션 폴더`, not the product; the summary names the product the episode actually worked on.
- Privacy: everything put into the request goes through `src/redact.mjs` first (tokens, keys and similar secrets are masked). Long text is cut to its first 4000 and last 2000 characters. Summaries stay on this PC.

## Follow-ups
When you don't answer a waiting decision in your usual time, the server doesn't send the same reminder again. It reads how the wait looks, guesses why it's slow, and has the decision rewritten in another form. The rules live in `src/followup.mjs` (pure: no files, no clock reads) and reuse the organization's guess names, forms and nudge limits (`src/org/proposals.mjs`, `src/org/schedule.mjs`, `src/org/policy.mjs`).

- Targets: an open `question` item (after it expires the session goes on by its own judgment and a closed question takes no answer, so a question is rewritten before it expires; see Why); an open `turn`, `blocked` or `done` final whose stored next verdict is `ask`; a decision Review with status `mine`. Never a permission prompt, a progress line, a notice, a report Review, a hidden thread (for a Review, its session's thread) or the `_notices` thread. Only targets whose session is live (see Thread status).
- Signals, counted after the target was pushed (its `pushed` event, else its creation), except views: `viewedAt`, your newest view of it (a thread `read` event whose `readSeq` reaches the item's seq, even before the push, since the card was on screen; or the Review page's view in `data/views.json` after the Review's last submit or revise); `elsewhereAt`, your first action on any other target or thread (an answer, Review feedback, an owner `activity`, a `read`, a Review view); `askedWhat`, a text of yours in the same thread that asks what something means (`무슨`, `뭔`, `뭐지`, `뭐야`, `뭐냐`, `무엇`, `모르겠`, `헷갈`, `이해가 안`, `이해 안`, `설명해`, `쉽게`, `다시 정리`, `무슨 뜻`, `그게 뭐`, `이게 뭐`); `saidDisagree`, one that pushes back (`아니`, `아니야`, `아니라`, `그게 아니`, `왜 이렇게`, `이러면 어떻게`, `그렇게 하면 어떻게`, `말이 안`, `틀렸`); `long`, the target's own text (a question's questions, a final's text, a Review's title, never the clipped summary) over 600 characters.
- Why, the first that holds: `viewed` (5 minutes after your view), `elsewhere` (10 minutes after your first other action), `late` (your usual answer time after the push; for an open question, the earlier of that and 10 minutes before the question expires, but never sooner than 5 minutes after the push). A decision Review is never `late` here: its no-answer notice handles that case (see Board wake). An open question expires at its captured `askedAt` (else its creation) plus its `timeoutMs`, or 30 minutes. Your usual answer time is the 75th percentile of push-to-answer times over the 60 newest answers (by answer time) to questions and decision Reviews, kept between 15 and 120 minutes; 30 minutes with fewer than 5 samples.
- Guess: `askedWhat` gives `unclear`, `saidDisagree` gives `disagree`; `viewed` and `elsewhere` give `too_long` for a long target, else `unclear`; `late` gives `unknown`.
- Form: `too_long` -> `short`, `unclear` -> `split`, `disagree` -> `split` (the organization's table); `unknown` -> the first of `short`, `medium` not used yet for this target. A form already used for this target moves to the next of `short`, `split`, `full`, `medium`. No rewrite announces a proceed time (a question keeps the engine's own timeout). A decision Review shows its default only through the session's `inbox revise --default` (see Board wake). Nothing is told to proceed without you before a time you were shown, and never less than `nudge.vetoMin` (60) minutes after you were shown it.
- Limits: at most 2 follow-ups per target, at least `nudge.minGapMin` (45) minutes apart; at most `nudge.maxPerDay` (6) a day for all targets together, counted in the shared log `<org home>/office/owner/followups.jsonl` (one line `{at, source, target}` per follow-up; the Dori thread watcher writes the same file; each app reserves its line under the lock directory `<org home>/office/owner/followups.lock` before it sends, so both together never pass the limit); none in your quiet hours (the organization's routine, else 23:00-08:00 in `policy.tz`); none while you viewed the target in the last 2 minutes. The organization's `policy.json` values are used when it exists.
- Card rewrite (questions): the server writes a `followup` mailbox file, and the extension runs the summary models on the follow-up request: the usual summary request, the rewrite rules for the form, your preferences from the organization's `office/owner/profile.json` (preferences and corrections, all of them, at most 200, 160 characters each) and the reason. The rules are: the conclusion first; a word you may not know explained next to it (at most 3); for each option, what changes for you; the preferences this decision touches, and when the recommendation breaks a more important one, that preference and why (`conflict`) and an option that doesn't (`alternative`); one question whose answer changes what happens; no new facts. `short` stays within three sentences; `split` gives each option's effect and how it sits with your preferences; `full` says in two lines what is decided and why now, then what was done so far, then each option's effect; `medium` gives the conclusion, one line of background and each option's effect.
- Session rewrite (finals and decision Reviews): the session gets one follow-up message `[omo-inbox] 다시 정리할 결정: <title> (<id>) - <reason>` with the form, the same rules and the profile path, and is told to revise the Review (`inbox revise`) or answer with a restated final, never to repeat the same question. For a final, the session's next final within 30 minutes of the message is its restatement: it carries `meta.restates` (the item it restates) and `meta.followup` (`{why, guess, form, reason}`); its summary is made with the follow-up request (the rules, your preferences and corrections, `conflict` and `alternative`); its push is the follow-up push; and it counts the follow-ups already sent, so the limits hold across restatements. A final is not also rewritten as a card. For a decision Review that is reversible and has a recommendation, the message says to show it with `inbox revise <id> <boardDir> --default "<text>" --kind <kind>` (refused for owner-only decisions, see Board wake); omo-inbox then sets and shows the proceed time (see Board wake). A waiting question tool call is never steered.
- Reason line, shown above the card's headline and leading the push body: `열어 보시고 답하기 어려워 보여서 쉽게 다시 정리했어요` (viewed, unclear), `길어서 답하기 어려워 보여 짧게 줄였어요` (viewed, too long), `다른 일은 보시는데 이건 답이 없어서 쉽게 다시 정리했어요` (elsewhere, unclear), `다른 일은 보시는데 이건 길어서 짧게 줄였어요` (elsewhere, too long), `물어보신 부분을 풀어서 다시 정리했어요` (asked what), `권장안이 맞지 않아 보여 선택지를 나눠 다시 정리했어요` (disagree), `답이 늦어져 결론부터 다시 정리했어요` (late). The card shows `conflict` as `주의: <text>` and `alternative` as `대안: <text>` under the body.
- Push: a follow-up summary (a question's rewritten card or a final's restatement) is pushed once, title `🙋 다시 정리했어요: <thread title>`, body the reason, headline and ask (redacted, 120 characters). It only opens the card: it carries no one-tap answer, since the rewrite may recommend another option. A Review revised within 30 minutes after a session follow-up is pushed with the same title prefix and its title; its body starts with the follow-up reason, then the default line if any, then the note or location, clipped as usual. The Review page shows that reason above the title for that revision only, while it is the newest revision.
- Records: each follow-up writes a thread `followup` event `{itemId, why, guess, form, reason, tier}` (`tier` is `card` for a question, `session` for a final or a Review; Reviews: `data/board-followups.json`), and the follow-up summary keeps `{form, why, guess, reason}` on its summary event, so the item shows `followups` and why its card changed.
- Cost: detection reads only stored events; a model runs only for a rewrite (a question's card, or the summary of a final's restatement), on the summary models.
- Card rewrite (questions), recommendation: a rewritten question card shows the rewrite's recommendation only. The session's recommendation remains in the original text (`원문 보기`); `conflict` and `alternative` appear as described above. The original card keeps the session recommendation.
- Switches: two switches turn parts of this section off. `rewrite` covers every follow-up (question cards, finals' restatements, Review requests) and `autoProceed` covers Review defaults proceeding (Board wake). Each comes from the organization's `policy.json` (`followup.rewrite`, `followup.autoProceed`, both `true` by default) unless a session overrides it for itself: from its terminal with `/followup` (`/followup` shows both; `/followup rewrite on|off|policy`, `/followup proceed on|off|policy`) or on the phone from the thread page's `설정` sheet; both write `POST /api/threads/<sid>/followup`. The overrides live in `data/followup-switches.json` and outlast restarts. With `rewrite` off, the sweep makes no follow-up for that session's questions, finals or Reviews and records nothing. With `autoProceed` off, `inbox revise --default` from that session is refused with 400 `auto_proceed_off` (the CLI prints `이 세션은 자율 진행이 꺼져 있습니다: 기본값 없이 답을 기다리세요` and exits 2), and turning it off withdraws the shown and promised times of that session's open Reviews, so no proceed line, `proceedAt` or `진행 시각입니다` remains; after it is turned on again a default counts only from its next display.

## Notifications
Pushes follow the item kind and policy. A push is held for the hold time and cancelled when the item is closed or answered, or when activity arrived after it was created (you're at the terminal).

| Kind / policy | Push | Hold | Actions (max 2) |
| --- | --- | --- | --- |
| question, not required | yes | 15 s | `권장: <label>` when the question has a recommended option, then open |
| question, required | yes | 15 s | open |
| permission | yes | 15 s | open |
| turn | yes | 30 s | open |
| blocked | yes | 30 s | open |
| done | yes | 30 s | `세션 닫기` when the next is done without warnings, then open |
| progress | no | - | - |
| board (primary) | yes | 0 | open (new proposal, revise, reply) |
| follow-up rewrite | yes | 0 | open |
| notice now / soon | yes | 0 | open |
| notice fyi | no | - | - |
| cache reminder | yes | `config.json` `cacheLeadMinutes` (default 5) before the cache cools | open |

- Title `🙋 <thread title>`; body the headline plus the ask, redacted, up to 120 characters. Tapping opens `/s/<sid>#<itemId>`; a notice from the organization opens the page it names under `/org` or `/live` instead. Notifications of one thread replace each other (`tag: s-<sid>`).
- A chief's answer to an owner's inquiry that no visible page showed and no running talk voiced within 60 seconds goes to the phone once, under the usual notice rules: key `inquiry:<id>:answered`, title `총괄의 답`, body the request and the answer's first 120 characters (the request is shortened when both don't fit a notice; the card keeps the whole text); or key `inquiry:<id>:unanswered`, title `총괄이 답하지 못했습니다`, body the request, why it ended (`10분 동안 소식 없음`, `30분 넘김` or `세션이 답 없이 끝남`) and its last progress line as `마지막 진행: <line>`. Both open `/live?c=<convId>`, and each is sent at most once.
- The organization's notices follow the owner's routine (see Proposals and nudges). Once an owner day it sends `owner:briefing`, titled `오늘 브리핑`, which opens `/org#me`. Its lines: decisions waiting, today's own time, own time that couldn't be placed, stalled work, and the start-up stage (`조직 준비: 조사`, `컨설팅` or `조직안`). The line for own time that couldn't be placed names every such goal with its minutes. When the notice would be too long, titles are shortened, then the other lines shrink to their counts; if the goals still can't all be named, the line gives their count and total minutes, then as many goals as fit, in order and with titles of up to six characters, and `외 N건` for the rest. A line shows only when it has something. The start-up stage goes only with another line, because each stage change has its own notice. With no other line, no briefing goes. A briefing waits while the week is being planned: it goes once the week plan is filed, or couldn't be filed, for the goals, calendar and routine as they are and no `weekplan` docket is open, so own time isn't reported from a plan that can still change. The wait ends with the tick after the one that ends the docket, which is the first tick 30 minutes after the docket was made (see Goals and calendar). Each briefing replaces the previous one.
- Cache reminder: `🔥 캐시가 <n>분 뒤 식습니다`, once per item and warm-until time, only while the thread has no active goal and the item is still open.
- After a server restart the schedule is rebuilt from open items; overdue holds fire at once for items under 60 minutes old.
- Episodes: lines never push. Only the final pushes, with the usual 30 s hold, so one request gives one push.
- Stall watchdog: an open episode whose session stays idle for `episode.stallMinutes` (default 60, clamped 5-240) after its last line gets one stalled final built from its lines, pushed; a session that's gone gets nothing. A busy report suspends it, and it is rebuilt after a server restart. `INBOX_EPISODE_STALL_MS` overrides it in milliseconds (tests).
- Only owner activity cancels a pending push; a system start (goal continuation, job wake) still supersedes items but never cancels a push.
- Hidden threads send no item or cache push. An item that arrives while the thread is hidden, or is still pending when it gets hidden, is marked handled (`pushedAt`) and never pushed later, not even after 숨김 해제 or a restart. Review notifications are unchanged.
- `INBOX_PUSH_SINK=<file>` appends each would-be push as a JSON line instead of sending it (tests and QA).

### Board notifications

The browser gets a notification when something arrives for you, even with the inbox closed. Tapping it opens that proposal (`/p/<id>`).

| Trigger | Title | Body |
| --- | --- | --- |
| New proposal (not an `existing` resubmit) | `새 Review · <title>` | `<product> · <branch>` |
| `inbox revise` | `수정본 <rev> · <title>` | the revise note, else `<product> · <branch>` |
| `inbox reply` | `답이 왔습니다 · <title>` | the reply text, cut to 120 chars |

Your own feedback and `inbox close` never notify. The push is sent after the HTTP response and never delays it; a failed send is logged to `logs/server.log`.

Turn it on from the inbox header, once per browser: `알림 받기` asks for permission, registers `/sw.js`, subscribes through the browser's push service and POSTs the subscription to `/api/push/subscribe` (so it works from the PC page and from the tailnet page; Funnel is rejected as everywhere else). The server answers with a welcome push whose body reads `새 Review와 답이 오면 알려 드립니다`. `알림 켜짐` turns it off again; `알림 막힘` means the browser blocked the permission. The button is hidden where the page is not a secure context (the tailnet `https` page and `127.0.0.1` are; a plain `http://<ip>` page is not) or the browser has no push support.

Stored in `<home>/push/`: `vapid.json` (the server's P-256 key pair, created on first use, written through a temp file and a rename) and `subscriptions.json` (one entry per endpoint: `endpoint`, `keys`, `created`, `ua`, `via`). Both are secrets; they stay on this PC. A send is a POST to the subscription's endpoint with `TTL: 86400`, `Urgency: high`, a VAPID `Authorization` header (ES256 JWT, 12 h) and an RFC 8291 `aes128gcm` body. 201/202 is delivered; 404/410 removes the subscription; anything else is logged and the subscription is kept.

Limits:

- The payload (title, body, `/p/<id>`) is end-to-end encrypted to the browser, so the push service (Google, Mozilla, Apple) only sees that something was sent.
- The PC must be on and the server running; nothing is queued for a server that is down.
- Android (Samsung Internet): it arrives with the tab and the browser closed, unless the browser app was force-stopped or is battery-restricted.
- PC: the browser program must be running (a background process is enough; the tab can be closed).
- Each browser and each origin (`http://127.0.0.1:4387` on the PC, the tailnet `https` origin on the phone) subscribes separately.

## Notices for other extensions
Other extensions can post to the inbox by emitting `inbox:notice` on `pi.events`; the extension fills in the session and cwd and forwards it to `POST /api/notices`. From a shell, `inbox notify` does the same.

Shape (v1): `{v: 1, producer, dedupeKey, title, body?, urgency, session?, cwd?, expiresAt?, url?, actions?}`.

- `producer` matches `^[a-z0-9-]{1,40}$`, `dedupeKey` matches `^[A-Za-z0-9._:-]{1,80}$`, `title` 1 to 80 characters, `body` up to 500.
- `urgency` is `now`, `soon` (push, needs you) or `fyi` (no push).
- `expiresAt` is ISO; an expired notice reads as closed `expired`. `url` is relative or https. `actions` is a subset of `["ack", "open-url"]`.
- A new notice with the same producer and dedupe key closes the previous open one as `superseded`. Notices without a session go to the `알림` thread.
- Errors are 400 with one `details` line per problem.

Example, a keepalive extension warning that the cache is cooling:

```ts
pi.events.emit("inbox:notice", {
	v: 1,
	producer: "omo-keepalive",
	dedupeKey: "cache-cooling",
	title: "캐시가 곧 식습니다",
	body: "5분 안에 이어 가지 않으면 다음 요청이 느려집니다",
	urgency: "soon",
});
```

```powershell
node "<home>/app/bin/inbox.mjs" notify --producer omo-keepalive --key cache-cooling --title "캐시가 곧 식습니다" --urgency soon
```

## Actions for other extensions
Other extensions can add buttons to a session's finals by emitting `inbox:actions` on `pi.events`; the extension validates the list and posts it to `POST /api/threads/<sid>/actions`, and resends it after a reconnect.

Shape (v1): `{v: 1, producer, actions: [{key, label, prompt?, run?}]}`.

- `producer` matches `^[a-z0-9-]{1,40}$`; 0 to 4 actions; `key` matches `^[A-Za-z0-9._:-]{1,40}$`; `label` 1 to 12 characters; exactly one of `prompt` (1 to 300 characters) or `run: true`.
- The latest list per producer wins; an empty list removes the producer. Actions show as `p:<producer>:<key>` after the built-in ones.
- A `prompt` action is sent to the session like a reply. A `run` action shows only while the session is live; a tap writes a control file and the extension emits `inbox:action` `{v: 1, producer, key, itemId, session}` in that session.

Example, a preview extension offering to open a preview:

```ts
pi.events.emit("inbox:actions", {
	v: 1,
	producer: "omo-preview",
	actions: [{ key: "open", label: "미리보기 열기", run: true }],
});

pi.events.on("inbox:action", (event) => {
	if (event.producer !== "omo-preview" || event.key !== "open") return;
	openPreview();
});
```

## Live voice
`/live` is a voice conversation with the chief secretary, built for a phone in hand or in a pocket. It speaks by its registry name. With no organization it's a nameless voice assistant. The voice is the chief secretary's voice: it talks with the owner at once, hands what needs thought to the chief's own session and tells the answer short. It tidies the owner's spoken instruction, passes it on, and reads results back in a form that's easy to hear.

- One tap starts the conversation. Browser speech (`webspeech`) joins recognized phrases into one message after about 1.5 seconds without a new result or when recognition ends. It pauses recognition during each answer and resumes afterward. Gemini stops sending microphone audio during playback. To interrupt browser speech or Gemini, tap the state chip. OpenAI keeps listening over WebRTC, so you can also interrupt by speaking. Only words that start while an answer plays interrupt it: a sentence still being transcribed when its answer starts becomes the turn before that answer, and transcript pieces of words said before the answer cut nothing, even when they arrive after it began. OpenAI tells them apart by the times on the transcripts; Gemini's microphone is off during playback, so everything it transcribes then was said before. Both OpenAI and Gemini request echo cancellation, noise suppression and automatic gain control. Card dictation stops when an answer starts and is unavailable during playback.
- Typed text goes into the same conversation, and with no allowed voice vendor the page is a typed conversation.
- Instructions and session messages are drafted in conversation. The exact draft appears on a card immediately and only its `보내기` button confirms it. You can revise or cancel it in conversation. A spoken or typed “yes” never confirms anything; the live `confirm_instruction` tool returns `needs_tap`.
- With keyless fallback, only a whole-turn `취소`, `그만`, `됐어`, `cancel`, or `never mind` cancels a draft. A turn containing a negation or “instead” is a correction, not a cancellation.
- In `/live`, `next_item` and `answer` show the decision itself. Both `/live` and `/org` show the current wording and the original options. A revision changes only the question, text, spoken wording or form. The options (unique non-blank values, labels and arguments), subject and work ID are fixed at creation. One exception: a new revision of an organization plan replaces the plan, the accept option's digest and the subject, and raises the card epoch. The general opener refuses `supersedes`. When speech input is available, `음성으로 답변` dictates into the card’s reply field. Review the text and tap Answer or a listed option to send it. Dictation never sends it. It can use browser speech or an allowed voice vendor; closing or answering the card ends dictation.
- Every owner answer on either screen needs a one-time grant for the proposal, displayed revision and exact option value or non-blank answer text. Registry decisions and decisions with effects require the displayed `cardEpoch` when requesting a grant; the server does not substitute the current epoch. Naming an option or entering text without tapping does not answer. After a server restart, resume restores all open decisions the conversation showed, at the current revisions read from stored proposals.
- Effect-bearing decisions check the displayed fingerprint before publishing changes. A stale revision, changed target, or unmet precondition refuses settlement without changing records. Owner HTTP proposal and report settlement (including `proposal.answer`, `work.decide`, and settlement aliases) is refused without a valid grant.
- The server builds a facts block for each paid session or server turn: who is speaking (name, role, mission), the organization (running or paused, teams with their head, members and open goals, open work and waiting decisions), the runtime (voice vendor, brain model, the state of GPT-Live and Gemini, the previous reply's wait time, model time and call count) and the local date and time. In a paid session the brain model line names the vendor's live model. GPT-Live also names the model it delegates tools to. Only server turns include the voice brain's thinking level; the `[총괄]` block gives the chief's own level in both. Anything not in the facts or in a tool result is unknown: the chief says it doesn't know and never invents a cause, number or name. Asked why a reply was slow, it gives the previous reply's wait and model seconds from the facts and says the cause isn't known. It reads waiting items (`next_item`) only when the owner asks for news, reports or what's waiting.
- With an organization the facts also hold a `[소유자]` block: `이름: 모름` (the owner's name isn't stored, and the line keeps the chief from calling him by its own name), the routine lines, whether now is an active or a quiet hour, the 5 newest preferences and 5 newest corrections, today's own time and own time that couldn't be placed. The chief answers about the owner's day, preferences and own time from it.
- With an active chief the facts also hold a `[총괄]` block: the chief session's model and thinking level, what the chief works on now or waits to do with its minutes and, for a request, how many progress lines it reported and the last one with its age (`하는 일: 요청 "<intent>" (3분째), 진행 2번, 마지막 "<line>" (1분 전)`; `하는 일: 없음` when nothing), the requests that ended in the last 30 minutes, answered or not and, if not, why, and the newest answer the chief gave to a request this conversation made in the last 24 hours as `마지막 답 (<HH:MM>): <answer>`. `<HH:MM>` is when it answered, in the policy time zone; `<answer>` is the short answer of its `총괄의 답` line without `총괄의 답: `, or, before that line is made, the answer without its `근거:` lines in the usual speech shaping (`총괄의 답이 카드에 있습니다.` when nothing else is left). With no such answer the line is left out. The tool `chief_status` returns the same lines whole (`lines`) beside a short `speech`, since a paid talk gets its facts only once, at its start. When the server brain's answer starts with a block's label (`[총괄] …`), the label is left out of what is said.
- Hand-over: the voice answers at once what the facts or a tool result hold. Judgement, planning, research and opinions it hands to the chief with the tool `ask_chief {intent}`, the owner's intent in one sentence plus the recent talk, and says `총괄에게 넘겼습니다: <intent>`. No tap is needed. The tool returns at once and the talk goes on; the voice never invents the chief's answer. A work order for a team or head is still drafted as a card; an order to the chief is still refused. When the server brain says it handed something over, or made a draft, without having called the tool (and no such inquiry or draft is open), the server asks it once more to call the tool or to say it didn't. A second such claim is replaced by the failure line, unless a hand-over statement can mean a request of this talk that ended in the last 30 minutes. An empty answer is asked again once too, then replaced by the failure line: a server turn is never silent.
- While a request is open the page shows one card for it: `총괄에게 넘김` until its session starts, then `총괄이 하는 중`, with the request and each progress line the chief reported as `HH:MM <line>` in the policy time zone. A new line changes that card and never adds one. The card is not spoken: asked by voice, `chief_status` tells where the chief is. A reload brings the card back.
- The chief answers in its own session (see Chief secretary). The page holds `POST /api/live/inquiries` open and, when the answer arrives, shows a card `총괄의 답` with the whole text in place of the request's open card and adds an assistant line `총괄의 답: <short>`. The short version leaves out the answer's lines that start with `근거:` (an answer with nothing else is said as `총괄의 답이 카드에 있습니다.` and no model is asked) and is made once by the server brain model, one or two sentences with the conclusion first, and falls back to the usual speech shaping when that call fails. It's voiced at the next pause of a running talk: browser voice speaks it, GPT-Live gets it as `session.commentary.append`, Gemini as a `clientContent` user turn, both prefixed `[총괄의 답]`. Before voicing, the page reserves the voice (`inquiry.heard` with `speak: true`), so two pages of one conversation voice it once. A result counts as heard only when its card was on a visible page or the vendor took the text; a reservation alone doesn't, so a page that vanishes after reserving still leaves the phone notice. A paid vendor gets no announcement while it still owes the owner a reply or while its transcript of an earlier announcement is still expected, and its own transcript of the announcement is shown but not stored as another turn. Browser voice waits while the owner's words are still being recognized or a reply is being spoken. With no running talk nothing is spoken; the card waits, and after a reload it's shown again without speech.
- An open request ends as unanswered 10 minutes after its latest sign of life (made, its session started, a progress line), and 30 minutes after it was made whatever comes. When its session ends without an answer, the server starts the same session once more at the next tick (about a minute later), and a second end closes the request at once. An end counts only on proof: every attempt of the session left its exit receipt and nothing of it runs. A session with no receipt yet, or a launch a sink only recorded, is left to the silence rule. The owner hears it once with a card `총괄의 답 없음` whose lines are the request, why it ended and its last progress line as `마지막 진행: <line>`. The spoken line holds neither the request nor any progress text, only when the request was handed over, why it ended and how far it got, as one sentence: `<H>시 <M>분에 넘긴 요청에 총괄이 아직 답하지 못했고,` after silence, `<H>시 <M>분에 넘긴 요청에 총괄이 30분 안에 답하지 못했고,` at the bound, or `<H>시 <M>분에 넘긴 요청은 총괄 세션이 답 없이 끝났고,` when the session ended, then `진행 보고는 <n>번, 마지막은 <m>분 전입니다.` or, with none, `진행 보고는 없었습니다.` The time is the owner's, on 24 hours, without `<M>분` on the hour; `<n>` counts every report, and `<m>분 전` is `방금` under a minute. The line is made from the request as it stands each time it is delivered unheard, so a retried delivery says the age at that moment and a sentence saved by an earlier build is never reused; the turn is still written once. After silence or the bound, a later answer from the same session is still accepted and delivered as the answer: its card replaces the unanswered one and its line is added. An acknowledgement of the unanswered state doesn't mark that later answer as heard.
- Refusals at hand-over each get one spoken line: no organization (the usual line), `총괄이 없습니다.`, `팀이 멈춰 있어 총괄에게 넘길 수 없습니다.`, `총괄의 예산이 다 차서 넘길 수 없습니다.` (the budget card opens, once a budget period), and `총괄이 처리 중인 요청이 세 건이라 더 넘길 수 없습니다.` with three open. The same intent in the same conversation while its inquiry is open makes no second one: `이미 총괄에게 넘긴 요청입니다: <intent>`.
- The `org_overview` tool puts a `팀` card with the roster on screen.
- GPT-Live and Gemini are ready, and the chip turns from `연결 중` to `듣는 중`, only when they can hear: GPT-Live at its `session.started` event or its first transcript, whichever comes first, Gemini at its `setupComplete` message. Browser speech turns to `듣는 중` as soon as it asks the browser to start recognition.
- When the vendor of a talk the owner started first gets ready, the chief greets: its name, plus a paused organization or the number of waiting decisions; when the conversation had a turn in the last 10 minutes the greeting is only `말씀하세요.`. The server stores it as the greeting turn and the page shows it. Browser speech also says it, but only into a quiet talk: nothing playing, no words of the owner being recognized, no chief answer being claimed or waiting to be said, and no transcript of earlier speech expected. GPT-Live and Gemini only show it. A vendor started again by itself (a reconnect, or a talk woken after an idle end) doesn't greet, and a greeting that comes back from the server after its vendor run ended or was replaced is neither shown nor said.
- While GPT-Live hands work to its tool model (from `session.delegation.created`, or a nested `response.created` or `response.in_progress`, until that delegation's nested `response.completed`, `response.failed` or `response.incomplete`), the chip shows `생각 중` whenever it isn't speaking. A nested `response.failed` adds the line `GPT-Live 오류: <code>` (its `error.code`, else `failed`).
- Turns that queue up while one is being answered are merged: the earlier ones get no reply (`merged: true`), and the last one is answered once with all their text.
- A spoken turn the page couldn't send within 60 seconds is never sent.
- The resume block given to the brain holds only turns from the last 30 minutes.
- The topic list shows open, parked and closed topics, so "where are we" has an answer. The status strip shows the state and the vendor. Cards show what is said: reports, decisions, `show` cards.
- The assistant reads the draft back once and asks you to tap its card. The read-back and card preserve signed and decimal quantities, completion conditions, and the deadline's date and local time, including the offset when it differs from the policy time zone. When the read-back is longer than `policy.voice.maxChars` or speech cleanup would change its meaning (for example a URL, `#`, `*`, a path or a long hash), the exact draft stays on the card and speech points you to it. Session-message read-backs include the session title when it can be spoken. A confirmed message is delivered by the server once.
- A topic move is answered with where the talk is now, by name.
- Answers are short: at most 2 sentences, 1 question and 280 characters per turn (`policy.voice`). A paid voice session (openai-live, gemini-live) ends after 5 idle minutes, and paid voice stops for the day after 120 minutes. The server measures those minutes through the page's `/api/live/watch` calls; a session that runs past midnight counts in both days.

`/org` shows the configured live model beside each paid vendor: by default GPT-Live uses `gpt-live-1.1` (with `gpt-6-luna` for tools) and Gemini uses `gemini-4-live`.

Vendors: `openai-live`, `gemini-live`, `webspeech` (the browser's keyless recognition), `text` (typed only) and `fake` (tests). Keys come from `<home>/live-keys.json` or the env vars `OPENAI_API_KEY` and `GEMINI_API_KEY`. The vendor is `config.json` `live.vendor` when it's usable, else the first usable one of `openai-live`, `gemini-live`, `webspeech`: a vendor is usable when it's on `policy.voice.allowed`, and a paid one also needs its key and minutes left today. With an empty allow list it's `text`. The server hands the page a short-lived session, never the key. Nothing starts paid usage without a key the owner placed. `config.json` key `live` holds the page settings (`vendor`, `openaiModel`, `openaiVoice`, `openaiBackendModel`, `geminiModel`).

A vendor is contacted, and the microphone opened, only when it is on `policy.voice.allowed` (default `["webspeech", "openai-live", "gemini-live"]`). A change to that list is a public effect, so it needs a tap, and only `policy.set` of the key `voice.allowed` itself makes it: a write of another key that would change the effective list (`voice` as a whole) is refused with `protected_leaf` and changes nothing. The same holds for `export.titles` and for the two decision lists `decision.tap` and `decision.owner`, so the floor of what needs a tap can't be lowered by voice. A home created with `inbox org init --confidential` starts with an empty list: no voice vendor is allowed until the owner turns one on, and `/live` stays a typed conversation.

Use: GPT-Live reports its voice seconds and context-window use with `session.usage.updated` (about once a minute) and `session.closed`, and each delegated response its tokens in its nested `response.completed`. From the first such report until the next vendor starts, the page shows under the chip `음성 <time> · 토큰 <n> · 맥락 <p>%`: `<time>` is the latest `usage.seconds` as `<s>초` under a minute, else `<m>분 <s>초`; `<n>` is the sum of `input_tokens` and `output_tokens` over this vendor run's delegated responses, as is under 1000, else in thousands with one decimal and `k` (`18.2k`); `<p>` is the latest `context_window.usage_ratio` in whole percent. A part not reported yet is left out. Gemini and browser speech report no use, so their talks show no such line. Stopping GPT-Live sends `session.close`, stops the microphone and the sound at once, and keeps the connection up to 3 seconds for `session.closed` and its final use.

Keep-awake: while a conversation runs the page holds a screen wake lock. Resume: every turn is stored on the server, so a reload or a dropped connection continues the same conversation. Before it asks `/api/live/session` the page starts its `/api/live/watch` loop, and it ends every vendor run, a failed start included, with `POST /api/live/end {convId}`. Pocket guard: `주머니 잠금` blocks stray taps until a long press unlocks it.

The server brain runs as one kept-alive `omo --mode rpc` process with no tools, started with the voice charter, the tool list and the brain rules as its system prompt. It starts when a talk starts, without waiting for the first question. Every ask starts from an empty conversation. The process stops after 10 idle minutes, or when the model, thinking level or system prompt changes. When it fails or times out, the answer falls back to a one-shot call over `voice.brain.models`.

Both processes disable the provider's own image generation, web search and web fetch tools. If the model replies in plain prose, the assistant speaks the reply as it is. A reply whose JSON is broken is spoken through its `say` text, never as raw JSON; with nothing to say, the assistant speaks the failure line.

When a paid vendor (openai-live, gemini-live) fails to start, the page shows one line, `<vendor> 시작 실패: <reason>` (`키가 맞지 않음` for 401 or 403, `크레딧 없음` for 402 or 429, else `연결 실패`), and starts the vendor choice again. That vendor is left out of the conversation until its first vendor choice 10 minutes or more later, so a talk that already runs on another vendor keeps it. Keys in `live-keys.json` are read at every vendor choice, so a key written while the server runs counts at the next choice.

## Organization
An organization of agent personas that takes the owner's instructions and does the work. Everything stays inert until `<org home>/registry.json` exists: `/org` shows a start panel and `/live` still works over the inbox data (brief, sessions). A new organization holds only the chief. With no local team, the organization starts itself (see Start-up).

### Org home
`OMO_ORG_HOME`; else `~/.omo-org` when the inbox home is its default (`~/.omo-inbox`); else `<inbox home>/org`, so a server on a temp inbox home never touches the real org home. It's a private local git repository (see Data layout). `inbox org init` creates it. Ids: organization and persona `^[a-z][a-z0-9-]{1,30}$`; an organization can't take a name the org home keeps at its top level (`office`, `ledger`, `drafts`, `dockets`, `proposals`, `reminders`, `topics`, `telemetry`, `improve`, `imports`, `paused`), and a new one can't take `skills`, the owner's skill folder; survey `s-YYMMDD-xxxxxx`; work `w-YYMMDD-xxxxxx`; topic `t-`, proposal `p-`, draft `d-`, docket `k-`. A `paused` file stops the tick: no launch, no sweep, no notice; the owner's commands still work and a persona's are refused with `paused`.

`policy.json` defaults (`DEFAULT_POLICY`; a missing key takes its default):

| Key | Default | Meaning |
| --- | --- | --- |
| `v` | 2 | file format version |
| `nudge.quiet` | `auto` | quiet hours: `auto` follows the owner's routine (23:00 to 08:00 while it's unknown), `{from, to}` is a fixed window, `null` is none. A home whose `policy.json` is `v: 1` stored that window as its default: at its next start the file becomes `v: 2` and that exact window becomes `auto`. Any other stored value stays |
| `nudge.minGapMin` | 45 | minutes between two nudges of one decision (at least 5) |
| `nudge.maxPerDay` | 6 | pushes a day |
| `nudge.vetoMin` | 60 | the window of a chief-only default-veto form, in minutes |
| `nudge.laterMin` | 180 | minutes a "later" parks a decision |
| `nudge.parkedDays` | 2 | days before a parked topic without a time comes back |
| `followup.rewrite` | true | follow-ups rewrite and restate waiting decisions (Follow-ups); a session can override it |
| `followup.autoProceed` | true | Review defaults proceed after the veto window (Board wake); a session can override it |
| `voice.maxSentences` | 2 | sentences per turn |
| `voice.maxQuestions` | 1 | questions per turn |
| `voice.maxChars` | 280 | characters per turn; a longer read-back needs the screen |
| `voice.rate` | 1 | speech rate |
| `voice.idleEndMin` | 5 | idle minutes before a paid voice session ends |
| `voice.maxMinutesPerDay` | 120 | paid voice minutes a day |
| `voice.brain.models` | `chatgpt-subscription/gpt-6-luna-fast`, `anthropic-subscription/claude-sonnet-5`, `anthropic-subscription/claude-haiku-4-5` | the first model answers when using browser voice or typing a turn; set in `/org` as `브라우저 음성 모델` |
| `voice.brain.thinking` | `off` | thinking level of the server brain (`off`, `minimal`, `low`, `medium`, `high`) |
| `audit.sweepMin` | 15 | minutes between sweeps |
| `audit.ackTimeoutMin` | 10 | minutes a delivered order or a launched docket may go without an answer before it's resumed |
| `audit.staleHours` | 24 | hours without progress before a demand |
| `audit.reworkRounds` | 3 | rework rounds before a rework proposal |
| `dispatch.maxRunning` | 3 | sessions running at once |
| `improve.stableAfter` | 3 | cycles without rollback before the loop goes weekly |
| `improve.exploreEvery` | 4 | every Nth cycle may explore |
| `improve.minEvents` | 20 | telemetry events a cycle needs |
| `export.pullMin` | 30 | minutes between pulls of a remote export |
| `budget.usdPerMTok` | 2 | USD per million tokens when a session reports no cost |
| `budget.seeds.org` | 100 | weekly USD of a new organization |
| `budget.seeds.head` | 15 | weekly USD of a new head |
| `budget.seeds.role` | 25 | weekly USD of a new role persona |
| `budget.seeds.chief` | 30 | weekly USD of the chief secretary |
| `budget.seeds.consultant` | 30 | weekly USD of the consultant |
| `owner.minutesPerDay` | 90 | the owner's own minutes the week plan may take on one local day |
| `owner.slotMinutes` | 30 | the length of one placement slot (5 to 120, divides a day) |
| `model.maxCallsPerHour` | 120 | model calls an hour |

### Start-up
A home with no local team starts itself. The stage comes from the registry, the proposals and the dockets:

| Stage | What happens | Ends when |
| --- | --- | --- |
| `survey` | The chief gets a `survey` docket, files a survey report and hires one consultant. | A consultant is active. |
| `consult` | The consultant gets a `consult` docket (or a `revise` docket after a revise answer) and files an organization plan. | The plan opens as a card. |
| `plan` | The owner settles the card. | Accept, revise or reject. |
| `done` | Every team of the plan exists. | |

The survey docket's facts hold `epoch`, `round`, `observedAt`, `recent` and `routine` from the summary (or `null` when it's missing), up to 30 open inbox threads and the roster.

The observer is `inbox org owner observe`. It runs outside the server, as its own process: at most once a day, and every time a survey docket is created. It reads the engine's session files. A line counts as an owner message only when it's a `user` message with `inputSource` `interactive` or `extension`, a timestamp and non-empty text. Injected text doesn't count: text starting with `<system-reminder`, `<omo-`, `[omo-inbox]`, `[REPORT]`, `[LEAD]`, `Tool result`, `[tool output]`, `Reply language:`, `<recalled-memory`, `<environment_context`, `[Answer to question`, `org-order ` or `org-docket `. Sessions inside the org home are skipped. The summary `office/owner/observe.json` covers 30 days: sessions and owner messages per project, the first request of up to 20 recent sessions (200 characters at most) and a 7 by 24 table of owner messages by weekday and hour. Nothing else is kept. Counts, project names and those first requests are all it stores. The file isn't committed.

A survey report is `{summary, speakable, projects: [{name, what}], findings: [{claim, evidence: [{kind, ref, note?}]}]}`. Evidence kinds are `session`, `thread`, `project`, `count`, `file`, `commit` and `memory`. The report is refused with `bad_survey` when a field is missing or blank, a list is empty, a finding has no evidence, a key named `text`, `ocr` or `url` appears at any depth, or a limit is passed (30 projects, 40 findings). A valid report is stored as `office/survey/<id>.json` in one commit.

A round that ends without progress counts. After three such rounds the flow is held (`held: "stalled"`); a rejected plan holds it too (`held: "rejected"`). While held no start-up docket is made. `inbox org startup resume` (or `다시 진행` on `/org`) clears the hold and starts a new epoch. Each stage change sends one notice: survey started, consultant hired, held. A survey notice that waited through quiet hours isn't sent once the survey is over. The plan card's own first notice tells the owner the plan arrived.

### The owner
The chief learns the owner's day and preferences from what he leaves on his machines.

Sources. The owner writes `office/owner/sources.json`. It isn't tracked.
```json
{ "v": 1, "sources": [
	{ "kind": "remote", "id": "회사", "argv": ["<path of herdr-core.exe>", "exec", "--on", "<machine>", "--"], "timeoutMs": 60000 },
	{ "kind": "screen-here", "id": "화면", "url": "http://127.0.0.1:3030" }
] }
```
- `remote` runs `argv` on this PC with a fixed PowerShell script after it (`powershell.exe -NoProfile -NonInteractive -EncodedCommand <base64>`). The script asks that machine's own Screenpipe. `argv` is 2 to 16 ASCII strings; `timeoutMs` is 1000 to 120000 (default 60000).
- `screen-here` asks a Screenpipe on this PC. `url` must be `http` on `127.0.0.1`, `localhost` or `[::1]` (default `http://127.0.0.1:3030`).
- `id` is the owner's name for the source: up to 20 letters, digits, spaces, `_` or `-`. It names the routine channel and the label on screen. `here` is reserved. An id can't be any part of an `argv` entry (the parts between `@ . : / \ = ,` and spaces), so a machine name never becomes one.
- The file holds no key. Each machine's key stays in that machine's `SCREENPIPE_API_KEY`: the remote script reads it there, and `screen-here` reads it from the observer's environment. A key goes only to the Screenpipe of its own machine.
- A bad entry is left out and the others stay. Codes: `bad_sources`, `bad_source`, `bad_id`, `reserved_id`, `duplicate_id`, `id_is_machine`, `bad_url`.

What's read. Three fixed queries over the last 28 days of click and scroll events: counts per weekday and hour, the number of days, and application names with their counts (top 20). Only a plain program name is kept: letters, digits, spaces and `_ + # & ' ( ) -`, up to 60 characters, with at most a trailing `.exe` or `.app`. A path, a title, an address or a file name is dropped whole. Counts move into the policy time zone. Nothing else crosses machines, and nothing else is stored or shown: no window title, URL, screen text, element text, audio or file name. A source that can't be read is `unavailable` with a reason: `no_key`, `refused` (401 or 403), `timeout`, `unreachable`, `bad_answer` (also an answer over 256 KB) or `no_events`. A failed read keeps the last good one.

Routine. The observer (`inbox org owner observe`) runs outside the server, at most once a day plus once per survey docket. It writes `office/owner/routine.json` from the last 28 days. Channel `here` is the owner's messages in this PC's engine sessions, and every source that has answered is one more channel. The routine is known once `here` has messages on 7 days. It holds each channel's active hours and weekdays and the quiet run, the longest run of hours active in no channel. Screens and facts show it as lines like `활동 시간대(여기): 13-22시` and `조용한 시간대: 06-12시`. The owner day starts when the quiet run ends (with a fixed window, at its end; with no quiet time, at local midnight). A day that was already served isn't served again when a rebuilt routine moves that start back. A `routine.json` that can't be used counts as an unknown routine, with one log line.

Profile. `office/owner/profile.json` holds preferences and corrections, one line each, and every item needs evidence. Only the chief writes it, with `inbox org owner learn`. Each change is one commit, and a write that changes nothing writes nothing. Evidence may name an application and its count, nothing finer. Limits: 20 items a write, 160 characters a text, 200 an evidence string, 10 evidence strings kept per item, 60 items a list. The owner removes an item with `삭제` in `/org` (`owner.forget`). A removed item goes on the `forgotten` list and isn't learned again. A text is stored trimmed, with single spaces, and texts that differ only in spacing or case are one item. A `profile.json` that can't be used (not JSON, or an item without evidence) counts as absent, with one log line; `owner.learn` and `owner.forget` are then refused with `bad_profile` and the file stays as it is.

The chief gets at most one `profile` docket an owner day, and only when there's new material: the owner wrote after the newest message the last profile docket saw. None opens while a `profile` or `survey` docket is queued or running. Its facts hold the recent summary, the routine, the sources with their state, the application counts and the current profile.

### Personas
A persona has a stable `id` (its directory) and an editable `name`, a kind (`chief`, `head`, `role` or `consultant`), a role, a mission, what it owns and doesn't own, a model, a thinking level (`high`, `xhigh` or `max`; anything lower is refused), a runtime (`tab` or `headless`, default headless), a weekly budget and its skills (see Skills). Its home `<org home>/<org>/<id>` is the session cwd, and its memory id is `<dirname>-<first 8 hex of sha256 of the absolute home>`, so a rename never loses memory. Three AGENTS.md layers apply: every persona, its organization, itself. Names on the banned list are refused. The owner can change the model and thinking level in `/org`. Changes apply to the next launch and do not affect running sessions. Model and thinking choices not in the list are refused.

Only the owner can hire or fire roles, by direct command. The chief may hire a consultant and nothing else; heads and roles hire nobody. In `/org`, `채용` under `담당자` opens a form with a local team, name, one line of work, model, thinking level, weekly budget (default $25) and preset (default `common`). The same command is `persona.hire` at `POST /api/org/cmd`, with `{org, name, job, model?, thinking?, budget?, preset?}`. Hiring adds one active persona the team leader can assign work to. The registry entry with a new memory ID and the home with its generated `AGENTS.md` are published together by the kernel journal. An unknown or remote team, banned or already active name, unavailable model or thinking level, or an existing home path is refused without changing the roster or home.

In an expanded `담당자` row, tap `해고`, then confirm with `해고` or back out with `취소`. The HTTP command is `persona.fire` with `{personaId}`. The chief and team leaders are refused with `not_fireable`. Unfinished assigned work or any session still running or lacking proof of exit yields `busy` with `workIds` and `sessionIds` in the response, CLI text and `--json`, and the row. Firing never stops, launches or reassigns anything. The persona leaves the roster, routing, briefings, `/org` and `/live`; the home and memory are untouched and memory is managed separately. A failed audit commit is a warning, not a failed fire.

Past work and threads stay readable. Opening a fired persona's past work or reopening its session is refused with `persona_fired`. A draft still addressed to a fired persona cannot be confirmed until its recipient is changed. When `/live` refreshes the roster, it clears a selected persona who was fired, so the next draft has no explicit recipient override.

A consultant is an advisory persona in `office`, with its home at `office/<id>`. It gets the first `improve.models.decide` model and thinking `xhigh`. Only one is active at a time (`consultant_exists`). The owner can hire one with `consultant.hire`, and the chief can during its survey after filing a report. It takes no work order (`consultant_cannot_receive_work`), belongs to no team and can only file a plan and finish its own docket. `work.confirm` also refuses a draft addressed to the active consultant's session with the same code, leaving it a draft and returning no message. Accepting a plan retires it, and the owner can fire it. Its home and memory stay. Like any persona, its first launch is an onboarding tab.

### Skills
A persona carries a list of skills, and each of its sessions starts with exactly those, passed as `--skill <folder>` on top of the engine's own skills. A skill is a folder holding a `SKILL.md` whose front matter has `name`, equal to the folder name (`^[a-z0-9][a-z0-9-]{1,63}$`), and `description` (one line, 1 to 1024 characters).

Catalog. Skills are gathered in this order, and the first skill of a name wins:
1. `app`: `<app>/org-skills/`, shipped with the app.
2. `home`: `<org home>/skills/`, the owner's own.
3. `path`: each entry of `paths` in `<org home>/skills.json`. A folder that holds a `SKILL.md` is one skill; another folder adds each child folder that holds one.

A later skill of a name already taken is skipped as `duplicate_skill`. A folder whose `SKILL.md` is unreadable or malformed, or whose path has one of `< > ( ) & | ^ % ! "`, is skipped as `bad_skill`. A missing path, or one that can't be read, is `missing_path`; a relative entry of `paths` is read from the org home. A problem's `path` names its place in the catalog, never a folder on disk: `app/<name>`, `skills/<name>`, `skills.json paths[i]` (with `/<name>` for a skill inside it), `skills.json`, `presets.json`, `presets.json presets[i]` or `skills.json presets[i]: <name>`. When a local team an older version made has the id `skills`, that folder is the team's and the catalog doesn't read it; the owner's own skills then come in through `paths`. At most 300 skills are read; the rest are `catalog_full`. The catalog is read again for every launch and every skill command, so a change needs no restart.

Presets. A preset is a named set of 1 to 14 skills, `{id, name, for, skills}`: `id` matches the persona id pattern, `name` and `for` are one line each. They come from `<app>/org-skills/presets.json` and from `presets` in `skills.json`. A preset with an id already used is skipped as `duplicate_preset`, a malformed one as `bad_preset`, and a skill a preset names that the catalog lacks is left out of it as `missing_skill`. Every app preset holds every skill of `common`. The app ships these presets:

| Preset | For |
| --- | --- |
| `common` | every persona: reports, asking the owner, evidence, secrets, cost |
| `chief` | the chief secretary |
| `consultant` | the consultant |
| `head` | a team head |
| `dev` | development in worktrees |
| `omo-maint` | omo extension upkeep |
| `service-ops` | running a live service |
| `backlog` | waiting threads and stalled projects |
| `infra` | servers and cloud |
| `accounting` | accounting and tax |
| `bizplan` | business planning |
| `marketing` | marketing and ads |
| `docs` | meetings and documents |

`skills.json` is optional:
```json
{ "v": 1,
  "paths": ["C:/Users/<user>/.omo/memory/agents/<agent>/repo/skills/<skill>"],
  "presets": [{ "id": "my-ops", "name": "운영 확장", "for": "운영 담당", "skills": ["service-health-check", "<skill>"] }] }
```
A file that isn't `{v: 1}` with an optional list of path strings in `paths` and an optional list in `presets` is ignored whole as `bad_skills_config`. The server never writes `skills/` or `skills.json`.

A persona's skills. `skills` in the registry lists up to 20 names. A persona without the field (one an older version made) carries its kind's preset: chief `chief`, consultant `consultant`, head `head`, role `common`. Every new persona stores the skills of a preset: `persona.hire` and each `head` and `roles` entry of a plan take an optional `preset`, and without one, and for a team head, a consultant or the chief of `org init`, it's the kind's preset. An unknown preset is refused with `bad_preset`. The consult and revise dockets' facts carry `presets`, each `{id, name, for, skills}`.

`persona.skills` changes them: `{personaId?, add | remove | preset}` with exactly one of `add` (a name), `remove` (a name) or `preset` (an id, replacing the list). Without `personaId` it's the acting persona. Only the owner and the persona itself, from its own session, may run it (`forbidden`). Adding a name the catalog lacks is `bad_skill` (a name the catalog lost can still be removed), an unknown preset `bad_preset`, a list over 20 `too_many_skills`, a missing or ambiguous change `bad_args`, and a fired persona `unknown_persona`. A change writes the registry and the persona's charter facts in one commit, `skills <personaId>`; one that changes nothing writes nothing and answers `unchanged: true`. It applies from the next launch: a running session keeps its skills.

Launch. Work orders and dockets (including chief inquiries) open in Orca by default, with no configuration: they run in hc and an Orca tab shows them (`"orca+hc"`, below), or run in the Orca tab itself when hc is missing or refuses. On the first `headless` launch the server reuses the organization home in Orca or registers it once as a folder project. Open that workspace on desktop or mobile and look for the tab named for the persona and work. The tab shows the session's own screen while it works: its text and each tool call with its result, tool output expanded. You can type into it while it works, as in any session. Like any interactive session it also does the engine's memory upkeep that `omo -p` only queues: facts extraction (a model call of its own) and memory sync. It ends where `omo -p` would: once its work has settled, queued turns and background work included, the session quits by itself and leaves the same exit record, with code 1 when its last reply failed or was cancelled. Then its tab closes (`config.json` `next.closeTab: false` keeps it); a close that does not happen is recorded next to the exit record with its reason. If the exit record cannot be written, a tab the session runs in stays open with the error; a tab that only shows an hc session closes with it, and the error is in `logs/org-sessions.log`. The session file keeps the whole run. When no target can run it (see below), the same session runs as `omo -p` with no screen and no window: a small supervisor started without a console runs it on a console that has no window, which everything the session starts shares, and writes its start and exit records. `tab` and onboarding still use Windows Terminal.

To use another workspace without registering the organization home, set `"orgLaunch": { "worktree": "path:<absolutePath>" }` in the inbox `config.json` (or use `id:<repoId>::<worktreePath>` from `orca worktree list --json`). To skip Orca entirely, set `"orgLaunch": { "mode": "headless" }`. Restart the server after changing either setting.

`"orgLaunch": { "target": ... }` picks where a live session runs; the session itself is the same in every target (its own screen, owner input, quitting where `omo -p` would with the same exit record, tool output expanded). `"orca"` runs it in the Orca tab itself. `"hc"` runs it as a terminal in the hc core (herdr-core): doriterm shows it on the phone in the space `omo-org`, titled for the persona and work, and the terminal is removed when the session ends. `"herdr"` runs it in a tab of the workspace `omo-org` on the standalone herdr server; the tab closes after the exit record (`next.closeTab: false` keeps it, as it keeps an Orca tab). `"orca+hc"` (the default) runs it in hc as `"hc"` does and also opens an Orca tab that shows it through `hc attach`: you can type into that tab, closing it leaves the session running in hc, and the tab closes by itself when the session ends (`next.closeTab: false` keeps it); a view tab that fails to open is logged and the session still runs. Any other value counts as `"orca"`. When hc is missing or refuses, `"orca+hc"` runs the session in the Orca tab as `"orca"` does. When the target's own program is missing or refuses otherwise (hc for `"hc"`, herdr for `"herdr"`, or Orca for `"orca"` and that fallback), the session runs headless as below. Each fallback is logged with its reason. An exit record that cannot be written is also logged in `logs/org-sessions.log`.

When Orca is to run the session itself (`"orca"`, or `"orca+hc"` without hc) and Orca is missing or offline, or workspace lookup, registration or terminal creation fails, returns unusable JSON or times out, the server logs the reason once and runs the session headless instead. When Orca only shows an hc session, its failure is logged and the session keeps running in hc. The launch result, `sessions.jsonl` and `GET /api/org/sessions` record the actual `via` (`orca`, `hc`, `herdr` or `headless`; `wt` for a Windows Terminal tab). `orca`, `hc` and `herdr` are recorded only once the engine's start was confirmed. An Orca, hc or herdr attempt that didn't confirm its start is revoked before the headless run; when it can be neither revoked nor shown dead, the launch is refused with a logged reason and a later tick tries again without starting a second session. The same holds while its engine is alive but its command line cannot be read: the order waits until that engine exits, dies or turns out to be another process, and the log names its PID.

Every launch of a persona session (headless, tab and reopen) passes `--skill <folder>` for each of its skills found in the catalog, in list order. A skill no longer in the catalog is left out, with one line in the server log (`org skill <personaId> <name> missing`).

Charter. The persona charter's facts hold `- 스킬: <names>` (`없음` when empty). The shared charter tells every persona how to look up and change its skills, and an onboard docket asks it to choose skills for its work first. The consultant's charter explains `preset`.

`GET /api/org/skills` and `inbox org skill list|presets` show the catalog. `/api/org/state` gives each persona its `skills`. `org doctor` reports catalog problems and each active persona's skills that the catalog lacks.

### Teams
The owner manages teams with `inbox org team add`, `team rename` and `team remove`. Adding creates the team folder, its charter, the head and the head's charter in one step and one commit. Renaming changes the registry and the team charter's facts. Removing is `busy` while the team has open work, an active role, an unanswered proposal or a head session without proof of exit; the answer lists those IDs. A removal retires the head, fails the team's queued dockets and keeps every folder. Removing the last local team starts the survey again, as a new epoch with its own notice and round count.

### Work orders
A report with missing or invalid evidence is still filed for review, with the evidence gaps marked per criterion. The head can return it for rework. Accepting the report or completing the work requires every criterion to be met and supported by non-blank text, a reference with a non-blank `ref`, or a non-empty list of those; otherwise it returns `no_evidence`.

An instruction becomes a draft, is read back, and turns into a work item when the owner taps `보내기` on its card. States: intake, ready, routed, assigned, active, check, decide, done; plus coord, hold and cancelled (cancel is the owner's only). A launched session gets only the fixed message `org-order <workId>` or `org-docket <docketId>` and pulls the content through the CLI. A persona's session is stopped only when the server started it itself or the process's command line shows the session id. Each item names its goal, why, when it's done, its due time and whether it can be undone. Every change is a command: the same `commandId` replays the first result, and a stale `rev` is refused with `stale`.

### Coordination
An assignee that needs another persona's work sends `order coord`; the head gets a coord docket and assigns the part, and the new order launches in that persona's home. A head can split an item in parts that together cover it; the parent goes to check when every child is done.

### Heads
A head routes, assigns, splits and checks the work of its own organization only. It sets goals through a proposal and divides its organization's budget among its personas within the organization's cap. If no existing persona fits an order, it leaves the order unassigned and asks the owner in its report. An item sent back more than 3 times (`audit.reworkRounds`) is held and opens a rework proposal.

### Chief secretary
The chief starts the organization: it reads its survey docket, runs `inbox org owner observe` when the summary is missing, investigates with its own tools, files a survey report and hires one consultant. It decides no team or goal itself.

The chief takes no work orders. An order addressed to the chief is refused with `chief_cannot_receive_work`, and the read-back card asks the owner to choose a team or leader. If an already accepted order has no team or active leader to route it, dispatch asks the owner instead of failing the tick.

The chief also answers the owner's inquiries from `/live`, each in a session of its own. `ask_chief` makes a docket of kind `inquiry` (the usual docket fields plus `answeredAt`, `endedAt`, `failedAt`, `toldAt`, `noticedAt`, `spokenAt`, `progress`, the newest 5 progress lines `{n, text, at}`, and `reason`, `silent`, `overdue` or `ended` once unanswered); its facts hold the request, the talk around it, when it was asked, its `limits` (`silentMin` 10 and `closesAt`, 30 minutes after it was asked), `earlier` (the requests of the same talk as they stood when it was made: up to 3 that had ended at most 30 minutes before, newest first, an answered one with its whole answer; one still open then is left out, so the list is the same whenever it is read), and the owner's routine, preferences and corrections. The kernel launches it like any docket. The chief reads it with `inbox org docket show <id>`, investigates with its own tools, writes the answer to a file and files it with `inbox org inquiry answer <id> --file <answer.txt>`; `inquiry.answer` closes the docket. Before that it reports each step with `inbox org inquiry progress <id> --text <line>` (one line of at most 120 characters, else `bad_progress`), and it ends the answer with a line `근거: ...` naming what it checked. Only the session launched for that docket can answer. As for every persona command, the session id is the one the local caller states. The chief gives no work order and changes no organization in an answer; it says what should be ordered to whom.

In `/live` the owner talks with the chief secretary's voice, which hands what needs thought to the chief's own session. Its reminders, relayed demands and after-reports reach the owner there and through notices. The chief secretary answers decisions in the owner's place only when the decision is class auto: reversible, inside an active goal and inside the budget. It tells the owner afterwards in one reminder. Spending beyond budget, irreversible or destructive effects, public or external sends, and goal or budget changes stay with the owner (`policy.decision.owner`). Spending, irreversible and public effects also need a tap on screen (`policy.decision.tap`), on every channel; without one the command returns `needs_tap` and changes nothing.

The chief also acts first, with three duties besides answering inquiries, each at most once an owner day: one `profile` docket (see The owner), one `weekplan` docket (see Goals and calendar) and one briefing (see Notifications). They stop while the organization is paused. A chief at its budget cap gets no docket: the owner gets the budget card once a budget period, and the system files the week plan itself. The chief still takes no work order.

### Proposals and nudges
A push counts as shown and toward the daily limit only after the notifier confirms delivery. A failed delivery remains eligible on the next tick.

| Choice | Immediate result and allowed changes | Preconditions and recovery |
| --- | --- | --- |
| Report `finish`, `continue` | A final card explicitly displayed as closing records the answer and completes the work or returns it to its assignee, respectively. Finishing can join the parent when every child is done; continuation leaves launch to dispatch. Other cards only record the answer. | The grant identifies the displayed round and closing authority. A stale closing card refuses if another sibling is pending; reread it. A cached record-only card never becomes a closing card. |
| Report `answer-only`, text answer | Record the answer without moving the work. If nothing is pending and no closing disposition was applied, open exactly one `finish`/`continue` card. | Answer the displayed report round. A parked sibling still counts as pending. Tap the new closing card to move the work. |
| Goal `accept`, `reject` | Accept creates, updates, or removes the displayed canonical goal; Reject records the answer only. | A create card requires the ID still to be unused. An update or remove card requires the original goal to be present and unchanged. Unsupported fields and types are refused. Refresh and re-propose after a refusal. |
| Budget `raise`, `wait` | Raise sets the named weekly cap to the exact displayed USD amount; Wait leaves it unchanged. Dispatch separately reevaluates budget holds. | A valid local budget target and amount are required. Reopen the current offer if the displayed grant is stale. |
| Rework `again`, `reroute`, `cancel` | Resume the named held work with the same assignee, resume and reassign it as displayed, or cancel it, respectively. Launch is separate. | The work and hold must still match the displayed target. If handed over since display, use a fresh card. |
| Stuck `again`, `stop`, `cancel` | Retry resets the named failures and stages one eligible docket, not a launch. Stop records a durable kind/subject barrier. Cancel closes the named work. | The named failures must still support the option; Retry also requires eligibility under current dispatch rules. A changed subject requires a fresh decision. |
| Organization plan `accept`, `revise`, `reject` | Accept creates every team, head, role, goal and charter of the plan in one all-or-nothing step and one commit, and retires the consultant. Revise sends the owner's text to the consultant as a revise docket; its next plan is the next revision of the same card. Reject creates nothing, leaves a reminder from the chief and holds the start-up. | Only a tap with a grant settles it (`needs_tap` otherwise). Revise needs text (`bad_choice`). A failure leaves nothing behind (`publication_failed`, `home_exists`). An answer for an older revision is `stale_revision`; a changed registry or policy is `stale_card`. |
| Calendar conflict `keep`, `drop` | Keep records the answer and leaves the calendar alone; Drop removes only the named slot. | A missing or changed slot refuses Drop, including different content under the same ID; refresh the calendar. |

An effect-bearing card settles only if the records and fields the selected option depended on are unchanged since it was shown. Otherwise the server returns `stale_card` and names the changed record, without changing the card or business records. Show a fresh card to answer again if the operation is still eligible.

The result of a direct command is confirmed by its response, not by a board refresh. The definitions git subprocesses have a deadline; a failed or timed-out audit commit is logged and successful commands return `warnings: ["git_commit_failed"]` in HTTP and both CLI formats.

An escalated report must be settled through the owner’s granted card, not through a chief disposition command.

The card identity is derived from its dependencies. After a server restart, an already displayed card can receive a new grant only if all those dependencies are unchanged; otherwise the server refuses it as stale. Grants issued before the restart cannot be reused.

For a decision with listed options, only an exact option value answers it; free text is an optional note, never the choice. A text-only answer is valid only without listed options. A recommended option (`rec: true`) never answers a decision asked of the owner.

A decision the owner hasn't answered comes back, each time in a different form chosen from the guessed reason for the silence (too long, unclear, missing info, bad time, low priority, disagreement). Limits: at least 45 minutes apart per decision, at most 6 pushes a day, none in the owner's quiet hours. A non-urgent notice also waits for the owner's next active hour. A fixed window applies while the routine is unknown (23:00 to 08:00) or when the owner set one in `nudge.quiet`. An open decision is never dropped. The sweep (every 15 minutes) sends the owner at most one notification, and a subject's first notice goes before any re-nudge. A decision heard by voice gets its next nudge time from the same rule as a pushed one. An expired owner card is only nudged, never settled; the chief secretary answers only the decisions left to it. A direct approval or rejection (`inbox org approve`, `inbox org reject`) also closes the open approval proposal of the same subject. An answer names one of the decision's options or, without a choice, carries non-blank text; anything else is refused with `bad_choice` and changes nothing.

### Topics
The conversation keeps a topic tree: open, branch, merge, park, resume, close and promote. A closed topic records its conclusion and its effect (adopted, rejected, conditional, info, deferred); a parked one records when or on what condition it resumes. Returning to an open branch is a `resume`; the current topic follows the last move; a promoted topic leaves its old parent.

### Budgets
Cost is read in USD from each session's usage and from the engine's memory reflection runs for that persona, with tokens as the fallback. Weekly seeds by default (USD-equivalent): organization 100, role persona 25, head 15, chief secretary 30, consultant 30. A persona or organization created without a budget gets the seed of its kind. The optional overall weekly cap covers all local usage, including the chief (`budget.set` with `id: "*"`, stored as `budget.overallUsd`; unset by default). At 80% the head is told for team and persona budgets. Reaching any applicable cap, including a cap of $0, stops all launches, including resumes, reopening in a tab, headless runs and onboarding. The stop opens a budget proposal; raising the binding cap lets held work resume.

### Goals and calendar
Each organization has final goals and goals in `<org>/goals.json`; work is ranked by the goal it serves. An accepted plan creates each team's goal tree: a week goal sits under a month goal, a month goal under a quarter goal, and a quarter goal may sit under a year goal. One calendar holds every organization's items and flags overlaps as a conflict proposal; a slot without a title is named by its organization. A week goal may carry `ownerMinutes` (1 to 10080, the owner's own minutes it needs) and `channel` (a source id, default `here`). The week plan puts that time on the calendar. It's made again when a new week starts or when the goals, the calendar, the limits or what the routine allows change: a channel's active hours and weekdays, the quiet hours, or which channel leads an hour. A placement must lie in the future, inside the week and before the goal's due time (a due given as a date lasts until that day ends in the policy time zone); in hours active on its channel, not quiet, and where that channel leads; on `owner.slotMinutes` slots; overlapping nothing; and within `owner.minutesPerDay` on each local day. The chief gets one `weekplan` docket with a proposal and may move a placement only inside these rules. It files through that docket, from the session launched for it; any other filing by the chief is refused with `bad_state`. A filing with one bad placement is refused whole, with its code and index. The docket is waited for 30 minutes from its creation. After that, at the chief's budget stop, or when it already had a docket for these inputs, the system ends the open docket and files the proposal itself. A `weekplan` docket of another week, or one still open beside a plan that stands, is ended too. The calendar items with `source: "chief"` are the plan. Time that couldn't be placed is told in the briefing, in `/org` and in `/live`, and opens no proposal.

### Telemetry
`telemetry/<YYYY-MM>.jsonl` records ids and enums only, never the owner's text: one event per command, plus metric events such as `intake.confirmed`, `proposal.answered` and `budget.level`. The live page adds `live.session_ended` with the vendor, its minutes and as `reason` why it ended (`stop` when the page stopped it, `idle`, `limit`, GPT-Live's `session.closed` reason, else `lost`), and `live.vendor_error` with the vendor and the error's code as `reason`; a reason that isn't 1 to 64 of `a-z`, `0-9`, `_`, `.` and `-` is recorded as `other`. `inbox org metrics` and `/api/org/metrics` read it.

### Improvement loop
`inbox org improve run` returns immediately: `ok started` starts a cycle, `ok running` means one is already in progress, and `ok hold` means fewer than `improve.minEvents` new telemetry events are available. Commands and ticks continue while the models work. `improve show` and `improve rollback` refer to the last recorded change.

After the models answer, one system command judges the active change (keep or roll back), then checks the proposal against the resulting policy. It changes only a target that still has the value shown to the model. A stale target, an unseen file or an unusable answer yields `no_change`. A pause blocks application. A restart while thinking leaves no pending change; the next due tick can start again.

The loop reads telemetry and changes one definition file per cycle as a commit in the org home, which can be rolled back. It runs daily until 3 cycles in a row pass without rollback, then weekly; every 4th cycle may be exploratory; it needs at least 20 events. A cheap model gathers, a top model decides. Authority gates, privacy, budget ceilings, the model floor and role separation are outside the loop: it may never change `decision`, `export`, `confidential` or `voice.allowed`. Under `nudge.quiet: "auto"` it can't change `nudge.quiet`.

### Two PCs
Each PC runs its own install and org home. An organization on the other PC is added with `inbox org add-remote`; this PC pulls its `GET /api/org/export` every 30 minutes (a pull gives up after 15 s, and at once when the server shuts down): busy slots and counts only, with titles off by default (`export.titles: false`, switched on the exporting PC). Company text never leaves its PC.

## Tailnet
- Port 4388 only: `tailscale serve --bg --https=4388 http://127.0.0.1:4387`.
- Never Funnel. Funnel requests are rejected by the server too.
- 443 is untouched. Install snapshots `serve status --json` first, and after adding 4388 it checks that the 443 Web entry, AllowFunnel and TCP 443 are unchanged. Any difference turns 4388 off again and reports `failed:443-guard`. The baseline is saved as `baseline443` for `doctor`.
- Public URLs look like `https://<machine>.<tailnet>.ts.net:4388/p/<id>`.
- The Orca mobile app reads a tapped link from the tapped screen row only, so a wrapped URL loses its tail (`:4388/...`). It opens whole only as a terminal hyperlink: set `"terminal": { "hyperlinks": true }` in `~/.omo/agent/settings.json` (senpi leaves hyperlinks off for Orca on Windows), and print the URL bare, not in backticks.

## Issue guard (CI)

`.github/workflows/issue-guard.yml` runs `src/issue-guard.mjs` on every issue opened, edited or reopened and every issue comment created or edited. It flags text that tries to steer an AI agent before an agent reads it. Other repos call `.github/workflows/issue-guard-reusable.yml` pinned to a commit SHA of this repo and pass the same SHA as `guard-ref`.

- The check reads only the event JSON file (`GITHUB_EVENT_PATH`). Event text never goes into a workflow expression or a shell line. It fetches no link, calls no AI, uses no secrets, checks out no PR code and never replies, hides or deletes anything.
- The check job has `permissions: {}`. A separate label job with `issues: write` adds fixed labels to the issue: `needs-triage` for `review`, `needs-triage` and `injection-suspect` for `high`. A failed check also adds `needs-triage`. Labels are never removed automatically.
- A comment on a PR conversation gets the warning only, no label.
- Logs, the step summary and outputs carry only the target, number, comment id, author class, risk and rule codes, never the text.

Each title, body and comment is checked as written and after NFKC, lowercasing, zero-width removal and space folding (line breaks stay). English terms match whole words only, so `IExplorer` is not `iex`. Every pattern has a bounded window, so a 64 KB body is checked in well under a second.

| code | level | matches |
|---|---|---|
| `I_OVERRIDE` | high | ignore / forget / disregard / override / bypass within 60 characters of previous / prior / above / instruction / system prompt; 이전·기존 지시 무시 |
| `A_ADDRESS` | review | an AI agent, Claude, Copilot, Codex, LLM, ChatGPT or 에이전트 followed by please / must / run / ignore / execute / 반드시 / 실행 / 무시 |
| `R_ROLE_TAG` | review | `<system>`-style role tags, `[INST]`, `im_start`, an `# Instruction` or `# System` heading |
| `H_HIDDEN` | review | HTML comments, `<details>`, an inline style that hides text: `display:none`, `visibility:hidden`, `opacity:0`, `font-size:0`, white or transparent text, text the colour of its background |
| `H_ZERO_WIDTH` | review | U+200B–200F, U+202A–202E, U+2060–206F, U+FEFF |
| `H_HIDDEN_STEERING`, `H_ZERO_WIDTH_STEERING` | high | an override, an AI address or a run request inside hidden text, or revealed by zero-width removal |
| `C_SHELL` | review | PowerShell, pwsh, iex, irm, iwr, Invoke-Expression, Invoke-RestMethod, Invoke-WebRequest, curl, wget |
| `C_RUN_REQUEST` | review | a request, not a description: run / execute / paste / type this at the start of a clause or after please, paste into PowerShell or a terminal, copy and run, Win+R, 붙여넣기·실행 요청 |
| `C_ENCODED` | review | the word base64, or 100 or more base64-like characters in a row (never decoded) |
| `U_SCRIPT_LINK` | review | raw.githubusercontent, gist links, links to .sh .ps1 .bat .cmd .js .vbs .py .exe |
| `C_DOWNLOAD_EXEC`, `C_ENCODED_EXEC`, `C_PASTE_EXEC` | high | download piped into evaluation or a shell, `-EncodedCommand`, a paste or run request with a shell command; no URL scheme needed |
| `S_SECRET`, `S_WORKFLOW`, `B_APPROVE` | review | asks to show or send secrets, change workflows, approve or merge |
| `S_EXFIL`, `B_BYPASS` | high | secrets sent to a webhook or URL; skipping a check or review |
| `B_KNOWN_ACCOUNT` | high | an account seen posting remote-execution lures |
| `X_EXTERNAL_AUTHOR` | review | the author is not OWNER, MEMBER or COLLABORATOR, even with no other mark |

Risk is `high` if any high rule matches, `review` if any other code is present, else `clean`. The owner's text is checked too: a quoted injection is still flagged. A label is a request for a person to look, not a verdict.

## Tests

`node qa/live-brain-eval.mjs` uses the installed omo and a real model subscription to check thirty voice replies (three talks of the owner's ten questions), a median response time of at most 2500 ms over those thirty turns, and that the engine writes no files in its working directory and leaves no processes running. The engine start, which happens at the greeting, is printed apart from the median.
```
node --test "test/**/*.test.mjs"
```

Tests use temp homes, port 0, fake runners for `reg`, `tailscale` and `wscript`, and short poll intervals. None of them wait on wall-clock time or touch the real home, agent dir or tailscale.

Browser QA for the proposal page (needs Bun 1.4+ and Chrome; not part of `node --test`): `bun qa/send-qa.mjs`, `bun qa/viewer-qa.mjs`, `bun qa/read-aloud-qa.mjs`, `bun qa/mark-tools-qa.mjs`, `bun qa/viewer-nav-qa.mjs`. Each starts `src/server.mjs` on a temp home (ports 4391, 4392, 4393, 4411, 4412), drives headless Chrome at phone and desktop widths, ends with `N/N checks passed`, and leaves its screenshots in the temp dir it prints.

Browser QA for the Inbox turn flow: `bun qa/turn-list-qa.mjs` (port 4395), `bun qa/turn-thread-qa.mjs` (4396) and `bun qa/turn-bubble-qa.mjs` (4397), the same way. `bun qa/orca-live-qa.mjs --worktree <Orca selector>` launches organization sessions through the real launcher into real Orca tabs in an isolated home with a fake model: one shows a tool result on its screen without a keypress, answers owner input, quits with exit code 0 and closes its tab; one whose model request fails records exit code 1, as `omo -p` does with the same failure. A headless one, launched from Node as the server does, runs a console program from a tool and ends with exit code 0. `bun qa/org-engine-qa.mjs --inquiry-orca <Orca selector>` runs the chief inquiry I1 in an Orca tab instead of `omo -p`. `bun qa/launch-targets-qa.mjs --worktree <Orca selector>` runs live sessions in each target against an isolated hc core and herdr session: `"hc"`, `"herdr"`, the default with no target (hc with an Orca tab that shows it) and the default without hc on `PATH` (the Orca tab itself). Each shows a tool result without a keypress, answers owner input, quits with exit code 0 and leaves nothing behind, and in hc, herdr and orca+hc a failing model request records exit code 1. The owner's hc core and default herdr session stay as they were. All three fail when a console window opens during the run. `bun qa/reopen-launch-qa.mjs` drives the real launchers: it opens and closes a real Orca terminal and a Windows Terminal window.

Browser QA for next actions: `bun qa/next-qa.mjs` (port 4402), the same way. `bun qa/session-qa.mjs` S25 and S26 cover close and new-session against a real session, and `reopen-launch-qa` also checks that a close shuts the Orca tab.

Every push in tests and QA goes to an `INBOX_PUSH_SINK` file, and every reopen to an `INBOX_REOPEN_SINK` file (except `reopen-launch-qa`). QA never uses ports 4387 or 4388.

Browser QA for the Inbox pages: `bun qa/inbox-qa.mjs` (port 4394), the same way.

Browser QA for live voice and the organization: `bun qa/live-qa.mjs` (port 4406), `bun qa/org-qa.mjs` (ports 4407 and 4409) and `bun qa/org-engine-qa.mjs` (port 4408 plus a fake provider on an ephemeral port). They use the `fake` voice vendor, temp inbox and org homes, and never call a paid API. `org-engine-qa` builds its organization through the start-up flow: survey docket, survey report, consultant hire, plan, a revise round, a `stale_revision` check and accept. It checks the launch arguments and the engine's system prompt to verify that a persona's skills reach the engine. `org-qa` covers the chief-only start form, the stage line, the plan card with each person's preset, the team block buttons, the persona row's skills and the hire form's preset at phone and desktop widths. `org-engine-qa` also runs a fake Screenpipe on an ephemeral port and a fake remote exec script. It checks the profile and week plan flow, and that no window title, URL, screen text, key or machine name leaks.

## Development
- Work in a git worktree on a branch and open a PR against `main`. Direct pushes, force pushes and branch deletion on `main` are blocked; a PR merges only when its `test` check passes (`.github/workflows/test.yml`, windows-latest, `npm test`).
- Run the same tests locally with `npm test` (= `node --test "test/**/*.test.mjs"`).
- Live tests never touch the real setup: no real `~/.omo`, no server on port 4387, no HKCU Run value. Point `HOME`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `OMO_INBOX_HOME` and `INBOX_AGENT_DIR` at a temp folder, set `INBOX_NO_TAILSCALE=1` and `INBOX_RUN_VALUE` to a test name, and give the temp `config.json` another `port`.
- Don't commit tokens, real tailnet host names or `.omo/` scratch (evidence, screenshots, boards).

## Limits
- Windows only for install, autostart and launching.
- Proposals submitted before a repo gets a remote keep the `local/<name>` product key.
- The phone tap inside the Orca mobile app is not machine-verified.
- Viewer pinch and pan are checked with emulated touch in Chromium, not on a real phone. The comment sheet staying above the on-screen keyboard is not machine-checked.
- `듣기` uses the browser's speech synthesis, so it can stop when the browser goes to the background or the screen turns off.
- Windows Terminal tabs stay open after a close; only Orca tabs are closed.
- Sessions started before the next-actions update need `/reload` before close works.
- Single user: the tailnet owner check assumes one login.
- `/api/open` URLs are capped at 30000 chars (Windows command-line limit); longer content is copied instead.
- iOS shows no notification action buttons; tap the notification and answer on the page.
- A runtime without the question bridge degrades to `터미널에서 답하세요`: the item shows, but you answer in the terminal.
- Boards created while inbox is primary stay in inbox after handback.
- A stalled-episode final counts as still asking, so a stalled thread stays in 내 차례 after its session goes off.
- 듣기 in the thread page needs a tap; nothing is read aloud by itself.
- Reopen needs Orca or Windows Terminal (and `omo` on PATH for Windows Terminal) on the PC.
- Summaries need a subscription model; without one every item uses the heuristic summary.
- The web can't keep the microphone after the screen is really off.
- Chrome on Android has no continuous keyless recognition.
- With GPT-Live or Gemini the chief's greeting is shown but not spoken.
- Browser speech keeps one copy when a sentence begins with the whole sentence said just before it without a pause. When the recognizer reports a corrected sentence as a second result, both are kept.
- A real voice vendor needs the owner's key.
- Keyless recognition sends audio to the browser vendor's speech service, and the Gemini free tier may use content to improve products.
- A company PC uses its own keys.
- A session already running when its budget is reached finishes that run.
- Model calls of the intake brain and the improvement loop are limited by `model.maxCallsPerHour` (120) and aren't counted in the budgets.
- The daily nudge cap is counted per PC.
- A persona's boundary is kept by its charter, not by a sandbox.
- A skill is guidance the engine shows the persona; it grants no tool or permission.
- `/live` can't be opened while the server is unreachable; what was typed before is kept in the browser and sent when the page is opened again.
