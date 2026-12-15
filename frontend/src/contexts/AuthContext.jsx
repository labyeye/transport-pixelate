import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
} from "react";
import { api, post, get, tokens } from "@/services/api";
const Ctx = createContext(null);
export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(true);
  const accept = (d) => {
    tokens.setAccess(d.accessToken);
    tokens.setRefresh(d.refreshToken);
    setUser(d.user);
  };
  useEffect(() => {
    tokens.onExpired(() => {
      tokens.setAccess(null);
      setUser(null);
    });
    // Restore the session from the HttpOnly refresh cookie (SEC-08).
    api("/auth/refresh", { method: "POST", body: {} })
      .then(async (r) => {
        tokens.setAccess(r.data.accessToken);
        setUser((await get("/auth/me")).data);
      })
      .catch(() => {})
      .finally(() => setLoading(false));
  }, []);
  const login = useCallback(async (email, password) => {
    const d = (await post("/auth/login", { email, password })).data;
    if (d?.requires2FA) return d;
    accept(d);
    return undefined;
  }, []);
  const loginWith2FA = useCallback(
    async (tempToken, code) =>
      accept((await post("/auth/2fa/verify", { tempToken, code })).data),
    [],
  );
  const register = useCallback(
    async (b) => accept((await post("/auth/register", b)).data),
    [],
  );
  // Replaces the cached profile, e.g. once the onboarding wizard returns the updated user.
  const updateUser = useCallback((u) => setUser(u), []);
  const logout = useCallback(async () => {
    try {
      await post("/auth/logout");
    } catch {
      /* already signed out */
    }
    tokens.setAccess(null);
    tokens.setRefresh(null);
    setUser(null);
  }, []);
  const can = useCallback((p) => !!user?.permissions.includes(p), [user]);
  return (
    <Ctx.Provider value={{ user, loading, login, loginWith2FA, register, updateUser, logout, can }}>
      {children}
    </Ctx.Provider>
  );
}
export function useAuth() {
  const c = useContext(Ctx);
  if (!c) throw new Error("useAuth must be used within <AuthProvider>");
  return c;
}
