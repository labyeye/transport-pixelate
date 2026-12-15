import { Router } from "express";
import crypto from "crypto";
import { z } from "zod";
import { Organization } from "../../models/Organization.js";
import { Subscription } from "../../models/Subscription.js";
import { User } from "../../models/User.js";
import { Vehicle } from "../../models/Vehicle.js";
import { Driver } from "../../models/Driver.js";
import { Passenger } from "../../models/Passenger.js";
import { Trip } from "../../models/Trip.js";
import { AuditLog } from "../../models/AuditLog.js";
import { validate } from "../../middleware/validate.js";
import { ah } from "../../utils/asyncHandler.js";
import { forbidden, notFound, unauthorized } from "../../utils/errors.js";

const r = Router();

const safeEq = (a, b) =>
  typeof a === "string" &&
  typeof b === "string" &&
  a.length === b.length &&
  crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

function requirePlatformKey(req, _res, next) {
  const configured = process.env.PLATFORM_ADMIN_KEY;
  if (!configured)
    return next(forbidden("Platform admin access is not configured"));
  const supplied = req.headers["x-platform-key"];
  if (!safeEq(String(supplied ?? ""), configured))
    return next(unauthorized("Invalid platform credentials"));
  next();
}

r.use(requirePlatformKey);

r.get(
  "/organizations",
  ah(async (_req, res) => {
    const [orgs, subs] = await Promise.all([
      Organization.find().sort({ createdAt: -1 }).limit(200).lean(),
      Subscription.find().lean(),
    ]);
    const subByOrg = new Map(subs.map((s) => [String(s.organization), s]));
    res.json({
      success: true,
      data: orgs.map((o) => ({
        ...o,
        subscription: subByOrg.get(String(o._id)) ?? null,
      })),
    });
  }),
);

r.patch(
  "/organizations/:id/status",
  validate(z.object({ status: z.enum(["active", "suspended"]) })),
  ah(async (req, res) => {
    const org = await Organization.findByIdAndUpdate(
      req.params.id,
      { status: req.body.status },
      { new: true },
    ).lean();
    if (!org) throw notFound("Organization not found");
    if (req.body.status === "suspended") {
      await User.updateMany(
        { organization: org._id },
        { $inc: { tokenVersion: 1 }, $set: { refreshSessions: [] } },
      );
    }
    await AuditLog.create({
      organization: org._id,
      action: `platform.organization_${req.body.status}`,
      entity: "Organization",
      entityId: String(org._id),
    });
    res.json({ success: true, data: org });
  }),
);

r.get(
  "/organizations/:id/export",
  ah(async (req, res) => {
    const org = await Organization.findById(req.params.id).lean();
    if (!org) throw notFound("Organization not found");
    const [subscription, users, vehicles, drivers, passengers, trips] =
      await Promise.all([
        Subscription.findOne({ organization: org._id }).lean(),
        User.find({ organization: org._id })
          .select("-password -phoneOtpHash -loginOtpHash -totpSecret")
          .lean(),
        Vehicle.find({ organization: org._id }).lean(),
        Driver.find({ organization: org._id }).lean(),
        Passenger.find({ organization: org._id }).lean(),
        Trip.find({ organization: org._id }).lean(),
      ]);
    res.json({
      success: true,
      data: {
        exportedAt: new Date().toISOString(),
        organization: org,
        subscription,
        users,
        vehicles,
        drivers,
        passengers,
        trips,
      },
    });
  }),
);

export default r;
