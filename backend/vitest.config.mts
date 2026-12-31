import os from "node:os";
import path from "node:path";
import { defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    environment: "node",
    // One MongoDB for the whole run; every test file gets its own database on it.
    globalSetup: "./src/tests/setup/global.js",
    setupFiles: "./src/tests/setup/shared-mongo.js",
    maxWorkers: 6,
    testTimeout: 60000,
    hookTimeout: 120000,
    env: {
      NODE_ENV: "test",
      UPLOAD_DIR: path.join(os.tmpdir(), "nest-transport-test-uploads"), // never the real uploads folder
      JWT_SECRET: "test-secret-test-secret",
      JWT_REFRESH_SECRET: "test-refresh-secret-test",
    },
  },
});
