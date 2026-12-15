import http from "http";
import mongoose from "mongoose";
import { loadEnv } from "./config/env.js";
import { createApp } from "./app.js";
import { startNotificationJobs } from "./modules/notifications/jobs.js";
import { attachRealtime } from "./realtime.js";
import { Organization } from "./models/Organization.js";
import { purgeOldPings } from "./modules/tracking/tracking.service.js";

process.on("unhandledRejection", (reason) => {
  console.error("[unhandledRejection]", reason);
});
process.on("uncaughtException", (err) => {
  console.error("[uncaughtException]", err);
  process.exit(1);
});

async function main() {
  const env = loadEnv();
  await mongoose.connect(env.mongoUri);
  const server = http.createServer(createApp(env.allowedOrigins));
  const stopJobs = startNotificationJobs();
  const io = attachRealtime(server, env.allowedOrigins);
  // Enforce each organization's GPS retention window once an hour.
  const purgeTimer = setInterval(
    () =>
      purgeOldPings(Organization).catch((e) =>
        console.error("[purge]", e.message),
      ),
    3600_000,
  ).unref();

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[shutdown] Received ${signal}, draining connections...`);
    const forceTimer = setTimeout(() => {
      console.error("[shutdown] Force exit after timeout");
      process.exit(1);
    }, 10_000).unref();
    clearInterval(purgeTimer);
    if (typeof stopJobs === "function") stopJobs();
    if (io?.close) await new Promise((resolve) => io.close(() => resolve()));
    await new Promise((resolve) => server.close(() => resolve()));
    await mongoose.disconnect().catch(() => {});
    clearTimeout(forceTimer);
    process.exit(0);
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  server.listen(env.port, () =>
    console.log(`Nest Transport API on :${env.port}`),
  );
}
main().catch((e) => {
  console.error("[FATAL]", e.message);
  process.exit(1);
});
