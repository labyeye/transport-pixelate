import { Router } from "express";
import { z } from "zod";
import { Passenger } from "../../models/Passenger.js";
import { PassengerAssignment } from "../../models/PassengerAssignment.js";
import { Route } from "../../models/Route.js";
import { Vehicle } from "../../models/Vehicle.js";
import { Trip, ACTIVE_STATUSES } from "../../models/Trip.js";
import { protect, requirePermission, orgScope } from "../../middleware/auth.js";
import { requireModule } from "../../middleware/requireModule.js";
import { validate } from "../../middleware/validate.js";
import { ah } from "../../utils/asyncHandler.js";
import { conflict, forbidden, notFound } from "../../utils/errors.js";
import { escapeRegex, meta, pageQuery } from "../../utils/pagination.js";
import { audit } from "../../models/AuditLog.js";

const r = Router();
r.use(protect);
r.use(requireModule("passengerManifest"));
const id = z.string().regex(/^[a-f\d]{24}$/i, "Invalid id");
const phone = z
  .string()
  .trim()
  .regex(/^[+\d][\d\s-]{7,15}$/, "Invalid phone number");

const body = z.object({
  name: z.string().trim().min(2).max(100),
  kind: z.enum(["student", "employee", "other"]).default("student"),
  identifier: z.string().trim().max(40).optional(),
  grade: z.string().trim().max(40).optional(),
  phone: phone.optional(),
  guardian: z
    .object({
      name: z.string().trim().max(100).optional(),
      phone: phone.optional(),
    })
    .optional(),
  notes: z.string().max(500).optional(),
});
const listQuery = pageQuery.extend({
  route: id.optional(),
  kind: z.enum(["student", "employee", "other"]).optional(),
  sortBy: z.enum(["name", "kind", "identifier", "createdAt"]).optional(),
  sortDir: z.enum(["asc", "desc"]).optional(),
});

const importBody = z.object({
  rows: z.array(z.record(z.unknown())).min(1).max(500),
});
const bulkArchiveBody = z.object({
  ids: z.array(id).min(1).max(100),
});

r.get(
  "/",
  requirePermission("passengers:read"),
  validate(listQuery, "query"),
  ah(async (req, res) => {
    const q = req.query;
    const filter = { ...orgScope(req), archivedAt: null };
    if (q.kind) filter.kind = q.kind;
    if (q.search) {
      const rx = new RegExp(escapeRegex(q.search), "i");
      filter.$or = [{ name: rx }, { identifier: rx }];
    }
    if (q.route) {
      const ids = await PassengerAssignment.find({
        ...orgScope(req),
        route: q.route,
        active: true,
      }).distinct("passenger");
      filter._id = { $in: ids };
    }
    const sortField = q.sortBy ?? "name";
    const sortOrder = q.sortDir === "desc" ? -1 : 1;
    const [items, total] = await Promise.all([
      Passenger.find(filter)
        .sort({ [sortField]: sortOrder, _id: 1 })
        .skip((q.page - 1) * q.limit)
        .limit(q.limit)
        .lean(),
      Passenger.countDocuments(filter),
    ]);
    const asg = await PassengerAssignment.find({
      ...orgScope(req),
      passenger: { $in: items.map((i) => i._id) },
      active: true,
    })
      .populate("route", "code name")
      .lean();
    const by = new Map();
    for (const a of asg)
      by.set(String(a.passenger), [...(by.get(String(a.passenger)) ?? []), a]);
    res.json({
      success: true,
      data: items.map((p) => ({
        ...p,
        assignments: by.get(String(p._id)) ?? [],
      })),
      meta: meta(q.page, q.limit, total),
    });
  }),
);

r.post(
  "/",
  requirePermission("passengers:write"),
  validate(body),
  ah(async (req, res) => {
    const p = await Passenger.create({ ...req.body, ...orgScope(req) });
    await audit(req, "passenger.create", "Passenger", p.id);
    res.status(201).json({ success: true, data: p });
  }),
);

// FE-05: bulk CSV import for passenger rosters (school / corporate onboarding).
r.post(
  "/import",
  requirePermission("passengers:write"),
  validate(importBody),
  ah(async (req, res) => {
    const docs = [];
    const errors = [];
    req.body.rows.forEach((raw, idx) => {
      const gName = raw.guardianName ?? raw.guardian?.name;
      const gPhone = raw.guardianPhone ?? raw.guardian?.phone;
      const normalized = {
        name: raw.name,
        kind: raw.kind || "student",
        identifier: raw.identifier || undefined,
        grade: raw.grade || undefined,
        phone: raw.phone || undefined,
        guardian:
          gName || gPhone
            ? { name: gName || undefined, phone: gPhone || undefined }
            : undefined,
        notes: raw.notes || undefined,
      };
      const parsed = body.safeParse(normalized);
      if (!parsed.success) {
        errors.push({
          row: idx + 1,
          message: parsed.error.issues[0]?.message ?? "Invalid row",
        });
      } else {
        docs.push({ ...parsed.data, ...orgScope(req) });
      }
    });
    const inserted = docs.length ? await Passenger.insertMany(docs) : [];
    if (inserted.length) {
      await audit(req, "passenger.import", "Passenger", null, {
        count: inserted.length,
        skipped: errors.length,
      });
    }
    res.status(201).json({
      success: true,
      data: { inserted: inserted.length, skipped: errors.length, errors },
    });
  }),
);

