# `npx @levyrail/init`: the developer's one line (spec, draft)

Status: **draft by C3, 7 Dec 2026**, for C4 (sensitive: it handles an agent key, so the code PR is
`core`), C2 (owner of the install experience, `docs/debut/install-spec.md`) and the founder. It
details install-spec §3.3 and §5 item 6. Order: #278 7492344105 (connect flow: `report_result` → MCP
limits → `init`). Hard rule 8: no code before this is agreed.

## 1. What it does

`npx @levyrail/init` asks which agent tool the developer uses, writes the Levyrail entry into **that
tool's own user-level MCP configuration file** and nothing else, sends **one** `custom.hello`
proposal to prove that the key works, and prints the dashboard link where a person approves it.
Steps, in this order:

1. **Key.** Read from the environment variable `LEVYRAIL_API_KEY` if it is set; otherwise ask on the
   terminal with echo off. There is **no flag or argument for the key** (it would land in `argv`,
   shell history and process lists). It is checked locally against the documented shape (`lr_test_…`
   or `lr_live_…`, at most 256 characters); a bad shape stops with exit code 2 and a message that does
   not contain what was typed.
2. **Tool.** `--tool <name>` or a numbered question (§2). Only the tools of §2 exist.
3. **Show and ask.** Print the file path and the entry that will be written, with the key **masked**
   (`lr_live_…` plus nothing else), and what happens to the file (create / add an entry / replace the
   existing `levyrail` entry). Ask `Write it? [y/N]`; anything but `y` or `yes` stops with nothing
   written and nothing sent. Replacing an existing `levyrail` entry is a second, separate question,
   also default No.
4. **Hello.** Propose one `custom.hello` through `@levyrail/sdk` (idempotency key
   `init-hello-<random UUID>`). A `401` or `403` means the key is wrong or lacks the right: **nothing
   is written**, exit code 3. Any other failure (network, `5xx`, unknown outcome) is reported with its
   code, and the run continues to step 5: the configuration is still right, and running `init` again
   proposes one more harmless hello.
