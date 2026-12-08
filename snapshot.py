#!/usr/bin/env python3
"""Snapshot the rebuilderd API into static files for the frontend.

The page reads these files instead of querying the daemon, so a visit costs a
few static downloads and no load on the daemon's database. Run hourly from
cron; the page shows when the snapshot it is reading was taken.

Each run fetches everything once and writes, under --output-dir:

    data/meta.json                        when it was taken + the daemon's dashboard
    data/sources.json                     one job per target and release
    data/builds.json                      start/finish time of every build the rows point at
    data/firmware.json                    every target's firmware images
    data/packages.json                    every target's packages
    data/kmods/<release>/<target>.json    one target's kmods, loaded when opened
    stats-<kind>[-<release>].json         daily history for the charts

The stats files keep one entry per UTC day, and every run replaces today's, so
a day's point is the last snapshot taken that day.

Usage:
    ./snapshot.py                                  # daemon on 127.0.0.1:8484
    ./snapshot.py --api https://rebuilder-01.infra.openwrt.org
    ./snapshot.py --output-dir /srv                # write where Caddy serves it

Cron:
    7 * * * *  /path/to/snapshot.py --output-dir /srv
"""
import argparse
import datetime
import fcntl
import json
import os
import sys
import tempfile
import time
import urllib.parse
import urllib.request

# OpenWrt is one rebuilderd distribution; an artifact's kind is its component
# (firmware, packages or kmods) and its target is its architecture.
DISTRIBUTION = "openwrt"
KINDS = ["firmware", "packages", "kmods"]

# Kinds the page loads for every target at once, in one file each. The rest
# (kmods, ~93% of all artifacts) get a file per target instead.
EAGER = {"firmware", "packages"}

# A chart per kind and release, for every release the daemon has jobs for, so
# syncing a new release (rebuilderd-sync.conf) is all it takes to chart it.
# SNAPSHOT keeps the file names it always had, which hold its history; other
# releases get their own ("stats-kmods-openwrt-25.12.json"). meta.json lists
# them, which is how app.js finds a chart. Each entry is tagged with its
# release, so the chart only ever draws the release the file is named for.
def stats_file(kind, release):
    if release == "SNAPSHOT":
        return f"stats-{kind}.json"
    return f"stats-{kind}-{release}.json"


def release_order(release):
    """Sort key: SNAPSHOT (main) first, then release branches newest first
    ("openwrt-25.12" before "openwrt-24.10"), then anything else by name.
    app.js lists the releases in this order and opens the first one."""
    if release in ("SNAPSHOT", "main"):
        return (0, ())
    version = release.removeprefix("openwrt-").removeprefix("v").removesuffix("-SNAPSHOT")
    try:
        return (1, tuple(-int(n) for n in version.split(".")))
    except ValueError:
        return (2, (release,))


# Only the fields the page reads. Dropping url, last_seen and friends roughly
# halves the files. The last three are set only on rows that took their
# verdict from an older rebuild (see with_verified).
ARTIFACT_FIELDS = (
    "id", "name", "version", "release", "component", "architecture", "status",
    "build_id", "artifact_id", "diffoscope_log_id", "attestation_log_id",
)
VERIFIED_FIELDS = ("has_diffoscope", "has_attestation", "verified_version")
SOURCE_FIELDS = ("id", "name", "version", "release", "status", "build_id")

PAGE_LIMIT = 50000


def fetch_json(url):
    with urllib.request.urlopen(url, timeout=600) as resp:
        return json.load(resp)


def fetch_paged(api, path, params, after=None):
    """Every record of a listing, following the `after` cursor until `total`.

    `after` starts the cursor partway; `total` still counts every record then,
    so such a listing ends on an empty page instead.
    """
    rows = []
    while True:
        q = {"distribution": DISTRIBUTION, "limit": PAGE_LIMIT, **params}
        if after is not None:
            q["after"] = after
        page = fetch_json(f"{api}/api/v1/{path}?{urllib.parse.urlencode(q)}")
        recs = page.get("records") or []
        rows.extend(recs)
        total = page.get("total")
        if not recs or (total is not None and len(rows) >= total):
            return rows
        after = recs[-1]["id"]


def pick(row, fields):
    return {k: row.get(k) for k in fields}


def latest_only(rows):
    # A backstop for seen_only, which already returns one row per artifact:
    # should two versions of one ever come back, the newest (highest id) wins.
    best = {}
    for r in rows:
        k = (r.get("release"), r.get("component"), r.get("name"), r.get("architecture"))
        if k not in best or r["id"] > best[k]["id"]:
            best[k] = r
    return list(best.values())


def fetch_kind(api, kind):
    rows = fetch_paged(api, "packages/binary", {"component": kind, "seen_only": "true"})
    # The daemon filters on component, but a row still in the old layout
    # (target in component) must never be counted as a kind.
    rows = [pick(r, ARTIFACT_FIELDS) for r in rows if r.get("component") == kind]
    return latest_only(rows)


