import { Trip, ACTIVE_STATUSES } from "../../models/Trip.js";
import { TripEvent } from "../../models/TripEvent.js";
import { Vehicle } from "../../models/Vehicle.js";
import { Driver } from "../../models/Driver.js";
import { Route } from "../../models/Route.js";
import { Document } from "../../models/Document.js";
import { Passenger } from "../../models/Passenger.js";
import { PassengerAssignment } from "../../models/PassengerAssignment.js";
import { nextSeq } from "../../models/Counter.js";
import { conflict, forbidden, notFound, badRequest } from "../../utils/errors.js";
import { emitToOrg } from "../../realtime.js";
import { dayOfWeek } from "../../utils/time.js";
import { withResourceLocks, withTransaction } from "../../utils/withTransaction.js";
import { audit } from "../../models/AuditLog.js";
import {
  effectiveEvents,
  passengerStates,
  recordSystemEvent,
} from "../events/events.service.js";
import { passengersLeftOnBoard, tripStatusChanged } from "../notifications/triggers.js";

// Allowed status transitions. Terminal states have no exits, so a completed trip can't be restarted.
export const TRANSITIONS = {
  draft: ["scheduled", "cancelled"],
  scheduled: ["assigned", "cancelled"],
  assigned: ["ready", "scheduled", "cancelled"],
  ready: ["in_progress", "assigned", "cancelled"],
  in_progress: ["delayed", "completed", "aborted"],
  delayed: ["in_progress", "completed", "aborted"],
  completed: [],
  cancelled: [],
  aborted: [],
};
export const EDITABLE = ["draft", "scheduled", "assigned", "ready"];
const UNAVAILABLE_VEHICLE = ["maintenance", "out_of_service", "inactive"];
const UNAVAILABLE_DRIVER = ["suspended", "inactive", "on_leave"];
const STATUTORY_VEHICLE_DOCS = [
  "insurance",
  "registration",
  "fitness",
  "permit",
  "pollution",
];

/** Check if any statutory vehicle document is expired relative to `refDate`. */
async function findExpiredVehicleDocs(org, vehicle, refDate, session) {
  const docsQ = Document.find({
    organization: org,
    ownerType: "vehicle",
    owner: vehicle._id,
    type: { $in: STATUTORY_VEHICLE_DOCS },
    archivedAt: null,
    verification: { $ne: "rejected" },
  })
    .select("type expiryDate verification createdAt")
    .sort({ createdAt: -1 });
  if (session) docsQ.session(session);
  const canonicalDocs = await docsQ.lean();

  const latestByType = new Map();
  for (const d of canonicalDocs) {
    if (!latestByType.has(d.type)) latestByType.set(d.type, d);
  }

  const expired = [];
  for (const t of STATUTORY_VEHICLE_DOCS) {
    const canDoc = latestByType.get(t);
    const exp = canDoc ? canDoc.expiryDate : vehicle.documents?.[t]?.expiryDate;
    if (exp && new Date(exp) < refDate) expired.push(t);
  }
  return expired;
}

/**
 * Shared eligibility guard used both when assigning/creating/editing a trip AND when starting a trip.
 * Enforces active route + operatingDays, vehicle statutory documents, driver staffRole & valid licence.
 * An organization owner may supply `overrideEligibility: true` with `overrideReason` (audited).
 */
