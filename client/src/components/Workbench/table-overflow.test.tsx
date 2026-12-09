import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { CallerKeyTable } from "./CallerKeyTable";
import { KeyTable } from "./KeyTable";
import type { AdminKey, AdminProvider } from "../../api/types";

/**
 * The workbench tables on a phone.
 *
 * Both tables carry a fixed set of columns with `whitespace-nowrap`
 * headers, so on a narrow screen the table is wider than the panel. A
 * table wider than its panel pushes its action buttons past the edge of
 * the viewport, where they cannot be reached: the row scrolls out of
 * sight and the operator cannot edit or delete the key.
 *
 * The panel that holds the table is the scroll container, so the table
 * scrolls inside the panel and the page itself never scrolls sideways.
 */

const FAMILY: AdminProvider = {
  id: "cloudflare",
  displayName: "Cloudflare Workers AI",
  transport: "cloudflare-rest",
};

const PROVIDER_KEY: AdminKey = {
  id: 1,
  providerId: "cloudflare",
  label: "key-1",
  weight: 1,
  enabled: true,
  activeVersion: 1,
  accountId: "acct-1",
  maskedKey: "sk-yt****fa12",
};

describe("the workbench tables on a phone", () => {
  it("scrolls the provider key table inside its panel", () => {
    const { container } = render(
      <KeyTable
        family={FAMILY}
        keys={[PROVIDER_KEY]}
        loading={false}
        pendingKeyIds={[]}
        onEdit={() => {}}
        onDelete={() => {}}
        onToggle={() => {}}
      />
    );

    const panel = container.querySelector("section");
    expect(panel?.className ?? "").toContain("overflow-x-auto");
  });

  it("scrolls the API key table inside its panel", () => {
    const { container } = render(
      <CallerKeyTable
        keys={[
          {
            id: 1,
            name: "e2e-key",
            maskedKey: "sk-pbsf-…342a",
            enabled: true,
            createdAt: 0,
            updatedAt: 0,
          },
        ]}
        loading={false}
        onRotate={() => {}}
        onToggle={() => {}}
        onDelete={() => {}}
      />
    );

    const panel = container.querySelector("#adminCallerKeysSection");
    expect(panel?.className ?? "").toContain("overflow-x-auto");
  });
});