// FE-05: batch archive selected passengers and deactivate their active assignments.
r.post(
  "/bulk-archive",
  requirePermission("passengers:write"),
  validate(bulkArchiveBody),
  ah(async (req, res) => {
    const scope = orgScope(req);
    const now = new Date();
    const resP = await Passenger.updateMany(
      { _id: { $in: req.body.ids }, ...scope, archivedAt: null },
      { archivedAt: now, active: false },
    );
    await PassengerAssignment.updateMany(
      { ...scope, passenger: { $in: req.body.ids }, active: true },
      { active: false },
    );
    await audit(req, "passenger.bulk_archive", "Passenger", null, {
      count: resP.modifiedCount,
    });
    res.json({ success: true, data: { archived: resP.modifiedCount } });
  }),
);

r.put(
  "/:id",
  requirePermission("passengers:write"),
  validate(body),
  ah(async (req, res) => {
    const p = await Passenger.findOne({
      _id: req.params.id,
      ...orgScope(req),
      archivedAt: null,
    });
    if (!p) throw notFound("Passenger not found");
    p.set(req.body);
    await p.save();
    await audit(req, "passenger.update", "Passenger", p.id);
    res.json({ success: true, data: p });
  }),
);

r.delete(
  "/:id",
  requirePermission("passengers:write"),
  ah(async (req, res) => {
    const p = await Passenger.findOne({
      _id: req.params.id,
      ...orgScope(req),
      archivedAt: null,
    });
    if (!p) throw notFound("Passenger not found");
    p.archivedAt = new Date();
    p.active = false;
    await p.save();
    await PassengerAssignment.updateMany(
      { ...orgScope(req), passenger: p._id },
      { active: false },
    );
    await audit(req, "passenger.archive", "Passenger", p.id);
    res.json({ success: true });
  }),
);

// Assign a passenger to a route with pickup and drop stops (must be stops on that route).
const assignBody = z.object({
  route: id,
  pickupStopId: id.optional(),
  dropStopId: id.optional(),
  pickupStop: z.string().trim().min(1).optional(),
  dropStop: z.string().trim().min(1).optional(),
  overrideCapacity: z.boolean().optional(),
});
r.post(
  "/:id/assignments",
  requirePermission("passengers:write"),
  validate(assignBody),
  ah(async (req, res) => {
    const p = await Passenger.findOne({
      _id: req.params.id,
      ...orgScope(req),
      archivedAt: null,
    });
    if (!p) throw notFound("Passenger not found");
    const route = await Route.findOne({
      _id: req.body.route,
      ...orgScope(req),
      archivedAt: null,
    });
    if (!route) throw notFound("Route not found");
    const find = (stopId, name) =>
      (stopId && route.stops.find((s) => s.active && String(s._id) === String(stopId))) ||
      (name && route.stops.find((s) => s.active && s.name === name));
    const pick = find(req.body.pickupStopId, req.body.pickupStop);
    const drop = find(req.body.dropStopId, req.body.dropStop);
    if (!pick || !pick.allowsPickup)
      throw conflict("Pickup stop is not a pickup point on this route");
    if (!drop || !drop.allowsDropoff)
      throw conflict("Drop stop is not a drop-off point on this route");
    if (pick.sequence === drop.sequence)
      throw conflict("Pickup and drop stops must differ");
    if (pick.sequence > drop.sequence)
      throw conflict("Pickup stop must come before the drop stop");
    const existing = await PassengerAssignment.findOne({
      ...orgScope(req),
      passenger: p._id,
      route: route._id,
      active: true,
    });
    if (existing) {
      existing.set({
        pickupStopId: pick._id,
        dropStopId: drop._id,
        pickupStop: pick.name,
        dropStop: drop.name,
      });
      await existing.save();
      return res.json({ success: true, data: existing });
    }
    // BL-03: Enforce seating capacity against route's assigned vehicle or lowest active trip vehicle capacity.
    const [assignedCount, routeVehicle, routeTrips] = await Promise.all([
      PassengerAssignment.countDocuments({
        ...orgScope(req),
        route: route._id,
        active: true,
      }),
      route.assignedVehicle
        ? Vehicle.findOne({ _id: route.assignedVehicle, ...orgScope(req), archivedAt: null })
            .select("capacity registrationNumber")
            .lean()
        : null,
      Trip.find({
        ...orgScope(req),
        route: route._id,
        status: { $in: ACTIVE_STATUSES },
        vehicle: { $ne: null },
      })
        .populate("vehicle", "capacity registrationNumber")
        .select("vehicle")
        .lean(),
    ]);
    const caps = [
      routeVehicle?.capacity,
      ...routeTrips.map((t) => t.vehicle?.capacity),
    ].filter((c) => typeof c === "number" && c > 0);
    const maxCap = caps.length ? Math.min(...caps) : null;
    if (maxCap !== null && assignedCount + 1 > maxCap) {
      if (req.body.overrideCapacity) {
        if (req.user.role !== "owner")
          throw forbidden("Only an organization owner can override seating capacity");
      } else {
        throw conflict(
          `Route ${route.code} is at seating capacity (${assignedCount}/${maxCap})`,
          { code: "CAPACITY_EXCEEDED", capacity: maxCap, assigned: assignedCount },
        );
      }
    }
    const a = await PassengerAssignment.create({
      ...orgScope(req),
      passenger: p._id,
      route: route._id,
      pickupStopId: pick._id,
      dropStopId: drop._id,
      pickupStop: pick.name,
      dropStop: drop.name,
    });
    await audit(req, "passenger.assign", "Passenger", p.id, {
      route: route.code,
    });
    res.status(201).json({ success: true, data: a });
  }),
);

r.delete(
  "/:id/assignments/:aid",
  requirePermission("passengers:write"),
  ah(async (req, res) => {
    const a = await PassengerAssignment.findOneAndUpdate(
      {
        _id: req.params.aid,
        passenger: req.params.id,
        ...orgScope(req),
        active: true,
      },
      { active: false },
    );
    if (!a) throw notFound("Assignment not found");
    res.json({ success: true });
  }),
);

export default r;
