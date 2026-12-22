# forever-status

Posts to a Discord channel when the WoW Forever US **Normal (PvE)** realm goes offline or comes back online.

- Reads Blizzard's own realm-status feed (the one behind the official server status page), region `forever-us`, every 2 minutes.
- Posts only when the status changes. Last known status is kept in Workers KV.
- Posts a one-time "Now watching" message on the first check, which proves the webhook works.
- Posts a warning if it can't read the feed for 3 checks in a row, and again when it recovers.
- Open https://wfserverstatus.crankyape.space in a browser to see what Blizzard reports right now.

Known limit: players report that Blizzard's feed can show a realm as Online during maintenance while logins are still closed.

## Setup (PowerShell)

1. In Discord: Server Settings > Integrations > Webhooks > New Webhook, pick the channel, then Copy Webhook URL.
2. Clone the repo and set it up:

```powershell
cd C:\github
git clone https://github.com/scrowe71/forever-status.git
cd forever-status
npm install
npx wrangler login
npx wrangler kv namespace create STATE
```

3. Copy the `id` that command prints into `wrangler.toml`, replacing `PASTE_YOUR_KV_ID_HERE`.
4. Deploy (this also sets up wfserverstatus.crankyape.space), then add the webhook as a secret (paste it at the prompt, not in any file):

```powershell
npx wrangler deploy
npx wrangler secret put DISCORD_WEBHOOK_URL
```

Within 2 minutes the channel gets "Now watching WoW Forever US Normal (PvE)".

5. Save the KV id back to GitHub so the repo stays in step:

```powershell
git add wrangler.toml
git commit -m "Add KV namespace id"
git push
```

## Testing

- Open https://wfserverstatus.crankyape.space/check to run a check right away instead of waiting for the schedule.
- To make it post the "Now watching" message again, clear its memory, then open /check:

```powershell
npx wrangler kv key delete state --binding STATE --remote
```

## Settings (wrangler.toml)

- `REALM_NAME`: which ruleset to watch, matched to the feed's realm name (default `Normal`).
- `CONFIRM_CHECKS`: set to `2` to wait for two checks in a row before posting.
- Watch logs live with `npx wrangler tail`.
