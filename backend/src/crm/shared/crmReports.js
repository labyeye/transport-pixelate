// Product usage reports for the CRM dashboard (final-pixelate): same answers as NestHR's adoption API.
// One identical file per product backend; what differs lives in utils/crmReportConfig.js.
//   app.use("/api/crm/adoption", tele.guard, reports.router);
//   GET /            weekly active people, clients and retention (?platform=&plan=&location=&company=&end=)
//   GET /features    12 months of accounts and feature use (?plan=&location=&end=)
//   GET /overview    totals to show, and who to contact
// Features are counted from the records people create, so they reach back further than page views. "People" are the
// client's own team (cfg.hideRoles leaves out members, patients, parents...).
const express = require("express");
const mongoose = require("mongoose");

const TZ = "Asia/Kolkata";
const DAY = 86400000;
const WEEK = 7 * DAY;
const WEEKS = 12;
const MONTHS = 12;
const QUIET_DAYS = 14;

const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : null);
const place = (v) => String(v || "").trim().replace(/\s+/g, " ").toLowerCase().replace(/(^|\s)\S/g, (c) => c.toUpperCase());
const monthOf = (t) => new Date(t).toLocaleDateString("en-CA", { timeZone: TZ }).slice(0, 7);
const startOf = (month) => Date.parse(`${month}-01T00:00:00+05:30`);
const lastMonths = (end) => {
  const [y, m] = monthOf(end).split("-").map(Number);
  return Array.from({ length: MONTHS }, (_, i) => new Date(Date.UTC(y, m - MONTHS + i, 1)).toISOString().slice(0, 7));
};
// Midnight-to-midnight in India: `end` is the last moment of the picked day, never in the future.
const endOf = (v) => {
  const now = Date.now();
  const picked = /^\d{4}-\d{2}-\d{2}$/.test(v || "") ? Date.parse(`${v}T23:59:59.999+05:30`) : NaN;
  return Math.min(picked || now, now);
};

// ── Pure maths, checked without a database by scripts/test-crm-reports ──────
// companies: [{ id, name, createdAt }], rows: [{ user, company, week, last, platforms }]; week 0 is the latest 7 days.
const compute = ({ companies, rows, end, trackedSince, company }) => {
  const known = new Map(companies.map((c) => [c.id, { ...c, last: null, on: { app: Array(WEEKS + 1).fill(0), web: Array(WEEKS + 1).fill(0) }, weeks: Array.from({ length: WEEKS + 1 }, () => new Set()) }]));
  for (const r of rows) {
    const c = known.get(r.company);
    if (!c || r.week < 0 || r.week > WEEKS) continue;
    c.weeks[r.week].add(r.user);
    for (const p of r.platforms || []) c.on[p][r.week]++;
    if (!c.last || r.last > c.last) c.last = r.last;
  }
  const all = [...known.values()];
  const back = (c, w) => [...c.weeks[w]].filter((u) => c.weeks[w + 1].has(u)).length;
  const chosen = company ? all.filter((c) => c.id === company) : all;
  const sum = (f) => chosen.reduce((n, c) => n + f(c), 0);
  // A week only counts when tracking already covered all of it; otherwise it would read as a false dip.
  const covered = (w) => !!trackedSince && end - (w + 1) * WEEK >= +trackedSince;
  const weeks = [];
  for (let w = WEEKS - 1; w >= 0; w--) {
    const at = end - w * WEEK;
    const tracked = covered(w) || (w === 0 && trackedSince);
    weeks.push({
      end: new Date(at),
      clients: chosen.filter((c) => +new Date(c.createdAt) <= at).length,
      wau: tracked ? sum((c) => c.weeks[w].size) : null,
      app: tracked ? sum((c) => c.on.app[w]) : null, // someone on both counts in both
      web: tracked ? sum((c) => c.on.web[w]) : null,
      retention: covered(w + 1) ? pct(sum((c) => back(c, w)), sum((c) => c.weeks[w + 1].size)) : null,
    });
  }
  const customers = all
    .map(({ weeks: k, last, on, ...c }) => {
      const retained = [...k[0]].filter((u) => k[1].has(u)).length;
      return { ...c, wau: k[0].size, prevWau: k[1].size, retained, retention: pct(retained, k[1].size), lastActive: last };
    })
    .sort((a, b) => b.wau - a.wau || a.name.localeCompare(b.name));
  return { weeks, customers };
};