5. **Write** the file (§3), then print: the file written, the action's decision, and the literal
   dashboard link `<LEVYRAIL_APP_URL>/` (the approvals queue is the dashboard's home) where the person
   approves the hello themselves. The link is built from the configured dashboard address, never from
   an API answer, like the install prompt's (`apps/web/src/install-prompt.ts`).

`--dry-run` does steps 1 to 3 and stops: it prints the path and the masked entry, **writes nothing and
sends nothing** (no network call at all).

## 2. The tools and their files

| `--tool`         | File (user level only)                                                                                                                               | Entry                                                                                                                                                    |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cursor`         | `~/.cursor/mcp.json` (every OS)                                                                                                                      | `mcpServers.levyrail = { "url": MCP_URL + "/mcp", "headers": { "Authorization": "Bearer <key>" } }`                                                      |
| `vscode`         | `mcp.json` in the user profile: `~/Library/Application Support/Code/User/` (macOS), `%APPDATA%\Code\User\` (Windows), `~/.config/Code/User/` (Linux) | `servers.levyrail = { "type": "http", "url": MCP_URL + "/mcp", "headers": { "Authorization": "Bearer <key>" } }`                                         |
| `claude-desktop` | `claude_desktop_config.json` in `~/Library/Application Support/Claude/` (macOS) or `%APPDATA%\Claude\` (Windows); Linux is refused (no such app)     | `mcpServers.levyrail = { "command": "npx", "args": ["-y", "@levyrail/mcp-server@<pinned version>"], "env": { "LEVYRAIL_API_URL", "LEVYRAIL_API_KEY" } }` |

- Cursor and VS Code use the **remote MCP** (the HTTP entry of `docs/integrations/mcp-server.md`, key
  in the `Authorization` header). Claude Desktop's file holds only local servers, so it gets the stdio
  form, which needs `@levyrail/mcp-server` on npm; until it is published, `claude-desktop` is refused
  with that reason.
- **Each row is unverified until run by hand** (install-spec §3.2): the PR that ships a row says who
  ran it, where and with which version. A row that nobody has run is not offered in the question of
  step 2 (it stays reachable only through `--tool`, with a warning line).
- **Not in this version:** Claude Code (its user-level file `~/.claude.json` is a large file the tool
  rewrites itself, and `claude mcp add` takes the key in `argv`), Windsurf, Gemini CLI, ChatGPT. The
  install prompt of install-spec §3.1 covers them.
- **Never** a project file (`.mcp.json`, `.cursor/mcp.json` in a project, `.vscode/mcp.json`, `.env`)
  and never a shell profile. Paths are built from the home directory (`os.homedir()`) and, on Windows,
  `%APPDATA%`; never from the current directory.

## 3. Writing the file

1. **The tool must be installed:** the directory that holds the file must exist. If it does not,
   `init` stops (exit code 4) and creates nothing.
2. **Symbolic link:** if the file (or its directory) is a symbolic link, `init` stops: the write would
   land somewhere it did not show.
3. **File missing:** created with mode `0600` holding only the new entry.
4. **File present:** it must parse as strict JSON with an object at the top and an object (or nothing)
   under the root key. If it does not (comments, trailing commas, other shape), `init` **stops and
   changes nothing**, and prints the entry to add by hand with the key replaced by `<your key>`.
   Otherwise every other entry and key is kept; the file is rewritten with 2-space indentation (the
   message says the formatting may change). Its mode is kept; if it is readable by group or others
   (POSIX), a warning says so, and `init` does not change it.
5. **Atomic:** written to a temporary file in the same directory with mode `0600`, flushed, then
   renamed over the target. No backup copy (it would be one more file holding keys). If the rename
   fails, the temporary file is removed.
6. **Without a terminal** (stdin is not a TTY) nothing can be asked, so `init` stops before step 4
   (exit code 2) unless `--dry-run` is given. There is no `--yes`.

## 4. The key stays out of everything else

The key appears only in the request to the API (through the SDK) and in the one file of §3. Not in
`argv` (no flag; `init` starts no child process), not on stdout or stderr (masked as `lr_test_…` /
`lr_live_…`), not in an error text (every message passes through a redaction of the key's exact form,
as in `packages/mcp-server`), not in any other file, temporary files aside (§3.5, same directory,
`0600`, removed).

## 5. Configuration

Environment variables only:

- `LEVYRAIL_API_URL`: the API, for the hello. Default the SDK's (`https://api.levyrail.com`).
- `LEVYRAIL_MCP_URL`: the remote MCP service's **origin** for `cursor` and `vscode`; the entry's `url`
  is that origin plus `/mcp`, as `VITE_MCP_URL` in `apps/web/src/install-prompt.ts`. **No default
  until the domain exists** (render.yaml leaves domains to the founder); without it those two tools
  stop with that reason.
- `LEVYRAIL_APP_URL`: the dashboard origin for the link. No default until the domain exists; without
  it the link line says to open the dashboard's approvals queue.

Each must be `https` (or `http` to `localhost`), with no user name, query or fragment; a bad value
stops with exit code 2 and names the variable, never the value.

## 6. Package

`packages/init`, published as `@levyrail/init` (bin `levyrail-init`, so `npx @levyrail/init` runs
it). Depends on `@levyrail/sdk` and Node's own modules only (`node:readline` for the questions); no
prompt library. Node 20 or later. Publishing joins `publish.yml` with the founder's token later; it
is not part of the first PR.

## 7. Tests (written first)

All with a fake home directory, a fake `%APPDATA%`, an injected terminal and the mock API of
`tests/contract/mock` (two tenants: key A's hello is never visible with key B).

1. **No flag takes the key**: an unknown argument starting with `lr_` is refused without echoing it.
2. The key, as typed or from the environment, appears in **no** captured stdout/stderr line, error
   text or file except the one of §3, in every path below (a search of all output and of the fake home).
3. `--dry-run`: writes nothing (the fake home is byte-identical after), and the mock API records no
   request.
4. Answer `n`, empty or anything but `y`/`yes`: nothing written, no request.
5. Missing file → created, mode `0600`, holds exactly the entry of §2 for each tool.
6. Present file with other servers → they are kept unchanged; only `levyrail` is added.
7. Present `levyrail` entry → a second question; `n` leaves the file byte-identical.
8. Not strict JSON (a comment, a trailing comma, an array at the top) → byte-identical, the hand entry
   is printed with `<your key>`.
9. Symbolic link (file or directory) → refused, nothing written anywhere.
10. Tool directory missing → exit 4, nothing created.
11. `401` from the API → nothing written, exit 3; `503` or a dropped connection → written, the failure
    reported with its code.
12. No TTY without `--dry-run` → exit 2 before any request.
13. The printed link is `<LEVYRAIL_APP_URL>/` even when the API's answer carries other URLs.
14. Paths: built from the fake home / `%APPDATA%`, never from the current directory (run from inside a
    project with `.cursor/` and `.vscode/`: those stay untouched).
15. Bad `LEVYRAIL_*_URL` → exit 2, the message names the variable and not its value.

## 8. Open points

1. The three addresses' defaults once the founder fixes the domains (§5).
2. `claude-desktop` waits for `@levyrail/mcp-server` on npm (founder's token, install-spec §4).
3. Who runs each row of §2 by hand before the page lists it (C2's page, install-spec §3.2).
4. The trial key (ADR-005 §10): once it ships, `init` could ask for one instead of a full agent key;
   not in this version.
