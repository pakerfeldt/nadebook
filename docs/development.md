# How Nadebook works

## Commands

You need Node.js 24 or newer and a current Rust. Run `npm install` once.

| Command | What it does |
|---|---|
| `npm run dev` | Site and API on port 5280, also on the local network. |
| `npm test` | The tests. |
| `npm run build` | Checks types, builds the site into `dist/` and the app into `dist-app/`. |
| `npm run build:server` | Builds the server: one file, `server/target/release/nadebook`. |
| `npm run build:app` | Builds only the app. |
| `npm start` | Runs the built site without Docker, on port 8080 or `PORT`. [settings.md](settings.md) has the other settings. |
| `npm run user -- <command>` | `add <name> [admin\|publisher\|contributor]`, `list`, `role <name> <role>`, `link <name>`, `remove <name>`. In Docker: `nadebook user ...`. |
| `npm run name -- <name>` | Sets the site's name (`--clear` removes it). |

Without Docker, data goes in `content/` and `data/`, unless `NADEBOOK_DATA` is set. `NADEBOOK_APP_DIR` is the folder with the app's build (`dist-app/`).

## Layout

| Path | What |
|---|---|
| `src/` | The site (TypeScript, no framework). |
| `server/` | The server (Rust). `npm run dev` builds it and runs it next to the site. |
| `test/` | Tests that start the real server and talk to it like the site and the app do. |
| `tools/capture/nadebook.ps1` | The Windows app. It lives in `%LOCALAPPDATA%\Nadebook`. |
| `tools/capture/recorder.cs` | The app's video recorder. |
| `tools/capture/cfg/` | The CS2 scripts it installs. |
| `tools/capture/spawns.json` | The competitive spawns, made from CS2's files by `tools/import_spawns.py`. |
| `tools/build-app.mjs` | Packs the app into the zip that people download. |
| `public/maps/`, `src/maps.json` | Radars, covers and coordinates, made from CS2's files by `tools/import_maps.py`. |
| `content/lineups/<map>/<id>/` | One lineup: `lineup.json` and its pictures and video (`/data/lineups` in Docker). |
| `content/executes/<map>/<id>.json` | One execute: its lineups in order, and who throws them (`/data/executes` in Docker). |

## Lineups

In `lineup.json`, `from` and `to` are world coordinates as `getpos` prints them. `"approx": true` marks positions placed by hand. `setpos` goes to the spot, and `throwCmd` repeats the exact throw with `sv_cheats 1`.

`throw` is `regular`, `crouch`, `walk`, `run`, `jump`, `crouchjump`, `walkjump` or `runjump`. `click` is `left`, `right` or `both`.

A lineup needs an aim picture; the server refuses one without it. Pictures are stored as WebP, with settings that keep the colour of thin lines such as the crosshair.

What someone edits on the site is kept when the app sends the same lineup again. Deleted lineups go to `content/.trash/` (`/data/trash` in Docker) and are removed after 30 days. The site checks for changes every two seconds.

## Accounts

Everything is in `users.json`. Passwords are stored as salted scrypt hashes; app keys, sign-up links and sessions as salted SHA-256 hashes. Sessions last 30 days, sign-up links 7. Wrong passwords are limited per address and per name, and a browser you've signed in from before has its own limit, so others can't lock you out of it. Changing your password signs you out everywhere else. A reset link also deletes your app keys.

An app key only works for what the app needs (`/api/capture/*` and `/api/app*`), and the session cookie for everything else. Requests that change something are refused when the browser says they come from another site.

Users can change their name once in 30 days (freely on their first day, and admins can rename anyone at any time), so everything else points to their id: `authorId` in a lineup, `user` in a session. An invitation is not a user yet: it has a role, a link and a note for admins, and whoever accepts it chooses a name. Older data is brought up to date when the server starts.

Without signing in, visitors of a public server don't see who made a lineup. A new user who gets the name of a removed one doesn't get their lineups.

Admins can change every lineup, publishers their own and waiting suggestions, and contributors their own until it is approved. Admins and publishers can delete every lineup, and make, change and delete executes.

When a contributor changes an approved lineup from the game, it goes back to review. Approving only works for the version the reviewer saw. A contributor can have 100 suggestions waiting, and 1 GB.

**Steam** (`server/src/steam.rs`) uses OpenID 2.0. The answer comes back through the visitor's browser, so the server checks every part of it and then asks Steam to confirm it. It only counts once, within 10 minutes, in the browser that started. To try it without Steam, `NADEBOOK_STEAM_TEST` points to a stand-in on `http://127.0.0.1`, as in `test/steam.test.mjs`.

## The Windows app

