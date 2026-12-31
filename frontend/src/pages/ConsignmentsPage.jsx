import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Download, ExternalLink, Package, Plus, Printer, Trash2 } from "lucide-react";
import { AppLayout } from "@/components/layout/AppLayout";
import { PageHeader, PrimaryButton, SecondaryButton } from "@/components/common/PageHeader";
import { FilterSelect, SearchInput } from "@/components/common/SearchInput";
import { DataTable, EmptyState } from "@/components/common/DataTable";
import { AsyncSelect } from "@/components/common/AsyncSelect";
import { AuthImage } from "@/components/common/AuthImage";
import { Details } from "@/components/common/DocumentList";
import { Field, inputCls } from "@/components/common/Field";
import { Modal } from "@/components/common/Modal";
import { StatusBadge } from "@/components/common/StatusBadge";
import { useAuth } from "@/contexts/AuthContext";
import { useToast } from "@/hooks/use-toast";
import { downloadFile, get, post, put, upload } from "@/services/api";
import { errMsg } from "@/lib/errors";
import { DOC_TYPES, PORTAL, STATES, SUPPLY_TYPES, UNITS } from "@/lib/gst";
import { lorryReceiptHTML } from "@/lib/lorryReceipt";
import { openPrintWindow } from "@/lib/printWindow";
import { formatCurrency, formatDateOrDash } from "@/lib/utils";

const STATUS = {
  booked: { label: "Booked", tone: "blue" },
  in_transit: { label: "In transit", tone: "orange" },
  delivered: { label: "Delivered", tone: "green" },
  cancelled: { label: "Cancelled", tone: "gray" },
};
const EWAY = {
  valid: { label: "Valid", tone: "green" },
  expiring: { label: "Expires in 24 h", tone: "yellow" },
  expired: { label: "Expired", tone: "red" },
  missing: { label: "Needed", tone: "red" },
  closed: { label: "Closed", tone: "gray" },
};
const TERMS = { to_be_billed: "To be billed", to_pay: "To pay (at delivery)", paid: "Paid" };
const EVENT = {
  booked: "Booked", updated: "Details changed", dispatched: "Dispatched", delivered: "Delivered", cancelled: "Cancelled",
  eway_added: "E-way bill added", eway_extended: "E-way bill extended", eway_vehicle: "Vehicle changed on e-way bill", eway_cancelled: "E-way bill cancelled",
};
const day = (d) => (d ? new Date(d).toLocaleDateString("en-CA") : "");
const stamp = (d) => (d ? new Date(d).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" }) : "—");
const num = (v) => (v === "" || v == null ? null : Number(v));
const issuesOf = (e) => e?.errors?.problems;
const ErrorBox = ({ error }) =>
  error ? (
    <div role="alert" className="border-2 border-[#EF4444] bg-red-50 p-2.5 text-sm font-semibold text-red-700">
      {issuesOf(error) ? (
        <ul className="list-disc pl-4">
          {issuesOf(error).flatMap((p) => p.issues.map((i) => <li key={p.lrNumber + i}>{p.lrNumber}: {i}</li>))}
        </ul>
      ) : (
        errMsg(error)
      )}
    </div>
  ) : null;
const Options = ({ list }) =>
  list.map(([k, l]) => (
    <option key={k} value={k}>
      {l}
    </option>
  ));

const blankParty = { name: "", gstin: "", phone: "", address: "", place: "", pincode: "", stateCode: "" };
const blankItem = { name: "", hsn: "", quantity: "", unit: "NOS", taxableAmount: "", gstRate: "18", cessRate: "" };
const fill = (blank, v) => Object.fromEntries(Object.keys(blank).map((k) => [k, v?.[k] ?? blank[k]]));

function Party({ title, value, onChange }) {
  const set = (k) => (e) => {
    const next = { ...value, [k]: e.target.value };
    if (k === "gstin") {
      next.gstin = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, "");
      const code = Number(next.gstin.slice(0, 2)); // a GSTIN starts with its state code
      if (next.gstin.length === 15 && STATES.some(([c]) => c === code)) next.stateCode = code;
    }
    onChange(next);
  };
  const box = (k, label, extra = {}) => (
    <Field label={label} required={extra.required}>
      <input className={inputCls} value={value[k]} onChange={set(k)} {...extra} />
    </Field>
  );
  return (
    <fieldset className="border-2 border-black p-3">
      <legend className="px-1 text-sm font-bold">{title}</legend>
      <div className="grid gap-3 sm:grid-cols-2">
        {box("name", "Name", { required: true, minLength: 2, maxLength: 100 })}
        {box("gstin", "GSTIN (blank = unregistered)", { maxLength: 15 })}
        <div className="sm:col-span-2">{box("address", "Address", { maxLength: 240 })}</div>
        {box("place", "City / town", { maxLength: 50 })}
        {box("pincode", "PIN code", { inputMode: "numeric", pattern: "[1-9][0-9]{5}", maxLength: 6, title: "6 digits" })}
        <Field label="State">
          <select className={inputCls} value={value.stateCode} onChange={set("stateCode")}>
            <option value="">—</option>
            <Options list={STATES} />
          </select>
        </Field>
        {box("phone", "Phone", { maxLength: 20 })}
      </div>
    </fieldset>
  );
}

