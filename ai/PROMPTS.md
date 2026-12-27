# Prompts & AI Workflow Notes

*(Facts and quotes pulled verbatim from `ai/sessions/01-main-outbox-build.md`. Tweak any commentary into your own phrasing and fill in the Paxel line before submitting.)*

## Tools & Models Used

- **Coding harness:** Antigravity
- **Main build model:** `gemini-helium-xhigh` (150 steps in `01-main-outbox-build.jsonl`)
- **Browser verification subagents:** `gemini-4-hydrogen-tiered-high` (78 steps across 5 verification runs in `ai/sessions/subagents/`)
- **Hosting / DB:** Railway (`outbox-web` + `outbox-worker`), Render Free PostgreSQL 17 (Singapore)

## 1. The prompt that shaped the product or architecture most

**Turn 1** (`2026-12-25T09:18:12Z`, trimmed excerpt; full text in `ai/sessions/01-main-outbox-build.md`):

> I'm creating a webhook reliability tool called Outbox for a 3-person e-commerce startup. They currently miss webhooks from Stripe, Shopify, GitHub, etc. whenever their app server is down. Before I write any code, please help me design the system, database schema, and user interface.
>
> Requirements:
> - Accept webhooks and never lose them once accepted
> - Automatically re-deliver webhooks after brief outages with exponential backoff and jitter
> - Detect outages (when one or more webhooks fail to deliver), show outage duration, number of webhooks involved, and number of distinct customers impacted, and give a single click to check if the recipient is up again and re-deliver all held-back webhooks
> ...

Followed immediately by **Turn 2** (`2026-12-25T09:23:29Z`):

