import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { CALLER_KEYS_QUERY_FAMILY, HEALTH_QUERY_FAMILY } from "../api/admin";
import { useAuth } from "./auth";

/**
 * Drop every payload the admin panel fetched.
 *
 * The list of families lives here so a new one cannot be added to the
 * lock path and forgotten in the teardown path (or the other way round):
 * both call this.
 */
function clearAdminPayloads(queryClient: QueryClient) {
  queryClient.removeQueries({ queryKey: HEALTH_QUERY_FAMILY });
  queryClient.removeQueries({ queryKey: CALLER_KEYS_QUERY_FAMILY });
}

/**
 * The management key that gates /api/admin/*.
 *
 * It lives in volatile memory only. There is deliberately no persistence
 * path: not sessionStorage, not localStorage, not a cookie. Locking the
 * panel overwrites the held value rather than dropping the reference to
 * it, so the string stops being readable the moment the operator locks,
 * and unmounting the provider wipes it as well.
 */
interface AdminKeyContextValue {
  /** The management key, or null while the panel is locked. */
  adminKey: string | null;
  /**
   * Identifies the current session. It changes on unlock, and on every
   * replacement of the bearer key, so a request the previous session
   * left in flight cannot end the session that replaced it.
   */
  sessionId: number;
  isCurrentSession: (sessionId: number) => boolean;
  /**
   * True while the session id still matches, including while locked. It
   * changes on unlock and on every replacement of the bearer key, like
   * `sessionId`; unlike `isCurrentSession` it does not require a held key.
   */
  isLiveSession: (sessionId: number) => boolean;
  unlock: (key: string) => void;
  lock: () => void;
}

const AdminKeyContext = createContext<AdminKeyContextValue | null>(null);

export function AdminKeyProvider({ children }: { children: ReactNode }) {
  const keyRef = useRef<string | null>(null);
  const [adminKey, setAdminKey] = useState<string | null>(null);
  const [sessionId, setSessionId] = useState(0);
  const sessionIdRef = useRef(0);
  const queryClient = useQueryClient();
  const advanceSession = useCallback(() => {
    sessionIdRef.current += 1;
    setSessionId(sessionIdRef.current);
  }, []);
  // A refused request ends the session it was sent in. Signing out and
  // back in replaces the bearer key without unlocking the panel, so the
  // session id has to move with it: otherwise a 401 the previous bearer
  // left in flight would end the session the operator just started.
  const { token } = useAuth();
  const lastTokenRef = useRef(token);
  useLayoutEffect(() => {
    if (lastTokenRef.current === token) return;
    lastTokenRef.current = token;
    advanceSession();
  }, [token, advanceSession]);
  const isCurrentSession = useCallback(
    (candidate: number) =>
      keyRef.current !== null && sessionIdRef.current === candidate,
    []
  );
  const isLiveSession = useCallback(
    (candidate: number) => sessionIdRef.current === candidate,
    []
  );

  const unlock = useCallback(
    (key: string) => {
      keyRef.current = key;
      setAdminKey(key);
      advanceSession();
    },
    [advanceSession]
  );

  const lock = useCallback(() => {
    keyRef.current = null;
    setAdminKey(null);
    // The credential metadata the panel fetched goes with the key: a
    // locked panel must leave nothing behind to read. The caller-key list
    // goes too — it is part of the same panel.
    clearAdminPayloads(queryClient);
  }, [queryClient]);

  // Teardown: neither the key nor the payload outlives the provider.
  useEffect(() => {
    return () => {
      keyRef.current = null;
      clearAdminPayloads(queryClient);
    };
  }, [queryClient]);

  const value = useMemo(
    () => ({
      adminKey,
      sessionId,
      isCurrentSession,
      isLiveSession,
      unlock,
      lock,
    }),
    [adminKey, sessionId, isCurrentSession, isLiveSession, unlock, lock]
  );

  return (
    <AdminKeyContext.Provider value={value}>
      {children}
    </AdminKeyContext.Provider>
  );
}

export function useAdminKey(): AdminKeyContextValue {
  const value = useContext(AdminKeyContext);
  if (!value) {
    throw new Error("useAdminKey must be called inside an AdminKeyProvider");
  }
  return value;
}

/**
 * The two keys the admin routes need, plus the session they belong to.
 * The bearer key proves the caller may reach the admin surface; the
 * management key proves it may read the credentials behind it.
 */
export function useAdminSession() {
  const { token } = useAuth();
  const { adminKey, sessionId } = useAdminKey();
  return { adminKey, bearerToken: token, sessionId };
}
