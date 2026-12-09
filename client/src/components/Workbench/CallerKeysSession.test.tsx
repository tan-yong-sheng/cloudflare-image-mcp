import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAdminKey } from "../../app/admin-key";
import { SESSION_EXPIRED_MESSAGE, useAuth } from "../../app/auth";
import {
  CALLER_KEYS,
  HEALTH,
  jsonResponse,
  renderApiKeysPage,
  unlock,
} from "./CallerKeys.test-harness";

/**
 * The API-keys page's session boundary.
 *
 * Locking the panel keeps the unlock session id, so a request sent before
 * the lock still belongs to the live session and its 401 ends the bearer
 * session. A request a replaced session left behind does not.
 */

describe("the API-keys page session boundary", () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    window.localStorage.clear();
    window.sessionStorage.setItem("api_key", "bearer-key");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("does not sign out the next session when a caller-key mutation from the locked session receives 401", async () => {
    let releaseCreate = () => {};
    let markCreateStarted = () => {};
    const createStarted = new Promise<void>((resolve) => {
      markCreateStarted = resolve;
    });
    let createAttempts = 0;
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = typeof input === "string" ? input : input.toString();
        const method = init?.method ?? "GET";
        if (method === "POST" && path === "/api/admin/caller-keys") {
          createAttempts += 1;
          markCreateStarted();
          await new Promise<void>((resolve) => {
            releaseCreate = resolve;
          });
          return jsonResponse(
            { error: { message: SESSION_EXPIRED_MESSAGE } },
            401
          );
        }
        if (path === "/api/admin/caller-keys") return jsonResponse(CALLER_KEYS);
        if (path === "/api/admin/health") return jsonResponse(HEALTH);
        return jsonResponse({});
      }
    );
    vi.stubGlobal("fetch", fetchMock);

    const user = userEvent.setup();
    const { client } = renderApiKeysPage({ prefix: "caller-session" });
    await unlock(user);
    const firstSessionId = screen.getByTestId(
      "caller-session-session"
    ).textContent;
    expect(firstSessionId).not.toBeNull();

    await user.type(screen.getByLabelText(/Name/i), "Locked create");
    await user.click(
      document.getElementById("callerKeyAddSubmit") as HTMLElement
    );
    await createStarted;
    await waitFor(() => expect(createAttempts).toBe(1));

    await user.click(document.getElementById("adminLock") as HTMLElement);
    await waitFor(() =>
      expect(screen.getByTestId("adminUnlock")).toBeInTheDocument()
    );
    await user.type(
      screen.getByLabelText(/Management Key/i),
      "next-management-key"
    );
    await user.click(screen.getByTestId("adminUnlock"));
    await waitFor(() =>
      expect(screen.getByTestId("caller-session-session").textContent).not.toBe(
        firstSessionId
      )
    );
    const secondSessionId = screen.getByTestId(
      "caller-session-session"
    ).textContent;
    expect(secondSessionId).not.toBe(firstSessionId);

    releaseCreate();
    await waitFor(() => expect(client.isMutating()).toBe(0));

    expect(screen.getByTestId("caller-session-ended-reason").textContent).toBe(
      ""
    );
    expect(screen.getByTestId("caller-session-session").textContent).toBe(
      secondSessionId
    );
    expect(window.sessionStorage.getItem("api_key")).toBe("bearer-key");
  });

  it("ends the bearer session when a create receives 401 after the admin panel is locked", async () => {
    let releaseCreate = () => {};
    let markCreateStarted = () => {};
    const createStarted = new Promise<void>((resolve) => {
      markCreateStarted = resolve;
    });
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = typeof input === "string" ? input : input.toString();
        const method = init?.method ?? "GET";
        if (method === "POST" && path === "/api/admin/caller-keys") {
          markCreateStarted();
          await new Promise<void>((resolve) => {
            releaseCreate = resolve;
          });
          return jsonResponse(
            { error: { message: SESSION_EXPIRED_MESSAGE } },
            401
          );
        }
        if (path === "/api/admin/caller-keys") return jsonResponse(CALLER_KEYS);
        if (path === "/api/admin/health") return jsonResponse(HEALTH);
        return jsonResponse({});
      }
    );
    vi.stubGlobal("fetch", fetchMock);

    const user = userEvent.setup();
    renderApiKeysPage();
    await unlock(user);
    await user.type(screen.getByLabelText(/Name/i), "Locked create");
    await user.click(
      document.getElementById("callerKeyAddSubmit") as HTMLElement
    );
    await createStarted;

    await user.click(document.getElementById("adminLock") as HTMLElement);
    await waitFor(() =>
      expect(screen.getByTestId("adminUnlock")).toBeInTheDocument()
    );

    releaseCreate();
    await waitFor(() =>
      expect(screen.getByTestId("api-key-ended-reason").textContent).toBe(
        SESSION_EXPIRED_MESSAGE
      )
    );
    expect(window.sessionStorage.getItem("api_key")).toBeNull();
  });

  it("does not end the next bearer session for a stale request's 401", async () => {
    let releaseCreate: () => void = () => {};
    let markCreateStarted: () => void = () => {};
    const createStarted = new Promise<void>((resolve) => {
      markCreateStarted = resolve;
    });
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = typeof input === "string" ? input : input.toString();
        const method = init?.method ?? "GET";
        if (method === "POST" && path === "/api/admin/caller-keys") {
          markCreateStarted();
          await new Promise<void>((resolve) => {
            releaseCreate = resolve;
          });
          return jsonResponse(
            { error: { message: SESSION_EXPIRED_MESSAGE } },
            401
          );
        }
        if (path === "/v1/models") return jsonResponse({ data: [] });
        if (path === "/api/admin/caller-keys") return jsonResponse(CALLER_KEYS);
        if (path === "/api/admin/health") return jsonResponse(HEALTH);
        return jsonResponse({});
      }
    );
    vi.stubGlobal("fetch", fetchMock);

    const user = userEvent.setup();
    const { client } = renderApiKeysPage({
      prefix: "caller-bearer",
      controls: <SessionControls />,
    });
    await unlock(user);
    const firstSessionId = screen.getByTestId(
      "caller-bearer-session"
    ).textContent;

    await user.type(screen.getByLabelText(/Name/i), "Stale create");
    await user.click(
      document.getElementById("callerKeyAddSubmit") as HTMLElement
    );
    await createStarted;

    // Sign out and straight back in with another bearer key, without
    // unlocking the panel again: the request above still belongs to the
    // bearer that has just been replaced.
    await user.click(screen.getByRole("button", { name: "probe-sign-out" }));
    await waitFor(() =>
      expect(window.sessionStorage.getItem("api_key")).toBeNull()
    );
    await user.click(screen.getByRole("button", { name: "probe-sign-in" }));
    await waitFor(() =>
      expect(window.sessionStorage.getItem("api_key")).toBe("next-bearer-key")
    );
    const secondSessionId = screen.getByTestId(
      "caller-bearer-session"
    ).textContent;
    expect(secondSessionId).not.toBe(firstSessionId);

    releaseCreate();
    await waitFor(() => expect(client.isMutating()).toBe(0));

    expect(screen.getByTestId("caller-bearer-ended-reason").textContent).toBe(
      ""
    );
    expect(window.sessionStorage.getItem("api_key")).toBe("next-bearer-key");
    expect(screen.getByTestId("caller-bearer-session").textContent).toBe(
      secondSessionId
    );
  });
});

function SessionControls() {
  const { lock } = useAdminKey();
  const { logout, login } = useAuth();
  return (
    <>
      <button
        onClick={() => {
          lock();
          logout();
        }}
      >
        probe-sign-out
      </button>
      <button onClick={() => void login("next-bearer-key")}>
        probe-sign-in
      </button>
    </>
  );
}
