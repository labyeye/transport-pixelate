import { useRef } from "react";
import { Camera } from "lucide-react";

/** Opens the camera on a phone and the file picker on a computer. */
export function PhotoButton({ label = "Add photo", busy, onFile }) {
  const input = useRef(null);
  return (
    <>
      <input
        ref={input}
        type="file"
        accept="image/jpeg,image/png,image/webp"
        className="hidden"
        aria-label={label}
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) onFile(f);
          e.target.value = "";
        }}
      />
      <button
        type="button"
        disabled={busy}
        onClick={() => input.current?.click()}
        className="inline-flex items-center gap-1.5 border-2 border-black bg-white px-3 py-1.5 text-xs font-bold hover:bg-[#024BAB]/10 disabled:opacity-50"
      >
        <Camera className="w-3.5 h-3.5" /> {busy ? "Uploading…" : label}
      </button>
    </>
  );
}
