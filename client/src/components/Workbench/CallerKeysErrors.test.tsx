import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CALLER_KEYS_QUERY_FAMILY } from "../../api/admin";
import {
  CALLER_KEYS,
  HEALTH,
  jsonResponse,
  renderApiKeysPage,
} from "./CallerKeys.test-harness";

/**
 * The API-keys page's two error slots.
 *
 * A failed read and a failed mutation are different claims about the page:
 * the read is about the list, the mutation is about the action the operator
 * just took. These tests pin that one cannot clear the other.
 */

describe("the page's two error slots", () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    window.localStorage.clear();
    window.sessionStorage.setItem("api_key", "bearer-key");
    window.location.hash = "#admin/api-keys";
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("keeps a failed mutation's reason when the list recovers", async () => {
    // Fail the first read, succeed the rest, and fail the rotate.
    let listAttempt = 0;
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = typeof input === "string" ? input : input.toString();
        const method = init?.method ?? "GET";
        if (init?.method === "POST" && path.includes("/rotate")) {
          return jsonResponse({ error: { message: "rotate exploded" } }, 500);
        }
        if (path === "/api/admin/caller-keys" && method === "GET") {
          listAttempt += 1;
          return listAttempt === 1
            ? jsonResponse({ error: { message: "list exploded" } }, 500)
            : jsonResponse(CALLER_KEYS);
        }
        if (path === "/api/admin/health") return jsonResponse(HEALTH);
        return jsonResponse({});
      }
    );
    vi.stubGlobal("fetch", fetchMock);

    const user = userEvent.setup();
    const { client } = renderApiKeysPage();
    // Not `unlock()`: it waits for rows, and this test's first read fails.
    await user.type(screen.getByLabelText(/Management Key/i), "management-key");
    await user.click(screen.getByTestId("adminUnlock"));

    // The read failed: the alert carries that reason.
    await waitFor(() =>
      expect(document.getElementById("apiKeysError")?.textContent).toContain(
        "list exploded"
      )
    );

    // A refetch now succeeds and the read error clears, which is what lets
    // the rows render.
    await client.invalidateQueries({ queryKey: CALLER_KEYS_QUERY_FAMILY });
    await waitFor(() =>
      expect(document.getElementById("adminCallerKeyRotate-1")).not.toBeNull()
    );
    await waitFor(() =>
      expect(document.getElementById("apiKeysError")?.className).toContain(
        "hidden"
      )
    );

    await user.click(
      document.getElementById("adminCallerKeyRotate-1") as HTMLElement
    );
    await user.click(
      document.getElementById("callerKeyConfirmOk") as HTMLElement
    );

    await waitFor(() =>
      expect(document.getElementById("apiKeysError")?.textContent).toContain(
        "rotate exploded"
      )
    );

    // A later successful read must not erase the mutation's reason.
    await client.invalidateQueries({ queryKey: CALLER_KEYS_QUERY_FAMILY });
    await waitFor(() =>
      expect(document.getElementById("adminCallerKeys")?.children.length).toBe(
        2
      )
    );
    expect(document.getElementById("apiKeysError")?.textContent).toContain(
      "rotate exploded"
    );

    // Locking the shell clears both errors. A later unlock starts with a
    // clean page rather than showing the previous session's failed action.
    await user.click(document.getElementById("adminLock") as HTMLElement);
    await waitFor(() =>
      expect(document.getElementById("apiKeysError")?.className).toContain(
        "hidden"
      )
    );
    await user.type(screen.getByLabelText(/Management Key/i), "management-key");
    await user.click(screen.getByTestId("adminUnlock"));
    await waitFor(() =>
      expect(document.getElementById("adminCallerKeyRotate-1")).not.toBeNull()
    );
    expect(document.getElementById("apiKeysError")?.className).toContain(
      "hidden"
    );
  });
});
