import {
  useMutation,
  useMutationState,
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import {
  ADMIN_CALLER_KEYS_PATH,
  ADMIN_HEALTH_PATH,
  ADMIN_KEYS_PATH,
  ADMIN_KEYS_TEST_PATH,
} from "../../../workers/src/routes";
import { apiFetch, type ApiOptions, type ApiResult } from "./client";
import { modelsQueryKey } from "./models";
import type {
  AdminCallerKeyCreated,
  AdminCallerKeys,
  AdminHealth,
  KeyTestResponse,
  RunKeyTestRequest,
} from "./types";

/**
 * The admin API client.
 *
 * The management key is the second gate on these routes: the bearer key
 * proves the caller may reach the admin surface, the management key
 * proves it may read the credentials behind it. The management key is
 * never written to a cache key or to storage.
 *
 * Every cache entry is scoped to the unlock session rather than to the
 * key itself, so a cache hit can never carry one operator's health
 * payload into another operator's session.
 */
export const healthQueryKey = (sessionId: number) =>
  ["admin", "health", sessionId] as const;

/**
 * The family every session's health payload belongs to.
 *
 * The payload is stored per session, but a key change has to be
 * published to whichever payload is on screen.
 */
export const HEALTH_QUERY_FAMILY = ["admin", "health"] as const;

/**
 * The family the caller-key list belongs to.
 *
 * Caller keys are a different list from the provider health payload, but
 * they carry the same rule: a locked panel must leave nothing behind to
 * read, so this family is dropped on lock like the health one.
 */
export const CALLER_KEYS_QUERY_FAMILY = ["admin", "caller-keys"] as const;

/** An error the admin API returned, with the status and code it carried. */
export class AdminApiError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = "AdminApiError";
    this.status = status;
    this.code = code;
  }
}

/**
 * Read the server's error envelope. The message is what the operator
 * sees; the status and code let the workbench tell a rejected key from
 * a disabled admin gate.
 */
function toError(result: ApiResult): AdminApiError {
  const envelope = (
    result.data as { error?: { message?: unknown; code?: unknown } } | null
  )?.error;
  const message = typeof envelope?.message === "string" ? envelope.message : "";
  const code = typeof envelope?.code === "string" ? envelope.code : undefined;
  return new AdminApiError(
    message || `Request failed (${result.status})`,
    result.status,
    code
  );
}

export interface AdminSession {
  /** The management key, or null while the panel is locked. */
  adminKey: string | null;
  /** The bearer key, or null when the operator is not signed in. */
  bearerToken: string | null;
  /**
   * Identifies one unlock session. It changes on every unlock, so a
   * locked panel's cached data is never reused by the next one.
   */
  sessionId: number;
}

/** The two scopes a live test can run in. */
export type KeyTestScope = "key" | "model";

/**
 * Which scope a run request is. Scope 1 sends one concrete key id and
 * the model wildcard; scope 2 sends the key wildcard and one concrete
 * model id. The concrete side rides in the request's shape, so the
 * scope is read off the request rather than remembered beside it.
 */
export function keyTestScope(request: RunKeyTestRequest): KeyTestScope {
  return typeof request.keyIds[0] === "number" ? "key" : "model";
}

export async function fetchHealth(
  session: AdminSession,
  signal?: AbortSignal
): Promise<AdminHealth> {
  const result = await apiFetch<AdminHealth>(ADMIN_HEALTH_PATH, {
    adminKey: session.adminKey,
    authToken: session.bearerToken,
    signal,
  });
  if (!result.ok) throw toError(result);
  return result.data as AdminHealth;
}

export function useHealth(session: AdminSession) {
  return useQuery({
    queryKey: healthQueryKey(session.sessionId),
    queryFn: ({ signal }) => fetchHealth(session, signal),
    // The health route is only readable with a management key, so the
    // query is off until the operator unlocks the panel.
    enabled: session.adminKey !== null,
    // The payload is fetched when it is missing, not when it is stale:
    // the generator reads the same query, and a mount there would
    // otherwise send the management key once more after the operator
    // left the workbench.
    refetchOnMount: false,
    retry: false,
  });
}

