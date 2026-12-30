# Relay

A Cloudflare Worker that passes a push from Comet on the Mac to Apple's push service (APNs), since only the holder of the app's APNs key can send one. It has one route, `POST /v1/push`, and keeps nothing.

The text of a notification comes encrypted, in `box`, and only the device can open it. The text the relay sends in the clear is always "Comet" and "Open Comet to see it".

Request: `{ "token": "<device token, hex>", "tabId": "<id>", "box": "<base64>", "silent": true }`. `silent` is optional. The body must be sent as `application/json`, so a web page cannot make a visitor's browser send one.

| Answer | Meaning |
|---|---|
| `200` | APNs took the push. |
| `410` | The device token is dead. Drop it. |
| `503` | Try later. APNs is busy, did not answer or refused the relay itself, such as its key. Or this IP address sent more than about 60 requests in a minute. |
| `400` | The relay refused the request as it came, which is a bug in the sender. |

An answer other than `200` has an `error`, which is APNs' reason if APNs gave one. Another method or path gets `404`.

## Deploy

Cloudflare deploys the relay itself, on each push to `main` that changes `relay/` (Workers Builds). It reads `wrangler.jsonc`, which names the Worker, its address `push.cometcode.dev`, the rate limit and the two plain settings. Wrangler is pinned to an exact version in `package.json`, so a deploy never runs a release nobody here has seen.

Set it up once, in Cloudflare's dashboard. `cometcode.dev` must be a zone in the same account.

1. Open Workers & Pages → Create → Import a repository, and pick this repo. Name the Worker `comet-relay`, as `wrangler.jsonc` does.
2. Set these under Settings → Build:
   - Root directory: `relay`
   - Build command: `bun install --frozen-lockfile && bun test`, so a failing test stops the deploy, and nothing is installed that the lockfile does not name.
   - Deploy command: `bunx wrangler deploy`, which runs the pinned Wrangler.
   - Build watch paths, include: `relay/*`
   - Branch control: `main` is the production branch. Turn off Enable Preview Builds, so no other branch deploys.
3. After the first deploy, add two secrets under Settings → Variables and Secrets, each as type Secret. A deploy never removes them.
   - `APNS_KEY`: the whole text of the `.p8` file, for a key that works in APNs production.
   - `APNS_KEY_ID`: that key's id.

The build runs the Bun that `packageManager` in the root `package.json` names. Keep it the same as the Bun in `mise.toml`.

To try a change without deploying it, run `bunx wrangler deploy --dry-run` in `relay/`. It builds the Worker and lists its bindings.

## Check

Send a push to a made-up device token:

```sh
curl -i https://push.cometcode.dev/v1/push -H 'content-type: application/json' \
  -d "{\"token\":\"$(printf 'ab%.0s' {1..32})\",\"tabId\":\"check\",\"box\":\"AAAA\"}"
```

- `410` with `BadDeviceToken` is right. The relay reached APNs, and APNs should have taken the key too.
- `503` with `InvalidProviderToken` means that the key, its id or the team is wrong, or that `APNS_KEY_ID` is missing.
- `503` with `BadRelayKey` means that `APNS_KEY` is missing or is not a `.p8` file.

It does not prove the bundle id. Only a push to a real device does.
