import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { KeyTable } from "./KeyTable";
import type { AdminKey, AdminProvider } from "../../api/types";

/**
 * The provider key table's row-contrast rules.
 *
 * These live apart from the workbench view's own tests because they are
 * the table's contract, not the page's: a parked key reads muted at full
 * opacity, and no row carries an inline fade. Fading composited the text
 * below the AA bar (3.69:1 for the name cell, 2.54:1 for a status chip in
 * the light theme); the muted colour token reaches 7.18:1 light and
 * 9.88:1 dark.
 */

const FAMILY: AdminProvider = {
  id: "cloudflare",
  displayName: "Cloudflare Workers AI",
  transport: "cloudflare-rest",
};

function key(overrides: Partial<AdminKey> & { id: number }): AdminKey {
  return {
    providerId: "cloudflare",
    label: `key-${overrides.id}`,
    weight: 1,
    enabled: true,
    activeVersion: 3,
    accountId: "023e105f4ecef8ad9ca31a8372d0c353",
    maskedKey: "sk-yt****fa12",
    ...overrides,
  };
}

function renderTable(keys: AdminKey[]) {
  return render(
    <KeyTable
      family={FAMILY}
      keys={keys}
      loading={false}
      pendingKeyIds={[]}
      onEdit={() => {}}
      onDelete={() => {}}
      onToggle={() => {}}
    />
  );
}

describe("the provider key table's row contrast", () => {
  it("mutes a parked key at full opacity instead of fading the row", () => {
    renderTable([
      key({ id: 1, enabled: true }),
      key({ id: 2, enabled: false, label: "key-2" }),
    ]);

    // The rows carry their key id as the stable anchor: the account id and
    // the hint are masked, so neither can identify a row.
    const active = document.querySelector('[data-key-id="1"]');
    expect(active?.className ?? "").not.toContain("row-muted");
    expect((active as HTMLElement).style.opacity).toBe("");

    const parked = document.querySelector('[data-key-id="2"]');
    expect(parked?.className ?? "").toContain("row-muted");
    // No inline opacity on any row: that is the mechanism the defect came
    // from, and it is the one the test refuses to let back in.
    expect((parked as HTMLElement).style.opacity).toBe("");
  });

  it("offers a parked key the same enable switch as an active one", () => {
    renderTable([key({ id: 2, enabled: false })]);

    // A parked key stays reachable: muting it must not take its control
    // away with it.
    expect(
      screen.getByRole("switch", { name: /Enable key-2/i })
    ).toBeInTheDocument();
  });

  it("shows a dash for a key whose envelope will not open", () => {
    renderTable([key({ id: 3, maskedKey: "", accountId: null })]);

    const cell = document.querySelector('[data-key-id="3"] td');
    expect(cell?.textContent).toContain("—");
  });
});
