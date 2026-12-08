#!/usr/bin/env python3
"""MCP server for AI agents: query the rebuilder's results and find issues.

It reads the same static snapshot as the page (snapshot.py's data/ and
stats-*.json), either from a local directory or from the site over HTTP, so
an agent asking questions puts no load on the daemon. Only the two tools that
fetch a build log or a diffoscope reach the daemon, one request per call,
through the same links the page offers.

Speaks MCP over stdio (newline-delimited JSON-RPC 2.0). Python 3, no
dependencies.

Usage:
    ./mcp_server.py                                   # snapshot next to this script
    ./mcp_server.py --source /srv                     # a snapshot directory
    ./mcp_server.py --source https://rebuild.example  # the published site

Claude Code:
    claude mcp add openwrt-rebuilder -- /path/to/mcp_server.py --source https://rebuild.example
"""
import argparse
import datetime
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request

SERVER_NAME = "openwrt-rebuilder"
SERVER_VERSION = "1.0.0"
PROTOCOL_VERSIONS = ("2025-06-18", "2025-03-26", "2024-11-05")

KINDS = ("firmware", "packages", "kmods")
EAGER = {"firmware", "packages"}
STATUSES = ("BAD", "FAIL", "UNKWN", "GOOD")
# Kept in step with SNAPSHOT_INTERVAL_MIN in app.js.
STALE_AFTER = datetime.timedelta(hours=2)
FETCH_TIMEOUT = 60


def status_of(row):
    # Same rule as statusOf() in app.js and snapshot.py.
    if row.get("status"):
        return row["status"]
    if row.get("build_id") is not None:
        return "FAIL"
    return "UNKWN"


