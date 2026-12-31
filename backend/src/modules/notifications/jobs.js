// Scheduled checks that raise notifications. Safe to run repeatedly: every notification carries a
// dedupe key, so re-running (or running on several servers) never double-notifies.
import { Organization } from "../../models/Organization.js";
import { Trip } from "../../models/Trip.js";
import { Vehicle } from "../../models/Vehicle.js";
import { Driver } from "../../models/Driver.js";
import { Maintenance } from "../../models/Maintenance.js";
import { Consignment } from "../../models/Consignment.js";
import { closeForgottenDuty } from "../tracking/duty.service.js";
import { notify, retryDue } from "./notify.service.js";
import { DAY, daysLeft, findReminderDue, soonWindow } from "../documents/documents.service.js";
import { ensureSubscription, evaluate } from "../saas/subscription.service.js";
import { dateInZone } from "../../utils/time.js";

const fmtTime = (d, tz) =>
  d.toLocaleTimeString("en-IN", {
    timeZone: tz,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
const bucket = (left, days) =>
  left <= 0 ? 0 : [...days].sort((a, b) => a - b).find((x) => left <= x);
const when = (left) =>
  left < 0
    ? `expired ${-left} day(s) ago`
    : left === 0
      ? "expires today"
      : `expires in ${left} day(s)`;
const VEHICLE_DOCS = [
  "insurance",
  "registration",
  "fitness",
  "permit",
  "pollution",
];

export async function tripsStartingSoon(org, tz, now = Date.now()) {
  const trips = await Trip.find({
    organization: org,
    status: { $in: ["assigned", "ready"] },
    scheduledDeparture: {
      $gt: new Date(now),
      $lte: new Date(now + 30 * 60000),
    },
  })
    .populate("driver", "name phone user")
    .lean();
  for (const t of trips) {
    const d = t.driver;
    await notify("trip_starting_soon", {
      org,
      dedupeKey: `soon:${t._id}`,
      link: "/trips",
      vars: {
        tripNumber: t.tripNumber,
        route: t.routeSnapshot.code,
        time: fmtTime(t.scheduledDeparture, tz),
      },
      extra: d ? [{ userId: d.user, name: d.name, phone: d.phone }] : [],
    });
  }
  return trips.length;
}

export async function missedTrips(org, tz, now = Date.now(), graceMin = 15) {
  const today = dateInZone(new Date(now), tz);
  const cutoff = new Date(now - graceMin * 60_000);
  const trips = await Trip.find({
    organization: org,
    scheduledDate: today,
    status: { $in: ["scheduled", "assigned", "ready"] },
    scheduledDeparture: { $lte: cutoff },
  })
    .populate("driver", "name phone user")
    .lean();
  for (const t of trips) {
    const d = t.driver;
    await notify("trip_missed", {
      org,
      dedupeKey: `missed:${t._id}`,
      link: "/trips",
      vars: {
        tripNumber: t.tripNumber,
        route: t.routeSnapshot?.code ?? "",
        time: fmtTime(t.scheduledDeparture, tz),
      },
      extra: d ? [{ userId: d.user, name: d.name, phone: d.phone }] : [],
    });
  }
  return trips.length;
}

export async function documentReminders(org, now = Date.now()) {
  const { days, soonDays } = await soonWindow(org);
  const horizon = new Date(now + soonDays * DAY);
  let sent = 0;
  const raise = async (subject, document, expiry, entityKey) => {
    const left = daysLeft(expiry, now);
    const b = bucket(left, days);
    if (b === undefined) return;
    // Key includes the expiry date: renewing a document re-arms its reminders.
    await notify("document_expiring", {
      org,
      dedupeKey: `doc:${entityKey}:${new Date(expiry).toISOString().slice(0, 10)}:${b}`,
      link: "/documents",
      vars: {
        subject,
        document,
        when: when(left),
        expiry: new Date(expiry).toLocaleDateString("en-IN"),
      },
    });
    sent++;
  };
  const vehicles = await Vehicle.find({ organization: org, archivedAt: null })
    .select("registrationNumber documents")
    .lean();
  const vNameById = new Map(vehicles.map((v) => [String(v._id), v.registrationNumber]));
  for (const v of vehicles)
    for (const k of VEHICLE_DOCS) {
      const exp = v.documents?.[k]?.expiryDate;
      if (exp && exp <= horizon)
        await raise(v.registrationNumber, k, exp, `v:${v._id}:${k}`);
    }
  const drivers = await Driver.find({
    organization: org,
    archivedAt: null,
  })
    .select("name licence medicalExpiry")
    .lean();
  const dNameById = new Map(drivers.map((d) => [String(d._id), d.name]));
  for (const d of drivers) {
    if (d.licence?.expiryDate && d.licence.expiryDate <= horizon)
      await raise(d.name, "licence", d.licence.expiryDate, `d:${d._id}:licence`);
    if (d.medicalExpiry && d.medicalExpiry <= horizon)
      await raise(d.name, "medical certificate", d.medicalExpiry, `d:${d._id}:medical`);
  }

  // BL-13: canonical Document collection reminders (vehicle, driver AND organization documents).
  const canonicalDue = await findReminderDue(org, now);
  for (const item of canonicalDue) {
    const doc = item.document;
    if (doc.ownerType === "organization") {
      await notify("document_expiring", {
        org,
        dedupeKey: `doc:org:${doc._id}:${new Date(doc.expiryDate).toISOString().slice(0, 10)}:${item.threshold}`,
        link: "/documents",
        vars: {
          subject: "Organization",
          document: doc.type,
          when: when(item.daysLeft),
          expiry: new Date(doc.expiryDate).toLocaleDateString("en-IN"),
        },
      });
      sent++;
    } else if (doc.ownerType === "vehicle" && vNameById.has(String(doc.owner))) {
      await raise(
        vNameById.get(String(doc.owner)),
        doc.type,
        doc.expiryDate,
        `v:${doc.owner}:${doc.type}`,
      );
    } else if (doc.ownerType === "driver" && dNameById.has(String(doc.owner))) {
      await raise(
        dNameById.get(String(doc.owner)),
        doc.type,
        doc.expiryDate,
        `d:${doc.owner}:${doc.type}`,
      );
    }
  }
  return sent;
}

export async function maintenanceDue(org, tz, now = Date.now()) {
  const list = await Maintenance.find({
    organization: org,
    status: { $in: ["reported", "scheduled"] },
    scheduledDate: { $lte: new Date(now + 3 * DAY) },
  })
    .populate("vehicle", "registrationNumber")
    .lean();
  for (const m of list) {
    await notify("maintenance_due", {
      org,
      dedupeKey: `maint:${m._id}:${new Date(m.scheduledDate).toISOString().slice(0, 10)}`,
      link: "/maintenance",
      vars: {
        vehicle: m.vehicle?.registrationNumber,
        issue: m.issue,
        date: new Date(m.scheduledDate).toLocaleDateString("en-IN", {
          timeZone: tz,
        }),
      },
    });
  }
  return list.length;
}

/** Goods on the road whose e-way bill runs out within a day, and again within 8 hours and once expired. */
export async function ewayReminders(org, tz, now = Date.now()) {
  const list = await Consignment.find({
    organization: org,
    status: "in_transit",
    "eway.status": "active",
    "eway.validUpto": { $lte: new Date(now + DAY) },
  })
    .populate("vehicle", "registrationNumber")
    .lean();
  for (const c of list) {
    const hours = (c.eway.validUpto - now) / 3_600_000;
    const stage = hours <= 0 ? 0 : hours <= 8 ? 8 : 24;
    await notify("eway_expiring", {
      org,
      // The date is part of the key: an extension arms the reminders again.
      dedupeKey: `eway:${c._id}:${+c.eway.validUpto}:${stage}`,
      link: "/consignments",
      vars: {
        lr: c.lrNumber,
        number: c.eway.number,
        vehicle: c.vehicle?.registrationNumber ?? "",
        when: hours <= 0 ? "has expired" : `expires in ${Math.max(1, Math.round(hours))} hour(s)`,
        until: c.eway.validUpto.toLocaleString("en-IN", { timeZone: tz }),
      },
    });
  }
  return list.length;
}

const SUB_STAGES = [7, 3, 1, 0]; // days left at which the owner is told; 0 = ended

export async function subscriptionReminders(org, now = Date.now()) {
  const sub = await ensureSubscription(org);
  const end = sub.isTrial ? sub.trialEndDate : sub.renewalDate;
  if (!end) return 0;
  const left = Math.ceil((end - now) / DAY);
  // Smallest stage already reached, so each stage fires once per period (the key carries the end date).
  const stage = [...SUB_STAGES].sort((a, b) => a - b).find((s) => left <= s);
  if (stage === undefined || left < -7) return 0; // far from the end, or long expired
  const plan = sub.isTrial ? "free trial" : "subscription";
  await notify("subscription_ending", {
    org,
    dedupeKey: `sub:${new Date(end).toISOString().slice(0, 10)}:${stage}`,
    link: "/subscription",
    vars: {
      plan,
      when:
        left <= 0
          ? "has ended"
          : left === 1
            ? "ends tomorrow"
            : `ends in ${left} days`,
      date: new Date(end).toLocaleDateString("en-IN"),
    },
  });
  return 1;
}

export async function runScheduled(now = Date.now()) {
  const orgs = await Organization.find({ status: "active" })
    .select("timezone")
    .lean();
  await closeForgottenDuty(now);
  const out = { eway: 0, trips: 0, missed: 0, documents: 0, maintenance: 0, subscriptions: 0 };
  for (const o of orgs) {
    out.subscriptions += await subscriptionReminders(o._id, now);
    // API-02: skip routine jobs for expired organizations.
    const sub = await ensureSubscription(o._id);
    if (!evaluate(sub, new Date(now)).ok) continue;
    out.trips += await tripsStartingSoon(o._id, o.timezone, now);
    out.missed += await missedTrips(o._id, o.timezone, now);
    out.documents += await documentReminders(o._id, now);
    out.eway += await ewayReminders(o._id, o.timezone, now);
    out.maintenance += await maintenanceDue(o._id, o.timezone, now);
  }
  return out;
}

export function startNotificationJobs() {
  const guard = (name, fn) => () =>
    fn().catch((e) => console.error(`[job:${name}]`, e.message));
  setInterval(guard("scheduled", runScheduled), 5 * 60_000).unref();
  setInterval(guard("retry", retryDue), 60_000).unref();
}