/**
 * Read the caller-key list.
 *
 * The list carries names, masked hints, and the enabled flag. The server
 * never sends the secret, so there is nothing here that could be used as
 * a key — the client cannot leak one it never received.
 */
export async function fetchCallerKeys(
  session: AdminSession,
  signal?: AbortSignal
): Promise<AdminCallerKeys> {
  const result = await apiFetch<AdminCallerKeys>(ADMIN_CALLER_KEYS_PATH, {
    adminKey: session.adminKey,
    authToken: session.bearerToken,
    signal,
  });
  if (!result.ok) throw toError(result);
  return result.data as AdminCallerKeys;
}

/**
 * The caller-key list, read once the operator unlocks the workbench.
 *
 * Scoped to the unlock session like the health payload, so one operator's
 * list is never served from another operator's session.
 */
export function useCallerKeys(session: AdminSession) {
  return useQuery({
    queryKey: [...CALLER_KEYS_QUERY_FAMILY, session.sessionId],
    queryFn: ({ signal }) => fetchCallerKeys(session, signal),
    enabled: session.adminKey !== null,
    refetchOnMount: false,
    retry: false,
  });
}

export interface CreateCallerKeyVariables {
  /** 1–120 characters; blank or omitted lets the server name the key. */
  name?: string;
  /** Blank or omitted lets the server generate the secret. */
  secret?: string;
}

/**
 * Create a caller key. The answer carries the plaintext secret — the only
 * time it is ever served — so this request is not cached and the mutation
 * resets itself on success: the secret must live in the caller's component
 * state (which the lock tears down), never in a query or mutation cache
 * entry that outlives the render that received it.
 */
export async function createCallerKeyRequest(
  session: AdminSession,
  variables: CreateCallerKeyVariables
): Promise<AdminCallerKeyCreated> {
  const body: Record<string, unknown> = {};
  if (variables.name) body.name = variables.name;
  if (variables.secret) body.secret = variables.secret;
  const result = await apiFetch<AdminCallerKeyCreated>(ADMIN_CALLER_KEYS_PATH, {
    method: "POST",
    body,
    adminKey: session.adminKey,
    authToken: session.bearerToken,
  });
  if (!result.ok) throw toError(result);
  return result.data as AdminCallerKeyCreated;
}

export function useCreateCallerKey(
  session: AdminSession,
  onRefused?: (failure: AdminApiError) => void
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: [...ADMIN_MUTATION_KEY, "create-caller-key"],
    mutationFn: (variables: CreateCallerKeyVariables) =>
      createCallerKeyRequest(session, variables),
    onSuccess: () => {
      // The list grew; the refetch is what makes the row appear. The
      // secret itself is not put into any cache: the caller received it
      // through the awaited promise.
      queryClient.invalidateQueries({ queryKey: CALLER_KEYS_QUERY_FAMILY });
      // Drop the one-shot plaintext from the mutation cache. The caller
      // already holds the value from the awaited result.
      dropCallerKeySecretMutations(queryClient);
    },
    onError: (error: AdminApiError) => {
      // The variables hold the operator-typed secret. A FAILED create used
      // to leave them in the mutation cache until GC (review M3), which
      // contradicts the page's "component state only" claim — so the
      // secret-bearing entries go on failure as well, not only on success.
      dropCallerKeySecretMutations(queryClient);
      if (error.status === 401) onRefused?.(error);
    },
  });
}

/** Every caller-key mutation whose answer carries a one-shot plaintext. */
const SECRET_BEARING_MUTATIONS = ["create-caller-key", "rotate-caller-key"];

