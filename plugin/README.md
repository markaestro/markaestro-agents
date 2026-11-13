# Markaestro plugin for Claude Code

Bundles the `markaestro` skill and the hosted MCP server.

```bash
claude plugin marketplace add markaestro/markaestro-agents
claude plugin install markaestro@markaestro
```

That is the whole setup. The first Markaestro tool call opens your browser:
sign in, pick the workspace and brand the agent may act on, click Allow. To
sign in again later, or switch brands, run `/mcp` and choose `markaestro`.

The MCP server entry points at `https://markaestro.com/api/public/v1/mcp`
with no credentials, so Claude Code uses OAuth. The URL is fixed rather than
read from an environment variable, so every host that loads the plugin
reaches the same server. For headless use with a static key, or to point at
a local build, register the server yourself instead:

```bash
claude mcp add --transport http markaestro https://markaestro.com/api/public/v1/mcp \
  --header "Authorization: Bearer mk_live_..."
```

## Example prompts

- "What did we post on Instagram last month, and which three posts got the
  most engagement?"
- "Draft a LinkedIn post announcing our new cold brew and schedule it for
  Tuesday at 9am New York time. Don't publish anything else."
- "When does our audience respond best? Put next week's three drafts in
  those slots."

## Other clients

The plugin is Claude Code specific, but the server is not. Cursor, ChatGPT,
Grok, Grok Bot, OpenClaw, Hermes, and any other MCP client connect to the
same `https://markaestro.com/api/public/v1/mcp` with their own config; each
one has a tab with exact steps at
https://markaestro.com/developers/agents (add `?client=cursor`, `chatgpt`,
`grok`, `grok-bot`, `openclaw`, or `hermes` to open it directly). The skill
in this repository is client-agnostic and can be installed from ClawHub or
by URL where the client supports Agent Skills.


### Post approvals (0.5.0)

Use `get_post_approval` to read the current review state and `updatedAt`.
`submit_post_for_approval` submits a saved draft; `approve_post` and
`request_post_changes` review that exact version. Review actions need the explicit
`posts.approve` scope and current reviewer authority. Existing OAuth defaults do
not gain this scope automatically. Call review tools only on explicit user
instruction, never to bypass a required review.

Owner, Admin and Manager / Publisher authors publish directly. Content Creator
posts require approval when enabled by the workspace owner. Client reviewers see
submitted content only. Editing captions, media, destinations, or platform
settings invalidates the approval. Existing tools and v1 requests are unchanged.
