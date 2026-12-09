import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { vi } from "vitest";
import { expect } from "vitest";
import { useEffect, type ReactNode } from "react";
import { AdminKeyProvider, useAdminKey } from "../../app/admin-key";
import { AuthProvider, useAuth } from "../../app/auth";
import { ApiKeysPage } from "./ApiKeysPage";
import { ThemeProvider } from "../../app/theme";
import { AdminShell } from "./AdminShell";

/**
 * The harness the API-keys page tests share.
 *
 * The page's tests are split across files by what they pin (the list, the
 * create flow, the row mutations, the error slots), and every one of them
 * needs the same providers, the same stubbed routes and the same unlock
 * step. Keeping those here means a change to the harness is one edit, not
 * one per file, and no test file has to carry the other's fixtures.
 */

export const HEALTH = {
  providers: [
    {
      id: "cloudflare",
      displayName: "Cloudflare Workers AI",
      transport: "cloudflare-rest",
    },
  ],
  keys: [],
  exposure: [],
  configVersion: 1,
  hasServableCredential: false,
  hasServableCredentialByProvider: { cloudflare: false },
};

export const CALLER_KEYS = {
  keys: [
    {
      id: 1,
      name: "Laptop",
      maskedKey: "sk-mgmt-…a1b2",
      enabled: true,
      createdAt: 1_700_000_000,
      updatedAt: 1_700_000_000,
    },
    {
      id: 2,
      name: "CI",
      maskedKey: "…c3d4",
      enabled: false,
      createdAt: 1_700_000_100,
      updatedAt: 1_700_000_100,
    },
  ],
};

export function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

export type Route = { path: string; method: string };

export function stubApi(
  callerKeys: unknown = CALLER_KEYS,
  callerKeysStatus: number | ((attempt: number) => number) = 200
) {
  const calls: Route[] = [];
  let attempt = 0;
  const fetchMock = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = typeof input === "string" ? input : input.toString();
      calls.push({ path, method: init?.method ?? "GET" });
      if (path === "/api/admin/health") return jsonResponse(HEALTH);
      if (path === "/api/admin/caller-keys") {
        const status =
          typeof callerKeysStatus === "function"
            ? callerKeysStatus(attempt++)
            : callerKeysStatus;
        return jsonResponse(callerKeys, status);
      }
      if (path === "/api/internal/models") return jsonResponse([]);
      return jsonResponse({});
    }
  );
  vi.stubGlobal("fetch", fetchMock);
  return calls;
}

export function SessionProbe({
  onReason,
  prefix = "api-key",
}: {
  onReason?: (reason: string | null) => void;
  prefix?: string;
} = {}) {
  const { sessionId } = useAdminKey();
  const { endedReason } = useAuth();
  const reportedReason = endedReason;
  useEffect(() => {
    onReason?.(reportedReason);
  }, [reportedReason, onReason]);
  return (
    <>
      <span data-testid={`${prefix}-session`}>{sessionId}</span>
      <span data-testid={`${prefix}-ended-reason`}>{endedReason ?? ""}</span>
    </>
  );
}

export function renderApiKeysPage({
  prefix = "api-key",
  client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  }),
  controls,
}: {
  prefix?: string;
  client?: QueryClient;
  /** Extra probes rendered beside the session probe, inside the providers. */
  controls?: ReactNode;
} = {}) {
  const utils = render(<AdminShell route="admin-api-keys" />, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>
        <ThemeProvider>
          <AuthProvider>
            <AdminKeyProvider>
              <SessionProbe prefix={prefix} />
              {controls}
              {children}
            </AdminKeyProvider>
          </AuthProvider>
        </ThemeProvider>
      </QueryClientProvider>
    ),
  });
  return { ...utils, client };
}

export function renderApiKeysPageDirect(
  onGateRefusal?: (failure: unknown) => void
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const utils = render(<ApiKeysPage onGateRefusal={onGateRefusal} />, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>
        <AuthProvider>
          <AdminKeyProvider>
            <SessionProbe prefix="api-keys-direct" />
            {children}
          </AdminKeyProvider>
        </AuthProvider>
      </QueryClientProvider>
    ),
  });
  return { ...utils, client };
}

export async function unlock(
  user: ReturnType<typeof userEvent.setup>,
  key = "management-key"
) {
  await user.type(screen.getByLabelText(/Management Key/i), key);
  await user.click(screen.getByTestId("adminUnlock"));
  await waitFor(() =>
    expect(
      document.getElementById("adminCallerKeys")?.children.length
    ).toBeGreaterThan(0)
  );
}
