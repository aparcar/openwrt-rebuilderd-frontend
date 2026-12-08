'use strict';

// Status page for an OpenWrt rebuilderd instance.
//
// OpenWrt is one rebuilderd distribution, rebuilt a whole target at a time: one
// source package (job) per target and release, whose single build produces all
// of that target's artifacts. Each artifact is a binary package whose
// `architecture` is the target ("x86/64") and whose `component` is its kind:
// firmware, packages or kmods. The page has a tab per kind and shows it as
// release -> target -> status, with the latest verdict of each artifact.
//
// Several releases are rebuilt side by side: SNAPSHOT (main) and the snapshots
// of release branches ("openwrt-25.12", published as 25.12-SNAPSHOT). A switch
// in the toolbar picks one; the overview, the tree and the chart all show that
// release only, since mixing them would sum up two different package sets.
//
// The page never queries the daemon for its data: visitors' queries were what
// overloaded it. snapshot.py fetches everything once an hour and writes it out
// as static files under data/, which this reads; the header says when the
// snapshot was taken. Only the per-row log/diff/attestation links still go to
// the daemon, one request per click.
//
// Volume decides how each tab loads. Firmware images and packages number a few
// dozen per target and come in one file each, for every target at once. Kmods
// are ~93% of everything (~110k rows for SNAPSHOT), so they are a file per
// target: that tab lists the targets from their jobs and loads one target's
// kmods only when it is opened.
//
// Rows are the latest verdict only — no rebuild history. The history would
// have to come from /api/v1/builds, which is every rebuild ever recorded.
//
// The snapshot holds `seen_only` rows. The flag is only as good as the
// daemon's last sync, though: anything unseen is simply absent from the page
// rather than flagged. If artifacts you expect are missing, that is the first
// thing to check.

// Where the build log / diffoscope / attestation links point.
const API_BASE = (typeof window !== 'undefined' && window.REBUILDERD_API) || '';
// Where snapshot.py writes, relative to this page.
const DATA_DIR = 'data/';
// How often cron runs snapshot.py; a snapshot older than twice this is
// flagged as stale in the header.
const SNAPSHOT_INTERVAL_MIN = 60;

const DOWNLOADS_URL = 'https://downloads.openwrt.org';
const REBUILDER_REPO = 'https://github.com/aparcar/openwrt-rebuilder';

// Daily history written by snapshot.py, one file per kind and release, served
// next to this file. meta.json names each release's files (`stats`), so their
// names aren't repeated here.
const TRENDS = {
  firmware: { noun: 'firmware images' },
  packages: { noun: 'packages' },
  kmods: { noun: 'kmods' },
};

// One tab per component. `lazy` tabs list the targets and fetch a target's rows
// when it is opened; `path` is where that kind is published under a target.
const VIEWS = [
  { id: 'firmware', label: 'Firmware images', path: '', lazy: false },
  { id: 'packages', label: 'Packages', path: 'packages/', lazy: false },
  { id: 'kmods', label: 'Kmods', path: 'kmods/', lazy: true },
];
const viewConf = () => VIEWS.find((v) => v.id === currentView);

const STATUS_ORDER = ['BAD', 'FAIL', 'UNKWN', 'GOOD'];
const STATUS_LABEL = { GOOD: 'good', BAD: 'bad', FAIL: 'fail', UNKWN: 'unknown' };

const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true });

// Most recently rebuilt first, keyed on build_id: a build row is created per
// rebuild, so the id tracks when this package was last checked. Not the binary
// record's own id — that one is sync insertion order, which is alphabetical, so
// using it made this sort a reverse-alphabetical one. Rows never rebuilt have no
// build_id and sort last; every artifact of a target shares its one build, so
// both cases fall back to name.
function byLastBuild(a, b) {
  if (a.build_id == null || b.build_id == null) {
    if (a.build_id == null && b.build_id == null) return byName(a, b);
    return a.build_id == null ? 1 : -1;
  }
  return b.build_id - a.build_id || byName(a, b);
}

// Ordering within each leaf status list.
const SORTS = [
  { id: 'name', label: 'Name', cmp: byName },
  { id: 'recent', label: 'Last result', cmp: byLastBuild },
];

// Target groups take the same ordering as the rows inside them. This is where
// that ordering shows: one run rebuilds a whole target, so every artifact in a
// group carries that run's build_id and the row sort within a group is all
// ties — the recency signal only shows up between groups.
function sortGroups(groups) {
  if (sort !== 'recent') return groups; // groupBy already ordered them by name
  const newest = (pkgs) => pkgs.reduce((max, p) => (p.build_id > max ? p.build_id : max), -1);
  return [...groups].sort((a, b) => newest(b[1]) - newest(a[1])
    || a[0].localeCompare(b[0], undefined, { numeric: true }));
}

let currentView = VIEWS[0].id;
let currentRelease = '';        // release shown; '' until the snapshot says which exist
let releases = [];              // every release in the snapshot, the default first
let statsFiles = {};            // release -> kind -> stats file, from meta.json
let allPkgs = [];               // eager tab: its rows, once loaded
let sources = null;             // lazy tab: one job per target and release, once loaded
const viewRows = new Map();     // eager tab id -> promise of its rows
let sourcesLoad = null;         // promise of the jobs, shared by lazy tabs
const targetRows = new Map();   // lazy key -> promise of one target's rows
const loadedTargets = new Map(); // lazy key -> one target's rows, once they are in
let buildsById = new Map();     // build id -> its record (started_at, built_at), once fetched
let buildsLoad = null;          // promise of data/builds.json, fetched once
let rebuiltSlots = [];          // [span, build id] drawn before that build was fetched
let dashboard = null;           // queue stats, as of the snapshot
let metaLoad = null;            // promise of data/meta.json, fetched once
let viewReady = false;          // whether the current tab's data is in and drawn
const trendStats = new Map();   // stats file -> promise of its contents, fetched once
let search = '';
let sort = SORTS[0].id;
// Which verdicts the tree shows; all of them until the reader says otherwise.
let shownStatuses = new Set(STATUS_ORDER);

