import { DutySession, MAX_DUTY_MS } from "../../models/DutySession.js";
import { Driver } from "../../models/Driver.js";
import { LocationPing } from "../../models/LocationPing.js";
import { Organization } from "../../models/Organization.js";
import { Trip } from "../../models/Trip.js";
import { emitToOrg } from "../../realtime.js";
import { analyse } from "../../utils/trackMath.js";
import { dateInZone, zonedToUtc } from "../../utils/time.js";
import { ingest } from "./tracking.service.js";

const LIVE = ["in_progress", "delayed"];
const DAY_LIMIT = 30_000; // points read for one day
const PATH_LIMIT = 3000; // points sent to a map

const pingsOf = (filter, from, to) =>
  LocationPing.find({ ...filter, recordedAt: { $gte: from, $lte: to } })
    .sort({ recordedAt: 1 })
    .limit(DAY_LIMIT)
    .select("lat lng speedKmh accuracyM recordedAt")
    .lean();

/** Route, stops and distance of one calendar day for a vehicle or a driver. */
export async function dayTimeline(org, filter, date) {
  const tz = (await Organization.findById(org).select("timezone").lean()).timezone;
  const day = date ?? dateInZone(new Date(), tz);
  const from = zonedToUtc(day, "00:00", tz);
  const pings = await pingsOf({ organization: org, ...filter }, from, new Date(+from + 86_400_000 - 1));
  const { events, path, km, travelMinutes, idleMinutes, points } = analyse(pings);
  const step = Math.ceil(path.length / PATH_LIMIT) || 1;
  return {
    date: day,
    events,
    path: path.filter((_, i) => i % step === 0 || i === path.length - 1),
    km,
    travelMinutes,
    idleMinutes,
    maxSpeedKmh: Math.round(points.reduce((m, p) => Math.max(m, p.speedKmh ?? 0), 0)),
    firstAt: points[0]?.recordedAt ?? null,
    lastAt: points.at(-1)?.recordedAt ?? null,
    truncated: pings.length === DAY_LIMIT,
  };
}

const measure = async (s, to = s.endedAt) =>
  analyse(await pingsOf({ organization: s.organization, driver: s.driver }, s.startedAt, to)).km;

export async function startDuty(driver, location) {
  const open = await DutySession.findOne({ driver: driver._id, endedAt: null });
  if (open) return open; // a repeated or replayed tap
  const org = await Organization.findById(driver.organization).select("timezone").lean();
  const now = new Date();
  try {
    const s = await DutySession.create({
      organization: driver.organization,
      driver: driver._id,
      vehicle: driver.assignedVehicle,
      date: dateInZone(now, org.timezone),
      startedAt: now,
      startLocation: location,
    });
    emitToOrg(driver.organization, "duty:changed", { driverId: String(driver._id), onDuty: true }, { tracking: true });
    return s;
  } catch (e) {
    if (e.code === 11000) return DutySession.findOne({ driver: driver._id, endedAt: null });
    throw e;
  }
}

export async function endDuty(session, { by, location, at = new Date() }) {
  const km = await measure(session, at);
  const s = await DutySession.findOneAndUpdate(
    { _id: session._id, endedAt: null },
    { endedAt: at, endedBy: by, endLocation: location, km },
    { new: true },
  );
  if (s)
    emitToOrg(s.organization, "duty:changed", { driverId: String(s.driver), onDuty: false }, { tracking: true });
  return s ?? DutySession.findById(session._id);
}

/** Sessions someone forgot to end. The end is their last known fix, so hours are not inflated. */
export async function closeForgottenDuty(now = Date.now()) {
  const old = await DutySession.find({ endedAt: null, startedAt: { $lt: new Date(now - MAX_DUTY_MS) } });
  for (const s of old) {
    const last = await LocationPing.findOne({
      organization: s.organization,
      driver: s.driver,
      recordedAt: { $gte: s.startedAt, $lte: new Date(+s.startedAt + MAX_DUTY_MS) },
    })
      .sort({ recordedAt: -1 })
      .select("recordedAt")
      .lean();
    await endDuty(s, { by: "auto", at: last?.recordedAt ?? new Date(+s.startedAt + MAX_DUTY_MS) });
  }
  return old.length;
}

