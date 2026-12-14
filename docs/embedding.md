# Embedding (`./gateway`)

## Gateway

`mcp-server-productive/gateway` lets a host application run a narrow set of
tools in-process instead of over MCP, in the same shape as
`mcp-server-template`. One process can run several gateway instances, for
example one per tenant.

```ts
import { createProductiveGateway, productiveToolCatalog } from 'mcp-server-productive/gateway';

const gateway = createProductiveGateway({
  apiToken: tenant.productiveToken,
  organizationId: tenant.productiveOrganizationId,
  policy: { enableWrites: true, audit: record => log(record) },
});
const result = await gateway.callTool('list_tasks', { projectId: '701', open: true }, { caller: 'user-1' });
```

The module exports:

- `createProductiveGateway({ apiToken, organizationId, baseUrl?, fetchImpl?, timeoutMs?, policy? })`.
  `apiToken` and `organizationId` are required and never read from the
  environment. `baseUrl` defaults to `https://api.productive.io/api/v2`
  (`PRODUCTIVE_DEFAULT_BASE_URL`) and must be `https://`; `timeoutMs`
  defaults to 30 seconds (1-600000). The gateway reads no `PRODUCTIVE_*`
  variable at all: not the credentials, the base URL, the timeout, nor any
  policy, per-user or audit variable. It has no per-user tokens, no caller
  header (`X-MCP-User`) and no prepare/commit step: every call acts with the
  instance's token in the instance's organization. The only person a call can
  be made for is the host's `actAs` (below).
- **Acting as a person (`actAs`).** A host that verified the person a call is
  made for passes `actAs: { email }` in the call context
  (`gateway.callTool(name, input, { caller, actAs })`, `src/act-as.ts`, the
  template's shared shape). Every **change** (the write tools) then first
  finds exactly one active team member whose email is that address
  (`GET /people?filter[email]=…&filter[person_type]=1` as the token's owner,
  compared case-insensitively, the whole result read) and is made for them:
  - `track_time` logs the time with their `person_id`. `personId` may be left
    out; one that names anyone else is refused before anything is written
    (time is logged only for the person).
  - `create_task`, `update_task` and `add_comment` are made only when the
    person exists. Productive's API has no writable author for them (a task's
    and a comment's `creator` is read-only in its schema, and a token always
    acts as its own user), so Productive's activity log and a comment's
    creator show the token's owner, with or without `actAs`. This is not a
    fallback: no other author can be sent. The host's own log names the
    person, and the host's role for the person decides whether such a change
    may be made at all.
  - No such person, an inactive one, more than one, or a result that may be
    cut short (a full page of 200, or a total above what was read): nothing
    is sent, and the result is an error with `actAsRefused: 'no_user'`.
  - Productive answering the lookup with 403 (the token may not see people):
    `actAsRefused: 'not_permitted'`.
  - A malformed `actAs` (`null` included): `actAsRefused: 'invalid'`, before
    anything is sent.
  - **Reads run as the token's owner**, with or without `actAs`: the host
    decides who may read what. The one exception is the self tool
    `list_my_time_entries` (the catalog marks it `self: true`): it finds the
    person the same way and lists only their own time entries
    (`filter[person_id]` set to their person, never from the input). Without
    `actAs` it is refused (`actAsRefused: 'invalid'`) before anything is sent,
    and an answer with an entry of anyone else is withheld whole.
  - The server adds the email to no audit record, text or field of its own
    (an audit error code is `act_as_<refusal>`). Productive's own data is
    passed on as it is.

  Without `actAs` every call runs as before, and `track_time` needs
  `personId`. The token's user needs to see all team members and to log time
  for others (in practice an administrator) for `actAs` to work for everyone.
- `gateway.tools` (the tools enabled on the instance) and
  `gateway.callTool(name, input, { caller, requestId, actAs })`. Names are accepted
  with or without the `productive_` prefix. Input (`GatewayJsonObject`) is
  validated with the tool's strict zod schema before anything is sent, and
  unknown fields are refused. The audit records of the call hold `caller`
  only as an HMAC pseudonym (a per-process key), the input only as a SHA-256
  hash, and a request id of the server's own, the same for every record of
  the call; the host's `requestId` is not written. An error is recorded as a
  fixed code (`http_<status>`, `timeout`, `act_as_<refusal>`, `network` or `error`), never as its
  message.
- `productiveGatewayTools`: the definitions (`name` without prefix, `title`,
  `description`, `riskLevel`, `enabledByDefault`, `inputSchema` as JSON
  Schema derived from the zod schema the call is validated with).
- `productiveToolCatalog`: the same tools, deeply frozen, with `upstream`
  (method and path template of every Productive request the tool may make)
  and `broad` (false for every tool: each reads a fixed resource). Hosts can
  build their own permission model from it without creating an instance.
