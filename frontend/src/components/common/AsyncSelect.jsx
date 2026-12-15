import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown, Search, X } from "lucide-react";
import { get } from "@/services/api";

/**
 * Searchable async combobox backed by a paginated backend endpoint (`?search=&limit=25`).
 * Replaces fixed `limit=100` <select> pickers so large fleets/rosters remain reachable.
 */
export function AsyncSelect({
  value,
  onChange,
  endpoint,
  params = {},
  getLabel,
  getSublabel,
  placeholder = "Select...",
  searchPlaceholder = "Type to search...",
  clearLabel = "Clear selection",
  allowClear = true,
  required = false,
  initialLabel = "",
  className = "",
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [debounced, setDebounced] = useState("");
  const [pickedLabel, setPickedLabel] = useState(initialLabel);
  const wrapRef = useRef(null);

  useEffect(() => {
    const id = setTimeout(() => setDebounced(query.trim()), 200);
    return () => clearTimeout(id);
  }, [query]);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target)) setOpen(false);
    };
    const onKey = (e) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const { data, isFetching } = useQuery({
    queryKey: ["async-select", endpoint, params, debounced],
    queryFn: async () =>
      (
        await get(endpoint, {
          ...params,
          limit: 25,
          ...(debounced ? { search: debounced } : {}),
        })
      ).data,
    enabled: open || Boolean(value && !pickedLabel),
    staleTime: 30_000,
  });

  const items = Array.isArray(data) ? data : [];
  const match = items.find((item) => item._id === value);
  const display = match
    ? getLabel(match)
    : value
      ? pickedLabel || initialLabel || "Selected"
      : placeholder;

  return (
    <div ref={wrapRef} className={`relative ${className}`}>
      <div className="flex items-center border-2 border-black bg-white">
        <button
          type="button"
          role="combobox"
          aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
          className={`flex-1 flex items-center justify-between gap-2 px-3 py-2 text-sm text-left font-medium min-w-0 ${
            value ? "text-black" : "text-gray-500"
          }`}
        >
          <span className="truncate">{display}</span>
          <ChevronDown className="w-4 h-4 shrink-0 text-gray-600" />
        </button>
        {allowClear && value && (
          <button
            type="button"
            aria-label={clearLabel}
            onClick={() => {
              setPickedLabel("");
              onChange("", null);
            }}
            className="px-2 py-2 text-gray-500 hover:text-black border-l border-black/15"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        )}
      </div>
      {required && (
        <input
          tabIndex={-1}
          aria-hidden="true"
          required
          value={value || ""}
          onChange={() => {}}
          className="sr-only"
        />
      )}
      {open && (
        <div className="absolute left-0 right-0 mt-1 z-[70] border-2 border-black bg-white rounded-md shadow-lg overflow-hidden">
          <div className="flex items-center gap-2 px-2.5 py-2 border-b border-black/15 bg-[#F0F6FF]">
            <Search className="w-3.5 h-3.5 shrink-0 text-gray-600" />
            <input
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={searchPlaceholder}
              className="w-full text-xs bg-transparent outline-none font-medium"
            />
          </div>
          <div className="max-h-52 overflow-auto divide-y divide-black/10">
            {allowClear && value && (
              <button
                type="button"
                onClick={() => {
                  setPickedLabel("");
                  onChange("", null);
                  setOpen(false);
                }}
                className="w-full text-left px-3 py-2 text-xs font-semibold text-gray-600 hover:bg-[#F0F6FF]"
              >
                {clearLabel}
              </button>
            )}
            {isFetching && !items.length && (
              <div className="px-3 py-3 text-xs text-gray-500">Searching...</div>
            )}
            {!isFetching && !items.length && (
              <div className="px-3 py-3 text-xs text-gray-500">No matches</div>
            )}
            {items.map((item) => {
              const sub = getSublabel?.(item);
              const selected = item._id === value;
              return (
                <button
                  key={item._id}
                  type="button"
                  onClick={() => {
                    setPickedLabel(getLabel(item));
                    onChange(item._id, item);
                    setOpen(false);
                    setQuery("");
                  }}
                  className={`w-full text-left px-3 py-2 text-xs hover:bg-[#F0F6FF] ${
                    selected ? "bg-[#024BAB]/10 font-bold" : ""
                  }`}
                >
                  <div className="text-black truncate">{getLabel(item)}</div>
                  {sub && (
                    <div className="text-[11px] text-gray-500 truncate">
                      {sub}
                    </div>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
