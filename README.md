# x-mcp

[![x-mcp MCP server](https://glama.ai/mcp/servers/CancelYourSaas/x-mcp/badges/score.svg)](https://glama.ai/mcp/servers/CancelYourSaas/x-mcp)

Claude MCP, its tools, and a lightweight Chrome extension that performs the X (Twitter) actions those tools ask for. The growth dashboard stays in the separate [xgorithm](https://github.com/CJinTheLoop/xgorithm) repo. Scheduling, drafts, and settings still go through that dashboard's HTTP API. A post, reply, quote, follow, or profile change goes straight to this extension when it is connected.

## Extension

```bash
# Chrome → chrome://extensions → Developer mode → Load unpacked → this repo's extension/
```

The extension connects to `ws://127.0.0.1:3961` (started by `npm run mcp` or `npm start`). The popup shows whether that socket is up. Leave it enabled, and stay logged in on x.com.

It talks to xgorithm's HTTP API for the dashboard (queue, calendar, settings, harvest) and has two faces over one shared core:

1. **MCP server (stdio)** so you can say things to Claude like "give me the top 10 posts of today" or "schedule 5 posts this week".
2. **Local web page** (default http://127.0.0.1:3960) with a calendar, schedule list, post generator, graphs and a projects editor.

## Setup

```bash
cd /home/chris/projects/cancelyoursaas/agents-mcps/x-mcp
npm install
cp .env.example .env   # then fill in XGORITHM_EMAIL / XGORITHM_PASSWORD (gitignored)
```

`.env` keys: `XGORITHM_URL` (default `http://127.0.0.1:3920`), `XGORITHM_EMAIL`, `XGORITHM_PASSWORD`. Optional: `X_MCP_PORT` (default 3960; ports 3920-3951 are refused), `X_MCP_MODEL` (default `opus`, falls back to `XGORITHM_CLAUDE_MODEL`), `X_MCP_CLAUDE_BIN`, `X_MCP_DATA_DIR`.

xgorithm must be running for dashboard reads and for anything scheduled. Immediate posts, replies, quotes, follows, and profile changes use the x-mcp extension on port 3961 when it is connected.

### Register the MCP server

```bash
claude mcp add x-mcp -- node /home/chris/projects/cancelyoursaas/agents-mcps/x-mcp/src/mcp.js
```

### Run the web UI

```bash
npm start        # http://127.0.0.1:3960
```

## MCP tools

Read-only

| Tool | Example prompt |
|---|---|
| `top_posts {period: today\|week, group?, limit, fresh?}` | "Top 10 posts in buildinpublic right now" |
| `reply_opportunities {topic?, group?, limit, fresh?}` | "Top reply opportunities about pricing in the group buildinpublic" |
| `my_replies {limit?, tweetUrl?}` | "What have I already replied to?" (read before a batch of replies) |
| `my_latest_posts {limit, fresh?}` | "Give me the latest post on my X" |
| `queue {}` | "What is in the queue?" |
| `calendar {from, to}` | "What is scheduled next week?" |
| `stats {days}` | "How did my posts do over the last 30 days?" |
| `projects {}` | "List my projects" |
| `harvest_status {}` | "Is the community harvest running?" |

`top_posts` ranks harvested posts by engagement velocity `(likes + 2*replies + 3*reposts) / hours since posted` (hours clamped to at least 0.5). "today" is the last 24 hours, "week" the last 7 days. Your own posts are excluded (handle read from xgorithm's voice profile). `reply_opportunities` returns recent (48h) community posts that are not ignored and have no reply queued, sending or sent; AI-filtered ('suggested') first, then velocity. Posts you already replied to (the reply ledger, below) are hidden too. If a reply draft already exists, `draftJobId`/`draftText` are included so you can `send_reply` it. Group names match ignoring case, spaces and punctuation ("buildinpublic" = "Build in public").

**Fresh by default.** With a `group`, `top_posts` and `reply_opportunities` first ask xgorithm to scrape that community live through your extension (`POST /api/scrape/live`, 20-90s; the extension opens the page), then rank the fresh posts merged with harvested ones (deduped by status id; harvested fields such as `draftJobId` are kept). `my_latest_posts` scrapes your own profile the same way, newest first. If the live scrape fails (extension offline, timeout, error) you get the harvested data with `stale: true` and a `reason`. `fresh: false` skips the scrape and reads the database only; without a group there is nothing to scrape, so the database is used. Posts found only live are not in the database yet, so they have no candidate id for `draft_reply`; use `reply` with the post URL instead.

Actions that never publish

| Tool | Example prompt |
|---|---|
| `harvest_communities {}` / `harvest_sources {}` | "Harvest the communities now" |
| `draft_reply {candidateId, tone?}` | "Draft a reply to #3" |
| `create_drafts {project?, posts:[{text, imagePath?}]}` | "Save these as drafts" |
| `generate_batch {project, days, perDay, startDate?}` | "Generate 5 days of posts for leadreplies" (returns drafts only) |
| `edit_draft {jobId, text}` | "Change that draft to ..." |
| `ignore_candidate {id}` | "Ignore #5" |
| `upsert_project {name, brief?, url?, waitlistUrl?, launchStatus?}` | "Update the PassiveRanker brief" |

Publishing (need `confirm: true`)

| Tool | Example prompt |
|---|---|
| `send_reply {jobId, confirm?}` | "Send that reply" |
| `schedule_posts {posts:[{text, at?, imagePath?, project?}], confirm?}` | "Schedule 5 posts this week" |
| `post_all_queued {confirm?, ids?, previewToken?}` | "Post all in queue" (preview returns `ids` and a `previewToken` (hash of id+text); confirm must pass both back, and a changed queue or edited text returns a fresh preview; sends one by one) |
| `send_now {jobId, confirm?}` | "Post that draft now" |
| `reschedule {jobId, at}` | "Move it to Friday 10:00" |
| `remove_from_queue {jobId}` | "Take it out of the queue" |

Acting like a user (all need `confirm: true`; without it they return a preview and make no mutating call)

| Tool | Example prompt |
|---|---|
| `post {text, images?, community?, at?, confirm?}` | "Post this on my X: ..." / "Post this in buildinpublic" / "Post this tomorrow 09:00" |
| `reply {tweetUrl, text, images?, confirm?}` | "Reply to this comment https://x.com/a/status/1: ..." |
| `quote {tweetUrl, text, at?, draft?, confirm?}` | "Quote that post with: ..." (`at` schedules it; `draft:true` leaves a suggestion in the dashboard, no confirm needed) |
| `sources {}` / `add_source {handle}` / `remove_source {handle, confirm?}` / `source_posts {handle, limit?, fresh?, refresh?}` | "Add @levelsio as a source", "What did @levelsio post lately?" (find posts to quote) |
| `settings {}` / `update_settings {patch, confirm?}` | "Set my post tone to ..." |
| `post_thread {parts, images?, community?, at?, confirm?}` | "Post this thread: ..." (2 to 25 parts, preview shows every numbered part) |
| `follow {handle, confirm?}` / `unfollow {handle, confirm?}` | "Follow @x" |
| `followers {}` | "How many followers do I have, and how fast am I growing?" Reads your live count from your profile through the extension, logs it in `data/store.json`, and reports the change since the last and the first reading. |

`post` goes to your wall now, into a community (`community` = label or id, matched ignoring case, spaces and punctuation, resolved from xgorithm settings), or is queued for `at`. A community post cannot also use `at`. Up to 4 images (png/jpg/gif/webp, 5 MB each) by path; for a thread they attach to the first part. Each text is guarded and limited to 280 characters (`longForm: true` allows more for `post`; thread parts, replies and quotes stay at 280). `tweetUrl` must be an x.com or twitter.com status URL. Confirming creates the job in xgorithm, verifies the stored draft matches the request (type, text, tweetUrl, thread texts; a mismatch is skipped via `/skip` and nothing is sent), then sends or queues it; if sending fails after the draft exists the error names the draft id so you can `send_now` it instead of duplicating. `follow` reports `following` and `changed` (false when you already were in that state). Sending needs the extension online.

Times are ISO (`2026-10-05T14:30:00Z`) or local `YYYY-MM-DD HH:mm`. When `at` is omitted, xgorithm picks the best-hour slot.

## Safety

- **Confirm flow.** `send_reply`, `schedule_posts`, `post_all_queued`, `send_now`, `post`, `reply`, `quote`, `post_thread`, `follow` and `unfollow` do nothing without `confirm: true`: no create, no upload, no send. They return a preview (exact texts, target tweet for replies, times, counts) ending with "call again with confirm:true". Tests assert zero mutating HTTP calls on the no-confirm path.
- `reschedule` (queued jobs only; drafts must go through `schedule_posts`) and `remove_from_queue` take no confirm: they only move or unschedule something already queued. `edit_draft` works on drafts only and runs the guard.
- The Claude child process gets a minimal environment (no `XGORITHM_*` credentials).
- **Content guard.** Every text that will be published is checked before any call: it must not look like a test (regex copied from xgorithm's `content-guard.js`) and must be 280 characters or fewer unless `longForm: true`. One bad text blocks the whole batch. `post_all_queued` checks every queued item first.
- The web page uses the same core: "Schedule selected" first fetches the preview, shows it in a dialog, and only sends `confirm: true` when you press "Confirm and schedule".
- The web server binds 127.0.0.1 only, rejects foreign `Host` headers and cross-origin writes.
- Generation runs the Claude CLI isolated (no tools, settings, MCP or session files, empty temp cwd, prompt on stdin). It refuses when a project's brief is empty and tells the model never to claim users, revenue, a launch or results for pre-launch products.

## Web page

- **Calendar**: month grid and week list of scheduled and sent posts, coloured by project.
- **Schedule**: queued items with reschedule and remove.
- **Generate**: per project, start date, days, posts per day. Edit drafts, attach an image, pick times, then schedule (with confirmation).
- **Graphs** (inline SVG): posts per day (30 days), per project, engagement per sent post, best hours (from `/api/stats` hourly).
- **Projects**: name, brief, url, waitlist url, launch status. Seeded from the leadreplies and PassiveRanker READMEs plus x-mcp itself, all `pre-launch`. Set real launch statuses and urls yourself.

Local state lives in `data/store.json` (gitignored): projects and the job-to-project map for posts created through x-mcp.

## Tests

```bash
npm test
```

Uses `node --test` with a fake xgorithm HTTP server and a fake `claude` binary (`X_MCP_CLAUDE_BIN`); no network and never the real xgorithm.

**Reply ledger.** Every reply sent through `reply`, `send_reply` or `send_now` is saved in `data/store.json` (`replies`: tweetId, tweetUrl, text, jobId, at). Before replying, x-mcp checks that ledger plus xgorithm's queued/sending/done reply jobs and refuses a second reply to the same post (matched by status id, so `twitter.com/...?s=20` = `x.com/...`); nothing is sent. Replying to a different comment in the same thread is allowed (own status id). `allowRepeat: true` overrides on purpose. `my_replies` lists the history.

## Try it on Glama

[x-mcp on Glama](https://glama.ai/mcp/servers/CancelYourSaas/x-mcp) lists every tool this server exposes with its quality score, and you can test it online in the [MCP Inspector](https://glama.ai/mcp/inspector) before installing.