def tally(rows):
    c = {s: 0 for s in STATUSES}
    for r in rows:
        c[status_of(r)] = c.get(status_of(r), 0) + 1
    rebuilt = c["GOOD"] + c["BAD"] + c["FAIL"]
    # Rounded down like formatRate() in app.js: 100.0 only when all reproduced.
    rate = None if not rebuilt else (c["GOOD"] * 1000 // rebuilt) / 10
    return {
        "good": c["GOOD"], "bad": c["BAD"], "fail": c["FAIL"], "unknown": c["UNKWN"],
        "reproducible_percent": rate,
    }


class Snapshot:
    """The snapshot files, from a directory or a URL. Cached until meta.json
    says a newer snapshot was taken."""

    def __init__(self, source, api):
        self.remote = source.startswith(("http://", "https://"))
        self.source = source.rstrip("/") if self.remote else os.path.abspath(source)
        if api:
            self.api = api.rstrip("/")
        elif self.remote:
            # The site proxies the per-row links to the daemon (Caddyfile).
            self.api = self.source
        else:
            self.api = "http://127.0.0.1:8484"
        self.cache = {}
        self.generated = None

    def _read(self, rel):
        if self.remote:
            url = f"{self.source}/" + urllib.parse.quote(rel)
            try:
                with urllib.request.urlopen(url, timeout=FETCH_TIMEOUT) as resp:
                    return json.load(resp)
            except urllib.error.HTTPError as e:
                if e.code == 404:
                    return None
                raise
        try:
            with open(os.path.join(self.source, *rel.split("/"))) as f:
                return json.load(f)
        except FileNotFoundError:
            return None

    def meta(self):
        meta = self._read("data/meta.json")
        if meta is None:
            raise RuntimeError(f"no snapshot at {self.source}: run snapshot.py first")
        if meta.get("generated") != self.generated:
            self.cache.clear()
            self.generated = meta.get("generated")
        return meta

    def get(self, rel, default=None):
        self.meta()
        if rel not in self.cache:
            data = self._read(rel)
            self.cache[rel] = default if data is None else data
        return self.cache[rel]

    def sources(self):
        return self.get("data/sources.json", [])

    def builds(self):
        return self.get("data/builds.json", {})

    def rows(self, kind, release=None, target=None):
        if kind in EAGER:
            rows = self.get(f"data/{kind}.json", [])
            return [r for r in rows
                    if (release is None or r.get("release") == release)
                    and (target is None or r.get("architecture") == target)]
        # Kmods are a file per target; read only the ones asked for.
        out = []
        for job in self.sources():
            if release is not None and job.get("release") != release:
                continue
            if target is not None and job["name"] != target:
                continue
            out.extend(self.get(f"data/{kind}/{job['release']}/{job['name']}.json", []))
        return out

    def links(self, row):
        b, a = row.get("build_id"), row.get("artifact_id")
        if b is None:
            return {}
        links = {"build_log": f"{self.api}/api/v1/builds/{b}/log"}
        if a and (row.get("diffoscope_log_id") is not None or row.get("has_diffoscope")):
            links["diffoscope"] = f"{self.api}/api/v1/builds/{b}/artifacts/{a}/diffoscope"
        if a and (row.get("attestation_log_id") is not None or row.get("has_attestation")):
            links["attestation"] = f"{self.api}/api/v1/builds/{b}/artifacts/{a}/attestation"
        return links

    def fetch_text(self, path, max_chars, tail):
        with urllib.request.urlopen(f"{self.api}{path}", timeout=FETCH_TIMEOUT) as resp:
            text = resp.read().decode("utf-8", "replace")
        total = len(text)
        if total > max_chars:
            text = text[-max_chars:] if tail else text[:max_chars]
        return {"url": f"{self.api}{path}", "total_chars": total, "truncated": total > max_chars,
                "kept": "end" if tail else "start", "text": text}


# ---- tools ----

def target_info(snap, job):
    b = snap.builds().get(str(job.get("build_id"))) or {}
    info = {
        "target": job["name"], "release": job.get("release"),
        "published_version": job.get("version"),
        "build_status": status_of(job), "build_id": job.get("build_id"),
        "rebuilt_at": b.get("built_at"), "rebuild_started_at": b.get("started_at"),
        "pending": bool(job.get("pending")),
    }
    if job.get("pending"):
        info["note"] = ("published version not rebuilt yet; verdicts are from the last rebuilt version"
                        if job.get("has_rebuild") else "never rebuilt")
    return info


def issue(snap, row):
    out = {
        "kind": row.get("component"), "release": row.get("release"), "target": row.get("architecture"),
        "name": row.get("name"), "version": row.get("version"), "status": status_of(row),
        "build_id": row.get("build_id"), "artifact_id": row.get("artifact_id"),
        "links": snap.links(row),
    }
    if row.get("verified_version"):
        out["verdict_from_version"] = row["verified_version"]
    return out


def tool_overview(snap, args):
    meta = snap.meta()
    generated = meta.get("generated")
    age = None
    if generated:
        age = datetime.datetime.now(datetime.timezone.utc) - datetime.datetime.fromisoformat(generated)
    all_jobs = snap.sources()
    releases = meta.get("releases") or sorted({j.get("release") for j in all_jobs if j.get("release")})
    per_release = {}
    for release in releases:
        jobs = [j for j in all_jobs if j.get("release") == release]
        per_release[release] = {
            "targets": len(jobs),
            "targets_pending_rebuild": sum(1 for j in jobs if j.get("pending")),
            "target_builds": tally(jobs),
            "artifacts": {kind: tally(snap.rows(kind, release)) for kind in KINDS},
        }
    return {
        "snapshot_taken": generated,
        "snapshot_age_minutes": None if age is None else int(age.total_seconds() // 60),
        "stale": age is not None and age > STALE_AFTER,
        # The daemon's dashboard has no per-release scope: all releases together.
        "build_queue": (meta.get("dashboard") or {}).get("jobs"),
        "releases": per_release,
        "statuses": "GOOD reproduced; BAD rebuilt but differs; FAIL rebuild ran without a verdict "
                    "(build error); UNKWN not rebuilt yet",
    }


def tool_list_targets(snap, args):
    want = {s.upper() for s in args.get("build_status") or []}
    out = []
    for job in sorted(snap.sources(), key=lambda j: (j.get("release") or "", j["name"])):
        if args.get("release") and job.get("release") != args["release"]:
            continue
        if want and status_of(job) not in want:
            continue
        if args.get("pending_only") and not job.get("pending"):
            continue
        info = target_info(snap, job)
        if args.get("with_counts"):
            info["artifacts"] = {k: tally(snap.rows(k, job.get("release"), job["name"])) for k in KINDS}
        out.append(info)
    return {"count": len(out), "targets": out}


def tool_find_issues(snap, args):
    statuses = [s.upper() for s in (args.get("statuses") or ["BAD", "FAIL"])]
    kinds = args.get("kinds") or list(KINDS)
    q = (args.get("name_contains") or "").lower()
    limit = max(1, min(int(args.get("limit", 100)), 1000))
    offset = max(0, int(args.get("offset", 0)))
    found = []
    for kind in kinds:
        if kind not in KINDS:
            raise ValueError(f"unknown kind {kind!r}; one of {', '.join(KINDS)}")
        for r in snap.rows(kind, args.get("release"), args.get("target")):
            if status_of(r) in statuses and (not q or q in (r.get("name") or "").lower()):
                found.append(r)
    found.sort(key=lambda r: (STATUSES.index(status_of(r)), r.get("component"),
                              r.get("architecture") or "", r.get("name") or ""))
    page = found[offset:offset + limit]
    by_target = {}
    for r in found:
        key = f"{r.get('release')} {r.get('architecture')}"
        by_target[key] = by_target.get(key, 0) + 1
    return {
        "total": len(found), "offset": offset, "returned": len(page),
        "next_offset": offset + len(page) if offset + len(page) < len(found) else None,
        "per_target": dict(sorted(by_target.items(), key=lambda kv: -kv[1])),
        "issues": [issue(snap, r) for r in page],
    }


def tool_target_details(snap, args):
    target = args["target"]
    jobs = [j for j in snap.sources() if j["name"] == target
            and (not args.get("release") or j.get("release") == args["release"])]
    if not jobs:
        known = sorted({j["name"] for j in snap.sources()})
        raise ValueError(f"no target {target!r}; known targets: {', '.join(known)}")
    out = []
    for job in jobs:
        info = target_info(snap, job)
        rows = {k: snap.rows(k, job.get("release"), target) for k in KINDS}
        info["artifacts"] = {k: tally(v) for k, v in rows.items()}
        problems = [r for v in rows.values() for r in v if status_of(r) in ("BAD", "FAIL")]
        info["issues"] = [issue(snap, r) for r in problems[: int(args.get("limit", 200))]]
        info["issues_total"] = len(problems)
        out.append(info)
    return {"targets": out}


def tool_trends(snap, args):
    days = max(2, min(int(args.get("days", 14)), 365))
    release = args.get("release") or "SNAPSHOT"
    # meta.json names each release's stats files; an older snapshot without
    # that only had SNAPSHOT's.
    files = (snap.meta().get("stats") or {}).get(release)
    if files is None and release == "SNAPSHOT":
        files = {k: f"stats-{k}.json" for k in KINDS}
    if files is None:
        known = ", ".join(snap.meta().get("releases") or [])
        raise ValueError(f"no stats for release {release!r}; known releases: {known}")
    out = {"release": release}
    for kind in args.get("kinds") or list(KINDS):
        stats = snap.get(files[kind]) if kind in files else None
        if not stats:
            out[kind] = None
            continue
        points = [p for p in stats.get("points", []) if not p.get("release") or p.get("release") == release]
        points = points[-days:]
        series = {"release": release, "points": points}
        if len(points) >= 2:
            a, b = points[-2], points[-1]
            delta = {k: b.get(k, 0) - a.get(k, 0) for k in ("good", "bad", "fail", "unknown")}
            series["last_change"] = {"from": a["date"], "to": b["date"], **delta}
            series["regressed"] = delta["bad"] > 0 or delta["fail"] > 0
        out[kind] = series
    return out


def tool_build_log(snap, args):
    return snap.fetch_text(f"/api/v1/builds/{int(args['build_id'])}/log",
                           int(args.get("max_chars", 20000)), tail=True)


def tool_diffoscope(snap, args):
    return snap.fetch_text(
        f"/api/v1/builds/{int(args['build_id'])}/artifacts/{int(args['artifact_id'])}/diffoscope",
        int(args.get("max_chars", 40000)), tail=False)


KIND_ENUM = {"type": "string", "enum": list(KINDS)}
STATUS_ENUM = {"type": "string", "enum": list(STATUSES)}

TOOLS = [
    {
        "name": "overview",
        "description": "Start here. When the snapshot was taken (and whether it is stale), the build "
                       "queue, and per release (SNAPSHOT is main, openwrt-25.12 the 25.12 branch "
                       "snapshots): how many targets await a rebuild, and good/bad/fail/unknown counts "
                       "with the reproducible percentage per artifact kind (firmware, packages, kmods).",
        "inputSchema": {"type": "object", "properties": {}},
        "fn": tool_overview,
    },
    {
        "name": "list_targets",
        "description": "OpenWrt targets (e.g. 'x86/64') with their build status, published version, "
                       "when rebuilderd last rebuilt them and whether the published version is still "
                       "pending a rebuild. Set with_counts for per-kind verdict counts (slower: reads "
                       "every kmods file).",
        "inputSchema": {"type": "object", "properties": {
            "release": {"type": "string", "description": "e.g. SNAPSHOT or openwrt-25.12"},
            "build_status": {"type": "array", "items": STATUS_ENUM},
            "pending_only": {"type": "boolean"},
            "with_counts": {"type": "boolean"},
        }},
        "fn": tool_list_targets,
    },
    {
        "name": "find_issues",
        "description": "Artifacts that are not reproducible: BAD (rebuilt, differs from the published "
                       "file) and FAIL (rebuild ran but gave no verdict) by default. Returns totals per "
                       "target, then a page of artifacts with build_id/artifact_id and links to the "
                       "build log, diffoscope and attestation. Page with offset/next_offset.",
        "inputSchema": {"type": "object", "properties": {
            "statuses": {"type": "array", "items": STATUS_ENUM, "default": ["BAD", "FAIL"]},
            "kinds": {"type": "array", "items": KIND_ENUM},
            "release": {"type": "string"},
            "target": {"type": "string", "description": "e.g. ath79/generic"},
            "name_contains": {"type": "string"},
            "limit": {"type": "integer", "default": 100, "maximum": 1000},
            "offset": {"type": "integer", "default": 0},
        }},
        "fn": tool_find_issues,
    },
    {
        "name": "target_details",
        "description": "One target: build status, rebuild time, pending state, verdict counts per kind "
                       "and its BAD/FAIL artifacts with links.",
        "inputSchema": {"type": "object", "required": ["target"], "properties": {
            "target": {"type": "string", "description": "e.g. x86/64"},
            "release": {"type": "string"},
            "limit": {"type": "integer", "default": 200},
        }},
        "fn": tool_target_details,
    },
    {
        "name": "trends",
        "description": "Daily verdict counts per kind of one release for the last N days, the change "
                       "between the last two days, and whether bad or fail went up (a regression).",
        "inputSchema": {"type": "object", "properties": {
            "release": {"type": "string", "default": "SNAPSHOT", "description": "e.g. openwrt-25.12"},
            "kinds": {"type": "array", "items": KIND_ENUM},
            "days": {"type": "integer", "default": 14},
        }},
        "fn": tool_trends,
    },
    {
        "name": "get_build_log",
        "description": "The end of a rebuild's log, to see why a target FAILed. Queries the daemon: one "
                       "request, use sparingly.",
        "inputSchema": {"type": "object", "required": ["build_id"], "properties": {
            "build_id": {"type": "integer"},
            "max_chars": {"type": "integer", "default": 20000},
        }},
        "fn": tool_build_log,
    },
    {
        "name": "get_diffoscope",
        "description": "The diffoscope output of a BAD artifact: how the rebuilt file differs from the "
                       "published one. Needs build_id and artifact_id from find_issues. Queries the "
                       "daemon: one request, use sparingly.",
        "inputSchema": {"type": "object", "required": ["build_id", "artifact_id"], "properties": {
            "build_id": {"type": "integer"},
            "artifact_id": {"type": "integer"},
            "max_chars": {"type": "integer", "default": 40000},
        }},
        "fn": tool_diffoscope,
    },
]
TOOLS_BY_NAME = {t["name"]: t for t in TOOLS}


# ---- MCP over stdio ----

def handle(snap, msg):
    method, params = msg.get("method"), msg.get("params") or {}
    if method == "initialize":
        asked = params.get("protocolVersion")
        return {
            "protocolVersion": asked if asked in PROTOCOL_VERSIONS else PROTOCOL_VERSIONS[0],
            "capabilities": {"tools": {}},
            "serverInfo": {"name": SERVER_NAME, "version": SERVER_VERSION},
            "instructions": "Results of OpenWrt verification rebuilds (rebuilderd), from an hourly "
                            "snapshot. Call overview first, then find_issues to list non-reproducible "
                            "artifacts, and get_diffoscope / get_build_log to see why.",
        }
    if method == "ping":
        return {}
    if method == "tools/list":
        return {"tools": [{k: v for k, v in t.items() if k != "fn"} for t in TOOLS]}
    if method == "tools/call":
        tool = TOOLS_BY_NAME.get(params.get("name"))
        if not tool:
            raise LookupError(f"unknown tool {params.get('name')!r}")
        # A failing tool is a result the model can read and act on, not a
        # protocol error.
        try:
            result = tool["fn"](snap, params.get("arguments") or {})
        except Exception as e:  # noqa: BLE001
            return {"isError": True, "content": [{"type": "text", "text": f"{type(e).__name__}: {e}"}]}
        return {"content": [{"type": "text", "text": json.dumps(result, indent=1)}],
                "structuredContent": result}
    raise LookupError(f"method not found: {method}")


def main():
    p = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    p.add_argument("--source", default=os.path.dirname(os.path.abspath(__file__)),
                   help="snapshot directory or site URL (default: this script's directory)")
    p.add_argument("--api", help="daemon for build logs and diffoscopes "
                                 "(default: the site URL, or http://127.0.0.1:8484 for a directory)")
    args = p.parse_args()
    snap = Snapshot(args.source, args.api)

    for line in sys.stdin:
        if not line.strip():
            continue
        try:
            msg = json.loads(line)
        except ValueError:
            reply = {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "parse error"}}
        else:
            if "id" not in msg:  # a notification: no reply
                continue
            try:
                reply = {"jsonrpc": "2.0", "id": msg["id"], "result": handle(snap, msg)}
            except LookupError as e:
                reply = {"jsonrpc": "2.0", "id": msg["id"], "error": {"code": -32601, "message": str(e)}}
            except Exception as e:  # noqa: BLE001
                reply = {"jsonrpc": "2.0", "id": msg["id"], "error": {"code": -32603, "message": str(e)}}
        sys.stdout.write(json.dumps(reply) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
