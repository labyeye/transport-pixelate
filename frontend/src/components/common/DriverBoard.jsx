import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { Users } from "lucide-react";
import { PersonPhoto } from "@/components/common/AuthImage";
import { EmptyState } from "@/components/common/DataTable";
import { DayTimeline } from "@/components/common/DayTimeline";
import { LiveMap } from "@/components/common/LiveMap";
import { get } from "@/services/api";
import { errMsg } from "@/lib/errors";

const time = (d) => new Date(d).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" });

/** Who is on duty and where, with the selected person's day below. */
export function DriverBoard({ freshnessOf, now, label, tone, ago }) {
  const [picked, setPicked] = useState(null);
  const { data, isLoading, error } = useQuery({
    queryKey: ["tracking", "drivers"],
    queryFn: async () => (await get("/tracking/drivers")).data,
    refetchInterval: 30_000,
  });
  // On duty first; a person off duty is listed but not drawn, because the last point is old by definition.
  const rows = useMemo(
    () =>
      (data ?? [])
        .map((r) => ({ ...r, freshness: r.onDutySince ? freshnessOf(r.position?.recordedAt, now) : "offline" }))
        .sort((a, b) => !!b.onDutySince - !!a.onDutySince),
    [data, now, freshnessOf],
  );
  const markers = rows
    .filter((r) => r.onDutySince && r.position)
    .map((r) => ({ id: r.driver._id, lat: r.position.lat, lng: r.position.lng, freshness: r.freshness, label: r.driver.name }));
  if (error) return <p role="alert" className="text-sm font-semibold text-red-700">{errMsg(error)}</p>;
  if (isLoading) return <div className="h-96 animate-pulse border-2 border-black bg-white" />;
  if (!rows.length) return <EmptyState icon={Users} title="No drivers" message="Add drivers and give them a login. They appear here when they start duty in the mobile app." />;
  const sel = rows.find((r) => r.driver._id === picked);
  return (
    <>
      <div className="grid gap-3 lg:h-[520px] lg:grid-cols-3">
        <div className="lg:col-span-2">
          <LiveMap markers={markers} selectedId={picked} onSelect={setPicked} />
        </div>
        <ul className="max-h-[520px] divide-y divide-black/10 overflow-auto border-2 border-black bg-white">
          {rows.map((r) => (
            <li key={r.driver._id}>
              <button
                aria-pressed={picked === r.driver._id}
                onClick={() => setPicked(r.driver._id)}
                className={`flex w-full items-center gap-3 p-3 text-left ${picked === r.driver._id ? "bg-[#024BAB]/10" : "hover:bg-gray-50"}`}
              >
                <PersonPhoto person={r.driver} size={40} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-bold">{r.driver.name}</span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {r.onDutySince ? `On duty since ${time(r.onDutySince)}` : r.driver.hasLogin ? "Off duty" : "No app login"}
                    {r.onDutySince && ` · ${r.position?.vehicle ?? r.driver.assignedVehicle?.registrationNumber ?? "no vehicle"}`}
                  </span>
                  {r.onDutySince && (
                    <span className="block text-xs">
                      {r.position ? `${ago(r.position.recordedAt, now)}${r.position.speedKmh != null ? ` · ${Math.round(r.position.speedKmh)} km/h` : ""}` : "Waiting for the first location"}
                    </span>
                  )}
                </span>
                {r.onDutySince && <span className={`nb-badge ${tone[r.freshness]}`}>{label[r.freshness]}</span>}
              </button>
            </li>
          ))}
        </ul>
      </div>
      {sel && (
        <section className="mt-5">
          <div className="mb-2 flex items-center justify-between">
            <h3 className="text-lg font-bold">{sel.driver.name}&apos;s day</h3>
            <Link className="text-sm font-bold text-[#024BAB] underline" to={`/drivers/${sel.driver._id}`}>
              Open profile
            </Link>
          </div>
          <DayTimeline kind="drivers" id={sel.driver._id} />
        </section>
      )}
    </>
  );
}
