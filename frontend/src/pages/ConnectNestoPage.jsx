import { useEffect, useState } from "react";
import { Navigate, useLocation, useSearchParams } from "react-router-dom";
import { useAuth } from "@/contexts/AuthContext";
import { Button } from "@/components/ui/button";
import { clearNestoReturn, rememberNestoReturn } from "@/hooks/useNestoReturn";
import { post } from "@/services/api";
import logo from "@/assets/logo_long.png";

const READS = [
  "Vehicles, their drivers and last known place",
  "Drivers: name, phone and duty",
  "Trips and delays",
  "Goods, LR and e-way bill status",
  "Vehicle papers and licences that expire soon",
];

/** Opened by Nesto (AI assistant). Allow sends a one-time code back to Nesto; no password is shared. */
export default function ConnectNestoPage() {
  const { user, loading, logout } = useAuth();
  const isAuthenticated = !!user;
  const location = useLocation();
  const [params] = useSearchParams();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const challenge = params.get("challenge") || "";
  const state = params.get("state") || "";
  // Another site must not show this page in a frame and trick people into pressing Allow.
  const framed = window.top !== window.self;

  useEffect(() => {
    if (isAuthenticated) clearNestoReturn();
  }, [isAuthenticated]);

  if (loading) return null;
  if (!isAuthenticated) {
    rememberNestoReturn(location.pathname + location.search);
    return <Navigate to="/login" replace />;
  }

  const allow = async () => {
    setBusy(true);
    setError("");
    try {
      // The API base ends in /v1, and the browser turns /v1/../nesto into /nesto.
      const { data } = await post("/../nesto/authorize", { challenge, state });
      window.location.replace(data.redirect);
    } catch (err) {
      setError(err.message || "Something went wrong. Please try again.");
      setBusy(false);
    }
  };

  return (
    <main className="min-h-screen bg-[#F0F6FF] flex items-center justify-center px-4 py-10">
      <div className="w-full max-w-md rounded-lg border-2 border-black bg-white p-6 shadow-[4px_4px_0px_#0a0a0a]">
        <img src={logo} alt="NestTransport" className="h-10 w-auto" />
        <h1 className="mt-5 text-xl font-bold">Allow Nesto to read your NestTransport data?</h1>
        <p className="mt-2 text-sm text-gray-600">
          Nesto is the AI assistant by Pixelate Nest. You are signed in as{" "}
          <strong className="text-black break-all">{user?.email}</strong>.
        </p>
        <h2 className="mt-5 text-sm font-bold">Nesto can read, as far as your role allows</h2>
        <ul className="mt-2 list-disc space-y-1 pl-5 text-sm">
          {READS.map((r) => (
            <li key={r}>{r}</li>
          ))}
        </ul>
        <h2 className="mt-5 text-sm font-bold">Nesto cannot</h2>
        <ul className="mt-2 list-disc space-y-1 pl-5 text-sm">
          <li>Add, change or delete anything</li>
          <li>Send WhatsApp messages, emails or calls</li>
          <li>See your password</li>
        </ul>
        <p className="mt-5 text-sm text-gray-600">
          The permission ends after 30 days. You can end it sooner in Nesto, under Settings.
        </p>
        <p role="alert" className="mt-3 text-sm font-medium text-red-700">
          {framed ? "Open this page in its own tab to continue." : error}
        </p>
        <div className="mt-4 flex flex-wrap gap-3">
          <Button onClick={allow} disabled={busy || framed}>
            {busy ? "Connecting" : "Allow"}
          </Button>
          <Button variant="outline" disabled={busy} onClick={() => window.location.assign("/")}>
            Cancel
          </Button>
          <Button variant="ghost" disabled={busy} onClick={() => logout()}>
            Use another account
          </Button>
        </div>
      </div>
    </main>
  );
}