// ---- helpers ----
function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (v != null) node.setAttribute(k, v);
  }
  for (const child of [].concat(children)) {
    if (child == null) continue;
    node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

// A snapshot file. `no-cache` still lets the browser keep its copy, but makes
// it ask whether the file changed, so a new snapshot shows up on the next visit
// instead of whenever the cache expires. `missing` is returned for a 404.
async function fetchData(path, { missing } = {}) {
  const res = await fetch(DATA_DIR + path, { cache: 'no-cache' });
  if (res.status === 404 && missing !== undefined) return missing;
  if (!res.ok) throw new Error(`${DATA_DIR}${path}: ${res.status} ${res.statusText}`);
  return res.json();
}

// A package's verdict: its own artifact status, else FAIL if a rebuild ran but
// produced no artifact (build error), else not built yet.
function statusOf(pkg) {
  if (pkg.status) return pkg.status;
  if (pkg.build_id != null) return 'FAIL';
  return 'UNKWN';
}

function groupBy(list, keyOf) {
  const map = new Map();
  for (const item of list) {
    const key = keyOf(item);
    (map.get(key) || map.set(key, []).get(key)).push(item);
  }
  return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true }));
}

function tally(pkgs) {
  const c = { GOOD: 0, BAD: 0, FAIL: 0, UNKWN: 0 };
  for (const p of pkgs) c[statusOf(p)]++;
  return c;
}

function matches(pkg) {
  if (!search) return true;
  const q = search.toLowerCase();
  return [pkg.name, pkg.version, pkg.component, pkg.architecture]
    .some((f) => f && f.toLowerCase().includes(q));
}

// Only the selected release counts anywhere on the page.
const inRelease = (item) => (item.release || '') === currentRelease;

// What the tree shows: the search and the status filter together.
function visible(pkg) {
  return shownStatuses.has(statusOf(pkg)) && matches(pkg);
}

const filtering = () => shownStatuses.size !== STATUS_ORDER.length;

// ---- data ----
// Each is fetched once and kept for the page's lifetime; a failed fetch is
// forgotten so the next attempt retries it.
function cached(map, key, fetcher) {
  if (!map.has(key)) {
    map.set(key, fetcher().catch((err) => { map.delete(key); throw err; }));
  }
  return map.get(key);
}

// Every target's artifacts of one kind.
function loadViewRows(view) {
  return cached(viewRows, view, () => fetchData(`${view}.json`));
}

// One job per target and release: the list a lazy tab is built from, and
// which targets are pending (below).
function loadSources() {
  if (!sourcesLoad) {
    sourcesLoad = fetchData('sources.json').then((jobs) => {
      pendingJobs.clear();
      for (const job of jobs) if (job.pending) pendingJobs.set(jobKey(job.release, job.name), job);
      return jobs;
    }).catch((err) => { sourcesLoad = null; throw err; });
  }
  return sourcesLoad;
}

const targetKey = (view, job) => `${view}|${job.release}|${job.name}`;

// One target's artifacts of one kind; a job's name is its target, which nests
// a level ("x86/64" -> kmods/SNAPSHOT/x86/64.json), as snapshot.py writes it.
// A target with none of this kind has no file, hence the empty fallback.
function loadTarget(view, job) {
  const key = targetKey(view, job);
  const path = [view, job.release, ...job.name.split('/')].map(encodeURIComponent).join('/');
  return cached(targetRows, key, async () => {
    const rows = await fetchData(`${path}.json`, { missing: [] });
    loadedTargets.set(key, rows);
    return rows;
  });
}

// ---- pending snapshots ----
// Upstream publishes a new snapshot of each target several times a day, more
// often than the workers can rebuild them all, so a target's published snapshot
// is often not rebuilt yet. snapshot.py gives its rows the verdict of the same
// artifact from the target's last rebuilt snapshot (`verified_version` names
// it), lists the job with that rebuild's status and build, and flags it
// `pending`. An artifact that snapshot didn't have stays unknown.

const jobKey = (release, target) => `${release}|${target}`;
// "SNAPSHOT+r37310-6ca4da2c70" -> "r37310-6ca4da2c70"
const versionCode = (version) => (version || '').split('+').pop();

const pendingJobs = new Map();     // jobKey -> job whose published version isn't rebuilt

// Next to a target's rebuild date: its published version, if that one isn't
// rebuilt yet.
function pendingLabel(release, target) {
  const job = pendingJobs.get(jobKey(release, target));
  if (!job) return null;
  return el('span', {
    class: 'pending',
    text: `${versionCode(job.version)} pending`,
    title: `${job.version} is published but not rebuilt yet`
      + (job.has_rebuild ? '; the verdicts shown are from the last rebuilt snapshot' : ''),
  });
}

// ---- rebuild dates ----
// When rebuilderd last rebuilt a target is on its build record, not on the
// artifacts or the job, which only carry its build_id; snapshot.py collects
// the ones the rows point at into builds.json. Targets are drawn first and get
// their date when that lands.
function loadBuilds() {
  if (!buildsLoad) {
    buildsLoad = fetchData('builds.json').then((builds) => {
      buildsById = new Map(Object.entries(builds).map(([id, b]) => [Number(id), { id: Number(id), ...b }]));
      rebuiltSlots = rebuiltSlots.filter(([span, id]) => !fillRebuilt(span, id));
    }).catch((err) => { buildsLoad = null; throw err; });
  }
  return buildsLoad;
}

// "2026-10-09T10:03:10.937486194" -> "2026-10-09 10:03". Sliced, not parsed:
// the daemon sends no timezone, so a Date would reinterpret it as local time.
const buildTime = (t) => t.slice(0, 16).replace('T', ' ');

// Fills a target's "rebuilt …" label from its build, if that is in yet.
function fillRebuilt(span, id) {
  const b = buildsById.get(id);
  if (!b) return false;
  if (b.built_at) {
    span.textContent = `rebuilt ${buildTime(b.built_at)}`;
    span.setAttribute('title', `rebuild ${b.id}: started ${buildTime(b.started_at || b.built_at)}, finished ${buildTime(b.built_at)}`);
  } else if (b.started_at) {
    span.textContent = `rebuilding since ${buildTime(b.started_at)}`;
    span.setAttribute('title', `rebuild ${b.id}`);
  }
  return true;
}

