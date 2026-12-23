# @markaestro/mcp

A [Model Context Protocol](https://modelcontextprotocol.io) server that lets AI
agents (Claude Code, Claude, Cursor, ChatGPT, Grok, Grok Bot, OpenClaw, Hermes,
and any other MCP client) schedule, publish, and review Markaestro posts
through the public API. Exact connection steps per client are on
https://markaestro.com/developers/agents (`?client=cursor`, `chatgpt`, `grok`,
`grok-bot`, `openclaw`, `hermes`, or `headless` opens that tab).

Every key covers either one brand or every brand in its workspace, chosen
when the key is created or at the sign-in consent. A single-brand key works on
that brand alone. An all-brands key sees every brand: `list_products` returns
them all, and the agent passes `productId` to `create_post`, `create_posts`,
`list_posts`, and `create_evergreen_queue`, and to the analytics tools to
report on one brand instead of the whole workspace.

## Tools

| Tool | What it does |
| --- | --- |
| `list_products` | The brands this key can act on (one, or all in the workspace) and their connected channels |
| `list_destinations` | Publishable destinations of the brand (pages, accounts) with ids |
| `get_brand_profile` | A brand's description, voice, and visual identity (read-only) |
| `list_posts`, `get_post` | Read posts by status, page through with `cursor` |
| `create_post` | Save a draft, or schedule when `scheduledAt` is set |
| `update_post` | Edit a draft or scheduled post: caption, media, one channel's settings, or its time |
| `publish_post` | Queue an immediate publish; returns a job run |
| `mark_post_posted` | Record that a person posted a manual-reminder or TikTok-inbox post |
| `delete_post` | Delete a draft, or cancel a post before it reaches any platform; published posts are refused |
| `bulk_posts` | Reschedule or restatus up to 25 posts |
| `create_posts` | Up to 25 posts in one call, per-item results |
| `upload_media` | Upload from a file path, URL, or data URL; returns the asset id |
| `create_media_upload`, `complete_media_upload` | Get a signed link, send a local file to it (video up to 250 MB), then turn it into an asset. For agents on the hosted server, which cannot read files |
| `list_media`, `get_media` | Uploaded assets, processing state, reference counts |
| `get_analytics` | Brand performance over a window: totals, channels, daily series, top posts, heatmap, insights. Covers posts published through Markaestro and posts published directly on the platform |
| `list_post_analytics` | Every post in the window with its latest metrics and source, sortable by views, reach, engagements, or engagement rate |
| `get_post_analytics_history` | The 1h to 90d metric snapshots of one post, with growth between stages |
| `refresh_analytics` | Pull live metrics from the platforms now (a few calls a minute) |
| `suggest_post_times` | The brand's best posting windows, learned from its own history |
| `get_job_run`, `list_job_runs` | Follow a publish to succeeded or failed |
| `get_channel_rules` | Per-channel media, caption, and delivery-mode rules |
| `get_tiktok_posting_options` | The TikTok creator's live privacy levels and interaction options, needed for a Direct Post |

The Evergreen tools (`preview_`, `create_`, `get_`, `list_`, `update_`,
`activate_`, `pause_`, and `resume_evergreen_queue`, `list_evergreen_runs`,
`get_evergreen_analytics`) manage proven recurring content.

Agents manage social media and nothing else: account settings, billing,
team, API keys, webhooks, and channel connections are not exposed, and no
tool deletes a published post, takes one down from a platform, or archives
an Evergreen queue. Those stay with the user in Markaestro. The same rule
holds at the REST layer for a key issued through the agent sign-in: it
cannot remove a published post, take one down from a platform, or manage
webhooks (`FORBIDDEN_AGENT_CONNECTION`). A key a person mints in Settings
keeps the full REST surface its scopes allow.

Also served: the `markaestro://channel-rules` resource and a `schedule_post`
prompt that walks an agent through a safe scheduling flow.

Posting is draft-first. `create_post` without `scheduledAt` never publishes;
`publish_post` is the only tool that publishes now, and its description tells
the agent to confirm with the user first.

## Two ways to connect

**Hosted (nothing to install, nothing to paste).** Markaestro serves the
same tools over Streamable HTTP at `https://markaestro.com/api/public/v1/mcp`.
Add it with no credentials and the first tool call opens the browser: sign
in, pick the workspace and brand, click Allow. The client receives an API key
bound to that brand and refreshes it on its own.

```bash
claude mcp add --transport http markaestro https://markaestro.com/api/public/v1/mcp
```

This is standard OAuth 2.1 (PKCE, dynamic client registration, discovery at
`/.well-known/oauth-protected-resource` and
`/.well-known/oauth-authorization-server`), so claude.ai, Cursor, and other
MCP clients connect the same way. Connected agents are listed and revoked in
Settings, API.

For headless or CI use, pass a workspace API key as a bearer header instead:

