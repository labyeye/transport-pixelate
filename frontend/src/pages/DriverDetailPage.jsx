import { useState } from "react";
import { Link, useParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Eye, Pencil, Phone } from "lucide-react";
import { AppLayout } from "@/components/layout/AppLayout";
import { PrimaryButton, SecondaryButton } from "@/components/common/PageHeader";
import { PersonPhoto } from "@/components/common/AuthImage";
import { PhotoButton } from "@/components/common/PhotoButton";
import { DayTimeline, duration } from "@/components/common/DayTimeline";
import { Details, DocumentList, Panel, Tabs } from "@/components/common/DocumentList";
import { DataTable } from "@/components/common/DataTable";
import { Field, inputCls } from "@/components/common/Field";
import { Modal } from "@/components/common/Modal";
import { DRIVER_STATUS, StatusBadge } from "@/components/common/StatusBadge";
import { DriverForm } from "@/pages/DriversPage";
import { useAuth } from "@/contexts/AuthContext";
import { useToast } from "@/hooks/use-toast";
import { get, post, put, upload } from "@/services/api";
import { errMsg } from "@/lib/errors";
import { formatCurrency, formatDateOrDash } from "@/lib/utils";

const PRIVATE = [
  ["aadhaar", "Aadhaar number"],
  ["pan", "PAN"],
  ["bankHolder", "Account holder"],
  ["bankName", "Bank"],
  ["bankAccount", "Account number"],
  ["ifsc", "IFSC"],
  ["uan", "UAN (PF)"],
  ["esic", "ESIC number"],
];
const PAY = { monthly: "per month", daily: "per day", per_trip: "per trip", per_km: "per km" };
const nice = (s) => (s ? s.replace(/_/g, " ") : s);
const time = (d) => new Date(d).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" });

function PrivateForm({ id, value, onClose }) {
  const qc = useQueryClient();
  const [f, setF] = useState({ ...value, salaryAmount: value.salaryAmount ?? "" });
  const [error, setError] = useState("");
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const save = useMutation({
    mutationFn: () =>
      put(`/drivers/${id}/private`, {
        ...Object.fromEntries(PRIVATE.map(([k]) => [k, f[k] || null])),
        salaryType: f.salaryType || null,
        salaryAmount: f.salaryAmount === "" ? null : Number(f.salaryAmount),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["driver-private", id] });
      onClose();
    },
    onError: (e) => setError(errMsg(e)),
  });
  return (
    <Modal title="Identity, bank and pay" wide onClose={onClose}>
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate();
        }}
      >
        {error && <p role="alert" className="border-2 border-[#EF4444] bg-red-50 p-2.5 text-sm font-semibold text-red-700">{error}</p>}
        <div className="grid gap-3 sm:grid-cols-2">
          {PRIVATE.map(([k, l]) => (
            <Field key={k} label={l}>
              <input autoComplete="off" className={inputCls} value={f[k] ?? ""} onChange={set(k)} />
            </Field>
          ))}
          <Field label="Pay type">
            <select className={inputCls} value={f.salaryType ?? ""} onChange={set("salaryType")}>
              <option value="">—</option>
              {Object.entries(PAY).map(([k, l]) => (
                <option key={k} value={k}>
                  {l}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Pay amount (₹)">
            <input type="number" min={0} className={inputCls} value={f.salaryAmount} onChange={set("salaryAmount")} />
          </Field>
        </div>
        <div className="flex justify-end">
          <PrimaryButton disabled={save.isPending}>{save.isPending ? "Saving…" : "Save"}</PrimaryButton>
        </div>
      </form>
    </Modal>
  );
}

// Loaded only when asked for: every view is written to the audit log.
function PrivatePanel({ id }) {
  const [show, setShow] = useState(false);
  const [edit, setEdit] = useState(false);
  const { data, error } = useQuery({
    queryKey: ["driver-private", id],
    enabled: show,
    gcTime: 0,
    queryFn: async () => (await get(`/drivers/${id}/private`)).data,
  });
  return (
    <Panel
      title="Identity, bank and pay"
      action={
        data ? (
          <SecondaryButton onClick={() => setEdit(true)}>
            <Pencil className="h-4 w-4" /> Edit
          </SecondaryButton>
        ) : (
          <SecondaryButton onClick={() => setShow(true)}>
            <Eye className="h-4 w-4" /> Show
          </SecondaryButton>
        )
      }
    >
      {error && <p role="alert" className="text-sm font-semibold text-red-700">{errMsg(error)}</p>}
      {data ? (
        <Details
          rows={[
            ...PRIVATE.map(([k, l]) => [l, data[k]]),
            ["Pay", data.salaryAmount != null && `${formatCurrency(data.salaryAmount)} ${PAY[data.salaryType] ?? ""}`],
          ]}
        />
      ) : (
        <p className="text-sm text-muted-foreground">Stored encrypted. Only the owner and admins can open it, and each view is logged.</p>
      )}
      {edit && <PrivateForm id={id} value={data} onClose={() => setEdit(false)} />}
    </Panel>
  );
}

function Duty({ driver, canWrite }) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const [month, setMonth] = useState(new Date().toLocaleDateString("en-CA").slice(0, 7));
  const { data, isLoading } = useQuery({
    queryKey: ["duty", driver._id, month],
    queryFn: () => get(`/drivers/${driver._id}/duty`, { month }),
  });
  const end = useMutation({
    mutationFn: () => post(`/drivers/${driver._id}/duty/end`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["duty"] }),
    onError: (e) => toast({ title: "Not changed", description: errMsg(e), variant: "destructive" }),
  });
  const t = data?.totals;
  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <input type="month" aria-label="Month" className={`${inputCls} !w-auto`} value={month} onChange={(e) => e.target.value && setMonth(e.target.value)} />
        {t && (
          <p className="text-sm font-semibold">
            {t.days} day(s) · {duration(t.minutes)} · {t.km} km
          </p>
        )}
      </div>
      <DataTable
        loading={isLoading}
        rows={data?.data ?? []}
        empty={<p className="border-2 border-dashed border-black/40 bg-white p-8 text-center text-sm">No duty recorded this month. Drivers start and end duty from the mobile app.</p>}
        columns={[
          { header: "Date", cell: (s) => formatDateOrDash(s.date) },
          { header: "Start", cell: (s) => time(s.startedAt) },
          {
            header: "End",
            cell: (s) =>
              s.endedAt ? (
                `${time(s.endedAt)}${s.endedBy === "auto" ? " (auto)" : s.endedBy === "staff" ? " (office)" : ""}`
              ) : canWrite ? (
                <button className="border-2 border-black px-2 py-1 text-xs font-bold" onClick={() => window.confirm("End this duty now?") && end.mutate()}>
                  On duty · End
                </button>
              ) : (
                "On duty"
              ),
          },
          { header: "Hours", cell: (s) => duration(s.minutes) },
          { header: "Distance", cell: (s) => `${s.km ?? 0} km` },
          { header: "Vehicle", cell: (s) => s.vehicle?.registrationNumber ?? "—" },
        ]}
      />
    </div>
  );
}