// The label in a target's header; empty until its build is fetched.
function rebuiltLabel(id) {
  if (id == null) return null;
  const span = el('span', { class: 'rebuilt' });
  if (!fillRebuilt(span, id)) rebuiltSlots.push([span, id]);
  return span;
}

// All of a target's artifacts share one build; the newest id wins should a
// target ever straddle two.
const targetBuild = (pkgs) => pkgs.reduce((max, p) => (p.build_id != null && (max == null || p.build_id > max) ? p.build_id : max), null);

// Share of rebuilt artifacts that reproduced, as "99.9%". Not-yet-built ones
// are excluded rather than counted against the rate — they say nothing either
// way. Null when nothing has been rebuilt yet.
//
// Rounded down, never to nearest: 9,998 good of 10,000 is 99.9%, not 100.0%,
// so 100.0% only ever means every rebuilt artifact reproduced. Computed in
// whole tenths of a percent from the counts, so float error can't knock an
// exact value down a step (573 of 1,000 is 57.3%, not 57.2%).
function formatRate(c) {
  const rebuilt = c.GOOD + c.BAD + c.FAIL;
  if (!rebuilt) return null;
  const tenths = Math.floor((c.GOOD * 1000) / rebuilt);
  return `${Math.floor(tenths / 10)}.${tenths % 10}%`;
}

// ---- render ----
function countBar(c, cls) {
  const rate = formatRate(c);
  return el('div', { class: cls }, [
    el('span', { class: 'count good', text: `${c.GOOD} good` }),
    el('span', { class: 'count bad', text: `${c.BAD} bad` }),
    el('span', { class: 'count fail', text: `${c.FAIL} fail` }),
    el('span', { class: 'count unknown', text: `${c.UNKWN} unknown` }),
    rate == null ? null : el('span', { class: 'count repro', text: rate }),
  ]);
}

function renderOverview() {
  const overview = document.getElementById('overview');
  overview.innerHTML = '';
  const j = (dashboard && dashboard.jobs) || {};
  const queued = (j.running || 0) + (j.available || 0) + (j.pending || 0);

  let first;
  if (viewConf().lazy) {
    // Counting a lazy tab's artifacts would mean loading all of them, which is
    // what it exists to avoid; its targets' builds are the cheap summary.
    const jobs = releaseJobs();
    const c = tally(jobs);
    first = {
      name: 'Target builds',
      big: String(jobs.length),
      sub: `${c.GOOD} good · ${c.BAD} bad · ${c.FAIL} fail · ${c.UNKWN} not built yet`,
    };
  } else {
    const c = tally(releasePkgs());
    const total = c.GOOD + c.BAD + c.FAIL + c.UNKWN;
    first = {
      name: 'Reproducibility',
      big: formatRate(c) || '–',
      sub: `${c.GOOD} good · ${c.BAD} bad · ${c.FAIL} fail · ${c.UNKWN} unknown (${total})`,
    };
  }
  const pending = [...pendingJobs.values()].filter(inRelease).length;
  if (pending) first.sub += ` · ${pending} targets awaiting rebuild`;

  const items = [
    first,
    {
      // The daemon's dashboard has no per-release scope, so this one is not
      // filtered: it is the queue of every release together.
      name: releases.length > 1 ? 'Build queue (all releases)' : 'Build queue',
      big: String(queued),
      sub: `${j.running || 0} running · ${j.available || 0} available · ${j.pending || 0} pending`,
    },
  ];
  for (const it of items) {
    overview.appendChild(el('li', {}, [
      el('span', { class: 'stat-name', text: it.name }),
      el('span', { class: 'stat-percent', text: it.big }),
      el('span', { class: 'stat-breakdown', text: it.sub }),
    ]));
  }
}

function renderLinks(pkg) {
  if (!pkg.build_id) return null;
  const links = el('span', { class: 'pkg-links' });
  const add = (path, title, text) => links.appendChild(
    el('a', { href: `${API_BASE}${path}`, target: '_blank', rel: 'noreferrer', title, text })
  );
  add(`/api/v1/builds/${pkg.build_id}/log`, 'build log', 'log');
  // has_* on rows that took their verdict from an older rebuild
  if (pkg.artifact_id && (pkg.diffoscope_log_id != null || pkg.has_diffoscope))
    add(`/api/v1/builds/${pkg.build_id}/artifacts/${pkg.artifact_id}/diffoscope`, 'diffoscope', 'diff');
  if (pkg.artifact_id && (pkg.attestation_log_id != null || pkg.has_attestation))
    add(`/api/v1/builds/${pkg.build_id}/artifacts/${pkg.artifact_id}/attestation`, 'attestation', 'attest');
  return links;
}

function renderPkg(pkg) {
  const row = el('div', { class: 'pkg-row' }, [
    el('span', { class: `dot ${STATUS_LABEL[statusOf(pkg)]}` }),
    el('span', { class: 'pkg-name', text: pkg.name }),
    el('span', {
      class: 'pkg-version',
      text: pkg.version,
      title: pkg.verified_version ? `verdict from the rebuild of ${pkg.verified_version}` : null,
    }),
  ]);
  const links = renderLinks(pkg);
  if (links) row.appendChild(links);

  return el('li', {}, [row]);
}

// ---- results over time ----
// A stacked area of the verdict counts per day, so the height is everything
// tracked and each band is how much of it stands where. Good sits on the
// baseline, where its growth reads straight off the axis; unknown, the
// not-yet-rebuilt remainder, goes on top. That order also keeps green and red
// adjacent only where they separate under deuteranopia (checked, ΔE 9.5).

const SVG_NS = 'http://www.w3.org/2000/svg';
const TREND_W = 1000;
const TREND_H = 240;
const TREND_PAD = { top: 14, right: 118, bottom: 26, left: 56 };
const TREND_STACK = ['GOOD', 'BAD', 'FAIL', 'UNKWN']; // baseline up
// Bands thinner than this (viewBox units) get no end label, which would only
// collide with its neighbours; the legend, tooltip and table still carry it.
const TREND_LABEL_MIN = 15;

function svg(tag, attrs = {}, children = []) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'text') node.textContent = v;
    else if (v != null) node.setAttribute(k, v);
  }
  for (const child of [].concat(children)) if (child) node.appendChild(child);
  return node;
}

