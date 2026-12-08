# mcp-server-productive

A [Model Context Protocol](https://modelcontextprotocol.io) server for the [Productive.io](https://developer.productive.io) API v2. It lets Claude, or any other MCP-capable assistant, work with projects, tasks, time tracking, resource planning, budgets, invoices, CRM and reports in one Productive organization: answer questions, log time and keep tasks moving.

This is an independent, unofficial project. It is not developed, endorsed or supported by Productive.

- **Twelve tools for the whole API.** Productive has about 650 operations over 132 resources. A registry generated from Productive's specification tells the tools what each resource accepts, so a misspelled field is refused instead of silently ignored.
- **Reads by default.** Project work, money, administration and deletes each have their own switch, and the risky changes are staged for a second call.
- **Each person as themselves.** With per-user sign-in, Productive applies each person's permissions and credits their name on what they do.

## What you can ask

The answers below are shortened. The organization, people and numbers are made up.

**"How many hours did the team log on Harbour Lofts last week, per person?"**
> 86.5 hours: Maria 31, Jonas 24.5, Ida 19 and Emil 12.

Uses `productive_list` on the `time_entry_reports` report, grouped by person.

**"Log 2.5 hours on the task 'Wireframes for checkout' for today."**
> 2 hours 30 minutes logged on *Wireframes for checkout*, on the service Design.

Uses `productive_track_time`.

**"Which budgets are over 90 % spent?"**
> 3 budgets: Website relaunch (97 %), Brand refresh (93 %) and Support retainer Q4 (91 %).

Uses `productive_list` on the `budget_reports` report.

**"Move all my open tasks on Harbour Lofts that are due this week to Friday."**
> 5 tasks moved to Friday 12 December.

Uses `productive_list` and `productive_update`.

**"Which invoices are overdue?"**
> 4 invoices for 182,400.00 in total, the oldest 23 days overdue.

Uses `productive_list` on `invoices`.

## What it covers

| Area | What the assistant can do |
|---|---|
| Projects and tasks | Read, create, update, move, close, archive and restore |
| Time and planning | Log time, read timesheets and bookings, approve time |
| Budgets and money | Read deals, budgets, invoices, payments and expenses; changes only with the financial switch, staged first |
| CRM | Companies, people, deals and their pipeline |
| Reports | The 26 report endpoints, with grouping |
| Administration | People, teams, custom fields and settings; only with the admin switch, staged first |

The tools, the registry and what the API really does are in [docs/tools.md](docs/tools.md).

## Quick start

Requires Node.js 20.11 or later, a Productive API token (Settings → API integrations in Productive; it inherits the creating user's permissions) and your organization id (the number in your Productive URL). Build from source:

```bash
git clone https://github.com/borgels/mcp-server-productive.git
cd mcp-server-productive
npm ci
npm run build
# the stdio server is then: node dist/stdio.js
```

Claude Code:

```bash
claude mcp add productive \
  --env PRODUCTIVE_API_TOKEN=<token> --env PRODUCTIVE_ORGANIZATION_ID=<id> \
  -- node /path/to/mcp-server-productive/dist/stdio.js
```

Claude Desktop (`claude_desktop_config.json`), or any client that starts stdio servers:

```json
{
  "mcpServers": {
    "productive": {
      "command": "node",
      "args": ["/path/to/mcp-server-productive/dist/stdio.js"],
      "env": {
        "PRODUCTIVE_API_TOKEN": "<token>",
        "PRODUCTIVE_ORGANIZATION_ID": "<id>"
      }
    }
  }
}
```

Add `PRODUCTIVE_ENABLE_WRITES=true` to allow project work. The other switches, per-user sign-in, every setting (see also `.env.example`) and the HTTP transport are in [docs/configuration.md](docs/configuration.md). Docker images: `ghcr.io/borgels/mcp-server-productive`.

## Security in short

- One instance serves exactly one organization; the organization id comes from the environment, never from a tool.
- With per-user sign-in each person acts with their own token; with a shared token every caller acts as its owner. Put access control in a gateway in front of the server.
- Passwords, sessions, subscriptions and public share links are not reachable at all.
- The token is sent only to the Productive API and redacted from errors, logs and results. Request bodies are not written to the audit log.
- Text from Productive is written by people and passed on as it is; treat it as untrusted input. Personal data in it reaches the language model your client uses.

The security model is in [docs/security.md](docs/security.md). Report vulnerabilities as described in [SECURITY.md](SECURITY.md).

## Documentation

- [docs/tools.md](docs/tools.md): the tools, the registry and what the API does, as measured.
- [docs/configuration.md](docs/configuration.md): permissions and staged writes, authentication, one organization per instance, settings, the HTTP transport and development.
- [docs/security.md](docs/security.md): security model.
- [docs/embedding.md](docs/embedding.md): running the tools inside your own application (`./gateway`).
- [CHANGELOG.md](CHANGELOG.md) and [CONTRIBUTING.md](CONTRIBUTING.md).

## License

The code is source-available under the [Functional Source License, Version 1.1, ALv2 Future License](LICENSE) (FSL-1.1-ALv2).

In plain words:

- **Allowed:** reading the code, running it, changing it, using it inside your own organisation (also commercially), using it for non-commercial education and research, and contributing changes back.
- **Not allowed:** making it, or something built from it, available to others as a commercial product or service that competes with it, for example a hosted service with the same functionality.
- **Becomes Apache-2.0:** each version is also licensed under the Apache License 2.0 from two years after it is released.
- **Earlier versions:** versions released before 0.6.0 were licensed under Apache-2.0 and remain so.

The terms in [LICENSE](LICENSE) are what apply; this summary does not replace them. See also [NOTICE](NOTICE).
