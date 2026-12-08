import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CALLER_KEYS_QUERY_FAMILY } from "../../api/admin";
import {
  CALLER_KEYS,
  HEALTH,
  jsonResponse,
  renderApiKeysPage,
  stubApi,
  unlock,
} from "./CallerKeys.test-harness";

/**
 * The API-keys page.
 *
 * These are the keys a client presents to reach this Worker's API (the
 * domain calls them caller keys; the UI calls them API keys). The rules
 * these tests pin: the list is behind the management-key gate like
 * everything else behind it, each key is shown by name and masked hint,
 * a disabled key is visible as disabled, and locking the page leaves
 * nothing of the list behind to read.
 */

describe("the API-keys page", () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    window.localStorage.clear();
    window.sessionStorage.setItem("api_key", "bearer-key");
    window.location.hash = "#admin/api-keys";
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("asks for the caller keys only after the management key is entered", async () => {
    const calls = stubApi();
    const user = userEvent.setup();
    renderApiKeysPage();

    // Nothing behind the gate is requested before the key is entered.
    expect(calls.some((call) => call.path === "/api/admin/caller-keys")).toBe(
      false
    );

    await unlock(user);

    expect(calls.some((call) => call.path === "/api/admin/caller-keys")).toBe(
      true
    );
  });

  it("shows each caller key by name and masked hint", async () => {
    stubApi();
    const user = userEvent.setup();
    renderApiKeysPage();

    await unlock(user);

    const body = document.getElementById("adminCallerKeys");
    expect(body?.textContent).toContain("Laptop");
    expect(body?.textContent).toContain("sk-mgmt-…a1b2");
    expect(body?.textContent).toContain("CI");
    expect(body?.textContent).toContain("…c3d4");
  });

  it("marks a disabled caller key and mutes its row", async () => {
    stubApi();
    const user = userEvent.setup();
    renderApiKeysPage();

    await unlock(user);

    const enabled = screen.getByTestId("admin-caller-key-1");
    const disabled = screen.getByTestId("admin-caller-key-2");
    expect(enabled.textContent).toContain("Enabled");
    expect(disabled.textContent).toContain("Disabled");
    // A parked key stays visible, but muted so it does not read as
    // active. The muted colour is applied at full opacity — fading the
    // whole row would take the text under the contrast bar with it.
    expect(disabled.className).toContain("row-muted");
    expect(enabled.className).not.toContain("row-muted");
  });

  it("shows an empty state when there are no caller keys", async () => {
    stubApi({ keys: [] });
    const user = userEvent.setup();
    renderApiKeysPage();

    await user.type(screen.getByLabelText(/Management Key/i), "management-key");
    await user.click(screen.getByRole("button", { name: /Unlock/i }));

    await waitFor(() =>
      expect(
        document.getElementById("adminCallerKeysEmpty")?.textContent
      ).toContain("No API keys yet.")
    );
  });

  it("does not present a failed read as an empty list", async () => {
    stubApi({ error: { message: "boom" } }, 500);
    const user = userEvent.setup();
    renderApiKeysPage();

    await user.type(screen.getByLabelText(/Management Key/i), "management-key");
    await user.click(screen.getByRole("button", { name: /Unlock/i }));

    // "No API keys yet." is a claim about what the server said. A
    // request that failed has no answer to claim, so the table says the
    // list is unknown and the panel's alert carries the reason.
    await waitFor(() =>
      expect(
        document.getElementById("adminCallerKeysEmpty")?.textContent
      ).toContain("Could not load API keys.")
    );
    expect(
      document.getElementById("adminCallerKeysEmpty")?.textContent
    ).not.toContain("No API keys yet.");
  });

  it("says a failed refresh left the rows stale", async () => {
    // The first read succeeds, the next one fails.
    stubApi(CALLER_KEYS, (attempt) => (attempt === 0 ? 200 : 500));
    const user = userEvent.setup();
    const { client } = renderApiKeysPage();

    await unlock(user);

    await client.refetchQueries({ queryKey: CALLER_KEYS_QUERY_FAMILY });

    // A failed refetch keeps the last good rows (TanStack Query holds the
    // data) and sets the error state. The rows stay on screen as the last
    // known state, and the table says they could not be refreshed — the
    // failure is not hidden behind them.
    await waitFor(() =>
      expect(
        document.getElementById("adminCallerKeysEmpty")?.textContent
      ).toContain("Could not refresh API keys.")
    );
    // The message has to be visible, not merely present: the paragraph is
    // hidden while rows are on screen, and a hidden message tells the
    // operator nothing.
    expect(
      document.getElementById("adminCallerKeysEmpty")?.className
    ).not.toContain("hidden");
    expect(document.getElementById("adminCallerKeys")?.children.length).toBe(2);
  });

  it("leaves nothing of the list behind when the panel is locked", async () => {
    stubApi();
    const user = userEvent.setup();
    const { client } = renderApiKeysPage();

    await unlock(user);

    await user.click(
      screen.getByRole("button", { name: /Lock the administrative area/i })
    );

    // A locked panel must leave nothing behind to read: neither the
    // active session's list nor the placeholder the locked session left.
    const cached = client
      .getQueryCache()
      .findAll({ queryKey: CALLER_KEYS_QUERY_FAMILY });
    expect(cached.filter((query) => query.state.data !== undefined)).toEqual(
      []
    );
  });

  it("never writes a caller key to a storage backend", async () => {
    stubApi();
    const user = userEvent.setup();
    renderApiKeysPage();

    await unlock(user);

    for (const storage of [window.sessionStorage, window.localStorage]) {
      for (let index = 0; index < storage.length; index += 1) {
        const key = storage.key(index) ?? "";
        expect(key).not.toMatch(/caller/i);
        // The names and hints are what the panel fetched, so a regression
        // that persisted the payload under a generic key would pass a
        // key-name check while still leaving the list behind to read.
        const entry = `${key}=${storage.getItem(key) ?? ""}`;
        for (const { name, maskedKey } of CALLER_KEYS.keys) {
          expect(entry).not.toContain(name);
          expect(entry).not.toContain(maskedKey);
        }
      }
    }
    for (const { name, maskedKey } of CALLER_KEYS.keys) {
      expect(document.cookie).not.toContain(name);
      expect(document.cookie).not.toContain(maskedKey);
    }
  });
});