```bash
claude mcp add --transport http markaestro https://markaestro.com/api/public/v1/mcp \
  --header "Authorization: Bearer mk_live_..."
```

```json
{
  "mcpServers": {
    "markaestro": {
      "type": "http",
      "url": "https://markaestro.com/api/public/v1/mcp",
      "headers": { "Authorization": "Bearer mk_live_..." }
    }
  }
}
```

Send `x-markaestro-read-only: 1` as an extra header to get only the reading
tools.

**Local package.** Run the server on your machine over stdio, which also
lets `upload_media` read local files:

## Setup

1. Create an API key in Markaestro under Settings > API Access. Pick the brand,
   the scopes the agent needs (`products.read`, `posts.read`, `posts.write`,
   `media.write`, and `posts.publish` if it may publish), and prefer a **test**
   key while you evaluate.
2. Give the key to the server through `MARKAESTRO_API_KEY`.

### Claude Code

```bash
claude mcp add markaestro -e MARKAESTRO_API_KEY=mk_live_... -- npx -y @markaestro/mcp
```

### Claude Desktop, Cursor, and other JSON configs

```json
{
  "mcpServers": {
    "markaestro": {
      "command": "npx",
      "args": ["-y", "@markaestro/mcp"],
      "env": { "MARKAESTRO_API_KEY": "mk_live_..." }
    }
  }
}
```

### Environment

| Variable | Required | Default |
| --- | --- | --- |
| `MARKAESTRO_API_KEY` | yes | n/a |
| `MARKAESTRO_BASE_URL` | no | `https://markaestro.com` |
| `MARKAESTRO_READ_ONLY` | no | unset; `1` registers only reading tools |

## What the server does for you

- Sends an `Idempotency-Key` on every mutation, minted once per call, so a
  retried request replays instead of double-posting.
- Retries `429` and transient `5xx` responses using the server's `Retry-After`.
- Runs the three-step direct media upload (session, `PUT` to storage,
  finalize) and never sends the API key to the storage URL.
- Returns API failures as tool errors with the stable error `code`, any
  per-channel `issues`, and a hint about what to change.

## Claude Code plugin

The skill and the hosted server ship together as a plugin:

```bash
claude plugin marketplace add markaestro/markaestro-agents
claude plugin install markaestro@markaestro
```

## Deploying

Maintainers: the full release runbook (every surface, the version files, and the exact
commands) is `docs/operations/mcp-release.md` in the Markaestro app repository. Summary:

| Surface | How it ships |
| --- | --- |
| Hosted MCP (`/api/public/v1/mcp`) | Part of the Next.js app; deploys on push to `main` like every route |
| `@markaestro/mcp` on npm | `cd mcp && npm version <x.y.z> && npm publish` (public scoped package; `prepublishOnly` builds). Bump `src/version.ts` with it |
| Plugin and skill | Mirrored to the public repo `markaestro/markaestro-agents` with `node scripts/sync-agents-repo.mjs <clone>`, then pushed there; `claude plugin marketplace add markaestro/markaestro-agents` reads it. The skill alone can be copied to `~/.claude/skills/markaestro` |
| MCP Registry (`com.markaestro/mcp`) | After the npm publish of the same version: `mcp-publisher login http --domain markaestro.com --private-key <hex>` then `mcp-publisher publish` from `mcp/`. The public key is served at `/.well-known/mcp-registry-auth` |
| Glama (`markaestro/markaestro-agents`) | Admin, Dockerfile: build step `npm install -g @markaestro/mcp@<version>`, CMD `markaestro-mcp`; Build, then Create Release |

## Development

```bash
cd mcp
npm install
npm run build
MARKAESTRO_API_KEY=mk_test_... MARKAESTRO_BASE_URL=http://localhost:3000 npm run smoke            # local stdio
MARKAESTRO_API_KEY=mk_test_... MARKAESTRO_BASE_URL=http://localhost:3000 npm run smoke -- --remote # hosted endpoint
```

Unit tests live in `src/__tests__` and run with the repository's `npm test`.
The smoke script starts the built server over stdio, lists tools, reads the
brand, creates a draft, reads it back, and deletes it. Nothing is published.


### Post approvals (0.5.0)

Use `get_post_approval` to read the current review state and `updatedAt`.
`submit_post_for_approval` submits a saved draft; `approve_post` and
`request_post_changes` review that exact version. Review actions need the explicit
`posts.approve` scope and current reviewer authority. Existing OAuth defaults do
not gain this scope automatically. Call review tools only on explicit user
instruction, never to bypass a required review.

Owner, Admin and Manager / Publisher authors publish directly. Content Creator
posts require approval when enabled by the workspace owner. Client reviewers see
submitted content only for brands their owner assigned to them. With staged approvals, the internal decision returns pending and hands the post to an assigned Client. Check the returned status before scheduling or publishing. Editing captions, media, destinations, or platform
settings invalidates the approval. Existing tools and v1 requests are unchanged.