export async function assertEligible(
  org,
  {
    route,
    vehicle,
    driver,
    scheduledDate,
    end,
    overrideEligibility = false,
    overrideReason,
    actorRole,
    req,
    session = null,
  },
) {
  if (overrideEligibility && actorRole !== "owner") {
    throw forbidden("Only an organization owner can override eligibility checks");
  }
  if (overrideEligibility && (!overrideReason || overrideReason.trim().length < 3)) {
    throw badRequest("Provide a reason (min 3 characters) when overriding eligibility checks");
  }

  const refDate = end ?? new Date();
  const issues = [];

  if (route) {
    if (!route.active) issues.push(`Route ${route.code || route.name} is inactive`);
    if (
      scheduledDate &&
      Array.isArray(route.operatingDays) &&
      route.operatingDays.length > 0 &&
      !route.operatingDays.includes(dayOfWeek(scheduledDate))
    ) {
      issues.push(
        `Route ${route.code || route.name} does not operate on ${scheduledDate}`,
      );
    }
  }

  if (vehicle) {
    const expiredDocs = await findExpiredVehicleDocs(org, vehicle, refDate, session);
    if (expiredDocs.length) {
      issues.push(
        `Vehicle ${vehicle.registrationNumber} has expired ${expiredDocs.join(", ")}`,
      );
    }
    if (route && vehicle.capacity) {
      const pq = PassengerAssignment.countDocuments({
        organization: org,
        route: route._id,
        active: true,
      });
      if (session) pq.session(session);
      const assignedCount = await pq;
      if (assignedCount > vehicle.capacity) {
        issues.push(
          `Vehicle ${vehicle.registrationNumber} capacity (${vehicle.capacity}) is below ${assignedCount} riders on route ${route.code || route.name}`,
        );
      }
    }
  }

  if (driver) {
    if (driver.staffRole && driver.staffRole !== "driver") {
      issues.push(
        `${driver.name} is registered as ${driver.staffRole}, not a driver`,
      );
    }
    const licQ = Document.findOne({
      organization: org,
      ownerType: "driver",
      owner: driver._id,
      type: "licence",
      archivedAt: null,
      verification: { $ne: "rejected" },
    })
      .select("expiryDate number")
      .sort({ createdAt: -1 });
    if (session) licQ.session(session);
    const licDoc = await licQ.lean();
    const licExp = licDoc?.expiryDate ?? driver.licence?.expiryDate;
    const licNum = licDoc?.number ?? driver.licence?.number;
    if (!licNum || !licExp) {
      issues.push(`Driver ${driver.name} does not have a valid licence on file`);
    } else if (new Date(licExp) < refDate) {
      issues.push(`Driver ${driver.name}'s licence expires before this trip ends`);
    }
  }

  if (issues.length) {
    if (overrideEligibility && actorRole === "owner") {
      if (req) {
        await audit(req, "trip.eligibility_override", "Trip", null, {
          issues,
          reason: overrideReason,
        });
      }
      return issues;
    }
    throw conflict(issues[0], { issues });
  }
  return [];
}

/** Find another active trip that overlaps [start, end) for the same vehicle/driver/attendant. */
export async function findConflicts(
  org,
  { vehicle, driver, attendant, start, end, excludeId, session = null },
) {
  const resources = [];
  if (vehicle) resources.push({ vehicle });
  if (driver) resources.push({ driver }, { attendant: driver });
  if (attendant) resources.push({ attendant }, { driver: attendant });
  if (!resources.length) return [];
  const q = {
    organization: org,
    status: { $in: ACTIVE_STATUSES },
    scheduledDeparture: { $lt: end },
    expectedArrival: { $gt: start },
    $or: resources,
  };
  if (excludeId) q._id = { $ne: excludeId };
  const query = Trip.find(q).select(
    "tripNumber vehicle driver attendant scheduledDeparture expectedArrival",
  );
  if (session) query.session(session);
  return query.lean();
}

export async function assertResources(
  org,
  {
    vehicle,
    driver,
    attendant,
    route,
    scheduledDate,
    start,
    end,
    excludeId,
    overrideEligibility = false,
    overrideReason,
    actorRole,
    req,
    session = null,
  },
) {
  let v = null,
    d = null,
    a = null;
  if (vehicle) {
    const vq = Vehicle.findOne({ _id: vehicle, organization: org, archivedAt: null });
    if (session) vq.session(session);
    v = await vq;
    if (!v) throw notFound("Vehicle not found");
    if (UNAVAILABLE_VEHICLE.includes(v.status))
      throw conflict(
        `Vehicle ${v.registrationNumber} is ${v.status.replace("_", " ")}`,
      );
  }
  if (driver) {
    const dq = Driver.findOne({ _id: driver, organization: org, archivedAt: null });
    if (session) dq.session(session);
    d = await dq;
    if (!d) throw notFound("Driver not found");
    if (UNAVAILABLE_DRIVER.includes(d.status))
      throw conflict(`Driver ${d.name} is ${d.status.replace("_", " ")}`);
  }
  if (attendant) {
    const aq = Driver.findOne({ _id: attendant, organization: org, archivedAt: null });
    if (session) aq.session(session);
    a = await aq;
    if (!a) throw notFound("Attendant not found");
    if (UNAVAILABLE_DRIVER.includes(a.status))
      throw conflict(`${a.name} is ${a.status.replace("_", " ")}`);
  }
  if (driver && attendant && String(driver) === String(attendant))
    throw badRequest("Driver and attendant must be different people");

  await assertEligible(org, {
    route,
    vehicle: v,
    driver: d,
    scheduledDate,
    end,
    overrideEligibility,
    overrideReason,
    actorRole,
    req,
    session,
  });

  const clashes = await findConflicts(org, {
    vehicle,
    driver,
    attendant,
    start,
    end,
    excludeId,
    session,
  });
  if (clashes.length) {
    throw conflict(
      `Assignment conflicts with trip ${clashes.map((c) => c.tripNumber).join(", ")}`,
      clashes.map((c) => c.tripNumber),
    );
  }
  return { v, d, a };
}

