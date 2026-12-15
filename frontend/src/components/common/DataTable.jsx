import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  ChevronLeft,
  ChevronRight,
} from "lucide-react";
import { FadeIn } from "@/components/motion/FadeIn";

export function DataTable({
  columns,
  rows,
  loading,
  meta,
  onPage,
  empty,
  sortBy,
  sortDir,
  onSort,
  selectedIds,
  onToggleSelect,
  onToggleAll,
}) {
  if (loading) {
    return (
      <div className="rounded-lg overflow-hidden border-2 border-black bg-white">
        {[0, 1, 2, 3, 4].map((i) => (
          <div
            key={i}
            className="h-12 border-b border-black/10 last:border-0 animate-pulse bg-[#024BAB]/[0.03]"
          />
        ))}
      </div>
    );
  }
  if (!rows.length) return <>{empty}</>;

  const selectable = Boolean(selectedIds && onToggleSelect);
  const allSelected =
    selectable && rows.length > 0 && rows.every((r) => selectedIds.has(r._id));

  return (
    <FadeIn distance={8}>
      <div className="rounded-lg border-2 border-black bg-white overflow-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b-2 border-black bg-[#F0F6FF]">
              {selectable && (
                <th className="w-10 px-3 py-3 text-left">
                  <input
                    type="checkbox"
                    aria-label="Select all rows"
                    checked={allSelected}
                    onChange={() => onToggleAll?.(rows)}
                    className="w-4 h-4 accent-[#024BAB]"
                  />
                </th>
              )}
              {columns.map((c) => {
                const canSort = Boolean(c.sortKey && onSort);
                const active = canSort && sortBy === c.sortKey;
                const Icon = !active
                  ? ArrowUpDown
                  : sortDir === "asc"
                    ? ArrowUp
                    : ArrowDown;
                return (
                  <th
                    key={c.header}
                    className="px-4 py-3 text-left text-xs font-bold text-black uppercase tracking-wider whitespace-nowrap"
                  >
                    {canSort ? (
                      <button
                        type="button"
                        onClick={() =>
                          onSort(
                            c.sortKey,
                            active && sortDir === "asc" ? "desc" : "asc",
                          )
                        }
                        className="inline-flex items-center gap-1 hover:text-[#024BAB]"
                      >
                        <span>{c.header}</span>
                        <Icon className="w-3.5 h-3.5" />
                      </button>
                    ) : (
                      c.header
                    )}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr
                key={r._id}
                className={`border-b border-black/10 last:border-0 hover:bg-[#F0F6FF] transition-colors ${i % 2 ? "bg-gray-50/50" : ""}`}
              >
                {selectable && (
                  <td className="px-3 py-3">
                    <input
                      type="checkbox"
                      aria-label={`Select row ${i + 1}`}
                      checked={selectedIds.has(r._id)}
                      onChange={() => onToggleSelect(r._id)}
                      className="w-4 h-4 accent-[#024BAB]"
                    />
                  </td>
                )}
                {columns.map((c) => (
                  <td
                    key={c.header}
                    className={`px-4 py-3 text-black ${c.className ?? ""}`}
                  >
                    {c.cell(r)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {meta && meta.pages > 1 && (
        <div className="flex items-center justify-between mt-3 text-sm font-semibold">
          <span className="text-muted-foreground">{meta.total} total</span>
          <div className="flex items-center gap-2">
            <button
              disabled={meta.page <= 1}
              onClick={() => onPage(meta.page - 1)}
              className="rounded-lg border-2 border-black bg-white p-1.5 disabled:opacity-40"
            >
              <ChevronLeft className="w-4 h-4" />
            </button>
            <span>
              Page {meta.page} of {meta.pages}
            </span>
            <button
              disabled={meta.page >= meta.pages}
              onClick={() => onPage(meta.page + 1)}
              className="rounded-lg border-2 border-black bg-white p-1.5 disabled:opacity-40"
            >
              <ChevronRight className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}
    </FadeIn>
  );
}
export function EmptyState({ icon: Icon, title, message, action }) {
  return (
    <div className="rounded-lg border-2 border-dashed border-black/40 bg-white p-10 flex flex-col items-center text-center gap-2">
      <div className="w-12 h-12 rounded-lg border-2 border-black bg-[#024BAB]/10 flex items-center justify-center">
        <Icon className="w-6 h-6 text-[#024BAB]" />
      </div>
      <p className="font-bold text-black">{title}</p>
      <p className="text-sm text-muted-foreground max-w-sm">{message}</p>
      {action && <div className="mt-2">{action}</div>}
    </div>
  );
}
