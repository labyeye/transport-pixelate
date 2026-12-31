import { Router } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { Consignment, CONSIGNMENT_STATUSES } from "../../models/Consignment.js";
import { Driver } from "../../models/Driver.js";
import { DutySession } from "../../models/DutySession.js";
import { Organization } from "../../models/Organization.js";
import { Trip, TRIP_STATUSES } from "../../models/Trip.js";
import { Vehicle, VEHICLE_STATUSES } from "../../models/Vehicle.js";
import { VehiclePosition } from "../../models/VehiclePosition.js";
import { orgScope, requirePermission } from "../../middleware/auth.js";
import { addressOf } from "../../utils/address.js";
import { ah } from "../../utils/asyncHandler.js";
import { badRequest, forbidden } from "../../utils/errors.js";
import { escapeRegex } from "../../utils/pagination.js";
import { can } from "../../utils/permissions.js";
import { dateInZone } from "../../utils/time.js";
import { ewayFilter } from "../consignments/consignments.routes.js";
import { assertActive } from "../saas/subscription.service.js";
import { mount } from "./nestoConnect.js";

// Read-only data for Nesto. Only the fields listed here leave NestTransport: no Aadhaar, PAN, bank, pay,
// licence number, address or passenger data. Access follows the same role permissions as the app.
const r = Router();
const MAX_ROWS = 50;
const DAY = 86_400_000;

// The Nesto server asks for many people from one address.
r.use(rateLimit({ windowMs: 60_000, limit: process.env.NODE_ENV === "test" ? 10_000 : 600 }));
mount(r, async (user) => {
  if (["driver", "attendant"].includes(user.role)) throw forbidden("Only office staff can connect Nesto.");
  const org = await Organization.findById(user.organization).select("name status timezone").lean();
  if (!org || org.status !== "active") throw forbidden("Organization is suspended");
  await assertActive(user.organization);
  if (!user.termsAcceptedAt) throw forbidden("Open NestTransport and accept its terms first.");
  return { name: user.name, role: user.role, company: org.name };
});

const date = z.iso.date();
const text = z.string().trim().max(80).optional();
const read = (schema, permission, run) => [
  requirePermission(permission),
  ah(async (req, res) => {
    const q = schema.safeParse(req.query);
    if (!q.success) throw badRequest("Wrong values. Dates must be YYYY-MM-DD.");
    const org = await Organization.findById(req.user.organization).select("timezone").lean();
    req.day = (d) => (d ? dateInZone(new Date(d), org?.timezone ?? "Asia/Kolkata") : null);
    req.time = (d) =>
      d ? new Intl.DateTimeFormat("en-GB", { timeZone: org?.timezone ?? "Asia/Kolkata", dateStyle: "short", timeStyle: "short" }).format(new Date(d)) : null;
    res.json({ success: true, data: await run(req, q.data) });
  }),
];
const like = (v) => ({ $regex: escapeRegex(v), $options: "i" });
// "MH 12 AB 1234", "mh12ab1234" and "MH-12-AB-1234" are the same vehicle.
const likePlate = (v) => ({ $regex: [...v.replace(/[^a-z0-9]/gi, "")].join("[^A-Za-z0-9]*") || "$^", $options: "i" });
const countBy = async (Model, match) =>
  Object.fromEntries(
    (await Model.aggregate([{ $match: match }, { $group: { _id: "$status", n: { $sum: 1 } } }])).map((x) => [x._id, x.n]),
  );

