import { useState } from "react";
import { Link, useParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Pencil, Star, Trash2 } from "lucide-react";
import { AppLayout } from "@/components/layout/AppLayout";
import { SecondaryButton } from "@/components/common/PageHeader";
import { AuthImage } from "@/components/common/AuthImage";
import { PhotoButton } from "@/components/common/PhotoButton";
import { DayTimeline } from "@/components/common/DayTimeline";
import { Details, DocumentList, Panel, Tabs } from "@/components/common/DocumentList";
import { StatusBadge, VEHICLE_STATUS } from "@/components/common/StatusBadge";
import { VehicleForm } from "@/pages/VehiclesPage";
import { useAuth } from "@/contexts/AuthContext";
import { useToast } from "@/hooks/use-toast";
import { del, get, post, upload } from "@/services/api";
import { errMsg } from "@/lib/errors";
import { formatDateOrDash } from "@/lib/utils";

const LABELS = ["front", "back", "left", "right", "interior", "dashboard", "damage", "other"];

function Photos({ vehicle, canWrite }) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const [label, setLabel] = useState("front");
  const [open, setOpen] = useState(null);
  const url = `/vehicles/${vehicle._id}/photos`;
  const act = useMutation({
    mutationFn: (fn) => fn(),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["vehicle", vehicle._id] });
      qc.invalidateQueries({ queryKey: ["vehicles"] });
    },
    onError: (e) => toast({ title: "Photo not saved", description: errMsg(e), variant: "destructive" }),
  });
  const add = (file) => {
    const f = new FormData();
    f.append("label", label); // before the file, so the server has it
    f.append("photo", file);
    act.mutate(() => upload(url, f));
  };
  const photos = vehicle.photos ?? [];
  const big = photos.find((p) => p._id === open) ?? photos[0];
  return (
    <Panel
      title="Photos"
      action={
        canWrite && (
          <div className="flex gap-2">
            <select aria-label="Which side" value={label} onChange={(e) => setLabel(e.target.value)} className="border-2 border-black bg-white px-2 text-xs font-bold capitalize">
              {LABELS.map((l) => (
                <option key={l}>{l}</option>
              ))}
            </select>
            <PhotoButton busy={act.isPending} onFile={add} />
          </div>
        )
      }
    >
      {big ? (
        <div className="relative h-72 border-2 border-black bg-gray-50">
          <AuthImage path={`${url}/${big._id}`} alt={`${vehicle.registrationNumber} ${big.label}`} className="h-full w-full object-contain" />
          <span className="nb-badge nb-tag-blue absolute left-2 top-2 capitalize">{big.label}</span>
          {canWrite && (
            <div className="absolute right-2 top-2 flex gap-1">
              {big !== photos[0] && (
                <button title="Use as main photo" aria-label="Use as main photo" className="border-2 border-black bg-white p-1.5" onClick={() => act.mutate(() => post(`${url}/${big._id}/cover`))}>
                  <Star className="h-4 w-4" />
                </button>
              )}
              <button
                title="Delete photo"
                aria-label="Delete photo"
                className="border-2 border-black bg-white p-1.5"
                onClick={() => window.confirm("Delete this photo?") && act.mutate(() => del(`${url}/${big._id}`))}
              >
                <Trash2 className="h-4 w-4 text-red-600" />
              </button>
            </div>
          )}
        </div>
      ) : (
        <p className="border-2 border-dashed border-black/40 p-8 text-center text-sm text-muted-foreground">
          No photos yet. Add the front, back and both sides so damage can be compared later.
        </p>
      )}
      {photos.length > 1 && (
        <div className="mt-2 flex gap-2 overflow-x-auto">
          {photos.map((p) => (
            <button key={p._id} aria-label={`Show ${p.label} photo`} onClick={() => setOpen(p._id)} className={`h-16 w-20 shrink-0 border-2 ${p === big ? "border-[#FA731C]" : "border-black/30"}`}>
              <AuthImage path={`${url}/${p._id}`} alt={p.label} className="h-full w-full object-cover" />
            </button>
          ))}
        </div>
      )}
    </Panel>
  );
}