describe("creating a caller key (#126)", () => {
  // The form is the only writer this page has: name plus an optional
  // secret in, one 201 out whose plaintext is shown once and never
  // again. What these tests pin: the request carries what was typed
  // (nothing more), the banner holds the plaintext until dismissed or
  // locked, the fields clear after success but keep their values through
  // a failure, and nothing lands in a storage backend.

  const CREATED = {
    key: {
      id: 3,
      name: "CI",
      prefix: "sk-mgmt-",
      suffix: "a1b2",
      enabled: true,
      created_at: 1_700_000_200,
    },
    secret: "sk-mgmt-0123456789abcdef012345",
  };

  function stubCreateApi(response: { status: number; body: unknown }) {
    const posts: { body: Record<string, unknown> }[] = [];
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = typeof input === "string" ? input : input.toString();
        if (init?.method === "POST" && path === "/api/admin/caller-keys") {
          posts.push({ body: JSON.parse(String(init.body)) });
          return jsonResponse(response.body, response.status);
        }
        if (path === "/api/admin/caller-keys") return jsonResponse(CALLER_KEYS);
        if (path === "/api/admin/health") return jsonResponse(HEALTH);
        return jsonResponse({});
      }
    );
    vi.stubGlobal("fetch", fetchMock);
    return posts;
  }

  async function fillAndSubmit(
    user: ReturnType<typeof userEvent.setup>,
    values: { name: string; secret: string }
  ) {
    if (values.name) {
      await user.type(screen.getByLabelText(/Name/), values.name);
    }
    if (values.secret) {
      await user.type(screen.getByLabelText(/Your own secret/), values.secret);
    }
    await user.click(screen.getByRole("button", { name: /Add key/i }));
  }

  beforeEach(() => {
    window.sessionStorage.clear();
    window.localStorage.clear();
    window.sessionStorage.setItem("api_key", "bearer-key");
    window.location.hash = "#admin/api-keys";
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sends the typed values and shows the plaintext once", async () => {
    const posts = stubCreateApi({ status: 201, body: CREATED });
    const user = userEvent.setup();
    renderApiKeysPage();

    await unlock(user);
    await fillAndSubmit(user, { name: "CI", secret: "" });

    // A blank secret field sends no secret key at all: absence is how the
    // client says "generate one", and an empty string would read as a
    // zero-length operator secret.
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0].body).toEqual({ name: "CI" });

    const banner = await waitFor(() =>
      document.getElementById("callerKeySecret")
    );
    expect(banner?.textContent).toContain(CREATED.secret);
    // Success clears the fields — the secret must not linger in an input.
    expect(
      (screen.getByLabelText(/Your own secret/) as HTMLInputElement).value
    ).toBe("");
    expect((screen.getByLabelText(/Name/) as HTMLInputElement).value).toBe("");
    // The list was refetched, so the new row appears without a reload.
    await waitFor(() =>
      expect(
        document.getElementById("adminCallerKeys")?.children.length
      ).toBeGreaterThan(0)
    );
  });

  it("sends an operator secret when one is typed", async () => {
    const posts = stubCreateApi({ status: 201, body: CREATED });
    const user = userEvent.setup();
    renderApiKeysPage();

    await unlock(user);
    await fillAndSubmit(user, { name: "brought", secret: "op-secret-1" });

    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0].body).toEqual({ name: "brought", secret: "op-secret-1" });
  });

  it("keeps the fields and shows the reason on a validation error", async () => {
    stubCreateApi({
      status: 400,
      body: {
        error: {
          message: "secret must be printable ASCII with no spaces",
          type: "invalid_request_error",
          code: null,
        },
      },
    });
    const user = userEvent.setup();
    renderApiKeysPage();

    await unlock(user);
    await fillAndSubmit(user, { name: "CI", secret: "has space" });

    const message = await waitFor(() =>
      document.getElementById("callerKeyAddError")
    );
    expect(message?.textContent).toContain("printable ASCII");
    // A failed create leaves the form as the operator filled it, so the
    // fix is an edit, not a retyping.
    expect((screen.getByLabelText(/Name/) as HTMLInputElement).value).toBe(
      "CI"
    );
    expect(
      (screen.getByLabelText(/Your own secret/) as HTMLInputElement).value
    ).toBe("has space");
    // Nothing was created, so no banner exists to reveal.
    expect(document.getElementById("callerKeyCreated")).toBeNull();
  });

  it("hides the one-shot secret on dismiss and never persists it", async () => {
    stubCreateApi({ status: 201, body: CREATED });
    const user = userEvent.setup();
    renderApiKeysPage();

    await unlock(user);
    await fillAndSubmit(user, { name: "CI", secret: "" });
    await waitFor(() =>
      expect(document.getElementById("callerKeySecret")).not.toBeNull()
    );

    await user.click(screen.getByRole("button", { name: /Hide the secret/i }));
    // "Shown once" is a claim the DOM keeps: after the dismiss there is
    // no copy of the plaintext left to read.
    expect(document.getElementById("callerKeyCreated")).toBeNull();
    expect(document.body.textContent).not.toContain(CREATED.secret);

    for (const storage of [window.sessionStorage, window.localStorage]) {
      for (let index = 0; index < storage.length; index += 1) {
        const key = storage.key(index) ?? "";
        expect(`${key}=${storage.getItem(key) ?? ""}`).not.toContain(
          CREATED.secret
        );
      }
    }
    expect(document.cookie).not.toContain(CREATED.secret);
  });

  it("tears the one-shot secret down when the panel locks", async () => {
    stubCreateApi({ status: 201, body: CREATED });
    const user = userEvent.setup();
    renderApiKeysPage();

    await unlock(user);
    await fillAndSubmit(user, { name: "CI", secret: "" });
    await waitFor(() =>
      expect(document.getElementById("callerKeySecret")).not.toBeNull()
    );

    await user.click(document.getElementById("adminLock") as HTMLElement);

    // Locking ends the session: the banner goes with it, the same way the
    // cached list does. Re-unlocking starts from a page with no secret.
    expect(document.getElementById("callerKeyCreated")).toBeNull();
    expect(document.body.textContent).not.toContain(CREATED.secret);
  });

  it("toggles the secret field between hidden and plain", async () => {
    stubCreateApi({ status: 201, body: CREATED });
    const user = userEvent.setup();
    renderApiKeysPage();

    await unlock(user);

    const secretInput = screen.getByLabelText(
      /Your own secret/
    ) as HTMLInputElement;
    const eye = screen.getByRole("button", { name: /Show secret/i });
    expect(secretInput.type).toBe("password");
    expect(eye.getAttribute("aria-pressed")).toBe("false");

    await user.click(eye);
    expect(secretInput.type).toBe("text");
    expect(eye.getAttribute("aria-pressed")).toBe("true");

    await user.click(screen.getByRole("button", { name: /Hide secret/i }));
    expect(secretInput.type).toBe("password");
  });

  it("opts the secret field out of password managers", async () => {
    stubCreateApi({ status: 201, body: CREATED });
    const user = userEvent.setup();
    renderApiKeysPage();

    await unlock(user);

    const secretInput = screen.getByLabelText(
      /Your own secret/
    ) as HTMLInputElement;
    // autocomplete="new-password" plus the 1Password opt-out: an
    // operator-supplied secret is a credential, and no manager should
    // offer to save the one the operator just made up.
    expect(secretInput.getAttribute("autocomplete")).toBe("new-password");
    expect(secretInput.hasAttribute("data-1p-ignore")).toBe(true);
  });
});

