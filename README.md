# ▮▯▮ Claude Control

> Oh wow, Claude dashboard № 739,549 finally landed.

Yes, another one. An estimated 300 million "I asked Claude to build me a
dashboard for this" dashboards exist, and statistically all of them are dark
navy with a neon glow. This one is a **fleet command station** for every Claude
agent that touches your machine, and it looks like a drum machine instead —
ivory enclosure, charcoal silkscreen, segmented LED meters, the TR-909 school
of instrument design. That alone should put it in the top several.

No dependencies, no build step, nothing leaves your machine. `node_modules`
weighs exactly 0 bytes. Just Node 18+:

```bash
node server.js
# → http://127.0.0.1:4317
```

Optional: `PORT=8080 HOST=0.0.0.0 node server.js` (binds to localhost by default).

## The views

### Console `#/console`
Full oversight of the local fleet. The **master section** shows your actual
**subscription usage limits** (5-hour session window, weekly all-models, weekly
per-model — the same numbers `/usage` shows in the CLI, with reset countdowns) plus
fleet counters (agents, sub-agents live/total, child PIDs, estimated spend).

Each agent is a **rack module**:

- status LED (busy blink / idle / paused) · model + effort · pid · session
- what it's working on + task-list progress
- **context meter** — how full its context window actually is (from the last request's
  prompt size vs the model's window)
- **burn meter** — billed token composition (output / input / cache-write, palette
  CVD-validated) with the near-free cache reads shown separately
- task + session billed tokens with a live ▲ delta, estimated $ spend, request count
- **sub-agent lamps** — one LED per spawned sub-agent, lit while running
- the live child **PIDs** and what each one is executing
- transport keys: **Pause** (SIGSTOP the group) / **Stop** (SIGTERM, two-click armed) /
  **Dive ⏏** (opens a Terminal.app window resumed into that session via
  `claude --resume`)

### Agent detail `#/agent/<pid>`
Click any module. Tabs:

- **Activity** — the full transcript, live: every operator prompt, every piece of
  Claude prose, every **reasoning step** (when the model emits thinking text —
  newer models mostly think in private, like everyone else), every tool call with
  its input, every result (click to expand), errors, slash commands, queued
  messages — with per-request context size annotations. Follows live; "load older"
  pages backwards.
- **Sub-agents** — the sub-agent **tree** (Task, custom agents, Workflow fleets —
  workflow runs are grouped, and a sub-agent's sub-agents hang off their spawner via
  the `toolUseId` linkage in the transcripts). Click any node to open **that agent's
  own transcript**, however deep, with breadcrumbs back up.
- **Memory & context** — the session's live task list, the project's persistent
  memory (`projects/<proj>/memory/*.md` with frontmatter descriptions, MEMORY.md
  index), and every CLAUDE.md that steers the agent (user + project). Click to read
  any of them.
- **Processes** — the full, untruncated child-process table.
- **Cost & stats** — token/cost breakdown per component (output, input, cache write,
  cache read, at list prices from `lib/pricing.js`), efficiency metrics (cache-hit
  ratio, tokens/request, sub-agent share of cost).

### Global log `#/log`
One **searchable, filterable stream of everything every agent did** — across all
sessions, sub-agents included. Great for admiring productivity; indispensable for
assigning blame. Filter by kind (prompt / text / thinking / tool / command /
queue / error), by session, and by free-text search over event text, project and
session id. Follows live. The index covers transcripts touched in the last 48h
(`CLAUDE_CONTROL_EVENT_WINDOW_H` to change) up to 40k events
(`CLAUDE_CONTROL_EVENT_CAP`), ingested incrementally — only appended bytes are
re-parsed on each poll.

### History `#/history` & Cloud `#/cloud`
**History**: every past session, joined from Claude Code's own retrospectives
(`~/.claude/usage-data`): goal, outcome, one-line summary, friction, duration,
message counts, tokens, git commits/pushes, top tools and languages — in case you
ever wonder where the weekly limit actually went. Searchable; click a row for the
full retrospective.

**Cloud**: full routine management plus every cloud session.

Routine cards carry an **on/off rocker switch**, a two-click-armed **Run now ▸**
(fires the routine immediately — the toast shows the spawned session id) and
**Edit**. **＋ New routine** creates one from scratch. The routine detail view
(`#/routine/<id>`) edits everything the API exposes: name, **trigger type**
(cron schedule or run-once-at), **prompt**, **environment id** (with a picker fed
from your existing routines/sessions), **model**, **repositories**, allowed tools,
persist-session, autofix-on-PR and notification channels — with the raw trigger
object viewable underneath. Delete is two-click armed. Updates are true partial
updates: the unchanged parts of the trigger's job config are preserved.

Cloud session cards show status buckets (`working`, `review_ready`, …), post-turn
summaries, repo/branch and model — and a **Dive ⏏** key that opens a local
Terminal teleported into that session (`claude --teleport <id>`, run from a local
checkout of the session's repo when one can be found under your dev directories).

## Where the data comes from

Everything is read from `~/.claude` and the process table, plus a couple of API
calls made with **your own** OAuth token (read at runtime from the macOS keychain
item `Claude Code-credentials`; the first run may prompt you to allow `node` — the
token is only ever sent to `api.anthropic.com`):

| Signal | Source |
| --- | --- |
| Live sessions | `~/.claude/sessions/<pid>.json` (verified alive via `kill -0`) |
| Tokens, context, reasoning, events | transcripts `~/.claude/projects/**/*.jsonl`, parsed incrementally |
| Sub-agent tree | `<project>/<sid>/subagents/**/agent-*.jsonl` + `.meta.json` (`toolUseId` links parents) |
| Task lists | `~/.claude/tasks/<sid>/*.json` |
| Memory & instructions | `~/.claude/projects/<proj>/memory/`, `~/.claude/CLAUDE.md`, `<cwd>/CLAUDE.md` |
| Session retrospectives | `~/.claude/usage-data/{session-meta,facets}/` |
| Subscription limits | `GET api.anthropic.com/api/oauth/usage` |
| Routines & cloud sessions | `api.anthropic.com/v1/code/{triggers,sessions}` (triggers also written: create/update/run/delete) |
| Child processes / paused state | `ps` process tree (`STAT` `T` = stopped) |

Token figures: the headline is **billed** (input + output + cache-write). Cache
*reads* are ~free and would dwarf everything, so they're shown separately. Costs
are list-price estimates (`lib/pricing.js`), not an invoice — though they can
evoke similar feelings.

## Controls & safety

Controls only target pids the dashboard currently lists as live Claude sessions.
**Stop** signals the Claude process itself (it reaps its children and an interactive
session shows its own quit confirmation); **Pause/Resume** freeze the whole process
group — real OS-level suspension. Cloud dives only accept session ids the dashboard
itself observed from the API. Anything that costs something (Run now, Delete) is
two-click armed, because "accidentally fired the nightly audit four times" is not a
usage-limit mood anyone needs. The server binds to `127.0.0.1` and has no auth:
keep it local — it can pause your agents and fire routines on your account, and it
will do so obediently for anyone who can reach it.

## Layout

```
server.js          HTTP server + API routing
lib/scanner.js     incremental transcript scanner → token stats + global event log
                   + spawn linkage + deep transcript viewer
lib/collect.js     fleet assembly: sessions × processes × transcripts × sub-agent tree
lib/usage.js       subscription limits (api/oauth/usage)
lib/history.js     past-session retrospectives (usage-data join)
lib/memory.js      memory files, CLAUDE.md, live task lists
lib/cloud.js       routines + cloud sessions (read & write)
lib/control.js     pause / resume / stop / kill / dive (resume & teleport)
lib/auth.js        keychain OAuth token (shared, cached)
lib/pricing.js     model rates + cost math
lib/util.js        paths, helpers, model labels, context limits
public/            the front panel (index.html · style.css · app.js — no framework)
```

## API

- `GET /api/overview` — fleet + summary + usage limits + ingest state (one poll)
- `GET /api/agent/:pid` — full detail incl. sub-agent tree, cost breakdown, efficiency
- `GET /api/events?q&kinds&sid&agent&before&limit` — the global log
- `GET /api/events/sessions` — sessions present in the index (filter UI)
- `GET /api/transcript?session=<sid>` / `?file=<key>` — deep transcript viewer
  (`file` keys are confined to `~/.claude/projects`)
- `GET /api/memory?pid=<pid>[&file=<name>]` — memory & context
- `GET /api/history?limit=` — session retrospectives
- `GET /api/usage` · `GET /api/cloud`
- `POST /api/action/:name/:pid` — `stop | kill | pause | resume | terminal` (dive)
- `POST /api/cloud/dive/:sessionId` — Terminal + `claude --teleport`
- `GET|POST /api/routine/:id` — read / partially update a routine
- `POST /api/routines` — create · `POST /api/routine/:id/toggle` — enable/disable
- `POST /api/routine/:id/run` — fire now · `DELETE /api/routine/:id` — delete

---

Built by Claude, reviewed by Claude, monitoring Claude. The dashboard was open in
a browser tab watching its own build session the entire time, which is either
quality assurance or surveillance, depending on whom you ask.
