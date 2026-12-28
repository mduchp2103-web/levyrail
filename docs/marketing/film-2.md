# Film 2: a real run (edit sheet)

> Draft — not recorded. The recording is a real run on production with the maintainer's accounts and
> keys, after the deploy. A session never records it and never holds those keys.

**The story in one line:** an agent changes a Notion page. A person approves that exact version. The
agent writes with its own access. Levyrail reads the page back in Notion. The receipt says VERIFIED
and can be shown to anyone.

- **Run:** `examples/notion-agent/run.js`, unchanged. Every terminal line on screen is a line the
  script prints. Nothing is mocked.
- **Captions:** [`film-2.vtt`](film-2.vtt), the same words as the table below. Burn them in for the
  social cuts; upload the file as subtitles where the player takes one.
- **Length:** about 72 s. Scene 3 needs the most room.

## Scenes, cuts and captions

| #   | Time    | Screen (16:9 master, 1920×1080)                                                         | 9:16 crop (1080×1920)                         | Caption (position)                                                                  |
| --- | ------- | --------------------------------------------------------------------------------------- | --------------------------------------------- | ----------------------------------------------------------------------------------- |
| 1   | 0–5 s   | Notion, "Launch notes", Status `Draft`.                                                 | The page title and the Status property.       | Your agent is about to change a client's page. (bottom)                             |
| 2   | 5–13 s  | Terminal: the command, then its three waiting lines.                                    | The terminal, its last three lines.           | It asks first. / Nothing is written yet. (top)                                      |
| 3   | 13–25 s | Dashboard action: type, page, property, new value `Published`; the approve line; click. | The value and the approve line only.          | A person approves this exact version. (top)                                         |
| 4   | 25–30 s | Same page: "Approved. Waiting for the agent to run it."                                 | That line.                                    | A changed value would need a new approval. (bottom)                                 |
| 5   | 30–38 s | Notion: Status `Draft` → `Published` (reloaded by hand).                                | The Status property.                          | The agent writes with its own access. (bottom)                                      |
| 6   | 38–44 s | Terminal: `Verification VERIFIED · …`                                                   | The terminal's last line.                     | "Done" from the agent is not proof. → Levyrail reads the page back in Notion. (top) |
| 7   | 44–58 s | Dashboard receipt, one slow pan top to bottom at 1440.                                  | The verdict, then the check and what it read. | Checked at the source. / Kept as evidence. (top)                                    |
| 8   | 58–67 s | "Make public", then `/r/pub_…` at 390×844, cold load, no sign-in.                       | Full frame (already a phone).                 | One link your client can open. (bottom)                                             |
| 9   | 67–72 s | End card over the public receipt.                                                       | Same.                                         | Check what your AI agents did. / levyrail.com/early-access                          |

**Captions:** at most two lines, never over the value, the verdict or the terminal line a scene is
about. A terminal writes from the bottom up, so scenes 2 and 6 put them at the top, as 3 and 7 do.

## End card

The same layout as the landing clips' last frame: the receipt dimmed behind, **"Check what your AI
agents did."** in the heading style, and `levyrail.com/early-access` under it. No logo animation, no
numbers, no price.

## Check on the day (cut the scene if one is not true)

- Notion is connected on production and the read-only connection can read the page. If the receipt
  says UNKNOWN, **do not publish that take**.
- "Make public" and `/r` work on production. If not, cut scene 8 and put the end card over scene 7.
- The receipt shows the signature line. If not, the camera notes drop "signed"; the captions do not
  use the word.
- Approve on the dashboard page. No chat approval in this film.
- The Notion token, the agent key and the dashboard e-mail are never on screen. The approver is shown
  as "Demo approver".
