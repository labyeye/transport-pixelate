import { Router } from "express";
import { z } from "zod";
import { Driver, DRIVER_STATUSES } from "../../models/Driver.js";
import { Vehicle } from "../../models/Vehicle.js";
import { Trip, ACTIVE_STATUSES } from "../../models/Trip.js";
import { Route } from "../../models/Route.js";
import { User } from "../../models/User.js";
import { protect, requirePermission, orgScope } from "../../middleware/auth.js";
import { validate } from "../../middleware/validate.js";
import { ah } from "../../utils/asyncHandler.js";
import { conflict, notFound } from "../../utils/errors.js";
import { escapeRegex, meta, pageQuery } from "../../utils/pagination.js";
import { audit } from "../../models/AuditLog.js";
const r = Router();
r.use(protect);
const phone = z
  .string()
  .trim()
  .regex(/^[+\d][\d\s-]{7,15}$/, "Invalid phone number");
const body = z
  .object({
    staffRole: z
      .enum(["driver", "attendant", "dispatcher", "other"])
      .default("driver"),
    name: z.string().trim().min(2).max(100),
    phone,
    email: z
      .string()
      .trim()
      .email()
      .optional()
      .or(z.literal("").transform(() => undefined)),
    address: z.string().max(300).optional(),
    emergencyContact: z
      .object({ name: z.string().max(100).optional(), phone: phone.optional() })
      .optional(),
    licence: z
      .object({
        number: z.string().trim().max(30).optional(),
        class: z.string().max(20).optional(),
        expiryDate: z.coerce.date().optional(),
      })
      .optional(),
    joiningDate: z.coerce.date().optional(),
    employmentType: z.enum(["employee", "contract"]).default("employee"),
    branch: z.string().trim().max(80).optional(),
  })
  .refine(
    (d) =>
      d.staffRole !== "driver" || (d.licence?.number && d.licence?.expiryDate),
    {
      message: "Licence number and expiry date are required for drivers",
      path: ["licence"],
    },
  );