/** Bump resource assignSeq inside an active transaction to serialize cross-process assignments. */
async function bumpLocks(org, { vehicle, driver, attendant }, session) {
  const ops = [];
  if (vehicle)
    ops.push(
      Vehicle.findOneAndUpdate(
        { _id: vehicle, organization: org },
        { $inc: { assignSeq: 1 } },
        session ? { session } : {},
      ),
    );
  for (const did of [driver, attendant].filter(Boolean)) {
    ops.push(
      Driver.findOneAndUpdate(
        { _id: did, organization: org },
        { $inc: { assignSeq: 1 } },
        session ? { session } : {},
      ),
    );
  }
  await Promise.all(ops);
}

const lockKeysFor = (org, ...ids) =>
  ids.filter(Boolean).map((x) => `${org}:trip-res:${x}`);

export async function buildSnapshot(org, routeId, session = null) {
  const rq = Route.findOne({ _id: routeId, organization: org, archivedAt: null });
  if (session) rq.session(session);
  const route = await rq;
  if (!route) throw notFound("Route not found");
  const stops = route.stops.filter((s) => s.active);
  if (stops.length < 2)
    throw conflict("The route needs at least 2 active stops");
  return {
    route,
    snapshot: {
      version: route.version,
      name: route.name,
      code: route.code,
      plannedDistanceKm: route.plannedDistanceKm,
      stops: stops.map((s) => ({
        _id: s._id,
        name: s.name,
        address: s.address,
        location: { lat: s.location.lat, lng: s.location.lng },
        sequence: s.sequence,
        plannedArrival: s.plannedArrival,
        plannedDeparture: s.plannedDeparture,
        allowsPickup: s.allowsPickup,
        allowsDropoff: s.allowsDropoff,
      })),
    },
  };
}

export async function createTrip(org, userId, input, extra = {}) {
  const { route, snapshot } = await buildSnapshot(org, input.route);
  if (input.expectedArrival <= input.scheduledDeparture)
    throw badRequest("Expected arrival must be after departure");
  const hasResources = input.vehicle && input.driver;

  const lockKeys = lockKeysFor(org, input.vehicle, input.driver, input.attendant);
  return withResourceLocks(lockKeys, async () => {
    const seq = await nextSeq(org, "trip");
    const number = `TRP-${String(seq).padStart(5, "0")}`;
    return withTransaction(async (session) => {
      await bumpLocks(org, input, session);
      await assertResources(org, {
        vehicle: input.vehicle,
        driver: input.driver,
        attendant: input.attendant,
        route,
        scheduledDate: input.scheduledDate,
        start: input.scheduledDeparture,
        end: input.expectedArrival,
        overrideEligibility: input.overrideEligibility,
        overrideReason: input.overrideReason,
        actorRole: input.actorRole,
        req: input.req,
        session,
      });
      const docs = await Trip.create(
        [
          {
            organization: org,
            tripNumber: number,
            tripType: input.tripType,
            route: route._id,
            routeSnapshot: snapshot,
            scheduledDate: input.scheduledDate,
            scheduledDeparture: input.scheduledDeparture,
            expectedArrival: input.expectedArrival,
            vehicle: input.vehicle ?? null,
            driver: input.driver ?? null,
            attendant: input.attendant ?? null,
            notes: input.notes,
            status: hasResources ? "assigned" : "scheduled",
            history: [
              {
                by: userId,
                action: "created",
                to: hasResources ? "assigned" : "scheduled",
              },
            ],
            ...extra,
          },
        ],
        session ? { session } : {},
      );
      return docs[0];
    });
  });
}

