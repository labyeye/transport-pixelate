import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Attachments } from "@/components/common/Attachments";
import { inputCls } from "@/components/common/Field";
import { get, openFile } from "@/services/api";
import { formatDateOrDash } from "@/lib/utils";

const nice = (s) => s.replace(/_/g, " ");

/** Files kept on one vehicle or person, newest first, with an upload box per type. */
export function DocumentList({ ownerType, owner, types, canWrite }) {
  const [type, setType] = useState(types[0]);
  const [open, setOpen] = useState(false);
  const { data } = useQuery({
    queryKey: ["attachments", ownerType, owner],
    queryFn: async () => (await get("/documents", { ownerType, owner, limit: 50 })).data,
  });
  return (
    <div>
      {canWrite && (
        <div className="mb-3 flex gap-2">
          <select aria-label="Document type" className={`${inputCls} !w-auto capitalize`} value={type} onChange={(e) => setType(e.target.value)}>
            {types.map((t) => (
              <option key={t} value={t}>
                {nice(t)}
              </option>
            ))}
          </select>
          <button onClick={() => setOpen(true)} className="border-2 border-black bg-white px-3 text-xs font-bold hover:bg-[#024BAB]/10">
            Upload / remove
          </button>
        </div>
      )}
      <ul className="divide-y divide-black/10 border-2 border-black bg-white">
        {!data?.length && <li className="p-3 text-sm text-muted-foreground">No files yet.</li>}
        {data?.map((d) => (
          <li key={d._id} className="flex items-center justify-between gap-3 px-3 py-2 text-sm">
            <button className="truncate text-left font-bold text-[#024BAB] hover:underline" onClick={() => openFile(`/documents/${d._id}/file`)}>
              <span className="capitalize">{nice(d.type)}</span> · {d.file.originalName}
            </button>
            <span className="shrink-0 text-xs text-muted-foreground">
              {d.expiryDate ? `Expires ${formatDateOrDash(d.expiryDate)}` : `Added ${formatDateOrDash(d.createdAt)}`}
            </span>
          </li>
        ))}
      </ul>
      {open && (
        <Attachments ownerType={ownerType} owner={owner} docType={type} title={`Add ${nice(type)}`} canWrite onClose={() => setOpen(false)} />
      )}
    </div>
  );
}

/** Label / value grid; empty values show a dash so gaps in a profile are visible. */
export function Details({ rows }) {
  return (
    <dl className="grid gap-x-6 gap-y-3 sm:grid-cols-2 lg:grid-cols-3">
      {rows.map(([label, value]) => (
        <div key={label}>
          <dt className="text-xs font-semibold text-muted-foreground">{label}</dt>
          <dd className="break-words text-sm font-bold">{value || value === 0 ? value : "—"}</dd>
        </div>
      ))}
    </dl>
  );
}
export const Panel = ({ title, action, children }) => (
  <section className="rounded-lg border-2 border-black bg-white p-4">
    <div className="mb-3 flex items-center justify-between gap-2">
      <h3 className="font-bold">{title}</h3>
      {action}
    </div>
    {children}
  </section>
);
export const Tabs = ({ tabs, value, onChange }) => (
  <div className="my-4 flex flex-wrap gap-2" role="tablist">
    {tabs.map(([k, l]) => (
      <button
        key={k}
        role="tab"
        aria-selected={value === k}
        onClick={() => onChange(k)}
        className={`border-2 border-black px-4 py-1.5 text-sm font-bold ${value === k ? "bg-[#024BAB] text-white" : "bg-white"}`}
      >
        {l}
      </button>
    ))}
  </div>
);
