# Configuration

Permissions, authentication, the organization pin, settings, the HTTP transport and running from source.

## Permissions

Four switches, all off by default. A read-only server is the useful, safe default.

| Switch | Covers |
| --- | --- |
| `PRODUCTIVE_ENABLE_WRITES` | Master switch. Nothing is mutated without it. |
| `PRODUCTIVE_ENABLE_FINANCIALS` | Money, pricing, payroll, documents a customer receives: invoices, line items, payments, bills, expenses, purchase orders, proposals, contracts, prices, rate cards, salaries, overheads, tax rates, bank accounts, subsidiaries. |
| `PRODUCTIVE_ENABLE_ADMIN` | Access and organization-wide configuration: people, memberships, permission sets, teams, invitations, custom fields, webhooks, integrations, approval and time-tracking policies. |
| `PRODUCTIVE_ENABLE_DELETES` | Deletes, on top of the tier gate. |

One master switch is not enough for Productive: the same API moves a task, issues an invoice and
grants a permission set, and those are three different decisions. A server trusted to run project
work should not thereby be able to send an invoice.

`PRODUCTIVE_ALLOWED_RESOURCES` / `PRODUCTIVE_DENIED_RESOURCES` narrow an instance further, and
apply to reads as well — an instance scoped to time tracking should not read salaries either.

**Never exposed at all**, regardless of switches: `passwords`, `sessions`,
`organization_subscriptions`, the unauthenticated `public/*` share links, and
`PATCH /users/{id}/update_password`. These are absent from the registry rather than gated, so no
policy bug can re-open them.

### Two-step writes

Ordinary project work — a task, a time entry, a booking, a comment — is written in one call.
Requiring a handshake around every time entry would make the server unusable for the thing people
do most.

Everything with a wider blast radius is **staged**: the tool returns the exact request plus an
HMAC-SHA256 signature and sends nothing, and `productive_commit_operation` runs it only if the
operation comes back unaltered, within 15 minutes, from the same caller that prepared it. At commit
the HTTP method and path are derived again from the registry for the operation's resource and verb
(the path may differ from the template only by a single, safe id), and every policy check runs
again. The signing key is `PRODUCTIVE_PREPARE_SECRET`; when unset, a random key is generated at
start-up, so staged operations do not survive a restart and are not valid across replicas. That covers the financial and admin tiers, every delete, anything that leaves the
organization, and every `bulk_*` action — those act on all records a filter matches, so they also
refuse to run without an explicit filter.

Six operations are flagged `outward` because they reach somebody outside the organization the
moment they run: `invoices.send`, `invoices.send_einvoice`, `people.invite`, `people.resend`,
`organizations.resend_code`, and creating an `invitation`.

## Authentication

Two modes. `PRODUCTIVE_ORGANIZATION_ID` is required in both, and is never a tool argument.

### Per-user tokens (recommended)

Each person links their **own** Productive token, so Productive applies their permissions and
records their name on what they do.

This matters more on Productive than on most systems. Productive attributes work to people: a time
entry belongs to a `person_id`, and every change is stamped with the token's owner in the activity
log — which is the record a client invoice gets defended with. On one shared token, that log says
the service account did everything.

```env
PRODUCTIVE_PER_USER_AUTH=true
PRODUCTIVE_TRUST_FORWARDED_USER=true
PRODUCTIVE_ENCRYPTION_KEY=<min 16 chars>
PRODUCTIVE_STORE_PATH=/data/store.json
PRODUCTIVE_PUBLIC_BASE_URL=https://productive.example.com
# PRODUCTIVE_API_TOKEN deliberately unset
```

The flow:

1. The caller runs `productive_connect` and gets a **single-use link, valid 10 minutes**, bound to
   their identity.
2. They open it and paste a token they created in Productive under **Settings → API integrations**.
   The token goes from their browser straight to the server, so it never enters the conversation
   transcript — a Productive token is bearer-equivalent to their whole account, and, as measured
   below, commonly reaches more than one organization.
3. Before storing it, the server calls `GET /users` **with that token and this organization's id**.
   One call proves three things: the token is valid, it can reach *this* organization, and who it
   belongs to. The page then confirms which account was linked.
4. Tokens are encrypted at rest with AES-256-GCM, one row per verified identity.

Sharp edges:

- **Identity comes only from the gateway.** `X-MCP-User` is read only when
  `PRODUCTIVE_TRUST_FORWARDED_USER=true`, never from anything the MCP client controls. Enable it
  only behind a gateway that sets the header from a validated token *and strips a client-supplied
  copy* — otherwise a caller can name any identity and act as them. The HTTP transport refuses
  to start with this on unless `MCP_HTTP_TOKEN` is set too.
- **No fallback.** An un-enrolled caller gets `NOT_CONNECTED`, never the shared token, even if
  `PRODUCTIVE_API_TOKEN` happens to be set. A fallback would hand them borrowed rights, which is
  the failure this mode exists to remove.