# ---- last verified rebuild ----
# Upstream publishes a new snapshot of each target several times a day, more
# often than the workers can rebuild them all, so a target's published snapshot
# is often not rebuilt yet. Rather than turning all of its rows unknown, they
# take their verdict from the target's last rebuilt snapshot, matched by
# artifact name, and the target is marked pending. An artifact that snapshot
# didn't have (a newly added device, say) stays unknown until it is rebuilt.

def fetch_history(api, jobs):
    """(release, target) -> older versions that were rebuilt, newest first, for
    every job whose published version isn't rebuilt yet. They are unseen,
    hence no seen_only; one target's versions are a few per day."""
    history = {}
    for job in jobs:
        if job.get("build_id") is not None:
            continue
        params = {"name": job["name"]}
        if job.get("release"):
            params["release"] = job["release"]
        versions = fetch_paged(api, "packages/source", params)
        history[(job.get("release"), job["name"])] = sorted(
            (v for v in versions if v.get("build_id") is not None),
            key=lambda v: v["id"], reverse=True,
        )
    return history


def last_verified(api, history):
    """(release, target) -> (version, artifacts by name) of the newest older
    version whose rebuild recorded artifacts. One that recorded none (a build
    error, or a result copied over before each snapshot had its own build
    input) has no verdicts to give, so the next one is tried."""
    verified = {}
    for key, versions in history.items():
        for version in versions:
            artifacts = fetch_json(f"{api}/api/v1/builds/{version['build_id']}/artifacts")
            if artifacts:
                verified[key] = (version, {a["name"]: a for a in artifacts})
                break
    return verified


def with_verified(rows, verified):
    """Rows of a not-yet-rebuilt version with the verdicts of their target's
    last verified rebuild. The page links to that rebuild's log, diff and
    attestation and names it on hover."""
    out = []
    for r in rows:
        if r.get("build_id") is None:
            version, artifacts = verified.get((r.get("release"), r.get("architecture")), (None, {}))
            a = artifacts.get(r["name"])
            if a:
                r = {
                    **r,
                    "status": a.get("status"),
                    "build_id": version["build_id"],
                    "artifact_id": a.get("id"),
                    "has_diffoscope": a.get("has_diffoscope"),
                    "has_attestation": a.get("has_attestation"),
                    "verified_version": version.get("version"),
                }
        out.append(r)
    return out


def shown_job(job, history):
    """A job as the page lists it. A pending one is flagged, keeps its
    published version, and takes the status and build of its last rebuilt
    version, if it has one."""
    if job.get("build_id") is not None:
        return job
    rebuilt = history.get((job.get("release"), job["name"])) or []
    out = {**job, "pending": True, "has_rebuild": bool(rebuilt)}
    if rebuilt:
        out["status"] = rebuilt[0].get("status")
        out["build_id"] = rebuilt[0]["build_id"]
    return out


def fetch_builds(api, ids):
    """build id -> its start and finish time. /api/v1/builds holds every
    rebuild ever made, so the cursor starts just below the oldest one wanted:
    everything from there up is recent, roughly one build per target since."""
    ids = {i for i in ids if i is not None}
    if not ids:
        return {}
    builds = fetch_paged(api, "builds", {}, after=min(ids) - 1)
    return {
        str(b["id"]): {"started_at": b.get("started_at"), "built_at": b.get("built_at")}
        for b in builds if b["id"] in ids
    }


# ---- writing ----

def status_of(row):
    # Same rule as statusOf() in app.js, so the chart and the tree agree.
    if row.get("status"):
        return row["status"]
    if row.get("build_id") is not None:
        return "FAIL"
    return "UNKWN"


def tally(rows):
    c = {"good": 0, "bad": 0, "fail": 0, "unknown": 0}
    key = {"GOOD": "good", "BAD": "bad", "FAIL": "fail", "UNKWN": "unknown"}
    for r in rows:
        c[key.get(status_of(r), "unknown")] += 1
    return c


def write_json(path, data, pretty=False):
    # Write-then-rename: the files are served live, and a reader must never see
    # one half-written. mkstemp creates it 0600, which the web server couldn't
    # read, hence the chmod.
    d = os.path.dirname(os.path.abspath(path))
    os.makedirs(d, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=d, prefix=".snapshot-", suffix=".json")
    try:
        with os.fdopen(fd, "w") as f:
            if pretty:
                json.dump(data, f, indent=1)
                f.write("\n")
            else:
                json.dump(data, f, separators=(",", ":"))
        os.chmod(tmp, 0o644)
        os.replace(tmp, path)
    except BaseException:
        os.unlink(tmp)
        raise


def target_path(data_dir, kind, release, target):
    # A target is "x86/64", so it nests one level; app.js builds the same path.
    return os.path.join(data_dir, kind, release, *target.split("/")) + ".json"


