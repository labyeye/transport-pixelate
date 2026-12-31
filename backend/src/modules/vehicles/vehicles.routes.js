import { Router } from "express";
import { z } from "zod";
import { Types } from "mongoose";
import { PHOTO_LABELS, Vehicle, VEHICLE_STATUSES } from "../../models/Vehicle.js";
import { Driver } from "../../models/Driver.js";
import { Trip, ACTIVE_STATUSES } from "../../models/Trip.js";
import { Route } from "../../models/Route.js";
import { GpsDevice } from "../../models/GpsDevice.js";
import { protect, requirePermission, orgScope } from "../../middleware/auth.js";
import { validate } from "../../middleware/validate.js";
import { ah } from "../../utils/asyncHandler.js";
import { badRequest, conflict, notFound } from "../../utils/errors.js";
import { withResourceLocks, withTransaction } from "../../utils/withTransaction.js";
import { escapeRegex, meta, pageQuery } from "../../utils/pagination.js";
import { audit } from "../../models/AuditLog.js";
import { assertVehicleQuota } from "../saas/subscription.service.js";
import { photoUpload, savePhoto, sendPhoto } from "../documents/photos.js";
import * as storage from "../documents/storage.js";
const r = Router();
const MAX_PHOTOS = 12;
r.use(protect);
// Indian registration format, e.g. MH12AB1234 / DL1CAB1234 / 22BH1234AA (spaces/hyphens stripped first).
const REG_RE = /^([A-Z]{2}\d{1,2}[A-Z]{0,3}\d{4}|\d{2}BH\d{4}[A-Z]{1,2})$/;
const normReg = (s) => s.replace(/[\s-]/g, "").toUpperCase();
const nullableDate = z
  .union([z.null(), z.coerce.date()]) // null first: coercing it would give 1970
  .optional();
const docSchema = z
  .object({
    number: z.string().trim().max(60).optional(),
    issueDate: nullableDate,
    expiryDate: nullableDate,
    verified: z.boolean().optional(),
  })
  .optional();
