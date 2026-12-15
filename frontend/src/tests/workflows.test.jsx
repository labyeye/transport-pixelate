import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";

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
vi.mock("socket.io-client", () => ({ io: () => ({ on() {}, off() {}, close() {} }) }));

const memoryStorage = () => {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
    clear: () => m.clear(),
  };
};

describe("critical web workflows (QA-01, QA-02)", () => {
  beforeEach(() => {
    vi.stubGlobal("localStorage", memoryStorage());
    vi.stubGlobal("crypto", { randomUUID: () => "uuid-1" });
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("TermsGate blocks access when termsAcceptedAt is null and unlocks on accept", async () => {
    let accepted = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url, opts) => {
        const p = new URL(url, "http://x").pathname.replace(/^\/api\/v1/, "");
        if (p === "/auth/refresh")
          return {
            ok: true,
            status: 200,
            json: async () => ({ success: true, data: { accessToken: "tok" } }),
          };
        if (p === "/auth/me")
          return {
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              data: {
                id: "u1",
                name: "Owner",
                role: "owner",
                onboarded: true,
                termsAcceptedAt: accepted ? "2026-01-01T00:00:00Z" : null,
                permissions: ["vehicles:read"],
              },
            }),
          };
        if (p === "/auth/accept-terms" && opts?.method === "POST") {
          accepted = true;
          return {
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              data: {
                termsAcceptedAt: "2026-01-01T00:00:00Z",
                termsVersion: "2026-01",
              },
            }),
          };
        }
        if (p === "/dashboard")
          return {
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              data: {
                vehicles: { total: 1 },
                drivers: { total: 1 },
                trips: { today: 0 },
                maintenance: { open: 0, inWorkshop: 0, dueThisWeek: 0 },
                expiries: [],
              },
            }),
          };
        return {
          ok: true,
          status: 200,
          json: async () => ({ success: true, data: [] }),
        };
      }),
    );

    window.history.pushState({}, "", "/");
    const { default: App } = await import("../App.jsx");
    render(<App />);

    await waitFor(() =>
      expect(
        screen.getByText(/Terms of Service & Privacy Notice/i),
      ).toBeTruthy(),
    );
    fireEvent.click(screen.getByRole("button", { name: /Accept & Continue/i }));
    await waitFor(() =>
      expect(screen.getByText(/Transport operations/i)).toBeTruthy(),
    );
  });

  it("FE-06: blocks unauthorized deep-link without calling restricted API", async () => {
    const fetchMock = vi.fn(async (url) => {
      const p = new URL(url, "http://x").pathname.replace(/^\/api\/v1/, "");
      if (p === "/auth/refresh")
        return {
          ok: true,
          status: 200,
          json: async () => ({ success: true, data: { accessToken: "tok" } }),
        };
      if (p === "/auth/me")
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            data: {
              id: "u2",
              name: "Staff",
              role: "dispatcher",
              onboarded: true,
              termsAcceptedAt: "2026-01-01T00:00:00Z",
              permissions: ["vehicles:read", "trips:read"],
            },
          }),
        };
      return {
        ok: true,
        status: 200,
        json: async () => ({ success: true, data: [] }),
      };
    });
    vi.stubGlobal("fetch", fetchMock);

    window.history.pushState({}, "", "/billing");
    const { default: App } = await import("../App.jsx");
    render(<App />);

    await waitFor(() =>
      expect(screen.getByText(/Access restricted/i)).toBeTruthy(),
    );
    const billingCalls = fetchMock.mock.calls.filter(([u]) =>
      String(u).includes("/billing/"),
    );
    expect(billingCalls).toEqual([]);
  });

  it("FE-03: Modal renders Radix dialog semantics and closes on Escape", async () => {
    const { Modal } = await import("../components/common/Modal.jsx");
    const onClose = vi.fn();
    render(
      <Modal title="Edit Item" onClose={onClose}>
        <p>Body</p>
      </Modal>,
    );
    const dlg = screen.getByRole("dialog");
    expect(dlg).toBeTruthy();
    expect(screen.getByText("Edit Item")).toBeTruthy();
    fireEvent.keyDown(dlg, { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
  });

  it("FE-04: AsyncSelect queries server search and selects item", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        data: [{ _id: "r1", code: "R-10", name: "North Loop" }],
      }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    const { AsyncSelect } = await import("../components/common/AsyncSelect.jsx");
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const onChange = vi.fn();

    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <AsyncSelect
            endpoint="/routes"
            value=""
            placeholder="Pick route"
            getLabel={(r) => `${r.code} · ${r.name}`}
            onChange={onChange}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("combobox"));
    await waitFor(() =>
      expect(screen.getByText("R-10 · North Loop")).toBeTruthy(),
    );
    fireEvent.click(screen.getByText("R-10 · North Loop"));
    expect(onChange).toHaveBeenCalledWith(
      "r1",
      expect.objectContaining({ _id: "r1", code: "R-10" }),
    );
  });
});
