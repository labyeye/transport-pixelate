// Mounts every routed page with a mocked API and fails on any runtime error (undefined component,
// bad import, crash on empty data). `vite build` cannot catch these.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

vi.mock("react-leaflet", () => {
  const Stub = ({ children }) => <div data-testid="map">{children}</div>;
  const Null = () => null;
  return {
    MapContainer: Stub,
    TileLayer: Null,
    CircleMarker: Stub,
    Polyline: Null,
    Tooltip: Null,
    useMap: () => ({ setView() {}, fitBounds() {}, getZoom: () => 4 }),
    useMapEvents: () => null,
  };
});
vi.mock("socket.io-client", () => ({ io: () => ({ on() {}, close() {} }) }));

const ALL = [
  "vehicles",
  "drivers",
  "routes",
  "trips",
  "tracking",
  "maintenance",
  "expenses",
  "reports",
  "documents",
  "consignments",
].flatMap((x) => [`${x}:read`, `${x}:write`]);
const PERMS = [
  ...ALL,
  "trips:dispatch",
  "trips:operate",
  "passengers:read",
  "passengers:write",
  "tracking:write",
  "expenses:approve",
  "documents:verify",
  "billing:read",
  "billing:write",
  "settings:write",
  "requests:create",
  "requests:review",
  "drivers:private",
];
const USER = {
  id: "u1",
  name: "Test Owner",
  email: "o@x.com",
  role: "owner",
  organization: "o1",
  onboarded: true,
  permissions: PERMS,
};
const page = { page: 1, limit: 15, total: 0, pages: 1 };
const DASH = {
  vehicles: {
    total: 3,
    available: 1,
    assigned: 1,
    onTrip: 1,
    maintenance: 0,
    outOfService: 0,
  },
  drivers: { total: 2, onDuty: 1, onLeave: 0 },
  trips: {
    today: 2,
    scheduled: 1,
    inProgress: 1,
    delayed: 0,
    completed: 0,
    cancelled: 0,
  },
  maintenance: { open: 1, inWorkshop: 0, dueThisWeek: 0 },
  requests: { pending: 3 },
  costs: { fuel: 1000, expenses: 200, maintenance: 0, pendingExpenses: 1 },
  expiries: [],
};

const LR = {
  _id: "c1",
  lrNumber: "LR-00001",
  date: "2030-03-04",
  status: "booked",
  consignor: { name: "Alpha <b>Traders</b>", place: "Bhopal" },
  consignee: { name: "Beta Stores", place: "Indore" },
  items: [{ name: "Cement", hsn: "2523", quantity: 100, unit: "BAG", taxableAmount: 60000, gstRate: 18 }],
  invoice: { number: "INV-1", date: "2030-03-04" },
  freight: { amount: 5000, advance: 1000, terms: "to_pay" },
  totals: { total: 70800 },
  eway: null,
  ewayState: "missing",
  history: [{ action: "booked", at: "2030-03-04T05:00:00Z" }],
};

