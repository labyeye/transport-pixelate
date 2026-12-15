import { HttpError } from "../utils/errors.js";
export const errorHandler = (err, req, res, _next) => {
  if (err instanceof HttpError) {
    return res
      .status(err.status)
      .json({ success: false, message: err.message, errors: err.details });
  }
  if (err?.name === "MulterError") {
    const tooBig = err.code === "LIMIT_FILE_SIZE";
    return res.status(tooBig ? 413 : 400).json({
      success: false,
      message: tooBig ? "File is too large (max 10 MB)" : "Upload failed",
    });
  }
  // Mongo duplicate key
  if (err?.code === 11000) {
    return res.status(409).json({
      success: false,
      message: "A record with these details already exists",
    });
  }
  if (err?.name === "CastError") {
    return res
      .status(400)
      .json({ success: false, message: "Invalid identifier" });
  }
  if (err?.name === "ValidationError") {
    return res.status(400).json({
      success: false,
      message: "Validation failed",
      errors: Object.values(err.errors).map((e) => ({
        path: e.path,
        message: e.message,
      })),
    });
  }
  console.error("[unhandled]", {
    requestId: req?.id ?? null,
    method: req?.method,
    path: req?.originalUrl,
    user: req?.user?._id ? String(req.user._id) : null,
    org: req?.user?.organization ? String(req.user.organization) : null,
    message: err?.message,
    stack: err?.stack,
  });
  res.status(500).json({
    success: false,
    message: "Something went wrong",
    requestId: req?.id ?? undefined,
  });
};
