import { emitToOrg } from "../../realtime.js";
import { tripAssigned, tripStatusChanged } from "../notifications/triggers.js";
import {
  assertCanOperate,
  ownTripFilter,
  recordSystemEvent,
} from "../events/events.service.js";
import { Router } from "express";
import { z } from "zod";
import { Trip, TRIP_STATUSES } from "../../models/Trip.js";
import { Organization } from "../../models/Organization.js";
import { protect, requirePermission, orgScope } from "../../middleware/auth.js";
import { validate } from "../../middleware/validate.js";
import { ah } from "../../utils/asyncHandler.js";
import { badRequest, notFound } from "../../utils/errors.js";
import { meta, pageQuery } from "../../utils/pagination.js";
import { audit } from "../../models/AuditLog.js";
import { dateInZone, zonedToUtc } from "../../utils/time.js";
import {
  applyTransition,
  createTrip,
  replaceTripResources,
  updateTripAssignment,
} from "./trip.service.js";

const r = Router();
r.use(protect);

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use HH:mm");
const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");
const id = z.string().regex(/^[a-f\d]{24}$/i, "Invalid id");
const TYPES = ["morning", "afternoon", "outbound", "return", "custom"];

const tripBody = z.object({
  route: id,
  tripType: z.enum(TYPES).default("custom"),
  scheduledDate: ymd,
  departureTime: hhmm,
  durationMin: z.coerce.number().int().min(1).max(1440),
  vehicle: id.nullable().optional(),
  driver: id.nullable().optional(),
  attendant: id.nullable().optional(),
  notes: z.string().max(1000).optional(),
  overrideEligibility: z.boolean().optional(),
  overrideReason: z.string().trim().max(300).optional(),
  allowBackfill: z.boolean().optional(),
});

const orgTz = async (req) =>
  (await Organization.findById(req.user.organization).select("timezone"))
    .timezone;
const window = (b, tz) => {
  const start = zonedToUtc(b.scheduledDate, b.departureTime, tz);
  return { start, end: new Date(start.getTime() + b.durationMin * 60000) };
};

const listQuery = pageQuery.extend({
  status: z.enum(TRIP_STATUSES).optional(),
  date: ymd.optional(),
  from: ymd.optional(),
  to: ymd.optional(),
  route: id.optional(),
  vehicle: id.optional(),
  driver: id.optional(),
});

r.get(
  "/",
  requirePermission("trips:read"),
  validate(listQuery, "query"),
  ah(async (req, res) => {
    const q = req.query;
    const filter = { ...orgScope(req), ...(await ownTripFilter(req)) };
    if (q.status) filter.status = q.status;
    if (q.date) filter.scheduledDate = q.date;
    else if (q.from || q.to)
      filter.scheduledDate = {
        ...(q.from && { $gte: q.from }),
        ...(q.to && { $lte: q.to }),
      };
    if (q.route) filter.route = q.route;
    if (q.vehicle) filter.vehicle = q.vehicle;
    if (q.driver) filter.driver = q.driver;
    if (q.search)
      filter.tripNumber = new RegExp(q.search.replace(/[^\w-]/g, ""), "i");
    const [items, total] = await Promise.all([
      Trip.find(filter)
        .select("-history -routeSnapshot.stops")
        .populate("vehicle", "registrationNumber")
        .populate("driver", "name")
        .populate("attendant", "name")
        .sort({ scheduledDeparture: 1 })
        .skip((q.page - 1) * q.limit)
        .limit(q.limit),
      Trip.countDocuments(filter),
    ]);
    res.json({
      success: true,
      data: items,
      meta: meta(q.page, q.limit, total),
    });
  }),
);

r.post(
  "/",
  requirePermission("trips:write"),
  validate(tripBody),
  ah(async (req, res) => {
    const b = req.body;
    const tz = await orgTz(req);
    const today = dateInZone(new Date(), tz);
    if (b.scheduledDate < today && !(b.allowBackfill && ["owner", "admin"].includes(req.user.role))) {
      throw badRequest("Cannot schedule a trip on a past date");
    }
    const { start, end } = window(b, tz);
    const trip = await createTrip(req.user.organization, req.user._id, {
      ...b,
      scheduledDeparture: start,
      expectedArrival: end,
      actorRole: req.user.role,
      req,
    });
    await recordSystemEvent(trip, "trip_created", { actor: req.user._id });
    if (trip.driver)
      await recordSystemEvent(trip, "driver_assigned", { actor: req.user._id });
    if (trip.vehicle)
      await recordSystemEvent(trip, "vehicle_assigned", {
        actor: req.user._id,
      });
    tripAssigned(trip);
    await audit(req, "trip.create", "Trip", trip.id);
    res.status(201).json({ success: true, data: trip });
  }),
);

