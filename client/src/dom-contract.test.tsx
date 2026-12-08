import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { AdminKeyProvider } from "./app/admin-key";
import { AuthProvider } from "./app/auth";
import { ThemeProvider } from "./app/theme";
import { AdminShell } from "./components/Workbench/AdminShell";
import { GeneratorView } from "./components/Playground/GeneratorView";
import { useHashRoute } from "./app/hash-route";

/**
 * The DOM contract.
 *
 * The legacy page's element ids are a published contract: the Playwright
 * suite, the documentation and the operator's own bookmarks all address
 * them. The React client keeps every one of them, so a selector written
 * against the old page still finds its element.
 */

const HEALTH = {
  providers: [
    {
      id: "cloudflare",
      displayName: "Cloudflare Workers AI",
      transport: "cloudflare-rest",
    },
  ],
  keys: [
    {
      id: 1,
      providerId: "cloudflare",
      label: "key-1",
      weight: 1,
      enabled: true,
      activeVersion: 1,
      accountId: "acct-1",
    },
  ],
  exposure: [],
  configVersion: 1,
  hasServableCredential: true,
  hasServableCredentialByProvider: { cloudflare: true },
};

const MODELS = [
  {
    id: "sdxl",
    name: "SDXL",
    description: "A text-to-image model.",
    taskTypes: ["text-to-image"],
    parameters: {
      width: { cfParam: "width", type: "integer" },
      height: { cfParam: "height", type: "integer" },
      steps: { cfParam: "steps", type: "integer" },
    },
    limits: {
      maxPromptLength: 1024,
      defaultSteps: 4,
      maxSteps: 20,
      minWidth: 512,
      maxWidth: 4096,
      minHeight: 512,
      maxHeight: 4096,
      supportedSizes: ["1024x1024"],
    },
    provider: "cloudflare",
    inferenceProvider: "cloudflare",
    available: true,
  },
];

function jsonResponse(ok: boolean, body: unknown, status = 200): Response {
  return {
    ok,
    status,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function stubApi() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const path = typeof input === "string" ? input : input.toString();
      if (path === "/api/internal/models") return jsonResponse(true, MODELS);
      if (path === "/api/admin/health") return jsonResponse(true, HEALTH);
      return jsonResponse(true, {});
    })
  );
}

function wrapper(client: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={client}>
        <ThemeProvider>
          <AuthProvider>
            <AdminKeyProvider>{children}</AdminKeyProvider>
          </AuthProvider>
        </ThemeProvider>
      </QueryClientProvider>
    );
  };
}

function newClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
}

/**
 * The admin shell as the app mounts it: the route comes from the hash,
 * so a hash change really does swap the screen.
 */
function RoutedAdminShell() {
  const route = useHashRoute();
  if (route !== "admin" && route !== "admin-api-keys") return null;
  return <AdminShell route={route} />;
}

describe("the generator's DOM contract", () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    window.localStorage.clear();
    window.sessionStorage.setItem("api_key", "bearer-key");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("keeps every element id the legacy page published", async () => {
    stubApi();
    render(<GeneratorView />, { wrapper: wrapper(newClient()) });

    // The ids that are always present.
    for (const id of [
      "generatorView",
      "generatorViewTitle",
      "model",
      "modelError",
      "prompt",
      "toggleAdvanced",
      "advancedOptions",
      "noKeysWarning",
      "submitButton",
      "downloadButton",
      "loadingOverlay",
      "initialPrompt",
      "aiImage",
      "imageInfo",
      "usedModel",
      "generationTime",
      "generateError",
      "themeToggle",
      "logoutButton",
      "adminWorkbenchButton",
    ]) {
      expect(document.getElementById(id), id).not.toBeNull();
    }

    // The ids that belong to controls the selected model declares. The
    // model here declares width, height and steps, so the size and steps
    // controls are rendered; guidance and the negative prompt are not.
    await userEvent.click(document.getElementById("toggleAdvanced")!);
    await waitFor(() =>
      expect(document.getElementById("sizeWrap")).not.toBeNull()
    );
    for (const id of ["sizeWrap", "size", "stepsWrap", "steps"]) {
      expect(document.getElementById(id), id).not.toBeNull();
    }
    expect(document.getElementById("guidanceWrap")).toBeNull();
    expect(document.getElementById("negativePromptWrap")).toBeNull();
  });
});

