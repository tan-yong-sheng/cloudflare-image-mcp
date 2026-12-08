import { useCallback, useEffect, useRef, useState } from "react";
import {
  useCallerKeys,
  useCreateCallerKey,
  useDeleteCallerKey,
  useRenameCallerKey,
  useRotateCallerKey,
  useToggleCallerKey,
} from "../../api/admin";
import { useAdminKey, useAdminSession } from "../../app/admin-key";
import { useAuth, SESSION_EXPIRED_MESSAGE } from "../../app/auth";
import type { AdminCallerKey } from "../../api/types";
import { adminRefusal } from "./admin-gate";
import { CallerKeyCreate } from "./CallerKeyCreate";
import { CallerKeyTable } from "./CallerKeyTable";
import { ConfirmDialog } from "./ConfirmDialog";

interface ApiKeysPageProps {
  /** Called when the admin gate refuses a request (403). */
  onGateRefusal?: (failure: unknown) => void;
}

/**
 * The API-keys page.
 *
 * These are the keys a client presents to reach this Worker — the
 * `Authorization: Bearer` values for `/v1/*` and `/mcp*`. They are not
 * provider credentials: a provider key authenticates the Worker to
 * Cloudflare, and it lives on the workbench next door.
 *
 * The page exists rather than a section because it is a different job
 * with a different audience: rotating what your clients use has nothing
 * to do with which provider credentials are servable. The workbench
 * keeps provider credentials; this keeps what callers present.
 *
 * It is behind the same management-key gate as the workbench, and the
 * unlock is shared: arriving here from the workbench keeps the session,
 * opening it cold asks for the key. Nothing behind the gate is requested
 * before it is in hand. The gate itself belongs to `AdminShell`.
 */
