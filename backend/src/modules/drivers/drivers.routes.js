import { Router } from "express";
import { z } from "zod";
import { Driver, DRIVER_STATUSES, PRIVATE_SECRET } from "../../models/Driver.js";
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
import { Consignment } from "../../models/Consignment.js";
import { DutySession } from "../../models/DutySession.js";
import { decryptSecret, encryptSecret } from "../../utils/crypto.js";
import { photoUpload, savePhoto, sendPhoto } from "../documents/photos.js";
import * as storage from "../documents/storage.js";
import { endDuty } from "../tracking/duty.service.js";
const r = Router();
r.use(protect);
const phone = z
  .string()
  .trim()
  .regex(/^[+\d][\d\s-]{7,15}$/, "Invalid phone number");
const text = (max) => z.string().trim().max(max).nullish();
const date = z.union([z.null(), z.coerce.date()]).optional();
const pick = (...v) => z.enum(v).nullish();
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
    address: z.string().max(300).nullish(),
    permanentAddress: text(300),
    alternatePhone: phone.nullish().or(z.literal("")),
    employeeId: text(30),
    dateOfBirth: date.refine((d) => !d || d < new Date(), "Date of birth is in the future"),
    gender: pick("male", "female", "other"),
    bloodGroup: pick("A+", "A-", "B+", "B-", "AB+", "AB-", "O+", "O-"),
    fatherName: text(100),
    maritalStatus: pick("single", "married", "other"),
    languages: text(120),
    experienceYears: z.number().min(0).max(60).nullish(),
    previousEmployer: text(120),
    shift: text(60),
    policeVerification: z
      .object({ status: z.enum(["pending", "verified", "rejected"]).default("pending"), date })
      .optional(),
    medicalExpiry: date,
    notes: text(2000),
    emergencyContact: z
      .object({ name: z.string().max(100).optional(), phone: phone.optional(), relation: text(40) })
      .optional(),
    licence: z
      .object({
        number: z.string().trim().max(30).optional(),
        class: z.string().max(20).optional(),
        expiryDate: z.coerce.date().optional(),
        issueDate: date,
        authority: text(60),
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
      filter.$or = [{ name: rx }, { phone: rx }, { employeeId: rx }, { "licence.number": rx }];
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
const findDriver = async (req, select = "") => {
  const d = await Driver.findOne({ _id: req.params.id, ...orgScope(req) }).select(select);
  if (!d) throw notFound("Driver not found");
  return d;
};

// ---- Photo --------------------------------------------------------------------------------------
r.post(
  "/:id/photo",
  requirePermission("drivers:write"),
  photoUpload,
  ah(async (req, res) => {
    const d = await findDriver(req, "+photo.storageKey");
    const old = d.photo?.storageKey;
    d.photo = { ...(await savePhoto(req)), updatedAt: new Date() };
    await d.save();
    if (old) await storage.remove(old);
    await audit(req, "driver.photo", "Driver", d.id);
    res.json({ success: true, data: { photo: { mimeType: d.photo.mimeType, updatedAt: d.photo.updatedAt } } });
  }),
);
r.get(
  "/:id/photo",
  requirePermission("drivers:read"),
  ah(async (req, res) => sendPhoto(res, (await findDriver(req, "+photo.storageKey")).photo)),
);
r.delete(
  "/:id/photo",
  requirePermission("drivers:write"),
  ah(async (req, res) => {
    const d = await findDriver(req, "+photo.storageKey");
    const old = d.photo?.storageKey;
    d.photo = undefined;
    await d.save();
    if (old) await storage.remove(old);
    res.json({ success: true });
  }),
);

// ---- Identity, bank and pay: owner/admin only, encrypted at rest, every read is audited ----------
const secretText = (rx, msg) =>
  z
    .string()
    .transform((s) => s.replace(/[\s-]/g, "").toUpperCase())
    .refine((s) => !s || rx.test(s), msg)
    .nullish();
const privateBody = z.object({
  aadhaar: secretText(/^[2-9]\d{11}$/, "Aadhaar has 12 digits"),
  pan: secretText(/^[A-Z]{5}\d{4}[A-Z]$/, "Invalid PAN"),
  bankAccount: secretText(/^\d{6,18}$/, "Invalid account number"),
  bankName: text(80),
  bankHolder: text(100),
  ifsc: secretText(/^[A-Z]{4}0[A-Z\d]{6}$/, "Invalid IFSC"),
  uan: secretText(/^\d{12}$/, "UAN has 12 digits"),
  esic: secretText(/^\d{10,17}$/, "Invalid ESIC number"),
  salaryType: pick("monthly", "daily", "per_trip", "per_km"),
  salaryAmount: z.number().min(0).max(1e8).nullish(),
});
const mapSecrets = (o, fn) =>
  Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v && PRIVATE_SECRET.includes(k) ? fn(v) : v]));
