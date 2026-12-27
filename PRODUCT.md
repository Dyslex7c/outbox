# Product Notes (Outbox)

## What Riya's real problem is

Riya's problem is not "send HTTP requests with retries." It is waking up after a 20-minute outage and not being able to answer three questions quickly:

* Which events arrived while her server was down, and did any get dropped?
* How many customers are actually affected right now?
* Is her server healthy again, and how can she get those events back without hammering it?

The main thing she needs on a bad morning is to see which recipient broke, understand the customer blast radius, verify it is back up, and drain the backlog safely in one action.

## How people solve this today (and what I do differently)

* **Provider dashboards (Stripe, Shopify, GitHub):** Each retries on its own schedule, hides or truncates payload history differently, and forces separate replays inside each dashboard.
* **Svix / Hookdeck:** Strong products, but built with broader SaaS/enterprise features (teams, RBAC, transforms, SDKs, billing) that add setup overhead for a 3-engineer shop.
* **Ad-hoc queues or DIY retry scripts:** Easy to start, easy to lose events during deploys or crashes, and rarely group failures into customer-facing incidents.

Outbox keeps v1 minimal (ingest, durable queue, outage recovery, and a built-in simulator) and puts outage impact and safe recovery right on the first screen instead of inside a raw log table.

## What I added that wasn't asked for (and what I rejected)

**Added:** Automatic outage incident grouping with distinct customer counts and one-click **Check & re-deliver**.
* After 3 consecutive failures for a recipient, Outbox opens one outage row that links the failed and held deliveries (ignoring brief blips).
* Overview shows duration, webhooks involved, distinct customers impacted (plus an unattributed count when no customer ID exists), and held/retrying counts.
* **Check & re-deliver** sends one signed POST (`outbox.ping`) probe first. If the recipient is still down, nothing flushes. Once it returns `2xx`, Outbox resolves the outage and turns on sequential `recovery_mode` (concurrency 1) so held events drain one at a time.

**Rejected for v1:**
* Billing, teams, roles, and a marketing site (out of scope).
* Kafka, RabbitMQ, or Redis (Postgres handles durable commits and leasing cleanly at this scale).
* Payload transformation DSLs or visual workflow builders.
* A mandatory login wall on the live demo (optional `OUTBOX_ADMIN_PASSWORD` is supported if needed).
* Storing unredacted `Authorization` / `Cookie` headers or trusting raw external URLs (redacted at ingest, SSRF guard on outbound delivery).

## Look and feel (and what changed from v1)

I aimed for a calm, flat, editorial operations tool: warm off-white canvas, cream surfaces, thin hairline borders, zero drop shadows or purple gradients, no emojis as icons, and IBM Plex Sans paired with IBM Plex Mono (`tabular-nums`) for IDs, statuses, latencies, headers, and JSON.

Fixes made after checking early versions on desktop (`1280x800`), phone (`390x844`), and live Railway:
* Fixed a CSS cascade bug that rendered both desktop tables and mobile cards on desktop (`.mobile-only.mobile-list`).
* Preserved active status tints on hover for Healthy / 500 / 429 / Slow 5s toggles and added `aria-pressed`.
* Stacked mobile request header key/value rows cleanly so long names do not wrap mid-word at `390px`.
* Added `Escape` to dismiss bulk replay confirmation, arrow/Home/End nav on `Pretty | Raw | Wrap` tabs, and removed a nested `<button>`.
* Showed `draining` instead of `healthy` during `recovery_mode`, and updated bulk replay (`fdb8b6f`) to drain sequentially when 2+ rows are replayed for the same endpoint.
* Switched timestamps to deterministic UTC (`08a504b`) to fix React SSR hydration error `#418` between Railway (UTC) and local browsers (IST).
* Applied the Swiss-editorial polish (`0ad2b7c`, `82d92e3`): summary strip (`100.0%` + health bar), inline SVG icons (`Icons.tsx`), single-row mobile header/tabs, equal-height simulator forms, and per-recipient P95 latency.

## What I'd build next (and how I'd know it worked)

* Scheduled payload pruning (null out `raw_body` on old delivered events while keeping metadata and attempts).
* Real alerts (Slack / email webhook with quiet hours and deduping).
* DNS-pinned outbound fetch (`undici` dispatcher) to close the TOCTOU DNS-rebinding window.
* Per-attempt response header capture (currently status, latency, error, and first 2 KB of body).

I'd know it worked if Riya's outage recovery drops from hours of log-digging to minutes, zero accepted webhooks go unrecorded during outages or deploys, and her team stops checking three separate provider dashboards after every incident.
