/**
 * Target configuration utilities for E2E tests
 *
 * Supports testing against:
 * - staging: Staging Workers deployment
 * - production: Production Workers deployment
 */

import { getApiKey, getAuthHeaders } from "./auth.js";

// The auth helpers have one owner (auth.ts). Re-exported here so the
// specs that already import the target module keep one import site, and
// the key source cannot drift between them.
export { getApiKey, getAuthHeaders };

export type TestTarget = "staging" | "production";

export interface TargetConfig {
  name: TestTarget;
  baseURL: string;
}

/**
 * The Worker names per target, used to build the base URL in
 * getBaseURL() and listed here only for that construction.
 */
const WORKER_NAMES: Record<TestTarget, string> = {
  staging: "cloudflare-image-workers-staging",
  production: "cloudflare-image-workers",
};

/**
 * Get target configuration based on environment.
 *
 * TEST_TARGET only ever selects a name; the base URL override is read
 * separately. An unset or unrecognized value falls back to staging,
 * which is the pre-existing behavior (the old switch had the same
 * default) - so nothing fails fast on a typo. The cost is that
 * TEST_TARGET=prod selects the staging name whenever TEST_BASE_URL is
 * unset and this module builds the URL, so a production run that relies
 * on that construction must set TEST_TARGET exactly to "production".
 */
export function getTargetConfig(): TargetConfig {
  const target = process.env.TEST_TARGET;
  const name: TestTarget = target === "production" ? "production" : "staging";
  return {
    name,
    baseURL: process.env.TEST_BASE_URL || "",
  };
}

/**
 * Get the appropriate base URL for the current target
 *
 * URL Construction:
 * - Local: http://localhost:3000 (or TEST_BASE_URL override)
 * - Staging: https://cloudflare-image-workers-staging.<account_id>.workers.dev
 * - Production: https://cloudflare-image-workers.<account_id>.workers.dev
 *
 * The Workers URL is constructed from CLOUDFLARE_ACCOUNT_ID rather than stored as a secret.
 */
export function getBaseURL(): string {
  const config = getTargetConfig();

  // If TEST_BASE_URL is explicitly set, use it
  if (config.baseURL) {
    return config.baseURL;
  }

  // For staging/production, construct URL from account ID
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!accountId) {
    // Allow local execution without any env by falling back to a placeholder.
    // CI/workflow should provide CLOUDFLARE_ACCOUNT_ID or TEST_BASE_URL.
    return "https://example.invalid";
  }

  return `https://${WORKER_NAMES[config.name]}.${accountId}.workers.dev`;
}