/** Update trip schedule/resources atomically under resource lock & transaction. */
export async function updateTripAssignment(
  org,
  tripId,
  userId,
  b,
  { start, end, overrideEligibility, overrideReason, actorRole, req },
) {
  const existing = await Trip.findOne({ _id: tripId, organization: org });
  if (!existing) throw notFound("Trip not found");
  const lockKeys = lockKeysFor(
    org,
    existing.vehicle,
    existing.driver,
    existing.attendant,
    b.vehicle,
    b.driver,
    b.attendant,
  );
  return withResourceLocks(lockKeys, () =>
    withTransaction(async (session) => {
      const tq = Trip.findOne({ _id: tripId, organization: org });
      if (session) tq.session(session);
      const trip = await tq;
      if (!trip) throw notFound("Trip not found");
      if (!EDITABLE.includes(trip.status))
        throw conflict(`A ${trip.status.replace("_", " ")} trip can't be edited`);
      const rq = Route.findOne({ _id: trip.route, organization: org, archivedAt: null });
      if (session) rq.session(session);
      const route = await rq;
      await bumpLocks(org, b, session);
      await assertResources(org, {
        vehicle: b.vehicle,
        driver: b.driver,
        attendant: b.attendant,
        route,
        scheduledDate: b.scheduledDate,
        start,
        end,
        excludeId: trip._id,
        overrideEligibility,
        overrideReason,
        actorRole,
        req,
        session,
      });
      const prevDriver = String(trip.driver ?? "");
      const rescheduled =
        +start !== +trip.scheduledDeparture || +end !== +trip.expectedArrival;
      Object.assign(trip, {
        tripType: b.tripType,
        scheduledDate: b.scheduledDate,
        scheduledDeparture: start,
        expectedArrival: end,
        vehicle: b.vehicle ?? null,
        driver: b.driver ?? null,
        attendant: b.attendant ?? null,
        notes: b.notes,
      });
      const complete = trip.vehicle && trip.driver;
      const prev = trip.status;
      if (prev === "scheduled" && complete) trip.status = "assigned";
      if ((prev === "assigned" || prev === "ready") && !complete)
        trip.status = "scheduled";
      trip.history.push({
        by: userId,
        action: rescheduled ? "rescheduled" : "updated",
        from: prev,
        to: trip.status,
      });
      await trip.save(session ? { session } : {});
      return { trip, prevDriver };
    }),
  );
}

/** Swap vehicle/driver/attendant atomically under resource lock & transaction. */
export async function replaceTripResources(org, tripId, userId, b, req) {
  const existing = await Trip.findOne({ _id: tripId, organization: org });
  if (!existing) throw notFound("Trip not found");
  const lockKeys = lockKeysFor(
    org,
    existing.vehicle,
    existing.driver,
    existing.attendant,
    b.vehicle,
    b.driver,
    b.attendant,
  );
  return withResourceLocks(lockKeys, () =>
    withTransaction(async (session) => {
      const tq = Trip.findOne({ _id: tripId, organization: org });
      if (session) tq.session(session);
      const trip = await tq;
      if (!trip) throw notFound("Trip not found");
      if (
        !["scheduled", "assigned", "ready", "in_progress", "delayed"].includes(
          trip.status,
        )
      )
        throw conflict("This trip can no longer be changed");
      const live = ["in_progress", "delayed"].includes(trip.status);
      const next = {
        vehicle: b.vehicle ?? trip.vehicle,
        driver: b.driver ?? trip.driver,
        attendant: b.attendant ?? trip.attendant,
      };
      const rq = Route.findOne({ _id: trip.route, organization: org, archivedAt: null });
      if (session) rq.session(session);
      const route = await rq;
      await bumpLocks(org, next, session);
      const { v, d } = await assertResources(org, {
        ...next,
        route,
        scheduledDate: trip.scheduledDate,
        start: trip.scheduledDeparture,
        end: trip.expectedArrival,
        excludeId: trip._id,
        overrideEligibility: b.overrideEligibility,
        overrideReason: b.overrideReason,
        actorRole: req?.user?.role,
        req,
        session,
      });
      if (live) {
        if (b.vehicle && v.status === "on_trip")
          throw conflict("Replacement vehicle is on another trip");
        if (b.driver && d.status === "on_duty")
          throw conflict("Replacement driver is on another trip");
        if (b.vehicle) {
          if (trip.vehicle) {
            const ovq = Vehicle.findOne({ _id: trip.vehicle, organization: org });
            if (session) ovq.session(session);
            const ov = await ovq;
            if (ov && ov.status === "on_trip") {
              ov.status = ov.assignedDriver ? "assigned" : "available";
              await ov.save(session ? { session } : {});
            }
          }
          v.status = "on_trip";
          await v.save(session ? { session } : {});
        }
        if (b.driver) {
          if (trip.driver) {
            await Driver.updateOne(
              { _id: trip.driver, organization: org, status: "on_duty" },
              { status: "active" },
              session ? { session } : {},
            );
          }
          d.status = "on_duty";
          await d.save(session ? { session } : {});
        }
      }
      Object.assign(trip, next);
      trip.history.push({
        by: userId,
        action: "replaced",
        from: trip.status,
        to: trip.status,
        note: b.reason,
      });
      await trip.save(session ? { session } : {});
      return trip;
    }),
  );
}

