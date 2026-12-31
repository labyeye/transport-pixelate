// NestTransport side of the CRM reports (crm/shared/crmReports, usageInsights, crmBilling).
import { User } from "../models/User.js";
import { Organization } from "../models/Organization.js";
import { Subscription } from "../models/Subscription.js";
import { SubscriptionInvoice } from "../models/SubscriptionInvoice.js";
import { CreditTopup } from "../models/CreditTopup.js";
import { CreditLedger } from "../models/CreditLedger.js";
import { Vehicle } from "../models/Vehicle.js";
import { Driver } from "../models/Driver.js";
import { Route } from "../models/Route.js";
import { Trip } from "../models/Trip.js";
import { TripEvent } from "../models/TripEvent.js";
import { TripSchedule } from "../models/TripSchedule.js";
import { Passenger } from "../models/Passenger.js";
import { Consignment } from "../models/Consignment.js";
import { FuelLog } from "../models/FuelLog.js";
import { Expense } from "../models/Expense.js";
import { Maintenance } from "../models/Maintenance.js";
import { Document } from "../models/Document.js";
import { Invoice } from "../models/Invoice.js";
import { Payment } from "../models/Payment.js";
import { TransportRequest } from "../models/TransportRequest.js";
import { Geofence } from "../models/Geofence.js";
import { GpsDevice } from "../models/GpsDevice.js";

export { User, CreditTopup };
export const product = "NestTransport";
export const orgField = "organization";
export const hideRoles = []; // every login belongs to the client's own team, drivers included

// `auto` marks what happens by itself: it is shown, but does not make a client "active".
export const features = [
  { key: "vehicles", label: "Vehicles added", unit: "vehicles", model: Vehicle },
  { key: "drivers", label: "Drivers and staff added", unit: "people", model: Driver },
  { key: "routes", label: "Routes", unit: "routes", model: Route },
  { key: "schedules", label: "Trip schedules", unit: "schedules", model: TripSchedule },
  { key: "trips", label: "Trips created by hand", unit: "trips", model: Trip, match: { generatedKey: null } },
  { key: "autoTrips", label: "Trips from schedules", unit: "trips", model: Trip, match: { generatedKey: { $type: "string" } }, auto: true },
  { key: "tripUpdates", label: "Trips run (start, stops, boarding)", unit: "updates", model: TripEvent, at: "receivedAt", match: { source: { $in: ["web", "mobile"] } } },
  { key: "passengers", label: "Passengers added", unit: "passengers", model: Passenger },
  { key: "consignments", label: "Goods consignments", unit: "consignments", model: Consignment },
  { key: "fuel", label: "Fuel logs", unit: "entries", model: FuelLog },
  { key: "expenses", label: "Expenses", unit: "entries", model: Expense },
  { key: "maintenance", label: "Maintenance", unit: "jobs", model: Maintenance },
  { key: "documents", label: "Documents", unit: "documents", model: Document },
  { key: "invoices", label: "Transport fee invoices", unit: "invoices", model: Invoice },
  { key: "payments", label: "Fees collected by hand", unit: "payments", model: Payment, match: { source: "manual" } },
  { key: "requests", label: "Requests", unit: "requests", model: TransportRequest },
  { key: "geofences", label: "Geofences", unit: "areas", model: Geofence },
  { key: "gps", label: "GPS devices", unit: "devices", model: GpsDevice },
  { key: "messages", label: "WhatsApp and SMS messages", unit: "messages", model: CreditLedger, match: { type: "debit", status: "sent" }, auto: true },
];
export const records = [
  { key: "vehicles", model: Vehicle, match: { archivedAt: null } },
  { key: "passengers", model: Passenger, match: { archivedAt: null } },
  { key: "trips", model: Trip },
  { key: "fuel", model: FuelLog },
  { key: "documents", model: Document, match: { archivedAt: null } },
];
export const main = { step: "Added vehicles", model: Vehicle };

// The person who signed the organization up: its oldest owner login.
export const ownersOf = async (match = {}) => {
  const owners = await User.find({ ...match, role: "owner" }).sort({ createdAt: -1 }).select("organization name email phone lastLoginAt").lean();
  return new Map(owners.map((u) => [String(u.organization), u])); // the last write is the oldest
};

export const accounts = async () => {
  const [orgs, subs, owners, payers] = await Promise.all([
    Organization.find().select("name phone category status createdAt").lean(),
    Subscription.find().select("organization tier vehicleLimit isTrial trialEndDate renewalDate paymentStatus status").lean(),
    ownersOf(),
    SubscriptionInvoice.distinct("organization"),
  ]);
  const sub = new Map(subs.map((s) => [String(s.organization), s]));
  const paid = new Set(payers.map(String));
  return orgs.map((o) => {
    const id = String(o._id);
    const s = sub.get(id);
    const owner = owners.get(id);
    return {
      id, name: o.name, createdAt: o.createdAt, email: owner?.email, phone: owner?.phone || o.phone, contact: owner?.name,
      adminLastLogin: owner?.lastLoginAt, industry: o.category, status: o.status, planName: s?.tier, planStatus: s?.status,
      plan: !s || s.isTrial ? "trial" : paid.has(id) ? "paid" : "free", // free = switched on by us, without an online payment
      renewal: s?.isTrial ? s.trialEndDate : s?.renewalDate,
      // the plan limits vehicles, not logins, so there is no seat limit to compare the team with
    };
  });
};

// Who a WhatsApp-credit bill is made out to.
export const billTo = async (ids) => {
  const [orgs, owners] = await Promise.all([
    Organization.find({ _id: { $in: ids } }).select("name phone address gstNumber").lean(),
    ownersOf({ organization: { $in: ids } }),
  ]);
  return new Map(orgs.map((o) => [String(o._id), { ...o, email: owners.get(String(o._id))?.email }]));
};

// Plan invoices in the shape the dashboard's invoice pages read. Stored in paise, sent in rupees.
export const invoices = async () => {
  const rows = await SubscriptionInvoice.find().sort({ paidAt: -1 }).limit(2000).lean();
  const to = await billTo(rows.map((r) => r.organization));
  return rows.map((r) => {
    const o = to.get(String(r.organization));
    return {
      invoiceNumber: r.invoiceNumber, clientName: o?.name || "(deleted organization)", clientEmail: o?.email || "",
      amount: r.amount / 100, gst: (r.gstAmount || 0) / 100, currency: "INR", status: "paid", issuedDate: r.paidAt, dueDate: r.paidAt,
      subscriptionPlan: `${r.tier || "plan"} · ${r.vehicles || 0} vehicles · ${r.billingCycle || "monthly"}`,
    };
  });
};