def prune(root, keep):
    """Remove per-target files that are no longer in the snapshot, and the
    directories that leaves empty."""
    if not os.path.isdir(root):
        return
    for dirpath, _, files in os.walk(root, topdown=False):
        for name in files:
            path = os.path.join(dirpath, name)
            if path not in keep:
                os.unlink(path)
        if dirpath != root and not os.listdir(dirpath):
            os.rmdir(dirpath)


def update_stats(out_dir, rows_by_kind, releases, now):
    today = now.date().isoformat()
    missing = []
    for release in releases:
        for component in KINDS:
            rows = [r for r in rows_by_kind[component] if r.get("release") == release]
            name = f"{component}/{release}"
            filename = stats_file(component, release)
            # No rows means the daemon has nothing seen for this release (a sync
            # gap), not that everything regressed. Recording it would draw a
            # cliff to 0%, so leave today's entry alone.
            if not rows:
                print(f"{name}: no seen rows, not recording {today}", file=sys.stderr)
                missing.append(name)
                continue
            path = os.path.join(out_dir, filename)
            try:
                with open(path) as f:
                    points = json.load(f).get("points", [])
            except FileNotFoundError:
                points = []
            entry = {"date": today, "release": release, **tally(rows)}
            points = sorted([e for e in points if e.get("date") != today] + [entry], key=lambda e: e["date"])
            write_json(path, {
                "distribution": DISTRIBUTION,
                "component": component,
                "release": release,
                "updated": now.isoformat(timespec="seconds"),
                "points": points,
            }, pretty=True)
            print(f"{name} -> {filename}: {entry}")
    return missing


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--api", default="http://127.0.0.1:8484")
    p.add_argument("--output-dir", default=os.path.dirname(os.path.abspath(__file__)))
    args = p.parse_args()
    api = args.api.rstrip("/")
    out_dir = os.path.abspath(args.output_dir)
    data_dir = os.path.join(out_dir, "data")
    os.makedirs(data_dir, exist_ok=True)

    # A slow daemon can make a run outlast the interval; the next one then
    # steps aside instead of piling a second full fetch on top.
    lock = open(os.path.join(data_dir, ".lock"), "w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        print("previous snapshot still running, skipping this one", file=sys.stderr)
        return 0

    # Fetch everything before writing anything: if the daemon fails halfway,
    # the previous snapshot stays in place whole.
    started = time.monotonic()
    now = datetime.datetime.now(datetime.timezone.utc)
    dashboard = fetch_json(f"{api}/api/v1/dashboard?distribution={DISTRIBUTION}")
    jobs = [pick(r, SOURCE_FIELDS) for r in fetch_paged(api, "packages/source", {"seen_only": "true"})]
    history = fetch_history(api, jobs)
    verified = last_verified(api, history)
    sources = [shown_job(j, history) for j in jobs]
    releases = sorted({j["release"] for j in sources if j.get("release")}, key=release_order)
    rows_by_kind = {kind: with_verified(fetch_kind(api, kind), verified) for kind in KINDS}
    builds = fetch_builds(api, [j.get("build_id") for j in sources]
                          + [r.get("build_id") for rows in rows_by_kind.values() for r in rows])

    written = set()
    for kind, rows in rows_by_kind.items():
        if kind in EAGER:
            write_json(os.path.join(data_dir, f"{kind}.json"), rows)
            continue
        by_target = {}
        for r in rows:
            by_target.setdefault((r["release"], r["architecture"]), []).append(r)
        for (release, target), target_rows in by_target.items():
            path = target_path(data_dir, kind, release, target)
            write_json(path, target_rows)
            written.add(path)
        prune(os.path.join(data_dir, kind), written)
    write_json(os.path.join(data_dir, "sources.json"), sources)
    write_json(os.path.join(data_dir, "builds.json"), builds)
    # Last, so its timestamp never claims data that hasn't been written yet.
    write_json(os.path.join(data_dir, "meta.json"), {
        "generated": now.isoformat(timespec="seconds"),
        "dashboard": dashboard,
        "releases": releases,
        "stats": {r: {kind: stats_file(kind, r) for kind in KINDS} for r in releases},
    })
    counts = ", ".join(f"{len(rows)} {kind}" for kind, rows in rows_by_kind.items())
    pending = sum(1 for j in sources if j.get("pending"))
    print(f"snapshot {now:%Y-%m-%d %H:%M} UTC in {time.monotonic() - started:.0f}s: "
          f"{len(sources)} targets ({pending} pending) in {', '.join(releases) or 'no release'}, {counts}")

    missing = update_stats(out_dir, rows_by_kind, releases, now)
    if not releases:
        # Not one job seen: the sync is broken, there's nothing to chart.
        print("no seen jobs in any release, nothing recorded", file=sys.stderr)
        missing.append("all releases")
    # Non-zero so cron mails someone when a series went unrecorded.
    return 1 if missing else 0


if __name__ == "__main__":
    sys.exit(main())