const DOC_TYPES = ["insurance", "registration", "fitness", "permit", "pollution"];
const vehicleFields = {
  registrationNumber: z
    .string()
    .transform(normReg)
    .refine((s) => REG_RE.test(s), "Invalid registration number"),
  fleetNumber: z.string().trim().max(30).optional(),
  category: z.string().trim().min(1).max(40),
  make: z.string().trim().max(60).optional(),
  model: z.string().trim().max(60).optional(),
  year: z.coerce
    .number()
    .int()
    .min(1980)
    .max(new Date().getFullYear() + 1)
    .optional(),
  capacity: z.coerce.number().int().min(1).max(200),
  fuelType: z.enum(["diesel", "petrol", "cng", "electric", "hybrid", "other"]),
  tankCapacity: z.coerce.number().min(0).optional(),
  odometer: z.coerce.number().min(0),
  chassisNumber: z.string().trim().max(30).nullish(),
  engineNumber: z.string().trim().max(30).nullish(),
  colour: z.string().trim().max(30).nullish(),
  bodyType: z.string().trim().max(40).nullish(),
  payloadKg: z.number().min(0).max(200000).nullish(),
  fastagId: z.string().trim().max(40).nullish(),
  ownerName: z.string().trim().max(100).nullish(),
  purchaseDate: nullableDate,
  ownership: z.enum(["owned", "leased", "contracted"]),
  branch: z.string().trim().max(80).optional(),
  gpsDevice: z
    .object({
      provider: z.string().max(40).optional(),
      deviceId: z.string().max(80).optional(),
    })
    .optional(),
  documents: z
    .object({
      insurance: docSchema,
      registration: docSchema,
      fitness: docSchema,
      permit: docSchema,
      pollution: docSchema,
    })
    .optional(),
  notes: z.string().max(2000).optional(),
};
const vehicleBody = z.object({
  ...vehicleFields,
  category: vehicleFields.category.default("bus"),
  fuelType: vehicleFields.fuelType.default("diesel"),
  odometer: vehicleFields.odometer.default(0),
  ownership: vehicleFields.ownership.default("owned"),
});
const vehicleUpdateBody = z.object(vehicleFields).partial();
const listQuery = pageQuery.extend({
  status: z.enum(VEHICLE_STATUSES).optional(),
  category: z.string().optional(),
  branch: z.string().optional(),
  driver: z.string().optional(),
  sortBy: z.enum(["registrationNumber", "status", "category", "createdAt"]).optional(),
  sortDir: z.enum(["asc", "desc"]).optional(),
});
r.get(
  "/",
  requirePermission("vehicles:read"),
  validate(listQuery, "query"),
  ah(async (req, res) => {
    const q = req.query;
    const filter = { ...orgScope(req), archivedAt: null };
    if (q.status) filter.status = q.status;
    if (q.category) filter.category = q.category;
    if (q.branch) filter.branch = q.branch;
    if (q.driver && Types.ObjectId.isValid(q.driver))
      filter.assignedDriver = q.driver;
    if (q.search)
      filter.registrationNumber = new RegExp(
        escapeRegex(normReg(q.search)),
        "i",
      );
    const sortField = q.sortBy ?? "createdAt";
    const sortDir = q.sortDir === "asc" ? 1 : -1;
    const [items, total] = await Promise.all([
      Vehicle.find(filter)
        .populate("assignedDriver", "name phone")
        .sort({ [sortField]: sortDir, _id: 1 })
        .skip((q.page - 1) * q.limit)
        .limit(q.limit),
      Vehicle.countDocuments(filter),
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
  requirePermission("vehicles:write"),
  validate(vehicleBody),
  ah(async (req, res) => {
    const exists = await Vehicle.exists({
      ...orgScope(req),
      registrationNumber: req.body.registrationNumber,
      archivedAt: null,
    });
    if (exists)
      throw conflict("A vehicle with this registration number already exists");
    await assertVehicleQuota(req.user.organization);
    const v = await Vehicle.create({ ...req.body, ...orgScope(req) });
    await audit(req, "vehicle.create", "Vehicle", v.id);
    res.status(201).json({ success: true, data: v });
  }),
);
r.get(
  "/:id",
  requirePermission("vehicles:read"),
  ah(async (req, res) => {
    const v = await Vehicle.findOne({
      _id: req.params.id,
      ...orgScope(req),
    }).populate("assignedDriver", "name phone licence");
    if (!v) throw notFound("Vehicle not found");
    res.json({ success: true, data: v });
  }),
);
r.put(
  "/:id",
  requirePermission("vehicles:write"),
  validate(vehicleUpdateBody),
  ah(async (req, res) => {
    const v = await Vehicle.findOne({
      _id: req.params.id,
      ...orgScope(req),
      archivedAt: null,
    });
    if (!v) throw notFound("Vehicle not found");
    if (
      req.body.registrationNumber &&
      req.body.registrationNumber !== v.registrationNumber
    ) {
      if (
        await Vehicle.exists({
          ...orgScope(req),
          registrationNumber: req.body.registrationNumber,
          archivedAt: null,
          _id: { $ne: v._id },
        })
      )
        throw conflict(
          "A vehicle with this registration number already exists",
        );
    }
    const { documents, gpsDevice, ...rest } = req.body;
    v.set(rest);
    if (gpsDevice) {
      const existingGps = v.gpsDevice?.toObject?.() ?? v.gpsDevice ?? {};
      v.set("gpsDevice", { ...existingGps, ...gpsDevice });
    }
    if (documents) {
      for (const k of DOC_TYPES) {
        if (!documents[k]) continue;
        const cur = v.documents?.[k]?.toObject?.() ?? v.documents?.[k] ?? {};
        const nextDoc = { ...cur, ...documents[k] };
        if (documents[k].issueDate === null) delete nextDoc.issueDate;
        if (documents[k].expiryDate === null) delete nextDoc.expiryDate;
        v.set(`documents.${k}`, nextDoc);
      }
    }
    await v.save();
    await audit(req, "vehicle.update", "Vehicle", v.id);
    res.json({ success: true, data: v });
  }),
);
// ---- Photos ---------------------------------------------------------------------------------
const findVehicle = async (req, select = "") => {
  const v = await Vehicle.findOne({ _id: req.params.id, ...orgScope(req), archivedAt: null }).select(select);
  if (!v) throw notFound("Vehicle not found");
  return v;
};
r.post(
  "/:id/photos",
  requirePermission("vehicles:write"),
  photoUpload,
  ah(async (req, res) => {
    const v = await findVehicle(req);
    if (v.photos.length >= MAX_PHOTOS) throw conflict(`A vehicle can have up to ${MAX_PHOTOS} photos`);
    const label = PHOTO_LABELS.includes(req.body.label) ? req.body.label : "other";
    const photo = { ...(await savePhoto(req)), label };
    const saved = await Vehicle.findOneAndUpdate(
      { _id: v._id, [`photos.${MAX_PHOTOS - 1}`]: { $exists: false } },
      { $push: { photos: photo } },
      { new: true, runValidators: true },
    );
    if (!saved) {
      await storage.remove(photo.storageKey);
      throw conflict(`A vehicle can have up to ${MAX_PHOTOS} photos`);
    }
    await audit(req, "vehicle.photo_add", "Vehicle", v.id, { label });
    res.status(201).json({ success: true, data: saved.photos });
  }),
);
r.get(
  "/:id/photos/:photoId",
  requirePermission("vehicles:read"),
  ah(async (req, res) => sendPhoto(res, (await findVehicle(req, "+photos.storageKey")).photos.id(req.params.photoId))),
);
r.post(
  "/:id/photos/:photoId/cover",
  requirePermission("vehicles:write"),
  ah(async (req, res) => {
    const v = await findVehicle(req, "+photos.storageKey");
    const p = v.photos.id(req.params.photoId)?.toObject();
    if (!p) throw notFound("Photo not found");
    v.photos = [p, ...v.photos.toObject().filter((x) => String(x._id) !== String(p._id))];
    await v.save();
    res.json({ success: true, data: v.photos });
  }),
);
r.delete(
  "/:id/photos/:photoId",
  requirePermission("vehicles:write"),
  ah(async (req, res) => {
    const v = await findVehicle(req, "+photos.storageKey");
    const p = v.photos.id(req.params.photoId);
    if (!p) throw notFound("Photo not found");
    const saved = await Vehicle.findByIdAndUpdate(v._id, { $pull: { photos: { _id: p._id } } }, { new: true });
    await storage.remove(p.storageKey);
    await audit(req, "vehicle.photo_remove", "Vehicle", v.id);
    res.json({ success: true, data: saved.photos });
  }),
);
// Status changes are explicit. A vehicle with an assigned driver can't be marked unavailable
// without unassigning first, and "on_trip" is controlled by the trip workflow only.
const MANUAL_STATUSES = [
  "available",
  "maintenance",
  "out_of_service",
  "inactive",
];
r.patch(
  "/:id/status",
  requirePermission("vehicles:write"),
  validate(z.object({ status: z.enum(MANUAL_STATUSES) })),
  ah(async (req, res) => {
    const v = await Vehicle.findOne({
      _id: req.params.id,
      ...orgScope(req),
      archivedAt: null,
    });
    if (!v) throw notFound("Vehicle not found");
    if (v.status === "on_trip")
      throw conflict("Vehicle is on a trip; complete or abort the trip first");
    const target = req.body.status;
    if (target !== "available" && v.assignedDriver)
      throw conflict("Unassign the driver before changing status");
    v.status = target;
    await v.save();
    await audit(req, "vehicle.status", "Vehicle", v.id, { status: target });
    res.json({ success: true, data: v });
  }),
);
// Assign / unassign a driver. Both sides of the link are validated first and updated atomically.
r.post(
  "/:id/assign-driver",
  requirePermission("vehicles:write", "drivers:write"),
  validate(z.object({ driverId: z.string().nullable() })),
  ah(async (req, res) => {
    const org = req.user.organization;
    const { driverId } = req.body;
    if (driverId && !Types.ObjectId.isValid(driverId))
      throw badRequest("Invalid driver");

    const updatedVehicle = await withResourceLocks(
      [`${org}:assign-v:${req.params.id}`, driverId ? `${org}:assign-d:${driverId}` : null],
      () =>
        withTransaction(async (session) => {
          const vq = Vehicle.findOne({ _id: req.params.id, ...orgScope(req), archivedAt: null });
          if (session) vq.session(session);
          const v = await vq;
          if (!v) throw notFound("Vehicle not found");
          if (v.status === "on_trip")
            throw conflict("Cannot change driver while the vehicle is on a trip");
          if (v.status === "maintenance")
            throw conflict("Cannot change driver while the vehicle is in maintenance");

          let d = null;
          let oldVehicle = null;
          if (driverId) {
            if (["out_of_service", "inactive"].includes(v.status))
              throw conflict(
                `Vehicle is ${v.status.replace("_", " ")} and cannot be assigned`,
              );
            const dq = Driver.findOne({ _id: driverId, ...orgScope(req), archivedAt: null });
            if (session) dq.session(session);
            d = await dq;
            if (!d) throw notFound("Driver not found");
            if (["suspended", "inactive", "on_leave"].includes(d.status))
              throw conflict(
                `Driver is ${d.status.replace("_", " ")} and cannot be assigned`,
              );
            if (d.status === "on_duty")
              throw conflict("Driver is currently on a trip");
            if (d.assignedVehicle && String(d.assignedVehicle) !== v.id) {
              const ovq = Vehicle.findOne({ _id: d.assignedVehicle, ...orgScope(req) });
              if (session) ovq.session(session);
              oldVehicle = await ovq;
              if (oldVehicle?.status === "on_trip")
                throw conflict("Driver's currently assigned vehicle is on a trip");
            }
          }

          if (v.assignedDriver && (!d || String(v.assignedDriver) !== String(d._id))) {
            await Driver.updateOne(
              { _id: v.assignedDriver, ...orgScope(req) },
              { assignedVehicle: null },
              session ? { session } : {},
            );
          }

          if (!d) {
            v.assignedDriver = null;
            if (v.status === "assigned") v.status = "available";
          } else {
            if (oldVehicle) {
              oldVehicle.assignedDriver = null;
              if (oldVehicle.status === "assigned") oldVehicle.status = "available";
              await oldVehicle.save(session ? { session } : {});
            }
            d.assignedVehicle = v._id;
            await d.save(session ? { session } : {});
            v.assignedDriver = d._id;
            v.status = "assigned";
          }
          await v.save(session ? { session } : {});
          return v;
        }),
    );
    await audit(req, "vehicle.assign_driver", "Vehicle", updatedVehicle.id, { driverId });
    res.json({ success: true, data: updatedVehicle });
  }),
);
// Archive (soft delete). Blocked while on trip, driver-linked, or with future commitments.
r.delete(
  "/:id",
  requirePermission("vehicles:write"),
  ah(async (req, res) => {
    const v = await Vehicle.findOne({
      _id: req.params.id,
      ...orgScope(req),
      archivedAt: null,
    });
    if (!v) throw notFound("Vehicle not found");
    if (v.status === "on_trip")
      throw conflict("Vehicle is on a trip and cannot be archived");
    if (v.assignedDriver)
      throw conflict("Unassign the driver before archiving");
    const [trips, routes, gps] = await Promise.all([
      Trip.find({
        ...orgScope(req),
        vehicle: v._id,
        status: { $in: ACTIVE_STATUSES },
      })
        .select("tripNumber scheduledDate status")
        .limit(20)
        .lean(),
      Route.find({
        ...orgScope(req),
        assignedVehicle: v._id,
        archivedAt: null,
      })
        .select("code name")
        .limit(10)
        .lean(),
      GpsDevice.countDocuments({
        ...orgScope(req),
        vehicle: v._id,
        active: true,
      }),
    ]);
    if (trips.length || routes.length || gps > 0) {
      const reasons = [];
      if (trips.length)
        reasons.push(`trips (${trips.map((t) => t.tripNumber).join(", ")})`);
      if (routes.length)
        reasons.push(`default routes (${routes.map((r2) => r2.code).join(", ")})`);
      if (gps > 0) reasons.push(`${gps} active GPS device(s)`);
      throw conflict(
        `Reassign before archiving: vehicle still linked to ${reasons.join("; ")}`,
        { code: "FUTURE_COMMITMENTS", trips, routes, activeDevices: gps },
      );
    }
    v.archivedAt = new Date();
    v.status = "inactive";
    await v.save();
    await audit(req, "vehicle.archive", "Vehicle", v.id);
    res.json({ success: true });
  }),
);
export default r;
