// Behaviour + retention + marketing view over the UsageEvent stream (see telemetry), for the CRM dashboard.
// One identical file per product backend (analysis copied from NestHR); the product's side is utils/crmReportConfig.
//   app.use("/api/crm/insights", tele.guard, require("./utils/usageInsights")(require("./utils/crmReportConfig")));
//   GET /api/crm/insights?platform=all|web|app&window=<minutes>&tenantId=<company id>&userId=<user id>
// `analyse` is pure (events in, report out) so scripts/test-insights.js can check the maths without a database.
// Time on a screen = the gaps between a person's consecutive events, ignoring gaps over IDLE (they walked away).
const mongoose = require("mongoose");
const express = require("express");

const MIN = 60000;
const DAY = 86400000;
const WEEK = 7 * DAY;
const KEEP = 90 * DAY; // how long telemetry.js keeps events
const IDLE = 10 * MIN; // a longer silence is not counted as time spent
const SESSION_GAP = 30 * MIN; // a longer silence starts a new visit
const IST = 5.5 * 3600000;

const bump = (o, k, n = 1) => (o[k] = (o[k] || 0) + n);
const top = (o, n) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, n).map(([name, count]) => ({ name, count }));
const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const secs = (ms) => (ms == null ? null : Math.round(ms / 1000));
const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : null);
const dayOf = (t) => Math.floor((t + IST) / DAY); // IST calendar day number
const dayIso = (d) => new Date(d * DAY).toISOString().slice(0, 10);
const lazy = (map, key, make) => {
  let v = map.get(key);
  if (!v) map.set(key, (v = make()));
  return v;
};

// Weekly cohorts: of everyone first seen in week X, how many came back 1, 2, 3... weeks later.
const cohorts = (daysByKey, now) => {
  const nowDay = dayOf(now);
  const rows = new Map();
  for (const days of daysByKey.values()) {
    const first = Math.min(...days);
    const back = Math.floor((nowDay - first) / 7);
    const row = lazy(rows, back, () => ({ size: 0, weeks: Array(back + 1).fill(0) }));
    row.size++;
    for (const w of new Set([...days].map((d) => Math.floor((d - first) / 7)))) row.weeks[w]++;
  }
  // The newest week is still running for most members, so it is sent as `partial` and never read as a drop.
  return [...rows].sort((a, b) => b[0] - a[0]).map(([back, r]) => ({
    from: dayIso(nowDay - back * 7 - 6), to: dayIso(nowDay - back * 7), size: r.size,
    weeks: r.weeks.map((n, w) => ({ n, pct: pct(n, r.size), partial: w === back })),
  }));
};
// "Came back N or more days after the first visit", over people whose first visit is at least N days old.
const cameBack = (daysByKey, now, n) => {
  let base = 0, back = 0;
  for (const days of daysByKey.values()) {
    const first = Math.min(...days);
    if (dayOf(now) - first < n) continue;
    base++;
    if (Math.max(...days) - first >= n) back++;
  }
  return { base, back, pct: pct(back, base) };
};