function ConsignmentForm({ item: c, onClose, onSaved }) {
  const [f, setF] = useState(() => ({
    date: day(c?.date ?? new Date()),
    consignor: fill(blankParty, c?.consignor),
    consignee: fill(blankParty, c?.consignee),
    items: c?.items?.length ? c.items.map((i) => fill(blankItem, i)) : [blankItem],
    otherCharges: c?.otherCharges || "",
    packages: c?.packages ?? "",
    weightKg: c?.weightKg ?? "",
    distanceKm: c?.distanceKm ?? "",
    overDimensional: !!c?.overDimensional,
    invoice: { ...fill({ type: "INV", number: "", supplyType: "O", subSupplyType: 1, subSupplyDesc: "" }, c?.invoice), date: day(c?.invoice?.date) },
    vehicle: c?.vehicle?._id ?? "",
    driver: c?.driver?._id ?? "",
    freight: { amount: c?.freight?.amount || "", advance: c?.freight?.advance || "", terms: c?.freight?.terms ?? "to_be_billed" },
    notes: c?.notes ?? "",
  }));
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const sub = (group, k) => (e) => setF({ ...f, [group]: { ...f[group], [k]: e.target.value } });
  const setItem = (n, k) => (e) =>
    setF({ ...f, items: f.items.map((i, x) => (x === n ? { ...i, [k]: e.target.value } : i)) });
  const save = useMutation({
    mutationFn: () => {
      const party = (p) => ({ ...p, stateCode: num(p.stateCode) });
      const body = {
        ...f,
        consignor: party(f.consignor),
        consignee: party(f.consignee),
        items: f.items.map((i) => ({
          ...i,
          quantity: num(i.quantity),
          taxableAmount: Number(i.taxableAmount),
          gstRate: Number(i.gstRate),
          cessRate: Number(i.cessRate),
        })),
        otherCharges: Number(f.otherCharges),
        packages: num(f.packages),
        weightKg: num(f.weightKg),
        distanceKm: num(f.distanceKm),
        invoice: { ...f.invoice, date: f.invoice.date || null, subSupplyType: Number(f.invoice.subSupplyType) },
        vehicle: f.vehicle || null,
        driver: f.driver || null,
        freight: { ...f.freight, amount: Number(f.freight.amount), advance: Number(f.freight.advance) },
      };
      return c ? put(`/consignments/${c._id}`, body) : post("/consignments", body);
    },
    onSuccess: (r) => onSaved(r.data),
  });
  const number = { type: "number", min: 0, step: "any" };
  return (
    <Modal title={c ? `Edit ${c.lrNumber}` : "Book goods"} wide onClose={onClose}>
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate();
        }}
      >
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Date" required>
            <input type="date" required className={inputCls} value={f.date} onChange={set("date")} />
          </Field>
          <Field label="Vehicle">
            <AsyncSelect
              value={f.vehicle}
              initialLabel={c?.vehicle?.registrationNumber}
              endpoint="/vehicles"
              getLabel={(v) => v.registrationNumber}
              onChange={(v) => setF({ ...f, vehicle: v ?? "" })}
              placeholder="Assign later"
            />
          </Field>
          <Field label="Driver">
            <AsyncSelect
              value={f.driver}
              initialLabel={c?.driver?.name}
              endpoint="/drivers"
              params={{ staffRole: "driver" }}
              getLabel={(d) => d.name}
              getSublabel={(d) => d.phone}
              onChange={(v) => setF({ ...f, driver: v ?? "" })}
              placeholder="Assign later"
            />
          </Field>
        </div>
        <Party title="From (consignor)" value={f.consignor} onChange={(consignor) => setF({ ...f, consignor })} />
        <Party title="To (consignee)" value={f.consignee} onChange={(consignee) => setF({ ...f, consignee })} />
        <fieldset className="border-2 border-black p-3">
          <legend className="px-1 text-sm font-bold">Goods</legend>
          {f.items.map((i, n) => (
            <div key={n} className="mb-3 grid grid-cols-2 items-end gap-2 border-b border-black/10 pb-3 sm:grid-cols-4">
              <div className="col-span-2">
                <Field label="Goods" required>
                  <input required maxLength={100} className={inputCls} value={i.name} onChange={setItem(n, "name")} />
                </Field>
              </div>
              <Field label="HSN">
                <input inputMode="numeric" maxLength={8} className={inputCls} value={i.hsn} onChange={setItem(n, "hsn")} />
              </Field>
              <Field label="Quantity">
                <input {...number} className={inputCls} value={i.quantity} onChange={setItem(n, "quantity")} />
              </Field>
              <Field label="Unit">
                <select className={inputCls} value={i.unit} onChange={setItem(n, "unit")}>
                  <Options list={UNITS} />
                </select>
              </Field>
              <Field label="Value ₹">
                <input {...number} className={inputCls} value={i.taxableAmount} onChange={setItem(n, "taxableAmount")} />
              </Field>
              <Field label="GST %">
                <input {...number} max={100} className={inputCls} value={i.gstRate} onChange={setItem(n, "gstRate")} />
              </Field>
              <div className="flex items-end gap-1">
                <Field label="Cess %">
                  <input {...number} className={inputCls} value={i.cessRate} onChange={setItem(n, "cessRate")} />
                </Field>
                {f.items.length > 1 && (
                  <button type="button" aria-label={`Remove item ${n + 1}`} className="p-2" onClick={() => setF({ ...f, items: f.items.filter((_, x) => x !== n) })}>
                    <Trash2 className="h-4 w-4 text-red-600" />
                  </button>
                )}
              </div>
            </div>
          ))}
          <button type="button" className="text-sm font-bold text-[#024BAB]" onClick={() => setF({ ...f, items: [...f.items, blankItem] })}>
            + Add another item
          </button>
          <div className="mt-3 grid gap-3 sm:grid-cols-4">
            <Field label="Packages">
              <input {...number} step={1} className={inputCls} value={f.packages} onChange={set("packages")} />
            </Field>
            <Field label="Weight (kg)">
              <input {...number} className={inputCls} value={f.weightKg} onChange={set("weightKg")} />
            </Field>
            <Field label="Distance (km)">
              <input {...number} max={4000} className={inputCls} value={f.distanceKm} onChange={set("distanceKm")} />
            </Field>
            <Field label="Other charges ₹">
              <input {...number} className={inputCls} value={f.otherCharges} onChange={set("otherCharges")} />
            </Field>
          </div>
          <label className="mt-3 flex items-center gap-2 text-sm font-semibold">
            <input type="checkbox" checked={f.overDimensional} onChange={(e) => setF({ ...f, overDimensional: e.target.checked })} />
            Over-dimensional cargo
          </label>
        </fieldset>
        <fieldset className="border-2 border-black p-3">
          <legend className="px-1 text-sm font-bold">Invoice (used for the e-way bill)</legend>
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="Document">
              <select className={inputCls} value={f.invoice.type} onChange={sub("invoice", "type")}>
                <Options list={DOC_TYPES} />
              </select>
            </Field>
            <Field label="Number">
              <input maxLength={16} pattern="[\w\-\/.]*" title="Letters, digits, - / and ." className={inputCls} value={f.invoice.number} onChange={sub("invoice", "number")} />
            </Field>
            <Field label="Document date">
              <input type="date" className={inputCls} value={f.invoice.date} onChange={sub("invoice", "date")} />
            </Field>
            <Field label="Direction">
              <select className={inputCls} value={f.invoice.supplyType} onChange={sub("invoice", "supplyType")}>
                <option value="O">Outward</option>
                <option value="I">Inward</option>
              </select>
            </Field>
            <Field label="Reason">
              <select className={inputCls} value={f.invoice.subSupplyType} onChange={sub("invoice", "subSupplyType")}>
                <Options list={SUPPLY_TYPES} />
              </select>
            </Field>
            {Number(f.invoice.subSupplyType) === 8 && (
              <Field label="Describe">
                <input maxLength={100} className={inputCls} value={f.invoice.subSupplyDesc} onChange={sub("invoice", "subSupplyDesc")} />
              </Field>
            )}
          </div>
        </fieldset>
        <fieldset className="border-2 border-black p-3">
          <legend className="px-1 text-sm font-bold">Freight</legend>
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="Freight ₹">
              <input {...number} className={inputCls} value={f.freight.amount} onChange={sub("freight", "amount")} />
            </Field>
            <Field label="Advance ₹">
              <input {...number} className={inputCls} value={f.freight.advance} onChange={sub("freight", "advance")} />
            </Field>
            <Field label="Payment">
              <select className={inputCls} value={f.freight.terms} onChange={sub("freight", "terms")}>
                <Options list={Object.entries(TERMS)} />
              </select>
            </Field>
          </div>
        </fieldset>
        <Field label="Notes">
          <textarea rows={2} maxLength={1000} className={inputCls} value={f.notes} onChange={set("notes")} />
        </Field>
        <ErrorBox error={save.error} />
        <div className="flex justify-end gap-2">
          <SecondaryButton type="button" onClick={onClose}>
            Cancel
          </SecondaryButton>
          <PrimaryButton disabled={save.isPending}>{save.isPending ? "Saving…" : "Save"}</PrimaryButton>
        </div>
      </form>
    </Modal>
  );
}