describe("rotating a caller key (#127)", () => {
  // Rotation hands out a fresh plaintext and kills the old secret. The
  // tests pin the guard rails: the request only ever leaves through the
  // confirmation dialog, the dialog names the row it is about, the new
  // plaintext appears once, and the list refetches to the new mask.

  const ROTATED = {
    key: {
      id: 1,
      name: "Laptop",
      prefix: "sk-mgmt-",
      suffix: "9f8e",
      enabled: true,
      created_at: 1_700_000_000,
    },
    secret: "{{API_KEY_1il4ms0v}}",
  };

  function stubRotateApi(response: { status: number; body: unknown }) {
    const rotates: { path: string }[] = [];
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = typeof input === "string" ? input : input.toString();
        if (init?.method === "POST" && path.includes("/rotate")) {
          rotates.push({ path });
          return jsonResponse(response.body, response.status);
        }
        if (path === "/api/admin/caller-keys") return jsonResponse(CALLER_KEYS);
        if (path === "/api/admin/health") return jsonResponse(HEALTH);
        return jsonResponse({});
      }
    );
    vi.stubGlobal("fetch", fetchMock);
    return rotates;
  }

  it("opens a confirmation that names the key and its consequence", async () => {
    const rotates = stubRotateApi({ status: 200, body: ROTATED });
    const user = userEvent.setup();
    renderApiKeysPage();

    await unlock(user);
    await user.click(
      document.getElementById("adminCallerKeyRotate-1") as HTMLElement
    );

    expect(screen.getByText(/Rotate "Laptop"\?/)).toBeTruthy();
    expect(
      document.getElementById("callerKeyConfirmMessage")?.textContent
    ).toContain("Clients using this key will need the new key");
    // Opening the dialog sends nothing: the request leaves only from the
    // confirm button.
    expect(rotates).toHaveLength(0);
  });

  it("sends nothing when the operator cancels", async () => {
    const rotates = stubRotateApi({ status: 200, body: ROTATED });
    const user = userEvent.setup();
    renderApiKeysPage();

    await unlock(user);
    await user.click(
      document.getElementById("adminCallerKeyRotate-1") as HTMLElement
    );
    await user.click(
      document.getElementById("callerKeyConfirmCancel") as HTMLElement
    );

    expect(screen.queryByText(/Rotate "Laptop"\?/)).toBeNull();
    expect(rotates).toHaveLength(0);
  });

  it("rotates from the dialog and shows the new plaintext once", async () => {
    const rotates = stubRotateApi({ status: 200, body: ROTATED });
    const user = userEvent.setup();
    renderApiKeysPage();

    await unlock(user);
    await user.click(
      document.getElementById("adminCallerKeyRotate-1") as HTMLElement
    );
    await user.click(
      document.getElementById("callerKeyConfirmOk") as HTMLElement
    );

    await waitFor(() => expect(rotates).toHaveLength(1));
    expect(rotates[0].path).toBe("/api/admin/caller-keys/1/rotate");

    const banner = await waitFor(() =>
      document.getElementById("callerKeySecret")
    );
    expect(banner?.textContent).toContain(ROTATED.secret);
    // The banner tells the rotated story, not the created one.
    expect(document.getElementById("callerKeyCreated")?.textContent).toContain(
      "the old one stopped working"
    );
    // The dialog is done; the mask refetches to the new hint.
    await waitFor(() =>
      expect(screen.queryByText(/Rotate "Laptop"\?/)).toBeNull()
    );
  });

  it("reports a failed rotate on the panel's alert line", async () => {
    stubRotateApi({
      status: 404,
      body: { error: { message: "unknown caller key 1" } },
    });
    const user = userEvent.setup();
    renderApiKeysPage();

    await unlock(user);
    await user.click(
      document.getElementById("adminCallerKeyRotate-1") as HTMLElement
    );
    await user.click(
      document.getElementById("callerKeyConfirmOk") as HTMLElement
    );

    await waitFor(() =>
      expect(document.getElementById("apiKeysError")?.textContent).toContain(
        "unknown caller key 1"
      )
    );
    // A failed rotate produced no plaintext, so there is no banner.
    expect(document.getElementById("callerKeyCreated")).toBeNull();
  });

  it("drops an in-flight rotate failure across a session boundary", async () => {
    let finishRotate!: (response: Response) => void;
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const path = typeof input === "string" ? input : input.toString();
      if (init?.method === "POST" && path.includes("/rotate")) {
        return new Promise<Response>((resolve) => {
          finishRotate = resolve;
        });
      }
      if (path === "/api/admin/caller-keys") {
        return Promise.resolve(jsonResponse(CALLER_KEYS));
      }
      if (path === "/api/admin/health") {
        return Promise.resolve(jsonResponse(HEALTH));
      }
      return Promise.resolve(jsonResponse({}));
    });
    vi.stubGlobal("fetch", fetchMock);

    const user = userEvent.setup();
    renderApiKeysPage();
    await unlock(user);
    await user.click(
      document.getElementById("adminCallerKeyRotate-1") as HTMLElement
    );
    await user.click(
      document.getElementById("callerKeyConfirmOk") as HTMLElement
    );

    await user.click(document.getElementById("adminLock") as HTMLElement);
    await unlock(user, "replacement-management-key");
    await user.click(
      document.getElementById("adminCallerKeyRotate-2") as HTMLElement
    );

    finishRotate(
      jsonResponse({ error: { message: "old session rotate failed" } }, 500)
    );

    await waitFor(() =>
      expect(document.getElementById("callerKeyConfirmOk")).not.toBeDisabled()
    );
    expect(screen.getByText(/Rotate "CI"\?/)).toBeTruthy();
    expect(
      document.getElementById("apiKeysError")?.textContent ?? ""
    ).not.toContain("old session rotate failed");
    expect(document.getElementById("callerKeyCreated")).toBeNull();
  });

  it("keeps a new rotate dialog open when an old session succeeds", async () => {
    let finishRotate!: (response: Response) => void;
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const path = typeof input === "string" ? input : input.toString();
      if (init?.method === "POST" && path.includes("/rotate")) {
        return new Promise<Response>((resolve) => {
          finishRotate = resolve;
        });
      }
      if (path === "/api/admin/caller-keys") {
        return Promise.resolve(jsonResponse(CALLER_KEYS));
      }
      if (path === "/api/admin/health") {
        return Promise.resolve(jsonResponse(HEALTH));
      }
      return Promise.resolve(jsonResponse({}));
    });
    vi.stubGlobal("fetch", fetchMock);

    const user = userEvent.setup();
    renderApiKeysPage();
    await unlock(user);
    await user.click(
      document.getElementById("adminCallerKeyRotate-1") as HTMLElement
    );
    await user.click(
      document.getElementById("callerKeyConfirmOk") as HTMLElement
    );

    await user.click(document.getElementById("adminLock") as HTMLElement);
    await unlock(user, "replacement-management-key");
    await user.click(
      document.getElementById("adminCallerKeyRotate-2") as HTMLElement
    );

    finishRotate(jsonResponse(ROTATED));

    await waitFor(() =>
      expect(document.getElementById("callerKeyConfirmOk")).not.toBeDisabled()
    );
    expect(screen.getByText(/Rotate "CI"\?/)).toBeTruthy();
    expect(document.getElementById("callerKeyCreated")).toBeNull();
  });
});