function dropCallerKeySecretMutations(queryClient: QueryClient): void {
  const cache = queryClient.getMutationCache();
  for (const name of SECRET_BEARING_MUTATIONS) {
    cache
      .findAll({ mutationKey: [...ADMIN_MUTATION_KEY, name] })
      .forEach((mutation) => cache.remove(mutation));
  }
}

/**
 * Rotate a caller key. Like create, the answer carries the new plaintext
 * exactly once — the old secret died on the server the moment the row's
 * verifier was replaced — so the mutation cache drops the entry right
 * after the caller has the value in hand.
 */
export async function rotateCallerKeyRequest(
  session: AdminSession,
  keyId: number
): Promise<AdminCallerKeyCreated> {
  const result = await apiFetch<AdminCallerKeyCreated>(
    `${ADMIN_CALLER_KEYS_PATH}/${keyId}/rotate`,
    {
      method: "POST",
      adminKey: session.adminKey,
      authToken: session.bearerToken,
    }
  );
  if (!result.ok) throw toError(result);
  return result.data as AdminCallerKeyCreated;
}

export function useRotateCallerKey(
  session: AdminSession,
  onRefused?: (failure: AdminApiError) => void
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: [...ADMIN_MUTATION_KEY, "rotate-caller-key"],
    mutationFn: (variables: { keyId: number }) =>
      rotateCallerKeyRequest(session, variables.keyId),
    onSuccess: () => {
      // The mask changed with the secret; the refetch is what shows it.
      queryClient.invalidateQueries({ queryKey: CALLER_KEYS_QUERY_FAMILY });
      dropCallerKeySecretMutations(queryClient);
    },
    onError: (error: AdminApiError) => {
      if (error.status === 401) onRefused?.(error);
    },
  });
}

export interface CallerKeyMutationResponse {
  key: {
    id: number;
    name: string;
    prefix: string;
    suffix: string;
    enabled: boolean;
    created_at: number;
    updated_at: number;
  };
  /** Set when the mutation did not do what it appears to do (#128). */
  warning?: string;
}

/**
 * The row mutations (#128): toggle, rename, delete. None of them carries a
 * secret, so none needs the one-shot cache treatment — the answers go
 * through the usual invalidate-and-refetch.
 */
async function mutateCallerKey<T>(
  session: AdminSession,
  path: string,
  init: { method: string; body?: unknown }
): Promise<T> {
  const result = await apiFetch<T>(path, {
    method: init.method,
    body: init.body,
    adminKey: session.adminKey,
    authToken: session.bearerToken,
  });
  if (!result.ok) throw toError(result);
  return result.data as T;
}

/**
 * Factory for the caller-key row mutations (#128): toggle, rename, delete.
 * They share one shape — a mutateCallerKey call to a per-key path, then
 * invalidate the list, then surface a 401 to onRefused — so they are built
 * here rather than restated. None carries a secret, so none needs the
 * one-shot cache treatment the create/rotate hooks have.
 */
function useCallerKeyMutation<TVariables, TResponse>(
  session: AdminSession,
  name: string,
  request: (session: AdminSession, variables: TVariables) => Promise<TResponse>,
  onRefused?: (failure: AdminApiError) => void
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: [...ADMIN_MUTATION_KEY, name],
    mutationFn: (variables: TVariables) => request(session, variables),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: CALLER_KEYS_QUERY_FAMILY }),
    onError: (error: AdminApiError) => {
      if (error.status === 401) onRefused?.(error);
    },
  });
}

export function useToggleCallerKey(
  session: AdminSession,
  onRefused?: (failure: AdminApiError) => void
) {
  return useCallerKeyMutation(
    session,
    "toggle-caller-key",
    (s, v: { keyId: number }) =>
      mutateCallerKey<CallerKeyMutationResponse>(
        s,
        `${ADMIN_CALLER_KEYS_PATH}/${v.keyId}/toggle`,
        { method: "POST" }
      ),
    onRefused
  );
}