// usage: { months, counts: Map id -> { feature: [12] }, days: Map id -> [12], last: Map id -> date }
// status per month: 0 no account yet, 1 not used, 2 active (a person used any feature), 3 using properly = something
// was recorded on at least a third of the days so far, across at least two features.
const summarise = (features, clients, { months, counts, days, last }, end) =>
  clients.map((c) => {
    const usage = counts.get(c.id) || {};
    const worked = days.get(c.id) || Array(MONTHS).fill(0);
    const born = +new Date(c.createdAt);
    const used = months.map((_, i) => features.filter((f) => !f.auto && usage[f.key]?.[i]).length);
    const status = months.map((m, i) => {
      const next = Math.min(i + 1 < months.length ? startOf(months[i + 1]) : Infinity, end);
      if (born >= next) return 0;
      if (!used[i]) return 1;
      const lived = Math.max(1, Math.ceil((next - Math.max(startOf(m), born)) / DAY));
      return worked[i] >= Math.ceil(lived / 3) && used[i] >= 2 ? 3 : 2;
    });
    return { ...c, createdMonth: months.indexOf(monthOf(born)), usage, days: worked, used, status, lastUsed: last.get(c.id) || null };
  });

// Each client lands in at most one list, the most urgent first.
const segments = (clients, end) => {
  const lists = { quiet: [], notStarted: [], upgrade: [], oneFeature: [], happy: [] };
  for (const c of clients) {
    const idle = c.lastUsed ? (end - +new Date(c.lastUsed)) / DAY : Infinity;
    const [before, now] = c.used.slice(-2);
    const proper = c.status.slice(-2).includes(3);
    const list = !c.lastUsed ? "notStarted"
      : idle > QUIET_DAYS ? "quiet"
      : c.plan !== "paid" && proper ? "upgrade"
      : Math.max(before, now) <= 1 ? "oneFeature"
      : c.plan === "paid" && proper ? "happy"
      : null;
    if (list) {
      const { id, name, email, phone, plan, employees, createdAt, lastUsed } = c;
      lists[list].push({ id, name, email, phone, plan, employees, createdAt, lastUsed });
    }
  }
  for (const l of Object.values(lists)) l.sort((a, b) => b.employees - a.employees || a.name.localeCompare(b.name));
  const plans = { paid: 0, free: 0, trial: 0 };
  clients.forEach((c) => plans[c.plan]++);
  return {
    lists,
    plans,
    companies: clients.length,
    companiesActive: clients.filter((c) => c.lastUsed && end - +new Date(c.lastUsed) <= 30 * DAY).length,
    employees: clients.reduce((n, c) => n + c.employees, 0),
    companiesByMonth: (clients[0]?.status || []).map((_, i) => clients.filter((c) => c.status[i] > 0).length),
  };
};

// Reuse a slow answer for a while; a failed one is never kept.
const memo = (ms, work) => {
  const kept = new Map(); // key -> [promise, expiresAt]
  return (key, ...args) => {
    const hit = kept.get(key);
    if (hit && hit[1] > Date.now()) return hit[0];
    if (kept.size > 20) kept.clear();
    const p = work(...args);
    kept.set(key, [p, Date.now() + ms]);
    p.catch(() => kept.delete(key));
    return p;
  };
};

