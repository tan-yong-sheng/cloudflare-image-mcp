import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SESSION_EXPIRED_MESSAGE } from "../../app/auth";
import {
  jsonResponse,
  mutationStatus,
  renderWorkbench,
  requestGate,
  stubApi,
  unlock,
} from "./AdminView.test-harness";

/**
 * The workbench's session boundary.
 *
 * A request the panel sent before it was locked still belongs to the
 * live session, so its 401 ends the bearer session. A request a replaced
 * session left behind does not: the session that owns it is gone.
 */

describe("the workbench session boundary", () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    window.localStorage.clear();
    window.sessionStorage.setItem("api_key", "bearer-key");
    window.location.hash = "#admin";
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("does not sign out the next session when a provider-key mutation from the locked session receives 401", async () => {
    const gate = requestGate();
    stubApi((route) => {
      if (route.method === "PATCH" && route.path === "/api/admin/keys/1") {
        gate.markStarted();
        return new Promise<Response>((resolve) => {
          void gate.wait.then(() =>
            resolve(
              jsonResponse(
                false,
                { error: { message: SESSION_EXPIRED_MESSAGE } },
                401
              )
            )
          );
        });
      }
      return null;
    });

    const user = userEvent.setup();
    const { client } = renderWorkbench({ prefix: "provider-session" });
    await unlock(user);
    const firstSessionId = screen.getByTestId(
      "provider-session-session"
    ).textContent;
    await user.click(screen.getByRole("switch", { name: /Disable key-1/i }));
    await gate.started;

    await user.click(
      screen.getByRole("button", { name: /Lock the administrative area/i })
    );
    // The gate stays in the DOM while hidden, so its presence proves
    // nothing: the lock has to make it visible again.
    await waitFor(() =>
      expect(document.getElementById("adminGate")?.className).not.toContain(
        "hidden"
      )
    );
    await user.type(
      screen.getByLabelText(/Management Key/i),
      "next-management-key"
    );
    await user.click(screen.getByTestId("adminUnlock"));
    const secondSessionId = screen.getByTestId(
      "provider-session-session"
    ).textContent;
    expect(secondSessionId).not.toBe(firstSessionId);

    gate.release();
    await waitFor(() => expect(mutationStatus(client, "toggle")).toBe("error"));

    expect(
      screen.getByTestId("provider-session-auth-ended-reason").textContent
    ).toBe("");
    expect(screen.getByTestId("provider-session-session").textContent).toBe(
      secondSessionId
    );
    expect(window.sessionStorage.getItem("api_key")).toBe("bearer-key");
  });

  it("ends the bearer session when a key toggle receives 401 after the admin panel is locked", async () => {
    const gate = requestGate();
    stubApi((route) => {
      if (route.method === "PATCH" && route.path === "/api/admin/keys/1") {
        gate.markStarted();
        return new Promise<Response>((resolve) => {
          void gate.wait.then(() =>
            resolve(
              jsonResponse(
                false,
                { error: { message: SESSION_EXPIRED_MESSAGE } },
                401
              )
            )
          );
        });
      }
      return null;
    });

    const user = userEvent.setup();
    renderWorkbench();
    const endedReasonProbe = screen.getByTestId(
      "admin-workbench-auth-ended-reason"
    );
    await unlock(user);
    const sessionBeforeToggle = screen.getByTestId(
      "admin-workbench-session"
    ).textContent;
    await user.click(screen.getByRole("switch", { name: /Disable key-1/i }));
    await gate.started;
    await user.click(document.getElementById("adminLock") as HTMLElement);
    await waitFor(() =>
      expect(document.getElementById("adminGate")?.className).not.toContain(
        "hidden"
      )
    );

    gate.release();
    await waitFor(() =>
      expect(endedReasonProbe.textContent).toBe(SESSION_EXPIRED_MESSAGE)
    );

    // The session id moves when the session ends, so a request the ended
    // session left in flight can never match it again.
    expect(screen.getByTestId("admin-workbench-session").textContent).not.toBe(
      sessionBeforeToggle
    );
    expect(window.sessionStorage.getItem("api_key")).toBeNull();
  });
});