export function useRenameCallerKey(
  session: AdminSession,
  onRefused?: (failure: AdminApiError) => void
) {
  return useCallerKeyMutation(
    session,
    "rename-caller-key",
    (s, v: { keyId: number; name: string }) =>
      mutateCallerKey<CallerKeyMutationResponse>(
        s,
        `${ADMIN_CALLER_KEYS_PATH}/${v.keyId}/rename`,
        { method: "POST", body: { name: v.name } }
      ),
    onRefused
  );
}

export function useDeleteCallerKey(
  session: AdminSession,
  onRefused?: (failure: AdminApiError) => void
) {
  return useCallerKeyMutation(
    session,
    "delete-caller-key",
    (s, v: { keyId: number }) =>
      mutateCallerKey<{ deleted: boolean; id: number; warning?: string }>(
        s,
        `${ADMIN_CALLER_KEYS_PATH}/${v.keyId}`,
        { method: "DELETE" }
      ),
    onRefused
  );
}

export interface AddKeyVariables {
  providerId: string;
  label: string;
  apiToken: string;
  accountId: string;
  weight: number;
  enabled: boolean;
}

export interface UpdateKeyVariables {
  keyId: number;
  accountId: string;
  weight: number;
  enabled: boolean;
  /** Omitted keeps the stored version; a value rotates it. */
  apiToken?: string;
}

export interface ToggleKeyVariables {
  keyId: number;
  enabled: boolean;
}

/**
 * The mutation key every key mutation shares.
 *
 * A row must not be actionable while its own request is open, and two
 * rows can be acted on at once. The mutation hook only knows about the
 * call it was handed last, so the rows ask the mutation cache instead:
 * every request still in flight is listed, each with the key it is
 * about.
 */
const ADMIN_MUTATION_KEY = ["admin", "mutation"] as const;

/**
 * The key ids whose request is in flight.
 *
 * The workbench marks those rows busy so the operator cannot send a
 * second request for a key the server has not answered yet.
 */
export function usePendingAdminKeyIds(): number[] {
  const ids = useMutationState({
    filters: { mutationKey: ADMIN_MUTATION_KEY, status: "pending" },
    select: (mutation) => {
      const variables = mutation.state.variables as
        { keyId?: number } | undefined;
      return variables?.keyId;
    },
  });
  return ids.filter((id): id is number => typeof id === "number");
}

/**
 * The key mutations, sharing one invalidation rule: a key change can
 * change which providers can serve, so both the health payload and the
 * model registry are refetched afterwards.
 */
