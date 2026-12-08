# Security

Where the responsibility of the server ends and that of the gateway or host begins. Report vulnerabilities as described in [SECURITY.md](../SECURITY.md). How tokens are kept out of results is described in [embedding.md](embedding.md).

## Security model

- With per-user authentication each caller acts with their own enrolled Productive token, so
  Productive applies that person's permissions. With a shared `PRODUCTIVE_API_TOKEN` every caller
  acts as that token's owner.
- Deciding who may reach this server, and asserting who the caller is (`X-MCP-User`), belongs in an
  identity-aware gateway in front of it. `MCP_HTTP_TOKEN` only authenticates that gateway.
- Tool access is not data access: the policy switches limit which tools and resources can be used,
  not what the underlying token can read.
- The HTTP server does not terminate TLS. Run it on a private network or behind a TLS-terminating
  proxy; the enrollment page in particular must only be exposed over HTTPS.
- Upstream redirects are never followed, so `X-Auth-Token` is only sent to `PRODUCTIVE_BASE_URL`.
  Error bodies are read up to 64 KB, tokens are redacted before error text is truncated, and error
  URLs omit query strings.
