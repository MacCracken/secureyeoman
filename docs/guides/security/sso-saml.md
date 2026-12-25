# Single Sign-On

Both servers can sign users in through **OpenID Connect** (Okta, Auth0, Azure AD, Google, Keycloak, ...). `sy-core`, the Rust server, takes one provider from its environment. The TypeScript gateway stores providers in its database. There is no SAML.

| Feature | sy-core | TypeScript gateway |
|---------|---------|--------------------|
| OpenID Connect sign-in | API only | API only |
| Button on the dashboard's login page | No | No |
| Several providers, adding providers over the API | No, answers 501 | Yes |
| SAML 2.0 | No, answers 501 | No, answers 501 |
| Roles from the groups of the identity provider | No | No |

`sy-core` is what `Dockerfile` and `docker-compose.yml` build. The released binaries and the published container image contain the TypeScript gateway.

> The accounts under **Connections → OAuth** are something else: they connect services such as Gmail or GitHub, and do not sign users in.

---

## OpenID Connect on sy-core

### Step 1 — Register SecureYeoman with the identity provider

Create a web application (confidential client, authorization code flow) and set its redirect URI. The redirect URI is a page of your own, see [step 3](#step-3--complete-the-sign-in). Note the client ID and the client secret.

### Step 2 — Configure sy-core

Set these variables in the environment of `sy-core` and restart it:

```bash
OIDC_ISSUER_URL=https://your-org.okta.com        # without /.well-known/...
OIDC_CLIENT_ID=<client-id>
OIDC_CLIENT_SECRET=<client-secret>
OIDC_REDIRECT_URI=https://secureyeoman.example.com/auth/sso/callback
OIDC_DEFAULT_ROLE=viewer                         # optional
```

| Variable | Required | Description |
|----------|----------|-------------|
| `OIDC_ISSUER_URL` | ✅ | Address of the issuer. The other addresses are read from its discovery document |
| `OIDC_CLIENT_ID` | ✅ | Client ID of the application |
| `OIDC_CLIENT_SECRET` | ✅ | Client secret of the application |
| `OIDC_REDIRECT_URI` | ✅ | Where the provider sends the browser back to; must be the same as in the provider's settings |
| `OIDC_DEFAULT_ROLE` | | Role of users who sign in this way: `viewer` (default), `operator`, `auditor` or `service`. Any other value, `admin` included, counts as `viewer` |

Single sign-on is off unless all four required variables are set. It needs the database.

### Step 3 — Complete the sign-in

The dashboard has no page for the redirect, so the page at `OIDC_REDIRECT_URI` has to do these requests. Neither needs a token:

1. `GET /api/v1/auth/sso/authorize/oidc` answers with the address of the provider's login page:

   ```json
   {
     "redirectUrl": "https://your-org.okta.com/oauth2/v1/authorize?...",
     "state": "...",
     "providerId": "oidc"
   }
   ```

   Send the browser to `redirectUrl`. The sign-in has to be completed within 10 minutes.

2. The provider sends the browser to `OIDC_REDIRECT_URI` with `code` and `state` in the address. Exchange them, once, for a session:

   ```bash
   curl -X POST https://your-instance/api/v1/auth/sso/exchange \
     -H "Content-Type: application/json" \
     -d '{"providerId": "oidc", "code": "<code>", "state": "<state>"}'
   ```

   The answer has the `accessToken`, `refreshToken` and `expiresIn` of a normal login.

The flow uses PKCE, and the signature, issuer, audience, expiry and nonce of the ID token are checked.

---

## OpenID Connect on the TypeScript Gateway

### Step 1 — Set the public address

The identity provider sends the browser back to the gateway, so the gateway has to know the address that users open. Without it, the gateway uses its own host and port, `localhost` if it listens on all interfaces:

```bash
SECUREYEOMAN_EXTERNAL_URL=https://secureyeoman.example.com
```

If the browser uses another address for sign-ins, set `OAUTH_REDIRECT_BASE_URL` to it as well. Restart the gateway after a change.

### Step 2 — Add the provider

```bash
curl -X POST https://your-instance/api/v1/auth/sso/providers \
  -H "Authorization: Bearer <admin-token>" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "Okta",
    "type": "oidc",
    "issuerUrl": "https://your-org.okta.com",
    "clientId": "<client-id>",
    "clientSecret": "<client-secret>"
  }'
```

| Field | Description |
|-------|-------------|
| `name`, `type` | Required. `type` is `oidc` |
| `issuerUrl`, `clientId`, `clientSecret` | From the identity provider. The secret is stored encrypted |
| `scopes` | Default `openid email profile` |
| `defaultRole` | `viewer` (default), `operator`, `auditor` or `service` |
| `autoProvision` | Default `true`: a user who signs in for the first time is created. With `false`, only people whose verified email address belongs to an existing user can sign in |
| `enabled` | Default `true` |

The answer has the `id` of the provider. Register this redirect URI with the identity provider:

```
https://secureyeoman.example.com/api/v1/auth/sso/callback/<id>
```

`GET`, `PUT` and `DELETE` on `/api/v1/auth/sso/providers/<id>` read, change and delete a provider.

### Step 3 — Complete the sign-in

1. Open `https://secureyeoman.example.com/api/v1/auth/sso/authorize/<id>` in the browser. The gateway sends it on to the provider's login page. The sign-in has to be completed within 10 minutes.

2. After the login, the browser ends up at the public address with `?sso_code=<code>`, or with `?sso_error=sso_auth_failed` if the sign-in failed. The dashboard does not use the code yet, so a page of your own has to exchange it. The code works once, for one minute:

   ```bash
   curl -X POST https://your-instance/api/v1/auth/sso/exchange \
     -H "Content-Type: application/json" \
     -d '{"code": "<code>"}'
   ```

   The answer has the `accessToken`, `refreshToken` and `expiresIn` of a normal login.

The gateway uses PKCE and checks the ID token in the same way as `sy-core`. The administrator cannot sign in through a provider, only with the password.

---

## Roles

Everyone who signs in gets the default role: `OIDC_DEFAULT_ROLE` on `sy-core`, the `defaultRole` of the provider on the gateway. An administrator can give a user another one. The user ID is in the audit log entry of the sign-in. On `sy-core` it is `oidc:<issuer>|<subject>`:

```bash
secureyeoman role assign --user "oidc:https://your-org.okta.com|00u1abcd" --role operator
```

A user whom the identity provider deactivated over [SCIM](enterprise-security.md#scim-20-provisioning) cannot sign in.

---

## Showing the Provider

```bash
curl -H "Authorization: Bearer <admin-token>" \
  https://your-instance/api/v1/auth/sso/providers
```

`sy-core` lists the provider of its environment, without its client secret, or nothing if none is configured. To change it, change the environment and restart the server.

The gateway answers without a token, with the `id`, `name` and `type` of the enabled providers.

---

## Troubleshooting

Unless noted otherwise, these are answers of `sy-core`. The gateway sends the browser back with `?sso_error=sso_auth_failed`; its log has the cause.

### 503 "OIDC SSO is not configured"

One of the four required variables is missing or empty.

### 502 "SSO is temporarily unavailable"

`sy-core` could not read the discovery document of the issuer. Check that `OIDC_ISSUER_URL` is the bare address of the issuer and that the server can reach it. The log has the cause.

### 401 "SSO sign-in failed"

The provider refused the code, or the ID token is not valid. Check the client secret and that `OIDC_REDIRECT_URI` is the same as in the provider's settings. The log has the cause.

### 400 "invalid or already-used state"

Each `state` works once. Start again at `authorize`.

### 501 "SAML sign-in is not available on this server; use OpenID Connect."

Both servers. Configure an OpenID Connect application in your identity provider instead of a SAML one.
