// Everything the Pixelate Nest agency dashboard reads or controls here: usage, reports, accounts, bills, offers.
// crm/shared holds the same files as the other Nest products' backends (CommonJS), so fixes can be copied across.
// Guarded by the x-api-key header = NESTTRANSPORT_SECRET; with that variable unset every CRM route answers 401.
import { createRequire } from "module";
import * as cfg from "./reportConfig.js";
import * as adapter from "./accountAdapter.js";
import offers from "./offers.routes.js";
import { supportWebhook } from "../modules/support/support.routes.js";

const require = createRequire(import.meta.url);
const reports = require("./shared/crmReports.js")(cfg);
const tele = require("./shared/telemetry.js")("NESTTRANSPORT_SECRET", reports.activity);
const insights = require("./shared/usageInsights.js")(cfg);
const billing = require("./shared/crmBilling.js")(cfg, tele.guard);
const accounts = require("./shared/crmAccounts.js")("NESTTRANSPORT_SECRET", adapter);

export function mountCrm(app) {
  app.use(tele.middleware); // counts every /api request
  app.use("/api/telemetry", tele.ingest);
  app.use("/api/crm/metrics", tele.metrics);
  app.use("/api/crm/adoption", tele.guard, reports.router);
  app.use("/api/crm/insights", tele.guard, insights);
  app.use("/api/crm/accounts", accounts);
  app.use("/api/crm/offers", tele.guard, offers);
  app.use("/api/crm", billing);
  app.post("/api/support/webhook/:id", tele.guard, supportWebhook);
}
