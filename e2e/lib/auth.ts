/**
 * Authentication utilities for E2E tests
 *
 * Single home for the auth helpers: the key source lives here, so a spec
 * and the Playwright config cannot disagree about which key is in play.
 */

import { expect } from "@playwright/test";

/**
 * Get API key from environment
 *
 * The first value of a comma-separated API_KEYS list, or undefined when
 * nothing is configured. Empty values normalize to undefined: a caller
 * that falls back on a placeholder key (the UI journey does) must not
 * receive an empty string.
 */
export function getApiKey(): string | undefined {
  return (
    process.env.API_KEY?.trim() ||
    process.env.API_KEYS?.split(",")[0]?.trim() ||
    undefined
  );
}

/**
 * Get Authorization header value
 */
export function getAuthorizationHeader(): string | undefined {
  const apiKey = getApiKey();
  return apiKey ? `Bearer ${apiKey}` : undefined;
}

/**
 * Get all auth headers as object
 */
export function getAuthHeaders(): Record<string, string> {
  const auth = getAuthorizationHeader();
  return auth ? { Authorization: auth } : {};
}

/**
 * Create request options with auth headers
 */
export function withAuth(
  options: { headers?: Record<string, string>; [key: string]: unknown } = {}
): Record<string, unknown> {
  const authHeaders = getAuthHeaders();

  return {
    ...options,
    headers: {
      ...authHeaders,
      ...options.headers,
    },
  };
}
