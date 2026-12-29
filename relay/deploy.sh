#!/bin/bash
# Uploads the relay to Cloudflare, or one of its secrets, which it reads from stdin.
#   relay/deploy.sh
#   relay/deploy.sh secret APNS_KEY < AuthKey.p8
set -euo pipefail
cd "$(dirname "$0")"
: "${CLOUDFLARE_API_TOKEN:?is not set}" "${CLOUDFLARE_ACCOUNT_ID:?is not set}"
script="https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/workers/scripts/comet-relay"

# The token goes through a file descriptor, since other programs can read a command line.
put() {
  local answer
  answer="$(curl --silent --show-error --fail-with-body -X PUT -H @<(printf 'Authorization: Bearer %s' "$CLOUDFLARE_API_TOKEN") "$@")" || {
    echo "$answer" >&2
    return 1
  }
}

case "${1:-}" in
  "")
    build="$(mktemp -d)"
    trap 'rm -rf "$build"' EXIT
    bun build src/index.ts --format esm --target browser --outfile "$build/index.js"
    # `keep_bindings` keeps the secrets, which an upload would drop. `namespace_id` is any number that no other
    # rate limit in the account uses.
    cat > "$build/metadata.json" <<'JSON'
{
  "main_module": "index.js",
  "compatibility_date": "2026-12-01",
  "observability": { "enabled": false },
  "keep_bindings": ["secret_text"],
  "bindings": [
    { "type": "plain_text", "name": "APNS_TEAM_ID", "text": "29V48RL5RK" },
    { "type": "plain_text", "name": "APNS_TOPIC", "text": "com.shivammishra.comet" },
    { "type": "ratelimit", "name": "LIMIT", "namespace_id": "1001", "simple": { "limit": 60, "period": 60 } }
  ]
}
JSON
    put "$script" \
      -F "metadata=@$build/metadata.json;type=application/json" \
      -F "index.js=@$build/index.js;filename=index.js;type=application/javascript+module"
    echo "Uploaded comet-relay."
    ;;
  secret)
    name="${2:?Name the secret: APNS_KEY or APNS_KEY_ID}"
    bun -e 'console.log(JSON.stringify({ type: "secret_text", name: process.argv[1], text: (await Bun.stdin.text()).trim() }))' "$name" |
      put "$script/secrets" -H "Content-Type: application/json" --data-binary @-
    echo "Saved $name."
    ;;
  *)
    echo "Usage: relay/deploy.sh [secret <NAME>]" >&2
    exit 1
    ;;
esac
