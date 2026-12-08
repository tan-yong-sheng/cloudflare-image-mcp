/**
 * MCP HTTP helper - single owner for the Streamable HTTP transport.
 *
 * The SDK transport requires clients to send
 * `Accept: application/json, text/event-stream`, so responses arrive as
 * SSE frames (`event: message\ndata: {...}`). Two specs had their own
 * copy of this unwrapping; the copy is what drifts, so it lives here.
 */

import { expect } from "@playwright/test";

/**
 * POST a JSON-RPC message and unwrap the SSE data frame into parsed JSON.
 */
export async function postMcp(
  request: any,
  path: string,
  body: unknown
): Promise<any> {
  const response = await request.post(path, {
    data: body,
    headers: { Accept: "application/json, text/event-stream" },
  });
  expect(response.status()).toBe(200);
  const text = await response.text();
  const frame = text
    .split("\n")
    .find((line: string) => line.startsWith("data: "));
  expect(frame).toBeDefined();
  return JSON.parse(frame!.slice("data: ".length));
}
