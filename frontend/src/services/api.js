// Unified API client (SEC-08 HttpOnly cookie refresh + FE-07 shared fetch helper with timeout & expiry).
const BASE = import.meta.env.VITE_API_URL ?? "/api/v1";
const DEFAULT_TIMEOUT_MS = 20_000;
let accessToken = null;
let onSessionExpired = () => {};

export const tokens = {
  setAccess: (t) => (accessToken = t),
  getAccess: () => accessToken,
  // Refresh tokens live in an HttpOnly cookie on the server (SEC-08), never in localStorage.
  getRefresh: () => null,
  setRefresh: () => {},
  onExpired: (fn) => (onSessionExpired = fn),
};

export class ApiError extends Error {
  status;
  errors;
  constructor(status, message, errors) {
    super(message);
    this.status = status;
    this.errors = errors;
  }
}

const timeoutSignal = (ms) =>
  typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
    ? AbortSignal.timeout(ms)
    : undefined;

// The refresh cookie works once: a second request with the same one reads as theft and signs the user out.
// So one refresh at a time in this tab, and (Web Locks) across tabs, where the next tab sends the new cookie.
const oneTabAtATime = (fn) => (navigator.locks ? navigator.locks.request("nt-refresh", fn) : fn());

let refreshing = null;
export async function refresh() {
  refreshing ??= oneTabAtATime(() => fetch(`${BASE}/auth/refresh`, {
    method: "POST",
    credentials: "include",
    headers: {
      "Content-Type": "application/json",
      "X-Requested-With": "fetch",
    },
    body: JSON.stringify({}),
    signal: timeoutSignal(DEFAULT_TIMEOUT_MS),
  }))
    .then(async (r) => {
      if (!r.ok) return false;
      const j = await r.json();
      accessToken = j.data.accessToken;
      return true;
    })
    .catch(() => false)
    .finally(() => {
      refreshing = null;
    });
  return refreshing;
}

async function fetchWithAuth(url, buildInit, { skipAuthRefresh = false, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const exec = () => {
    const init = buildInit();
    return fetch(url, {
      credentials: "include",
      signal: timeoutSignal(timeoutMs),
      ...init,
      headers: {
        "X-Requested-With": "fetch",
        ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
        ...(init.headers ?? {}),
      },
    });
  };
  let res;
  try {
    res = await exec();
  } catch (err) {
    throw new ApiError(0, err?.name === "TimeoutError" ? "Request timed out" : "Network error");
  }
  if (res.status === 401 && !skipAuthRefresh && (await refresh())) {
    res = await exec();
  }
  if (res.status === 401 && !skipAuthRefresh) {
    onSessionExpired();
  }
  return res;
}

export async function api(path, opts = {}) {
  const qs = opts.query
    ? "?" +
      new URLSearchParams(
        Object.entries(opts.query)
          .filter(([, v]) => v !== undefined && v !== "")
          .map(([k, v]) => [k, String(v)]),
      ).toString()
    : "";
  const res = await fetchWithAuth(
    `${BASE}${path}${qs}`,
    () => ({
      method: opts.method ?? "GET",
      headers: { "Content-Type": "application/json" },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    }),
    { skipAuthRefresh: path.startsWith("/auth/") },
  );
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new ApiError(
      res.status,
      json.message ?? "Request failed",
      json.errors,
    );
  }
  return json;
}
export const get = (p, query) => api(p, { query });
export const post = (p, body) => api(p, { method: "POST", body });
export const put = (p, body) => api(p, { method: "PUT", body });
export const patch = (p, body) => api(p, { method: "PATCH", body });
export const del = (p) => api(p, { method: "DELETE" });

// Multipart upload (FormData). Browser sets boundary automatically.
export async function upload(path, form, method = "POST") {
  const res = await fetchWithAuth(
    `${BASE}${path}`,
    () => ({ method, body: form }),
    { timeoutMs: 60_000 },
  );
  const json = await res.json().catch(() => ({}));
  if (!res.ok)
    throw new ApiError(
      res.status,
      json.message ?? "Upload failed",
      json.errors,
    );
  return json;
}

// A private picture as a Blob (see AuthImage).
export async function fetchBlob(path) {
  const res = await fetchWithAuth(`${BASE}${path}`, () => ({}));
  if (!res.ok) throw new ApiError(res.status, "Could not load the picture");
  return res.blob();
}

// Authenticated file fetch: files have no public URL, so the browser gets a blob via the API.
export async function openFile(
  path,
  { download = false, name = "document" } = {},
) {
  const res = await fetchWithAuth(
    `${BASE}${path}${download ? "?download=1" : ""}`,
    () => ({}),
    { timeoutMs: 60_000 },
  );
  if (!res.ok) throw new ApiError(res.status, "Could not open the file");
  const url = URL.createObjectURL(await res.blob());
  if (download) {
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    a.click();
  } else window.open(url, "_blank", "noopener");
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

// Authenticated download of a generated file (e.g. a CSV).
export async function downloadFile(path, filename, body) {
  const init = body
    ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }
    : {};
  const res = await fetchWithAuth(`${BASE}${path}`, () => init, { timeoutMs: 60_000 });
  if (!res.ok) {
    const j = await res.json().catch(() => ({}));
    throw new ApiError(res.status, j.message ?? "Download failed", j.errors);
  }
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
