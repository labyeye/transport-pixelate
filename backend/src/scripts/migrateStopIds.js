import { Route } from "../models/Route.js";
import { PassengerAssignment } from "../models/PassengerAssignment.js";
import { FeePlan } from "../models/FeePlan.js";

/**
 * BL-10 migration helper: links existing name-based PassengerAssignment and FeePlan
 * records to their canonical stop `_id` on the Route without breaking name snapshots.
 */
export async function backfillStopIds() {
  const routes = await Route.find().select("organization stops").lean();
  let updatedAssignments = 0;
  let updatedPlans = 0;

  for (const r of routes) {
    const byName = new Map(r.stops.map((s) => [s.name, s._id]));
    const asg = await PassengerAssignment.find({
      organization: r.organization,
      route: r._id,
      $or: [{ pickupStopId: null }, { dropStopId: null }],
    });
    for (const a of asg) {
      let dirty = false;
      if (!a.pickupStopId && byName.has(a.pickupStop)) {
        a.pickupStopId = byName.get(a.pickupStop);
        dirty = true;
      }
      if (!a.dropStopId && byName.has(a.dropStop)) {
        a.dropStopId = byName.get(a.dropStop);
        dirty = true;
      }
      if (dirty) {
        await a.save();
        updatedAssignments++;
      }
    }

    const plans = await FeePlan.find({
      organization: r.organization,
      route: r._id,
      kind: "stop",
      stopId: null,
    });
    for (const fp of plans) {
      if (byName.has(fp.stopName)) {
        fp.stopId = byName.get(fp.stopName);
        await fp.save();
        updatedPlans++;
      }
    }
  }
  return { updatedAssignments, updatedPlans };
}
