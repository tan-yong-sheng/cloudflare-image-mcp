#!/usr/bin/env bash
# Generate workers/wrangler.toml for the deploy.
#
# The manifest is generated, never committed: it is the deploy authority
# and it holds the account id and the database id. Every value arrives
# through the environment, so no secret is ever substituted into the
# script text and no value is written to the log.
#
# D1 binding naming: one stable binding (PROVIDER_DB) resolves to each
# environment's database through its database_id. There is no
# per-environment database_name, so environments cannot collide on one
# account and nothing can drift between the binding and the migration
# target.
set -euo pipefail

ENVIRONMENT="${DEPLOY_ENVIRONMENT:?DEPLOY_ENVIRONMENT must be set}"
if [ "$ENVIRONMENT" = "staging" ]; then
  WORKERS_NAME="cloudflare-image-workers-staging"
else
  WORKERS_NAME="cloudflare-image-workers"
fi

# The id is also written into TOML, so a quote or newline could alter the
# generated config. D1 ids are UUIDs, so enforce the shape before use.
if [[ ! "$D1_DATABASE_ID" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]]; then
  echo "ERROR: D1_DATABASE_ID is not a valid database UUID"
  exit 1
fi

echo "Deploying to $ENVIRONMENT as $WORKERS_NAME"

# The deploy and secret steps need the name too, and both run in later
# steps of this job: publish it through BASH_ENV rather than recomputing
# it (one owner for the name).
echo "WORKERS_NAME=$WORKERS_NAME" >>"$BASH_ENV"

cat > wrangler.toml <<EOF
name = "$WORKERS_NAME"
account_id = "$CLOUDFLARE_ACCOUNT_ID"
compatibility_date = "2025-01-01"
main = "src/index.ts"

# R2 Bucket binding
[[r2_buckets]]
binding = "IMAGE_BUCKET"
bucket_name = "cloudflare-image-mcp-images"

# D1 provider store binding. No per-environment D1 name variable:
# migrate-apply targets the PROVIDER_DB binding (stable across
# environments), and the binding resolves to the environment's database
# via its database_id.
[[d1_databases]]
binding = "PROVIDER_DB"
database_id = "$D1_DATABASE_ID"

# Environment variables
[vars]
IMAGE_EXPIRY_HOURS = "24"

# The React client (client/) built by the deploy job. The Worker owns
# every route it serves and reaches the client's files through the ASSETS
# binding, so an unknown path still gets the Worker's own error envelope.
[assets]
directory = "../client/dist"
binding = "ASSETS"
not_found_handling = "none"
run_worker_first = true
EOF

echo "wrangler.toml generated successfully (content hidden for security)"
echo "Worker name: $WORKERS_NAME"
echo "Bucket: cloudflare-image-mcp-images"
