# alm-deal-tools

MCP server (Streamable HTTP) for a dealership deal-assurance demo with fictional data. `POST /mcp`, `GET /health`.

Stateless and secret-free: each call brings its own short-lived Google access tokens in `X-Gmail-Token` and `X-Sheets-Token`.
No environment variables are needed. Run: `npm ci && npm start`. Test: `npm test`.
