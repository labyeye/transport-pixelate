import { useEffect } from "react";
import { useLocation, useNavigate } from "react-router-dom";

const KEY = "nesto-connect";

/** Remembers the Nesto permission page while the person signs in. */
export const rememberNestoReturn = (path) => sessionStorage.setItem(KEY, path);
export const clearNestoReturn = () => sessionStorage.removeItem(KEY);

/** After sign-in, goes back to the Nesto permission page that asked for it. */
export function useNestoReturn(isAuthenticated) {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  useEffect(() => {
    const path = sessionStorage.getItem(KEY);
    if (isAuthenticated && path && pathname !== "/connect-nesto") navigate(path, { replace: true });
  }, [isAuthenticated, pathname, navigate]);
}