module.exports = (cfg) => {
  const { User, orgField, features } = cfg;
  const Event = () => mongoose.model("UsageEvent"); // registered by utils/telemetry
  const team = { [orgField]: { $ne: null }, role: { $nin: cfg.hideRoles || [] } };
  const isTeam = { ...team, status: { $ne: "inactive" } };

  const headcount = async () => {
    const rows = await User.aggregate([{ $match: isTeam }, { $group: { _id: `$${orgField}`, n: { $sum: 1 } } }]);
    return new Map(rows.map((r) => [String(r._id), r.n]));
  };
  const orgOfPerson = async () => new Map((await User.find(team).select(orgField).lean()).map((u) => [String(u._id), String(u[orgField])]));

  // Every client that existed at `end`, with its plan, location and number of people.
  const clientList = async (end) => {
    const [accounts, heads, regions] = await Promise.all([
      cfg.accounts(),
      headcount(),
      // Where a client has no state on file, fall back to where its people mostly connect from (IP based).
      Event().aggregate([
        { $match: { type: "page", ts: { $gt: new Date(end - (WEEKS + 1) * WEEK), $lte: new Date(end) }, region: { $ne: null }, tenantId: { $ne: null } } },
        { $group: { _id: { company: "$tenantId", region: "$region" }, n: { $sum: 1 } } },
        { $sort: { n: 1 } }, // the last write below is the most common region
      ]),
    ]);
    const regionOf = new Map(regions.map((r) => [r._id.company, r._id.region]));
    return accounts
      .filter((a) => +new Date(a.createdAt) <= end)
      .map((a) => ({
        id: a.id, name: a.name || "(no name)", createdAt: a.createdAt, email: a.email, phone: a.phone, plan: a.plan,
        location: place(a.state || regionOf.get(a.id)) || "Unknown", employees: heads.get(a.id) || 0,
      }));
  };
  const matching = (q) => (c) => (!q.plan || q.plan === "all" || c.plan === q.plan) && (!q.location || c.location === q.location);
  const places = (clients) => [...new Set(clients.map((c) => c.location))].sort();

  const adoption = async (q) => {
    const end = endOf(q.end);
    const seen = { platform: ["web", "app"].includes(q.platform) ? q.platform : { $in: ["web", "app"] }, type: "page", userId: { $ne: null } };
    const [every, orgOf, first, groups] = await Promise.all([
      clientList(end),
      orgOfPerson(),
      Event().findOne(seen).sort({ ts: 1 }).select("ts").lean(),
      Event().aggregate([
        { $match: { ...seen, ts: { $gt: new Date(end - (WEEKS + 1) * WEEK), $lte: new Date(end) } } },
        { $group: { _id: { user: "$userId", week: { $floor: { $divide: [{ $subtract: [new Date(end), "$ts"] }, WEEK] } } }, last: { $max: "$ts" }, platforms: { $addToSet: "$platform" } } },
      ]),
    ]);
    return {
      ...compute({
        companies: every.filter(matching(q)),
        rows: groups.map((g) => ({ user: g._id.user, week: g._id.week, last: g.last, platforms: g.platforms, company: orgOf.get(g._id.user) })),
        end, trackedSince: first?.ts, company: q.company,
      }),
      trackedSince: first?.ts || null,
      locations: places(every),
      generatedAt: new Date(),
    };
  };

  // Changing a filter must not rescan a year of records: kept for 5 minutes.
  const usageByMonth = memo(300000, async (end) => {
    const months = lastMonths(end);
    const at = new Map(months.map((m, i) => [m, i]));
    const range = { $gte: new Date(startOf(months[0])), $lte: new Date(end) };
    const counts = new Map(), last = new Map(), daySets = new Map();
    const slot = (map, id, empty) => map.get(id) || map.set(id, empty()).get(id);
    const all = await Promise.all(features.map(async (f) => {
      const date = f.at || "createdAt";
      const org = f.via ? `via.${orgField}` : orgField; // via: the record only points at someone who belongs to the client
      return f.model.aggregate([
        { $match: { ...f.match, [date]: range } },
        ...(f.via ? [{ $lookup: { from: f.via.model.collection.name, localField: f.via.field, foreignField: "_id", as: "via" } }, { $unwind: "$via" }] : []),
        { $match: { [org]: { $ne: null } } },
        { $group: { _id: { org: `$${org}`, day: { $dateToString: { date: `$${date}`, format: "%Y-%m-%d", timezone: TZ } } }, n: { $sum: 1 }, last: { $max: `$${date}` } } },
      ]);
    }));
    all.forEach((rows, k) => rows.forEach((r) => {
      const f = features[k], id = String(r._id.org), month = r._id.day.slice(0, 7);
      if (!at.has(month)) return;
      (slot(counts, id, () => ({}))[f.key] ||= Array(MONTHS).fill(0))[at.get(month)] += r.n;
      if (f.auto) return;
      slot(daySets, id, () => new Set()).add(r._id.day);
      if (!(last.get(id) >= r.last)) last.set(id, r.last);
    }));
    const days = new Map();
    for (const [id, set] of daySets) for (const d of set) slot(days, id, () => Array(MONTHS).fill(0))[at.get(d.slice(0, 7))]++;
    return { months, counts, days, last };
  });
  const usageAt = (end) => usageByMonth(Date.now() - end < 60000 ? "now" : String(end), end);

  const totals = memo(300000, async () => {
    const now = new Date();
    const [orgOf, active, added, ...counts] = await Promise.all([
      orgOfPerson(),
      Event().distinct("userId", { type: "page", ts: { $gte: new Date(now - 30 * DAY) }, userId: { $ne: null } }),
      User.aggregate([{ $match: team }, { $group: { _id: { $dateToString: { date: "$createdAt", format: "%Y-%m", timezone: TZ } }, n: { $sum: 1 } } }]),
      ...cfg.records.map((r) => r.model.countDocuments(r.match || {})),
    ]);
    return {
      employeesActive: active.filter((u) => orgOf.has(u)).length,
      records: Object.fromEntries(cfg.records.map((r, i) => [r.key, counts[i]])),
      employeesAdded: Object.fromEntries(added.filter((a) => a._id).map((a) => [a._id, a.n])),
    };
  });

  const router = express.Router();
  const answer = (fn) => async (req, res) => {
    try {
      const q = Object.fromEntries(Object.entries(req.query).filter(([, v]) => typeof v === "string"));
      res.json({ success: true, ...(await fn(q)) });
    } catch (e) {
      res.status(500).json({ success: false, message: e.message });
    }
  };
  router.get("/", answer(adoption));
  router.get("/features", answer(async (q) => {
    const end = endOf(q.end);
    const [every, usage] = await Promise.all([clientList(end), usageAt(end)]);
    return {
      months: usage.months,
      features: features.map(({ key, label, unit, auto }) => ({ key, label, unit, auto })),
      clients: summarise(features, every.filter(matching(q)), usage, end),
      locations: places(every),
      generatedAt: new Date(),
    };
  }));
  router.get("/overview", answer(async () => {
    const end = Date.now();
    const [every, usage, sums] = await Promise.all([clientList(end), usageAt(end), totals("all")]);
    return { ...segments(summarise(features, every, usage, end), end), ...sums, months: usage.months, generatedAt: new Date() };
  }));

  // Per client: how many of its team opened the product since `since`. Shown on the live metrics page, which asks
  // again every 30 seconds; `employees` / `marked` / `lastMarked` are the names that page shares between products.
  const collect = memo(60000, async (since) => {
    const [accounts, heads, orgOf, seen] = await Promise.all([
      cfg.accounts(),
      headcount(),
      orgOfPerson(),
      Event().aggregate([{ $match: { type: "page", ts: { $gte: since }, userId: { $ne: null } } }, { $group: { _id: "$userId", last: { $max: "$ts" } } }]),
    ]);
    const by = new Map();
    for (const s of seen) {
      const id = orgOf.get(s._id);
      if (!id) continue;
      const r = by.get(id) || by.set(id, { n: 0, last: 0 }).get(id);
      r.n++;
      r.last = Math.max(r.last, +s.last);
    }
    return accounts
      .map((a) => ({
        id: a.id, company: a.name, status: a.status, superAdmin: a.contact, email: a.email, adminLastLogin: a.adminLastLogin,
        employees: heads.get(a.id) || 0, marked: by.get(a.id)?.n || 0, lastMarked: by.has(a.id) ? new Date(by.get(a.id).last) : null,
      }))
      .sort((a, b) => b.marked - a.marked || b.employees - a.employees);
  });
  const activity = (since) => collect(Math.round((Date.now() - since) / 60000), since);

  return { router, activity, headcount };
};
Object.assign(module.exports, { compute, summarise, segments, lastMonths });