/**
 * Fixes from a crew member's phone. Each one is accepted only if it falls inside one of their trips or duty
 * sessions; anything else is refused. `active` tells the phone whether it should keep recording.
 */
export async function ingestCrewPings(user, pings) {
  const org = user.organization;
  const none = { linked: false, accepted: 0, duplicates: 0, matched: 0, rejected: [], active: false };
  const me = await Driver.findOne({ organization: org, user: user._id, archivedAt: null })
    .select("_id assignedVehicle")
    .lean();
  if (!me) return none;
  const since = new Date(Date.now() - 24 * 3600_000 - MAX_DUTY_MS);
  const [trips, duties] = await Promise.all([
    Trip.find({
      organization: org,
      status: { $in: [...LIVE, "completed"] },
      vehicle: { $ne: null },
      $or: [{ driver: me._id }, { attendant: me._id }],
    })
      .select("_id vehicle status actualStart actualEnd scheduledDeparture")
      .sort({ actualStart: -1, scheduledDeparture: -1 })
      .limit(20)
      .lean(),
    DutySession.find({ organization: org, driver: me._id, startedAt: { $gte: since } })
      .sort({ startedAt: -1 })
      .limit(20)
      .lean(),
  ]);
  const openDuty = duties.find((d) => !d.endedAt);
  // The vehicle can be changed while someone is on duty; from then on fixes belong to the new one.
  if (openDuty && String(openDuty.vehicle) !== String(me.assignedVehicle)) {
    openDuty.vehicle = me.assignedVehicle;
    await DutySession.updateOne({ _id: openDuty._id }, { vehicle: me.assignedVehicle });
  }
  // MOB-05: match each ping to a live trip, a recently completed trip, or a duty session by fix time.
  const liveTrip = trips.find((t) => LIVE.includes(t.status));
  const groups = new Map();
  const rejected = [];
  const lateDuty = new Set();
  let matched = 0;
  pings.forEach((p, index) => {
    const ts = +new Date(p.timestamp);
    const trip = trips.find((t) => {
      if (t.status === "completed")
        return t.actualStart && t.actualEnd && ts >= +new Date(t.actualStart) && ts <= +new Date(t.actualEnd);
      return !t.actualStart || ts >= +new Date(t.actualStart) - 2 * 60_000;
    });
    const duty =
      !trip &&
      duties.find((d) => ts >= +new Date(d.startedAt) - 60_000 && (!d.endedAt || ts <= +new Date(d.endedAt)));
    const match = trip || duty || (liveTrip && ts >= Date.now() - 24 * 3600_000 ? liveTrip : null);
    if (!match) {
      rejected.push({ index, reason: "Outside any trip or duty period" });
      return;
    }
    matched++;
    if (duty?.endedAt) lateDuty.add(duty);
    if (!match.vehicle) {
      rejected.push({ index, reason: "No vehicle is assigned" });
      return;
    }
    const key = String(match.vehicle);
    const { timestamp, ...fix } = p;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ ...fix, recordedAt: timestamp });
  });
  let accepted = 0,
    duplicates = 0;
  for (const [vehicleId, list] of groups) {
    const out = await ingest({ org, vehicleId, source: "mobile", deviceId: null, driverId: me._id, pings: list });
    accepted += out.accepted;
    duplicates += out.duplicates;
    rejected.push(...(out.rejected ?? []));
  }
  // Fixes that were waiting for a signal when duty ended still count towards that session's distance.
  for (const d of lateDuty) await DutySession.updateOne({ _id: d._id }, { km: await measure(d) });
  return { linked: true, accepted, duplicates, matched, rejected, active: !!(liveTrip || openDuty) };
}
