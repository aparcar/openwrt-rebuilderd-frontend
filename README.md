# rebuilderd-frontend

Status page for an OpenWrt [rebuilderd](https://github.com/kpcyrd/rebuilderd)
instance: verification rebuilds of OpenWrt targets, built from source, and
everything they produce — firmware images, packages and kmods.
Plain HTML, CSS and JavaScript — no build step, no dependencies.

The page never queries the daemon. `snapshot.py` runs hourly from cron, fetches
everything once and writes it out as static JSON, which is all the page reads.
Visitors therefore put no load on the daemon's database; only the per-row log,
diffoscope and attestation links reach it, one request per click. The header
says when the snapshot was taken, and turns yellow once it is more than two
hours old.

Based on [rebuilderd-website](https://gitlab.archlinux.org/archlinux/rebuilderd-website).

## What it shows

Each release rebuilderd syncs is shown on its own: SNAPSHOT (the main branch)
and the snapshots of the latest release branch (rebuilderd release
`openwrt-25.12`, published and shown as `25.12-SNAPSHOT`). A **release**
switch in the toolbar picks one; overview, tree and chart then cover that
release only. The page lists whatever releases the snapshot has, SNAPSHOT
first and then release branches newest first, so syncing another release
needs no change here. The build-queue box is the exception: the daemon's
dashboard has no per-release scope, so it counts all releases together.

One tab per kind of artifact: **Firmware images**, **Packages** and **Kmods**.
Each shows:

- **Overview**: reproducibility of the tab's artifacts and the build queue.
- **Results tree**: release → target → status (bad, fail, unknown, good), one
  row per artifact with its latest verdict and links to the build log,
  diffoscope output and in-toto attestation. Each target shows when rebuilderd
  last rebuilt it ("rebuilt 2026-10-09 10:03"; hover for start and finish).
  That is the rebuild's date, not when the upstream buildbots built it. A
  target whose published snapshot isn't rebuilt yet is marked pending
  ("r37310-6ca4da2c70 pending") and shows the verdicts of its last rebuilt
  snapshot instead (see *Pending snapshots* below). Sortable
  by name or last result, searchable, filterable by status, and a local rebuild
  command per target.
- **Results over time**: a daily stacked chart of good/bad/fail/unknown counts,
  drawn from the stats files `snapshot.py` keeps.

The tab, release, sort, search and status filter live in the query string, so
any view can be bookmarked — `?view=kmods&release=openwrt-25.12&status=bad,fail`
is the failures of the 25.12 kmods tab. The default release (SNAPSHOT) is left
out of the URL.

The **show** toggles pick which verdicts the tree lists; all four start on, and
the last one on can't be switched off. They only filter what is displayed: the
overview boxes and the charts always cover everything in the tab. A target
whose rows are all filtered away drops out of the tree.

Kmods are ~93% of all artifacts, so that tab works differently. It lists the
targets with their build status, loads a target's kmods only when you open it,
and its overview counts target builds instead of kmods. Search and the status
filter there cover target names and the targets already opened; an unopened
target stays listed either way, since its rows might match once loaded.

## Files

| File | Purpose |
|---|---|
| `index.html`, `app.js`, `style.css`, `bg.jpg` | the page |
| `snapshot.py` | hourly job writing the data the page reads, and the chart history |
| `serve.py` | development server with an API proxy |
| `mcp_server.py` | MCP server so AI agents can query the results and find issues |
| `Caddyfile` | server config |

## Running

First take a snapshot. It writes `data/` and the `stats-*.json` files into the
directory the page is served from:

```sh
./snapshot.py                                                     # daemon on 127.0.0.1:8484
./snapshot.py --api https://rebuilder-01.infra.openwrt.org
./snapshot.py --output-dir /srv                                   # where Caddy serves from
```

Options: `--api` (default `http://127.0.0.1:8484`) and `--output-dir` (default:
the script's own directory). Python 3, no dependencies. Then serve the
directory; for development `serve.py` does that on http://127.0.0.1:8882 and
proxies `/api/*` to a daemon for the per-row links:

```sh
./serve.py                                                    # daemon on 127.0.0.1:8484
./serve.py --upstream https://rebuilder-01.infra.openwrt.org  # a remote daemon
./serve.py --port 9000
```

### In production

Run the snapshot hourly, next to the daemon:

```cron
7 * * * *  /path/to/snapshot.py --output-dir /srv
```

The `Caddyfile` serves the directory and proxies only the per-row links to the
daemon: `/api/v1/builds/<id>/log`, `…/artifacts/<id>/diffoscope`,
`…/artifacts/<id>/attestation` and `/api/v1/meta/public-keys`. Everything else
under `/api/` gets a 403, so nobody can run the expensive listings against the
daemon through it. It works as is with `caddy run`, which serves
http://localhost:8882 against a daemon on `127.0.0.1:8484`. Override it through
the environment:

| Variable | Default | Meaning |
|---|---|---|
| `SITE_ADDRESS` | `http://localhost:8882` | address to listen on |
| `REBUILDERD_UPSTREAM` | `127.0.0.1:8484` | rebuilderd daemon |
| `SITE_ROOT` | `.` | directory holding the page and the snapshot |

To point the links at a daemon on another origin instead, set
`window.REBUILDERD_API` before `app.js` loads.

## The snapshot

Each run writes, under `--output-dir`:

| File | Contents |
|---|---|
| `data/meta.json` | when the snapshot was taken, the daemon's dashboard (build queue), the releases in order and each one's stats files |
| `data/sources.json` | one job per target and release; pending ones flagged |
| `data/builds.json` | start and finish time of every build the rows point at |
| `data/firmware.json`, `data/packages.json` | every target's artifacts of that kind |
| `data/kmods/<release>/<target>.json` | one target's kmods, loaded when it is opened |
| `stats-<kind>.json`, `stats-<kind>-<release>.json` | daily history for the charts |

Notes:

- It fetches everything before writing anything, so a daemon failure halfway
  leaves the previous snapshot whole. Files are written atomically and
  world-readable, `meta.json` last; per-target files of targets that are gone
  are removed.
- A run still going when the next starts makes that one skip itself, so a slow
  daemon never gets two full fetches at once.
- Rows keep only the fields the page uses, which about halves the files.
- The page fetches the files with `cache: 'no-cache'`, so browsers revalidate
  (ETag) and a new snapshot shows on the next visit.
- Counting kmods means paging through all of them, about 110k rows for
  SNAPSHOT. Once an hour next to the daemon that is fine, and it's exactly what
  the page no longer does per visit.

### Charts over time

There is a series per kind and release, for every release the daemon has
jobs for:

| Release | Files |
|---|---|
| `SNAPSHOT` | `stats-firmware.json`, `stats-packages.json`, `stats-kmods.json` |
| any other, e.g. `openwrt-25.12` | `stats-firmware-openwrt-25.12.json`, … |

SNAPSHOT keeps the names it always had, so its history carries on. A release
added to the sync starts charting with its first snapshot; one dropped from it
stops being recorded, and its file stays. `meta.json` names each release's
files, which is how the page finds them. Entries are tagged with their release
and a chart draws only its own.

- One entry per UTC day. Every run replaces today's, so a day's point is the
  last snapshot taken that day.
- A series with no rows is skipped rather than recorded as zero, and the script
  exits 1 so cron reports it. So does a snapshot with no jobs at all.
- The stats files and `data/` are server data and are gitignored. `data/` is
  rebuilt every hour, but the chart history lives only in the stats files —
  back them up if it matters, because a daemon database reset doesn't touch
  them, but losing the files loses the history.
- The page hides a chart whose file is missing. That's the normal state until
  the first snapshot.

## For AI agents (MCP)

`mcp_server.py` is an [MCP](https://modelcontextprotocol.io) server over stdio,
so an agent (Claude Code, or any MCP client) can look for reproducibility
problems by itself. It reads the same snapshot as the page, from a directory or
from the published site, so asking questions puts no load on the daemon.
Python 3, no dependencies.

```sh
claude mcp add openwrt-rebuilder -- /path/to/mcp_server.py --source https://<site>
./mcp_server.py --source /srv            # a snapshot directory instead
```

| Tool | What it gives |
|---|---|
| `overview` | snapshot time and staleness, build queue, and per release: pending targets, counts and reproducible % per kind |
| `list_targets` | targets with build status, rebuild time and pending state; optional per-kind counts |
| `find_issues` | BAD/FAIL artifacts (any statuses on request), totals per target, links; paged |
| `target_details` | one target's counts and its BAD/FAIL artifacts |
| `trends` | one release's daily counts from the stats files (default SNAPSHOT), last day-over-day change, regression flag |
| `get_build_log` | the end of a rebuild's log, to see why it failed |
| `get_diffoscope` | how a BAD artifact differs from the published one |

The last two are the only ones that reach the daemon, one request per call,
via the same per-row links the Caddyfile lets through (`--api` overrides where
they go; for a directory source it defaults to `http://127.0.0.1:8484`). Their
output is truncated to `max_chars`.

## The API it uses

`snapshot.py` makes these requests; the page only follows the last three, as
links. Everything is under `/api/v1` on the rebuilderd daemon. Responses are
`{ "total": n, "records": [...] }`; paging is a cursor, `limit` plus
`after=<last id>`, followed until there are `total` records.

| Request | Used for |
|---|---|
| `GET /dashboard?distribution=openwrt` | the build-queue box (`meta.json`) |
| `GET /packages/source?distribution=openwrt&seen_only=true` | the target list and each target's build status (`sources.json`) |
| `GET /packages/binary?distribution=openwrt&component=<kind>&seen_only=true` | every artifact of a kind; kmods are split per target |
| `GET /packages/source?distribution=openwrt&name=<target>&release=<r>` | the older versions of a pending target, to find its last rebuilt one |
| `GET /builds/<id>/artifacts` | that rebuild's verdicts by artifact name |
| `GET /builds?distribution=openwrt&after=<oldest wanted build id − 1>` | each target's rebuild date (`builds.json`) |
| `GET /builds/<id>/log` | the per-row build log link |
| `GET /builds/<id>/artifacts/<artifact_id>/diffoscope` | the per-row diff link, when `diffoscope_log_id` is set |
| `GET /builds/<id>/artifacts/<artifact_id>/attestation` | the per-row attestation link, when `attestation_log_id` is set |

`name` is a target, so its `/` must be URL-encoded (`x86%2F64`); `urlencode`
does that.

Fields this page relies on: `name`, `version`, `release`, `component`,
`architecture`, `url`, `status`, `build_id`, `artifact_id`,
`diffoscope_log_id`, `attestation_log_id` and `id` (the paging cursor).
Artifact `status` is `GOOD`, `BAD` or `null`.

`GET /meta/distributions/openwrt/releases` and `…/releases/<release>/architectures`
list releases and targets. The page doesn't use them: releases and targets both
fall out of the rows it already fetches.

## Things to know

- **Data model.** Everything is in the rebuilderd distribution `openwrt`. There
  is one job (source package) per target and release. Its single build produces
  all of the target's artifacts, so they share one build and one build log.
  Each artifact's `architecture` is its target (`x86/64`) and its `component`
  is its kind (`firmware`, `packages` or `kmods`). The snapshot filters on
  `component` server-side, which also keeps out rows still in the old
  layout (target in `component`) until a re-sync relabels them. The
  build-queue numbers come from the daemon's dashboard, which covers the whole
  distribution.
- **`seen_only`.** The snapshot asks the daemon for `seen_only` rows, so each artifact appears once, at its published version.
  The flag is only as good as the last sync. Unseen rows simply don't appear, so
  if artifacts you expect are missing, check that first.
- **Latest result only.** There's no rebuild history: `/api/v1/builds` holds
  every rebuild ever recorded, which on a large database is tens of MB.
  Artifacts and jobs carry just a `build_id`, and the date is on the build
  record (`started_at`, `built_at`), so the snapshot asks for builds from just
  below the oldest one it needs (the `after` cursor). That's roughly one build
  per target since then, not the whole history. The daemon sends these times
  without a timezone, and the page shows them as sent.
- **Status.** Where a row has no artifact status of its own, a rebuild that ran
  counts as *fail* and one that hasn't run yet as *unknown*. The page and
  `snapshot.py` apply the same rule, so the chart and the tree agree.
- **Pending snapshots.** Upstream publishes a new snapshot of each target
  several times a day, more often than the workers can rebuild them, so the
  published snapshot of many targets is not rebuilt yet. Their rows take the
  verdict of the same artifact name from the target's last rebuilt snapshot:
  its newest older version whose rebuild recorded artifacts. The links then go
  to that rebuild, and hovering the version names it. An artifact that
  snapshot didn't have, such as a newly added device, stays *unknown* until
  it is rebuilt. The figures therefore mean "reproducible as of each target's
  last rebuild". `snapshot.py` resolves this when it runs, so the page just
  reads the result.