- `GatewayConfigError`, `PRODUCTIVE_DEFAULT_BASE_URL` and the types
  (`ProductiveGatewayOptions`, `ProductiveGateway`, `InstancePolicy`,
  `AuditSink`, `GatewayToolDefinition`, `GatewayToolCatalogEntry`,
  `GatewayUpstreamOperation`, `GatewayToolResult`, `GatewayCallContext` and
  the JSON types).

| Tool | Risk | Input | Productive requests |
|---|---|---|---|
| `search_capabilities` | read | `query`, `limit?` | none |
| `check_connection` | read | none | `GET /users`, `GET /organizations` |
| `list_projects` | read | `query?`, `archived?`, `companyId?`, `page?`, `pageSize?` | `GET /projects` |
| `get_project` | read | `projectId` | `GET /projects/{projectId}` |
| `list_tasks` | read | `projectId?`, `assigneeId?`, `open?`, `query?`, `page?`, `pageSize?` | `GET /tasks` |
| `get_task` | read | `taskId` | `GET /tasks/{taskId}`, `GET /comments` |
| `list_people` | read | `query?`, `page?`, `pageSize?` | `GET /people` |
| `list_companies` | read | `query?`, `archived?`, `page?`, `pageSize?` | `GET /companies` |
| `list_budgets` | read | `projectId?`, `companyId?`, `open?`, `page?`, `pageSize?` | `GET /deals` |
| `get_budget` | read | `budgetId` | `GET /deals/{budgetId}` |
| `list_services` | read | `budgetId?`, `projectId?`, `page?`, `pageSize?` | `GET /services` |
| `list_time_entries` | read | `after`, `before`, `personId?`, `projectId?`, `serviceId?`, `taskId?`, `page?`, `pageSize?` | `GET /time_entries` |
| `list_my_time_entries` | read (self) | `after`, `before`, `projectId?`, `taskId?`, `page?`, `pageSize?` | `GET /people`, `GET /time_entries` |
| `time_report` | read | `after`, `before`, `groupBy`, `projectId?`, `personId?`, `page?` | `GET /reports/time_reports` |
| `create_task` | write | `projectId`, `taskListId?`, `title`, `description?`, `assigneeId?`, `dueDate?` | `GET /task_lists`, `POST /tasks` |
| `update_task` | write | `taskId`, `title?`, `description?`, `assigneeId?`, `dueDate?`, `workflowStatusId?` | `PATCH /tasks/{taskId}` |
| `add_comment` | write | `taskId`, `body` | `POST /comments` |
| `track_time` | write | `personId`, `date`, `minutes?` or `hours?`, `taskId?`, `serviceId?`, `note?`, `billableMinutes?` | `GET /tasks/{taskId}`, `POST /time_entries` |
| `update_time_entry` | write | `entryId`, `date?`, `minutes?`, `billableMinutes?`, `note?` | `GET /time_entries/{entryId}`, `PATCH /time_entries/{entryId}` |
| `delete_time_entry` | destructive | `entryId` | `GET /time_entries/{entryId}`, `DELETE /time_entries/{entryId}`, `GET` again |
| `delete_task` | destructive | `taskId` | `GET /tasks/{taskId}`, `GET /time_entries`, `/tasks`, `/comments`, `/todos`, `/attachments` (filtered on the task), `DELETE /tasks/{taskId}`, `GET` again |

Ids are strings of digits; dates are `YYYY-MM-DD`; a time read
(`after`/`before`) spans at most one year. Every result is a fixed
projection, not the record as Productive sends it: people are name, title,
mail and active flag; `check_connection` names only the token owner and the
instance's organization; budgets, services, time entries and reports leave
out cost, profit, margin, revenue and price (they derive from salaries and
rates). Time is in minutes; a budget's total and used amounts are in the
currency's minor units (`budgetTotalMinor`, `budgetUsedMinor`).

Two tools have a fixed answer form (`outputSchema` in `productiveGatewayTools`
and `productiveToolCatalog`, JSON Schema with an object root): `time_report`
and `list_budgets`. Each reads every page of its list (200 per page, at most
10 pages), so its `totals` cover the whole answer and not only the page shown;
`total` is the number of rows in all, and `complete` is false when the read
stopped at its limit or a page after the first could not be read. Rows come
most first: `time_report` by time worked (`{ id, name, count, workedMinutes,
billableMinutes }`, with `period: { from, to }`), `list_budgets` by `shareUsed`
(the larger of money used of the total and time worked of the time budgeted;
over 1 is over budget, `overBudget`). `page` (and for budgets `pageSize`)
pages through these sorted rows. A value Productive does not give is `null`.
Every answer is checked against its form before it leaves: one that fits is
returned as `structuredContent` (and as JSON in the text), one that does not
as text only, without `structuredContent`, behind a note that the call
succeeded. That result is not an error (the call went through): a host that
passes it on to an MCP client which has the form must send it on as text, as
an MCP server would mark it (`isError`) for the protocol only. `track_time` needs `personId`: the gateway never
guesses the person. Without `serviceId` the service is taken from the task.

