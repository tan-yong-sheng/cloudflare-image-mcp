// ============================================================================
// Provider credential view tests (C4)
// ============================================================================
// Seam: ProviderPools — the per-provider split that readiness, the admin
// health map, and transport routing all read. The property under test is
// that "servable" and "routable" are the same predicate on the same object,
// so the UI warning can never disagree with what generation picks.

import { describe, expect, test } from "vitest";
import {
  ProviderPools,
  isModelServable,
  listServableModels,
} from "./provider-pools.js";
import { ProviderPool } from "./provider-pool.js";

function poolFor(...labels: string[]): ProviderPool {
  return new ProviderPool(
    labels.map((label) => ({
      label,
      accountId: `a-${label}`,
      apiToken: `t-${label}`,
      weight: 1,
      enabled: true,
    })),
    { source: "d1" }
  );
}

describe("provider pools", () => {
  test("readiness is reported per provider", () => {
    const pools = new ProviderPools([
      {
        providerId: "cloudflare",
        transport: "cloudflare-rest",
        pool: poolFor("k1"),
      },
      // A provider whose every row is parked: present, not servable. The
      // distinction matters — "no rows" and "rows that cannot be used" need
      // different operator actions.
      {
        providerId: "agnes",
        transport: "openai-compat",
        pool: new ProviderPool(
          [
            {
              label: "k2",
              accountId: "a",
              apiToken: "",
              weight: 0,
              enabled: false,
            },
          ],
          { source: "d1" }
        ),
      },
    ]);

    expect(pools.readiness()).toEqual({ cloudflare: true, agnes: false });
    expect(pools.hasAnyServable()).toBe(true);
    // Routing reads the same predicate: a provider whose keys are all parked
    // is present in readiness (the UI must show it) but not routable, so a
    // request can never reach a pool health calls unusable.
    expect(pools.forTransport("cloudflare-rest")).toBeDefined();
    expect(pools.forTransport("openai-compat")).toBeUndefined();
    expect(pools.forProvider("agnes")).toBeDefined();
  });

  test("no pools at all is not servable", () => {
    const pools = new ProviderPools([]);
    expect(pools.hasAnyServable()).toBe(false);
    expect(pools.forProvider("cloudflare")).toBeUndefined();
    expect(pools.forTransport("cloudflare-rest")).toBeUndefined();
  });

  test("a transport resolves to its provider's pool by identity", () => {
    const cf = poolFor("k1");
    const pools = new ProviderPools([
      { providerId: "cloudflare", transport: "cloudflare-rest", pool: cf },
    ]);
    // Identity, not a copy: cooldowns live on the isolate-cached instance,
    // so handing the transport a fresh pool would silently stop parking
    // keys that just failed.
    expect(pools.forTransport("cloudflare-rest")).toBe(cf);
    expect(pools.forProvider("cloudflare")).toBe(cf);
  });

  test("two providers on one transport are merged once and memoized", () => {
    const pools = new ProviderPools([
      { providerId: "cf-a", transport: "cloudflare-rest", pool: poolFor("k1") },
      { providerId: "cf-b", transport: "cloudflare-rest", pool: poolFor("k2") },
    ]);

    const merged = pools.forTransport("cloudflare-rest")!;
    expect(merged.labels().sort()).toEqual(["k1", "k2"]);
    expect(pools.forTransport("cloudflare-rest")).toBe(merged);
    // The per-provider split is untouched by the merge.
    expect(pools.forProvider("cf-a")!.labels()).toEqual(["k1"]);
    expect(pools.readiness()).toEqual({ "cf-a": true, "cf-b": true });
  });

  test("readiness reads the cooldown from the pool dispatch uses", () => {
    // Two providers share a transport, so dispatch picks from the merged
    // pool and parks the failed key there. The per-provider pool never
    // sees that cooldown, so readiness asked of it would report both
    // providers ready while every request is rejected.
    const pools = new ProviderPools([
      { providerId: "cf-a", transport: "cloudflare-rest", pool: poolFor("k1") },
      { providerId: "cf-b", transport: "cloudflare-rest", pool: poolFor("k2") },
    ]);

    const merged = pools.forTransport("cloudflare-rest")!;
    merged.reportFailure("k1", Date.now(), 60_000);

    // cf-a's only key is parked: it cannot serve right now.
    expect(pools.readiness()).toEqual({ "cf-a": false, "cf-b": true });
    expect(pools.hasAnyServable()).toBe(true);

    merged.reportFailure("k2", Date.now(), 60_000);
    expect(pools.readiness()).toEqual({ "cf-a": false, "cf-b": false });
    expect(pools.hasAnyServable()).toBe(false);
  });

  test("hasAnyConfigured ignores cooldowns: the cache guard asks about credentials", () => {
    // The snapshot cache uses this to decide whether the cached snapshot
    // still holds credentials. A pool whose every key is cooling down
    // still holds them, so the wrong-data-key guard must not be skipped.
    const pool = poolFor("k1");
    const pools = new ProviderPools([
      { providerId: "cloudflare", transport: "cloudflare-rest", pool },
    ]);

    pool.reportFailure("k1", Date.now(), 60_000);
    expect(pools.hasAnyServable()).toBe(false);
    expect(pools.hasAnyConfigured()).toBe(true);
  });

  test("a transport naming only parked providers is not routable", () => {
    const parked = new ProviderPool(
      [
        {
          label: "k1",
          accountId: "a",
          apiToken: "",
          weight: 0,
          enabled: false,
        },
      ],
      { source: "d1" }
    );
    const pools = new ProviderPools([
      { providerId: "cf-a", transport: "cloudflare-rest", pool: parked },
      { providerId: "cf-b", transport: "cloudflare-rest", pool: poolFor("k2") },
    ]);
    // Merging must not resurrect a parked provider's key, and the servable
    // one must still resolve — by identity, since it is the only match.
    const resolved = pools.forTransport("cloudflare-rest")!;
    expect(resolved.labels()).toEqual(["k2"]);
    expect(pools.forProvider("cf-b")).toBe(resolved);
  });

  test("openedNoRow is the broken-key signature, not 'nothing servable'", () => {
    // The cache reads this to decide whether a reload may replace a working
    // snapshot, so it must fire on the one case nothing can be served
    // *because the key is wrong* and stay quiet when the operator meant it.
    const parked = (label: string) =>
      new ProviderPool(
        [{ label, accountId: "a", apiToken: "", weight: 0, enabled: false }],
        { source: "d1" }
      );

    // Every row failed to open: AES-GCM cannot tell a wrong data key from
    // corruption, and all rows failing at once is that signature.
    const nothingOpened = new ProviderPools([
      {
        providerId: "cloudflare",
        transport: "cloudflare-rest",
        pool: parked("k1"),
        unopenableRows: 1,
      },
    ]);
    expect(nothingOpened.openedNoRow()).toBe(true);

    // Same shape, different cause: these rows opened and the operator
    // parked them, so readiness must keep reporting the operator's intent.
    const parkedByOperator = new ProviderPools([
      {
        providerId: "cloudflare",
        transport: "cloudflare-rest",
        pool: parked("k1"),
      },
    ]);
    expect(parkedByOperator.openedNoRow()).toBe(false);

    // One row opened, one did not: a partial failure is not the all-at-once
    // signature, so the policy that emptied the servable set still lands.
    const partial = new ProviderPools([
      {
        providerId: "cloudflare",
        transport: "cloudflare-rest",
        pool: parked("k1"),
        unopenableRows: 1,
      },
      {
        providerId: "agnes",
        transport: "openai-compat",
        pool: parked("k2"),
      },
    ]);
    expect(partial.openedNoRow()).toBe(false);

    // No rows at all is an empty store, not a broken key.
    expect(new ProviderPools([]).openedNoRow()).toBe(false);
  });
});

