// NestTransport side of crm/shared/crmAccounts: maps the uniform CRM account API onto Organization / Subscription / User.
// Money is paise in the database and rupees on the dashboard.
import { createRequire } from "module";
import bcrypt from "bcryptjs";
import { Organization } from "../models/Organization.js";
import { Subscription } from "../models/Subscription.js";
import { User } from "../models/User.js";
import { Driver } from "../models/Driver.js";
import { Vehicle } from "../models/Vehicle.js";
import { AuditLog } from "../models/AuditLog.js";
import { ROLES } from "../utils/permissions.js";
import { escapeRegex } from "../utils/pagination.js";
import { ensureSubscription, evaluate } from "../modules/saas/subscription.service.js";
import { ownersOf } from "./reportConfig.js";

const { helpers: H } = createRequire(import.meta.url)("./shared/crmAccounts.js");
const TIERS = Subscription.schema.path("tier").enumValues;
const CATEGORIES = Organization.schema.path("category").enumValues;
const hash = (p) => bcrypt.hash(p, 12);
const SIGN_OUT = { $inc: { tokenVersion: 1 }, $set: { refreshSessions: [] } };

export const meta = {
  accountLabel: "Organization",
  accountStatusOptions: Organization.schema.path("status").enumValues,
  accountStatusHint: "suspended blocks every login of this organization",
  subscriptionStatusOptions: Subscription.schema.path("status").enumValues,
  paymentStatusOptions: Subscription.schema.path("paymentStatus").enumValues,
  planOptions: TIERS,
  noCustomPlan: true, // no custom plan name or feature list in this product
  limitFields: [{ key: "vehicleLimit", label: "Vehicle limit" }],
  flagFields: [],
  roleOptions: ROLES,
  defaultRole: "dispatcher",
  ownerRole: "owner",
  createLimitDefaults: { vehicleLimit: 10 },
  createExtraFields: [{ key: "category", label: "Type", options: CATEGORIES }, { key: "gstNumber", label: "GST number" }],
  accountExtraFields: [{ key: "address", label: "Address" }, { key: "gstNumber", label: "GST" }],
};

const oid = (v) => {
  if (!/^[a-f\d]{24}$/i.test(String(v))) throw H.fail("Invalid id");
  return String(v);
};
const vehicleLimit = (v) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 100000) throw H.fail("Vehicle limit must be a whole number, 1 or more");
  return n;
};
const oneOf = (v, options, name) => {
  if (!options.includes(v)) throw H.fail(`Invalid ${name}`);
  return v;
};
const log = (organization, action, entity, entityId) =>
  AuditLog.create({ organization, action: `platform.${action}`, entity, entityId: String(entityId) });

const accountView = (o, owner) => ({
  id: o._id, name: o.name, email: owner?.email, phone: o.phone || owner?.phone, status: o.status,
  address: o.address, gstNumber: o.gstNumber, category: o.category,
});
const subView = (s) => ({
  plan: s.tier, status: s.status, paymentStatus: s.paymentStatus, startDate: s.startDate,
  validTill: s.isTrial ? s.trialEndDate : s.renewalDate, amountPaid: (s.amountPaid || 0) / 100, isTrial: s.isTrial,
  limits: { vehicleLimit: s.vehicleLimit }, flags: {}, usable: evaluate(s).ok,
});
const userView = (u, ownerId) => ({
  id: u._id, name: u.name, email: u.email, role: u.role, status: u.status, phone: u.phone, lastLogin: u.lastLoginAt,
  terms: u.termsAcceptedAt ? "accepted" : "pending", termsAcceptedAt: u.termsAcceptedAt, isOwner: String(u._id) === String(ownerId),
});