// Small one-purpose forms opened from the detail view. `fields` are [name, label, input props].
const REASON = ["reason", "Reason", { required: true, minLength: 3, maxLength: 200 }];
const PART_B_REASONS = [[1, "Vehicle breakdown"], [2, "Transshipment"], [3, "Others"], [4, "First time"]];
const actions = (c) => ({
  dispatch: {
    title: "Dispatch without an e-way bill?",
    hint: "The invoice value is above ₹50,000. Add the e-way bill, or give the reason it is not needed. The reason is kept in the history.",
    fields: [["withoutEwayReason", "Reason", { required: true, minLength: 3, maxLength: 200 }]],
    run: (v) => post(`/consignments/${c._id}/dispatch`, v),
  },
  deliver: {
    title: "Record delivery",
    fields: [
      ["receivedBy", "Received by", { required: true, minLength: 2, maxLength: 100 }],
      ["phone", "Phone", { maxLength: 20 }],
      ["notes", "Notes (shortage, damage…)", { maxLength: 500 }],
      ["photo", "Photo of the signed copy", { type: "file", accept: "image/jpeg,image/png,image/webp" }],
    ],
    run: (v) => {
      const form = new FormData();
      Object.entries(v).forEach(([k, x]) => x && form.append(k, x));
      return upload(`/consignments/${c._id}/deliver`, form);
    },
  },
  cancel: { title: `Cancel ${c.lrNumber}`, fields: [REASON], run: (v) => post(`/consignments/${c._id}/cancel`, v) },
  eway: {
    title: "Enter e-way bill",
    hint: "Copy the details from the portal. If you leave the valid-until time empty, it is estimated from the distance.",
    fields: [
      ["number", "E-way bill number", { required: true, inputMode: "numeric", pattern: "(\\s*\\d){12}\\s*", title: "12 digits" }],
      ["generatedAt", "Generated at", { required: true, type: "datetime-local" }],
      ["validUpto", "Valid until", { type: "datetime-local" }],
    ],
    run: (v) =>
      post(`/consignments/${c._id}/eway`, {
        number: v.number,
        generatedAt: new Date(v.generatedAt).toISOString(),
        validUpto: v.validUpto ? new Date(v.validUpto).toISOString() : undefined,
      }),
  },
  extend: {
    title: "Record an extension",
    hint: "Extend it on the portal first (from 8 hours before to 8 hours after it expires), then copy the new date here.",
    fields: [["validUpto", "New valid until", { required: true, type: "datetime-local" }], REASON],
    run: (v) => post(`/consignments/${c._id}/eway/extend`, { ...v, validUpto: new Date(v.validUpto).toISOString() }),
  },
  ewayCancel: {
    title: "Record e-way bill cancellation",
    hint: "Cancel it on the portal first. This only updates your record.",
    fields: [REASON],
    run: (v) => post(`/consignments/${c._id}/eway/cancel`, v),
  },
  vehicleFile: {
    title: "Part B file for the portal",
    hint: `Moves the e-way bill to ${c.vehicle?.registrationNumber}. Upload the file on the portal, then press “Mark vehicle updated”.`,
    fields: [
      ["place", "Place of change", { required: true, minLength: 2, maxLength: 50 }],
      ["stateCode", "State", { required: true, options: STATES }],
      ["reason", "Reason", { required: true, options: PART_B_REASONS }],
      ["remark", "Remark (needed for Others)", { maxLength: 25 }],
    ],
    run: (v) =>
      downloadFile(`/consignments/${c._id}/eway/vehicle-file`, `eway-vehicle-${c.eway.number}.json`, {
        ...v,
        stateCode: Number(v.stateCode),
        reason: Number(v.reason),
      }),
  },
});

