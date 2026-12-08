# mcp-server-monday

A [Model Context Protocol](https://modelcontextprotocol.io) server for the [monday.com](https://monday.com) work management API (GraphQL, API version `2026-10`). It lets an MCP client (Claude or any other MCP-capable assistant) read boards, items, updates and people, and, when enabled, do the everyday work: create and change items, set statuses and dates, assign people, write updates, and change many items at once.

> This is an independent, unofficial project. It is not developed, endorsed or supported by monday.com Ltd. monday.com is a trademark of its owner.

- Read-only by default; writes are opt-in per instance.
- One set of upstream credentials per server instance; the server does no per-user authorization itself (see [Security model](#security-model)).
- Two transports: stdio for local clients, stateless streamable HTTP for containers and gateways.
- Embeddable: the `./gateway` export exposes the same tools, validation, policy and audit to a host application.

## Tools

Reads:

| Tool | Purpose |
|---|---|
| `monday_search_capabilities` | The tools that fit a question, by words in their names and descriptions (calls nothing at monday.com). |
| `monday_check_connection` | The token's user and account, and the API version in use. |
| `monday_list_workspaces` | Active workspaces. |
| `monday_list_boards` | Boards, most recently used first, optionally in one workspace. |
| `monday_get_board` | One board: groups, columns (with the labels of each status column and which count as done) and owners. |
| `monday_list_items` | Items on a board, filtered by group, words in the name, people, status labels and a date range (a date column, or a timeline by its last day); a page at a time with a cursor. |
| `monday_get_item` | One item with its column values, subitems and latest updates, in a fixed form. |
| `monday_my_items` | The items and subitems the person is on, across given boards or the most recently used ones, each with its earliest date or timeline day, without what is done. |
| `monday_workload` | Per person across boards: open items, how many are past their date and how many are due this week. |
| `monday_deadlines` | The items due in a period (default this week) across boards, by date and timeline columns, earliest first. |
| `monday_search_items` | Items whose name holds the words, across boards. |
| `monday_time_report` | Time tracked in time tracking columns per person, board and item, optionally inside a period. |
| `monday_board_summary` | How a board stands: items per group, status label and person, how many are done, and what is past its date. |
| `monday_list_updates` | The updates (comments) on an item, with replies. |
| `monday_list_users` | Users, found by name or email, with their teams. |
| `monday_list_teams` | Teams and their members. |
| `monday_board_activity` | The board's activity log for a period. |

Changes (off unless writes are enabled):

| Tool | Purpose |
|---|---|
| `monday_create_item` | Create an item, optionally in a group and with column values. |
| `monday_update_item` | Change an item's name and column values in one change. |
| `monday_set_status` | Set the status to one of the column's labels. |
| `monday_assign_item` | Add people to a people column, take them off, or replace who is on it. |
| `monday_move_item_to_group` | Move an item to another group. |
| `monday_create_subitem` | Create a subitem. |
| `monday_add_update` | Write an update on an item, or a reply. |
| `monday_edit_update` | Change the text of an update. |
| `monday_delete_update` *(destructive)* | Delete an update. |
| `monday_archive_item` | Archive an item (it can be restored in monday.com). |
| `monday_delete_item` *(destructive)* | Delete an item. |
| `monday_duplicate_item` | Copy an item. |
| `monday_create_group` | Create a group on a board. |
| `monday_create_board` | Create a board, empty or from a template. |
| `monday_create_column` | Add a column to a board. |
| `monday_notify_user` | Send a user a notification about an item. |
| `monday_create_items` *(batch)* | Create up to 100 items in one call. |
| `monday_update_items` *(batch)* | Change up to 100 items in one call. |

### Column values

The change tools take column values keyed by column id, or by a column title only one column on the board has. The server reads the board's columns first and turns plain values into the JSON monday.com documents for each column type, so nothing is sent when a value does not fit:

| Column type | Value |
|---|---|
| status | a label (`"Done"`) or its index |
| people | user ids, or `"me"` for the person the call is made for (`[123, "me"]`) |
| date | `"2026-12-24"`, optionally with a time (`"2026-12-24 09:30"`) |
| timeline | `{ "from": "2026-12-01", "to": "2026-12-24" }` |
| numbers, rating | a number |
| text, long text | text |
| dropdown | one or more labels |
| checkbox | `true` or `false` |
| email, link | an address or `https://` link |
| hour | `"14:30"` |
| tags, connect boards, dependency | ids |

`null` clears a column. Any other value given as an object is sent as the column JSON as it is. Computed columns (formula, mirror, auto number and the like) cannot be set and are refused. A status or dropdown label that does not exist is refused unless `createLabelsIfMissing` is set, which changes the board.

## Quick start

Requires Node.js 22 or later and a monday.com API token: in monday.com, open your profile picture, then **Developers**, then **API token** (admins and members can use the API; viewers and guests cannot). The token has the rights of its user in monday.com.

The package is not on npm (the name `mcp-server-monday` there belongs to another project); install it from the tarball attached to a [GitHub release](https://github.com/borgels/mcp-server-monday/releases), for example with the GitHub CLI (replace `0.1.0` with the version you want):

```bash
gh release download v0.1.0 -R borgels/mcp-server-monday -p '*.tgz'
npm install -g ./*mcp-server-monday-0.1.0.tgz
```

This puts the `mcp-server-monday` command (the stdio server) on your PATH. Or build from source:

```bash
git clone https://github.com/borgels/mcp-server-monday.git
cd mcp-server-monday
npm ci
npm run build
# the stdio server is then: node dist/transports/stdio.js
```

Claude Code:

```bash
claude mcp add monday \
  --env MONDAY_API_KEY=<token> \
  -- mcp-server-monday
```

Claude Desktop (`claude_desktop_config.json`), or any client that launches stdio servers:

```json
{
  "mcpServers": {
    "monday": {
      "command": "mcp-server-monday",
      "env": {
        "MONDAY_API_KEY": "<token>"
      }
    }
  }
}
```

From a source checkout, use `"command": "node"` with `"args": ["/path/to/mcp-server-monday/dist/transports/stdio.js"]` instead.

### Docker and HTTP

Images are published to `ghcr.io/borgels/mcp-server-monday`: `latest` and the commit SHA from `main`, and `vX.Y.Z` for release tags. The container serves streamable HTTP at `/mcp` on port 3000, plus an unauthenticated `GET /healthz`.

```bash
TOKEN=$(openssl rand -hex 32); echo "$TOKEN"
docker run -d --name monday-mcp -p 127.0.0.1:3000:3000 \
  -e MONDAY_API_KEY=<token> \
  -e MCP_HTTP_TOKEN="$TOKEN" \
  ghcr.io/borgels/mcp-server-monday:latest

claude mcp add --transport http monday http://127.0.0.1:3000/mcp \
  --header "Authorization: Bearer $TOKEN"
```

To keep an audit log in the container, mount a writable directory and point `MONDAY_AUDIT_LOG` into it (e.g. `-v monday-audit:/audit -e MONDAY_AUDIT_LOG=/audit/audit.jsonl`); the image runs as the `node` user and `/app` is not writable.

Clients send `Authorization: Bearer <MCP_HTTP_TOKEN>`. The server will not start on a non-loopback address without a token of at least 32 characters. It does not terminate TLS; run it behind a reverse proxy or gateway that does.

## Configuration

Configuration is read from the environment (see `.env.example`). Invalid numbers, booleans, URLs and unknown tool names stop the server at startup. Booleans accept `true`/`false`, `1`/`0`, `yes`/`no` and `on`/`off`.

### Upstream API

| Variable | Default | Description |
|---|---|---|
| `MONDAY_API_KEY` | – | **Required.** API token (sent in the `Authorization` header). |
| `MONDAY_API_VERSION` | `2026-10` | The monday.com API version sent in the `API-Version` header (`YYYY-01`, `-04`, `-07` or `-10`; `2026-07` or later). |
| `MONDAY_BASE_URL` | `https://api.monday.com` | API address; requests go to `/v2` below it. Only `api.monday.com` is accepted unless `MONDAY_ALLOW_CUSTOM_BASE_URL` is set. |
| `MONDAY_ALLOW_CUSTOM_BASE_URL` | `false` | Allow another host (a local mock, say). |
| `MONDAY_TIMEOUT_MS` | `30000` | Timeout per request attempt. |
| `MONDAY_MAX_CONCURRENCY` | `4` | Maximum concurrent upstream requests. |
| `MONDAY_MAX_RESPONSE_BYTES` | `10485760` | Largest response body read (at most 100 MB). |

### Access control

| Variable | Default | Description |
|---|---|---|
| `MONDAY_ENABLE_WRITES` | `false` | Enable the write tools. |
| `MONDAY_DISABLED_TOOLS` | – | Comma-separated tool names to disable, with or without the `monday_` prefix. |
| `MONDAY_AUDIT_LOG` | – | Path of a JSONL audit log: one record per tool call start, finish and error, with ids in clear text, free text hashed, duration, status and the caller passed by an embedding host. Write tools refuse to run if the log cannot be written. |

### HTTP transport

| Variable | Default | Description |
|---|---|---|
| `MCP_HTTP_TOKEN` | – | Bearer token, at least 32 printable ASCII characters (also on loopback). Required unless bound to loopback. |
| `MCP_HTTP_HOST` or `HOST` | `127.0.0.1` (`0.0.0.0` in the image) | Bind address; `MCP_HTTP_HOST` takes precedence. |
| `PORT` | `3000` | Listen port. |
| `MCP_ALLOWED_ORIGINS` | localhost origins | Comma-separated browser origins allowed to call the server. |
| `MCP_ALLOW_ANY_ORIGIN` | `false` | Allow any origin; requires a token. |
| `MCP_ALLOWED_HOSTS` | loopback names on a loopback bind | Comma-separated accepted `Host` header names. |
| `MCP_MAX_BODY_BYTES` | `10485760` | Maximum request body. |
| `MCP_AUTH_FAILURE_LIMIT`, `MCP_AUTH_FAILURE_WINDOW_MS` | `20`, `60000` | Failed-authentication limit per client address; `0` disables it. |
| `MCP_HTTP_ALLOW_UNAUTHENTICATED` | `false` | Permit a non-loopback bind without a token. Only for isolated networks. |

## monday.com limits

monday.com limits how much an account can call its API, also through this server:

- **Calls per day** for personal tokens and apps outside the monday.com marketplace: 200 on the Free plan, 1,000 on Standard, 10,000 on Pro and 25,000 on Enterprise (per account).
- **Complexity**: each query costs points; a token has a budget per minute. Reads that were refused for the budget are tried again after the wait monday.com gives (`retry_in_seconds`); changes are never repeated.
- **Requests per minute** and **concurrent requests** per account, by plan.

A refused call names the limit in our own words (`DAILY_LIMIT_EXCEEDED`, `COMPLEXITY_BUDGET_EXHAUSTED` and the like). Once monday.com has said the daily limit is used up, the client sends nothing more until midnight UTC, when monday.com resets it, and refuses with its own text instead; a batch then stops costing calls row by row. The change tools ask for what they need in as few requests as they can: `set_status`, `assign_item`, and `update_item` without `boardId` read the item, its board's columns and (with a person) the person in one request, then make the change, so they cost two calls. `board_summary` reads up to 2,000 items in pages of 500. The tools across boards (`my_items`, `workload`, `deadlines`, `search_items`, `time_report`) look at up to 10 boards, read one page per board (and per date or timeline column for `deadlines`, per subitem board for `my_items`), and make at most 25 requests per call; when that was not enough to read everything, their answer says `complete: false`.

The server sends API version `2026-10` by default; set `MONDAY_API_VERSION` to use another supported version. Check monday.com's API changelog for changes to authentication in later versions before you move to them.

## Embedding (`./gateway`)

A host application can run the tools in-process instead of over MCP:

```ts
import { createMondayGateway, mondayToolCatalog } from '@borgels/mcp-server-monday/gateway';

const gateway = createMondayGateway({ apiKey: tenant.apiToken });
const result = await gateway.callTool('get_item', { itemId: '1234567890' }, { caller: 'person-1' });
```

- **Explicit credentials.** `apiKey` or `oauth` is required, not both; a missing value throws when the gateway is created. `baseUrl` is optional and defaults to `https://api.monday.com`. A gateway never reads `MONDAY_API_KEY` or `MONDAY_BASE_URL` from the environment, so one tenant cannot silently fall back to the process's credentials. The stdio and HTTP transports still read them from the environment.
- **Several tenants in one process.** Create one gateway per set of credentials. Each instance redacts error text, tool results and audit records with its own key only; no secret is kept in a process-wide registry, and a dropped instance releases its key.
- **Instance policy from the host.** Pass `policy` to `createMondayGateway`: `enableWrites` (default false), `disabledTools` (must name known tools) and `audit`, a function that receives each audit record instead of `MONDAY_AUDIT_LOG` (without it the instance writes no audit; a write tool does not run if the sink throws on its start record). An instance with `policy` reads none of `MONDAY_ENABLE_WRITES`, `MONDAY_DISABLED_TOOLS`, `MONDAY_AUDIT_LOG` or `MONDAY_ALLOW_CUSTOM_BASE_URL`, so tenants in one process can have different settings. Without `policy` the instance uses the environment, like the MCP server. Each call runs in a scope of its own, so a call made from inside another instance's call never inherits its policy, sink or redactor, and every audit record is redacted as a whole with the instance's own key before the sink sees it. The limits (`MONDAY_TIMEOUT_MS`, ...) are still read from the environment and apply to every gateway in the process. Per-user and per-tenant authorization is the host's job.
- **Result format.** A successful `callTool` result has `structuredContent` and one text block: a short summary, a blank line, and the same data as compact JSON, as the MCP specification recommends (many clients read only the text). The JSON is built from the redacted result, so it holds exactly `structuredContent`. An error result has only its text (a batch in which every row failed also keeps its outcome per row in `structuredContent`), and, when the upstream API answered with an HTTP error, `failure: { httpStatus, requestId? }`: the status, and the vendor's request id from a response header (`REQUEST_ID_HEADERS` in `src/errors.ts`) only when it is a hex id of 8 to 64 characters (one run of hex digits, or groups of four or more joined by single hyphens, as in a UUID) and does not hold the shape of a personal number. A host can count failures from it without reading their text. Never the response body, the vendor's error code or message.
- **Answers in a fixed form.** A tool that declares an output form (`outputSchema` in the catalog and on `gateway.tools`, JSON Schema with an object root) returns its data as `structuredContent` in exactly that form: amounts as decimal strings with exactly two decimals and an ISO 4217 currency code (or integers in minor units, named so, also for a currency with 0 or 3 decimals), dates as ISO 8601, a value the vendor did not give as `null`. A host can list the form to its clients and check each answer against it. Over MCP the server checks the answer itself before it sends `structuredContent`; one that does not fit is never refused, it goes on as text only behind a note that the call succeeded, marked as an error for the protocol only (a client with the form refuses a successful answer without `structuredContent`). A tool without a form passes the vendor's data on as before.
- **Act as a person.** A host that has verified the person a call is made for passes `actAs: { email, name? }` in the call context (`src/act-as.ts`). A handler reads it with `currentActAs()` and makes the call's changes as the person's own user in the system, found by that email (a header or a user field, as the vendor documents it). When the person has no single active user there, or the key may not act for others, the handler throws `ActAsRefusedError` and the result is an error with `actAsRefused` (`no_user`, `not_permitted`) and a fixed text: a change is never made as the key's own user instead. A malformed `actAs` refuses the call (`invalid`) before anything is sent. Whether a read also goes as the person is decided per server and written in its README. The server adds the email to no audit record, text or field of its own; data the system returns is passed on as it is. Only an absent `actAs` means no person (`null` is refused). Without `actAs` every call runs as the key's own user. monday.com has no header to act as another user, so with `actAs` a change tool first finds the person's monday.com user by email: it runs only when exactly one active user has that address and that user is a member or an admin, and otherwise refuses with `no_user` before anything is changed. A viewer or a guest counts as no user: a viewer cannot change anything in monday.com, and a guest sees only the boards shared with them, so neither may work through a token that sees more. `edit_update` with a person changes only an update the person wrote. The change itself is made with the token, so monday.com shows it, and an update's author, as the token's user. `"me"` in a people value, and `my_items`, mean the person. Reads are not looked up per person: they see what the token's user sees.
- **Changes in batch.** A batch tool changes many independent rows in one call (`src/batch.ts`): its input is `items`, 1 to 200 rows (`MAX_BATCH_ITEMS`; a tool may set a lower limit for its API, never a higher one; the monday.com tools take 100). Every row is checked before anything is sent (its schema, then the tool's own check, such as two rows for the same record); one bad row and nothing is sent, and the error names the row (`items[3].price`). Where the API has a batch endpoint the rows go through it, split into the vendor's own chunk size; otherwise each row is its own request, at most 4 at a time (`BATCH_CONCURRENCY`). After a 401, 403 or 429 the rows not yet sent are not sent. The answer's `structuredContent` has `total`, `ok`, `failed`, `unknown` and `items`, one outcome per row by its `index`: `ok`, `failed` (certainly not carried out, with the reason: never sent, or its write request itself was refused with a 4xx other than 408) or `unknown` (a timeout, a 3xx, a 408 or a 5xx on the write, or any error from a request after the write: it may have been carried out, so check it before repeating it). A server marks the one request that writes a row with `rowWrite`; an error from any other request leaves the row `unknown`. The person to act as is resolved once, before the rows are sent. A result withheld by the key check says that the rows may have been carried out. The text says first what happened to the rows; it says that the call changed nothing only when every row failed, and only then is the result an error. The catalog marks a batch tool with `batch: { itemsField: 'items', maxItems, itemLogFields }`: `itemLogFields` names the fields of a row a host may log (ids, numbers, amounts; never free text), so a host can write one log line per row before it calls the tool and one outcome per row after it. For the host's permission check a batch is one call to one tool.
- **Tool catalog.** `mondayToolCatalog` is a frozen list of every tool: `name` (without the `monday_` prefix), `title`, `description`, `riskLevel` (`read`, `write` or `destructive`), `enabledByDefault`, `inputSchema` (JSON Schema), `outputSchema` (JSON Schema, only on a tool with a fixed answer form), `batch` (only on a batch tool, see above), `functions` (the business functions it carries out, see below), `broad` (true when a tool can read more than its name says, so a host gives it only to roles that may read everything) and `upstream`, the API requests the tool may make (`access`, `method` and path template). It is generated from the same tool table as the MCP server, so it cannot drift from the registered tools. `mondayGatewayTools` holds the same definitions without `upstream` and `broad`; `gateway.tools` lists those enabled on the instance.
- **Business functions.** Every tool says which business functions it carries out against the vendor's API: `functions` on the tool definition, in the catalog and on `gateway.tools`, with ids from the shared, versioned list in `src/functions.ts` (`supplier.create`, `supplier.bank_details`, `payment.approve`, `payment.execute`, `payment.refund`, `payment.register`, `ledger.post`, `invoice.issue`, `credit_note.issue`, `payroll.change`, `user.create`, `user.assign_role`, `user.grant_admin`). A host uses them to warn about segregation of duties, for example that one person can both create a supplier and pay it. A read tool has `functions: []`. A write tool that carries out none of them also has `[]` (all the monday.com tools do: none of them moves money, changes users or posts to a ledger). A tool that does two names both: one that creates a supplier together with its bank details has `['supplier.create', 'supplier.bank_details']`, and one that sends an invoice and posts it has `['invoice.issue', 'ledger.post']`. An id never changes meaning: a changed function gets a new id and the old one is marked `deprecated`; the list only grows, and each change raises `FUNCTIONS_VERSION`. `mondayServerInfo` says which version of the list the tools are labelled against (`functionsVersion`) and, when it is known, the vendor's API version (`vendorApi`, the monday.com API version the server sends by default), so a host can see when either changes. The conformance test runs `functionLabelProblems` on the catalog: a tool without `functions`, an unknown or deprecated id, or a function on a read tool fails it.

### Boards with the shared key and a person

With an API key and a person (`actAs`), the key still sees every board its own user sees. So every board a call reaches is checked first (`src/monday/board-guard.ts`): the person may reach a board they are subscribed to, directly or through a team, or a main board in a workspace that is not closed when they are not a guest. A call that names another board, or an item or update on one, is refused before anything is sent, and lists of boards and next pages of items are cut to the boards the person may reach. This costs one request per call (none for a change, whose item context already holds the board). With the person's own access (below) monday.com decides this itself and nothing is checked here.

### A person's own access (OAuth)

Instead of `apiKey`, a host can give each gateway one person's own access through an app it registered at monday.com (OAuth 2.1 with PKCE, `src/monday/oauth.ts`). Every call then runs as the person: monday.com shows the person as the author of each change and update, the person sees only their own boards, and `"me"` and `my_items` mean the token's user. A host's `actAs` is still checked (a malformed one refuses the call), but not looked up. The API key way stays for a host that has no app, or as a fallback.

```ts
import { createMondayGateway, exchangeMondayCode, mondayAuthorizeUrl } from '@borgels/mcp-server-monday/gateway';

// 1. Send the person to monday.com (the host keeps state and the PKCE verifier).
const url = mondayAuthorizeUrl({ clientId, redirectUri, state, codeChallenge });
// 2. On the redirect address: the code for the first tokens. Keep refreshToken.
const { refreshToken } = await exchangeMondayCode({ clientId, clientSecret, code, redirectUri, codeVerifier });
// 3. Per call: a gateway with the person's access.
const gateway = createMondayGateway({
  oauth: { clientId, clientSecret, refreshToken, onRefreshToken: token => save(token) },
  policy: { enableWrites: true },
});
```

- The scopes asked for are `MONDAY_OAUTH_SCOPES`: `me:read users:read teams:read workspaces:read boards:read boards:write updates:read updates:write notifications:write`, what the tools need and nothing that changes users, teams, workspaces, automations or webhooks. Register the app with the same scopes.
- The access token is renewed at `https://auth.monday.com/oauth_ms/oauth/token` when there is none yet or less than five minutes are left, and sent as `Authorization: Bearer` only to `api.monday.com`. monday.com issues a new refresh token on every renewal and the old one stops working, so the new one goes to `onRefreshToken` before anything else is sent; without it, or when it fails, the instance sends nothing more.
- When monday.com refuses the refresh token (HTTP 400 or 401: the app was removed, or the access ran out), the result is an error with `failure.httpStatus` and a text saying the person must connect again; monday.com's own text is never shown. The client secret, the refresh token and each access token are redacted from every result, error and audit record.
- `state` must be an unguessable value of 16 to 512 printable characters, new for each sign-in; an empty or short one is refused.
- One token source per person in the process: gateways made with the same app and refresh token (the one before or after a renewal) share the access token and its single renewal, so calls at the same time never renew twice and lose the connection. A host with more than one process can also keep the access token: pass `onAccessToken(token, expiresAt)` and give it back as `oauth.accessToken`; it is used while more than five minutes are left.
- Calls through an app outside the monday.com marketplace count against the same daily limit of the account as a personal token (see [monday.com limits](#mondaycom-limits)).

## Threat model

What this server guarantees about the API key, and what it does not. It is
the yardstick for every change that touches errors, results or audit.

**Scope.** Guarantees (a), (b) and (c) apply to the embeddable gateway
(`./gateway`), the surface a multi-tenant host uses. The standalone MCP
server, configured from the environment for one key, keeps best-effort
redaction: its errors and audit records are redacted with its key, but it is
not held to these guarantees.

**Guaranteed:**

- **(a) The key never reaches anything persisted or shared:** audit sinks and
  the audit log file, logs, error texts, export hooks or files. Errors are
  our own texts; audit records and everything a gateway instance returns are
  redacted with the instance's own key before they leave it.
- **(b) No vendor-controlled free text in errors.** An error carries our own
  fixed text, the HTTP status, numbers we parse (Retry-After), and codes from
  a fixed list we wrote down; never a response body, a vendor message or
  code, a redirect's `Location`, a type or field name from the vendor, or
  the message of an error thrown while reading a response. A failure kept
  inside an otherwise returned result is the status or a fixed text as well.
  Errors never quote the key, the configured address or a refused configuration value (a timeout names its limit in milliseconds).
- **(c) Results go only to the tenant whose key it is.** One gateway
  instance per tenant; every call runs in a scope of its own; nothing about a
  tenant is kept in process-wide state. The MCP server serves one key.

**Not guaranteed (residual risk):** a vendor that deliberately echoes the
customer's own key back in data. Results are redacted on a best-effort
basis: the exact key and its URL- and JSON-encoded forms, in strings, object
keys and the string form of numbers and booleans, are replaced by
`"‹redacted›"` before anything is serialised. Only the whole key is matched
in a result or an error text: the system's data is passed on as it came, and
a text that only shares some characters with the key is ordinary data. A key
that comes back otherwise transformed (cut short, split into pieces,
reversed, re-encoded, hashed) is not recognised. Such data reaches only the
tenant whose key it is, which already holds the key. **What leaves a gateway does not hold the key.** This is checked at
the sink, not inferred from our texts: every output is checked in its final
form, and one that fails the check is replaced by a fixed fallback. A tool
result as a whole (outer fields such as `isError` included) must not hold
the whole key in any of its forms; the tool list, audit records, stderr
lines and construction errors must not hold a piece of 6 characters of the
key (or of one of its encoded forms). Pieces are looked for only there,
never in what goes back to the caller (`SecretRedactor.forRecords`), and a
value derived from a secret and something public (base64 of `id:secret`,
say) is added with `addDerived`, so it is only ever matched whole. A result becomes a fixed
"withheld" error, an audit record or line becomes a fixed one, and a
construction error becomes the fixed refusal. Every error a gateway throws is a fresh error in final form: no `cause`, a `stack` of only `name: message` (no frames, paths or function names), and name, message and stack masked against the secret. The fallbacks are a small,
closed set (`src/fallbacks.ts`), and a key that shares a piece with any of
them, or with the tool list, is refused when the gateway is created.

**Key admission.** Every key is a secret the vendor issues. A gateway
accepts only printable ASCII (0x21-0x7E) of at least 16 characters, checked
before anything is built from the key. As a cheap first filter it also
refuses a key that shares a piece of 6 characters with a string literal in
`src/` (`src/fixed-corpus.generated.ts`, kept up to date by a test). The
refusal is a fixed text that never repeats the key. The standalone MCP server applies the same redaction to errors
and audit records on a best-effort basis; its successful results are passed
on as the API returned them.

## Security model

- **One shared identity.** Every caller acts with the rights of the configured API key. Give it the least rights that work and rotate it regularly.
- **Per-user authorization belongs in front of the server.** The server checks a single bearer token and does not know the end user. For multi-user use, run it behind an identity-aware gateway that decides which users may call which tools, holds the bearer token, and is the only network path to the server. Hosts can also embed the tools through the `./gateway` module export and pass the caller identity into the audit log.
- **Tool access is not data access.** A gateway controls who may call which tool; every permitted caller still sees everything the API key can see. To separate data, run several instances with different keys.
- **Writes are off by default.** Tools that change or delete are annotated as destructive so clients can ask for confirmation; tools that only add something are not. Read-only tools get a client that refuses GraphQL mutations, and every document the server sends is fixed in `src/monday/documents.ts`: input goes in as variables, never into the query text. When `MONDAY_AUDIT_LOG` is set, a write tool does not run unless its start record is written; without it there is no audit record.
- **No answers are kept.** What the API answers is passed on to the caller and never stored or cached, not even briefly in memory: every call asks the API again. Rate limits are handled by retrying within a budget, not by reusing an earlier answer. The conformance test (`test/conformance.test.ts`) flags a cache in `src/`.
- **Upstream content is untrusted input.** Data returned by the API may be written by anyone with access to it. Tool results label it as data; clients that combine this server with other tools should treat it accordingly.
- **The API key stays on the API origin.** Redirects are never followed, the base URL must use `https` and be `api.monday.com` unless allowed otherwise, and error messages and audit records are redacted (by each instance, with that instance's key) and size-capped. See the threat model above for what is and is not guaranteed.
- **The HTTP transport fails closed.** It refuses to start on a non-loopback address or with any origin allowed unless a token is set, compares tokens in constant time, throttles failed authentication per client address, checks `Origin` and `Host` (DNS rebinding), and caps request bodies.

Report vulnerabilities as described in [SECURITY.md](SECURITY.md).

## Development

```bash
npm run dev          # stdio transport
npm run dev:http     # HTTP transport on 127.0.0.1:3000
npm run typecheck
npm test
npm run build
```

`test/conformance.test.ts` checks the baseline shared by all servers built from this template: license, Node versions, strict type checking, CI steps and pinned actions, Dependabot, README sections, changelog, no answer cache, and a title, risk level and input schema for every tool in the catalog. It is the same file in every server; change it in the template, never in a server.

Project layout:

| Path | Contents |
|---|---|
| `src/tools/monday.ts` | Shared tool table (MCP and gateway), policy and audit wrapper. |
| `src/monday/` | Upstream client, API calls, policy, audit, tool annotations. |
| `src/transports/` | stdio and HTTP entry points; HTTP auth, origin and host checks. |
| `src/gateway.ts` | Embeddable entry point (`./gateway` export). |
| `src/config-env.ts` | Validated environment readers. |

## Releasing

1. Bump the version in `package.json`, `server.json` (`version`) and `src/version.ts`; tests and CI check that they agree. Update `CHANGELOG.md`. Merge.
2. Tag the merged commit and push the tag: `git tag vX.Y.Z && git push origin vX.Y.Z`. Every version gets its tag, also one that is only used embedded, so each published or vendored package can be traced to its commit.
3. `release.yml` tests and packs the tarball and attaches it to a GitHub release for the tag; `publish.yml` pushes the `vX.Y.Z` image. Publishing to npm and the MCP Registry is off until the package is on npm; the header of `.github/workflows/release.yml` says how to turn it on.

## License

The code is source-available under the [Functional Source License, Version 1.1, ALv2 Future License](LICENSE) (FSL-1.1-ALv2).

In plain words:

- **Allowed:** reading the code, running it, changing it, using it inside your own organisation (also commercially), using it for non-commercial education and research, and contributing changes back.
- **Not allowed:** making it, or something built from it, available to others as a commercial product or service that competes with it, for example a hosted service with the same functionality.
- **Becomes Apache-2.0:** each version is also licensed under the Apache License 2.0 from two years after it is released.

The terms in [LICENSE](LICENSE) are what apply; this summary does not replace them.
