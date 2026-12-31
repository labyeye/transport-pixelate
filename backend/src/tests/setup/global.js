import { MongoMemoryServer } from "mongodb-memory-server";

export default async function () {
  const m = await MongoMemoryServer.create({
    instance: { launchTimeout: 90_000, args: ["--setParameter", "diagnosticDataCollectionEnabled=false"] },
  });
  process.env.TEST_MONGO_URI = m.getUri();
  return () => m.stop();
}