describe("model availability rule", () => {
  // The same forTransport predicate the request path uses, projected onto
  // models. Later discovery and 503 surfaces call these helpers so they
  // cannot disagree with /api/internal/models about what is servable.
  const models = [
    {
      id: "flux",
      provider: "black-forest-labs",
      inferenceProvider: "cloudflare-rest",
    },
    {
      id: "agnes",
      provider: "agnes",
      inferenceProvider: "openai-compat",
    },
  ];

  test("resolves availability by transport, not by the model's author", () => {
    const pools = new ProviderPools([
      {
        providerId: "cloudflare",
        transport: "cloudflare-rest",
        pool: poolFor("k1"),
      },
    ]);

    expect(isModelServable(models[0], pools)).toBe(true);
    expect(isModelServable(models[1], pools)).toBe(false);
    // Author name must not matter: joining on provider would wrongly treat
    // the Agnes-authored model as unservable when openai-compat is ready,
    // and would also false-positive if an author string matched a pool id.
    const authorLooksLikePool = {
      id: "also-cf",
      provider: "cloudflare",
      inferenceProvider: "openai-compat",
    };
    expect(isModelServable(authorLooksLikePool, pools)).toBe(false);
  });

  test("a model whose only credential is cooling down is not servable", () => {
    const pool = poolFor("k1");
    const pools = new ProviderPools([
      {
        providerId: "cloudflare",
        transport: "cloudflare-rest",
        pool,
      },
    ]);
    const model = {
      id: "flux",
      provider: "black-forest-labs",
      inferenceProvider: "cloudflare-rest",
    };

    expect(isModelServable(model, pools)).toBe(true);

    // A failure parks the only credential: nothing can be picked, so the
    // model must not be advertised as servable.
    pool.reportFailure("k1", Date.now(), 60_000);
    expect(isModelServable(model, pools)).toBe(false);
    expect(listServableModels([model], pools)).toEqual([]);

    // Health reads the same cooldown-aware predicate, so it cannot report
    // the provider servable while every request is rejected (Cubic #163).
    expect(pools.readiness()).toEqual({ cloudflare: false });
    expect(pools.hasAnyServable()).toBe(false);

    // Once the cooldown expires it is servable again.
    pool.reportFailure("k1", Date.now() - 120_000, 60_000);
    expect(isModelServable(model, pools)).toBe(true);
    expect(pools.readiness()).toEqual({ cloudflare: true });
    expect(pools.hasAnyServable()).toBe(true);
  });

  test("lists the servable subset in input order", () => {
    const pools = new ProviderPools([
      {
        providerId: "cloudflare",
        transport: "cloudflare-rest",
        pool: poolFor("k1"),
      },
      {
        providerId: "agnes",
        transport: "openai-compat",
        pool: poolFor("k2"),
      },
    ]);

    // Three servable models whose input order differs from BOTH the
    // alphabetical order and the pool order, so a pool-order or sorted
    // implementation fails here instead of passing by accident.
    const ordered = [
      {
        id: "z-agnes",
        provider: "agnes",
        inferenceProvider: "openai-compat",
      },
      {
        id: "no-pool",
        provider: "x",
        inferenceProvider: "other",
      },
      {
        id: "m-cloudflare",
        provider: "cf",
        inferenceProvider: "cloudflare-rest",
      },
      {
        id: "a-agnes",
        provider: "agnes",
        inferenceProvider: "openai-compat",
      },
    ];

    expect(listServableModels(ordered, pools).map((m) => m.id)).toEqual([
      "z-agnes",
      "m-cloudflare",
      "a-agnes",
    ]);
    expect(listServableModels(models, pools).map((m) => m.id)).toEqual([
      "flux",
      "agnes",
    ]);
    expect(
      listServableModels(models, new ProviderPools([])).map((m) => m.id)
    ).toEqual([]);
  });
});
