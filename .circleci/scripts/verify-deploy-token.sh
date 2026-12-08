#!/usr/bin/env bash
# Verify the Cloudflare deploy token before any mutation happens.
#
# The token is read through the environment, never interpolated into the
# script text, so a metacharacter in the value cannot alter execution.
set -euo pipefail

echo "Verifying deploy token via GET /user/tokens/verify..."
if ! VERIFY_RESPONSE=$(curl -sS -m 30 \
  -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
  "https://api.cloudflare.com/client/v4/user/tokens/verify"); then
  echo "ERROR: Token verify request failed (deploy API/network failure, retry - token status unknown)"
  exit 1
fi

echo "$VERIFY_RESPONSE" | node -e '
let s="";
process.stdin.on("data", (d) => { s += d; });
process.stdin.on("end", () => {
  let j;
  try { j = JSON.parse(s); }
  catch (e) {
    console.error("ERROR: Deploy token verification failed: non-JSON response (deploy API failure, retry)");
    process.exit(1);
  }
  const status = (j.result && j.result.status) ? j.result.status : "unknown";
  if (j.success && status === "active") {
    console.log("Deploy token verified (status: active)");
  } else {
    console.error("ERROR: Deploy token invalid or not active (status: " + status + " - rotate CLOUDFLARE_API_TOKEN if expired/disabled). Details (no secret values):");
    console.error(JSON.stringify(j.errors || j, null, 2));
    process.exit(1);
  }
});
'