function Activity({ id }) {
  const { data } = useQuery({
    queryKey: ["driver-activity", id],
    queryFn: async () => (await get(`/drivers/${id}/activity`)).data,
  });
  return (
    <div className="grid gap-4 xl:grid-cols-2">
      <Panel title={`Trips (${data?.completed ?? 0} completed)`}>
        <ul className="divide-y divide-black/10 text-sm">
          {!data?.trips?.length && <li className="py-2 text-muted-foreground">No trips yet.</li>}
          {data?.trips?.map((t) => (
            <li key={t._id} className="flex justify-between gap-3 py-2">
              <span>
                <b>{t.tripNumber}</b> · {t.routeSnapshot?.name}
                <span className="block text-xs text-muted-foreground">
                  {formatDateOrDash(t.scheduledDate)} · {t.vehicle?.registrationNumber ?? "—"}
                </span>
              </span>
              <span className="text-xs font-bold capitalize">{nice(t.status)}</span>
            </li>
          ))}
        </ul>
      </Panel>
      <Panel title={`Goods (${data?.delivered ?? 0} delivered)`}>
        <ul className="divide-y divide-black/10 text-sm">
          {!data?.consignments?.length && <li className="py-2 text-muted-foreground">No goods carried yet.</li>}
          {data?.consignments?.map((c) => (
            <li key={c._id} className="flex justify-between gap-3 py-2">
              <span>
                <b>{c.lrNumber}</b> · {c.consignor?.place || "—"} → {c.consignee?.place || c.consignee?.name}
                <span className="block text-xs text-muted-foreground">{formatDateOrDash(c.date)}</span>
              </span>
              <span className="text-xs font-bold capitalize">{nice(c.status)}</span>
            </li>
          ))}
        </ul>
      </Panel>
    </div>
  );
}

