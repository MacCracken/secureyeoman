# Multi-Instance Federation Guide

Federation lets SecureYeoman instances share marketplace skills and personality configurations.

| | TypeScript gateway | `sy-core` |
|---|---|---|
| Register, list and remove peers, check their health | Yes | Yes |
| Check the health of all peers every 60 seconds | Yes | No, only on request |
| Let a peer read the marketplace and search the knowledge base | Yes | No |
| Browse a peer's marketplace and install skills | Yes, through the API | No |
| Export a personality bundle | Yes, through the API | No |
| Import a personality bundle | Yes | No, answers 501 |

An instance that runs `sy-core` can be a peer of another one, but the two can only see whether the other is up.

## Concepts

- **Peer**: another SecureYeoman instance you trust
- **Shared Secret**: a random string (e.g. `openssl rand -hex 32`) agreed by both sides
- **Feature Flags**: per-peer switches for knowledge, marketplace and personalities. They say what the peer may do here: search the whole knowledge base, and read the whole marketplace. A new peer may do both until you switch it off; the peer then gets a 403. The switch for personalities has no effect, because no peer can fetch a personality

## Setting Up Federation

### 1. Generate a shared secret
```bash
openssl rand -hex 32
# Example: a3f8c2e1d4b7a096...
```

Both Instance A and Instance B must use the same secret.

### 2. Register the peer on Instance A
```bash
curl -X POST https://instance-a.example.com/api/v1/federation/peers \
  -H "Authorization: Bearer <your-jwt>" \
  -H "Content-Type: application/json" \
  -d '{
    "url": "https://instance-b.example.com",
    "name": "Instance B",
    "sharedSecret": "a3f8c2e1d4b7a096..."
  }'
```

### 3. Register the peer on Instance B (same secret, reversed URL)
```bash
curl -X POST https://instance-b.example.com/api/v1/federation/peers \
  -H "Authorization: Bearer <your-jwt>" \
  -H "Content-Type: application/json" \
  -d '{
    "url": "https://instance-a.example.com",
    "name": "Instance A",
    "sharedSecret": "a3f8c2e1d4b7a096..."
  }'
```

Both instances are now peers. The TypeScript gateway checks the status every 60 seconds. On `sy-core`, a peer is `unknown` until you check it:

```bash
curl -X POST https://instance-a.example.com/api/v1/federation/peers/<id>/health \
  -H "Authorization: Bearer <your-jwt>"
```

## Dashboard — Federation Tab

In **Connections → Federation**:
- View all peers with their status badges (online/offline/unknown) and last-seen time
- **Add Peer** — enter URL, name, and shared secret
- **Check health** — manually trigger a health check
- **Feature Sharing** — the feature flags of a peer, see [Concepts](#concepts)
- **Bundles** — import a personality from an encrypted bundle (TypeScript gateway). The file picker shows files ending in `.bundle`, so rename an exported `.syi` file first

## Marketplace of a Peer (TypeScript Gateway)

```bash
# What a peer offers
curl -H "Authorization: Bearer <jwt>" \
  "https://instance-a.example.com/api/v1/federation/peers/<peer-id>/marketplace?query=git"

# Install one of its skills here
curl -X POST https://instance-a.example.com/api/v1/federation/peers/<peer-id>/marketplace/<skill-id>/install \
  -H "Authorization: Bearer <jwt>" \
  -H "Content-Type: application/json" \
  -d '{"personalityId": "<optional personality id>"}'
```

## Personality Bundles (TypeScript Gateway)

Export a personality from Instance A:
```bash
curl -X POST https://instance-a.example.com/api/v1/federation/personalities/<id>/export \
  -H "Authorization: Bearer <jwt>" \
  -H "Content-Type: application/json" \
  -d '{"passphrase": "my-strong-passphrase"}' \
  --output personality.syi
```

Import on Instance B:
```bash
# Convert to base64 first
BUNDLE=$(base64 -w0 personality.syi)
curl -X POST https://instance-b.example.com/api/v1/federation/personalities/import \
  -H "Authorization: Bearer <jwt>" \
  -H "Content-Type: application/json" \
  -d "{\"bundle\": \"${BUNDLE}\", \"passphrase\": \"my-strong-passphrase\", \"nameOverride\": \"Imported from A\"}"
```

The bundle contains the personality and up to 500 knowledge entries, its own and the shared ones, so give the passphrase only to people who may read them. On the other instance the entries belong to the imported personality. Bundles that were exported with version 0.5.5 or earlier hold no usable knowledge. Skills are not part of a bundle.

The personality arrives without the rights it had on the other instance. Its integrations are lowered to `suggest`; one without a list of integrations uses all of them, like every new personality. MCP servers and tools, creation rights, capabilities, the shared memory pool, proactive work and everything that loosens a guardrail or rate limit are switched off; switch on what it needs here.

## Security Notes

- Shared secrets are stored AES-256-GCM encrypted at rest. The key is derived from the first token secret of the server, which is kept when that secret is [rotated](../security/secrets-management.md#secret-rotation-gateway)
- Peer URLs with a private or loopback address (RFC-1918, 127.x.x.x, etc.) are refused. Host names are not resolved for this check
- Peer-incoming routes only accept Bearer tokens matching a stored peer's shared secret hash
- The shared secret is sent with every request to a peer. Use `https://` URLs; `http://` is accepted but sends it in the clear