const listQuery = pageQuery.extend({
  status: z.enum(DRIVER_STATUSES).optional(),
  staffRole: z.enum(["driver", "attendant", "dispatcher", "other"]).optional(),
});
r.get(
  "/",
  requirePermission("drivers:read"),
  validate(listQuery, "query"),
  ah(async (req, res) => {
    const q = req.query;
    const filter = { ...orgScope(req), archivedAt: null };
    if (q.status) filter.status = q.status;
    if (q.staffRole) filter.staffRole = q.staffRole;
    if (q.search) {
      const rx = new RegExp(escapeRegex(q.search), "i");
      filter.$or = [{ name: rx }, { phone: rx }, { "licence.number": rx }];
    }
    const [items, total] = await Promise.all([
      Driver.find(filter)
        .populate("assignedVehicle", "registrationNumber")
        .sort({ createdAt: -1 })
        .skip((q.page - 1) * q.limit)
        .limit(q.limit),
      Driver.countDocuments(filter),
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
  requirePermission("drivers:write"),
  validate(body),
  ah(async (req, res) => {
    const lic = req.body.licence?.number;
    if (
      lic &&
      (await Driver.exists({
        ...orgScope(req),
        "licence.number": lic.toUpperCase(),
        archivedAt: null,
      }))
    )
      throw conflict("A driver with this licence number already exists");
    const d = await Driver.create({ ...req.body, ...orgScope(req) });
    await audit(req, "driver.create", "Driver", d.id);
    res.status(201).json({ success: true, data: d });
  }),
);
r.get(
  "/:id",
  requirePermission("drivers:read"),
  ah(async (req, res) => {
    const d = await Driver.findOne({
      _id: req.params.id,
      ...orgScope(req),
    }).populate("assignedVehicle", "registrationNumber status");
    if (!d) throw notFound("Driver not found");
    res.json({ success: true, data: d });
  }),
);
r.put(
  "/:id",
  requirePermission("drivers:write"),
  validate(body),
  ah(async (req, res) => {
    const d = await Driver.findOne({
      _id: req.params.id,
      ...orgScope(req),
      archivedAt: null,
    });
    if (!d) throw notFound("Driver not found");
    const lic = req.body.licence?.number?.toUpperCase();
    if (
      lic &&
      lic !== d.licence?.number &&
      (await Driver.exists({
        ...orgScope(req),
        "licence.number": lic,
        archivedAt: null,
        _id: { $ne: d._id },
      }))
    )
      throw conflict("A driver with this licence number already exists");
    d.set(req.body);
    await d.save();
    await audit(req, "driver.update", "Driver", d.id);
    res.json({ success: true, data: d });
  }),
);
/** Shared BL-12 future commitments guard returning active trip numbers and default routes. */
async function assertNoCommitments(org, driverId, actionLabel) {
  const [trips, routes] = await Promise.all([
    Trip.find({
      organization: org,
      $or: [{ driver: driverId }, { attendant: driverId }],
      status: { $in: ACTIVE_STATUSES },
    })
      .select("tripNumber scheduledDate status")
      .limit(20)
      .lean(),
    Route.find({
      organization: org,
      assignedDriver: driverId,
      archivedAt: null,
    })
      .select("code name")
      .limit(10)
      .lean(),
  ]);
  if (trips.length || routes.length) {
    const parts = [];
    if (trips.length) parts.push(`trips ${trips.map((t) => t.tripNumber).join(", ")}`);
    if (routes.length) parts.push(`routes ${routes.map((rt) => rt.code).join(", ")}`);
    throw conflict(
      `Reassign before ${actionLabel}: linked to ${parts.join("; ")}`,
      { code: "FUTURE_COMMITMENTS", trips, routes },
    );
  }
}

r.patch(
  "/:id/status",
  requirePermission("drivers:write"),
  validate(z.object({ status: z.enum(DRIVER_STATUSES) })),
  ah(async (req, res) => {
    const d = await Driver.findOne({
      _id: req.params.id,
      ...orgScope(req),
      archivedAt: null,
    });
    if (!d) throw notFound("Driver not found");
    const next = req.body.status;
    // A driver on an active trip stays "on_duty" until the trip workflow releases them.
    if (d.status === "on_duty" && next !== "on_duty") {
      const onTrip =
        d.assignedVehicle &&
        (await Vehicle.exists({
          _id: d.assignedVehicle,
          ...orgScope(req),
          status: "on_trip",
        }));
      if (onTrip)
        throw conflict("Driver is on a trip; complete the trip first");
    }
    if (["on_leave", "suspended", "inactive"].includes(next)) {
      await assertNoCommitments(req.user.organization, d._id, `marking ${next.replace("_", " ")}`);
    }
    d.status = next;
    await d.save();
    await audit(req, "driver.status", "Driver", d.id, { status: next });
    res.json({ success: true, data: d });
  }),
);
r.delete(
  "/:id",
  requirePermission("drivers:write"),
  ah(async (req, res) => {
    const d = await Driver.findOne({
      _id: req.params.id,
      ...orgScope(req),
      archivedAt: null,
    });
    if (!d) throw notFound("Driver not found");
    if (d.assignedVehicle)
      throw conflict("Unassign the vehicle before archiving this driver");
    await assertNoCommitments(req.user.organization, d._id, "archiving");
    const linkedUser = d.user;
    d.archivedAt = new Date();
    d.status = "inactive";
    d.user = null;
    await d.save();
    if (linkedUser) {
      await User.updateOne(
        { _id: linkedUser, ...orgScope(req) },
        { status: "inactive", $inc: { tokenVersion: 1 }, $set: { refreshSessions: [] } },
      );
    }
    await audit(req, "driver.archive", "Driver", d.id);
    res.json({ success: true });
  }),
);
export default r;