describe("caller-key row mutations (#128)", () => {
  // The switch, the inline rename, and the delete dialog are the page's
  // three writers on an existing row. The tests pin the routes, the
  // confirm-before-delete rule, and the warning line that says a
  // disable/delete did not actually revoke the credential.

  function stubMutationApi(
    respond: (method: string, path: string) => { status: number; body: unknown }
  ) {
    const calls: { method: string; path: string; body?: unknown }[] = [];
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = typeof input === "string" ? input : input.toString();
        const method = init?.method ?? "GET";
        if (path === "/api/admin/caller-keys" && method === "GET") {
          return jsonResponse(CALLER_KEYS);
        }
        if (path === "/api/admin/health") return jsonResponse(HEALTH);
        if (method !== "GET") {
          calls.push({
            method,
            path,
            body: init?.body ? JSON.parse(String(init.body)) : undefined,
          });
          const answer = respond(method, path);
          return jsonResponse(answer.body, answer.status);
        }
        return jsonResponse({});
      }
    );
    vi.stubGlobal("fetch", fetchMock);
    return calls;
  }

  beforeEach(() => {
    window.sessionStorage.clear();
    window.localStorage.clear();
    window.sessionStorage.setItem("api_key", "bearer-key");
    window.location.hash = "#admin/api-keys";
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("the switch toggles a key and surfaces the mirror warning", async () => {
    const calls = stubMutationApi(() => ({
      status: 200,
      body: {
        key: {
          id: 1,
          name: "Laptop",
          prefix: "sk-mgmt-",
          suffix: "a1b2",
          enabled: false,
          created_at: 1_700_000_000,
          updated_at: 1_700_000_100,
        },
        warning:
          "still live via API_KEYS — remove it from the deploy to revoke it",
      },
    }));
    const user = userEvent.setup();
    renderApiKeysPage();

    await unlock(user);
    await user.click(
      document.getElementById("adminCallerKeySwitch-1") as HTMLElement
    );

    await waitFor(() =>
      expect(
        calls.some(
          (c) =>
            c.method === "POST" && c.path === "/api/admin/caller-keys/1/toggle"
        )
      ).toBe(true)
    );
    // The answer's warning is the operator's information: disabling the
    // row did not revoke the credential while it lives in env.
    await waitFor(() =>
      expect(document.getElementById("apiKeysNotice")?.textContent).toContain(
        "still live via API_KEYS"
      )
    );
  });

  it("rename saves inline and refetches", async () => {
    const calls = stubMutationApi(() => ({
      status: 200,
      body: {
        key: {
          id: 1,
          name: "deploy-ci",
          prefix: "sk-mgmt-",
          suffix: "a1b2",
          enabled: true,
          created_at: 1_700_000_000,
          updated_at: 1_700_000_100,
        },
      },
    }));
    const user = userEvent.setup();
    renderApiKeysPage();

    await unlock(user);
    await user.click(
      document.getElementById("adminCallerKeyRename-1") as HTMLElement
    );
    const input = document.getElementById(
      "adminCallerKeyRenameInput-1"
    ) as HTMLInputElement;
    expect(input.value).toBe("Laptop");
    await user.type(input, "2");
    await user.click(
      document.getElementById("adminCallerKeyRenameSave-1") as HTMLElement
    );

    await waitFor(() =>
      expect(
        calls.some(
          (c) =>
            c.method === "POST" &&
            c.path === "/api/admin/caller-keys/1/rename" &&
            (c.body as { name?: string })?.name === "Laptop2"
        )
      ).toBe(true)
    );
  });

  it("delete goes through the confirmation and sends DELETE", async () => {
    const calls = stubMutationApi(() => ({
      status: 200,
      body: { deleted: true, id: 1 },
    }));
    const user = userEvent.setup();
    renderApiKeysPage();

    await unlock(user);
    await user.click(
      document.getElementById("adminCallerKeyDelete-1") as HTMLElement
    );

    // Nothing is sent until the dialog says so, and the dialog names the
    // consequence.
    expect(calls).toHaveLength(0);
    expect(
      document.getElementById("callerKeyConfirmMessage")?.textContent
    ).toContain("Clients using this key will lose access");

    await user.click(
      document.getElementById("callerKeyConfirmOk") as HTMLElement
    );
    await waitFor(() =>
      expect(
        calls.some(
          (c) => c.method === "DELETE" && c.path === "/api/admin/caller-keys/1"
        )
      ).toBe(true)
    );
    expect(screen.queryByText(/Delete "Laptop"\?/)).toBeNull();
  });
});

