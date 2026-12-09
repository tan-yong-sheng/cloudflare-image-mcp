import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, vi } from "vitest";
import { useEffect, type ReactNode } from "react";
import { AdminKeyProvider, useAdminKey } from "../../app/admin-key";
import { AuthProvider, useAuth } from "../../app/auth";
import { ThemeProvider } from "../../app/theme";
import { AdminShell } from "./AdminShell";

/**
 * The harness the workbench tests share.
 *
 * The screen's tests are split by what they pin (the list, the drawer,
 * the session boundary), and every one of them needs the same providers,
 * the same stubbed routes and the same unlock step. Keeping those here
 * means a change to the harness is one edit, not one per file.
 */

export const HEALTH = {
  providers: [
    {
      id: "cloudflare",
      displayName: "Cloudflare Workers AI",
      transport: "cloudflare-rest",
    },
    {
      id: "agnes",
      displayName: "Agnes",
      transport: "openai-compat",
    },
  ],
  keys: [
    {
      id: 1,
      providerId: "cloudflare",
      label: "key-1",
      weight: 1,
      enabled: true,
      activeVersion: 3,
      accountId: "023e105f4ecef8ad9ca31a8372d0c353",
      maskedKey: "sk-yt****fa12",
    },
    {
      id: 2,
      providerId: "agnes",
      label: "key-2",
      weight: 2,
      enabled: false,
      activeVersion: 1,
      accountId: null,
      maskedKey: "ag-****c3d4",
    },
  ],
  exposure: [],
  configVersion: 1,
  hasServableCredential: true,
  hasServableCredentialByProvider: { cloudflare: true, agnes: false },
};

export function jsonResponse(
  ok: boolean,
  body: unknown,
  status = 200
): Response {
  return {
    ok,
    status,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

export type Route = { path: string; body: unknown; method: string };

export function stubApi(
  overrides: (
    route: Route
  ) => Response | null | Promise<Response | null> = () => null
) {
  const calls: Route[] = [];
  const fetchMock = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      const route = { path, body, method };
      calls.push(route);
      const override = await overrides(route);
      if (override) return override;
      if (path === "/api/admin/health") return jsonResponse(true, HEALTH);
      if (path === "/api/internal/models") return jsonResponse(true, []);
      return jsonResponse(true, {});
    }
  );
  vi.stubGlobal("fetch", fetchMock);
  return calls;
}

export function mutationStatus(client: QueryClient, name: string) {
  return client
    .getMutationCache()
    .find({ mutationKey: ["admin", "mutation", name] })?.state.status;
}

/**
 * Reports why the session ended. The workbench is torn down with the
 * session, so a reason left on the workbench would never be read.
 */
export function SessionProbe({
  onReason,
  prefix,
}: {
  onReason: (reason: string | null) => void;
  prefix?: string;
}) {
  const { sessionId } = useAdminKey();
  const { endedReason } = useAuth();
  useEffect(() => {
    onReason(endedReason);
  }, [endedReason, onReason]);
  return prefix ? (
    <span data-testid={`${prefix}-session`}>{sessionId}</span>
  ) : null;
}

export function AuthSessionProbe({ prefix }: { prefix: string }) {
  const { endedReason } = useAuth();
  return (
    <span data-testid={`${prefix}-auth-ended-reason`}>{endedReason ?? ""}</span>
  );
}

export function renderWorkbench({
  client,
  prefix = "admin-workbench",
}: { client?: QueryClient; prefix?: string } = {}) {
  const queryClient =
    client ??
    new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });
  const session = { endedReason: null as string | null };
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>
        <AuthProvider>
          <AdminKeyProvider>
            <SessionProbe
              onReason={(reason) => {
                session.endedReason = reason;
              }}
              prefix={prefix}
            />
            <AuthSessionProbe prefix={prefix} />
            {children}
          </AdminKeyProvider>
        </AuthProvider>
      </ThemeProvider>
    </QueryClientProvider>
  );
  const utils = render(<AdminShell route="admin" />, { wrapper });
  return { ...utils, client: queryClient, session };
}

export async function unlock(user: ReturnType<typeof userEvent.setup>) {
  await user.type(screen.getByLabelText(/Management Key/i), "management-key");
  await user.click(screen.getByRole("button", { name: /Unlock/i }));
  await waitFor(() =>
    expect(document.getElementById("adminFamilyName")?.textContent).toContain(
      "Cloudflare Workers AI"
    )
  );
}

/** A request whose answer waits until the test releases it. */
export function requestGate() {
  let release: (() => void) | undefined;
  let markStarted: (() => void) | undefined;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    started,
    wait,
    release: () => release?.(),
    markStarted: () => markStarted?.(),
  };
}
