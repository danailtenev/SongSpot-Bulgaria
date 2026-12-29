# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in **Songspot BG**, please report it privately rather than opening a public issue:

- Use **GitHub Private Vulnerability Reporting** (*Security* tab → *Report a vulnerability*) on this repository.
- Include reproduction steps, affected endpoints/files, and potential impact.

You can expect an acknowledgment as soon as possible and coordinated disclosure once a fix is ready.

## Security & Privacy Model

- **Zero PII Stored:** Anonymous gameplay aggregates (`data/stats.json`) never store IP addresses, cookies, User-Agents, or cross-day identifiers. Daily uniqueness uses an ephemeral in-RAM HMAC-SHA256 salt wiped at midnight (`Europe/Sofia`) and on restart.
- **Private Stats Gate:** `GET /api/stats` returns `404` for any proxied or public internet request (strictly restricted to direct `localhost` or Tailscale `100.64.0.0/10` connections).
- **Audio Proxy Allowlist:** `/api/audio/:id` and `/api/party/:code/audio` only fetch previews from allowlisted HTTPS audio hosts (`.dzcdn.net`, `audio-ssl.itunes.apple.com`, `.mzstatic.com`, `.apple.com`) with strict byte caps (`5 MB`) and concurrency limits.
- **Hardened HTTP & WebSockets:** Strict Content-Security-Policy, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, per-IP sliding-window rate limiting, `64 KB` JSON/frame caps, and same-origin WebSocket `Origin` + RFC 6455 validation.
