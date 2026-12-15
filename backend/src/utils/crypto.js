import crypto from "crypto";

const PREFIX = "enc:v1:";

function deriveKey() {
  const raw =
    process.env.TOTP_ENCRYPTION_KEY ||
    process.env.JWT_SECRET ||
    "nest-transport-fallback-dev-key";
  return crypto.createHash("sha256").update(raw).digest();
}

/** Encrypts a sensitive secret at rest with AES-256-GCM (SEC-09). */
export function encryptSecret(plaintext) {
  if (!plaintext) return plaintext;
  if (String(plaintext).startsWith(PREFIX)) return plaintext;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", deriveKey(), iv);
  const encrypted = Buffer.concat([
    cipher.update(String(plaintext), "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return `${PREFIX}${iv.toString("base64url")}.${tag.toString("base64url")}.${encrypted.toString("base64url")}`;
}

/** Decrypts an AES-256-GCM secret, tolerating legacy plaintext values during migration. */
export function decryptSecret(stored) {
  if (!stored) return stored;
  const s = String(stored);
  if (!s.startsWith(PREFIX)) return s;
  const [ivB64, tagB64, dataB64] = s.slice(PREFIX.length).split(".");
  if (!ivB64 || !tagB64 || !dataB64) throw new Error("Malformed encrypted secret");
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    deriveKey(),
    Buffer.from(ivB64, "base64url"),
  );
  decipher.setAuthTag(Buffer.from(tagB64, "base64url"));
  return (
    decipher.update(Buffer.from(dataB64, "base64url"), undefined, "utf8") +
    decipher.final("utf8")
  );
}
