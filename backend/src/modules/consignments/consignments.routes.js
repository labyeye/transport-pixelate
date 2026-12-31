import { Router } from "express";
import { z } from "zod";
import { Consignment, CONSIGNMENT_STATUSES } from "../../models/Consignment.js";
import { nextSeq } from "../../models/Counter.js";
import { Driver } from "../../models/Driver.js";
import { Organization } from "../../models/Organization.js";
import { Vehicle } from "../../models/Vehicle.js";
import { audit } from "../../models/AuditLog.js";
import { protect, requirePermission, orgScope } from "../../middleware/auth.js";
import { validate } from "../../middleware/validate.js";
import { ah } from "../../utils/asyncHandler.js";
import { badRequest, conflict, notFound } from "../../utils/errors.js";
import { escapeRegex, meta, pageQuery } from "../../utils/pagination.js";
import {
  DOC_KINDS,
  EWAY_LIMIT,
  EWB_JSON_VERSION,
  STATE_CODES,
  SUB_SUPPLY,
  UNITS,
  estimateValidUpto,
  ewayIssues,
  taxTotals,
  toNicBill,
  toNicVehicleUpdate,
  validGstin,
} from "../../utils/eway.js";
import { photoUpload, savePhoto, sendPhoto } from "../documents/photos.js";
import { consignmentAssigned } from "../notifications/triggers.js";

const r = Router();
r.use(protect);
const id = z.string().regex(/^[a-f\d]{24}$/i, "Invalid id");
const text = (max) => z.string().trim().max(max).nullish();
const HOUR = 3_600_000;
export const SOON_MS = 24 * HOUR;
const MAX_VALIDITY_MS = 360 * 24 * HOUR; // an e-way bill cannot be extended beyond this from its generation

const party = z.object({
  name: z.string().trim().min(2).max(100),
  gstin: z
    .string()
    .trim()
    .toUpperCase()
    .refine((g) => !g || validGstin(g), "Invalid GSTIN")
    .nullish(),
  phone: text(20),
  address: text(240),
  place: text(50),
  pincode: z.string().trim().regex(/^([1-9]\d{5})?$/, "PIN code must have 6 digits").nullish(),
  stateCode: z
    .number()
    .int()
    .refine((c) => STATE_CODES.includes(c), "Unknown state code")
    .nullish(),
});
const money = z.number().min(0).max(1e10);
const body = z.object({
  date: z.coerce.date(),
  consignor: party,
  consignee: party,
  items: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(100),
        hsn: text(8),
        quantity: z.number().min(0).max(1e9).nullish(),
        unit: z.enum(UNITS).default("NOS"),
        taxableAmount: money.default(0),
        gstRate: z.number().min(0).max(100).default(0),
        cessRate: z.number().min(0).max(500).default(0),
      }),
    )
    .min(1, "Add at least one item")
    .max(100),
  otherCharges: money.default(0),
  packages: z.number().int().min(0).max(1e6).nullish(),
  weightKg: z.number().min(0).max(1e7).nullish(),
  distanceKm: z.number().min(0).max(4000).nullish(),
  overDimensional: z.boolean().default(false),
  invoice: z
    .object({
      type: z.enum(DOC_KINDS).default("INV"),
      number: z.string().trim().max(16).regex(/^[\w\-/.]*$/, "Only letters, digits, - / and . are allowed").nullish(),
      date: z.union([z.null(), z.coerce.date()]).optional(),
      supplyType: z.enum(["O", "I"]).default("O"),
      subSupplyType: z.number().int().refine((n) => n in SUB_SUPPLY, "Unknown supply type").default(1),
      subSupplyDesc: text(100),
    })
    .prefault({}),
  vehicle: id.nullish(),
  driver: id.nullish(),
  freight: z
    .object({
      amount: money.default(0),
      advance: money.default(0),
      terms: z.enum(["paid", "to_pay", "to_be_billed"]).default("to_be_billed"),
    })
    .prefault({})
    .refine((f) => f.advance <= f.amount, "Advance is more than the freight"),
  notes: text(1000),
});