describe("review fixes: session teardown (M2)", () => {
  // The secret-bearing state used to survive a lock: the form stayed
  // mounted inside the hidden panel, and the 401/403 paths locked without
  // clearing the banner. These pin the teardown.

  function stubQuietApi() {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const path = typeof input === "string" ? input : input.toString();
      if (path === "/api/admin/caller-keys") return jsonResponse(CALLER_KEYS);
      if (path === "/api/admin/health") return jsonResponse(HEALTH);
      return jsonResponse({});
    });
    vi.stubGlobal("fetch", fetchMock);
  }

  beforeEach(() => {
    window.sessionStorage.clear();
    window.localStorage.clear();
    window.sessionStorage.setItem("api_key", "bearer-key");
    window.location.hash = "#admin/api-keys";
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("the typed secret does not survive a lock and unlock", async () => {
    stubQuietApi();
    const user = userEvent.setup();
    renderApiKeysPage();

    await unlock(user);
    const field = screen.getByLabelText(/Your own secret/i) as HTMLInputElement;
    await user.type(field, "typed-before-lock-123456");
    expect(field.value).toBe("typed-before-lock-123456");

    await user.click(document.getElementById("adminLock") as HTMLElement);
    await user.type(screen.getByLabelText(/Management Key/i), "management-key");
    await user.click(screen.getByTestId("adminUnlock"));

    const after = screen.getByLabelText(/Your own secret/i) as HTMLInputElement;
    // The form is remounted from empty: nothing the previous session typed
    // is left for the next person at this browser.
    expect(after.value).toBe("");
  });

  it("the add-key form is not mounted while locked", async () => {
    stubQuietApi();
    const user = userEvent.setup();
    renderApiKeysPage();

    await unlock(user);
    expect(document.getElementById("callerKeyCreateSection")).not.toBeNull();

    await user.click(document.getElementById("adminLock") as HTMLElement);
    expect(document.getElementById("callerKeyCreateSection")).toBeNull();
  });
});

