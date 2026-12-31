import { lazy, Suspense, useState } from "react";
import { BrowserRouter, Link, Navigate, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AuthProvider, useAuth } from "@/contexts/AuthContext";
import { ToastProvider } from "@/hooks/use-toast";
import { CreditsProvider } from "@/contexts/CreditsContext";
import { getNavGroups } from "@/config/navigation";
import { post } from "@/services/api";
import AuthPage from "@/pages/AuthPage";
import { ForgotPasswordPage, ResetPasswordPage } from "@/pages/PasswordPages";
import { useUsageTracker } from "@/hooks/useUsageTracker";
import { useNestoReturn } from "@/hooks/useNestoReturn";
import { AppShellSkeleton } from "@/components/ui/content-skeleton";

const ConnectNestoPage = lazy(() => import("@/pages/ConnectNestoPage"));
const RegisterPage = lazy(() => import("@/pages/RegisterPage"));
const OnboardingPage = lazy(() => import("@/pages/OnboardingPage"));
const WelcomePage = lazy(() => import("@/pages/WelcomePage"));
const DashboardPage = lazy(() => import("@/pages/DashboardPage"));
const VehiclesPage = lazy(() => import("@/pages/VehiclesPage"));
const PassengersPage = lazy(() => import("@/pages/PassengersPage"));
const DriverDetailPage = lazy(() => import("@/pages/DriverDetailPage"));
const VehicleDetailPage = lazy(() => import("@/pages/VehicleDetailPage"));
const ConsignmentsPage = lazy(() => import("@/pages/ConsignmentsPage"));
const TrackingPage = lazy(() => import("@/pages/TrackingPage"));
const MaintenancePage = lazy(() => import("@/pages/MaintenancePage"));
const FuelExpensesPage = lazy(() => import("@/pages/FuelExpensesPage"));
const DocumentsPage = lazy(() => import("@/pages/DocumentsPage"));
const NotificationsPage = lazy(() => import("@/pages/NotificationsPage"));
const RequestsPage = lazy(() => import("@/pages/RequestsPage"));
const ReportsPage = lazy(() => import("@/pages/ReportsPage"));
const SettingsPage = lazy(() => import("@/pages/SettingsPage"));
const BillingPage = lazy(() => import("@/pages/BillingPage"));
const TripsPage = lazy(() => import("@/pages/TripsPage"));
const RoutesPage = lazy(() => import("@/pages/RoutesPage"));
const DriversPage = lazy(() => import("@/pages/DriversPage"));
const SubscriptionPage = lazy(() => import("@/pages/SubscriptionPage"));
const AlertsPage = lazy(() => import("@/pages/AlertsPage"));
const CreditsPage = lazy(() => import("@/pages/CreditsPage"));
const SupportPage = lazy(() => import("@/pages/SupportPage"));

const qc = new QueryClient({
  defaultOptions: {
    queries: { retry: 1, refetchOnWindowFocus: false, staleTime: 30_000 },
  },
});

function PageLoader() {
  return (
    <div className="min-h-screen flex items-center justify-center">
      <div className="w-6 h-6 border-2 border-[#024BAB] border-t-transparent rounded-full animate-spin" />
    </div>
  );
}