const populate = (q) =>
  q.populate("vehicle", "registrationNumber").populate("driver", "name phone");

/** Everything a screen needs, including values that are always derived and never stored. */
function present(doc, now = Date.now()) {
  const c = doc.toObject ? doc.toObject() : doc;
  if (c.delivery?.photo) delete c.delivery.photo.storageKey;
  const totals = taxTotals(c);
  const e = c.eway?.number ? c.eway : null;
  const active = e?.status === "active";
  const left = active ? +new Date(e.validUpto) - now : null;
  const open = ["booked", "in_transit"].includes(c.status);
  const reg = c.vehicle?.registrationNumber;
  return {
    ...c,
    eway: e,
    totals,
    ewayState: active
      ? !open
        ? "closed"
        : left < 0
          ? "expired"
          : left < SOON_MS
            ? "expiring"
            : "valid"
      : open && totals.total > EWAY_LIMIT
        ? "missing"
        : "none",
    // Goods are on a different vehicle than the one written on Part B of the e-way bill.
    ewayVehicleMismatch: !!(active && open && reg && e.vehicleNo !== reg),
  };
}

async function load(req, extra = "") {
  const c = await populate(
    Consignment.findOne({ _id: req.params.id, ...orgScope(req) }).select(extra),
  );
  if (!c) throw notFound("Consignment not found");
  return c;
}
async function assertLinks(req, { vehicle, driver }) {
  if (vehicle && !(await Vehicle.exists({ _id: vehicle, ...orgScope(req), archivedAt: null })))
    throw notFound("Vehicle not found");
  if (driver && !(await Driver.exists({ _id: driver, ...orgScope(req), archivedAt: null, staffRole: "driver" })))
    throw notFound("Driver not found");
}
const log = (c, req, action, note) => c.history.push({ by: req.user._id, action, note });
async function done(req, res, c, action, details) {
  await c.save();
  await audit(req, `consignment.${action}`, "Consignment", c.id, details);
  res.json({ success: true, data: present(await populate(Consignment.findById(c._id))) });
}

const NEED = { $gt: EWAY_LIMIT };
export const ewayFilter = (state, now = new Date()) => {
  const open = { $in: ["booked", "in_transit"] };
  const active = { status: open, "eway.status": "active" };
  return {
    expired: { ...active, "eway.validUpto": { $lt: now } },
    expiring: { ...active, "eway.validUpto": { $gte: now, $lt: new Date(+now + SOON_MS) } },
    valid: { ...active, "eway.validUpto": { $gte: new Date(+now + SOON_MS) } },
    missing: { status: open, "eway.status": { $ne: "active" }, invoiceTotal: NEED },
  }[state];
};

r.get(
  "/",
  requirePermission("consignments:read"),
  validate(
    pageQuery.extend({
      status: z.enum(CONSIGNMENT_STATUSES).optional(),
      eway: z.enum(["missing", "expiring", "expired", "valid"]).optional(),
      vehicle: id.optional(),
      driver: id.optional(),
    }),
    "query",
  ),
  ah(async (req, res) => {
    const q = req.query;
    const filter = { ...orgScope(req), ...(q.eway && ewayFilter(q.eway)) };
    if (q.status) filter.status = q.status;
    if (q.vehicle) filter.vehicle = q.vehicle;
    if (q.driver) filter.driver = q.driver;
    if (q.search) {
      const rx = new RegExp(escapeRegex(q.search), "i");
      filter.$or = ["lrNumber", "consignor.name", "consignee.name", "invoice.number", "eway.number"].map(
        (k) => ({ [k]: rx }),
      );
    }
    const [items, total] = await Promise.all([
      populate(Consignment.find(filter))
        .sort({ createdAt: -1 })
        .skip((q.page - 1) * q.limit)
        .limit(q.limit)
        .lean(),
      Consignment.countDocuments(filter),
    ]);
    res.json({ success: true, data: items.map((c) => present(c)), meta: meta(q.page, q.limit, total) });
  }),
);

