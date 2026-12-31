import express from "express";
import crypto from "crypto";
import mongoose from "mongoose";
import helmet from "helmet";
import cors from "cors";
import morgan from "morgan";
import rateLimit from "express-rate-limit";
import authRoutes from "./modules/auth/auth.routes.js";
import vehicleRoutes from "./modules/vehicles/vehicles.routes.js";
import driverRoutes from "./modules/drivers/drivers.routes.js";
import routeRoutes from "./modules/routes/routes.routes.js";
import tripRoutes from "./modules/trips/trips.routes.js";
import scheduleRoutes from "./modules/trips/schedules.routes.js";
import eventRoutes from "./modules/events/events.routes.js";
import passengerRoutes from "./modules/passengers/passengers.routes.js";
import trackingRoutes from "./modules/tracking/tracking.routes.js";
import maintenanceRoutes from "./modules/maintenance/maintenance.routes.js";
import fuelRoutes from "./modules/finance/fuel.routes.js";
import expenseRoutes from "./modules/finance/expenses.routes.js";
import documentRoutes from "./modules/documents/documents.routes.js";
import notificationRoutes from "./modules/notifications/notifications.routes.js";
import requestRoutes from "./modules/requests/requests.routes.js";
import reportRoutes from "./modules/reports/reports.routes.js";
import userRoutes from "./modules/users/users.routes.js";
import settingsRoutes from "./modules/settings/settings.routes.js";
import billingRoutes from "./modules/billing/billing.routes.js";
import driverRoutes2 from "./modules/driver/driver.routes.js";
import dashboardRoutes from "./modules/dashboard/dashboard.routes.js";
import subscriptionRoutes from "./modules/saas/subscription.routes.js";
import alertRoutes from "./modules/alerts/alerts.routes.js";
import creditsRoutes from "./modules/credits/credits.routes.js";
import consignmentRoutes from "./modules/consignments/consignments.routes.js";
import platformRoutes from "./modules/saas/platform.routes.js";
import supportRoutes from "./modules/support/support.routes.js";
import nestoRoutes from "./modules/nesto/nesto.routes.js";
import { mountCrm } from "./crm/index.js";
import { errorHandler } from "./middleware/errorHandler.js";
export function createApp(allowedOrigins) {
  const app = express();
  app.set("trust proxy", Number(process.env.TRUST_PROXY_HOPS ?? 1));
  app.use((req, res, next) => {
    req.id = req.headers["x-request-id"] || crypto.randomUUID();
    res.setHeader("X-Request-Id", req.id);
    next();
  });
  app.use(helmet());
  app.use(cors({ origin: allowedOrigins, credentials: true }));
  // Webhook signatures are computed over the exact bytes received, so this path must not be JSON-parsed first.
  app.use(
    "/api/v1/billing/razorpay/webhook",
    express.raw({ type: "*/*", limit: "100kb" }),
  );
  app.use(express.json({ limit: "1mb" }));
  if (process.env.NODE_ENV !== "test") app.use(morgan("tiny"));
  app.use(
    "/api/v1",
    rateLimit({
      windowMs: 60_000,
      limit: process.env.NODE_ENV === "test" ? 10_000 : 300,
      skip: (req) =>
        req.originalUrl.startsWith("/api/v1/tracking/ingest") ||
        req.originalUrl.startsWith("/api/v1/billing/razorpay/webhook"),
      keyGenerator: (req) => {
        const auth = req.headers.authorization;
        if (auth?.startsWith("Bearer ")) {
          const payload = auth.slice(7).split(".")[1];
          if (payload) {
            try {
              const claims = JSON.parse(
                Buffer.from(payload, "base64url").toString("utf8"),
              );
              const uid = claims?.id ?? claims?.uid; // uid: location token
              if (uid) return `u:${uid}`;
            } catch {
              /* fall through to IP */
            }
          }
        }
        return req.ip;
      },
      validate: { keyGeneratorIpFallback: false },
    }),
  );
  mountCrm(app); // usage telemetry + the agency dashboard's API; outside /api/v1 on purpose
  // Readiness: 503 when the database isn't connected, so load balancers stop sending traffic.
  app.get("/api/v1/health", (_req, res) => {
    const up = mongoose.connection.readyState === 1;
    res.status(up ? 200 : 503).json({
      success: up,
      db: up ? "up" : "down",
      uptimeSeconds: Math.round(process.uptime()),
    });
  });
  app.use("/api/v1/auth", authRoutes);
  app.use("/api/v1/vehicles", vehicleRoutes);
  app.use("/api/v1/drivers", driverRoutes);
  app.use("/api/v1/routes", routeRoutes);
  app.use("/api/v1/trips", tripRoutes);
  app.use("/api/v1/trips", eventRoutes);
  app.use("/api/v1/passengers", passengerRoutes);
  app.use("/api/v1/trip-schedules", scheduleRoutes);
  app.use("/api/v1/tracking", trackingRoutes);
  app.use("/api/v1/maintenance", maintenanceRoutes);
  app.use("/api/v1/fuel", fuelRoutes);
  app.use("/api/v1/expenses", expenseRoutes);
  app.use("/api/v1/documents", documentRoutes);
  app.use("/api/v1/notifications", notificationRoutes);
  app.use("/api/v1/requests", requestRoutes);
  app.use("/api/v1/reports", reportRoutes);
  app.use("/api/v1/users", userRoutes);
  app.use("/api/v1/settings", settingsRoutes);
  app.use("/api/v1/billing", billingRoutes);
  app.use("/api/v1/subscription", subscriptionRoutes);
  app.use("/api/v1/alerts", alertRoutes);
  app.use("/api/v1/credits", creditsRoutes);
  app.use("/api/v1/driver", driverRoutes2);
  app.use("/api/v1/dashboard", dashboardRoutes);
  app.use("/api/v1/consignments", consignmentRoutes);
  app.use("/api/v1/support", supportRoutes);
  app.use("/api/v1/platform", platformRoutes);
  app.use("/api/nesto", nestoRoutes); // read-only data for the Nesto assistant; off until NESTO_URL is set
  app.use((_req, res) =>
    res.status(404).json({ success: false, message: "Not found" }),
  );
  app.use(errorHandler);
  return app;
}
