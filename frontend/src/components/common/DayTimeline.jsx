import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { MapPin, Pause, Play, Route as RouteIcon } from "lucide-react";
import { inputCls } from "@/components/common/Field";
import { LiveMap } from "@/components/common/LiveMap";
import { get } from "@/services/api";
import { errMsg } from "@/lib/errors";

export const localDay = (d = new Date()) => d.toLocaleDateString("en-CA");
const clock = (d) => new Date(d).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" });
export const duration = (min) => (min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min`);

/** The last recorded point at or before `t`. `path` is [[lat, lng, ms], ...] in time order. */
export function pointAt(path, t) {
  let lo = 0,
    hi = path.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (path[mid][2] <= t) lo = mid;
    else hi = mid - 1;
  }
  return path[lo];
}

function Stop({ event, n }) {
  const [ask, setAsk] = useState(false);
  const { data, isFetching } = useQuery({
    queryKey: ["address", event.lat, event.lng],
    enabled: ask,
    staleTime: Infinity,
    queryFn: async () => (await get("/tracking/address", { lat: event.lat, lng: event.lng })).data.address,
  });
  return (
    <li className="flex gap-2 px-3 py-2">
      <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border-2 border-black bg-[#FA731C] text-[10px] font-bold text-white">
        {n}
      </span>
      <div className="min-w-0">
        <p className="text-sm font-bold">Stopped {duration(event.minutes)}</p>
        <p className="text-xs text-muted-foreground">
          {clock(event.from)} – {clock(event.to)}
        </p>
        {data ? (
          <p className="text-xs">{data}</p>
        ) : (
          <button className="text-xs font-bold text-[#024BAB] underline" onClick={() => setAsk(true)} disabled={isFetching}>
            {isFetching ? "Looking up…" : ask ? "Address not found" : "Show address"}
          </button>
        )}
      </div>
    </li>
  );
}

/** One day of a vehicle or driver: route on the map, stops, distance and playback. */
export function DayTimeline({ kind, id }) {
  const [date, setDate] = useState(localDay());
  const [t, setT] = useState(null); // playback position (ms); null = not playing back
  const [playing, setPlaying] = useState(false);
  const { data, isLoading, error } = useQuery({
    queryKey: ["day", kind, id, date],
    queryFn: async () => (await get(`/tracking/${kind}/${id}/day`, { date })).data,
    refetchInterval: date === localDay() ? 60_000 : false,
  });
  const path = useMemo(() => data?.path ?? [], [data]);
  const start = path[0]?.[2],
    end = path.at(-1)?.[2];

  useEffect(() => {
    setT(null);
    setPlaying(false);
  }, [id, date]);
  // The whole day replays in about 40 seconds.
  useEffect(() => {
    if (!playing) return;
    const step = Math.max(1000, (end - start) / 200);
    const timer = setInterval(() => {
      setT((x) => {
        const next = (x ?? start) + step;
        if (next >= end) {
          setPlaying(false);
          return end;
        }
        return next;
      });
    }, 200);
    return () => clearInterval(timer);
  }, [playing, start, end]);

  const stops = (data?.events ?? []).filter((e) => e.type === "stop");
  const cursor = t != null && path.length ? pointAt(path, t) : null;
  let n = 0;
  return (
    <div>
      <div className="mb-3 flex flex-wrap items-end gap-3">
        <input
          type="date"
          aria-label="Day"
          max={localDay()}
          value={date}
          onChange={(e) => e.target.value && setDate(e.target.value)}
          className={`${inputCls} !w-auto`}
        />
        {data && path.length > 0 && (
          <p className="text-sm font-semibold">
            {data.km} km · driving {duration(data.travelMinutes)} · stopped {duration(data.idleMinutes)}
            {data.maxSpeedKmh > 0 && ` · top ${data.maxSpeedKmh} km/h`}
          </p>
        )}
      </div>
      {data?.duty?.map((s) => (
        <p key={s._id} className="mb-1 text-xs font-semibold">
          Duty {clock(s.startedAt)} – {s.endedAt ? clock(s.endedAt) : "now"}
          {s.vehicle ? ` · ${s.vehicle.registrationNumber}` : ""}
          {s.endedBy === "auto" ? " · closed automatically" : ""}
        </p>
      ))}
      {error && <p role="alert" className="text-sm font-semibold text-red-700">{errMsg(error)}</p>}
      {isLoading ? (
        <div className="h-80 animate-pulse border-2 border-black bg-white" />
      ) : !path.length ? (
        <div className="border-2 border-dashed border-black/40 bg-white p-8 text-center text-sm">
          <MapPin className="mx-auto mb-2 h-6 w-6 text-[#024BAB]" />
          No location was recorded on this day.
        </div>
      ) : (
        <>
          <div className="grid gap-3 lg:h-[440px] lg:grid-cols-3">
            <div className="lg:col-span-2">
              <LiveMap key={`${id}${date}`} markers={[]} path={path} stops={stops} cursor={cursor} />
            </div>
            <ul className="max-h-[440px] divide-y divide-black/10 overflow-auto border-2 border-black bg-white">
              {data.events.map((e, i) =>
                e.type === "stop" ? (
                  <Stop key={i} event={e} n={++n} />
                ) : (
                  <li key={i} className="flex gap-2 px-3 py-2 text-sm">
                    <RouteIcon className="mt-0.5 h-5 w-5 shrink-0 text-[#024BAB]" />
                    <div>
                      <p className="font-bold">Drove {e.km} km</p>
                      <p className="text-xs text-muted-foreground">
                        {clock(e.from)} – {clock(e.to)}
                      </p>
                    </div>
                  </li>
                ),
              )}
            </ul>
          </div>
          {path.length > 1 && (
            <div className="mt-3 flex items-center gap-3 border-2 border-black bg-white p-2">
              <button
                aria-label={playing ? "Pause playback" : "Play the day"}
                onClick={() => {
                  if (!playing && t >= end) setT(start);
                  setPlaying(!playing);
                }}
                className="border-2 border-black bg-[#024BAB] p-2 text-white"
              >
                {playing ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}
              </button>
              <input
                type="range"
                aria-label="Time of day"
                min={start}
                max={end}
                value={t ?? start}
                onChange={(e) => {
                  setPlaying(false);
                  setT(Number(e.target.value));
                }}
                className="flex-1 accent-[#024BAB]"
              />
              <b className="w-20 text-right text-sm">{clock(t ?? start)}</b>
            </div>
          )}
        </>
      )}
    </div>
  );
}