**Connection.** The app connects to the server, never the other way around (`/api/capture/*`, `server/src/capture.rs`). Finished lineups wait in the outbox, `ready\`, until the server has taken them.

**Files on the PC.** Pictures and videos are deleted once they are uploaded. Lineups that the server refused stay in `failed\` for 30 days. The outbox is never cleaned.

**Starting CS2.** The **Start CS2** button starts it through Steam with `-condebug`. If CS2 was started without it, the app asks the player to start it from the app.

**Reading CS2.** The scripts bind keys to `getpos` and made-up commands such as `csn_aim`. With `-condebug`, CS2 writes `Unknown command: csn_aim` to `console.log`, and that line is the marker. `echo` isn't logged, and CS2's own screenshot commands do nothing, so the app takes the screenshots. It sends them as PNG, because JPEG takes the colour out of thin lines; only those over 7 MB go as JPEG. `log on` and `sv_logecho 1` add lines such as `threw smokegrenade [x y z]`.

**Throw style.** The `sv_throw_...` line has the grenade's position and speed as it leaves the hand. `Get-ThrowStyle` works out the style and mouse button from it.

**Spawns.** The buttons copy a `setpos_exact` command for the player to paste. The app never sends anything to CS2.

**Installing the scripts.** The app finds CS2 through Steam or the running game, or asks. It copies `tools/capture/cfg/*.cfg` and adds `exec nade_capture` to `autoexec.cfg`, only when the player clicks. It compares the files with `manifest.json` (what it ships) and `installed.json` (what it last wrote): an older file shows **Update**, and one the player changed shows **Re-install**, which keeps their version as `<name>.<date>.bak`.

**Clips.** `recorder.cs` films CS2's window with Windows.Graphics.Capture and Media Foundation: 1080p at most (720p with software encoding), 60 frames a second, H.264, no sound. A clip runs from F5 until a second after the throw. When the throw takes longer than 20 seconds, only the last 10 to 20 are kept: another recording starts every 10 seconds, and the oldest is dropped. The app compiles it at startup with the compiler in Windows, so it is limited to C# 5. It tries each graphics card, then software encoding, until one works. A clip is uploaded after its lineup, with `PUT /api/capture/clip/<map>/<id>`. The server takes one H.264 track of at most 35 seconds and 60 MB.

**Air time.** The time between the log lines for the throw and for the grenade going off. The site shows it for smokes. The log only has whole seconds, so the app uses its own clock.

**The player's own settings.** `nade_capture_on` also hides the chat messages with the player's name when they throw (`sv_ignoregrenaderadio`). It runs `host_writeconfig`, and the app copies the crosshair, HUD setting and F5 to F10 keys to `nade_capture_restore.cfg`. `nade_capture_off` loads that file. If CS2 closes with capture on, the app puts the values back in CS2's settings files afterwards. Nothing is saved while the practice look is on already: capture is on, one of F5 to F10 has one of our commands, or the crosshair is a known practice one. The last five copies it replaced are kept in `look.json`, and **Older** in the details goes back to them.

**Practice crosshair.** An admin sets it on the Settings page. The standard one is in both `server/src/crosshair.rs` and `nade_capture_look.cfg`, and a test checks that they match. When it changes, keep the old one in `$crossKnown` in `nadebook.ps1`: that is how the app tells our crosshairs from the player's own. The app gets it from the server and writes `nade_capture_crosshair.cfg`. This file and `nade_capture_restore.cfg` are the only ones it updates in CS2 without a click. The server only sends numbers and on/off values, and the app checks them and writes the commands itself, so this can't run commands in a player's game.

**Updates.** The app's update address is `updates` in its `app.json`, set when it is built. `/api/app` says which version the server needs and that version's update address. If the address is the app's own and the version is newer, the app offers **Update**. It then downloads the zip from its own address, without the app key, and checks that it is the same app and newer. If the server names another address, there is no update: the app says that the site uses a different app, and leaves it to the player.

A server can't put its own code on a PC this way, or an older version of the app. The app only accepts `http://` for addresses on the local network.

## Releasing the app

The version is one whole number in `tools/capture/app.json`. Raise it whenever the app or its scripts change. Publish the app before the server that needs it:

```sh
npm run build:app
gh release create app-v23 dist-app/Nadebook-v23.zip --title "Windows app v23"
```

The tag and the file name must look like this: the app and the site work out the address from the version.

## Working with CS2 on another PC

For developing on one computer and playing on another. Copy `.env.example` to `.env.local` and set the PC there:

- `npm run pc`: installs the app on the PC over SSH, with a tunnel back to the dev server.
- `tools/capture/cs2cmd.sh "<command>"`: types into CS2's console on that PC (`"!key:3F"` presses F5). `snap.sh out.png` takes a picture of the game.
- `npm run cap`: the older way to record lineups by hand (`tools/cap.mjs`).