r.get(
  "/summary",
  requirePermission("consignments:read"),
  ah(async (req, res) => {
    const count = (f) => Consignment.countDocuments({ ...orgScope(req), ...f });
    const [booked, inTransit, missing, expiring, expired] = await Promise.all([
      count({ status: "booked" }),
      count({ status: "in_transit" }),
      count(ewayFilter("missing")),
      count(ewayFilter("expiring")),
      count(ewayFilter("expired")),
    ]);
    res.json({ success: true, data: { booked, inTransit, ewayMissing: missing, ewayExpiring: expiring, ewayExpired: expired } });
  }),
);

r.post(
  "/",
  requirePermission("consignments:write"),
  validate(body),
  ah(async (req, res) => {
    await assertLinks(req, req.body);
    const seq = await nextSeq(req.user.organization, "consignment");
    const c = new Consignment({
      ...req.body,
      ...orgScope(req),
      lrNumber: `LR-${String(seq).padStart(5, "0")}`,
      invoiceTotal: taxTotals(req.body).total,
    });
    log(c, req, "booked");
    res.status(201);
    await done(req, res, c, "create");
    consignmentAssigned(c);
  }),
);

r.get(
  "/:id",
  requirePermission("consignments:read"),
  ah(async (req, res) => {
    const c = await load(req);
    const org = await Organization.findById(req.user.organization).select("name gstNumber phone address").lean();
    res.json({
      success: true,
      data: { ...present(c), ewayIssues: ewayIssues(c, org.gstNumber), transporter: org },
    });
  }),
);

r.put(
  "/:id",
  requirePermission("consignments:write"),
  validate(body),
  ah(async (req, res) => {
    const c = await load(req);
    if (!["booked", "in_transit"].includes(c.status))
      throw conflict(`A ${c.status} consignment can't be edited`);
    await assertLinks(req, req.body);
    const prev = String(c.driver?._id ?? "");
    const total = taxTotals(req.body).total;
    // The bill on the portal carries these values; changing them here would make the two disagree.
    if (c.eway?.status === "active" && (total !== c.invoiceTotal || req.body.invoice.number !== c.invoice.number))
      throw conflict("Cancel the e-way bill first: its invoice number and value can't be changed");
    if (c.status === "in_transit" && !(req.body.vehicle && req.body.driver))
      throw badRequest("Goods in transit need a vehicle and a driver");
    c.set({ ...req.body, invoiceTotal: total });
    log(c, req, "updated");
    await done(req, res, c, "update");
    if (prev !== String(req.body.driver ?? "")) consignmentAssigned(c);
  }),
);

r.post(
  "/:id/dispatch",
  requirePermission("consignments:write"),
  validate(z.object({ withoutEwayReason: z.string().trim().min(3).max(200).optional() })),
  ah(async (req, res) => {
    const c = await load(req);
    if (c.status !== "booked") throw conflict("Only a booked consignment can be dispatched");
    if (!c.vehicle || !c.driver) throw conflict("Assign a vehicle and a driver first");
    const state = present(c).ewayState;
    if (state === "expired") throw conflict("The e-way bill has expired. Extend it on the portal first");
    if (state === "missing" && !req.body.withoutEwayReason)
      throw conflict(
        "The invoice value is above ₹50,000 and no e-way bill is recorded. Add it, or give the reason it is not needed",
        { code: "EWAY_MISSING" },
      );
    c.status = "in_transit";
    c.dispatchedAt = new Date();
    log(c, req, "dispatched", req.body.withoutEwayReason && `Without e-way bill: ${req.body.withoutEwayReason}`);
    await done(req, res, c, "dispatch", req.body);
  }),
);