export function ApiKeysPage({ onGateRefusal }: ApiKeysPageProps = {}) {
  const session = useAdminSession();
  const { adminKey, lock } = useAdminKey();
  const { logout } = useAuth();

  // Every piece of one-shot secret material this page holds. Teardown
  // clears all of it in one place so no session-ending path can forget a
  // field (review M2: the 401 and 403 paths used to lock without clearing).
  const [created, setCreated] = useState<{
    kind: "created" | "rotated";
    name: string;
    secret: string;
    /** Set when rotation could not revoke the old secret. */
    warning?: string;
  } | null>(null);
  const [rotating, setRotating] = useState<AdminCallerKey | null>(null);
  const [deleting, setDeleting] = useState<AdminCallerKey | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const clearSecretState = useCallback(() => {
    // Synchronous invalidation first: the state updates below are applied
    // on the next render, and a request that resolves before then must
    // already see the session as over.
    unlockedRef.current = false;
    setCreated(null);
    setRotating(null);
    setDeleting(null);
    setNotice(null);
  }, []);

  // A refused read is a refused session whichever page hit it: the
  // bearer key is no longer accepted, so the session is over and the
  // management key must not outlive it. A refused gate (403) means the
  // key itself was refused, which is the gate's answer, not a dead
  // session.
  const endRefusedSession = useCallback(() => {
    logout(SESSION_EXPIRED_MESSAGE);
    lock();
    clearSecretState();
  }, [clearSecretState, lock, logout]);

  const callerKeys = useCallerKeys(session);
  const createKey = useCreateCallerKey(session, endRefusedSession);
  const rotateKey = useRotateCallerKey(session, endRefusedSession);
  const toggleKey = useToggleCallerKey(session, endRefusedSession);
  const renameKey = useRenameCallerKey(session, endRefusedSession);
  const deleteKey = useDeleteCallerKey(session, endRefusedSession);

  // Two kinds of failure, two slots. A failed read and a failed mutation
  // are different claims about the page: the read is about the list, the
  // mutation is about the action the operator just took. Clearing one
  // must not clear the other, or a recovered read would erase the reason
  // a rotate failed.
  const [readError, setReadError] = useState<string | null>(null);
  const [mutationError, setMutationError] = useState<string | null>(null);
  const panelError = mutationError ?? readError;
  const setPanelError = setMutationError;
  const handledError = useRef<unknown>(null);
  // Whether the panel is unlocked right now, read from an async
  // continuation that may outlive the render it started in (review M2:
  // a create/rotate that resolves after a lock must not put the plaintext
  // back into state).
  // Read by async continuations that may outlive the render they started
  // in. Teardown sets it false SYNCHRONOUSLY: `lock()` only schedules a
  // state update, so a promise resolving in that window would otherwise
  // pass the guard and put the plaintext back after the teardown
  // (review round 2).
  const unlockedRef = useRef(false);
  const sessionIdRef = useRef(session.sessionId);
  sessionIdRef.current = session.sessionId;
  useEffect(() => {
    unlockedRef.current = adminKey !== null;
  }, [adminKey]);
  const isCurrentSession = useCallback(
    (sessionId: number) =>
      unlockedRef.current && sessionIdRef.current === sessionId,
    []
  );

  // Locking ends the session from anywhere - the rail's lock button, the
  // sign-out, or a key the server refused - and the one-shot secret goes
  // with it. A created or rotated secret is shown exactly once; leaving
  // it in state would let a second unlock redisplay it.
  const wasUnlocked = useRef(false);
  useEffect(() => {
    if (wasUnlocked.current && adminKey === null) {
      clearSecretState();
      setReadError(null);
      setMutationError(null);
    }
    wasUnlocked.current = adminKey !== null;
  }, [adminKey, clearSecretState]);

  // A notice fades on its own, the way the workbench's notice does.
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 6000);
    return () => clearTimeout(timer);
  }, [notice]);

  useEffect(() => {
    if (!callerKeys.isError) {
      handledError.current = null;
      // The list loaded, so the previous read's error is no longer true of
      // the page: a stale message would keep claiming a failure the server
      // has since answered. The mutation error is untouched: it is about
      // an action, not about the list.
      setReadError(null);
      return;
    }
    if (handledError.current === callerKeys.error) return;
    handledError.current = callerKeys.error;
    const failure = callerKeys.error;
    const refusal = adminRefusal(failure);
    if (refusal?.status === 401) {
      endRefusedSession();
      return;
    }
    if (refusal?.status === 403) {
      if (onGateRefusal) {
        onGateRefusal(failure);
      } else {
        lock();
        clearSecretState();
      }
      return;
    }
    setReadError(failure instanceof Error ? failure.message : String(failure));
  }, [
    callerKeys.isError,
    callerKeys.error,
    clearSecretState,
    endRefusedSession,
    lock,
    onGateRefusal,
  ]);

  const unlocked = adminKey !== null;

  return (
    <main
      id="apiKeysView"
      className="min-w-0"
      role="main"
      aria-labelledby="apiKeysTitle"
    >
      <div className="mb-4">
        <h1
          id="apiKeysTitle"
          className="text-lg font-bold flex items-center gap-2"
          tabIndex={-1}
        >
          <i className="fa-solid fa-key text-primary" />
          API keys
        </h1>
        <p id="apiKeysIntro" className="text-xs text-muted mt-1 max-w-3xl">
          The keys your clients send in{" "}
          <span className="font-mono">Authorization: Bearer</span> to call this
          Worker&apos;s <span className="font-mono">/v1</span> and{" "}
          <span className="font-mono">/mcp</span> endpoints. They are not
          provider credentials: a provider key authenticates the Worker to
          Cloudflare and lives on the workbench.
        </p>
      </div>

      <p
        id="apiKeysError"
        className={`text-sm p-3 mb-4 rounded bg-red-900/30 text-red-300 border border-red-700${
          panelError ? "" : " hidden"
        }`}
        role="alert"
      >
        {panelError}
      </p>

      <div
        id="adminCallerKeysPanel"
        className={`space-y-4${unlocked ? "" : " hidden"}`}
      >
        {/*
          Mounted only while unlocked (review M2). The panel is hidden by
          class when locked, and a hidden-but-mounted form kept the
          operator's typed secret in its own state across the session
          boundary — visible again to whoever unlocked next. Unmounting is
          the teardown: the child's state cannot outlive the session.
        */}
        {unlocked ? (
          <>
            <CallerKeyCreate
              busy={createKey.isPending}
              created={created}
              onDismiss={() => setCreated(null)}
              onSubmit={async (values) => {
                const requestSessionId = session.sessionId;
                const result = await createKey.mutateAsync(values);
                // The session may have ended while the request was open: a
                // locked panel must not receive the plaintext (review M2).
                if (!isCurrentSession(requestSessionId)) return;
                setCreated({
                  kind: "created",
                  name: result.key.name,
                  secret: result.secret,
                });
              }}
            />
            {notice ? (
              <p
                id="apiKeysNotice"
                role="status"
                className="text-sm p-3 rounded bg-amber-900/30 text-amber-300 border border-amber-700"
              >
                {notice}
              </p>
            ) : null}
            <CallerKeyTable
              keys={callerKeys.data?.keys ?? []}
              loading={callerKeys.isPending}
              failed={callerKeys.isError}
              onRotate={(key) => {
                // One dialog at a time: both instances hardcode the same DOM
                // ids, so a second open would duplicate them (review F5).
                setDeleting(null);
                setRotating(key);
              }}
              onToggle={(key, _enabled) => {
                const requestSessionId = session.sessionId;
                setPanelError(null);
                toggleKey.mutate(
                  { keyId: key.id },
                  {
                    onSuccess: (result) => {
                      if (!isCurrentSession(requestSessionId)) return;
                      if (result.warning) setNotice(result.warning);
                    },
                    onError: (cause) => {
                      if (!isCurrentSession(requestSessionId)) return;
                      setPanelError(
                        cause instanceof Error ? cause.message : String(cause)
                      );
                    },
                  }
                );
              }}
              onRenameSubmit={async (key, name) => {
                const requestSessionId = session.sessionId;
                setPanelError(null);
                try {
                  await renameKey.mutateAsync({ keyId: key.id, name });
                } catch (cause) {
                  if (isCurrentSession(requestSessionId)) {
                    setPanelError(
                      cause instanceof Error ? cause.message : String(cause)
                    );
                  }
                  throw cause;
                }
              }}
              onDelete={(key) => {
                setRotating(null);
                setDeleting(key);
              }}
              pendingIds={[
                rotating?.id,
                deleting?.id,
                ...(rotateKey.isPending ? [rotateKey.variables?.keyId] : []),
                ...(toggleKey.isPending ? [toggleKey.variables?.keyId] : []),
                ...(renameKey.isPending ? [renameKey.variables?.keyId] : []),
                ...(deleteKey.isPending ? [deleteKey.variables?.keyId] : []),
              ].filter((id): id is number => typeof id === "number")}
            />
          </>
        ) : null}
      </div>

      <ConfirmDialog
        open={
          deleting
            ? {
                title: `Delete "${deleting.name}"?`,
                message:
                  "This cannot be undone. Clients using this key will lose access. The audit trail stays; the key does not come back.",
              }
            : null
        }
        confirmLabel="Delete"
        busy={deleteKey.isPending}
        onCancel={() => setDeleting(null)}
        onConfirm={async () => {
          if (!deleting) return;
          const requestSessionId = session.sessionId;
          try {
            const result = await deleteKey.mutateAsync({ keyId: deleting.id });
            if (!isCurrentSession(requestSessionId)) return;
            if (result.warning) setNotice(result.warning);
            setDeleting(null);
          } catch (cause) {
            if (isCurrentSession(requestSessionId)) {
              setPanelError(
                cause instanceof Error ? cause.message : String(cause)
              );
              setDeleting(null);
            }
          }
        }}
      />

      <ConfirmDialog
        open={
          rotating
            ? {
                title: `Rotate "${rotating.name}"?`,
                message:
                  "Clients using this key will need the new key. The old secret stops working when the rotation lands — unless that same secret is also set in API_KEYS, in which case it keeps working and you are told so afterwards.",
              }
            : null
        }
        confirmLabel="Rotate"
        busy={rotateKey.isPending}
        onCancel={() => setRotating(null)}
        onConfirm={async () => {
          if (!rotating) return;
          const requestSessionId = session.sessionId;
          try {
            const result = await rotateKey.mutateAsync({ keyId: rotating.id });
            setRotating(null);
            if (!isCurrentSession(requestSessionId)) return;
            setCreated({
              kind: "rotated",
              name: result.key.name,
              secret: result.secret,
              ...(result.warning ? { warning: result.warning } : {}),
            });
          } catch (cause) {
            if (isCurrentSession(requestSessionId)) {
              setPanelError(
                cause instanceof Error ? cause.message : String(cause)
              );
              setRotating(null);
            }
          }
        }}
      />
    </main>
  );
}