function ActionForm({ action, onClose, onDone }) {
  const [v, setV] = useState({});
  const run = useMutation({ mutationFn: () => action.run(v), onSuccess: onDone });
  return (
    <Modal title={action.title} onClose={onClose}>
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          run.mutate();
        }}
      >
        {action.hint && <p className="text-sm text-muted-foreground">{action.hint}</p>}
        {action.fields.map(([k, label, { options, ...props }]) => (
          <Field key={k} label={label} required={props.required}>
            {options ? (
              <select className={inputCls} value={v[k] ?? ""} onChange={(e) => setV({ ...v, [k]: e.target.value })} {...props}>
                <option value="">Select…</option>
                <Options list={options} />
              </select>
            ) : props.type === "file" ? (
              <input className={inputCls} onChange={(e) => setV({ ...v, [k]: e.target.files[0] })} {...props} />
            ) : (
              <input className={inputCls} value={v[k] ?? ""} onChange={(e) => setV({ ...v, [k]: e.target.value })} {...props} />
            )}
          </Field>
        ))}
        <ErrorBox error={run.error} />
        <div className="flex justify-end gap-2">
          <SecondaryButton type="button" onClick={onClose}>
            Back
          </SecondaryButton>
          <PrimaryButton disabled={run.isPending}>{run.isPending ? "Working…" : "Confirm"}</PrimaryButton>
        </div>
      </form>
    </Modal>
  );
}