/** Free the vehicle and driver after a trip leaves in_progress/delayed. */
export async function releaseResources(org, trip, session = null) {
  if (trip.vehicle) {
    const vq = Vehicle.findOne({ _id: trip.vehicle, organization: org });
    if (session) vq.session(session);
    const v = await vq;
    if (v && v.status === "on_trip") {
      v.status = v.assignedDriver ? "assigned" : "available";
      await v.save(session ? { session } : {});
    }
  }
  if (trip.driver)
    await Driver.updateOne(
      { _id: trip.driver, organization: org, status: "on_duty" },
      { status: "active" },
      session ? { session } : {},
    );
}

const NEEDS_REASON = ["cancelled", "aborted", "delayed"];

/**
 * The single place a trip changes status. Used by dispatchers (web) and drivers (mobile) so both obey the
 * same rules: legal transitions only, eligibility & availability checked at start, child-on-board check on
 * complete, and resources released at the end.
 */
export async function applyTransition(
  org,
  trip,
  to,
  {
    reason,
    actualDistanceKm,
    actor,
    actorRole,
    req,
    overrideEligibility = false,
    overrideReason,
    resolutions = [],
  } = {},
) {
  const from = trip.status;
  if (!TRANSITIONS[from].includes(to))
    throw conflict(
      `A ${from.replace("_", " ")} trip can't move to ${to.replace("_", " ")}`,
    );
  if (NEEDS_REASON.includes(to) && !reason)
    throw badRequest("A reason is required");
  if (
    ["assigned", "ready", "in_progress"].includes(to) &&
    !(trip.vehicle && trip.driver)
  )
    throw conflict("Assign a vehicle and a driver first");

  if (to === "in_progress" && from === "ready") {
    const lockKeys = lockKeysFor(org, trip.vehicle, trip.driver);
    await withResourceLocks(lockKeys, () =>
      withTransaction(async (session) => {
        const vq = Vehicle.findOne({ _id: trip.vehicle, organization: org });
        const dq = Driver.findOne({ _id: trip.driver, organization: org });
        const rq = Route.findOne({ _id: trip.route, organization: org, archivedAt: null });
        if (session) {
          vq.session(session);
          dq.session(session);
          rq.session(session);
        }
        const [v, d, route] = await Promise.all([vq, dq, rq]);
        if (!v || UNAVAILABLE_VEHICLE.includes(v.status))
          throw conflict("Vehicle is not available");
        if (v.status === "on_trip")
          throw conflict("Vehicle is already on another trip");
        if (!d || UNAVAILABLE_DRIVER.includes(d.status))
          throw conflict("Driver is not available");
        if (d.status === "on_duty")
          throw conflict("Driver is already on another trip");
        await assertEligible(org, {
          route,
          vehicle: v,
          driver: d,
          scheduledDate: trip.scheduledDate,
          end: trip.expectedArrival,
          overrideEligibility,
          overrideReason,
          actorRole,
          req,
          session,
        });
        v.status = "on_trip";
        d.status = "on_duty";
        await Promise.all([
          v.save(session ? { session } : {}),
          d.save(session ? { session } : {}),
        ]);
      }),
    );
    trip.actualStart = new Date();
    // BL-16: capture an immutable manifest snapshot when transitioning to in_progress.
    if (!trip.manifestSnapshot?.length) {
      const asg = await PassengerAssignment.find({
        organization: org,
        route: trip.route,
        active: true,
      })
        .populate("passenger")
        .lean();
      const seqOf = (stopId, name) =>
        (stopId &&
          trip.routeSnapshot?.stops?.find(
            (s) => String(s._id) === String(stopId),
          )?.sequence) ??
        trip.routeSnapshot?.stops?.find((s) => s.name === name)?.sequence ??
        null;
      trip.manifestSnapshot = asg
        .filter((a) => a.passenger && !a.passenger.archivedAt)
        .map((a) => ({
          passenger: a.passenger._id,
          name: a.passenger.name,
          identifier: a.passenger.identifier,
          grade: a.passenger.grade,
          guardian: a.passenger.guardian,
          pickupStopId: a.pickupStopId,
          pickupStop: a.pickupStop,
          pickupSequence: seqOf(a.pickupStopId, a.pickupStop),
          dropStopId: a.dropStopId,
          dropStop: a.dropStop,
          dropSequence: seqOf(a.dropStopId, a.dropStop),
        }));
    }
  }

  if (to === "completed") {
    const { effective } = await effectiveEvents(org, trip._id);
    const states = passengerStates(effective);
    const stillBoardedIds = [...states.entries()]
      .filter(([, st]) => st.status === "boarded")
      .map(([pid]) => pid);
    if (stillBoardedIds.length) {
      const byPid = new Map(
        (resolutions || []).map((r) => [String(r.passenger), r]),
      );
      const unresolvedIds = stillBoardedIds.filter((pid) => !byPid.has(pid));
      const docs = await Passenger.find({
        _id: { $in: stillBoardedIds },
        organization: org,
      })
        .select("name")
        .lean();
      const nameById = new Map(docs.map((p) => [String(p._id), p.name]));

      if (unresolvedIds.length) {
        const list = unresolvedIds.map((pid) => ({
          _id: pid,
          name: nameById.get(pid) ?? "Passenger",
          stopSequence: states.get(pid)?.stopSequence ?? null,
        }));
        const names = list.map((p) => p.name);
        passengersLeftOnBoard(trip, names);
        throw conflict(
          `Cannot complete trip while passenger(s) are still on board: ${names.join(", ")}`,
          { code: "PASSENGERS_ON_BOARD", passengers: list },
        );
      }

      const fallbackSeq =
        trip.routeSnapshot?.stops?.[trip.routeSnapshot.stops.length - 1]?.sequence ??
        1;
      for (const pid of stillBoardedIds) {
        const resItem = byPid.get(pid);
        await TripEvent.create({
          organization: org,
          trip: trip._id,
          type:
            resItem.status === "missing"
              ? "passenger_missing"
              : "passenger_dropped",
          at: new Date(),
          actor,
          source: req?.originalUrl?.includes("/driver/") ? "mobile" : "web",
          passenger: pid,
          stopSequence: resItem.stopSequence ?? fallbackSeq,
          notes: resItem.notes || "Resolved at trip completion",
        });
      }
      passengersLeftOnBoard(
        trip,
        stillBoardedIds.map((pid) => `${nameById.get(pid) ?? "Passenger"} (resolved)`),
      );
    }
  }

  if (to === "delayed") trip.delayReason = reason;
  if (to === "cancelled") trip.cancellationReason = reason;
  if (to === "completed" || to === "aborted") {
    trip.actualEnd = new Date();
    if (actualDistanceKm != null) trip.actualDistanceKm = actualDistanceKm;
    if (to === "aborted") trip.cancellationReason = reason;
    await releaseResources(org, trip);
  }
  trip.status = to;
  trip.history.push({ by: actor, action: "status", from, to, note: reason });
  await trip.save();
  const EV = {
    in_progress: from === "ready" ? "trip_started" : null,
    delayed: "delay_reported",
    completed: "trip_completed",
    cancelled: "trip_cancelled",
    aborted: "trip_aborted",
  };
  if (EV[to]) await recordSystemEvent(trip, EV[to], { actor, notes: reason });
  emitToOrg(org, "trip:status", {
    tripId: trip.id,
    tripNumber: trip.tripNumber,
    status: to,
    vehicleId: trip.vehicle ? String(trip.vehicle) : null,
  });
  tripStatusChanged(trip, to, reason, actor);
  return { trip, from };
}