r.get(
  "/vehicles",
  read(z.object({ search: text, status: z.enum(VEHICLE_STATUSES).optional() }), "vehicles:read", async (req, q) => {
    const scope = { ...orgScope(req), archivedAt: null };
    const filter = {
      ...scope,
      ...(q.status && { status: q.status }),
      ...(q.search && { $or: [{ registrationNumber: likePlate(q.search) }, ...["fleetNumber", "category", "make", "model"].map((k) => ({ [k]: like(q.search) }))] }),
    };
    const [by_status, total, rows] = await Promise.all([
      countBy(Vehicle, scope),
      Vehicle.countDocuments(filter),
      Vehicle.find(filter).select("registrationNumber category make model status odometer assignedDriver").populate("assignedDriver", "name phone").sort({ registrationNumber: 1 }).limit(MAX_ROWS).lean(),
    ]);
    const spots = can(req.user.role, "tracking:read")
      ? await VehiclePosition.find({ ...orgScope(req), vehicle: { $in: rows.map((v) => v._id) } }).lean()
      : [];
    const spotOf = new Map(spots.map((p) => [String(p.vehicle), p]));
    // An address costs a map lookup, so only when few vehicles are asked for.
    const named = rows.length <= 3;
    const vehicles = [];
    for (const v of rows) {
      const p = spotOf.get(String(v._id));
      vehicles.push({
        number: v.registrationNumber,
        type: [v.category, v.make, v.model].filter(Boolean).join(" "),
        status: v.status,
        driver: v.assignedDriver?.name,
        ...(can(req.user.role, "drivers:read") && { driver_phone: v.assignedDriver?.phone }),
        odometer_km: v.odometer,
        ...(p && {
          last_seen: req.time(p.recordedAt),
          speed_kmh: Math.round(p.speedKmh || 0),
          ...(named && { place: (await addressOf(p.lat, p.lng)) || `${p.lat.toFixed(4)}, ${p.lng.toFixed(4)}` }),
        }),
      });
    }
    return { fleet_by_status: by_status, total, vehicles };
  }),
);

r.get(
  "/drivers",
  read(z.object({ search: text, onDuty: z.enum(["true"]).optional() }), "drivers:read", async (req, q) => {
    const scope = { ...orgScope(req), archivedAt: null };
    const [open, trips] = await Promise.all([
      DutySession.find({ ...orgScope(req), endedAt: null }).select("driver startedAt km vehicle").populate("vehicle", "registrationNumber").lean(),
      Trip.distinct("driver", { ...orgScope(req), status: { $in: ["in_progress", "delayed"] } }),
    ]);
    const duty = new Map(open.map((s) => [String(s.driver), s]));
    // On duty = duty started from the phone, on a trip, or marked so by the office.
    const working = { $or: [{ status: "on_duty" }, { _id: { $in: [...open.map((s) => s.driver), ...trips] } }] };
    const filter = {
      ...scope,
      $and: [q.onDuty ? working : {}, q.search ? { $or: ["name", "phone", "employeeId"].map((k) => ({ [k]: like(q.search) })) } : {}],
    };
    const [people, on_duty, total, rows] = await Promise.all([
      Driver.countDocuments(scope),
      Driver.countDocuments({ ...scope, ...working }),
      Driver.countDocuments(filter),
      Driver.find(filter).select("name phone staffRole status licence.expiryDate assignedVehicle").populate("assignedVehicle", "registrationNumber").sort({ name: 1 }).limit(MAX_ROWS).lean(),
    ]);
    return {
      crew_total: people,
      on_duty,
      total,
      drivers: rows.map((d) => {
        const s = duty.get(String(d._id));
        return {
          name: d.name,
          phone: d.phone,
          role: d.staffRole,
          status: d.status,
          vehicle: (s?.vehicle ?? d.assignedVehicle)?.registrationNumber,
          licence_expires: req.day(d.licence?.expiryDate),
          ...(s && { on_duty_since: req.time(s.startedAt), km_on_duty: Math.round(s.km || 0) }),
        };
      }),
    };
  }),
);

r.get(
  "/trips",
  read(z.object({ from: date, to: date, status: z.enum(TRIP_STATUSES).optional() }), "trips:read", async (req, q) => {
    if (q.from > q.to) throw badRequest("The start date must be before the end date.");
    const all = { ...orgScope(req), scheduledDate: { $gte: q.from, $lte: q.to } };
    const filter = { ...all, ...(q.status && { status: q.status }) };
    const [by_status, total, rows] = await Promise.all([
      countBy(Trip, all),
      Trip.countDocuments(filter),
      Trip.find(filter)
        .select("tripNumber routeSnapshot.name scheduledDeparture expectedArrival status delayReason vehicle driver")
        .populate("vehicle", "registrationNumber")
        .populate("driver", "name")
        .sort({ scheduledDeparture: 1 })
        .limit(MAX_ROWS)
        .lean(),
    ]);
    return {
      from: q.from,
      to: q.to,
      by_status,
      total,
      trips: rows.map((t) => ({
        number: t.tripNumber,
        route: t.routeSnapshot?.name,
        leaves: req.time(t.scheduledDeparture),
        arrives: req.time(t.expectedArrival),
        status: t.status,
        vehicle: t.vehicle?.registrationNumber,
        driver: t.driver?.name,
        delay_reason: t.delayReason,
      })),
    };
  }),
);