describe("the workbench's DOM contract", () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    window.localStorage.clear();
    window.sessionStorage.setItem("api_key", "bearer-key");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("keeps every element id the legacy page published", async () => {
    stubApi();
    const user = userEvent.setup();
    render(<AdminShell route="admin" />, { wrapper: wrapper(newClient()) });

    // The ids that are always present, locked or not. The admin area is
    // rendered through its shell, which owns the spaces rail, the one
    // gate, and the lock/theme/logout controls the workbench header used
    // to carry. `adminBackBtn` and `adminApiKeysBtn` are gone: the rail
    // is the navigation now.
    for (const id of [
      "adminShell",
      "adminNav",
      "adminSkipLink",
      "adminNavPlayground",
      "adminView",
      "adminViewTitle",
      "adminGate",
      "adminKey",
      "adminUnlock",
      "adminError",
      "adminNotice",
      "adminPanelError",
      "adminChipsActive",
      "adminChipsFamilies",
      "adminLock",
      "themeToggleAdmin",
      "logoutButtonAdmin",
      "adminNavSpaces",
    ]) {
      expect(document.getElementById(id), id).not.toBeNull();
    }

    // The admin spaces are hidden while locked, and reveal on unlock.
    expect(document.getElementById("adminNavSpaces")?.className).toContain(
      "hidden"
    );

    await user.type(screen.getByLabelText(/Management Key/i), "management-key");
    await user.click(screen.getByRole("button", { name: /Unlock/i }));
    await waitFor(() =>
      expect(document.getElementById("adminRail")).not.toBeNull()
    );

    expect(document.getElementById("adminNavSpaces")?.className).not.toContain(
      "hidden"
    );

    // The rail lists both spaces, and the one that is open says so.
    const spaces = document.querySelectorAll("#adminNav a[aria-current]");
    expect(spaces.length).toBe(1);
    expect(spaces[0].id).toBe("adminNav-admin");
    expect(document.getElementById("adminNav-admin-api-keys")).not.toBeNull();

    // The ids that need the panel open.
    for (const id of [
      "adminPanel",
      "adminRail",
      "adminKeys",
      "adminKeysHead",
      "adminAddKey",
      "adminFamilyName",
    ]) {
      expect(document.getElementById(id), id).not.toBeNull();
    }
  });

  it("keeps every element id of the add/edit drawer", async () => {
    stubApi();
    const user = userEvent.setup();
    render(<AdminShell route="admin" />, { wrapper: wrapper(newClient()) });

    await user.type(screen.getByLabelText(/Management Key/i), "management-key");
    await user.click(screen.getByRole("button", { name: /Unlock/i }));
    await waitFor(() =>
      expect(document.getElementById("adminAddKey")).not.toBeNull()
    );
    await user.click(document.getElementById("adminAddKey")!);
    await waitFor(() =>
      expect(document.getElementById("adminSheet")).not.toBeNull()
    );

    for (const id of [
      "adminSheet",
      "adminSheetEyebrow",
      "adminSheetTitle",
      "adminSheetNote",
      "adminSheetAcctField",
      "adminSheetAcct",
      "adminSheetToken",
      "adminSheetTokenHint",
      "adminSheetTokenEye",
      "adminSheetWeight",
      "adminSheetEnabled",
      "adminSheetError",
      "adminSheetSave",
      "adminSheetCancel",
    ]) {
      expect(document.getElementById(id), id).not.toBeNull();
    }
  });

  it("moves between the two spaces through the rail and keeps one session", async () => {
    stubApi();
    const user = userEvent.setup();
    // The shell is mounted the way the app mounts it: the route comes from
    // the hash, so clicking a rail entry really swaps the screen.
    window.location.hash = "#admin";
    render(<RoutedAdminShell />, { wrapper: wrapper(newClient()) });

    await user.type(screen.getByLabelText(/Management Key/i), "management-key");
    await user.click(screen.getByRole("button", { name: /Unlock/i }));
    await waitFor(() =>
      expect(document.getElementById("adminRail")).not.toBeNull()
    );

    // The nav is the way between the spaces, and it is labelled.
    const nav = document.getElementById("adminNav");
    expect(nav?.getAttribute("aria-label")).toBe("Administration");
    expect(nav?.querySelector("a[href='#admin/api-keys']")).not.toBeNull();
    expect(nav?.querySelector("a[href='#admin']")).not.toBeNull();

    // Following the API-keys entry lands on that route.
    await user.click(screen.getByRole("link", { name: /API keys/i }));
    await waitFor(() => expect(window.location.hash).toBe("#admin/api-keys"));
    // The other screen is really rendered, and the gate stays unlocked:
    // one session across the two screens.
    await waitFor(() =>
      expect(document.getElementById("apiKeysView")).not.toBeNull()
    );
    expect(document.getElementById("adminGate")?.className).toContain("hidden");
  });

  it("labels the mobile drawer, which has no room for an icon-only rail", async () => {
    // A phone collapses the rail by default, but the drawer is the only
    // navigation on a small screen: its links must carry their labels, not
    // just their icons, or they have no accessible name at all.
    const originalWidth = window.innerWidth;
    Object.defineProperty(window, "innerWidth", {
      value: 390,
      writable: true,
      configurable: true,
    });

    try {
      stubApi();
      const user = userEvent.setup();
      render(<AdminShell route="admin" />, { wrapper: wrapper(newClient()) });

      await user.type(
        screen.getByLabelText(/Management Key/i),
        "management-key"
      );
      await user.click(screen.getByRole("button", { name: /Unlock/i }));
      await waitFor(() =>
        expect(
          document.getElementById("adminNavSpaces")?.className
        ).not.toContain("hidden")
      );

      // Collapsed, the rail hides its labels; the drawer must not.
      expect(
        document.getElementById("adminNav-admin")?.textContent
      ).not.toContain("Provider credentials");

      await user.click(screen.getByRole("button", { name: /Open menu/i }));

      expect(document.getElementById("adminNav-admin")?.textContent).toContain(
        "Provider credentials"
      );
      expect(
        document.getElementById("adminNav-admin-api-keys")?.textContent
      ).toContain("API keys");
      expect(document.getElementById("adminLock")?.textContent).toContain(
        "Lock"
      );
    } finally {
      Object.defineProperty(window, "innerWidth", {
        value: originalWidth,
        writable: true,
        configurable: true,
      });
    }
  });

  it("keeps the closed drawer out of the tab order and moves focus into the open one", async () => {
    // Below md the drawer is the only navigation, so it is a modal
    // surface: closed, it must not be reachable by Tab; open, focus must
    // move into it instead of staying on the button behind the scrim.
    const originalWidth = window.innerWidth;
    const offsetParentDescriptor = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "offsetParent"
    );
    Object.defineProperty(HTMLElement.prototype, "offsetParent", {
      configurable: true,
      get(this: HTMLElement) {
        return this.classList.contains("max-md:hidden") ? null : document.body;
      },
    });
    Object.defineProperty(window, "innerWidth", {
      value: 390,
      writable: true,
      configurable: true,
    });

    try {
      stubApi();
      const user = userEvent.setup();
      render(<AdminShell route="admin" />, { wrapper: wrapper(newClient()) });

      await user.type(
        screen.getByLabelText(/Management Key/i),
        "management-key"
      );
      await user.click(screen.getByRole("button", { name: /Unlock/i }));
      await waitFor(() =>
        expect(document.getElementById("adminRail")).not.toBeNull()
      );

      const nav = document.getElementById("adminNav");
      expect(nav?.className).toContain("max-md:invisible");

      await user.click(screen.getByRole("button", { name: /Open menu/i }));

      // The drawer is a modal surface while it is open.
      expect(nav?.getAttribute("role")).toBe("dialog");
      expect(nav?.getAttribute("aria-modal")).toBe("true");
      expect(nav?.contains(document.activeElement)).toBe(true);

      const drawer = nav as HTMLElement;
      const focusables = Array.from(
        drawer.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"])'
        )
      ).filter(
        (element) =>
          element.offsetParent !== null || element === document.activeElement
      );
      expect(
        focusables.some((element) =>
          element.classList.contains("max-md:hidden")
        )
      ).toBe(false);
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      last.focus();
      await user.tab();
      expect(document.activeElement).toBe(first);
      first.focus();
      await user.tab({ shift: true });
      expect(document.activeElement).toBe(last);
    } finally {
      if (offsetParentDescriptor) {
        Object.defineProperty(
          HTMLElement.prototype,
          "offsetParent",
          offsetParentDescriptor
        );
      } else {
        delete (HTMLElement.prototype as { offsetParent?: Element | null })
          .offsetParent;
      }
      Object.defineProperty(window, "innerWidth", {
        value: originalWidth,
        writable: true,
        configurable: true,
      });
    }
  });

  it("leaves modal mode when the viewport crosses to the desktop rail", async () => {
    const originalWidth = window.innerWidth;
    const matchMediaDescriptor = Object.getOwnPropertyDescriptor(
      window,
      "matchMedia"
    );
    const offsetParentDescriptor = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "offsetParent"
    );
    let breakpointListener: ((event: MediaQueryListEvent) => void) | undefined;
    const media = {
      matches: false,
      media: "(min-width: 768px)",
      onchange: null,
      addEventListener: (
        _type: string,
        listener: EventListenerOrEventListenerObject
      ) => {
        breakpointListener = listener as (event: MediaQueryListEvent) => void;
      },
      removeEventListener: vi.fn(),
    } as unknown as MediaQueryList;
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn(() => media),
    });
    Object.defineProperty(HTMLElement.prototype, "offsetParent", {
      configurable: true,
      get(this: HTMLElement) {
        return this.classList.contains("max-md:hidden") ? null : document.body;
      },
    });
    Object.defineProperty(window, "innerWidth", {
      value: 390,
      writable: true,
      configurable: true,
    });

    try {
      stubApi();
      const user = userEvent.setup();
      render(<AdminShell route="admin" />, { wrapper: wrapper(newClient()) });
      await user.type(
        screen.getByLabelText(/Management Key/i),
        "management-key"
      );
      await user.click(screen.getByRole("button", { name: /Unlock/i }));
      await user.click(screen.getByRole("button", { name: /Open menu/i }));

      const nav = document.getElementById("adminNav") as HTMLElement;
      expect(nav.getAttribute("role")).toBe("dialog");
      const focusables = Array.from(
        nav.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"])'
        )
      ).filter(
        (element) =>
          element.offsetParent !== null || element === document.activeElement
      );
      const first = focusables[0];
      focusables[focusables.length - 1].focus();

      Object.defineProperty(window, "innerWidth", {
        value: 800,
        writable: true,
        configurable: true,
      });
      breakpointListener?.({ matches: true } as MediaQueryListEvent);

      await waitFor(() => expect(nav.getAttribute("role")).toBeNull());
      expect(nav.getAttribute("aria-modal")).toBeNull();
      // The focused nav item stays in the now-visible rail; the hidden
      // mobile menu button does not steal focus during the resize.
      expect(nav.contains(document.activeElement)).toBe(true);
      await user.tab();
      expect(document.activeElement).not.toBe(first);
    } finally {
      if (matchMediaDescriptor) {
        Object.defineProperty(window, "matchMedia", matchMediaDescriptor);
      } else {
        Reflect.deleteProperty(window, "matchMedia");
      }
      if (offsetParentDescriptor) {
        Object.defineProperty(
          HTMLElement.prototype,
          "offsetParent",
          offsetParentDescriptor
        );
      } else {
        Reflect.deleteProperty(HTMLElement.prototype, "offsetParent");
      }
      Object.defineProperty(window, "innerWidth", {
        value: originalWidth,
        writable: true,
        configurable: true,
      });
    }
  });

  it("closes the drawer on Escape without leaving the admin area", async () => {
    // The workbench listens for Escape on the document and clears the
    // hash, which would leave the admin area and lock the key. The
    // drawer has to take the Escape first.
    const originalWidth = window.innerWidth;
    Object.defineProperty(window, "innerWidth", {
      value: 390,
      writable: true,
      configurable: true,
    });

    try {
      stubApi();
      const user = userEvent.setup();
      window.location.hash = "#admin";
      render(<AdminShell route="admin" />, { wrapper: wrapper(newClient()) });

      await user.type(
        screen.getByLabelText(/Management Key/i),
        "management-key"
      );
      await user.click(screen.getByRole("button", { name: /Unlock/i }));
      await user.click(screen.getByRole("button", { name: /Open menu/i }));

      await user.keyboard("{Escape}");

      await waitFor(() =>
        expect(document.getElementById("adminNav")?.className).toContain(
          "max-md:invisible"
        )
      );
      // Still in the admin area: the hash was not cleared.
      expect(window.location.hash).toBe("#admin");
      await waitFor(() =>
        expect(document.activeElement).toBe(
          screen.getByRole("button", { name: /Open menu/i })
        )
      );
    } finally {
      Object.defineProperty(window, "innerWidth", {
        value: originalWidth,
        writable: true,
        configurable: true,
      });
    }
  });
});
