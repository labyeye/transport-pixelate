import crypto from "crypto";
import { MongoMemoryServer } from "mongodb-memory-server";

MongoMemoryServer.create = async () => {
  const uri = new URL(process.env.TEST_MONGO_URI);
  uri.pathname = `/t_${crypto.randomBytes(6).toString("hex")}`;
  return { getUri: () => uri.toString(), stop: async () => {} };
};
