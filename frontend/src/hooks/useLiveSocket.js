import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { io } from "socket.io-client";
import { get, tokens } from "@/services/api";

const URL = import.meta.env.VITE_SOCKET_URL ?? window.location.origin;

/** Subscribes to org-scoped realtime events. Reports connection state and refreshes stale queries on reconnect. */
export function useLiveSocket(handlers) {
  const [connected, setConnected] = useState(false);
  const qc = useQueryClient();
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;

  useEffect(() => {
    let hasConnectedOnce = false;
    const socket = io(URL, {
      auth: (cb) => cb({ token: tokens.getAccess() }),
      transports: ["websocket"],
      reconnectionDelayMax: 10000,
    });
    socket.on("connect", () => {
      setConnected(true);
      if (hasConnectedOnce) {
        qc.invalidateQueries({ queryKey: ["trips"] });
        qc.invalidateQueries({ queryKey: ["tracking"] });
        qc.invalidateQueries({ queryKey: ["alerts"] });
        handlersRef.current?.onReconnect?.();
      }
      hasConnectedOnce = true;
    });
    socket.on("disconnect", () => setConnected(false));
    // Expired access token: any API call refreshes it, then the socket retries with the new one.
    socket.on("connect_error", () => {
      setConnected(false);
      get("/auth/me").catch(() => {});
    });
    const bound = Object.entries(handlers)
      .filter(([event, fn]) => event !== "onReconnect" && typeof fn === "function")
      .map(([event]) => {
        const listener = (...args) => handlersRef.current?.[event]?.(...args);
        socket.on(event, listener);
        return [event, listener];
      });
    return () => {
      for (const [event, listener] of bound) socket.off?.(event, listener);
      socket.close();
    };
  }, [qc]);
  return connected;
}