describe("review fixes: failed create leaves no secret behind (M3)", () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    window.localStorage.clear();
    window.sessionStorage.setItem("api_key", "bearer-key");
    window.location.hash = "#admin/api-keys";
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("the mutation cache holds no create entry after a failure", async () => {
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = typeof input === "string" ? input : input.toString();
        if (init?.method === "POST" && path === "/api/admin/caller-keys") {
          return jsonResponse(
            { error: { message: "duplicate name", type: "x", code: null } },
            409
          );
        }
        if (path === "/api/admin/caller-keys") return jsonResponse(CALLER_KEYS);
        if (path === "/api/admin/health") return jsonResponse(HEALTH);
        return jsonResponse({});
      }
    );
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    const { client } = renderApiKeysPage();

    await unlock(user);
    await user.type(screen.getByLabelText(/Name/), "CI");
    await user.type(
      screen.getByLabelText(/Your own secret/),
      "typed-secret-abcdef"
    );
    await user.click(screen.getByRole("button", { name: /Add key/i }));

    await waitFor(() =>
      expect(
        document.getElementById("callerKeyAddError")?.textContent
      ).toContain("duplicate name")
    );
    // The failed request's variables carried the typed secret; the cache
    // must not keep them.
    const entries = client
      .getMutationCache()
      .findAll({ mutationKey: ["admin", "mutation", "create-caller-key"] });
    expect(entries).toEqual([]);
  });
});