// `events`: any (async) iterable sorted by ts. `windowMs`: the period the behaviour numbers cover;
// retention and the previous-period comparison use everything that is passed in.
async function analyse(events, { now = Date.now(), windowMs = 30 * DAY, hideRoles = [] } = {}) {
  const from = now - windowMs;
  const prevFrom = from - windowMs;
  const open = new Map(); // user|platform -> { last, session, visit }
  const screens = new Map(), actions = new Map(), people = new Map(), companies = new Map(), days = new Map();
  const userDays = new Map(), companyDays = new Map();
  const flows = {}, clicks = new Map();
  const heat = Array.from({ length: 7 }, () => Array(24).fill(0)); // [Mon..Sun][hour] IST
  const sum = { sessions: 0, bounced: 0, ms: 0, screens: 0, actions: 0, clicks: 0, failed: 0 };
  const prev = { users: new Set(), sessions: 0, ms: 0 };
  const sessionMs = [];
  let first = null;

  const screenOf = (p) => lazy(screens, p, () => ({ views: 0, users: new Set(), companies: new Set(), visits: [], ms: 0, exits: 0, errors: 0, actions: {}, clicks: {} }));
  const closeVisit = (st, exit) => {
    if (!st.visit) return;
    if (st.visit.inWindow) {
      const s = screenOf(st.visit.path);
      s.visits.push(st.visit.ms);
      if (exit) s.exits++;
    }
    st.visit = null;
  };
  const closeSession = (st) => {
    closeVisit(st, true);
    const s = st.session;
    if (s && s.start >= from) {
      sum.sessions++;
      sum.ms += s.ms;
      sum.screens += s.screens;
      if (s.screens <= 1 && !s.actions) sum.bounced++;
      sessionMs.push(s.ms);
    } else if (s && s.start >= prevFrom) {
      prev.sessions++;
      prev.ms += s.ms;
    }
    st.session = null;
  };

  for await (const e of events) {
    if (!e.userId) continue; // not signed in: nothing to tie a journey to
    const t = +e.ts;
    first ??= t;
    const inWindow = t >= from;
    const day = dayOf(t);
    lazy(userDays, e.userId, () => new Set()).add(day);
    if (e.tenantId) lazy(companyDays, e.tenantId, () => new Set()).add(day);
    if (!inWindow && t >= prevFrom) prev.users.add(e.userId);

    const st = lazy(open, `${e.userId}|${e.platform}`, () => ({ last: 0, session: null, visit: null }));
    const gap = st.last ? t - st.last : Infinity;
    if (gap > SESSION_GAP) closeSession(st);
    const newSession = !st.session;
    st.session ??= { start: t, ms: 0, screens: 0, actions: 0 };
    const spent = st.visit && gap <= IDLE ? Math.max(0, gap) : 0;
    if (spent) {
      st.visit.ms += spent;
      st.session.ms += spent;
    }
    st.last = t;

    if (inWindow) {
      const p = lazy(people, e.userId, () => ({ first: t, ms: 0, views: 0, actions: 0, clicks: 0, sessions: 0, screenMs: {}, days: new Set(), platforms: new Set() }));
      if (e.userName) p.name = e.userName;
      if (e.userEmail) p.email = e.userEmail;
      if (e.role) p.role = e.role;
      if (e.tenantId) p.companyId = e.tenantId;
      if (e.tenantName) p.company = e.tenantName;
      if (e.source) p.source ??= e.source;
      p.platforms.add(e.platform);
      p.days.add(day);
      p.last = t;
      if (newSession) p.sessions++;
      const d = lazy(days, day, () => ({ users: new Set(), ms: 0 }));
      d.users.add(e.userId);
      d.ms += spent;
      p.ms += spent;
      if (st.visit) {
        bump(p.screenMs, st.visit.path, spent);
        if (spent) screenOf(st.visit.path).ms += spent;
      }
      const c = e.tenantId && lazy(companies, e.tenantId, () => ({ users: new Set(), team: new Set(), ms: 0, views: 0, actions: 0, screens: {}, last: 0, name: undefined, source: undefined }));
      if (c) {
        c.users.add(e.userId);
        if (!hideRoles.includes(e.role)) c.team.add(e.userId); // members, patients... are not the client's team
        c.ms += spent;
        c.last = t;
        c.name = e.tenantName || c.name;
        c.source ??= e.source;
      }

      if (e.type === "page") {
        const s = screenOf(e.path);
        s.views++;
        s.users.add(e.userId);
        if (e.tenantId) s.companies.add(e.tenantId);
        if (st.visit && st.visit.path !== e.path) bump(flows, `${st.visit.path}\n${e.path}`);
        p.views++;
        if (c) {
          c.views++;
          bump(c.screens, e.path);
        }
        const l = new Date(t + IST);
        heat[(l.getUTCDay() + 6) % 7][l.getUTCHours()]++;
      } else if (e.type === "action") {
        const a = lazy(actions, e.label, () => ({ count: 0, failed: 0, users: new Set(), companies: new Set(), took: [], on: {}, last: 0 }));
        a.count++;
        a.users.add(e.userId);
        if (e.tenantId) a.companies.add(e.tenantId);
        a.last = t;
        if (e.status >= 400) {
          a.failed++;
          sum.failed++;
        } else if (st.visit) a.took.push(st.visit.ms); // active time from opening the screen to getting it done
        if (st.visit) {
          bump(a.on, st.visit.path);
          bump(screenOf(st.visit.path).actions, e.label);
        }
        sum.actions++;
        p.actions++;
        if (c) c.actions++;
      } else if (e.type === "click") {
        const k = lazy(clicks, `${e.path}\n${e.label}`, () => ({ count: 0, users: new Set() }));
        k.count++;
        k.users.add(e.userId);
        bump(screenOf(e.path).clicks, e.label);
        sum.clicks++;
        p.clicks++;
      } else if (e.type === "crash" || e.type === "error") screenOf(e.path).errors++;
    }

    if (e.type === "page") {
      closeVisit(st, false);
      st.visit = { path: e.path, ms: 0, inWindow };
      st.session.screens++;
    } else if (e.type === "leave") closeVisit(st, false);
    else if (e.type === "resume") st.visit ??= { path: e.path, ms: 0, inWindow };
    else if (e.type === "action") st.session.actions++;
  }
  for (const st of open.values()) closeSession(st);

  const activeSince = (ms, until = 0) => {
    let n = 0;
    for (const ds of userDays.values()) if ([...ds].some((d) => d > dayOf(now) - ms / DAY && d <= dayOf(now) - until / DAY)) n++;
    return n;
  };
  const dau = [];
  for (let d = dayOf(now) - 29; d <= dayOf(now); d++) {
    let users = 0, fresh = 0;
    for (const ds of userDays.values()) if (ds.has(d)) { users++; if (Math.min(...ds) === d) fresh++; }
    dau.push({ day: dayIso(d), users, fresh });
  }
  const mau = activeSince(30 * DAY);
  // Average over whole days since tracking began, today excluded because it is not over yet.
  const full = dau.slice(0, -1).filter((d) => first != null && d.day >= dayIso(dayOf(first)));
  const avgDau = full.length ? full.reduce((s, d) => s + d.users, 0) / full.length : null;
  let fresh = 0;
  for (const ds of userDays.values()) if (Math.min(...ds) >= dayOf(from)) fresh++;

  return {
    trackingSince: first ? new Date(first) : null,
    summary: {
      users: people.size, companies: companies.size, newUsers: fresh, returningUsers: people.size - fresh,
      sessions: sum.sessions, sessionsPerUser: people.size ? Math.round((sum.sessions / people.size) * 10) / 10 : null,
      totalSec: secs(sum.ms), avgSessionSec: sum.sessions ? secs(sum.ms / sum.sessions) : null, medianSessionSec: secs(median(sessionMs)),
      screensPerSession: sum.sessions ? Math.round((sum.screens / sum.sessions) * 10) / 10 : null,
      oneScreenPct: pct(sum.bounced, sum.sessions), actions: sum.actions, failedActions: sum.failed, clicks: sum.clicks,
      // null when tracking does not reach back over the whole previous period: a comparison would mislead
      previous: first && first <= prevFrom ? { users: prev.users.size, sessions: prev.sessions, totalSec: secs(prev.ms) } : null,
    },
    retention: {
      dau, avgDau: avgDau == null ? null : Math.round(avgDau * 10) / 10, wau: activeSince(7 * DAY), mau,
      stickinessPct: avgDau == null ? null : pct(avgDau, mau),
      lostUsers: activeSince(60 * DAY, 30 * DAY) ? [...userDays.values()].filter((ds) => { const m = Math.max(...ds), n = dayOf(now); return m <= n - 30 && m > n - 60; }).length : 0,
      day1: cameBack(userDays, now, 1), day7: cameBack(userDays, now, 7), day30: cameBack(userDays, now, 30),
      users: cohorts(userDays, now), companies: cohorts(companyDays, now),
    },
    screens: [...screens].map(([path, s]) => ({
      path, views: s.views, users: s.users.size, companies: s.companies.size, totalSec: secs(s.ms), medianSec: secs(median(s.visits)),
      reachPct: pct(s.users.size, people.size), exits: s.exits, exitPct: pct(s.exits, s.visits.length), errors: s.errors, actions: top(s.actions, 5), clicks: top(s.clicks, 5),
    })).sort((a, b) => b.totalSec - a.totalSec || b.views - a.views).slice(0, 100),
    actions: [...actions].map(([label, a]) => ({
      label, count: a.count, users: a.users.size, companies: a.companies.size, failed: a.failed, failedPct: pct(a.failed, a.count),
      medianSec: secs(median(a.took)), screen: top(a.on, 1)[0]?.name, last: new Date(a.last),
    })).sort((a, b) => b.count - a.count).slice(0, 100),
    clicks: [...clicks].map(([k, c]) => ({ path: k.split("\n")[0], label: k.split("\n")[1], count: c.count, users: c.users.size })).sort((a, b) => b.count - a.count).slice(0, 100),
    flows: top(flows, 20).map((f) => ({ from: f.name.split("\n")[0], to: f.name.split("\n")[1], count: f.count })),
    heatmap: heat,
    daily: [...days].sort((a, b) => a[0] - b[0]).map(([d, v]) => ({ day: dayIso(d), users: v.users.size, sec: secs(v.ms) })),
    people: [...people].map(([userId, p]) => ({
      userId, name: p.name, email: p.email, role: p.role, company: p.company, companyId: p.companyId, platforms: [...p.platforms].sort(), source: p.source,
      sessions: p.sessions, activeDays: p.days.size, totalSec: secs(p.ms), views: p.views, actions: p.actions, clicks: p.clicks, topScreen: top(p.screenMs, 1)[0]?.name, last: new Date(p.last),
    })).sort((a, b) => b.totalSec - a.totalSec || b.views - a.views).slice(0, 1000),
    companyUsage: new Map([...companies].map(([id, c]) => [id, { name: c.name, users: c.team.size, sec: secs(c.ms), views: c.views, actions: c.actions, screens: Object.keys(c.screens).length, topScreens: top(c.screens, 3).map((s) => s.name), last: new Date(c.last), source: c.source }])),
    companyLastDay: new Map([...companyDays].map(([id, ds]) => [id, Math.max(...ds)])),
  };
}

