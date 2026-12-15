import mongoose from "mongoose";

const locks = new Map();

/**
 * Serializes async critical sections within the Node process by sorted resource keys
 * so concurrent Promise.all requests on the same vehicle/driver never race even on standalone Mongo.
 */
export async function withResourceLocks(keys, fn) {
  const unique = [...new Set(keys.filter(Boolean).map(String))].sort();
  if (!unique.length) return fn();
  let next = fn;
  for (let i = unique.length - 1; i >= 0; i--) {
    const key = unique[i];
    const inner = next;
    next = async () => {
      const prev = locks.get(key) ?? Promise.resolve();
      let release;
      const cur = new Promise((r) => {
        release = r;
      });
      const chained = prev.then(() => cur);
      locks.set(key, chained);
      await prev;
      try {
        return await inner();
      } finally {
        if (locks.get(key) === chained) locks.delete(key);
        release();
      }
    };
  }
  return next();
}

const isStandaloneTxnError = (err) =>
  err?.code === 20 ||
  err?.codeName === "IllegalOperation" ||
  /Transaction numbers are only allowed on a replica set/i.test(err?.message || "");

/**
 * Runs `fn(session)` inside a MongoDB transaction when connected to a replica set,
 * falling back to `fn(null)` on standalone Mongo instances (e.g. local in-memory tests).
 */
export async function withTransaction(fn) {
  let session = null;
  try {
    session = await mongoose.startSession();
    let result;
    await session.withTransaction(async () => {
      result = await fn(session);
    });
    return result;
  } catch (err) {
    if (isStandaloneTxnError(err)) {
      return fn(null);
    }
    throw err;
  } finally {
    if (session) await session.endSession().catch(() => {});
  }
}
