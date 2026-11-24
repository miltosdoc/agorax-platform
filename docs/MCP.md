# MCP server — AgoraX as tools for an AI assistant

AgoraX serves a [Model Context Protocol](https://modelcontextprotocol.io)
endpoint at **`/mcp`**. An assistant connected to it (Claude Code, Claude
Desktop, any MCP client) acts as one member of the platform: it creates
communities, opens proposals for deliberation or a vote, posts in the forum
and adds documents, video and audio to a community's library.

It cannot vote. A ballot is cast by the member, in the app.

## Who may use it

`MCP_ACCESS` in the server's environment:

| Value | Meaning |
|---|---|
| `admin` (default) | Platform administrators only (`users.is_admin`). |
| `all` | Every member. |
| `off` | Nobody; `/mcp` answers 404. |

The rule is checked on every request, not only when a token is made. An
account that loses its admin flag, or is banned, loses MCP on its next call.

## Connecting

1. Sign in as an account that may use MCP and open **Σύνδεση βοηθού ΤΝ**
   (`/settings/mcp`, in the account menu).
2. Create a token and give it a name. It is shown once — the server keeps
   only its SHA-256.
3. Give the assistant the endpoint and the token.

Claude Code:

```bash
claude mcp add --transport http agorax https://<your-host>/mcp \
  --header "Authorization: Bearer agx_…"
```

Any client that takes a JSON configuration:

```json
{
  "mcpServers": {
    "agorax": {
      "type": "http",
      "url": "https://<your-host>/mcp",
      "headers": { "Authorization": "Bearer agx_…" }
    }
  }
}
```

The token page links to a setup guide (`/settings/mcp/guide`) with the exact
configuration for Claude Code, Claude Desktop, Cursor, VS Code, Codex CLI,
Gemini CLI, Windsurf, Cline, OpenCode and Hermes. Administrators also find a
link to the token page on their profile.

A member may hold up to 10 tokens and revoke any of them from the same page;
revocation takes effect at once.

The transport is Streamable HTTP, stateless: each `POST /mcp` carries a
JSON-RPC message and is answered with JSON. There is no SSE stream and no
session. Authentication is the bearer token only — OAuth is not implemented,
so clients that can only connect through an OAuth sign-in (the claude.ai
"custom connector" form, for one) cannot use it yet.

## Tools

Everything a tool does is done as the token's owner and is subject to the
same rules as the web app: membership, roles, the community's terms for each
kind of vote, text limits, the consent gate. A refusal comes back with the
platform's own message.

**Communities** — `list_communities`, `get_community`, `create_community`,
`update_community`, `list_community_members`, `join_community`,
`create_community_invite`, `get_community_constitution`.
`create_community` and `update_community` take every community setting
(governance type, join policy, visibility, quorums, majorities, the duration
ranges and on/off switch for each kind of vote, deliberation and jury
settings).

**Proposals** — `list_proposals`, `get_proposal`, `create_proposal`,
`update_proposal`, `submit_proposal`, `advance_proposal`,
`withdraw_proposal`, `delete_proposal`, `structure_statute_text`.
`create_proposal` covers the four kinds — `decision`, `statute`, `election`,
`poll` — on either track (`deliberation` or direct `vote`), with the
question, text, category, ballot options, voting and deliberation durations
and the card picture. It leaves a private draft unless `submit` is true.

**Deliberation** — `add_proposal_option` / `remove_proposal_option` (answers
to a poll, candidates for an election), `add_amendment`, `review_amendment`.

**Forum** — `list_forum_topics`, `get_forum_topic`, `create_forum_topic`,
`reply_to_forum_topic`, `edit_forum_post`, `delete_forum_post`,
`pin_forum_topic`, `link_forum_topic_to_proposal`.

**Library** — `list_library`, `add_library_item`,
`create_library_upload_link`, `update_library_item`, `delete_library_item`.

**Files on a proposal** — `list_proposal_media`, `add_proposal_media`,
`create_proposal_upload_link`.

`whoami` reports the account in use.

### Uploading files

A tool call is JSON, so there are three ways to hand over a file:

- `text` — stored as a `.txt` document.
- `content_base64` — for small files. The request body limit on `/mcp` is
  12 MB, which is about 8 MB of file.
- `source_url` — the server downloads a public `https://` URL. Private and
  loopback addresses are refused, at the DNS lookup the connection itself
  uses.

For a file on the member's own machine, `create_library_upload_link` (or
`create_proposal_upload_link`) returns a single-use URL, valid for 30
minutes, that takes the file in one `PUT`:

```bash
curl -fsS -T assembly.mp4 'https://<your-host>/mcp/upload/<ticket>'
```

Types and sizes are the web form's: documents (`.pdf .doc .docx .odt .txt`,
plus `.apkg` in a library) up to 25 MB; video (`.mp4 .mov`) and audio
(`.mp3 .m4a`) up to 120 MB. If a reverse proxy sits in front of the app, its
own body-size limit applies to `/mcp/upload/` first.

## How it works, and what that means for security

Tools do not touch the database. Each one makes the request the web client
would make — to the app's own API, over loopback — so every rule stays where
it already lives, in the route handlers (`server/mcp/internal.ts`).

That loopback request is recognised by a secret generated when the process
starts. It exists only in memory, is sent only to `127.0.0.1`, and a request
that carries a wrong one is refused outright. A request that carries the
right one runs as the member whose token was just verified.

Boundaries that hold whatever a tool asks for:

- **No ballots.** The internal identity is refused on the vote, blind-sign
  and anonymous-vote routes, on member-removal ballots, and on the panel and
  survey-response routes.
- **No administration, no tokens.** `/api/admin/*` and `/api/mcp/*` are
  refused to it; tokens are created and revoked from a signed-in browser
  session only.
- **A token is not a login.** It is accepted at `/mcp` and nowhere else;
  presenting it to `/api/*` does nothing.
- **Cross-origin browsers are turned away.** `POST /mcp` with an `Origin`
  other than the platform's own is refused.

Loopback requests share one rate-limit bucket (`/api/`, 600 per 15 minutes in
production). That is ample for a handful of administrators; it wants its own
key per member before `MCP_ACCESS=all` is used at scale.

## Deploying

- Apply `migrations/0067_mcp_tokens.sql` (one new table, `mcp_tokens`).
- `MCP_ACCESS` defaults to `admin`; nothing needs setting.
- `APP_PUBLIC_URL`, when set, is the base of the links tools return.
- The app must be able to reach itself at `http://127.0.0.1:$PORT`.

## Code

| File | Role |
|---|---|
| `server/routers/mcp.ts` | `/mcp`, upload links, token endpoints |
| `server/mcp/protocol.ts` | JSON-RPC: `initialize`, `tools/list`, `tools/call` |
| `server/mcp/tools.ts` | The tools — add new ones to `TOOLS` |
| `server/mcp/internal.ts` | Acting as a member over loopback |
| `server/mcp/access.ts` | `MCP_ACCESS`, tokens |
| `server/mcp/uploads.ts` | URL fetch, upload links |
| `client/src/pages/mcp-settings.tsx` | The token page |
| `client/src/pages/mcp-guide.tsx` | Setup guide, one section per assistant |
| `tests/integration/mcp-server.test.ts` | Tests |