export const list = async (search) => {
  const rx = search && new RegExp(escapeRegex(search), "i");
  const byEmail = rx ? await User.distinct("organization", { email: rx }) : [];
  const orgs = await Organization.find(rx ? { $or: [{ name: rx }, { phone: rx }, { _id: { $in: byEmail } }] } : {}).sort({ createdAt: -1 }).limit(500).lean();
  const ids = orgs.map((o) => o._id);
  const [subs, vehicles, users, owners] = await Promise.all([
    Subscription.find({ organization: { $in: ids } }).lean(),
    Vehicle.aggregate([{ $match: { organization: { $in: ids }, archivedAt: null } }, { $group: { _id: "$organization", n: { $sum: 1 } } }]),
    User.aggregate([
      { $match: { organization: { $in: ids }, status: "active" } },
      { $group: { _id: "$organization", last: { $max: "$lastLoginAt" }, need: { $sum: 1 }, done: { $sum: { $cond: [{ $gt: ["$termsAcceptedAt", null] }, 1, 0] } } } },
    ]),
    ownersOf({ organization: { $in: ids } }),
  ]);
  const by = (rows, key) => new Map(rows.map((r) => [String(r[key]), r]));
  const sub = by(subs, "organization"), veh = by(vehicles, "_id"), usr = by(users, "_id");
  return orgs.map((o) => {
    const id = String(o._id), s = sub.get(id), u = usr.get(id);
    return {
      ...accountView(o, owners.get(id)), status: o.status === "active" && s?.isTrial ? "trial" : o.status, plan: s?.isTrial ? `${s.tier} (trial)` : s?.tier, validTill: s?.isTrial ? s.trialEndDate : s?.renewalDate,
      usage: `${veh.get(id)?.n || 0} / ${s?.vehicleLimit ?? "—"} vehicles`, lastLogin: u?.last, createdAt: o.createdAt,
      terms: !u ? "—" : u.done === u.need ? "accepted" : u.done ? "partial" : "pending", termsCount: u ? `${u.done}/${u.need}` : "—",
    };
  });
};

export const get = async (id) => {
  const o = await Organization.findById(oid(id)).lean();
  if (!o) throw H.fail("Organization not found", 404);
  const [s, users, vehicles, owners] = await Promise.all([
    ensureSubscription(o._id),
    User.find({ organization: o._id }).sort({ createdAt: 1 }).lean(),
    Vehicle.countDocuments({ organization: o._id, archivedAt: null }),
    ownersOf({ organization: o._id }),
  ]);
  const owner = owners.get(String(o._id));
  return { account: accountView(o, owner), subscription: subView(s), users: users.map((u) => userView(u, owner?._id)), usage: { vehicles } };
};

export const create = async (b) => {
  const email = String(b.email || "").trim().toLowerCase();
  const name = String(b.name || "").trim(), adminName = String(b.adminName || "").trim(), phone = String(b.phone || "").trim();
  if (!name || !adminName || !phone) throw H.fail("Organization name, admin name and phone are required");
  if (!/^\S+@\S+\.\S+$/.test(email)) throw H.fail("A valid email is required");
  const limit = vehicleLimit(b.limits?.vehicleLimit);
  const tier = oneOf(b.plan || "pro", TIERS, "plan");
  const category = b.extra?.category ? oneOf(b.extra.category, CATEGORIES, "type") : undefined;
  const password = H.checkPassword(String(b.password || ""));
  if (await User.exists({ email })) throw H.fail("An account with this email already exists");
  const org = await Organization.create({ name, phone, category, gstNumber: b.extra?.gstNumber || undefined });
  try {
    const user = await User.create({ organization: org._id, name: adminName, email, phone, password: await hash(password), role: "owner", termsAcceptedAt: null });
    const sub = await Subscription.create({
      organization: org._id, tier, vehicleLimit: limit, isTrial: false, startDate: new Date(), renewalDate: H.addMonths(b.months),
      status: "active", paymentStatus: "completed", amountPaid: Math.round(Math.max(0, Number(b.amountPaid) || 0) * 100),
    });
    await log(org._id, "organization_created", "Organization", org._id);
    return { id: org._id, userId: user._id, email, password, validTill: sub.renewalDate };
  } catch (e) {
    // nothing half-made may stay behind: a later attempt with the same email must work
    await Promise.all([User.deleteMany({ organization: org._id }), Subscription.deleteOne({ organization: org._id })]);
    await Organization.deleteOne({ _id: org._id });
    throw e;
  }
};

export const updateAccount = async (id, b) => {
  const set = H.pick({ ...b, ...(b.extra || {}) }, ["name", "phone", "address", "gstNumber", "status"]);
  if (set.status !== undefined) oneOf(set.status, meta.accountStatusOptions, "status");
  const o = await Organization.findByIdAndUpdate(oid(id), { $set: set }, { new: true, runValidators: true }).lean();
  if (!o) throw H.fail("Organization not found", 404);
  if (set.status === "suspended") await User.updateMany({ organization: o._id }, SIGN_OUT);
  await log(o._id, set.status ? `organization_${set.status}` : "organization_updated", "Organization", o._id);
  return { account: accountView(o, (await ownersOf({ organization: o._id })).get(String(o._id))) };
};