// A stats file is missing until snapshot.py has recorded that dataset
// once; that just means no chart, so failures resolve to null.
function loadTrendStats(file) {
  if (!trendStats.has(file)) {
    trendStats.set(file, fetch(file, { cache: 'no-cache' })
      .then((res) => (res.ok ? res.json() : null))
      .catch((err) => { console.error(err); return null; }));
  }
  return trendStats.get(file);
}

// Collector entries use lowercase keys; formatRate wants the status names.
function trendPoint(e) {
  const c = { GOOD: e.good || 0, BAD: e.bad || 0, FAIL: e.fail || 0, UNKWN: e.unknown || 0 };
  return {
    date: e.date, counts: c, total: c.GOOD + c.BAD + c.FAIL + c.UNKWN,
    rate: formatRate(c), t: Date.parse(`${e.date}T00:00:00Z`),
  };
}

const fmtCount = (n) => n.toLocaleString('en');

// A round axis top at or above max: 1, 2 or 5 times a power of ten per step,
// about four steps.
function niceScale(max) {
  if (max <= 0) return { top: 1, step: 1 };
  const raw = max / 4;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map((m) => m * pow).find((s) => s >= raw);
  return { top: Math.ceil(max / step) * step, step };
}

// Formatted in UTC: the collector dates its entries in UTC, and a local-time
// Date would put a day's point under the previous day west of Greenwich.
function shortDate(t) {
  return new Date(t).toLocaleDateString('en', { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

function renderTrendTooltip(tip, p) {
  tip.innerHTML = '';
  tip.appendChild(el('div', { class: 'trend-tip-date', text: p.date }));
  tip.appendChild(el('div', {}, [el('strong', { text: fmtCount(p.total) }), ' total']));
  // top of the stack first, so the rows read in the order the bands sit
  for (const s of [...TREND_STACK].reverse()) {
    tip.appendChild(el('div', { class: 'trend-tip-row' }, [
      el('span', { class: `trend-key ${STATUS_LABEL[s]}` }),
      el('strong', { text: fmtCount(p.counts[s]) }), ` ${STATUS_LABEL[s]}`,
    ]));
  }
  if (p.rate != null) tip.appendChild(el('div', { class: 'trend-tip-rate' }, [
    el('strong', { text: p.rate }), ' of rebuilt reproducible',
  ]));
}

function renderTrendChart(points) {
  const x0 = TREND_PAD.left;
  const x1 = TREND_W - TREND_PAD.right;
  const y0 = TREND_H - TREND_PAD.bottom;
  const y1 = TREND_PAD.top;
  const tMin = points[0].t;
  const tMax = points[points.length - 1].t;
  // a lone day sits mid-plot instead of dividing by a zero-length range
  const xOf = (t) => (tMax === tMin ? (x0 + x1) / 2 : x0 + ((t - tMin) / (tMax - tMin)) * (x1 - x0));
  const scale = niceScale(Math.max(...points.map((p) => p.total)));
  const yOf = (n) => y0 - (n / scale.top) * (y0 - y1);

  const chart = svg('svg', {
    class: 'trend-svg', viewBox: `0 0 ${TREND_W} ${TREND_H}`, role: 'img', tabindex: '0',
    'aria-label': `Results per day by verdict, stacked, ${points[0].date} to ${points[points.length - 1].date}. `
      + 'Use the arrow keys to step through days; the table below lists every value.',
  });

  for (let v = 0; v <= scale.top; v += scale.step) {
    const y = yOf(v);
    chart.appendChild(svg('line', { class: 'trend-grid', x1: x0, x2: x1, y1: y, y2: y }));
    chart.appendChild(svg('text', { class: 'trend-axis', x: x0 - 8, y: y + 4, 'text-anchor': 'end', text: fmtCount(v) }));
  }

  // At most ~6 date ticks, picked from the recorded days so each sits on a point.
  const step = Math.max(1, Math.ceil(points.length / 6));
  for (let i = 0; i < points.length; i += step) {
    chart.appendChild(svg('text', {
      class: 'trend-axis', x: xOf(points[i].t), y: y0 + 18, 'text-anchor': 'middle', text: shortDate(points[i].t),
    }));
  }

  // An area needs two x positions, so a lone day becomes a 24-unit column.
  const mid = xOf(points[0].t);
  const cols = points.length > 1
    ? points.map((p) => ({ x: xOf(p.t), p }))
    : [{ x: mid - 12, p: points[0] }, { x: mid + 12, p: points[0] }];
  const f = (n) => n.toFixed(1);

  let below = cols.map(() => 0);
  const ends = [];
  for (const s of TREND_STACK) {
    const above = cols.map((c, i) => below[i] + c.p.counts[s]);
    if (cols.some((c) => c.p.counts[s] > 0)) {
      const top = cols.map((c, i) => `${f(c.x)},${f(yOf(above[i]))}`);
      const bottom = cols.map((c, i) => `${f(c.x)},${f(yOf(below[i]))}`).reverse();
      chart.appendChild(svg('path', {
        class: `trend-band ${STATUS_LABEL[s]}`, d: `M${top.join('L')}L${bottom.join('L')}Z`,
      }));
      const n = cols.length - 1;
      ends.push({ s, yTop: yOf(above[n]), yBottom: yOf(below[n]), count: cols[n].p.counts[s] });
    }
    below = above;
  }

  // Latest count of each band, beside where the band ends.
  for (const e of ends) {
    if (e.yBottom - e.yTop < TREND_LABEL_MIN) continue;
    chart.appendChild(svg('text', {
      class: 'trend-end', x: x1 + 8, y: (e.yTop + e.yBottom) / 2 + 4,
      text: `${fmtCount(e.count)} ${STATUS_LABEL[e.s]}`,
    }));
  }

  const cross = svg('line', { class: 'trend-cross', y1: y1, y2: y0, visibility: 'hidden' });
  chart.appendChild(cross);

  const wrap = el('div', { class: 'trend-chart' }, [chart]);
  const tip = el('div', { class: 'trend-tip', hidden: '' });
  wrap.appendChild(tip);

  let active = -1;
  const show = (i) => {
    active = i;
    const p = points[i];
    const x = xOf(p.t);
    cross.setAttribute('x1', x);
    cross.setAttribute('x2', x);
    cross.setAttribute('visibility', 'visible');
    renderTrendTooltip(tip, p);
    tip.hidden = false;
    // viewBox units -> CSS pixels; flip to the left past the middle so the
    // tooltip never hangs off the right edge
    const width = chart.getBoundingClientRect().width;
    const left = x * (width / TREND_W);
    tip.style.left = x > TREND_W / 2 ? '' : `${left + 12}px`;
    tip.style.right = x > TREND_W / 2 ? `${width - left + 12}px` : '';
  };
  const hide = () => {
    active = -1;
    cross.setAttribute('visibility', 'hidden');
    tip.hidden = true;
  };

  // The crosshair snaps to the nearest recorded day, so the pointer never has
  // to land on the 2px line itself.
  chart.addEventListener('pointermove', (e) => {
    const rect = chart.getBoundingClientRect();
    const x = ((e.clientX - rect.left) / rect.width) * TREND_W;
    let best = 0;
    for (let i = 1; i < points.length; i++) {
      if (Math.abs(xOf(points[i].t) - x) < Math.abs(xOf(points[best].t) - x)) best = i;
    }
    if (best !== active) show(best);
  });
  chart.addEventListener('pointerleave', hide);
  chart.addEventListener('blur', hide);
  chart.addEventListener('focus', () => show(points.length - 1));
  chart.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const from = active < 0 ? points.length - 1 : active;
    show(Math.min(points.length - 1, Math.max(0, from + (e.key === 'ArrowRight' ? 1 : -1))));
  });

  return wrap;
}

// Every value the chart shows, reachable without hovering. Newest first.
function renderTrendTable(points) {
  const head = el('tr', {}, ['Date', 'Total', 'Good', 'Bad', 'Fail', 'Unknown', 'Reproducible']
    .map((h) => el('th', { text: h })));
  const rows = [...points].reverse().map((p) => el('tr', {}, [
    el('td', { text: p.date }),
    el('td', { text: fmtCount(p.total) }),
    ...TREND_STACK.map((s) => el('td', { text: fmtCount(p.counts[s]) })),
    el('td', { text: p.rate == null ? '–' : p.rate }),
  ]));
  return el('details', { class: 'trend-table' }, [
    el('summary', { text: 'Show as table' }),
    el('table', {}, [el('thead', {}, [head]), el('tbody', {}, rows)]),
  ]);
}

// Each dataset has its own file, so a slow one can land after the reader has
// switched away; it's dropped then rather than drawn under the wrong dataset.
function renderTrend(view, release, stats) {
  const section = document.getElementById('trend');
  if (!section || view !== currentView || release !== currentRelease) return;
  section.innerHTML = '';
  const conf = TRENDS[view];
  // Only entries of the release the file is for: older files carry entries of
  // a release they tracked before, which are a different package set.
  const entries = ((stats && stats.points) || []).filter((e) => !e.release || e.release === release);
  const points = entries.map(trendPoint).filter((p) => p.total > 0 && !Number.isNaN(p.t));
  if (!conf || !points.length) { section.hidden = true; return; }

  section.appendChild(el('div', { class: 'trend-header' }, [
    el('h2', { class: 'trend-title', text: `Results over time · ${release ? `${releaseLabel(release)} ` : ''}${conf.noun}` }),
    el('span', {
      class: 'trend-sub',
      text: `recorded daily · ${points.length} day${points.length === 1 ? '' : 's'}`,
    }),
  ]));
  // Swatches mirror the bands, in stack order; the names stay in ink.
  const legend = el('ul', { class: 'trend-legend' }, TREND_STACK.map((s) => el('li', {}, [
    el('span', { class: `trend-swatch ${STATUS_LABEL[s]}` }), STATUS_LABEL[s],
  ])));
  const body = el('div', { class: 'trend-body' }, [legend, renderTrendChart(points), renderTrendTable(points)]);
  section.appendChild(body);
  section.hidden = false;
}

// ---- rebuild instructions ----
// openwrt-rebuilder writes its artifacts to --output and compares nothing
// itself, so anyone can redo a rebuild here without running a rebuilderd
// instance and diff the result against downloads.openwrt.org.

// The release ids come from rebuilderd's sync config, which names them after
// the git ref ("main", "openwrt-24.10", "v24.10.0"); --release wants the
// OpenWrt version behind it ("SNAPSHOT", "24.10-SNAPSHOT", "24.10.0").
function releaseArg(release) {
  if (!release || release === 'SNAPSHOT' || release === 'main') return 'SNAPSHOT';
  if (release.startsWith('openwrt-')) return `${release.slice('openwrt-'.length)}-SNAPSHOT`;
  return release.replace(/^v/, '');
}

// …and the directory that release publishes under, same mapping upstream's
// importer uses to build the URLs it syncs from.
function releasePath(release) {
  const version = releaseArg(release);
  return version === 'SNAPSHOT' ? 'snapshots' : `releases/${version}`;
}

// How a release is named on the page: the version OpenWrt publishes it as,
// "25.12-SNAPSHOT" rather than the git ref "openwrt-25.12".
const releaseLabel = (release) => (release ? releaseArg(release) : '(no release)');

function shellLines(...lines) {
  return lines.join(' \\\n    ');
}

// What it takes to recreate this group's files. Every kind comes out of the
// same whole-target build, so the command is the target's either way; only
// where to compare against differs.
function rebuildInfo(target, release) {
  if (!target || !release) return null;
  const conf = viewConf();
  const published = `${DOWNLOADS_URL}/${releasePath(release)}/targets/${target}/${conf.path}`;
  return {
    note: 'Rebuilds the whole target from source the way the buildbots do: openwrt.git at the '
      + 'published commit, feeds and .config restored from the target\'s buildinfo. One run '
      + 'produces its firmware images, packages and kmods alike.',
    cmd: `git clone ${REBUILDER_REPO}\ncd openwrt-rebuilder\n` + shellLines(
      'uv run openwrt-rebuilder firmware',
      `--target ${target}`,
      `--release ${releaseArg(release)}`,
      '--output ./out',
    ),
    published,
    publishedLabel: `the published ${conf.label.toLowerCase()} of ${target}`,
  };
}

function renderRebuild(target, release) {
  const info = rebuildInfo(target, release);
  if (!info) return null;
  return el('details', { class: 'rebuild' }, [
    el('summary', { class: 'rebuild-title', text: 'Rebuild locally' }),
    el('div', { class: 'rebuild-body' }, [
      el('p', { class: 'rebuild-note', text: info.note }),
      el('pre', { class: 'rebuild-cmd' }, [el('code', { text: info.cmd })]),
      el('p', { class: 'rebuild-note' }, [
        'Needs ',
        el('a', { href: 'https://docs.astral.sh/uv/', target: '_blank', rel: 'noreferrer', text: 'uv' }),
        ' and the usual OpenWrt build dependencies. The result lands in ',
        el('code', { text: './out' }),
        ' — compare it against ',
        el('a', { href: info.published, target: '_blank', rel: 'noreferrer', text: info.publishedLabel }),
        ' with ',
        el('code', { text: 'diffoscope' }),
        '.',
      ]),
    ]),
  ]);
}

// good/bad/fail/unknown lists. Bad opens by default (the actionable bucket);
// the rest stay collapsed unless a search is active.
function renderStatusGroups(pkgs) {
  const cmp = (SORTS.find((s) => s.id === sort) || SORTS[0]).cmp;
  const buckets = { GOOD: [], BAD: [], FAIL: [], UNKWN: [] };
  for (const p of pkgs) buckets[statusOf(p)].push(p);
  const out = [];
  for (const status of STATUS_ORDER) {
    const list = buckets[status].sort(cmp);
    if (!list.length) continue;
    const cls = STATUS_LABEL[status];
    const attrs = { class: `status-group ${cls}` };
    if (search || filtering() || status === 'BAD') attrs.open = '';
    out.push(el('details', attrs, [
      el('summary', { class: `status-group-title ${cls}`, text: `${cls} (${list.length})` }),
      el('ul', { class: 'pkg-list' }, list.map(renderPkg)),
    ]));
  }
  return out;
}

// A release's collapsible panel; the first one starts open.
function renderSuite(release, i, counts) {
  const suite = el('details', { class: 'suite', id: `release-${release}` });
  if (i === 0 || search) suite.setAttribute('open', '');
  suite.appendChild(el('summary', { class: 'suite-header' }, [el('h2', { class: 'suite-title', text: releaseLabel(release) }), counts]));
  return suite;
}

// The inside of an opened target: how to rebuild it, then its status lists.
function renderTargetBody(target, release, pkgs) {
  const body = el('div', { class: 'subgroup-body' });
  const rebuild = renderRebuild(target, release);
  if (rebuild) body.appendChild(rebuild);
  for (const group of renderStatusGroups(pkgs)) body.appendChild(group);
  return body;
}

// The current tab's rows and jobs, of the selected release.
const releasePkgs = () => allPkgs.filter(inRelease);
const releaseJobs = () => (sources || []).filter(inRelease);

function render() {
  rebuiltSlots = []; // the tree they were in is about to be replaced
  if (viewConf().lazy) renderLazy();
  else renderEager();
}

function renderEager() {
  const content = document.getElementById('content');
  const count = document.getElementById('search-count');
  content.innerHTML = '';

  const pkgs = releasePkgs();
  const shown = pkgs.filter(visible);
  count.textContent = search || filtering()
    ? `${shown.length} of ${pkgs.length}` : `${pkgs.length} results`;

  if (!shown.length) {
    const why = search ? `No matches for "${search}".` : 'Nothing with the selected statuses.';
    content.appendChild(el('p', { class: 'loading', text: pkgs.length ? why : 'No results yet.' }));
    return;
  }

  groupBy(shown, (p) => p.release || '').forEach(([release, relPkgs], i) => {
    const suite = renderSuite(release, i, countBar(tally(relPkgs), 'suite-counts'));
    const body = el('div', { class: 'suite-body' });
    for (const [target, targetPkgs] of sortGroups(groupBy(relPkgs, (p) => p.architecture || '(none)'))) {
      const c = tally(targetPkgs);
      const sub = el('details', { class: 'subgroup' });
      if (search || filtering() || c.BAD) sub.setAttribute('open', '');
      sub.appendChild(el('summary', { class: 'subgroup-title' }, [
        el('span', { class: 'subgroup-name', text: target }),
        rebuiltLabel(targetBuild(targetPkgs)),
        pendingLabel(release, target),
        countBar(c, 'subgroup-counts'),
      ]));
      sub.appendChild(renderTargetBody(target, release, targetPkgs));
      body.appendChild(sub);
    }
    suite.appendChild(body);
    content.appendChild(suite);
  });
}

// Targets come from their jobs, and each one's rows only once it is opened.
// Search and the status filter can only look inside targets already loaded, so
// an unloaded target stays listed either way — its rows might match once they
// are in — and the count says how many were actually searched.
function lazyListed(view) {
  const q = search.toLowerCase();
  return releaseJobs().filter((job) => {
    const rows = loadedTargets.get(targetKey(view, job));
    if (rows) return rows.some(visible);
    return !search || job.name.toLowerCase().includes(q);
  });
}

function renderLazyCount(view) {
  const jobs = releaseJobs();
  const loaded = jobs.filter((job) => loadedTargets.has(targetKey(view, job))).length;
  document.getElementById('search-count').textContent = search || filtering()
    ? `${lazyListed(view).length} of ${jobs.length} targets (${loaded} loaded and filtered)`
    : `${jobs.length} targets`;
}

function renderLazy() {
  const content = document.getElementById('content');
  content.innerHTML = '';
  const view = currentView;
  const listed = lazyListed(view);
  renderLazyCount(view);

  if (!listed.length) {
    const why = search ? `No matches for "${search}".` : 'Nothing with the selected statuses.';
    content.appendChild(el('p', { class: 'loading', text: releaseJobs().length ? why : 'No targets yet.' }));
    return;
  }

  groupBy(listed, (job) => job.release || '').forEach(([release, relJobs], i) => {
    const suite = renderSuite(release, i, el('div', { class: 'suite-counts' }, [
      el('span', { class: 'count', text: `${relJobs.length} targets` }),
    ]));
    const body = el('div', { class: 'suite-body' });
    const cmp = (SORTS.find((s) => s.id === sort) || SORTS[0]).cmp;
    for (const job of [...relJobs].sort(cmp)) body.appendChild(renderLazyTarget(view, job));
    suite.appendChild(body);
    content.appendChild(suite);
  });
}

// Before loading, a target's header carries its job's build status; after, the
// same counts an eager tab shows. Opening it the first time fetches the rows
// and swaps in the loaded version, left open.
function renderLazyTarget(view, job) {
  const rows = loadedTargets.get(targetKey(view, job));
  const shown = rows && rows.filter(visible);
  const sub = el('details', { class: 'subgroup' });
  const st = statusOf(job);
  const summary = rows
    ? countBar(tally(shown), 'subgroup-counts')
    : el('div', { class: 'subgroup-counts' }, [
      el('span', { class: `count ${STATUS_LABEL[st]}`, text: `build ${st === 'UNKWN' ? 'pending' : STATUS_LABEL[st]}` }),
      el('span', { class: 'count', text: 'open to load' }),
    ]);
  sub.appendChild(el('summary', { class: 'subgroup-title' }, [
    el('span', { class: 'subgroup-name', text: job.name }), rebuiltLabel(job.build_id),
    pendingLabel(job.release, job.name), summary,
  ]));

  if (rows) {
    if ((search || filtering()) && shown.length) sub.setAttribute('open', '');
    sub.appendChild(renderTargetBody(job.name, job.release, shown));
    return sub;
  }

  const body = el('div', { class: 'subgroup-body' }, [el('p', { class: 'loading', text: 'Loading…' })]);
  sub.appendChild(body);
  sub.addEventListener('toggle', () => {
    if (!sub.open) return;
    loadTarget(view, job).then(() => {
      if (view !== currentView) return;
      const fresh = renderLazyTarget(view, job);
      fresh.setAttribute('open', '');
      sub.replaceWith(fresh);
      renderLazyCount(view);
    }).catch((err) => {
      console.error(err);
      body.innerHTML = '';
      body.appendChild(el('div', { class: 'error', text: `Failed to load: ${err.message} — close and reopen to retry.` }));
    });
  });
  return sub;
}

// ---- url state ----
// The selected view and the search term live in the query string, so a
// filtered view can be bookmarked or shared. Defaults are left out to keep the
// bare URL clean.
function readState() {
  const params = new URLSearchParams(location.search);
  const view = params.get('view');
  currentView = VIEWS.some((v) => v.id === view) ? view : VIEWS[0].id;
  // Checked against the snapshot's releases once those are in (pickRelease).
  currentRelease = (params.get('release') || '').trim() || releases[0] || '';
  const s = params.get('sort');
  if (SORTS.some((o) => o.id === s)) sort = s;
  // ?status=bad,fail — unknown names are ignored, and an empty result falls
  // back to showing everything rather than an empty page.
  const wanted = (params.get('status') || '').split(',')
    .map((name) => STATUS_ORDER.find((st) => STATUS_LABEL[st] === name.trim()))
    .filter(Boolean);
  shownStatuses = new Set(wanted.length ? wanted : STATUS_ORDER);
  search = (params.get('q') || '').trim();
}

// Switching view is a navigation (pushState); typing only rewrites the
// current entry, otherwise every keystroke would land in the history.
function writeState({ push = false } = {}) {
  const params = new URLSearchParams();
  if (currentView !== VIEWS[0].id) params.set('view', currentView);
  if (currentRelease && currentRelease !== releases[0]) params.set('release', currentRelease);
  if (sort !== SORTS[0].id) params.set('sort', sort);
  if (filtering()) params.set('status', STATUS_ORDER.filter((s) => shownStatuses.has(s)).map((s) => STATUS_LABEL[s]).join(','));
  if (search) params.set('q', search);
  const qs = params.toString();
  const url = qs ? `${location.pathname}?${qs}` : location.pathname;
  if (url === location.pathname + location.search) return;
  history[push ? 'pushState' : 'replaceState'](null, '', url);
}

function onPopState() {
  const prev = currentView;
  const prevRelease = currentRelease;
  readState();
  if (releases.length) pickRelease();
  const input = document.getElementById('search');
  if (input) input.value = search;
  renderViewButtons();
  renderReleaseButtons();
  renderSortButtons();
  renderStatusButtons();
  if (currentView !== prev) showView();
  else if (currentRelease !== prevRelease) showRelease();
  else if (viewReady) render();
}

// ---- controls ----
function renderViewButtons() {
  const group = document.getElementById('distro-buttons');
  group.innerHTML = '';
  for (const v of VIEWS) {
    const btn = el('button', {
      class: `distro-btn${v.id === currentView ? ' active' : ''}`,
      type: 'button',
      text: v.label,
    });
    btn.addEventListener('click', () => {
      if (currentView === v.id) return;
      currentView = v.id;
      writeState({ push: true });
      renderViewButtons();
      showView();
    });
    group.appendChild(btn);
  }
}

// The release switch. Hidden while there is only one release to show.
function renderReleaseButtons() {
  const group = document.getElementById('release-buttons');
  if (!group) return;
  group.innerHTML = '';
  group.hidden = releases.length < 2;
  for (const r of releases) {
    const btn = el('button', {
      class: `distro-btn${r === currentRelease ? ' active' : ''}`,
      type: 'button',
      text: releaseLabel(r),
      title: r === releaseLabel(r) ? null : `rebuilderd release ${r}`,
    });
    btn.addEventListener('click', () => {
      if (currentRelease === r) return;
      currentRelease = r;
      writeState({ push: true });
      renderReleaseButtons();
      showRelease();
    });
    group.appendChild(btn);
  }
}

// Every tab already holds all releases, so switching is a redraw, no fetch;
// only the chart is a file of its own.
function showRelease() {
  showTrend();
  if (!viewReady) return;
  renderOverview();
  render();
  loadBuilds().catch((err) => console.error(err));
}

// The releases come from meta.json, already in the order to list them, or else
// from the jobs. A release in the URL that the snapshot doesn't have (one no
// longer rebuilt, say) falls back to the default.
function setReleases(meta, jobs) {
  const fromJobs = [...new Set((jobs || []).map((j) => j.release || ''))].sort();
  releases = (meta && meta.releases && meta.releases.length) ? meta.releases : fromJobs;
  statsFiles = (meta && meta.stats) || {};
  pickRelease();
  renderReleaseButtons();
}

function pickRelease() {
  if (!releases.includes(currentRelease)) currentRelease = releases[0] || '';
}

// The chart of the current tab and release, if snapshot.py has recorded one.
function showTrend() {
  const section = document.getElementById('trend');
  if (section) section.hidden = true;
  const view = currentView;
  const release = currentRelease;
  const file = TRENDS[view] && (statsFiles[release] || {})[view];
  if (file) loadTrendStats(file).then((s) => renderTrend(view, release, s));
}

// One latching toggle per verdict, all on by default. Turning the last one off
// would leave an empty page with no way back other than another click, so the
// last one on refuses to turn off.
function renderStatusButtons() {
  const group = document.getElementById('status-buttons');
  if (!group) return;
  group.innerHTML = '';
  for (const status of STATUS_ORDER) {
    const cls = STATUS_LABEL[status];
    const on = shownStatuses.has(status);
    const only = on && shownStatuses.size === 1;
    const btn = el('button', {
      class: `status-btn${on ? ' active' : ''}`,
      type: 'button',
      'aria-pressed': on ? 'true' : 'false',
      title: only ? `showing ${cls} only` : `${on ? 'hide' : 'show'} ${cls}`,
    }, [el('span', { class: `dot ${cls}` }), cls]);
    btn.addEventListener('click', () => {
      if (on && only) return;
      if (on) shownStatuses.delete(status);
      else shownStatuses.add(status);
      writeState();
      renderStatusButtons();
      if (viewReady) render();
    });
    group.appendChild(btn);
  }
}

// Sorting only reorders the already-rendered leaf lists, so it re-renders in
// place — no refetch, and the URL is rewritten (not pushed) like the search.
function renderSortButtons() {
  const group = document.getElementById('sort-buttons');
  if (!group) return;
  group.innerHTML = '';
  for (const s of SORTS) {
    const btn = el('button', {
      class: `sort-btn${s.id === sort ? ' active' : ''}`,
      type: 'button',
      text: s.label,
    });
    btn.addEventListener('click', () => {
      if (sort === s.id) return;
      sort = s.id;
      writeState();
      renderSortButtons();
      if (viewReady) render();
    });
    group.appendChild(btn);
  }
}

// Loads what the current tab needs (each tab's data is fetched once and kept)
// and draws it. The chart is fetched on its own and may land first. Whatever
// arrives after the reader has moved to another tab is left alone rather than
// drawn over it.
function showView() {
  // The previous tab's chart goes right away, not when this one's arrives.
  const trendSection = document.getElementById('trend');
  if (trendSection) trendSection.hidden = true;
  const view = currentView;
  // The chart's file depends on the release, which meta.json lists.
  metaLoad.then(() => { if (view === currentView && releases.length) showTrend(); });

  const conf = viewConf();
  viewReady = false;
  document.getElementById('overview').innerHTML = '<li class="loading">Loading…</li>';
  const content = document.getElementById('content');
  content.innerHTML = '<p class="loading">Loading…</p>';
  document.getElementById('search-count').textContent = '';

  // Every tab wants the jobs, which say which targets are pending; only the
  // lazy one can't do without them.
  const jobs = loadSources();
  const data = conf.lazy ? jobs : loadViewRows(view);
  Promise.all([data, metaLoad, jobs.catch((err) => console.error(err))]).then(([d, meta, js]) => {
    if (view !== currentView) return;
    if (conf.lazy) sources = d;
    else allPkgs = d;
    dashboard = meta && meta.dashboard;
    if (!releases.length) {
      // The first time in: now the releases are known, and so is the default
      // one the URL leaves out.
      setReleases(meta, js || (conf.lazy ? d : allPkgs));
      writeState();
      showTrend();
    }
    viewReady = true;
    renderOverview();
    render();
    // After drawing, not before: the dates fill in when they arrive. Not
    // fatal either, a target just goes without its date.
    loadBuilds().catch((err) => console.error(err));
  }).catch((err) => {
    console.error(err);
    if (view !== currentView) return;
    content.innerHTML = '';
    content.appendChild(el('div', { class: 'error', text: `Failed to load: ${err.message}` }));
  });
}

// "2026-10-08T12:30:04+00:00" -> "2026-10-08 12:30 UTC". Sliced, not parsed:
// snapshot.py always writes UTC, and the page shouldn't restate it in a local
// timezone the reader didn't ask for.
function snapshotTime(iso) {
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

// When the data was taken. Should cron have stopped, the page keeps serving
// the last snapshot, so one more than two intervals old says so.
function renderGenerated(meta) {
  const node = document.getElementById('generated');
  if (!node) return;
  if (!meta || !meta.generated) {
    node.textContent = 'No snapshot yet: run snapshot.py to create one.';
    return;
  }
  const ageMin = (Date.now() - Date.parse(meta.generated)) / 60000;
  const stale = ageMin > 2 * SNAPSHOT_INTERVAL_MIN;
  node.classList.toggle('stale', stale);
  node.textContent = `Snapshot of ${snapshotTime(meta.generated)} · `
    + (stale ? `not refreshed for ${Math.floor(ageMin / 60)} hours` : 'refreshed hourly');
}

function load() {
  // When the snapshot was taken, plus the daemon's dashboard as of then. Not
  // fatal on its own: without it we lose the queue stats and the timestamp,
  // and the tree still stands. The dashboard covers the whole distribution,
  // every kind together, since the daemon has no finer scope for it.
  metaLoad = fetchData('meta.json')
    .catch((err) => { console.error(err); return null; });
  metaLoad.then(renderGenerated);
  showView();
}

function main() {
  readState();
  renderViewButtons();
  renderReleaseButtons();
  renderSortButtons();
  renderStatusButtons();
  const input = document.getElementById('search');
  if (input) {
    input.value = search;
    input.addEventListener('input', (e) => {
      search = (e.target.value || '').trim();
      writeState();
      if (viewReady) render();
    });
  }
  window.addEventListener('popstate', onPopState);
  load();
}

main();
