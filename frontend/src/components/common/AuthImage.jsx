import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { fetchBlob } from "@/services/api";

/** Pictures have no public URL, so they are fetched with the session and shown from memory. */
export function AuthImage({ path, version, alt, className = "", fallback = null }) {
  const { data: blob } = useQuery({
    queryKey: ["image", path, version],
    enabled: !!path,
    staleTime: Infinity,
    retry: false,
    queryFn: () => fetchBlob(path),
  });
  const [src, setSrc] = useState(null);
  useEffect(() => {
    if (!blob) return setSrc(null);
    const url = URL.createObjectURL(blob);
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [blob]);
  return src ? <img src={src} alt={alt} className={className} /> : fallback;
}

export function PersonPhoto({ person, size = 40 }) {
  const initials = (person?.name ?? "?").split(" ").map((p) => p[0]).slice(0, 2).join("").toUpperCase();
  const style = { width: size, height: size, fontSize: size / 2.8 };
  return (
    <span className="inline-flex shrink-0 overflow-hidden rounded-full border-2 border-black bg-[#024BAB] text-white font-bold" style={style}>
      <AuthImage
        path={person?.photo?.mimeType ? `/drivers/${person._id}/photo` : null}
        version={person?.photo?.updatedAt}
        alt={person?.name}
        className="h-full w-full object-cover"
        fallback={<span className="m-auto">{initials}</span>}
      />
    </span>
  );
}
