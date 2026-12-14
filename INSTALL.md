# Install alm-deal-tools next to other MCP servers

Adds this server to a Linux machine that already runs MCP servers behind Caddy. It gets its own path and its own key:

`https://<your-host>/alm/mcp` with the header `Authorization: Bearer <ALM_DEMO_KEY>`

The other servers are not touched. You need `sudo`, Docker, git, and outbound HTTPS to `googleapis.com`.

Get these five values from the owner of the demo through a password manager or another private channel, not chat or email:
`ALM_WORKBOOK_ID`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_GMAIL_REFRESH_TOKEN`, `GOOGLE_DRIVE_REFRESH_TOKEN`.
They give access to the demo mailbox and its files, so treat them like a password.

## 1. Get the code and build it

```bash
sudo git clone https://github.com/Ashish-aziro/alm-deal-tools.git /opt/alm-deal-tools
sudo docker build -t alm-deal-tools /opt/alm-deal-tools
```

## 2. Create the settings file

This makes a file only root can read, with a new random key in it:

```bash
sudo install -m 600 /dev/null /etc/alm-deal-tools.env
echo "ALM_DEMO_KEY=$(openssl rand -hex 32)" | sudo tee -a /etc/alm-deal-tools.env > /dev/null
sudo nano /etc/alm-deal-tools.env
```

Add the five values, one per line, as `NAME=value`. Use no quotes and no spaces around `=`, because Docker would take them as part of the value.

Do not reuse the token of the other MCP servers as `ALM_DEMO_KEY`. This key opens a mailbox.

## 3. Start it

Check that port 8788 is free. No output means it is:

```bash
sudo ss -ltn | grep ':8788 '
```

```bash
sudo docker run -d --name alm-deal-tools --restart unless-stopped \
  --env-file /etc/alm-deal-tools.env -p 127.0.0.1:8788:8788 alm-deal-tools
sleep 3; curl -s http://127.0.0.1:8788/health
```

Expected: `{"ok":true}`. The port is only open on the machine itself. Caddy is the way in.

If 8788 is taken, use another port on the left, for example `-p 127.0.0.1:8790:8788`, and use that port in step 4 too.

## 4. Add the path to Caddy

Back up the Caddyfile (usually `/etc/caddy/Caddyfile`), then add this inside the existing block for your host:

```caddy
handle /alm/mcp {
	reverse_proxy 127.0.0.1:8788
}
```

- If that block wraps its rules in `route { ... }`, put these lines first inside it.
- If Caddy itself runs in a container, `127.0.0.1` is the wrong machine for it. Put both containers on one Docker network
  (`sudo docker network connect <caddy-network> alm-deal-tools`) and write `reverse_proxy alm-deal-tools:8788`.

```bash
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl reload caddy
```

With Caddy in a container, run `caddy validate` and `caddy reload --config /etc/caddy/Caddyfile` through `docker exec` instead.

## 5. Check it

Set your host once, and read the key without showing it:

```bash
URL=https://<your-host>/alm/mcp
KEY=$(sudo grep '^ALM_DEMO_KEY=' /etc/alm-deal-tools.env | cut -d= -f2)
BOOK=$(sudo grep '^ALM_WORKBOOK_ID=' /etc/alm-deal-tools.env | cut -d= -f2)
ask() { curl -s "$URL" -H "Authorization: Bearer $1" -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' -d "$2"; echo; }
```

A wrong key must be refused with `The demo key is not valid.`

```bash
ask wrong '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

The right key must list 11 tools:

```bash
ask "$KEY" '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | grep -o '"name":"[a-z_]*"' | wc -l
```

It must also be able to read the workbook. Expected: text that contains `POC-01`. This only reads.

```bash
ask "$KEY" "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\",\"params\":{\"name\":\"read_deal_records\",\"arguments\":{\"workbook_id\":\"$BOOK\",\"tabs\":\"policy\"}}}"
```

Last, check that one of the other MCP servers on the machine still answers as before.

## 6. Hand it over

Send the owner the address, and the key through the same private channel. To show the key:

```bash
sudo grep '^ALM_DEMO_KEY=' /etc/alm-deal-tools.env
```

## If something is wrong

| You see | Meaning |
|---|---|
| `{"error":"Unauthorized"}` | The request reached one of the other servers. The Caddy lines are missing, in the wrong place, or not reloaded. |
| `The demo key is not valid.` with the right key | The container was started with a different key. Restart it as in "Update" below. |
| `Demo-key access is not set up: ...` | The named settings are missing from the settings file. |
| `Google sign-in for the demo mailbox was refused` | A Google value is wrong, has quotes around it, or was revoked. |
| 502 from Caddy | The container is not running or not reachable. See `sudo docker logs alm-deal-tools`. |

## Update

Also needed after a change to the settings file:

```bash
sudo git -C /opt/alm-deal-tools pull
sudo docker build -t alm-deal-tools /opt/alm-deal-tools
sudo docker rm -f alm-deal-tools
```

Then run the `docker run` command from step 3 again. The server keeps no data, so nothing is lost.

## Remove

Delete the three Caddy lines and reload Caddy. Then:

```bash
sudo docker rm -f alm-deal-tools
sudo rm /etc/alm-deal-tools.env
```

The code stays in `/opt/alm-deal-tools` and can be deleted as well.
