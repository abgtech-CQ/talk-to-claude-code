# Contributing

Issues and pull requests are welcome.

## Getting set up

```bash
npm install
npm run build
node scripts/probe.mjs      # discovery + auth-key derivation, sends nothing
```

`probe.mjs` is the fastest way to tell whether this still works against your Claude Code
version. If it lists your live sessions with `keyFile=` resolved, the hard part is working.

## The thing to keep in mind

This talks to an internal, undocumented interface of the Claude Code CLI. There is no
compatibility promise from upstream, so:

- **Fail visibly, never silently.** If the registry shape, the socket path, or the frame format
  changes, say so in the tool result. A wrong answer is worse than an error.
- **Record what you observed, not what you assumed.** The protocol notes in the README cite
  concrete evidence — a field name, a status value, a timing. Keep that standard; it is what
  makes the next breakage diagnosable.
- **Treat client behaviour as a constraint, not a bug.** Much of the design exists because MCP
  clients abort at 60s, cache tool lists, and stop polling when results repeat. Comments explain
  those trade-offs; please keep them current if you change the timing.

## Testing

`npm test` builds and runs the checks that need no live session: `test-asks.mjs`,
`check-relay.mjs`, which drives the real tools against a fake session in a temp directory, and
`check-t3.mjs`, which drives the T3 tools against a fake T3 CLI and a temp state database. The
rest of the interesting behaviour is integration; these scripts drive a real server against real
sessions:

```bash
node scripts/e2e.mjs <session>        # stdio client, send + wait
node scripts/e2e-poll.mjs <session>   # send_message, then get_reply checks
node scripts/e2e-http.mjs             # Streamable HTTP, incl. auth rejection
```

Spawn a throwaway session to test against rather than using one you care about. If you spawn it
from inside another Claude Code session, unset `CLAUDE_CODE_CHILD_SESSION` first — otherwise it
is treated as nested, session persistence is disabled, and it never registers a socket.

## What is in `scripts/`

| Script | Purpose |
|---|---|
| `probe.mjs` | Discovery and auth-key derivation. Sends nothing. Start here when something breaks. |
| `e2e.mjs` | Drives a session over a real stdio MCP client: send, then wait. |
| `e2e-poll.mjs` | `send_message`, then the `get_reply` checks a remote client actually performs. |
| `e2e-http.mjs` | Streamable HTTP, including the auth rejection paths. |
| `test-asks.mjs` | Unit test: detecting a session that stopped to ask a question. |
| `check-relay.mjs` | Against a fake session: `get_reply` returns on the first new step, no chaining wording, and `ask`/`send_message` deliver every send at once, with no refusal or dedup. Run with `npm test`. |
| `check-t3.mjs` | Against a fake T3 CLI and state database: name lookup, reads from the database, the message only on stdin, the two-step worktree confirm, a slow write returning pending without being cut off, read-only refusals and logging. Run with `npm test`. |
| `serve-tailscale.sh` | Server behind Tailscale Funnel: a stable hostname, so a connector survives restarts. |
| `serve-public.sh` | Same, through a Cloudflare quick tunnel — no account needed, but a throwaway URL. |
| `tunnel-openai.sh` | Sets up OpenAI's Secure MCP Tunnel against a stdio server. |

`tunnel-openai.sh` is deliberately not in the README. OpenAI's tunnel is an outbound-only
alternative to exposing a public URL, and it works — but only for clients that can use MCP
connectors in **text** mode, which rules out the voice case this project is built for. It stays
here for anyone wiring this into the OpenAI API or Codex, where that limitation does not apply.

## Style

Match the surrounding code. Comments should explain *why* a non-obvious choice was made, not
restate what the line does.