// One word per company that says what marketing should do next.
const segmentOf = ({ lastSeenDays, adoptionPct, employees, ageDays }) =>
  lastSeenDays == null ? (ageDays <= 14 ? "new" : "never used")
  : lastSeenDays >= 30 ? "lost"
  : lastSeenDays >= 7 ? "cooling"
  : employees > 1 && adoptionPct >= 50 ? "champion"
  : "active";

async function companyReport(cfg, report, now, onlyId) {
  const [accounts, started] = await Promise.all([cfg.accounts(), cfg.main.model.distinct(cfg.orgField, cfg.main.match || {})]);
  const team = await cfg.User.aggregate([
    { $match: { [cfg.orgField]: { $ne: null }, role: { $nin: cfg.hideRoles || [] }, status: { $ne: "inactive" } } },
    { $group: { _id: `$${cfg.orgField}`, n: { $sum: 1 } } },
  ]);
  const heads = new Map(team.map((t) => [String(t._id), t.n]));
  const startedSet = new Set(started.map(String));
  const rows = accounts.filter((a) => !onlyId || a.id === onlyId).map((a) => {
    const u = report.companyUsage.get(a.id);
    const employees = heads.get(a.id) || 0;
    const lastDay = report.companyLastDay.get(a.id);
    const lastSeenDays = lastDay == null ? null : dayOf(now) - lastDay;
    const adoptionPct = employees ? Math.min(100, pct(u?.users || 0, employees)) : null;
    return {
      id: a.id, company: a.name, contact: a.contact, email: a.email, phone: a.phone, city: a.city, state: a.state, industry: a.industry,
      signedUp: a.createdAt, plan: a.planName, planStatus: a.plan === "trial" ? "trial" : a.planStatus, paid: a.plan === "paid", renewal: a.renewal,
      employees, seats: a.seats || null, activeUsers: u?.users || 0, adoptionPct, started: startedSet.has(a.id),
      totalSec: u?.sec || 0, views: u?.views || 0, actions: u?.actions || 0, screens: u?.screens || 0, topScreens: u?.topScreens || [], source: u?.source, lastSeenDays,
      nearSeatLimit: !!a.seats && employees >= a.seats * 0.8,
      segment: segmentOf({ lastSeenDays, adoptionPct, employees, ageDays: (now - +new Date(a.createdAt)) / DAY }),
    };
  }).sort((a, b) => b.totalSec - a.totalSec || b.employees - a.employees);
  const n = (f) => rows.filter(f).length;
  const recent = (c) => c.started && c.lastSeenDays != null && c.lastSeenDays < 7;
  return {
    companies: rows,
    funnel: [
      { step: "Signed up", n: rows.length },
      { step: cfg.main.step, n: n((c) => c.started) },
      { step: "Active in last 7 days", n: n(recent) },
      { step: "Active and paying", n: n((c) => recent(c) && c.paid) },
    ],
  };
}