function route(url) {
  const u = new URL(url, "http://x");
  const p = u.pathname.replace(/^\/api\/v1/, "");
  if (p === "/auth/refresh")
    return { data: { accessToken: "a", refreshToken: "r" } };
  if (p === "/auth/me") return { data: USER };
  if (p === "/dashboard") return { data: DASH };
  if (p === "/billing/config")
    return {
      data: {
        currency: "INR",
        razorpay: { enabled: false, keyId: null, webhook: false },
      },
    };
  if (p === "/billing/outstanding")
    return {
      data: {
        rows: [],
        totals: { balance: 0, current: 0, d1_30: 0, d31_60: 0, d61_plus: 0 },
      },
    };
  if (p === "/settings/organization")
    return {
      data: {
        name: "Demo School",
        category: "school",
        currency: "INR",
        timezone: "Asia/Kolkata",
        gpsRetentionDays: 90,
        modules: {
          fuelExpenses: true,
          passengerManifest: true,
          billing: false,
          parentAccess: false,
        },
      },
    };
  if (p === "/reports")
    return {
      data: [
        {
          key: "trips_daily",
          label: "Daily trip report",
          group: "Trips",
          usesDateRange: true,
        },
      ],
    };
  if (p === "/reports/trips_daily")
    return {
      data: {
        columns: [
          { key: "group", label: "Date", type: "date" },
          { key: "total", label: "Total trips", type: "number" },
        ],
        rows: [{ group: "2030-03-04", total: 2 }],
        totals: { group: "Total", total: 2 },
        notes: ["A note"],
        generatedAt: new Date().toISOString(),
        range: {
          from: "2030-03-01",
          to: "2030-03-31",
          timezone: "Asia/Kolkata",
        },
      },
      meta: { page: 1, pages: 1, total: 1 },
    };
  if (p === "/alerts/settings") return { data: { speedLimitKmh: 60 } };
  if (p === "/subscription")
    return {
      data: {
        subscription: {
          tier: "pro",
          isTrial: true,
          ok: true,
          daysLeft: 12,
          endsAt: "2030-03-31T00:00:00.000Z",
          vehicleLimit: 10,
        },
        usage: { vehicles: 3 },
        features: { whatsapp: true, billing: true, parentAccess: true },
        plans: {
          basic: { label: "Web + Mobile", ratePerVehicle: 15000 },
          pro: { label: "Web + Mobile + WhatsApp", ratePerVehicle: 25000 },
        },
        gstRate: 18,
        paymentsConfigured: false,
      },
    };
  if (p === "/subscription/quote")
    return {
      data: { rate: 25000, gstRate: 18, subtotal: 250000, gstAmount: 45000, total: 295000, bonusMonths: 0 },
    };
  if (p === "/documents/summary")
    return {
      data: {
        expired: 0,
        expiringSoon: 0,
        valid: 0,
        awaitingVerification: 0,
        soonDays: 30,
      },
    };
  if (p === "/documents/settings/reminders")
    return { data: { days: [30, 15, 7] } };
  if (p === "/maintenance/due")
    return { data: { scheduled: [], services: [] } };
  if (p === "/tracking/vehicles") return { data: [], sourceConfigured: false };
  if (p === "/tracking/devices") return { data: [], providers: ["generic"] };
  if (p === "/notifications/unread-count") return { data: { count: 2 } };
  if (p === "/notifications/preferences")
    return { data: { mutedChannels: [], email: "o@x.com", phone: "" } };
  if (p === "/notifications/settings")
    return {
      data: {
        events: [
          {
            event: "trip_started",
            label: "Trip started",
            severity: "info",
            enabled: true,
            channels: ["in_app"],
            roles: ["owner"],
          },
        ],
        channels: [
          {
            key: "email",
            label: "Email",
            configured: false,
            implemented: true,
            enabled: false,
          },
        ],
        roles: ["owner"],
      },
    };
  if (
    p === "/notifications/templates" ||
    p === "/trip-schedules" ||
    p === "/notifications/deliveries"
  )
    return { data: [], meta: page };
  if (p === "/vehicles/v1")
    return { data: { _id: "v1", registrationNumber: "MP04AB1234", make: "Tata", model: "407", status: "available", photos: [{ _id: "p1", label: "front" }] } };
  if (p === "/drivers/d1")
    return { data: { _id: "d1", name: "Ramesh Kumar", phone: "9000000001", staffRole: "driver", status: "active" } };
  if (p === "/drivers/d1/activity") return { data: { trips: [], consignments: [], completed: 0, delivered: 0 } };
  if (p === "/consignments/summary")
    return { data: { booked: 1, inTransit: 0, ewayMissing: 1, ewayExpiring: 0, ewayExpired: 0 } };
  if (p === "/consignments/c1") return { data: { ...LR, ewayIssues: ["Consignee PIN code is missing"], transporter: { name: "Demo" } } };
  if (p === "/consignments") return { data: [LR], meta: { ...page, total: 1 } };
  if (/^\/tracking\/(vehicles|drivers)\/\w+\/day$/.test(p))
    return { data: { path: [], events: [], totalDistance: 0, stoppedMinutes: 0, movingMinutes: 0 } };
  return { data: [], meta: page };
}

const memoryStorage = () => {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
    clear: () => m.clear(),
  };
};