export const setSubscription = async (id, b) => {
  if (!(await Organization.exists({ _id: oid(id) }))) throw H.fail("Organization not found", 404);
  const s = await ensureSubscription(id);
  if (b.plan !== undefined) s.tier = oneOf(b.plan, TIERS, "plan");
  if (b.status !== undefined) s.status = oneOf(b.status, meta.subscriptionStatusOptions, "status");
  if (b.paymentStatus !== undefined) s.paymentStatus = oneOf(b.paymentStatus, meta.paymentStatusOptions, "payment status");
  if (b.limits?.vehicleLimit !== undefined) s.vehicleLimit = vehicleLimit(b.limits.vehicleLimit);
  if (b.amountPaid !== undefined) s.amountPaid = Math.round(Math.max(0, Number(b.amountPaid) || 0) * 100);
  if (b.isTrial !== undefined) s.isTrial = !!b.isTrial;
  if (b.startDate) s.startDate = H.toDate(b.startDate, "start date");
  const till = b.validTill ? H.toDate(b.validTill, "valid-till date") : null;
  // A trial runs to trialEndDate, a paid plan to renewalDate: whichever applies must never stay empty.
  if (s.isTrial) s.trialEndDate = till || s.trialEndDate || s.renewalDate || new Date();
  else s.renewalDate = till || s.renewalDate || s.trialEndDate || new Date();
  await s.save();
  await log(id, "subscription_updated", "Subscription", s._id);
  return { subscription: subView(s) };
};

export const createUser = async (id, b) => {
  const email = String(b.email || "").trim().toLowerCase();
  const name = String(b.name || "").trim();
  if (!name || !/^\S+@\S+\.\S+$/.test(email)) throw H.fail("Name and a valid email are required");
  const role = oneOf(b.role || meta.defaultRole, ROLES, "role");
  if (!(await Organization.exists({ _id: oid(id) }))) throw H.fail("Organization not found", 404);
  const password = H.checkPassword(String(b.password || ""));
  const u = await User.create({ organization: id, name, email, role, phone: b.phone || undefined, password: await hash(password), termsAcceptedAt: null });
  await log(id, "user_created", "User", u._id);
  return { user: userView(u), password };
};

// An organization must always keep one active owner, or nobody could manage it any more.
const assertNotLastOwner = async (u) => {
  if (u.role === "owner" && u.status === "active" && !(await User.exists({ organization: u.organization, role: "owner", status: "active", _id: { $ne: u._id } })))
    throw H.fail("This is the only active owner of the organization. Add another owner first, or suspend the organization.");
};

export const updateUser = async (uid, b) => {
  const u = await User.findById(oid(uid));
  if (!u) throw H.fail("User not found", 404);
  if (b.role !== undefined) oneOf(b.role, ROLES, "role");
  if (b.status !== undefined) oneOf(b.status, ["active", "inactive"], "status");
  if ((b.role !== undefined && b.role !== "owner") || b.status === "inactive") await assertNotLastOwner(u);
  if (b.name !== undefined) u.name = String(b.name).trim();
  if (b.email !== undefined) u.email = String(b.email).trim().toLowerCase();
  if (b.phone !== undefined) u.phone = b.phone || undefined;
  if (b.role !== undefined) u.role = b.role;
  if (b.status !== undefined) u.status = b.status;
  let password;
  if (b.password) u.password = await hash((password = H.checkPassword(String(b.password))));
  u.failedLogins = 0; // an edit from the CRM also unlocks the account
  u.lockedUntil = undefined;
  const signOut = u.isModified("password") || u.isModified("role") || u.isModified("status") || u.isModified("email");
  await u.save();
  if (signOut) await User.updateOne({ _id: u._id }, SIGN_OUT);
  await log(u.organization, "user_updated", "User", u._id);
  return { user: userView(u), password };
};

// Removes the login only; a linked driver record and its trips stay.
export const deleteUser = async (uid) => {
  const u = await User.findById(oid(uid));
  if (!u) throw H.fail("User not found", 404);
  await assertNotLastOwner(u);
  await Driver.updateMany({ user: u._id }, { $set: { user: null } });
  await u.deleteOne();
  await log(u.organization, "user_deleted", "User", u._id);
};