export default function VehicleDetailPage() {
  const { id } = useParams();
  const { can } = useAuth();
  const canWrite = can("vehicles:write");
  const [tab, setTab] = useState("overview");
  const [edit, setEdit] = useState(false);
  const { data: v, error } = useQuery({
    queryKey: ["vehicle", id],
    queryFn: async () => (await get(`/vehicles/${id}`)).data,
  });
  return (
    <AppLayout title="Vehicle">
      <Link to="/vehicles" className="mb-3 inline-flex items-center gap-1 text-sm font-bold text-[#024BAB]">
        <ArrowLeft className="h-4 w-4" /> All vehicles
      </Link>
      {error && <p role="alert" className="text-sm font-semibold text-red-700">{errMsg(error)}</p>}
      {!v?.registrationNumber ? (
        !error && <div className="h-64 animate-pulse border-2 border-black bg-white" />
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-3">
            <h2 className="text-2xl font-bold">{v.registrationNumber}</h2>
            <StatusBadge meta={VEHICLE_STATUS[v.status]} />
            {canWrite && !v.archivedAt && (
              <SecondaryButton className="ml-auto" onClick={() => setEdit(true)}>
                <Pencil className="h-4 w-4" /> Edit
              </SecondaryButton>
            )}
          </div>
          <Tabs
            value={tab}
            onChange={setTab}
            tabs={[["overview", "Overview"], ["documents", "Documents"], ...(can("tracking:read") ? [["tracking", "Route history"]] : [])]}
          />
          {tab === "overview" && (
            <div className="grid gap-4 xl:grid-cols-2">
              <Photos vehicle={v} canWrite={canWrite && !v.archivedAt} />
              <Panel title="Details">
                <Details
                  rows={[
                    ["Make and model", [v.make, v.model, v.year].filter(Boolean).join(" ")],
                    ["Category", v.category],
                    ["Body type", v.bodyType],
                    ["Seats", v.capacity],
                    ["Payload", v.payloadKg && `${v.payloadKg.toLocaleString("en-IN")} kg`],
                    ["Fuel", v.fuelType],
                    ["Odometer", `${(v.odometer ?? 0).toLocaleString("en-IN")} km`],
                    ["Colour", v.colour],
                    ["Chassis number", v.chassisNumber],
                    ["Engine number", v.engineNumber],
                    ["FASTag ID", v.fastagId],
                    ["Ownership", v.ownership],
                    ["Owner on RC", v.ownerName],
                    ["Purchased", v.purchaseDate && formatDateOrDash(v.purchaseDate)],
                    ["Branch", v.branch],
                    [
                      "Driver",
                      v.assignedDriver &&
                        (can("drivers:read") ? (
                          <Link className="text-[#024BAB] underline" to={`/drivers/${v.assignedDriver._id}`}>
                            {v.assignedDriver.name}
                          </Link>
                        ) : (
                          v.assignedDriver.name
                        )),
                    ],
                  ]}
                />
              </Panel>
            </div>
          )}
          {tab === "documents" && (
            <div className="grid gap-4 xl:grid-cols-2">
              <Panel title="Validity">
                <Details
                  rows={["registration", "insurance", "fitness", "permit", "pollution"].map((k) => {
                    const d = v.documents?.[k]?.expiryDate;
                    return [
                      k[0].toUpperCase() + k.slice(1),
                      d && <span className={new Date(d) < new Date() ? "text-red-600" : ""}>{formatDateOrDash(d)}</span>,
                    ];
                  })}
                />
              </Panel>
              <Panel title="Files">
                <DocumentList ownerType="vehicle" owner={v._id} canWrite={canWrite} types={["registration", "insurance", "fitness", "permit", "pollution", "other"]} />
              </Panel>
            </div>
          )}
          {tab === "tracking" && <DayTimeline kind="vehicles" id={v._id} />}
          {edit && <VehicleForm vehicle={v} onClose={() => setEdit(false)} />}
        </>
      )}
    </AppLayout>
  );
}
