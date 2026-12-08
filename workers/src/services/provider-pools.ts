// ============================================================================
// Provider credential view - one pool per provider, transport-tagged (C4)
// ============================================================================
// Routing needs two facts that live in different places: which transport a
// model asks for (models.json inferenceProvider) and which credentials serve
// that transport (provider_keys rows, grouped by the transport their
// provider row declares). This holds the second: the isolate-cached pools
// keyed by providerId, each tagged with its provider's transport so the
// dispatcher can map a transport key back to credentials. A provider with
// no provider_keys rows is absent — readiness and routing read the same
// absence, so they cannot disagree.

import { ProviderPool } from "./provider-pool.js";

/** One provider's credentials plus the transport that serves them. */
export interface ProviderPoolEntry {
  providerId: string;
  /** providers.transport — the registry key (services/transports.ts). */
  transport: string;
  pool: ProviderPool;
  /**
   * D1 rows in this pool whose envelope would not open (parked, weight 0).
   * Absent means none. See openedNoRow.
   */
  unopenableRows?: number;
}

export class ProviderPools {
  private readonly entries: ProviderPoolEntry[];
  private readonly byProvider: Map<string, ProviderPoolEntry>;
  /** Memo for a transport served by more than one provider (see forTransport). */
  private readonly mergedByTransport = new Map<string, ProviderPool>();

  constructor(entries: ProviderPoolEntry[]) {
    this.entries = [...entries];
    this.byProvider = new Map(entries.map((e) => [e.providerId, e]));
  }

  /** Every provider's entry, in load order. */
  all(): ProviderPoolEntry[] {
    return [...this.entries];
  }

  /** The pool for one provider, or undefined when it has no loaded rows. */
  forProvider(providerId: string): ProviderPool | undefined {
    return this.byProvider.get(providerId)?.pool;
  }

  /**
   * The pool that serves a transport key, or undefined when nothing can
   * serve it — either no provider declares the transport, or every provider
   * that does has only parked keys. Routing and readiness therefore read the
   * same predicate, so a request can never be dispatched to a pool the
   * health surface reports as unservable. Normally exactly one provider
   * declares a transport, and its cached pool is returned by identity —
   * cooldowns are isolate state held on that instance, so returning a copy
   * would silently stop parking failed keys. When several providers declare
   * the same transport their servable keys are merged once and memoized,
   * which keeps the same cooldown guarantee for the merged instance.
   */
  forTransport(transport: string): ProviderPool | undefined {
    const matches = this.entries.filter(
      (e) => e.transport === transport && e.pool.entries().length > 0
    );
    if (matches.length === 0) return undefined;
    if (matches.length === 1) return matches[0].pool;

    let merged = this.mergedByTransport.get(transport);
    if (!merged) {
      merged = new ProviderPool(
        matches.flatMap((e) => e.pool.entries()),
        { source: matches[0].pool.source }
      );
      this.mergedByTransport.set(transport, merged);
    }
    return merged;
  }

  /** providerId -> has at least one servable key (the routing predicate). */
  readiness(): Record<string, boolean> {
    const out: Record<string, boolean> = {};
    for (const e of this.entries) {
      // Cooldown-aware, the same predicate isModelServable applies: a key
      // parked on a failure cooldown cannot serve right now, so health must
      // not report it as servable while requests are rejected (Cubic #163).
      //
      // Asked of the pool dispatch uses. When several providers share a
      // transport, dispatch records failures on the merged pool, so the
      // per-provider pool never sees the cooldown: asking it directly would
      // report a provider ready while every request for it is rejected.
      const routing = this.forTransport(e.transport) ?? e.pool;
      out[e.providerId] = e.pool
        .labels()
        .some((label) => routing.isLabelServable(label));
    }
    return out;
  }

  /**
   * Any provider servable right now — the frontend's single global warning
   * reads this until the UI goes per-provider (ADR-001). Cooldown-aware,
   * and read from the routing pools, like `readiness`.
   */
  hasAnyServable(): boolean {
    return Object.values(this.readiness()).some(Boolean);
  }

  /**
   * Any provider holding an enabled, positively weighted credential,
   * cooldown aside.
   *
   * This is the snapshot-cache's guard, not a health signal: it asks
   * "does the current snapshot still hold credentials?", so a pool whose
   * every key is cooling down must still count as holding them. Using the
   * cooldown-aware predicate here would skip the wrong-data-key guard
   * exactly when a reload is most dangerous.
   *
   * Disabled and zero-weight rows do not count: they are not credentials
   * the Worker could dispatch to.
   */
  hasAnyConfigured(): boolean {
    return this.entries.some((e) => e.pool.entries().length > 0);
  }

  /**
   * True when rows loaded and not one envelope opened. A wrong
   * PROVIDER_DATA_KEY fails every row at once, and AES-GCM cannot tell that
   * from row corruption, so this is the broken-key signature. Deliberately
   * parked rows still open and a deleted row is simply absent, so "nothing
   * servable" is a different state that must keep meaning what the operator
   * said. The snapshot cache reads this to avoid replacing working pools
   * with pools that can serve nothing.
   */
  openedNoRow(): boolean {
    const rows = this.entries.reduce((n, e) => n + e.pool.labels().length, 0);
    if (rows === 0) return false;
    const unopenable = this.entries.reduce(
      (n, e) => n + (e.unopenableRows ?? 0),
      0
    );
    return unopenable === rows;
  }
}

/** Minimum model facts the availability rule needs. */
export interface ModelTransportRef {
  /** Transport key (`models.json` inferenceProvider). */
  inferenceProvider: string;
}

/**
 * True when the request path can serve this model right now: its transport
 * resolves a pool that can hand out a credential. Resolved by transport,
 * not by the model's author - the same predicate routing uses via
 * `forTransport`. A pool whose every credential sits in a failure
 * cooldown is not servable: nothing can be picked right now, so the
 * model must not be advertised.
 */
export function isModelServable(
  model: ModelTransportRef,
  pools: ProviderPools
): boolean {
  const pool = pools.forTransport(model.inferenceProvider);
  return pool !== undefined && pool.hasServableKey();
}

/**
 * The models a discovery or 503 surface may offer, in the caller's order.
 * Membership is `isModelServable`; shape is otherwise unchanged.
 */
export function listServableModels<T extends ModelTransportRef>(
  models: readonly T[],
  pools: ProviderPools
): T[] {
  return models.filter((model) => isModelServable(model, pools));
}
