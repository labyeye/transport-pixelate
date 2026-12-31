import crypto from "crypto";
import { User } from "../../models/User.js";
import { NestoGrant } from "../../models/NestoGrant.js";
import { protect } from "../../middleware/auth.js";
import { ah } from "../../utils/asyncHandler.js";
import { badRequest, notFound, unauthorized } from "../../utils/errors.js";

// Lets a signed-in person connect Nesto (AI assistant) with one Allow click. Nesto never sees their password.
// Same steps as in NestHR and NestLeads (backend/utils/nestoConnect.js there).
// The token is random text, not a JWT, so `protect` rejects it: it opens nothing except /api/nesto.
const CODE_MS = 60 * 1000;
const TOKEN_MS = 30 * 24 * 3600 * 1000;
const RANDOM = /^[A-Za-z0-9_-]{43}$/; // 32 bytes, base64url
const hash = (v) => crypto.createHash("sha256").update(v).digest("base64url");
const random = () => crypto.randomBytes(32).toString("base64url");
const nestoUrl = () => (process.env.NESTO_URL || "").trim().replace(/\/+$/, "");
const loadUser = (id) => User.findById(id).select("+password");

// accountOf(user) returns { name, role, company } or throws when this person may not connect.
export function mount(router, accountOf) {
  // Off until NESTO_URL is set on the server.
  router.use((_req, _res, next) => next(nestoUrl() ? undefined : notFound()));

  router.post(
    "/authorize",
    protect,
    ah(async (req, res) => {
      const { challenge, state } = req.body || {};
      if (!RANDOM.test(String(challenge)) || !RANDOM.test(String(state)))
        throw badRequest("This link is not valid. Start again from Nesto.");
      await accountOf(req.user);
      const code = random();
      await NestoGrant.create({
        user: req.user._id,
        passwordTag: hash((await loadUser(req.user._id)).password),
        codeHash: hash(code),
        challenge,
        expiresAt: new Date(Date.now() + CODE_MS),
      });
      // Always our own Nesto address, never one from the request. After "#", so it stays out of server logs.
      res.json({
        success: true,
        data: { redirect: `${nestoUrl()}/connect/callback#code=${code}&state=${state}` },
      });
    }),
  );

  router.post(
    "/token",
    ah(async (req, res) => {
      const { code, verifier } = req.body || {};
      const bad = "This link has expired. Connect again from Nesto.";
      if (!RANDOM.test(String(code)) || !RANDOM.test(String(verifier))) throw badRequest(bad);
      // Deleted first, so a code works once even when two requests race or the verifier is wrong.
      const grant = await NestoGrant.findOneAndDelete({ codeHash: hash(code) });
      if (!grant || grant.expiresAt < new Date() || grant.challenge !== hash(verifier)) throw badRequest(bad);
      const token = random();
      const expiresAt = new Date(Date.now() + TOKEN_MS);
      await NestoGrant.create({ user: grant.user, passwordTag: grant.passwordTag, tokenHash: hash(token), expiresAt });
      res.json({ success: true, data: { token, expiresAt } });
    }),
  );

  // Everything below needs a connection token. The person is loaded again each time, so a changed role,
  // a disabled login or an ended plan counts at once.
  router.use(
    ah(async (req, _res, next) => {
      const token = (req.headers.authorization || "").replace(/^Bearer /, "");
      const grant =
        RANDOM.test(token) &&
        (await NestoGrant.findOne({ tokenHash: hash(token), expiresAt: { $gt: new Date() } }).lean());
      const user = grant && (await loadUser(grant.user));
      if (!user || user.status !== "active" || hash(user.password) !== grant.passwordTag)
        throw unauthorized("Not connected");
      req.user = user;
      req.nestoGrant = grant._id;
      next();
    }),
  );

  // Works for a person who may no longer read, so it comes before the check below.
  router.post(
    "/disconnect",
    ah(async (req, res) => {
      await NestoGrant.deleteOne({ _id: req.nestoGrant });
      res.json({ success: true });
    }),
  );

  router.use(
    ah(async (req, _res, next) => {
      req.account = await accountOf(req.user);
      next();
    }),
  );
  router.get("/me", (req, res) => res.json({ success: true, data: req.account }));
}