beforeEach(() => {
  vi.stubGlobal("localStorage", memoryStorage()); // Node 25's built-in localStorage shadows jsdom's
  localStorage.setItem("nt_refresh", "r");
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url) => ({
      ok: true,
      status: 200,
      json: async () => ({ success: true, ...route(String(url)) }),
    })),
  );
  vi.stubGlobal("crypto", { randomUUID: () => "uuid-uuid-uuid" });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ROUTES = [
  ["/", /Transport operations/],
  ["/vehicles", /Fleet/],
  ["/drivers", /Drivers & transport staff/],
  ["/routes", /Routes & stops/],
  ["/trips", /Trips & dispatch/],
  ["/tracking", /Live tracking/],
  ["/passengers", /Passengers/],
  ["/maintenance", /Maintenance/],
  ["/fuel-expenses", /Fuel & expenses/],
  ["/documents", /Documents & expiry/],
  ["/notifications", /What gets sent/],
  ["/requests", /Transport requests/],
  ["/reports", /Reports & analytics/],
  ["/settings", /Organization, people and security/],
  ["/billing", /Transport fees & billing/],
  ["/subscription", /Priced per active vehicle/],
  ["/alerts", /Alerts & geofences/],
  ["/consignments", /Goods & e-way bills/],
  ["/vehicles/v1", /MP04AB1234/],
  ["/drivers/d1", /Ramesh Kumar/],
  ["/forgot-password", /Reset your password/],
];

describe("every page renders against mocked API data", () => {
  for (const [path, heading] of ROUTES) {
    it(path, async () => {
      const errors = [];
      const spy = vi
        .spyOn(console, "error")
        .mockImplementation((...a) => errors.push(a.map(String).join(" ")));
      window.history.pushState({}, "", path);
      const { default: App } = await import("../App.jsx");
      render(<App />);
      await waitFor(
        () => expect(screen.getAllByText(heading).length).toBeGreaterThan(0),
        { timeout: 8000 },
      );
      // signed-in pages show every module the user may access in the sidebar
      if (!path.includes("password")) {
        expect(screen.getAllByText("Live Tracking").length).toBeGreaterThan(0);
        expect(screen.getAllByText("Notifications").length).toBeGreaterThan(0);
      }
      spy.mockRestore();
      expect(
        errors.filter(
          (e) =>
            !/act\(|not wrapped|ReactDOMTestUtils|validateDOMNesting/.test(e),
        ),
      ).toEqual([]);
    });
  }

  it("opens a consignment and prints it without letting typed text become HTML", async () => {
    window.history.pushState({}, "", "/consignments");
    const { default: App } = await import("../App.jsx");
    render(<App />);
    fireEvent.click(await screen.findByText("LR-00001", {}, { timeout: 8000 }));
    await screen.findByText("Consignee PIN code is missing");
    expect(screen.getByText("Download portal file").disabled).toBe(true);
    const { lorryReceiptHTML } = await import("../lib/lorryReceipt.js");
    const html = lorryReceiptHTML(LR);
    expect(html).toContain("Alpha &lt;b&gt;Traders");
    expect(html).not.toContain("<b>Traders");
  });

  it("shows the drivers board and a recorded day", async () => {
    window.history.pushState({}, "", "/drivers/d1");
    const { default: App } = await import("../App.jsx");
    render(<App />);
    for (const t of ["Documents", "Duty register", "Trips & goods", "Route history"])
      fireEvent.click(await screen.findByRole("tab", { name: t }, { timeout: 8000 }));
    const { pointAt } = await import("../components/common/DayTimeline.jsx");
    const path = [[1, 1, 100], [2, 2, 200], [3, 3, 300]];
    expect([50, 200, 299, 999].map((t) => pointAt(path, t)[0])).toEqual([1, 2, 2, 3]);
  });

  it("dashboard shows trip, maintenance and cost cards", async () => {
    window.history.pushState({}, "", "/");
    const { default: App } = await import("../App.jsx");
    render(<App />);
    for (const t of [
      "Trips today",
      "Open maintenance",
      "Fuel this month",
      "Pending expenses",
      "Requests to review",
    ])
      await waitFor(() => expect(screen.getByText(t)).toBeTruthy());
  });
});
