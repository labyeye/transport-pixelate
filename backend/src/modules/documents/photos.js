// Pictures of vehicles and people. Same private storage as documents: no public URL, content is sniffed.
import multer from "multer";
import { badRequest, notFound } from "../../utils/errors.js";
import * as storage from "./storage.js";
import { sniff } from "./sniff.js";

export const photoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024, files: 1 },
}).single("photo");

export async function savePhoto(req) {
  if (!req.file) throw badRequest("Choose a photo");
  const kind = sniff(req.file.buffer);
  if (!kind?.mime.startsWith("image/"))
    throw badRequest("Only JPEG, PNG or WebP photos are allowed");
  return {
    storageKey: await storage.put(req.user.organization, req.file.buffer),
    mimeType: kind.mime,
  };
}

export async function sendPhoto(res, photo) {
  if (!photo?.storageKey || !(await storage.exists(photo.storageKey)))
    throw notFound("Photo not found");
  res.setHeader("Content-Type", photo.mimeType);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'");
  res.setHeader("Cache-Control", "private, max-age=3600");
  storage
    .stream(photo.storageKey)
    .on("error", () => res.destroy())
    .pipe(res);
}