r.get(
  "/goods",
  read(
    z.object({ search: text, status: z.enum(CONSIGNMENT_STATUSES).optional(), eway: z.enum(["missing", "expiring", "expired"]).optional() }),
    "consignments:read",
    async (req, q) => {
      const count = (f) => Consignment.countDocuments({ ...orgScope(req), ...f });
      const filter = {
        ...orgScope(req),
        $and: [
          q.eway ? ewayFilter(q.eway) : {},
          q.status ? { status: q.status } : {},
          q.search ? { $or: ["lrNumber", "consignor.name", "consignee.name", "consignee.place", "invoice.number", "eway.number"].map((k) => ({ [k]: like(q.search) })) } : {},
        ],
      };
      const [by_status, missing, expiring, expired, total, rows] = await Promise.all([
        countBy(Consignment, orgScope(req)),
        count(ewayFilter("missing")),
        count(ewayFilter("expiring")),
        count(ewayFilter("expired")),
        Consignment.countDocuments(filter),
        Consignment.find(filter)
          .select("lrNumber date status consignor.name consignor.place consignee.name consignee.place eway vehicle driver delivery.at")
          .populate("vehicle", "registrationNumber")
          .populate("driver", "name")
          .sort({ createdAt: -1 })
          .limit(MAX_ROWS)
          .lean(),
      ]);
      return {
        by_status,
        eway_bill: { missing, expiring_in_24_hours: expiring, expired },
        total,
        goods: rows.map((c) => ({
          lr: c.lrNumber,
          date: req.day(c.date),
          status: c.status,
          from: [c.consignor?.name, c.consignor?.place].filter(Boolean).join(", "),
          to: [c.consignee?.name, c.consignee?.place].filter(Boolean).join(", "),
          vehicle: c.vehicle?.registrationNumber,
          driver: c.driver?.name,
          eway_bill: c.eway?.number,
          eway_valid_until: c.eway?.status === "active" ? req.time(c.eway.validUpto) : undefined,
          delivered: req.time(c.delivery?.at) ?? undefined,
        })),
      };
    },
  ),
);

const PAPERS = ["insurance", "registration", "fitness", "permit", "pollution"];
r.get(
  "/expiries",
  read(z.object({ days: z.coerce.number().int().min(1).max(365).default(30) }), "vehicles:read", async (req, { days }) => {
    const scope = { ...orgScope(req), archivedAt: null };
    const now = Date.now();
    const until = new Date(now + days * DAY);
    const [vehicles, drivers] = await Promise.all([
      Vehicle.find({ ...scope, $or: PAPERS.map((k) => ({ [`documents.${k}.expiryDate`]: { $lte: until } })) }).select("registrationNumber documents").lean(),
      can(req.user.role, "drivers:read") ? Driver.find({ ...scope, "licence.expiryDate": { $lte: until } }).select("name licence.expiryDate").lean() : [],
    ]);
    const rows = [
      ...vehicles.flatMap((v) => PAPERS.map((k) => ({ of: v.registrationNumber, document: k, at: v.documents?.[k]?.expiryDate }))),
      ...drivers.map((d) => ({ of: d.name, document: "driving licence", at: d.licence.expiryDate })),
    ]
      .filter((x) => x.at && x.at <= until)
      .sort((a, b) => a.at - b.at);
    return {
      days,
      expired: rows.filter((x) => +x.at < now).length,
      expiring: rows.filter((x) => +x.at >= now).length,
      documents: rows.slice(0, MAX_ROWS).map((x) => ({ of: x.of, document: x.document, expires: req.day(x.at), expired: +x.at < now })),
    };
  }),
);

export default r;