describe("review fixes: dialog and switch affordances (M4, M6)", () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    window.localStorage.clear();
    window.sessionStorage.setItem("api_key", "bearer-key");
    window.location.hash = "#admin/api-keys";
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("the switch renders as a styled control, not an empty button", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const path = typeof input === "string" ? input : input.toString();
        if (path === "/api/admin/caller-keys") return jsonResponse(CALLER_KEYS);
        if (path === "/api/admin/health") return jsonResponse(HEALTH);
        return jsonResponse({});
      })
    );
    const user = userEvent.setup();
    renderApiKeysPage();
    await unlock(user);

    const switchEl = document.getElementById("adminCallerKeySwitch-1");
    expect(switchEl).not.toBeNull();
    // M6: without a class the button had no track, no thumb and no focus
    // ring — an invisible hit area.
    expect(switchEl?.className).toContain("ck-switch");
    expect(switchEl?.getAttribute("role")).toBe("switch");
    expect(switchEl?.getAttribute("aria-checked")).toBe("true");
  });

  it("the backdrop cannot dismiss a dialog while its request is in flight", async () => {
    // Rotate never resolves: the dialog must stay put while busy.
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = typeof input === "string" ? input : input.toString();
        if (init?.method === "POST" && path.includes("/rotate")) {
          return new Promise<Response>(() => {});
        }
        if (path === "/api/admin/caller-keys") return jsonResponse(CALLER_KEYS);
        if (path === "/api/admin/health") return jsonResponse(HEALTH);
        return jsonResponse({});
      })
    );
    const user = userEvent.setup();
    renderApiKeysPage();
    await unlock(user);

    await user.click(
      document.getElementById("adminCallerKeyRotate-1") as HTMLElement
    );
    await user.click(
      document.getElementById("callerKeyConfirmOk") as HTMLElement
    );

    // Busy: a backdrop click must not close the dialog.
    const backdrop = document.getElementById("callerKeyConfirmBackdrop");
    expect(backdrop).not.toBeNull();
    await user.click(backdrop as HTMLElement);
    expect(document.getElementById("callerKeyConfirmBackdrop")).not.toBeNull();
  });
});

describe("review F5: the confirm dialog is actually a dialog", () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    window.localStorage.clear();
    window.sessionStorage.setItem("api_key", "bearer-key");
    window.location.hash = "#admin/api-keys";
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubQuietApi() {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const path = typeof input === "string" ? input : input.toString();
        if (path === "/api/admin/caller-keys") return jsonResponse(CALLER_KEYS);
        if (path === "/api/admin/health") return jsonResponse(HEALTH);
        return jsonResponse({});
      })
    );
  }

  it("Escape closes the dialog", async () => {
    stubQuietApi();
    const user = userEvent.setup();
    renderApiKeysPage();
    await unlock(user);

    await user.click(
      document.getElementById("adminCallerKeyRotate-1") as HTMLElement
    );
    expect(document.getElementById("callerKeyConfirmBackdrop")).not.toBeNull();

    // Before the fix the handler sat on the backdrop — a sibling of the
    // trigger — so a keydown from the focused button never reached it and
    // Escape did nothing.
    await user.keyboard("{Escape}");
    expect(document.getElementById("callerKeyConfirmBackdrop")).toBeNull();
  });

  it("moves focus into the dialog when it opens", async () => {
    stubQuietApi();
    const user = userEvent.setup();
    renderApiKeysPage();
    await unlock(user);

    await user.click(
      document.getElementById("adminCallerKeyDelete-1") as HTMLElement
    );
    expect(document.activeElement).toBe(
      document.getElementById("callerKeyConfirmCancel")
    );
  });

  it("keeps Tab inside the dialog", async () => {
    stubQuietApi();
    const user = userEvent.setup();
    renderApiKeysPage();
    await unlock(user);

    await user.click(
      document.getElementById("adminCallerKeyRotate-1") as HTMLElement
    );

    const cancel = document.getElementById("callerKeyConfirmCancel")!;
    cancel.focus();
    cancel.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Tab",
        shiftKey: true,
        bubbles: true,
      })
    );
    expect(document.activeElement).toBe(
      document.getElementById("callerKeyConfirmOk")
    );
  });

  it("Escape does not dismiss a request that is already in flight", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = typeof input === "string" ? input : input.toString();
        if (init?.method === "POST" && path.includes("/rotate")) {
          return new Promise<Response>(() => {});
        }
        if (path === "/api/admin/caller-keys") return jsonResponse(CALLER_KEYS);
        if (path === "/api/admin/health") return jsonResponse(HEALTH);
        return jsonResponse({});
      })
    );
    const user = userEvent.setup();
    renderApiKeysPage();
    await unlock(user);

    await user.click(
      document.getElementById("adminCallerKeyRotate-1") as HTMLElement
    );
    await user.click(
      document.getElementById("callerKeyConfirmOk") as HTMLElement
    );
    await user.keyboard("{Escape}");
    expect(document.getElementById("callerKeyConfirmBackdrop")).not.toBeNull();
  });
});