The gateway never runs an action, never stages a change, and never writes a
financial or administrative resource, whatever the policy: it has no tool
that could, and the resource policy it hands the shared logic has financial
and admin writes off and allows only the resources above. It deletes only
through its two delete tools, with writes on, and each reads first and
deletes only what has no history:

- `delete_time_entry` and `update_time_entry` act only on a time entry whose
  `status` is 2 (unapproved) or 6 (draft), with `invoiced` false and
  `invoicing_status` 1 (not invoiced); all three must be given, and the
  entry's person too. The status number (Productive's reference: 1 approved,
  2 unapproved, 3 rejected, 4 auto approved, 5 submitted, 6 draft) is not
  trusted alone: `approved_at` must be given as null and the `approver` and
  `rejecter` relationships given and empty. When the host acts as a person (`actAs`), only that
  person's own entries; anyone else's is refused.
- `delete_task` deletes an open task (`closed` false) with `worked_time` and
  `billable_time` 0 (both given), and no time entry, subtask, comment, to-do
  or attachment: each list is read, filtered on the task, and must be read
  and empty. Subtasks are asked for open (`status` 1) and closed (`status` 2)
  each. Productive keeps a deleted task in `deleted_items`.
- After a delete the record is read back: `deleted: true` only when it is
  gone (404), otherwise `deleted: "unknown"` with a fixed note.

Comments are never deleted: a comment on a task is part of its history.

**Instance policy.** With `policy: { enableWrites, disabledTools, audit }`
the host decides the instance's policy: writes run only with
`enableWrites: true`; disabled tools are left out of `tools` (and out of
`search_capabilities`) and refused when called; audit records go to `audit`
(none without it). `disabledTools` must name gateway tools. Each call writes
a start record before anything is sent to Productive, and a sink that throws
on it refuses the call. Without `policy` the instance has no writes, no
disabled tools and no audit records. Every call runs in a call scope of its
own (AsyncLocalStorage), so a call made from inside another instance's call
never inherits its policy, sink, redactor or caller.

**Results.** A successful result has `structuredContent` and one text block:
a short English summary, a blank line, and the same data as compact JSON.
The data is redacted twice against the instance's secrets before it is
serialised: the API token (exact value, URL- and JSON-encoded forms and any
piece of 6 characters or more, in strings, object keys and the string form
of numbers) and the organization id (as a whole number in text, not inside
a longer number, a date or a decimal). Credential-shaped text and
credential-named fields are masked as well.

**Errors.** The text of an error result is our own English, never Productive's
response body, message or request id, nor the request's address. An HTTP
failure starts with `Productive API request failed with HTTP <status>.`,
followed by our own hint for 400, 401 (`The API token was refused.`), 403,
404, 422, 429 (with `Retry after N seconds.` when Productive sends a numeric
`Retry-After`) and 5xx, so a host can map it by status. Other errors are
`Invalid input for <tool>: …`, `Unsupported Productive gateway tool.`,
`The tool <tool> is disabled on this instance.`,
`The tool <tool> changes data, and writes are disabled on this instance.`,
`The audit record could not be written, so the call was not run.`,
`Productive API request timed out.`, `Network error calling the Productive API.`,
`Productive sent an answer this server cannot read.` or a refusal of the
input in our own words (for example `No budget with this id.`).

**Failure metadata.** When Productive answered with an HTTP error (or a redirect,
which is not followed), the error
result also has `failure: { httpStatus, requestId? }`: the status, and
Productive's request id from a response header (`REQUEST_ID_HEADERS` in
`src/errors.ts`, `x-request-id` first) only when it is a hex id of 8 to 64
characters (one run of hex digits, or groups of four or more joined by single
hyphens, as in a UUID) and does not hold the shape of a personal number. It is
checked again after redaction. A host can count failures from it without
reading their text. Never the response body, Productive's error code or
message.

**Credential admission and the sink check.** A gateway accepts only an API
token of printable ASCII (0x21-0x7E) of at least 16 characters that shares
no piece of 6 characters with a string literal in `src/`
(`src/fixed-corpus.generated.ts`, kept up to date by a test), with the fixed
fallbacks (`src/fallbacks.ts`) or with the tool list, and an organization id
of digits only. A refused value throws `GatewayConfigError` when the gateway
is created, before anything is built or sent; the refusal is a fixed text
that holds no piece of the token, and every error a gateway throws has no
`cause` and a `stack` of only `name: message`. As the very last step, every
output (the tool list, each result as a whole, each audit record) is checked
in its final form, and one that still holds a piece of the token is
replaced by a fixed fallback. Residual risk: Productive echoing the token
otherwise transformed (split into pieces shorter than 6 characters,
reversed, hashed) is not recognised; such data reaches only the tenant whose
token it is.
