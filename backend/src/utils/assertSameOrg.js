import { notFound } from "./errors.js";

/**
 * Ensures every supplied document reference belongs to `org` (and matches optional filter).
 * Throws 404 (not 403) so cross-tenant ids are indistinguishable from non-existent ones.
 *
 * @param {import("mongoose").Types.ObjectId|string} org
 * @param {Array<{ model: import("mongoose").Model, id: any, label: string, filter?: Record<string, any> }>} entries
 */
export async function assertSameOrg(org, entries) {
  for (const { model, id, label, filter = {} } of entries) {
    if (!id) continue;
    const exists = await model.exists({ _id: id, organization: org, ...filter });
    if (!exists) throw notFound(`${label} not found`);
  }
}
