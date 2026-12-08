// Build the Worker's secret payload and hand it to `wrangler secret bulk`.
//
// One bulk upload instead of a put-per-secret: adding the next secret is
// one env line, not a new if-block. Values arrive via env indirection so
// none appear on the command line; unset optionals are omitted from the
// payload. Bulk puts each key without touching unspecified secrets.
//
// Runtime secrets only. CLOUDFLARE_ACCOUNT_ID/CLOUDFLARE_API_TOKEN and
// AI_ACCOUNTS are deliberately absent: ADR-001 made inference credentials
// database-only, so the Worker reads none of them. They stay CI secrets
// because the deploy job itself needs the CF pair for wrangler, and
// AI_ACCOUNTS is the one-shot D1 import source - shipping them to the
// Worker only widened the blast radius for values nothing reads.
const required = {
  DEPLOYED_AT: process.env.DEPLOYED_AT,
  COMMIT_SHA: process.env.COMMIT_SHA,
};

const optional = {
  API_KEYS: process.env.API_KEYS_VALUE,
  PROVIDER_DATA_KEY: process.env.PROVIDER_DATA_KEY_VALUE,
  ADMIN_API_KEY: process.env.ADMIN_API_KEY_VALUE,
  TZ: process.env.TZ_VALUE,
};

const payload = { ...required };
for (const [key, value] of Object.entries(optional)) {
  if (value) payload[key] = value;
}

process.stdout.write(JSON.stringify(payload));
