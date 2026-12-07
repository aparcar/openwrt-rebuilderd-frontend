#!/usr/bin/env python3
"""Record today's rebuild verdicts for the frontend's history charts.

Run once a day. Each run tallies the currently-published rows of every series in
SERIES and upserts one entry per UTC date into that series' own file, so
re-running on the same day replaces that day's entry rather than adding a
second one.

Usage:
    ./collect_stats.py                                  # daemon on 127.0.0.1:8484
    ./collect_stats.py --api https://rebuilderd.n.aparcar.org
    ./collect_stats.py --output-dir /srv                # write where Caddy serves it

Cron, shortly after the daily sync:
    30 1 * * *  /path/to/collect_stats.py --output-dir /srv
"""
import argparse
import datetime
import json
import os
import sys
import tempfile
import urllib.parse
import urllib.request

# OpenWrt is one rebuilderd distribution; an artifact's kind is its component
# (firmware, packages or kmods) and its target is its architecture.
DISTRIBUTION = "openwrt"

# (component, release, file) per chart; app.js maps each tab to its file
# (TRENDS) and takes the release from the file itself, so this is the one place
# a release is set. Bumping a release keeps the older entries in the file, each
# tagged with its own release, and the chart starts over on the new one.
#
# Kmods are ~93% of all artifacts (~110k rows for SNAPSHOT, a few tens of MB).
# Fine once a day next to the daemon; it's the browser that must not do this.
SERIES = [
    ("firmware", "SNAPSHOT", "stats-firmware.json"),
    ("packages", "SNAPSHOT", "stats-packages.json"),
    ("kmods", "SNAPSHOT", "stats-kmods.json"),
]

PAGE_LIMIT = 50000


def fetch_json(url):
    with urllib.request.urlopen(url, timeout=300) as resp:
        return json.load(resp)


def fetch_paged(api, path, params):
    """Every record of a listing, following the `after` cursor."""
    rows, after = [], None
    while True:
        query = {"distribution": DISTRIBUTION, "limit": PAGE_LIMIT, **params}
        if after is not None:
            query["after"] = after
        page = fetch_json(f"{api}/api/v1/{path}?{urllib.parse.urlencode(query)}")
        recs = page.get("records") or []
        rows.extend(recs)
        total = page.get("total")
        if not recs or (total is not None and len(rows) >= total):
            return rows
        after = recs[-1]["id"]


def fetch_rows(api, component, release):
    """Every seen artifact of one kind and release."""
    return fetch_paged(api, "packages/binary", {
        "component": component, "release": release, "seen_only": "true",
    })


def last_verified(api):
    """(release, target) -> (build id, artifacts by name) of the last verified
    rebuild of every target whose published version isn't rebuilt yet.

    Same rule as loadVerified() in app.js: the newest older version whose
    rebuild recorded artifacts.
    """
    verified = {}
    jobs = fetch_paged(api, "packages/source", {"seen_only": "true"})
    for job in jobs:
        if job.get("build_id") is not None:
            continue
        params = {"name": job["name"]}
        if job.get("release"):
            params["release"] = job["release"]
        versions = fetch_paged(api, "packages/source", params)
        rebuilt = sorted(
            (v for v in versions if v.get("build_id") is not None),
            key=lambda v: v["id"], reverse=True,
        )
        for version in rebuilt:
            artifacts = fetch_json(f"{api}/api/v1/builds/{version['build_id']}/artifacts")
            if artifacts:
                verified[(job.get("release"), job["name"])] = (
                    version["build_id"], {a["name"]: a for a in artifacts},
                )
                break
    return verified


def with_verified(rows, verified):
    """Rows of a not-yet-rebuilt version with the verdicts of their target's
    last verified rebuild, like withVerified() in app.js."""
    out = []
    for r in rows:
        if r.get("build_id") is None:
            build_id, artifacts = verified.get((r.get("release"), r.get("architecture")), (None, {}))
            a = artifacts.get(r["name"])
            if a:
                r = {**r, "status": a["status"], "build_id": build_id}
        out.append(r)
    return out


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


def load(path):
    try:
        with open(path) as f:
            return json.load(f)
    except FileNotFoundError:
        return {"points": []}


def save(path, data):
    # Write-then-rename: the file is served live, and a reader must never see
    # it half-written. mkstemp creates it 0600, which the web server couldn't
    # read, hence the chmod.
    d = os.path.dirname(os.path.abspath(path))
    fd, tmp = tempfile.mkstemp(dir=d, prefix=".stats-", suffix=".json")
    try:
        with os.fdopen(fd, "w") as f:
            json.dump(data, f, indent=1)
            f.write("\n")
        os.chmod(tmp, 0o644)
        os.replace(tmp, path)
    except BaseException:
        os.unlink(tmp)
        raise


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--api", default="http://127.0.0.1:8484")
    p.add_argument("--output-dir", default=os.path.dirname(os.path.abspath(__file__)))
    args = p.parse_args()
    api = args.api.rstrip("/")

    now = datetime.datetime.now(datetime.timezone.utc)
    today = now.date().isoformat()
    missing = []
    verified = last_verified(api)

    for component, release, filename in SERIES:
        # Belt and braces: the daemon filters, but a row still in the old layout
        # (target in component) must never be counted as a kind.
        rows = [r for r in fetch_rows(api, component, release) if r.get("component") == component]
        rows = with_verified(rows, verified)
        name = f"{component}/{release}"
        # No rows means the daemon has nothing seen for this release (a sync gap
        # or the release not being tracked) — not that everything regressed.
        # Recording it would draw a cliff to 0%, so skip the day and leave the
        # file as it was.
        if not rows:
            print(f"{name}: no seen rows, not recording {today}", file=sys.stderr)
            missing.append(name)
            continue
        path = os.path.join(args.output_dir, filename)
        data = load(path)
        entry = {"date": today, "release": release, **tally(rows)}
        points = [e for e in data.get("points", []) if e.get("date") != today]
        points.append(entry)
        points.sort(key=lambda e: e["date"])
        save(path, {
            "distribution": DISTRIBUTION,
            "component": component,
            "release": release,
            "updated": now.isoformat(timespec="seconds"),
            "points": points,
        })
        print(f"{name} -> {filename}: {entry}")

    # Non-zero so cron mails someone when a series went unrecorded.
    return 1 if missing else 0


if __name__ == "__main__":
    sys.exit(main())