r.get(
  "/:id",
  requirePermission("trips:read"),
  ah(async (req, res) => {
    const t = await Trip.findOne({ _id: req.params.id, ...orgScope(req) })
      .populate("vehicle", "registrationNumber status")
      .populate("driver", "name phone")
      .populate("attendant", "name phone")
      .populate("history.by", "name");
    if (!t) throw notFound("Trip not found");
    // Drivers and attendants may only read trips they are assigned to.
    await assertCanOperate(req, {
      driver: t.driver?._id,
      attendant: t.attendant?._id,
    });
    res.json({ success: true, data: t });
  }),
);

// Edit schedule/resources before the trip starts. Route cannot change (create a new trip instead).
r.put(
  "/:id",
  requirePermission("trips:write"),
  validate(tripBody.omit({ route: true })),
  ah(async (req, res) => {
    const b = req.body;
    const tz = await orgTz(req);
    const today = dateInZone(new Date(), tz);
    if (b.scheduledDate < today && !(b.allowBackfill && ["owner", "admin"].includes(req.user.role))) {
      throw badRequest("Cannot reschedule a trip to a past date");
    }
    const { start, end } = window(b, tz);
    const { trip, prevDriver } = await updateTripAssignment(
      req.user.organization,
      req.params.id,
      req.user._id,
      b,
      {
        start,
        end,
        overrideEligibility: b.overrideEligibility,
        overrideReason: b.overrideReason,
        actorRole: req.user.role,
        req,
      },
    );
    if (trip.driver && String(trip.driver) !== prevDriver) tripAssigned(trip);
    await audit(req, "trip.update", "Trip", trip.id);
    res.json({ success: true, data: trip });
  }),
);

const resolutionItem = z.object({
  passenger: id,
  status: z.enum(["dropped", "missing"]),
  stopSequence: z.coerce.number().int().min(1).optional(),
  notes: z.string().trim().max(300).optional(),
});
const transitionBody = z.object({
  to: z.enum(TRIP_STATUSES),
  reason: z.string().trim().max(500).optional(),
  actualDistanceKm: z.coerce.number().min(0).optional(),
  resolutions: z.array(resolutionItem).optional(),
  overrideEligibility: z.boolean().optional(),
  overrideReason: z.string().trim().max(300).optional(),
  allowBackfill: z.boolean().optional(),
});
const NEEDS_REASON = ["cancelled", "aborted", "delayed"];

r.post(
  "/:id/transition",
  requirePermission("trips:dispatch"),
  validate(transitionBody),
  ah(async (req, res) => {
    const {
      to,
      reason,
      actualDistanceKm,
      resolutions,
      overrideEligibility,
      overrideReason,
    } = req.body;
    const trip = await Trip.findOne({ _id: req.params.id, ...orgScope(req) });
    if (!trip) throw notFound("Trip not found");
    const from = trip.status;
    await applyTransition(req.user.organization, trip, to, {
      reason,
      actualDistanceKm,
      actor: req.user._id,
      actorRole: req.user.role,
      req,
      overrideEligibility,
      overrideReason,
      resolutions,
    });
    await audit(req, "trip.transition", "Trip", trip.id, { from, to });
    res.json({ success: true, data: trip });
  }),
);

// Swap vehicle/driver/attendant, including mid-trip (e.g. breakdown). Always recorded in history.
const replaceBody = z.object({
  vehicle: id.optional(),
  driver: id.optional(),
  attendant: id.optional(),
  reason: z.string().trim().min(3).max(500),
  overrideEligibility: z.boolean().optional(),
  overrideReason: z.string().trim().max(300).optional(),
  allowBackfill: z.boolean().optional(),
});
r.post(
  "/:id/replace",
  requirePermission("trips:dispatch"),
  validate(replaceBody),
  ah(async (req, res) => {
    const org = req.user.organization;
    const b = req.body;
    if (!b.vehicle && !b.driver && !b.attendant)
      throw badRequest("Choose something to replace");
    const trip = await replaceTripResources(org, req.params.id, req.user._id, b, req);
    if (b.vehicle)
      await recordSystemEvent(trip, "vehicle_assigned", {
        actor: req.user._id,
        notes: b.reason,
      });
    if (b.driver)
      await recordSystemEvent(trip, "driver_assigned", {
        actor: req.user._id,
        notes: b.reason,
      });
    if (b.driver) tripAssigned(trip);
    await audit(req, "trip.replace", "Trip", trip.id, b);
    res.json({ success: true, data: trip });
  }),
);

export default r;
