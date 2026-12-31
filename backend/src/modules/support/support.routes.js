import { Router } from "express";
import { z } from "zod";
import { SupportTicket, TICKET_STATUSES, TICKET_TOPICS } from "../../models/SupportTicket.js";
import { Organization } from "../../models/Organization.js";
import { Notification } from "../../models/Notification.js";
import { protect, orgScope } from "../../middleware/auth.js";
import { validate } from "../../middleware/validate.js";
import { ah } from "../../utils/asyncHandler.js";
import { can } from "../../utils/permissions.js";
import { conflict, notFound } from "../../utils/errors.js";

// Whoever manages the settings follows every ticket of the organization; everyone else only their own.
const scope = (req) => ({ ...orgScope(req), ...(!can(req.user.role, "settings:write") && { submittedBy: req.user._id }) });

/** Copies a ticket, and later replies, to the agency dashboard. Best effort: never blocks or fails the request. */
async function push(t, user, reply) {
  const url = process.env.FINAL_PIXELATE_URL, key = process.env.NESTTRANSPORT_SECRET;
  if (!url || !key) return;
  try {
    const org = await Organization.findById(t.organization).select("name").lean();
    const res = await fetch(`${url.replace(/\/$/, "")}/api/product-support/transport`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": key },
      body: JSON.stringify({
        ticketId: String(t._id), ticketNumber: t.ticketNumber, companyName: org?.name, submittedBy: user.email, subject: t.subject,
        issueType: t.issueType, priority: t.priority, description: t.description, status: t.status, createdAt: t.createdAt, ...(reply && { reply }),
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) console.warn("[support] push failed", res.status);
  } catch (e) {
    console.warn("[support] push errored", e.message);
  }
}

const message = z.string().trim().min(1).max(2000);
const r = Router();
r.use(protect);

r.get("/", ah(async (req, res) => {
  const data = await SupportTicket.find(scope(req)).sort({ createdAt: -1 }).limit(200).lean();
  res.json({ success: true, data });
}));
r.post(
  "/",
  validate(z.object({
    subject: z.string().trim().min(1).max(200),
    issueType: z.enum(TICKET_TOPICS).default("other"),
    priority: z.enum(["low", "medium", "high", "critical"]).default("medium"),
    description: message,
  })),
  ah(async (req, res) => {
    const t = await SupportTicket.create({ ...req.body, ...orgScope(req), submittedBy: req.user._id });
    res.status(201).json({ success: true, data: t });
    push(t, req.user);
  }),
);
r.post("/:id/reply", validate(z.object({ message })), ah(async (req, res) => {
  const t = await SupportTicket.findOne({ _id: req.params.id, ...scope(req) });
  if (!t) throw notFound("Ticket not found");
  if (t.status === "closed") throw conflict("This ticket is closed. Raise a new one if you still need help.");
  t.replies.push({ user: req.user._id, authorName: req.user.name, message: req.body.message });
  if (t.status === "resolved") t.status = "in_progress"; // a reply after "resolved" means it isn't
  await t.save();
  res.json({ success: true, data: t });
  push(t, req.user, { message: req.body.message, senderName: req.user.name });
}));
r.post("/:id/close", ah(async (req, res) => {
  const t = await SupportTicket.findOneAndUpdate({ _id: req.params.id, ...scope(req) }, { status: "closed" }, { new: true });
  if (!t) throw notFound("Ticket not found");
  res.json({ success: true, data: t });
  push(t, req.user);
}));

const answer = z.object({ status: z.enum(["new", ...TICKET_STATUSES]).optional(), message: z.string().trim().min(1).max(4000).optional(), senderName: z.string().trim().max(80).optional() });
// { status?, message?, senderName? } from the agency dashboard. The x-api-key check sits on the mount (crm/index.js).
export const supportWebhook = [
  validate(answer),
  ah(async (req, res) => {
    const t = /^[a-f\d]{24}$/i.test(req.params.id) && (await SupportTicket.findById(req.params.id));
    if (!t) throw notFound("Ticket not found");
    const { status, message: text, senderName } = req.body;
    if (status) t.status = status === "new" ? "open" : status;
    if (text) {
      t.replies.push({ authorName: senderName || "Pixelate Nest Support", source: "platform", message: text });
      if (t.status === "open") t.status = "in_progress";
    }
    await t.save();
    await Notification.create({
      organization: t.organization, user: t.submittedBy, event: "support_reply", link: "/support",
      title: text ? "Support replied to your ticket" : `Ticket ${t.status.replace("_", " ")}`, body: `${t.ticketNumber}: ${t.subject}`,
    }).catch((e) => console.error("[support] notification:", e.message));
    res.json({ success: true, data: { status: t.status } });
  }),
];

export default r;