export const deliverBody = z.object({
  receivedBy: z.string().trim().min(2).max(100),
  phone: text(20),
  notes: text(500),
});
/** Shared by the office and the driver's phone. Multipart, so a delivery photo can come along. */
export async function deliver(req, res, c) {
  const parsed = deliverBody.safeParse(req.body);
  if (!parsed.success) throw badRequest("Enter the name of the person who received the goods");
  if (c.status === "delivered") return res.json({ success: true, data: present(c), repeated: true });
  if (c.status !== "in_transit") throw conflict("Only goods in transit can be delivered");
  const photo = req.file ? await savePhoto(req) : undefined;
  c.status = "delivered";
  c.delivery = { ...parsed.data, at: new Date(), by: req.user._id, photo };
  log(c, req, "delivered", `Received by ${parsed.data.receivedBy}`);
  await done(req, res, c, "deliver");
}
r.post(
  "/:id/deliver",
  requirePermission("consignments:write"),
  photoUpload,
  ah(async (req, res) => deliver(req, res, await load(req))),
);
r.get(
  "/:id/delivery-photo",
  requirePermission("consignments:read"),
  ah(async (req, res) => sendPhoto(res, (await load(req, "+delivery.photo.storageKey")).delivery?.photo)),
);

const reason = z.object({ reason: z.string().trim().min(3).max(200) });
r.post(
  "/:id/cancel",
  requirePermission("consignments:write"),
  validate(reason),
  ah(async (req, res) => {
    const c = await load(req);
    if (!["booked", "in_transit"].includes(c.status)) throw conflict(`This consignment is already ${c.status}`);
    if (c.eway?.status === "active")
      throw conflict("Cancel the e-way bill on the portal and record it here first");
    c.status = "cancelled";
    log(c, req, "cancelled", req.body.reason);
    await done(req, res, c, "cancel", req.body);
  }),
);

// ---- E-way bill. The number always comes from the government portal; these endpoints record what happened there.
const orgGst = async (req) => {
  const o = await Organization.findById(req.user.organization).select("name gstNumber").lean();
  return { gstin: o.gstNumber, name: o.name };
};
const sendJson = (res, name, data) => {
  res.setHeader("Content-Disposition", `attachment; filename="${name}.json"`);
  res.json(data);
};

// Bulk-upload file for the portal: E-way bill > Generate Bulk.
r.post(
  "/eway-file",
  requirePermission("consignments:write"),
  validate(z.object({ ids: z.array(id).min(1).max(100) })),
  ah(async (req, res) => {
    const org = await orgGst(req);
    const list = await populate(Consignment.find({ ...orgScope(req), _id: { $in: req.body.ids } })).lean();
    if (!list.length) throw notFound("Consignment not found");
    const problems = list
      .map((c) => ({
        lrNumber: c.lrNumber,
        issues:
          c.eway?.status === "active"
            ? ["Already has an e-way bill"]
            : c.status === "cancelled" || c.status === "delivered"
              ? [`Consignment is ${c.status}`]
              : ewayIssues(c, org.gstin),
      }))
      .filter((p) => p.issues.length);
    if (problems.length)
      throw badRequest(`${problems[0].lrNumber}: ${problems[0].issues[0]}`, { problems });
    sendJson(res, `eway-bills-${list.length}`, {
      version: EWB_JSON_VERSION,
      billLists: list.map((c) => toNicBill(c, { ...org, vehicleNo: c.vehicle?.registrationNumber })),
    });
  }),
);

