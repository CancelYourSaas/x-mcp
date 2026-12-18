# x-mcp

[![x-mcp MCP server](https://glama.ai/mcp/servers/CancelYourSaas/x-mcp/badges/score.svg)](https://glama.ai/mcp/servers/CancelYourSaas/x-mcp)

[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-cancelyoursaas-x-mcp-443c2512/badge.svg)](https://www.tensorblock.co/mcp/servers/github-cancelyoursaas-x-mcp-443c2512)

Claude for X: an MCP server, a local web page, and a Chrome extension that does the X actions in your own logged-in browser. x-mcp keeps its own drafts, queue, calendar, stats, settings and scraped posts; nothing else needs to run.

## Install

```bash
claude mcp add x -- npx -y @cancelyoursaas/x-mcp
```

Node 20 or newer. The server starts over stdio when Claude Code launches it, and opens the local bridge the Chrome extension connects to.

## Extension

The extension does the X actions in your own logged-in browser. It is shipped inside the package.

```bash
npx -y @cancelyoursaas/x-mcp extension-path   # prints the folder to load
```

Chrome (or Comet) → `chrome://extensions` → Developer mode → Load unpacked → pick the folder that command prints. On WSL it prints the `\\wsl.localhost\...` form that Windows Chrome needs.

One time only: the browser keeps it across restarts. The extension connects to `ws://127.0.0.1:3961` (opened by the MCP server). The toolbar icon shows a green X while connected and a red X when offline (click it to reconnect). Stay logged in on x.com. `x_status` shows your handle, the connection, the queue and harvests. The npx cache can be cleared or move on upgrades; for a stable folder install it once with `npm i -g @cancelyoursaas/x-mcp` and load the path `x-mcp extension-path` prints. After an upgrade, run `reload_extension` (or reload it in `chrome://extensions`).

## Web UI (optional)

```bash
npx -y -p @cancelyoursaas/x-mcp x-mcp-web    # http://127.0.0.1:3960
```

## Settings

Optional environment variables (or a `.env` file in the data folder): `X_MCP_DATA_DIR` (where state is kept), `X_MCP_PORT` (web UI, default 3960), `X_MCP_CACHE_TTL_MINUTES` (how long a scrape is reused, default 1440 = one day), `X_MCP_MODEL` / `X_MCP_CLAUDE_BIN` (drafting with the Claude CLI). `X_MCP_BACKEND=dashboard` switches to an external dashboard server (`X_MCP_DASHBOARD_URL`, `X_MCP_DASHBOARD_EMAIL`, `X_MCP_DASHBOARD_PASSWORD`); most people never need it. Pass them to Claude Code with `claude mcp add x -e X_MCP_DATA_DIR=/some/folder -- npx -y @cancelyoursaas/x-mcp`.

Your own writing rules go in `<data folder>/rules.md`; it replaces the generic rules shipped in the package and is read fresh on every call.

**Per-author limit.** `maxRepliesPerAuthorPerDay` (default 2, `0` = off, change it with `update_settings`) is a soft limit on replies to the same author per calendar day, counting sent and queued ones. Past it, `reply`, `send_reply`, `send_now` and `schedule_replies` refuse with a clear error, `reply_opportunities` stops offering that author, and `allowRepeat: true` overrides it for one reply. It stops one busy account from collecting a pile of replies from you, which reads as spam.

**Scheduler.** While an x-mcp process owns the extension socket (an MCP session or `npm start`), it checks every 30 s and sends queued posts that are due (setting `enabled`), and runs the daily community/source harvests when they are switched on. Nothing is sent while x-mcp is not running; due posts go out when it starts again. Without a time, a post gets the next free slot: `postsPerDay` spread evenly over `postWindowStart`-`postWindowEnd`. With `trendPostsPerDay` (1-3, default 0 = off) it also writes that many original posts once a day (after `postWindowStart`), borrowing the format of what went viral in your harvested posts (or a short motivational line), and queues them. **They are published without review**; check `queue` to edit or remove them.

## MCP tools

Read

| Tool | Example prompt |
|---|---|
| `top_posts {period, group?, limit, fresh?, refresh?}` | "Top 10 posts in buildinpublic right now" |
| `reply_opportunities {topic?, group?, limit}` | "Reply opportunities about pricing in buildinpublic" |
| `search_posts {query, group?, days?}` | "Find posts about churn I've seen this month" |
| `my_latest_posts {limit}` / `my_replies {}` | "My latest posts" / "What did I already reply to?" |
| `my_following {handle?, search?, refresh?}` | "Who do I follow?" / "Does @alice follow @bob?" |
| `my_communities {refresh?, track?}` | "Which communities am I in? Track them all" |
| `followers {}` | "How many followers do I have, and how fast am I growing?" |
| `queue {}` / `calendar {from, to}` / `stats {days}` | "What is scheduled next week?" |
| `communities {}` / `sources {}` / `source_posts {handle}` / `settings {}` / `projects {}` | |
| `x_status {}` / `harvest_status {}` / `cache_stats {}` / `writing_rules {kind}` | |

**Groups and the cache.** With a `group`, `top_posts` and `reply_opportunities` scrape it live through the extension and store the posts locally: a tracked community (`add_community`, `my_communities track:true`) by its community page, any other name as a live hashtag search (`buildinpublic` → `#buildinpublic`). A scrape is reused for a day (`X_MCP_CACHE_TTL_MINUTES`); `refresh: true` rescrapes, `fresh: false` reads the local store only. Your following list and community memberships are cached the same way. Ranking is engagement velocity `(likes + 2*replies + 3*reposts) / hours since posted`; your own posts are excluded.

Never publishes

| Tool | Example prompt |
|---|---|
| `draft_reply {candidateId, tone?}` | "Draft a reply to #3" (written by the Claude CLI in your tone) |
| `create_drafts` / `generate_batch` / `edit_draft` / `ignore_candidate` / `upsert_project` | "Generate 5 days of posts for my-project" |
| `add_community` / `remove_community` / `discover_communities {category?}` | "Find Business communities" |
| `add_source` / `remove_source` / `update_settings {patch}` | "Set my reply tone to ...", "Post 3 times a day between 09:00 and 18:00" |
| `harvest_communities` / `harvest_sources` / `clear_cache` | "Harvest the communities now" |

Publishing and acting as you (all need `confirm: true`; without it they return a preview and do nothing)

| Tool | Example prompt |
|---|---|
| `post {text, images?, community?, at?}` | "Post this now" / "Post this tomorrow 09:00" |
| `schedule_replies {replies, everyMinutes?, startAt?}` | "Reply to these 10, five minutes apart" (keeps sending after the chat closes if `npm start` is running) |
| `post_thread {parts, images?, at?}` | "Post this thread: ..." (each part replies to the one before) |
| `reply {tweetUrl, text, images?}` / `quote {tweetUrl, text, at?, draft?}` | "Reply to https://x.com/a/status/1: ..." |
| `repost {tweetUrl, undo?}` / `like {tweetUrl, undo?}` | "Repost that", "Unlike that" |
| `follow {handle}` / `unfollow {handle}` / `join_community {community}` | "Follow @x", "Join this community" |
| `schedule_posts` / `send_reply` / `send_now` / `post_all_queued` / `reschedule` / `remove_from_queue` | "Schedule these 5 posts this week" |
| `delete_post` / `update_bio` / `update_avatar` | |

Media: up to 4 png/jpg/gif/webp images (5 MB each) or one mp4/mov/webm video (15 MB). Times are ISO or local `YYYY-MM-DD HH:mm`.

## Safety

- **Confirm flow.** Every action that publishes or changes your account returns a preview without `confirm: true` and makes no call.
- **Content guard.** Texts that look like a test are refused, and 280 characters is the limit unless `longForm: true`. One bad text blocks the whole batch.
- **No double posts.** The extension checks that the composer holds exactly the requested text before clicking Post. If a click went out but X did not confirm it, the job is marked `unconfirmed` and is not resent automatically: check your profile, then `remove_from_queue` it (it becomes a draft) to send it again on purpose.
- **Reply ledger.** A second reply to the same post is refused unless `allowRepeat: true`; `my_replies` lists them.
- **Only this extension may drive the bridge.** The manifest's public `key` pins the extension id (`plcgcjiafdgfmbeggmjfhdcanjbkpbbd`), and the bridge on port 3961 accepts only that origin plus local processes. Web pages and other browser extensions are refused (the browser stamps their Origin; they cannot fake it). If an older copy without the key is loaded, `x_status` names its id: remove it in chrome://extensions and Load unpacked again.
- The web server binds 127.0.0.1 only and rejects cross-origin writes. Drafting runs the Claude CLI with no tools, settings or MCP.

## Data

All state is kept outside the package, in `~/.x-mcp` by default (set `X_MCP_DATA_DIR` to change it), so upgrading or clearing the npx cache never touches it. Per X account in `accounts/<X user id>/`: `local.json` (settings, jobs, scraped posts, communities, following lists), `store.json` (projects, reply ledger, follower log), `cache.json` (scrape snapshots). `media/` holds uploaded media, and `current-account` names the active account. The extension reports the logged-in account, so switching X accounts switches the data. A fresh install starts empty: no accounts, no projects, no sources. Nothing is sent anywhere except to X through your own browser (and to the Claude CLI when you ask for a draft).

## X's new layout

In December 2026 X started serving a redesigned page with no `data-testid` attributes. The extension detects it and uses separate code paths:

- Verified live on 2026-12-01: scraping (search, profiles, communities), following lists, community discovery, follower counts, post, like/unlike, repost/undo, follow/unfollow, delete.
- Built against the real markup but not yet run live: reply (`/compose/post?in_reply_to=<id>`), quote (the repost menu's Quote), image and video attachments, threads.
- Not supported yet on the new layout: posting into a community (it fails with a clear error; nothing is sent).

X ignores scripted clicks on some new buttons and flips a button before its request lands. Like and repost therefore use real mouse clicks through the debugger, and every toggle keeps the tab open a few seconds after it flips. If a post is clicked but X shows no link and it cannot be found on your profile, the job is marked `unconfirmed` and is never resent automatically.

## Tests

```bash
npm test
```

`node --test` with a fake extension, a fake dashboard server and a fake `claude` binary; no network.

## Install as a Claude plugin

The `plugin/` folder is a Claude plugin bundle (`plugin/.claude-plugin/plugin.json` and `plugin/.mcp.json`). Installing it registers this server as `x`, started with `npx -y @cancelyoursaas/x-mcp@0.1.12`. The version is pinned to the release the plugin was published with. It needs Node 20+ and the Chrome extension (see Extension). Load the extension separately; the plugin cannot install it.

The plugin folder is not part of the npm package and adds no hooks, commands or settings of its own.

What it runs and contacts. The plugin runs the npm package above. The server listens on `127.0.0.1:3961` for the Chrome extension, which accepts only that extension; every read and write on X happens in your own logged-in browser through the extension, and the server itself never calls X. Posting, replying, liking, following and deleting tools return a preview unless `confirm: true` is passed, and while the MCP process runs, queued posts that are due are sent on a 30-second check (set `enabled` off in settings to stop it). Drafting runs your local `claude` CLI without tools and forwards your `ANTHROPIC*` and `CLAUDE*` environment variables to it. State is kept in `~/.x-mcp`. The extension requests the debugger, cookies, tabs, scripting, storage and alarms permissions on x.com and twitter.com; it reads only the `twid` cookie, to learn your X user id. The server has no telemetry.

## Try it on Glama

[x-mcp on Glama](https://glama.ai/mcp/servers/CancelYourSaas/x-mcp) lists every tool this server exposes with its quality score, and you can test it online in the [MCP Inspector](https://glama.ai/mcp/inspector) before installing.

## License

[MIT](LICENSE). Free to use, change and share.
