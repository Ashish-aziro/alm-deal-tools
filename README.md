# alm-deal-tools

MCP server (Streamable HTTP) for a dealership deal-assurance demo with fictional data. `POST /mcp` (or `/alm/mcp`), `GET /health`.

A caller proves itself in one of two ways:

- `X-Gmail-Token` and `X-Sheets-Token`: its own short-lived Google access tokens. No server settings needed.
- `Authorization: Bearer <key>` or `X-ALM-Key`: the demo key. The server then uses the Google access in its own environment, and the caller can only
  reach the workbook in `ALM_WORKBOOK_ID` and the "ALM Deals" inbox.

Settings for the demo key, all required, set on the host and never in this repo: `ALM_DEMO_KEY` (24 characters or more),
`ALM_WORKBOOK_ID`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_GMAIL_REFRESH_TOKEN`, `GOOGLE_DRIVE_REFRESH_TOKEN`.
To cut off everyone who has the key, change `ALM_DEMO_KEY`.

Run: `npm ci && npm start`. Test: `npm test`.

To install it next to other MCP servers on one machine, see [INSTALL.md](INSTALL.md).