function ConsignmentDetail({ id, canWrite, onClose, onEdit }) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const [action, setAction] = useState(null);
  const { data: c, error } = useQuery({
    queryKey: ["consignment", id],
    queryFn: async () => (await get(`/consignments/${id}`)).data,
  });
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["consignment", id] });
    qc.invalidateQueries({ queryKey: ["consignments"] });
  };
  const direct = useMutation({
    mutationFn: (fn) => fn(),
    onSuccess: refresh,
    onError: (e) => (e.errors?.code === "EWAY_MISSING" ? setAction("dispatch") : toast({ title: "Not done", description: errMsg(e), variant: "destructive" })),
  });
  if (!c?.lrNumber)
    return (
      <Modal title="Consignment" wide onClose={onClose}>
        {error ? <ErrorBox error={error} /> : <div className="h-48 animate-pulse bg-[#024BAB]/5" />}
      </Modal>
    );
  const open = ["booked", "in_transit"].includes(c.status);
  const active = c.eway?.status === "active";
  const busy = direct.isPending;
  const btn = (label, onClick, props) => (
    <SecondaryButton key={label} type="button" disabled={busy} onClick={onClick} {...props}>
      {label}
    </SecondaryButton>
  );
  const print = () => {
    if (!openPrintWindow(lorryReceiptHTML(c), true))
      toast({ title: "Pop-up blocked", description: "Allow pop-ups to print the LR.", variant: "destructive" });
  };
  const address = (p) => (
    <div className="text-sm">
      <p className="font-bold">{p.name}</p>
      <p>{[p.address, p.place, p.pincode].filter(Boolean).join(", ") || "—"}</p>
      <p className="text-xs text-muted-foreground">
        GSTIN {p.gstin || "unregistered"}
        {p.phone ? ` · ${p.phone}` : ""}
      </p>
    </div>
  );
  return (
    <Modal title={c.lrNumber} wide onClose={onClose}>
      <div className="space-y-4">
        <div className="flex flex-wrap items-center gap-2">
          <StatusBadge meta={STATUS[c.status]} />
          <span className="text-sm text-muted-foreground">{formatDateOrDash(c.date)}</span>
          <div className="ml-auto flex flex-wrap gap-2">
            <SecondaryButton onClick={print}>
              <Printer className="h-4 w-4" /> Print LR
            </SecondaryButton>
            {canWrite && open && btn("Edit", () => onEdit(c))}
            {canWrite && c.status === "booked" && (
              <PrimaryButton disabled={busy} onClick={() => direct.mutate(() => post(`/consignments/${id}/dispatch`, {}))}>
                Dispatch
              </PrimaryButton>
            )}
            {canWrite && c.status === "in_transit" && <PrimaryButton onClick={() => setAction("deliver")}>Record delivery</PrimaryButton>}
          </div>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="border-2 border-black p-3">
            <p className="text-xs font-semibold text-muted-foreground">From</p>
            {address(c.consignor)}
          </div>
          <div className="border-2 border-black p-3">
            <p className="text-xs font-semibold text-muted-foreground">To</p>
            {address(c.consignee)}
          </div>
        </div>
        <section className={`border-2 p-3 ${["expired", "missing"].includes(c.ewayState) || c.ewayVehicleMismatch ? "border-[#EF4444] bg-red-50" : "border-black"}`}>
          <div className="flex flex-wrap items-center gap-2">
            <h4 className="font-bold">E-way bill</h4>
            {EWAY[c.ewayState] && <StatusBadge meta={EWAY[c.ewayState]} />}
            <a href={PORTAL} target="_blank" rel="noopener noreferrer" className="ml-auto inline-flex items-center gap-1 text-xs font-bold text-[#024BAB]">
              Government portal <ExternalLink className="h-3 w-3" />
            </a>
          </div>
          {c.eway && (
            <p className="mt-1 text-sm">
              <b>{c.eway.number.replace(/(\d{4})(?=\d)/g, "$1 ")}</b>
              {active ? ` · valid until ${stamp(c.eway.validUpto)}${c.eway.estimated ? " (estimate, check the portal)" : ""} · vehicle ${c.eway.vehicleNo ?? "—"}` : " · cancelled"}
            </p>
          )}
          {c.ewayVehicleMismatch && (
            <p className="mt-1 flex items-center gap-1 text-sm font-bold text-red-700">
              <AlertTriangle className="h-4 w-4" /> Goods are on {c.vehicle.registrationNumber}. Update Part B on the portal.
            </p>
          )}
          {open && !active && !!c.ewayIssues?.length && (
            <div className="mt-2 text-sm">
              <p className="font-semibold">Complete these before making the portal file:</p>
              <ul className="list-disc pl-5">
                {c.ewayIssues.map((i) => (
                  <li key={i}>{i}</li>
                ))}
              </ul>
            </div>
          )}
          {canWrite && open && (
            <div className="mt-3 flex flex-wrap gap-2">
              {!active && [
                btn("Download portal file", () => direct.mutate(() => downloadFile("/consignments/eway-file", `eway-${c.lrNumber}.json`, { ids: [id] })), { disabled: busy || !!c.ewayIssues?.length }),
                btn("Enter e-way bill number", () => setAction("eway")),
              ]}
              {active && [
                btn("Record extension", () => setAction("extend")),
                btn("Record cancellation", () => setAction("ewayCancel")),
              ]}
              {c.ewayVehicleMismatch && [
                btn("Part B file", () => setAction("vehicleFile")),
                btn("Mark vehicle updated", () => direct.mutate(() => post(`/consignments/${id}/eway/vehicle`))),
              ]}
            </div>
          )}
        </section>
        <div className="overflow-x-auto border-2 border-black">
          <table className="w-full text-sm">
            <thead className="bg-[#024BAB]/5 text-left text-xs">
              <tr>
                {["Goods", "HSN", "Qty", "GST", "Value"].map((h) => (
                  <th key={h} className="px-3 py-2">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {c.items.map((i, n) => (
                <tr key={n} className="border-t border-black/10">
                  <td className="px-3 py-2 font-semibold">{i.name}</td>
                  <td className="px-3 py-2">{i.hsn || "—"}</td>
                  <td className="px-3 py-2">{i.quantity != null ? `${i.quantity} ${i.unit}` : "—"}</td>
                  <td className="px-3 py-2">{i.gstRate}%</td>
                  <td className="px-3 py-2">{formatCurrency(i.taxableAmount)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <Details
          rows={[
            ["Invoice value (with tax)", formatCurrency(c.totals.total)],
            ["Invoice", c.invoice?.number && `${c.invoice.number}, ${formatDateOrDash(c.invoice.date)}`],
            ["Freight", `${formatCurrency(c.freight.amount)} · ${TERMS[c.freight.terms]}`],
            ["Freight balance", formatCurrency(c.freight.terms === "paid" ? 0 : c.freight.amount - c.freight.advance)],
            ["Vehicle", c.vehicle?.registrationNumber],
            ["Driver", c.driver && `${c.driver.name} · ${c.driver.phone}`],
            ["Packages", c.packages],
            ["Weight", c.weightKg && `${c.weightKg} kg`],
            ["Distance", c.distanceKm && `${c.distanceKm} km`],
            ["Notes", c.notes],
          ]}
        />
        {c.delivery?.at && (
          <section className="border-2 border-black p-3 text-sm">
            <h4 className="font-bold">Delivered</h4>
            <p>
              {stamp(c.delivery.at)} · received by <b>{c.delivery.receivedBy}</b> {c.delivery.phone}
            </p>
            {c.delivery.notes && <p>{c.delivery.notes}</p>}
            {c.delivery.photo?.mimeType && (
              <AuthImage path={`/consignments/${id}/delivery-photo`} alt="Signed copy" className="mt-2 max-h-64 border-2 border-black" />
            )}
          </section>
        )}
        <ol className="border-l-2 border-black/30 pl-3 text-sm">
          {c.history.map((h, n) => (
            <li key={n} className="py-1">
              <b>{EVENT[h.action] ?? h.action}</b> <span className="text-muted-foreground">{stamp(h.at)}</span>
              {h.note && <span className="block text-xs">{h.note}</span>}
            </li>
          ))}
        </ol>
        {canWrite && open && (
          <button className="text-sm font-bold text-red-700 underline" onClick={() => setAction("cancel")}>
            Cancel this consignment
          </button>
        )}
      </div>
      {action && (
        <ActionForm
          action={actions(c)[action]}
          onClose={() => setAction(null)}
          onDone={() => {
            setAction(null);
            refresh();
          }}
        />
      )}
    </Modal>
  );
}

export default function ConsignmentsPage() {
  const { can } = useAuth();
  const canWrite = can("consignments:write");
  const qc = useQueryClient();
  const [q, setQ] = useState({ page: 1, search: "", status: "", eway: "" });
  const [form, setForm] = useState(null); // {} = new, {item} = edit
  const [open, setOpen] = useState(null);
  const [picked, setPicked] = useState(new Set());
  const filter = (patch) => {
    setQ((o) => ({ ...o, page: 1, ...patch }));
    setPicked(new Set());
  };
  const { data, isLoading, error } = useQuery({
    queryKey: ["consignments", q],
    queryFn: () => get("/consignments", Object.fromEntries(Object.entries({ ...q, limit: 20 }).filter(([, v]) => v))),
  });
  const { data: sum } = useQuery({
    queryKey: ["consignments", "summary"],
    queryFn: async () => (await get("/consignments/summary")).data,
  });
  const file = useMutation({
    mutationFn: () => downloadFile("/consignments/eway-file", `eway-bills-${picked.size}.json`, { ids: [...picked] }),
    onSuccess: () => setPicked(new Set()),
  });
  const rows = data?.data ?? [];
  const cards = [
    ["Booked", sum?.booked, { status: "booked", eway: "" }],
    ["In transit", sum?.inTransit, { status: "in_transit", eway: "" }],
    ["E-way bill needed", sum?.ewayMissing, { status: "", eway: "missing" }, true],
    ["Expires in 24 h", sum?.ewayExpiring, { status: "", eway: "expiring" }, true],
    ["E-way bill expired", sum?.ewayExpired, { status: "", eway: "expired" }, true],
  ];
  return (
    <AppLayout title="Goods & E-way Bills">
      <PageHeader
        title="Goods & e-way bills"
        subtitle="Book goods, print the LR, keep every e-way bill valid and record delivery"
        actions={
          canWrite && (
            <PrimaryButton onClick={() => setForm({})}>
              <Plus className="h-4 w-4" /> Book goods
            </PrimaryButton>
          )
        }
      />
      <div className="mb-4 grid grid-cols-2 gap-3 sm:grid-cols-5">
        {cards.map(([label, n, patch, alert]) => {
          const on = q.status === patch.status && q.eway === patch.eway;
          return (
            <button
              key={label}
              aria-pressed={on}
              onClick={() => filter(on ? { status: "", eway: "" } : patch)}
              className={`border-2 border-black p-3 text-left ${on ? "bg-[#024BAB] text-white" : "bg-white"}`}
            >
              <span className={`block text-2xl font-bold ${alert && n > 0 && !on ? "text-red-600" : ""}`}>{n ?? "–"}</span>
              <span className="text-xs font-semibold">{label}</span>
            </button>
          );
        })}
      </div>
      <div className="mb-3 flex flex-wrap gap-2">
        <SearchInput value={q.search} onChange={(search) => filter({ search })} placeholder="LR, party, invoice or e-way bill number" />
        <FilterSelect value={q.status} onChange={(status) => filter({ status })} all="Any status" options={Object.entries(STATUS).map(([value, s]) => ({ value, label: s.label }))} />
        {picked.size > 0 && (
          <SecondaryButton disabled={file.isPending} onClick={() => file.mutate()}>
            <Download className="h-4 w-4" /> Portal file for {picked.size}
          </SecondaryButton>
        )}
      </div>
      <div className="mb-3">
        <ErrorBox error={error ?? file.error} />
      </div>
      <DataTable
        loading={isLoading}
        rows={rows}
        meta={data?.meta}
        onPage={(page) => setQ({ ...q, page })}
        selectedIds={canWrite ? picked : undefined}
        onToggleSelect={(id) =>
          setPicked((s) => {
            const n = new Set(s);
            if (!n.delete(id)) n.add(id);
            return n;
          })
        }
        onToggleAll={() => setPicked((s) => (s.size === rows.length ? new Set() : new Set(rows.map((r) => r._id))))}
        empty={<EmptyState icon={Package} title="No goods here" message="Book goods to print an LR and track its e-way bill." />}
        columns={[
          {
            header: "LR",
            cell: (c) => (
              <button className="text-left font-bold text-[#024BAB] hover:underline" onClick={() => setOpen(c._id)}>
                {c.lrNumber}
                <span className="block text-xs font-medium text-muted-foreground">{formatDateOrDash(c.date)}</span>
              </button>
            ),
          },
          {
            header: "From → to",
            cell: (c) => (
              <>
                <span className="block font-semibold">
                  {c.consignor.place || "—"} → {c.consignee.place || "—"}
                </span>
                <span className="text-xs text-muted-foreground">
                  {c.consignor.name} → {c.consignee.name}
                </span>
              </>
            ),
          },
          {
            header: "Vehicle",
            cell: (c) => (
              <>
                <span className="block font-semibold">{c.vehicle?.registrationNumber ?? "Not assigned"}</span>
                <span className="text-xs text-muted-foreground">{c.driver?.name}</span>
              </>
            ),
          },
          { header: "Value", cell: (c) => formatCurrency(c.totals.total) },
          {
            header: "E-way bill",
            cell: (c) => (
              <>
                {EWAY[c.ewayState] ? <StatusBadge meta={EWAY[c.ewayState]} /> : "—"}
                {c.eway?.status === "active" && <span className="mt-0.5 block text-xs">{c.eway.number}</span>}
                {c.ewayVehicleMismatch && <span className="block text-xs font-bold text-red-700">Wrong vehicle on Part B</span>}
              </>
            ),
          },
          { header: "Status", cell: (c) => <StatusBadge meta={STATUS[c.status]} /> },
        ]}
      />
      {open && (
        <ConsignmentDetail
          id={open}
          canWrite={canWrite}
          onClose={() => setOpen(null)}
          onEdit={(item) => {
            setOpen(null);
            setForm({ item });
          }}
        />
      )}
      {form && (
        <ConsignmentForm
          item={form.item}
          onClose={() => setForm(null)}
          onSaved={(c) => {
            setForm(null);
            qc.invalidateQueries({ queryKey: ["consignments"] });
            qc.invalidateQueries({ queryKey: ["consignment", c._id] });
            setOpen(c._id);
          }}
        />
      )}
    </AppLayout>
  );
}