- **`/productive/enroll` must be reachable by the user's browser**, bypassing the MCP gateway — a
  browser cannot carry the gateway's bearer token. Route `/productive/*` on
  `PRODUCTIVE_PUBLIC_BASE_URL` straight to the container. Its security is the single-use,
  identity-bound state token.
- **Persist `PRODUCTIVE_STORE_PATH`** on a volume, and keep `PRODUCTIVE_ENCRYPTION_KEY` stable —
  change it and every stored token becomes undecryptable.
- If a token's own Productive email differs from the caller's directory address, that is reported
  loudly on the page and in `productive_status`, and connected anyway. Set
  `PRODUCTIVE_REQUIRE_EMAIL_MATCH=true` to refuse instead. It is off by default because whoever
  pastes another person's token already holds it, so refusing buys little security, while a
  Productive account under a different address is entirely plausible.
- Per-user auth separates **permissions and attribution, not organizations**. The organization pin
  still applies to everyone.

### Shared token

Set `PRODUCTIVE_API_TOKEN` to one token. Simple, and right for stdio or a single operator — but
every caller then acts as **that token's owner**, with their permissions, and Productive's activity
log credits every change to them.

`PRODUCTIVE_TRUST_FORWARDED_USER` still helps here: person-shaped writes (a time entry, a booking)
default to the resolved caller rather than the token's owner, and the server refuses to guess when
the address matches nobody or more than one person. `productive_check_connection` names the token's
owner either way, so the attribution is never a surprise.

## Multi-organization

One instance serves exactly one organization. `X-Organization-Id` comes from the environment and is
never a tool argument, so no code path — including the generic tools — can reach another tenant.
Run a second instance for a second organization; the image is the same.

This is not theoretical. A single token routinely reaches several organizations: on the account this
was developed against, `GET /organizations` returned three, and switching only the header moved
between them (the other two answered `403 subscription_expired`, not "not found"). The header is the
whole boundary, which is why it is pinned rather than passed in — and why an enrolled per-user token
is verified against *this* organization before it is stored.

## Settings

See `.env.example`. The two required variables are `PRODUCTIVE_API_TOKEN` (Settings → API
integrations in Productive; it inherits the creating user's permissions) and
`PRODUCTIVE_ORGANIZATION_ID` (the numeric id in your Productive URL).

`PRODUCTIVE_TIMEOUT_MS` must be a plain integer; an invalid value stops the server at startup.

### HTTP transport

| Variable | Default | Meaning |
|---|---|---|
| `MCP_HTTP_HOST` / `HOST` | `127.0.0.1` | Bind address. |
| `PORT` | `3000` | Listen port. |
| `MCP_HTTP_TOKEN` | – | Bearer token required on `/mcp`. At least 32 printable ASCII characters, e.g. `openssl rand -hex 32`. Required for any non-loopback bind and with `MCP_ALLOW_ANY_ORIGIN=true`. |
| `MCP_HTTP_ALLOW_UNAUTHENTICATED` | `false` | Serve a non-loopback bind without a token (only when access is restricted by other means). |
| `MCP_ALLOWED_ORIGINS` | localhost origins | Comma-separated exact `Origin` values allowed. Requests without `Origin` (server-to-server) are allowed. |
| `MCP_ALLOW_ANY_ORIGIN` | `false` | Allow every origin (requires `MCP_HTTP_TOKEN`). |
| `MCP_ALLOWED_HOSTS` | – | Comma-separated host names accepted in the `Host` header. Without it, a loopback bind only accepts localhost names and no check is done on other binds. |
| `MCP_MAX_BODY_BYTES` | `10485760` | Maximum request body. |
| `MCP_AUTH_FAILURE_LIMIT` | `20` | Failed authentication attempts per client address and window before further failures get 429; `0` disables. Valid tokens are never throttled. |
| `MCP_AUTH_FAILURE_WINDOW_MS` | `60000` | Window for the limit above. |

`GET /healthz` answers `{"ok":true,"perUserAuth":<true|false>}` without authentication. 401 responses carry
`WWW-Authenticate: Bearer`; invalid JSON gets 400. The server shuts down gracefully on SIGTERM/SIGINT.

`/healthz` and `/productive/enroll` are served without the bearer token (the enrollment page is
reached by a browser and protected by its single-use state token). The `Host` check applies to
`/mcp` only. `PRODUCTIVE_TRUST_FORWARDED_USER=true` always requires `MCP_HTTP_TOKEN`, also with
`MCP_HTTP_ALLOW_UNAUTHENTICATED=true`.

Set `PRODUCTIVE_AUDIT_LOG` to append one JSON line per mutation attempt, including the ones policy
refused. Request bodies are deliberately not recorded: they carry salaries, rates and personal
data, and an audit trail that must be guarded as closely as the source system tends not to get
read.

## Development

```bash
npm install
npm run dev          # stdio
npm run dev:http     # streamable HTTP on :3000/mcp (stateless), /healthz open
npm test
npm run smoke:live   # reads a real organization; stages one write, commits nothing
```

Docker images: `ghcr.io/borgels/mcp-server-productive` (published on push to `main`).