const build = async (cfg, { platform, windowMs, tenantId, userId }) => {
  const Event = mongoose.models.UsageEvent;
  const now = Date.now();
  const q = { ts: { $gte: new Date(now - KEEP) } };
  if (platform !== "all") q.platform = platform;
  if (tenantId) q.tenantId = tenantId;
  if (userId) q.userId = userId;
  // ponytail: one streamed pass over 90 days per (cached) request; roll up nightly if this passes a few million events.
  const cursor = Event.find(q).sort({ ts: 1 }).select("ts platform type path label status source userId userName userEmail role tenantId tenantName -_id").lean().cursor({ batchSize: 2000 });
  const report = await analyse(cursor, { now, windowMs, hideRoles: cfg.hideRoles });
  const biz = await companyReport(cfg, report, now, tenantId);
  const { companyUsage, companyLastDay, ...rest } = report;
  return { success: true, generatedAt: new Date(now), detail: process.env.USAGE_DETAIL === "1", ...rest, ...biz };
};

module.exports = (cfg) => {
const cache = new Map(); // key -> [promise, expiresAt]
const router = express.Router();
router.get("/", async (req, res) => {
  const { platform: pf, window, tenantId, userId } = req.query;
  const platform = pf === "web" || pf === "app" ? pf : "all";
  const windowMs = Math.min(Math.max(Math.floor(+window) || 30 * 1440, 60), 90 * 1440) * MIN;
  const id = (v) => (typeof v === "string" && /^[a-f0-9]{24}$/i.test(v) ? v : undefined);
  const opts = { platform, windowMs, tenantId: id(tenantId), userId: id(userId) };
  const key = JSON.stringify(opts);
  try {
    let hit = cache.get(key);
    if (!hit || hit[1] < Date.now()) {
      if (cache.size > 50) cache.clear();
      hit = [build(cfg, opts), Date.now() + 2 * MIN];
      cache.set(key, hit);
    }
    res.json(await hit[0]);
  } catch (e) {
    cache.delete(key);
    res.status(500).json({ success: false, message: e.message });
  }
});

return router;
};
Object.assign(module.exports, { analyse, segmentOf });
