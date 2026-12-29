# Relay

A Cloudflare Worker that passes a push from Comet on the Mac to Apple's push service (APNs), since only the holder of the app's APNs key can send one. It has one route, `POST /v1/push`, and keeps nothing.

The text of a notification comes encrypted, in `box`, and only the device can open it. The text the relay sends in the clear is always "Comet" and "Open Comet to see it".

Request: `{ "token": "<device token, hex>", "tabId": "<id>", "box": "<base64>", "silent": true }`. `silent` is optional.

| Answer | Meaning |
|---|---|
| `200` | APNs took the push. |
| `410` | The device token is dead. Drop it. |
| `503` | Try later. APNs is busy, did not answer or refused the relay itself, such as its key. Or this IP address sent more than about 60 requests in a minute. |
| `400` | The relay refused the request as it came, which is a bug in the sender. |

An answer other than `200` has an `error`, which is APNs' reason if APNs gave one. Another method or path gets `404`.

## Deploy

The script needs `bun`, and these in the environment:

- `CLOUDFLARE_API_TOKEN`, a token that may edit Workers scripts in the account.
- `CLOUDFLARE_ACCOUNT_ID`.

```sh
relay/deploy.sh
```

After the first deploy, set the two secrets. Later deploys keep them.

```sh
relay/deploy.sh secret APNS_KEY < AuthKey_XXXXXXXXXX.p8
echo XXXXXXXXXX | relay/deploy.sh secret APNS_KEY_ID
```

`APNS_KEY` is the whole `.p8` file, for a key that works in APNs production. `APNS_KEY_ID` is that key's id.

Then add the domain, once. In Cloudflare's dashboard, open Workers & Pages → `comet-relay` → Settings → Domains & Routes → Add → Custom Domain, and enter `comet-push.shivam.dev`. Cloudflare makes the DNS record and the certificate. If the same page lists a `workers.dev` address as on, turn it off.

## Check

Send a push to a made-up device token:

```sh
curl -i https://comet-push.shivam.dev/v1/push \
  -d "{\"token\":\"$(printf 'ab%.0s' {1..32})\",\"tabId\":\"check\",\"box\":\"AAAA\"}"
```

- `410` with `BadDeviceToken` is right. The relay reached APNs, and APNs should have taken the key too.
- `503` with `InvalidProviderToken` means that the key, its id or the team is wrong, or that `APNS_KEY_ID` is missing.
- `503` with `BadRelayKey` means that `APNS_KEY` is missing or is not a `.p8` file.

It does not prove the bundle id. Only a push to a real device does.