export function useAdminMutations(
  session: AdminSession,
  /**
   * Called when the server refuses the bearer key. A refused session is
   * a refused session whichever request hit it, and only the caller
   * knows what ending the session means outside this screen.
   */
  onRefused?: (failure: AdminApiError) => void
) {
  const queryClient = useQueryClient();
  const healthKey = healthQueryKey(session.sessionId);

  const invalidate = () => {
    // The whole health family is invalidated, not one session's entry.
    // A lock and an unlock during an in-flight mutation start a new
    // session, and the answer has to reach the payload that is on
    // screen, whichever session the request was sent under.
    queryClient.invalidateQueries({ queryKey: HEALTH_QUERY_FAMILY });
    queryClient.invalidateQueries({ queryKey: modelsQueryKey });
  };

  // Every key change goes out through this one call, so a refused
  // session is reported the same way whatever the request was, and no
  // mutation can forget to report it.
  const send = async (path: string, options: ApiOptions): Promise<void> => {
    const result = await apiFetch(path, {
      ...options,
      adminKey: session.adminKey,
      authToken: session.bearerToken,
    });
    if (result.ok) return;
    const failure = toError(result);
    if (failure.status === 401) onRefused?.(failure);
    throw failure;
  };

  const addKey = useMutation({
    mutationKey: [...ADMIN_MUTATION_KEY, "add"],
    mutationFn: async (variables: AddKeyVariables) => {
      await send(ADMIN_KEYS_PATH, { method: "POST", body: variables });
    },
    onSuccess: invalidate,
  });

  const updateKey = useMutation({
    mutationKey: [...ADMIN_MUTATION_KEY, "update"],
    mutationFn: async (variables: UpdateKeyVariables) => {
      const body: Record<string, unknown> = {
        accountId: variables.accountId,
        weight: variables.weight,
        enabled: variables.enabled,
      };
      if (variables.apiToken) body.apiToken = variables.apiToken;
      await send(`${ADMIN_KEYS_PATH}/${variables.keyId}`, {
        method: "PATCH",
        body,
      });
    },
    onSuccess: invalidate,
  });

  const deleteKey = useMutation({
    mutationKey: [...ADMIN_MUTATION_KEY, "delete"],
    mutationFn: async (variables: { keyId: number }) => {
      await send(`${ADMIN_KEYS_PATH}/${variables.keyId}/delete`, {
        method: "POST",
      });
    },
    onSuccess: invalidate,
  });

  const toggleKey = useMutation({
    mutationKey: [...ADMIN_MUTATION_KEY, "toggle"],
    mutationFn: async (variables: ToggleKeyVariables) => {
      await send(`${ADMIN_KEYS_PATH}/${variables.keyId}`, {
        method: "PATCH",
        body: { enabled: variables.enabled },
      });
    },
    // The switch shows the operator's choice immediately, and the cache
    // is corrected from the server's answer. A second toggle while the
    // first is in flight would otherwise leave the row disagreeing with
    // the stored state, whichever order the two answers land in.
    onMutate: async (variables) => {
      await queryClient.cancelQueries({ queryKey: healthKey });
      const previous = queryClient.getQueryData<AdminHealth>(healthKey);
      const key = previous?.keys.find((entry) => entry.id === variables.keyId);
      queryClient.setQueryData<AdminHealth>(healthKey, (current) =>
        current
          ? {
              ...current,
              keys: current.keys.map((entry) =>
                entry.id === variables.keyId
                  ? { ...entry, enabled: variables.enabled }
                  : entry
              ),
            }
          : current
      );
      return { key, previousEnabled: key?.enabled, healthKey };
    },
    onError: (_error, variables, context) => {
      if (!context) return;
      // The operator may have locked the panel while this request was
      // open. Locking drops the credential payload on purpose, so a
      // late failure must not put it back: a locked panel has no cached
      // health entry, and there is nothing to correct.
      const current = queryClient.getQueryData<AdminHealth>(context.healthKey);
      if (!current) return;
      const previousEnabled = context.previousEnabled;
      if (previousEnabled === undefined) return;
      queryClient.setQueryData<AdminHealth>(context.healthKey, (data) =>
        data
          ? {
              ...data,
              keys: data.keys.map((entry) =>
                entry.id === variables.keyId
                  ? { ...entry, enabled: previousEnabled }
                  : entry
              ),
            }
          : data
      );
    },
    onSettled: invalidate,
  });

  // The live test is not a key mutation, but it rides the same gates and
  // the same send pattern: the management key and bearer go out together,
  // the error envelope becomes an AdminApiError, and a 401 is reported
  // through onRefused so a refused session ends like every other one.
  const testKeys = useMutation({
    mutationKey: [...ADMIN_MUTATION_KEY, "test"],
    mutationFn: async (
      request: RunKeyTestRequest
    ): Promise<KeyTestResponse> => {
      const result = await apiFetch<KeyTestResponse>(ADMIN_KEYS_TEST_PATH, {
        method: "POST",
        body: request,
        adminKey: session.adminKey,
        authToken: session.bearerToken,
      });
      if (!result.ok) {
        const failure = toError(result);
        if (failure.status === 401) onRefused?.(failure);
        throw failure;
      }
      return result.data as KeyTestResponse;
    },
  });

  return { addKey, updateKey, deleteKey, toggleKey, testKeys };
}
