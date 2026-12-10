# Runbook: the remote MCP service (`levyrail-mcp`), after staging

Status: draft by C2, 7 Dec 2026. For the founder. **Not part of the first staging**: do it after
`docs/runbook/founder-2026-12-07.md` is done and `/ready` of the API answers 200. The install page
("Copy the install prompt", `docs/debut/install-spec.md` §3.1) ships only once this service answers.

## What it is

One more Render service, `levyrail-mcp`, from the same commit as the others. It lets an agent (Claude
Code, Cursor, and the like) use the three tools `propose_action`, `check_budget` and `get_receipt`
over a URL with the agent key in a header, with no install on the person's machine. It holds **no
key, no database login and no secret**: it forwards the key to the API, which checks it. The only
setting is the API's public address.

## Steps (FOUNDER, about 10 minutes)

1. **Create it BY HAND. Do not use the Blueprint (_Manual Sync_ or _New_ → _Blueprint_).** `render.yaml`
   describes **production**: it sets `levyrail-api` to `LEVYRAIL_ENV=production`,
   `LEVYRAIL_SIGNUPS_ENABLED=false` and `LEVYRAIL_FREE_DAILY_ACTIONS=20`. A sync would overwrite the
   staging values you changed by hand, and the API would then refuse to start (production with the
   outbox e-mail provider and `LEVYRAIL_E2E_SECRET`). In Render: _New_ → _Web Service_ → _Git Provider_ → pick `levyrail` (it is
   already listed: Render was given access at E4), then set: _Name_ = `levyrail-mcp` (exactly: Render
   builds the address `levyrail-mcp.onrender.com` from it; if Render shows another `onrender.com`
   address, use that one in step 5), _Branch_ = `main`, _Runtime_ = Docker, _Dockerfile Path_ = `./infra/mcp/Dockerfile`, _Docker
   Build Context Directory_ = `.`, _Region_ = Frankfurt, _Compute Plan_ (Render's current name for _Instance Type_) = Starter (the same as `levyrail-api`), _Health
   Check Path_ = `/healthz`, _Auto-Deploy_ = No. Add one variable, `LEVYRAIL_API_URL`: the public
   address of `levyrail-api`, with `https://`, no path, no trailing slash (on staging:
   `https://levyrail-api.onrender.com`; later the API's own domain). A wrong value stops the service
   at start with a message in its _Logs_ that names the variable and nothing else. (The block
   `levyrail-mcp` in `render.yaml` is the reference for the production service; keep the by-hand one
   equal to it. The form has no field for the shutdown delay of 30 s that block sets: leave the
   default.)
2. **Deploy the same commit as the other services** (the one the release uses): _Manual Deploy_ →
   _Deploy specific commit_.
3. **Check.** Open `https://<address of levyrail-mcp>/healthz`: the page says `ok`. In _Logs_ the line
   `levyrail-mcp-http: listening on …` appears, and no other line per request (it logs none).
4. **Domain.** Add a custom domain to `levyrail-mcp` by hand (for example `mcp.<domain>`), as for the
   API. The install prompt carries this address.
5. **Show it in the dashboard.** In `levyrail-web` → _Environment_ add `VITE_MCP_URL` = the address
   of step 4 (`https://mcp.<domain>`) once its domain is verified, otherwise
   `https://levyrail-mcp.onrender.com`; with `https://` and no path (the dashboard adds `/mcp` itself;
   a value with a path, a query or `http://` is ignored and the "Copy the install prompt" button and
   the _Install_ link stay hidden). Like `VITE_TURNSTILE_SITE_KEY` it is read **at build time**: after
   saving, _Manual Deploy_ → _Deploy specific commit_ on `levyrail-web` (the same commit as the
   others). Check: the dashboard header shows _Install_, and `/install` shows the button. If the
   address changes later (for example the custom domain arrives), repeat this step with the new value.
6. Report on #278: "[Đức] levyrail-mcp /healthz ok, address …, VITE_MCP_URL set".

## What C2 checks after that (not the founder)

A real `custom.hello` through an agent with a key made in the dashboard: proposed, approved by the
person in the dashboard, receipt read. Evidence goes in `docs/progress/`. A key sent to the service
must never appear in its logs: C2 searches the log of the test run for the key.

## If it does not start

Delete nothing. Copy the first line of _Logs_ to #278. The API and the worker do not depend on this
service; stopping it changes nothing for them.