r.get(
  "/:id/private",
  requirePermission("drivers:private"),
  ah(async (req, res) => {
    const d = await findDriver(req, "+private");
    await audit(req, "driver.private_view", "Driver", d.id);
    res.json({ success: true, data: mapSecrets(d.private?.toObject() ?? {}, decryptSecret) });
  }),
);
r.put(
  "/:id/private",
  requirePermission("drivers:private"),
  validate(privateBody),
  ah(async (req, res) => {
    const d = await findDriver(req, "+private");
    d.private = mapSecrets(req.body, encryptSecret);
    await d.save();
    await audit(req, "driver.private_update", "Driver", d.id); // values are never written to the log
    res.json({ success: true });
  }),
);

// ---- Duty register (attendance), trips and goods of one person ------------------------------------
r.get(
  "/:id/duty",
  requirePermission("drivers:read"),
  validate(z.object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Use YYYY-MM") }), "query"),
  ah(async (req, res) => {
    const d = await findDriver(req);
    const list = await DutySession.find({
      ...orgScope(req),
      driver: d._id,
      date: { $gte: `${req.query.month}-01`, $lte: `${req.query.month}-31` },
    })
      .populate("vehicle", "registrationNumber")
      .sort({ startedAt: -1 })
      .lean();
    const rows = list.map((s) => ({ ...s, minutes: Math.round(((s.endedAt ?? Date.now()) - s.startedAt) / 60_000) }));
    res.json({
      success: true,
      data: rows,
      totals: {
        days: new Set(rows.map((s) => s.date)).size,
        minutes: rows.reduce((n, s) => n + s.minutes, 0),
        km: Math.round(rows.reduce((n, s) => n + (s.km ?? 0), 0) * 10) / 10,
      },
    });
  }),
);
r.post(
  "/:id/duty/end",
  requirePermission("drivers:write"),
  ah(async (req, res) => {
    const d = await findDriver(req);
    const open = await DutySession.findOne({ ...orgScope(req), driver: d._id, endedAt: null });
    if (!open) throw conflict("This person is not on duty");
    const s = await endDuty(open, { by: "staff" });
    await audit(req, "driver.duty_end", "Driver", d.id);
    res.json({ success: true, data: s });
  }),
);
r.get(
  "/:id/activity",
  requirePermission("drivers:read"),
  ah(async (req, res) => {
    const d = await findDriver(req);
    const [trips, consignments, completed, delivered] = await Promise.all([
      Trip.find({ ...orgScope(req), $or: [{ driver: d._id }, { attendant: d._id }] })
        .select("tripNumber status scheduledDate actualStart actualEnd actualDistanceKm routeSnapshot.name vehicle")
        .populate("vehicle", "registrationNumber")
        .sort({ scheduledDeparture: -1 })
        .limit(30)
        .lean(),
      Consignment.find({ ...orgScope(req), driver: d._id })
        .select("lrNumber status date consignor.place consignee.place consignee.name")
        .sort({ createdAt: -1 })
        .limit(30)
        .lean(),
      Trip.countDocuments({ ...orgScope(req), driver: d._id, status: "completed" }),
      Consignment.countDocuments({ ...orgScope(req), driver: d._id, status: "delivered" }),
    ]);
    res.json({ success: true, data: { trips, consignments, completed, delivered } });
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
  const goods = await Consignment.find({ organization: org, driver: driverId, status: "in_transit" })
    .select("lrNumber")
    .limit(10)
    .lean();
  if (trips.length || routes.length || goods.length) {
    const parts = [];
    if (goods.length) parts.push(`goods in transit ${goods.map((g) => g.lrNumber).join(", ")}`);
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
    const open = await DutySession.findOne({ driver: d._id, endedAt: null });
    if (open) await endDuty(open, { by: "staff" });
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