describe("review F2: the rotate banner admits a surviving old secret", () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    window.localStorage.clear();
    window.sessionStorage.setItem("api_key", "bearer-key");
    window.location.hash = "#admin/api-keys";
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("shows the warning when rotation could not revoke the old secret", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = typeof input === "string" ? input : input.toString();
        if (init?.method === "POST" && path.includes("/rotate")) {
          return jsonResponse({
            key: {
              id: 1,
              name: "CI",
              prefix: "ck_",
              suffix: "cd34",
              enabled: true,
              created_at: 1,
            },
            secret: "{{SECRET_rotated}}",
            warning:
              "This key's old secret is also an API_KEYS value, so it still authenticates.",
          });
        }
        if (path === "/api/admin/caller-keys") return jsonResponse(CALLER_KEYS);
        if (path === "/api/admin/health") return jsonResponse(HEALTH);
        return jsonResponse({});
      })
    );
    const user = userEvent.setup();
    renderApiKeysPage();
    await unlock(user);

    await user.click(
      document.getElementById("adminCallerKeyRotate-1") as HTMLElement
    );
    await user.click(
      document.getElementById("callerKeyConfirmOk") as HTMLElement
    );

    await waitFor(() =>
      expect(
        document.getElementById("callerKeyRotationWarning")?.textContent
      ).toContain("still authenticates")
    );
    // The banner must not keep claiming the old one is dead.
    expect(document.getElementById("callerKeyCreated")?.textContent).toContain(
      "the old one still works"
    );
  });

  it("does not end the next session for a stale request's 401", async () => {
    let releaseFirstCreate = () => {};
    const firstCreateStarted = new Promise<void>((resolve) => {
      releaseFirstCreate = resolve;
    });
    let createAttempts = 0;
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = typeof input === "string" ? input : input.toString();
        const method = init?.method ?? "GET";
        if (method === "POST" && path === "/api/admin/caller-keys") {
          createAttempts += 1;
          await firstCreateStarted;
          return jsonResponse(
            { error: { message: "Session expired. Please sign in again." } },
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
    const firstSessionId = screen.getByTestId("api-key-session").textContent;

    // Session A: a create is accepted and left in flight.
    await user.type(screen.getByLabelText(/Name/i), "Stale create");
    await user.click(
      document.getElementById("callerKeyAddSubmit") as HTMLElement
    );
    await waitFor(() => expect(createAttempts).toBe(1));

    // Session B: lock and unlock again while A's request is still open.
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
      expect(screen.getByTestId("api-key-session").textContent).not.toBe(
        firstSessionId
      )
    );
    const secondSessionId = screen.getByTestId("api-key-session").textContent;

    // A's answer lands now, carrying a 401 that belongs to session A.
    releaseFirstCreate();
    await waitFor(() => expect(createAttempts).toBe(1));
    await waitFor(() =>
      expect(document.getElementById("apiKeysError")?.textContent ?? "").toBe(
        ""
      )
    );

    // Session B must still be the session on screen.
    expect(screen.getByTestId("api-key-session").textContent).toBe(
      secondSessionId
    );
    expect(
      document.getElementById("adminCallerKeysPanel")?.className ?? ""
    ).not.toContain("hidden");
    expect(window.sessionStorage.getItem("api_key")).toBe("bearer-key");
  });
});