r.post(
  "/:id/eway",
  requirePermission("consignments:write"),
  validate(
    z.object({
      number: z
        .string()
        .transform((s) => s.replace(/\s/g, ""))
        .pipe(z.string().regex(/^\d{12}$/, "An e-way bill number has 12 digits")),
      generatedAt: z.coerce.date(),
      validUpto: z.coerce.date().optional(),
      vehicleNo: text(15),
    }),
  ),
  ah(async (req, res) => {
    const c = await load(req);
    const b = req.body;
    if (!["booked", "in_transit"].includes(c.status)) throw conflict(`This consignment is ${c.status}`);
    if (c.eway?.status === "active") throw conflict("This consignment already has an e-way bill");
    if (+b.generatedAt > Date.now() + HOUR) throw badRequest("Generation time is in the future");
    if (b.validUpto && b.validUpto <= b.generatedAt) throw badRequest("Valid-until must be after generation");
    if (!b.validUpto && !c.distanceKm) throw badRequest("Enter the valid-until date shown on the portal");
    if (await Consignment.exists({ ...orgScope(req), "eway.number": b.number, _id: { $ne: c._id } }))
      throw conflict("This e-way bill number is already on another consignment");
    c.eway = {
      number: b.number,
      status: "active",
      generatedAt: b.generatedAt,
      validUpto: b.validUpto ?? estimateValidUpto(b.generatedAt, c.distanceKm, c.overDimensional),
      estimated: !b.validUpto,
      vehicleNo: b.vehicleNo || c.vehicle?.registrationNumber,
    };
    log(c, req, "eway_added", b.number);
    await done(req, res, c, "eway_add", { number: b.number });
  }),
);

const activeEway = async (req) => {
  const c = await load(req);
  if (c.eway?.status !== "active") throw conflict("There is no active e-way bill on this consignment");
  return c;
};

r.post(
  "/:id/eway/extend",
  requirePermission("consignments:write"),
  validate(reason.extend({ validUpto: z.coerce.date() })),
  ah(async (req, res) => {
    const c = await activeEway(req);
    const { validUpto } = req.body;
    if (validUpto <= c.eway.validUpto) throw badRequest("The new date must be later than the current one");
    if (+validUpto - +c.eway.generatedAt > MAX_VALIDITY_MS)
      throw badRequest("An e-way bill can't run beyond 360 days from its generation");
    c.eway.validUpto = validUpto;
    c.eway.estimated = false;
    log(c, req, "eway_extended", req.body.reason);
    await done(req, res, c, "eway_extend", req.body);
  }),
);

// Part B: file for the portal first, then mark it done here.
const partB = z.object({
  place: z.string().trim().min(2).max(50),
  stateCode: z.number().int().refine((s) => STATE_CODES.includes(s), "Unknown state code"),
  reason: z.number().int().min(1).max(4),
  remark: text(25),
});
r.post(
  "/:id/eway/vehicle-file",
  requirePermission("consignments:write"),
  validate(partB.refine((b) => b.reason !== 3 || b.remark, "Add a remark when the reason is “Others”")),
  ah(async (req, res) => {
    const c = await activeEway(req);
    const { gstin } = await orgGst(req);
    if (!validGstin(gstin)) throw badRequest("Add your company's valid GSTIN in Settings");
    if (!c.vehicle) throw conflict("Assign a vehicle first");
    sendJson(
      res,
      `eway-vehicle-${c.eway.number}`,
      toNicVehicleUpdate({
        ...req.body,
        gstin,
        ewbNo: c.eway.number,
        vehicleNo: c.vehicle.registrationNumber,
        odc: c.overDimensional,
      }),
    );
  }),
);
r.post(
  "/:id/eway/vehicle",
  requirePermission("consignments:write"),
  ah(async (req, res) => {
    const c = await activeEway(req);
    if (!c.vehicle) throw conflict("Assign a vehicle first");
    const from = c.eway.vehicleNo;
    c.eway.vehicleNo = c.vehicle.registrationNumber;
    log(c, req, "eway_vehicle", `${from ?? "none"} → ${c.eway.vehicleNo}`);
    await done(req, res, c, "eway_vehicle", { from, to: c.eway.vehicleNo });
  }),
);
r.post(
  "/:id/eway/cancel",
  requirePermission("consignments:write"),
  validate(reason),
  ah(async (req, res) => {
    const c = await activeEway(req);
    c.eway.status = "cancelled";
    log(c, req, "eway_cancelled", req.body.reason);
    await done(req, res, c, "eway_cancel", req.body);
  }),
);

export default r;
