import { Router } from "express";
import { Vehicle } from "../../models/Vehicle.js";
import { Driver } from "../../models/Driver.js";
import { DutySession } from "../../models/DutySession.js";
import { protect, requirePermission, orgScope } from "../../middleware/auth.js";
import { Trip } from "../../models/Trip.js";
import { Organization } from "../../models/Organization.js";
import { dateInZone } from "../../utils/time.js";
import { Maintenance } from "../../models/Maintenance.js";
import { FuelLog } from "../../models/FuelLog.js";
import { Expense } from "../../models/Expense.js";
import { TransportRequest } from "../../models/TransportRequest.js";
import { can } from "../../utils/permissions.js";
import { ah } from "../../utils/asyncHandler.js";
const r = Router();
r.use(protect);
const DOC_KEYS = [
  "insurance",
  "registration",
  "fitness",
  "permit",
  "pollution",
];
// All numbers come from real records. Trip/maintenance metrics will be added as those modules land.
r.get(
  "/",
  requirePermission("vehicles:read"),
  ah(async (req, res) => {
    const scope = { ...orgScope(req), archivedAt: null };
    const soon = new Date(Date.now() + 30 * 86400000);
    const now = new Date();
    const org = req.user.organization;
    const orgDoc = await Organization.findById(org)
      .select("timezone modules")
      .lean();
    const tz = orgDoc?.timezone ?? "UTC";
    const today = dateInZone(now, tz);
    const monthStart = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1),
    );
    const weekAhead = new Date(Date.now() + 7 * 86400000);
    const showCosts = !!(
      orgDoc?.modules?.fuelExpenses && can(req.user.role, "expenses:read")
    );
    const sumOf = async (Model, match, field) =>
      (
        await Model.aggregate([
          { $match: { organization: org, ...match } },
          { $group: { _id: null, t: { $sum: field } } },
        ])
      )[0]?.t ?? 0;

    // On duty = on a trip, or duty started from the phone.
    const onDuty = await Driver.countDocuments({
      ...scope,
      $or: [
        { status: "on_duty" },
        { _id: { $in: await DutySession.distinct("driver", { organization: org, endedAt: null }) } },
      ],
    });
    const [
      vehicleStatus,
      driverStatus,
      vehicles,
      drivers,
      tripStatus,
      pendingRequests,
      maintCounts,
      fuelTotal,
      expenseTotal,
      maintCostTotal,
      pendingExpenses,
    ] = await Promise.all([
      Vehicle.aggregate([
        { $match: scope },
        { $group: { _id: "$status", n: { $sum: 1 } } },
      ]),
      Driver.aggregate([
        { $match: scope },
        { $group: { _id: "$status", n: { $sum: 1 } } },
      ]),
      Vehicle.find({
        ...scope,
        $or: DOC_KEYS.map((k) => ({ [`documents.${k}.expiryDate`]: { $lte: soon } })),
      })
        .select("registrationNumber documents")
        .lean(),
      Driver.find({ ...scope, "licence.expiryDate": { $lte: soon } })
        .select("name licence")
        .lean(),
      Trip.aggregate([
        { $match: { ...orgScope(req), scheduledDate: today } },
        { $group: { _id: "$status", n: { $sum: 1 } } },
      ]),
      can(req.user.role, "requests:review")
        ? TransportRequest.countDocuments({
            organization: org,
            status: { $in: ["submitted", "under_review"] },
          })
        : Promise.resolve(null),
      Maintenance.aggregate([
        { $match: { organization: org } },
        {
          $facet: {
            open: [
              { $match: { status: { $in: ["reported", "scheduled", "in_progress"] } } },
              { $count: "n" },
            ],
            inWorkshop: [{ $match: { status: "in_progress" } }, { $count: "n" }],
            dueThisWeek: [
              {
                $match: {
                  status: { $in: ["reported", "scheduled"] },
                  scheduledDate: { $lte: weekAhead },
                },
              },
              { $count: "n" },
            ],
          },
        },
      ]),
      showCosts
        ? sumOf(FuelLog, { filledAt: { $gte: monthStart } }, "$totalAmount")
        : Promise.resolve(0),
      showCosts
        ? sumOf(Expense, { status: "approved", date: { $gte: monthStart } }, "$amount")
        : Promise.resolve(0),
      showCosts
        ? sumOf(Maintenance, { status: "completed", serviceDate: { $gte: monthStart } }, "$cost")
        : Promise.resolve(0),
      showCosts
        ? Expense.countDocuments({ organization: org, status: "pending" })
        : Promise.resolve(0),
    ]);
    const count = (rows, k) => rows.find((x) => x._id === k)?.n ?? 0;
    const sum = (rows) => rows.reduce((a, b) => a + b.n, 0);
    const expiries = [];
    for (const v of vehicles) {
      for (const k of DOC_KEYS) {
        const exp = v.documents?.[k]?.expiryDate;
        if (exp && exp <= soon)
          expiries.push({
            kind: "vehicle",
            label: v.registrationNumber,
            document: k,
            expiryDate: exp,
            expired: exp < now,
          });
      }
    }
    for (const d of drivers) {
      const exp = d.licence?.expiryDate;
      if (exp && exp <= soon)
        expiries.push({
          kind: "driver",
          label: d.name,
          document: "licence",
          expiryDate: exp,
          expired: exp < now,
        });
    }
    expiries.sort((a, b) => +a.expiryDate - +b.expiryDate);
    const requests =
      pendingRequests === null ? null : { pending: pendingRequests };
    const mf = maintCounts[0] ?? {};
    const maintenance = {
      open: mf.open?.[0]?.n ?? 0,
      inWorkshop: mf.inWorkshop?.[0]?.n ?? 0,
      dueThisWeek: mf.dueThisWeek?.[0]?.n ?? 0,
    };
    const costs = showCosts
      ? {
          monthStart,
          fuel: fuelTotal,
          expenses: expenseTotal,
          maintenance: maintCostTotal,
          pendingExpenses,
        }
      : null;
    res.json({
      success: true,
      data: {
        vehicles: {
          total: sum(vehicleStatus),
          available: count(vehicleStatus, "available"),
          assigned: count(vehicleStatus, "assigned"),
          onTrip: count(vehicleStatus, "on_trip"),
          maintenance: count(vehicleStatus, "maintenance"),
          outOfService: count(vehicleStatus, "out_of_service"),
        },
        drivers: {
          total: sum(driverStatus),
          onDuty,
          onLeave: count(driverStatus, "on_leave"),
        },
        trips: {
          today: sum(tripStatus),
          scheduled:
            count(tripStatus, "scheduled") +
            count(tripStatus, "assigned") +
            count(tripStatus, "ready"),
          inProgress: count(tripStatus, "in_progress"),
          delayed: count(tripStatus, "delayed"),
          completed: count(tripStatus, "completed"),
          cancelled:
            count(tripStatus, "cancelled") + count(tripStatus, "aborted"),
        },
        maintenance,
        requests,
        costs,
        expiries: expiries.slice(0, 20),
      },
    });
  }),
);
export default r;
