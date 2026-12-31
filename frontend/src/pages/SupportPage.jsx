import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { LifeBuoy, Plus } from "lucide-react";
import { AppLayout } from "@/components/layout/AppLayout";
import { PageHeader, PrimaryButton } from "@/components/common/PageHeader";
import { EmptyState } from "@/components/common/DataTable";
import { StatusBadge } from "@/components/common/StatusBadge";
import { Modal } from "@/components/common/Modal";
import { Field, inputCls } from "@/components/common/Field";
import { ContentSkeleton } from "@/components/ui/content-skeleton";
import { useToast } from "@/hooks/use-toast";
import { errMsg } from "@/lib/errors";
import { get, post } from "@/services/api";

// Same lists as backend models/SupportTicket.js
const TOPICS = ["trips", "tracking", "vehicles", "drivers", "passengers", "fees", "subscription", "whatsapp", "reports", "login", "mobile app", "other"];
const PRIORITY = ["low", "medium", "high", "critical"];
const STATUS = {
  open: { label: "Open", tone: "blue" },
  in_progress: { label: "In progress", tone: "orange" },
  resolved: { label: "Resolved", tone: "green" },
  closed: { label: "Closed", tone: "gray" },
};
const EMPTY = { subject: "", issueType: "other", priority: "medium", description: "" };
const when = (d) => new Date(d).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });

export default function SupportPage() {
  const qc = useQueryClient();
  const { toast } = useToast();
  const [form, setForm] = useState(null);
  const [openId, setOpenId] = useState(null);
  const [message, setMessage] = useState("");
  const { data = [], isLoading, error } = useQuery({ queryKey: ["support"], queryFn: async () => (await get("/support")).data });
  const ticket = data.find((t) => t._id === openId);
  const refresh = () => qc.invalidateQueries({ queryKey: ["support"] });
  const onError = (e) => toast({ title: errMsg(e), variant: "destructive" });
  const set = (p) => setForm((f) => ({ ...f, ...p }));

  const create = useMutation({
    mutationFn: () => post("/support", form),
    onSuccess: () => {
      toast({ title: "Ticket raised. We reply right here.", variant: "success" });
      setForm(null);
      refresh();
    },
    onError,
  });
  const reply = useMutation({
    mutationFn: () => post(`/support/${openId}/reply`, { message }),
    onSuccess: () => {
      setMessage("");
      refresh();
    },
    onError,
  });
  const close = useMutation({ mutationFn: () => post(`/support/${openId}/close`), onSuccess: refresh, onError });
  const select = (label, key, options) => (
    <Field label={label}>
      <select aria-label={label} className={`${inputCls} capitalize`} value={form[key]} onChange={(e) => set({ [key]: e.target.value })}>
        {options.map((o) => <option key={o}>{o}</option>)}
      </select>
    </Field>
  );

  return (
    <AppLayout>
      <PageHeader
        title="Support"
        subtitle="Stuck on something? Ask the NestTransport team."
        actions={<PrimaryButton onClick={() => setForm(EMPTY)}><Plus className="w-4 h-4" /> Raise ticket</PrimaryButton>}
      />
      {isLoading ? (
        <ContentSkeleton rows={5} />
      ) : error ? (
        <p role="alert" className="font-bold text-red-600">{errMsg(error)}</p>
      ) : !data.length ? (
        <EmptyState icon={LifeBuoy} title="No tickets yet" message="Raise a ticket and our team answers here." />
      ) : (
        <ul className="space-y-2">
          {data.map((t) => (
            <li key={t._id}>
              <button
                type="button"
                onClick={() => setOpenId(t._id)}
                className="flex w-full flex-wrap items-center justify-between gap-2 rounded-lg border-2 border-black bg-white p-3 text-left hover:bg-[#F0F6FF]"
              >
                <span className="min-w-0">
                  <span className="block truncate font-bold">{t.subject}</span>
                  <span className="text-xs text-gray-600">
                    {t.ticketNumber} · {when(t.createdAt)} · {t.replies.length} {t.replies.length === 1 ? "reply" : "replies"}
                  </span>
                </span>
                <StatusBadge meta={STATUS[t.status]} />
              </button>
            </li>
          ))}
        </ul>
      )}

      {form && (
        <Modal title="Raise a ticket" onClose={() => setForm(null)}>
          <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); create.mutate(); }}>
            <Field label="Subject">
              <input aria-label="Subject" className={inputCls} maxLength={200} required value={form.subject} onChange={(e) => set({ subject: e.target.value })} />
            </Field>
            <div className="grid gap-4 sm:grid-cols-2">
              {select("Topic", "issueType", TOPICS)}
              {select("Priority", "priority", PRIORITY)}
            </div>
            <Field label="What happened?">
              <textarea aria-label="What happened?" className={inputCls} rows={6} maxLength={2000} required value={form.description} onChange={(e) => set({ description: e.target.value })} />
            </Field>
            <PrimaryButton type="submit" disabled={create.isPending}>{create.isPending ? "Sending…" : "Send"}</PrimaryButton>
          </form>
        </Modal>
      )}

      {ticket && (
        <Modal title={ticket.subject} onClose={() => { setOpenId(null); setMessage(""); }}>
          <div className="space-y-3">
            <p className="text-xs text-gray-600">{ticket.ticketNumber} · {STATUS[ticket.status].label} · {when(ticket.createdAt)}</p>
            <p className="whitespace-pre-wrap break-words text-sm">{ticket.description}</p>
            {ticket.replies.map((r) => (
              <div key={r._id} className={`rounded-lg border-2 border-black p-3 ${r.source === "platform" ? "bg-[#F0F6FF]" : "bg-white"}`}>
                <p className="text-xs font-bold">{r.authorName || "Support"} · {when(r.createdAt)}</p>
                <p className="whitespace-pre-wrap break-words text-sm">{r.message}</p>
              </div>
            ))}
            {ticket.status === "closed" ? (
              <p className="text-sm text-gray-600">This ticket is closed.</p>
            ) : (
              <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); reply.mutate(); }}>
                <textarea aria-label="Your reply" placeholder="Write a reply…" className={inputCls} rows={3} maxLength={2000} value={message} onChange={(e) => setMessage(e.target.value)} />
                <div className="flex flex-wrap gap-2">
                  <PrimaryButton type="submit" disabled={reply.isPending || !message.trim()}>Send reply</PrimaryButton>
                  <button type="button" className="rounded-lg border-2 border-black bg-white px-4 py-2 text-sm font-bold" disabled={close.isPending} onClick={() => close.mutate()}>Close ticket</button>
                </div>
              </form>
            )}
          </div>
        </Modal>
      )}
    </AppLayout>
  );
}