> Use Next.js (App Router, TypeScript) for both frontend and all HTTP backend routes (/in/:source, /api/*, /sim/receiver/:endpointId), plus one small standalone worker.ts script in the same repo (npm run worker) sharing the same db/ and lib/ code for the delivery retry loop.

Asking for the full design before writing code locked in the core tradeoffs early: PostgreSQL as the sole durable store with `FOR UPDATE SKIP LOCKED` and `lease_token` fencing, committing before `202 Accepted`, and keeping `src/db/` and `src/lib/` free of `next/*` imports so `worker.ts` could run as its own process in one repo.

## 2. A time the AI was wrong, how I noticed, and what I did

**Turn 7** (`2026-12-25T11:56:11Z`):

> Can you fix this bug after confirming its existence? `replayDeliveriesBySelection` in src/lib/queries.ts sets next_attempt_at = now() for all matched rows instead of staggering bulk replays, which will slam a recovering server. Stagger them (reuse the same pacing as outage recovery) and add a test for it. Then commit and push

During Phase 2 review, I noticed bulk replays bypassed the sequential draining we had designed for outage recovery and dumped every selected row at `now()`. Asking the model to confirm the bug, reuse `recovery_mode` pacing, and add a regression test fixed it in commit `fdb8b6f`.

A second real miss showed up only after deploying to Railway (**Turn 10**, `2026-12-25T14:21:22Z`):

> I opened the live Railway deployment in a browser and saw React hydration warning #418 on /, /events and /simulator. Since Railway's server-side rendering uses UTC time, but the browser uses the visitor's local time, formatShortTime() (src/components/format.ts), which calls toLocaleTimeString, will differ between server and client at hydration time. Also, OverviewClient initializes nowMs to Date.now().

Local testing didn't catch it because SSR and browser were both in IST; opening the live UTC server caught it right away, and commit `08a504b` switched timestamps to deterministic UTC formatting and zeroed `nowMs` before mount.

## 3. A prompt that was too vague (and how I narrowed it)

**Turn 11** (`2026-12-25T14:40:53Z`):

> The UI looks too simple and not beautiful or good enough so please focus on that.

That prompt gave the model almost no concrete criteria, so after inspecting the result myself at both desktop and `390px` phone widths, I followed up with concrete, verifiable nits in **Turn 13** (`2026-12-25T15:58:25Z`):

> Can you do a final polish pass to address a handful of nits I noticed on desktop and 390px-wide phone:
> - On 390px-wide phone, the top header navigation is cramped against the right edge of the screen (in Simulator, it's almost off the edge). Reduce some of the spacing/padding.
> - On /events at 390px wide, the Leased status tab is cut off partway through a word and there's no indication you can scroll (add a fade effect or reduce the tab padding), and the Window filter takes up only half the available space on its row (have it take up the full width on phone).
> - On /simulator on desktop, force the three Simulated Recipients cards to be the same height, and force the two Create Subscriber and Create Event Source cards to be the same height.
> - Change "1 events" to "1 event" on /simulator, and add the Live 3s + Refresh control to /simulator (as on / and /events).
> - On /, get rid of the redundant duration in the Active Outages card (there's an "open 05:17" string and also a DURATION box), make the P95 less confusing when nothing has been delivered (Orders reports 63ms, but Last 2xx is ", "), and make the event links in Recent Deliveries more obviously link-like.

That concrete checklist produced much cleaner results (committed in `82d92e3`) than asking vaguely to make it "beautiful."

## 4. A decision I made against the AI's suggestion

**Turn 3** (`2026-12-25T09:27:28Z`):

> LGTM. Let's call the folder outbox and not missing-events.
>
> A few things to think about before implementing:
> - Make OUTBOX_ADMIN_PASSWORD optional and turn it off for the demo site (which will use made-up data) so visitors can immediately start using the site without having to log in. Continue to prevent SSRF attacks and hide Authorization and Cookie headers, though.
> - Provide a one-time "seed" script that creates a Stripe, Shopify, and GitHub event source, as well as three fake recipients (an "Orders" application, an "Analytics" background job, and a "Warehouse" synchronization process) and subscribes each of them to all events.
> - Define an "outage" as three or more failed attempts in a row to deliver an event to a particular recipient (we don't want to declare an outage based on a single failure). An outage ends when we successfully deliver an event (HTTP 2xx response). The "Check & re-deliver" action should first send a single POST request to the recipient (with a signature header) and, if that succeeds, re-deliver events one at a time (not all at once!).

The initial plan leaned toward keeping an admin login gate enabled and opening outages eagerly. I kept `OUTBOX_ADMIN_PASSWORD` optional and disabled on the public synthetic demo so reviewers can test without friction, while keeping header redaction and SSRF checks strict. I also required 3 consecutive failures before opening an outage and sequential concurrency-1 draining on `Check & re-deliver`.

## 5. Rules files, skills, or agent setup used

- No custom repo-level rules file (`AGENTS.md`/`CLAUDE.md`) or custom skills were used inside `outbox`.
- Used Antigravity's built-in **browser subagent** to inspect all 4 routes at both `1280x800` desktop and `390x844` phone width (logs saved in `ai/sessions/subagents/`), which caught the duplicate mobile-cards CSS cascade bug, hover tint overrides, and mobile header wrapping.
- Kept a separate deployment/ops side chat out of `ai/sessions/` because it held unrelated work and CLI stdout with credentials; only the build session and its 5 browser subagents are exported here.
- Ran a secret/PII grep scan before committing code and again after exporting `ai/sessions/`.

## 6. One thing in Paxel's report that I disagree with

Paxel's report (public link: https://paxel.ycombinator.com/results/2wplqlva, saved to `ai/paxel-report.pdf`) says **"technical catches in 0 of 2"** with positive outcomes, and lists **5 hours** total. I think both are undercounted because Paxel ran with `0 projects with git data` / `no_repo` (`.git` sits inside `outbox/`, while the Antigravity session was opened in the parent folder `missing-events/`). Both technical catches I flagged actually shipped and were verified: catching the `replayDeliveriesBySelection` bulk-replay burst bug (`fdb8b6f` + regression test) and catching React SSR hydration error `#418` on live Railway (`08a504b`). Total time across planning, deployment, manual browser QA, docs, and the demo video was closer to `~9 hours`, whereas Paxel only counts active agent transcript time.

*(Note: Paxel's current report UI omits the older 5 numeric dimension scores and shows Habit Stats, Narrative, Decision Patterns, Strengths, Growth Areas, and Archetypes instead.)*