export default function DriverDetailPage() {
  const { id } = useParams();
  const { can } = useAuth();
  const canWrite = can("drivers:write");
  const qc = useQueryClient();
  const { toast } = useToast();
  const [tab, setTab] = useState("profile");
  const [edit, setEdit] = useState(false);
  const { data: d, error } = useQuery({
    queryKey: ["driver", id],
    queryFn: async () => (await get(`/drivers/${id}`)).data,
  });
  const photo = useMutation({
    mutationFn: (file) => {
      const f = new FormData();
      f.append("photo", file);
      return upload(`/drivers/${id}/photo`, f);
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["driver", id] });
      qc.invalidateQueries({ queryKey: ["drivers"] });
    },
    onError: (e) => toast({ title: "Photo not saved", description: errMsg(e), variant: "destructive" }),
  });
  const bad = (date) => date && new Date(date) < new Date();
  const expiry = (date) => date && <span className={bad(date) ? "text-red-600" : ""}>{formatDateOrDash(date)}{bad(date) ? " (expired)" : ""}</span>;
  return (
    <AppLayout title="Driver">
      <Link to="/drivers" className="mb-3 inline-flex items-center gap-1 text-sm font-bold text-[#024BAB]">
        <ArrowLeft className="h-4 w-4" /> Drivers & staff
      </Link>
      {error && <p role="alert" className="text-sm font-semibold text-red-700">{errMsg(error)}</p>}
      {!d?.name ? (
        !error && <div className="h-64 animate-pulse border-2 border-black bg-white" />
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-4 rounded-lg border-2 border-black bg-white p-4">
            <PersonPhoto person={d} size={84} />
            <div className="min-w-0">
              <h2 className="text-2xl font-bold">{d.name}</h2>
              <p className="text-sm font-semibold capitalize text-muted-foreground">
                {d.staffRole}
                {d.employeeId && ` · ${d.employeeId}`}
                {d.assignedVehicle && ` · ${d.assignedVehicle.registrationNumber}`}
              </p>
              <div className="mt-1 flex flex-wrap items-center gap-2">
                <StatusBadge meta={DRIVER_STATUS[d.status]} />
                <a href={`tel:${d.phone}`} className="inline-flex items-center gap-1 text-sm font-bold text-[#024BAB]">
                  <Phone className="h-3.5 w-3.5" /> {d.phone}
                </a>
              </div>
            </div>
            {canWrite && !d.archivedAt && (
              <div className="ml-auto flex gap-2">
                <PhotoButton label={d.photo?.mimeType ? "Change photo" : "Add photo"} busy={photo.isPending} onFile={(f) => photo.mutate(f)} />
                <SecondaryButton onClick={() => setEdit(true)}>
                  <Pencil className="h-4 w-4" /> Edit
                </SecondaryButton>
              </div>
            )}
          </div>
          <Tabs
            value={tab}
            onChange={setTab}
            tabs={[
              ["profile", "Profile"],
              ["documents", "Documents"],
              ["duty", "Duty register"],
              ["activity", "Trips & goods"],
              ...(can("tracking:read") ? [["tracking", "Route history"]] : []),
            ]}
          />
          {tab === "profile" && (
            <div className="space-y-4">
              <Panel title="Personal">
                <Details
                  rows={[
                    ["Date of birth", d.dateOfBirth && formatDateOrDash(d.dateOfBirth)],
                    ["Gender", d.gender],
                    ["Blood group", d.bloodGroup],
                    ["Father's name", d.fatherName],
                    ["Marital status", d.maritalStatus],
                    ["Languages", d.languages],
                    ["Email", d.email],
                    ["Alternate phone", d.alternatePhone],
                    ["Emergency contact", d.emergencyContact?.name && `${d.emergencyContact.name}${d.emergencyContact.relation ? ` (${d.emergencyContact.relation})` : ""} ${d.emergencyContact.phone ?? ""}`],
                    ["Current address", d.address],
                    ["Permanent address", d.permanentAddress],
                  ]}
                />
              </Panel>
              <Panel title="Work and licence">
                <Details
                  rows={[
                    ["Joined", d.joiningDate && formatDateOrDash(d.joiningDate)],
                    ["Employment", d.employmentType],
                    ["Branch", d.branch],
                    ["Shift", d.shift],
                    ["Experience", d.experienceYears != null && `${d.experienceYears} years`],
                    ["Previous employer", d.previousEmployer],
                    ["Licence number", d.licence?.number],
                    ["Licence class", d.licence?.class],
                    ["Licence expiry", expiry(d.licence?.expiryDate)],
                    ["Licence issued", d.licence?.issueDate && formatDateOrDash(d.licence.issueDate)],
                    ["Issuing authority", d.licence?.authority],
                    ["Medical certificate until", expiry(d.medicalExpiry)],
                    ["Police verification", `${d.policeVerification?.status ?? "pending"}${d.policeVerification?.date ? `, ${formatDateOrDash(d.policeVerification.date)}` : ""}`],
                    ["Notes", d.notes],
                  ]}
                />
              </Panel>
              {can("drivers:private") && <PrivatePanel id={id} />}
            </div>
          )}
          {tab === "documents" && (
            <Panel title="Files">
              <DocumentList ownerType="driver" owner={d._id} canWrite={canWrite} types={["licence", "identity", "medical", "police_verification", "other"]} />
            </Panel>
          )}
          {tab === "duty" && <Duty driver={d} canWrite={canWrite} />}
          {tab === "activity" && <Activity id={id} />}
          {tab === "tracking" && <DayTimeline kind="drivers" id={d._id} />}
          {edit && <DriverForm driver={d} onClose={() => setEdit(false)} />}
        </>
      )}
    </AppLayout>
  );
}