function TermsGate({ user, onAccepted }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const accept = async () => {
    setBusy(true);
    setErr("");
    try {
      const r = await post("/auth/accept-terms", { version: "2026-01" });
      onAccepted({
        ...user,
        termsAcceptedAt: r?.data?.termsAcceptedAt ?? new Date().toISOString(),
        termsVersion: r?.data?.termsVersion ?? "2026-01",
      });
    } catch (e) {
      setErr(e?.message || "Could not record acceptance");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="min-h-screen flex items-center justify-center bg-[#F0F6FF] p-4">
      <div className="max-w-md w-full rounded-lg border-2 border-black bg-white p-6 space-y-4">
        <h2 className="text-lg font-extrabold text-black">
          Terms of Service & Privacy Notice
        </h2>
        <p className="text-sm text-gray-700">
          Before continuing to NestTransport, please confirm you accept our
          Terms of Service, Data Processing Agreement, and Privacy Policy for
          fleet and passenger operations.
        </p>
        {err && <p className="text-xs font-bold text-red-600">{err}</p>}
        <button
          disabled={busy}
          onClick={accept}
          className="w-full rounded-lg border-2 border-black bg-[#024BAB] text-white font-bold py-2.5 text-sm disabled:opacity-50"
        >
          {busy ? "Saving..." : "Accept & Continue"}
        </button>
      </div>
    </div>
  );
}

function Protected({ permission, redirectHome, children }) {
  const { user, loading, can, updateUser } = useAuth();
  if (loading) return <PageLoader />;
  if (!user) return <Navigate to="/login" replace />;
  // Self-service sign-ups finish the company / fleet / plan wizard before using the app.
  if (!user.onboarded) return <Navigate to="/onboarding" replace />;
  // OPS-05: enforce explicit consent once the account requires terms acceptance.
  if (user.termsAcceptedAt === null)
    return <TermsGate user={user} onAccepted={updateUser} />;
  if (permission && !can(permission)) {
    if (redirectHome) {
      const first = getNavGroups(can)[0]?.items?.[0]?.href;
      if (first && first !== "/") return <Navigate to={first} replace />;
    }
    return (
      <div className="min-h-screen flex items-center justify-center bg-[#F0F6FF] p-4">
        <div className="max-w-md w-full rounded-lg border-2 border-black bg-white p-6 text-center space-y-3">
          <h2 className="text-lg font-extrabold text-black">
            Access restricted
          </h2>
          <p className="text-sm text-gray-600">
            Your role does not have permission ({permission}) to open this
            page.
          </p>
          <Link
            to="/notifications"
            className="inline-block rounded-lg border-2 border-black bg-[#024BAB] text-white px-4 py-2 text-sm font-bold"
          >
            Go to Notifications
          </Link>
        </div>
      </div>
    );
  }
  return <>{children}</>;
}

function AuthedOnly({ children }) {
  const { user, loading } = useAuth();
  if (loading) return null;
  return user ? <>{children}</> : <Navigate to="/login" replace />;
}
function RouteFallback() {
  const { user } = useAuth();
  return user ? <AppShellSkeleton /> : <PageLoader />;
}

function UsageTracker() {
  useUsageTracker();
  useNestoReturn(!!useAuth().user);
  return null;
}

export default function App() {
  return (
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <AuthProvider>
          <CreditsProvider>
            <BrowserRouter>
              <UsageTracker />
              <Suspense fallback={<RouteFallback />}>
                <Routes>
                  <Route path="/login" element={<AuthPage />} />
                  <Route path="/register" element={<RegisterPage />} />
                  <Route
                    path="/onboarding"
                    element={
                      <AuthedOnly>
                        <OnboardingPage />
                      </AuthedOnly>
                    }
                  />
                  <Route
                    path="/welcome"
                    element={
                      <AuthedOnly>
                        <WelcomePage />
                      </AuthedOnly>
                    }
                  />
                  <Route
                    path="/forgot-password"
                    element={<ForgotPasswordPage />}
                  />
                  <Route
                    path="/reset-password"
                    element={<ResetPasswordPage />}
                  />
                  <Route
                    path="/"
                    element={
                      <Protected permission="vehicles:read" redirectHome>
                        <DashboardPage />
                      </Protected>
                    }
                  />
                  <Route
                    path="/vehicles"
                    element={
                      <Protected permission="vehicles:read">
                        <VehiclesPage />
                      </Protected>
                    }
                  />
                  <Route
                    path="/drivers"
                    element={
                      <Protected permission="drivers:read">
                        <DriversPage />
                      </Protected>
                    }
                  />
                  <Route
                    path="/vehicles/:id"
                    element={
                      <Protected permission="vehicles:read">
                        <VehicleDetailPage />
                      </Protected>
                    }
                  />
                  <Route
                    path="/drivers/:id"
                    element={
                      <Protected permission="drivers:read">
                        <DriverDetailPage />
                      </Protected>
                    }
                  />
                  <Route
                    path="/consignments"
                    element={
                      <Protected permission="consignments:read">
                        <ConsignmentsPage />
                      </Protected>
                    }
                  />
                  <Route
                    path="/routes"
                    element={
                      <Protected permission="routes:read">
                        <RoutesPage />
                      </Protected>
                    }
                  />
                  <Route
                    path="/trips"
                    element={
                      <Protected permission="trips:read">
                        <TripsPage />
                      </Protected>
                    }
                  />
                  <Route
                    path="/passengers"
                    element={
                      <Protected permission="passengers:read">
                        <PassengersPage />
                      </Protected>
                    }
                  />
                  <Route
                    path="/tracking"
                    element={
                      <Protected permission="tracking:read">
                        <TrackingPage />
                      </Protected>
                    }
                  />
                  <Route
                    path="/maintenance"
                    element={
                      <Protected permission="maintenance:read">
                        <MaintenancePage />
                      </Protected>
                    }
                  />
                  <Route
                    path="/fuel-expenses"
                    element={
                      <Protected permission="expenses:read">
                        <FuelExpensesPage />
                      </Protected>
                    }
                  />
                  <Route
                    path="/documents"
                    element={
                      <Protected permission="vehicles:read">
                        <DocumentsPage />
                      </Protected>
                    }
                  />
                  <Route
                    path="/notifications"
                    element={
                      <Protected>
                        <NotificationsPage />
                      </Protected>
                    }
                  />
                  <Route
                    path="/requests"
                    element={
                      <Protected permission="requests:create">
                        <RequestsPage />
                      </Protected>
                    }
                  />
                  <Route
                    path="/reports"
                    element={
                      <Protected permission="reports:read">
                        <ReportsPage />
                      </Protected>
                    }
                  />
                  <Route
                    path="/settings"
                    element={
                      <Protected>
                        <SettingsPage />
                      </Protected>
                    }
                  />
                  <Route
                    path="/alerts"
                    element={
                      <Protected permission="tracking:read">
                        <AlertsPage />
                      </Protected>
                    }
                  />
                  <Route
                    path="/subscription"
                    element={
                      <Protected>
                        <SubscriptionPage />
                      </Protected>
                    }
                  />
                  <Route
                    path="/billing"
                    element={
                      <Protected permission="billing:read">
                        <BillingPage />
                      </Protected>
                    }
                  />
                  <Route
                    path="/credits"
                    element={
                      <Protected permission="billing:read">
                        <CreditsPage />
                      </Protected>
                    }
                  />
                  <Route
                    path="/support"
                    element={
                      <Protected>
                        <SupportPage />
                      </Protected>
                    }
                  />
                  <Route path="/connect-nesto" element={<ConnectNestoPage />} />
                  <Route path="*" element={<Navigate to="/" replace />} />
                </Routes>
              </Suspense>
            </BrowserRouter>
          </CreditsProvider>
        </AuthProvider>
      </ToastProvider>
    </QueryClientProvider>
  );
}
