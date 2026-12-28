<h1>
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="assets/logo-light.svg">
    <img src="assets/logo.svg" alt="Nadebook" height="72">
  </picture>
</h1>

A lineup book for Counter-Strike 2 that you host yourself. Record grenades in the game with a small Windows app, and find them again on the map: where to stand, where to aim and how to throw.

![An open lineup: the throw on the map, and pictures of where to aim, where to stand and the result](docs/nadebook.webp)

- **Recorded while you play:** press a key for the spot, a key for the aim, and throw. The rest is filled in for you: where it lands, throw style, mouse button and how long a smoke takes to bloom.
- **See the throw:** a short video from lining up to letting go, with the crosshair enlarged in the corner.
- **On the map:** every lineup on the radar, filtered by side and grenade.
- **Executes:** put lineups together in order, with who throws what. Each player sees where to aim at a glance.
- **Made for sharing:** invite others, and review what they suggest before it's published.

![The video of a throw, with the crosshair enlarged](docs/clip.webp)

## Record lineups

1. On your Nadebook site, click **Download app**, unzip it and run `Install Nadebook.cmd`.
2. Enter the site's address and an app key from your account page.
3. Click **Install** at the bottom of the app to add its scripts to CS2.
4. Click **Start CS2** in the app. If CS2 is already running, close it first.
5. Start a practice match and type `nade_capture_on` in the console.

![The Nadebook app after recording a jump throw](docs/app.png)

| Key | What it does |
|---|---|
| F5 | Stand on the spot and look at something that shows where it is. Also starts the video. |
| F6 | Aim at the exact point. |
| Throw | Saves the lineup when the grenade lands. |
| F7 | Look at where it landed. |
| F8 | Correct the throw style. |
| F9 | Cancel. |
| F10 | Throw the last grenade again. |

Only F6 and the throw are required. After F5, F6 and F7, stand still for half a second while the picture is taken. Without F5 there is no video. After the grenade lands you have 20 seconds for F7, then the app is ready for the next lineup.

To start from a spawn, click its number at the bottom of the app and paste in the CS2 console. The numbers go from left to right on the radar.

Type `nade_capture_off` when you're done.

Video needs Windows 10 version 1903 or newer. If your PC can't record, you still get the pictures.

### What the app does on your PC

It changes:

- CS2's `cfg` folder: adds its scripts, and the line `exec nade_capture` in `autoexec.cfg`, so CS2 knows `nade_capture_on` and `nade_capture_off`.
- While capture is on: your crosshair, the F5 to F10 keys, the player avatars, and the chat messages with your name when you throw. `nade_capture_off` puts them back.

It reads:

- CS2's console log.
- Your crosshair and key settings in CS2, so it can put them back.
- CS2's window: a picture at F5, F6 and F7, and a video without sound from F5 until a second after the throw.

It never reads or changes the game's memory.

The app updates itself from this project's releases on GitHub, when you click **Update**. The site you connect it to can't change that. A site can offer its own version of the app instead: only install that if you trust the people who run the site.

## Run it

Nadebook is small: a download of about 9 MB that uses a few MB of memory. It runs on Intel and AMD computers and on 64-bit ARM, such as a Raspberry Pi.

You need [Docker](https://docs.docker.com/get-docker/). Change `yourname`:

```sh
docker run -d --name nadebook -p 8080:8080 -v nadebook-data:/data \
  -e NADEBOOK_URL=http://localhost:8080 -e NADEBOOK_ADMIN=yourname \
  pakerfeldt/nadebook
docker logs nadebook
```

The log shows your sign-up link. Open it and choose a password. Invite everyone else on the site's **Users** page.

Prefer Docker Compose? Start from [docker-compose.example.yml](docker-compose.example.yml). Use HTTPS (a reverse proxy or a Cloudflare tunnel) if the site can be reached from the internet.

### Settings

| Variable | What it does |
|---|---|
| `NADEBOOK_ADMIN` | The first admin's name. Their sign-up link is printed in the log. |
| `NADEBOOK_URL` | The site's address, used in sign-up links. |
| `NADEBOOK_ACCESS` | `protected` (default): only signed-in users see anything. `public`: anyone can see published lineups. |
| `NADEBOOK_NAME` | Adds a name to the title: "Nadebook - name". |

Behind a reverse proxy or a Cloudflare tunnel? See [more settings](docs/settings.md).

Everything is stored in `/data`. Back up that folder. A lineup with a video takes about 15 MB, so 100 of them take about 1.5 GB. Deleted lineups stay in `/data/trash` for 30 days.

### Roles

| Role | Can do |
|---|---|
| Admin | Everything, including users and settings. |
| Publisher | Publishes lineups directly, reviews suggestions, makes executes, and can delete any lineup. |
| Contributor | Suggests lineups. An admin or publisher approves them. |

Forgotten password? An admin makes a new link on the **Users** page, or with `docker exec nadebook nadebook user link <name>`.

## Develop

You need [Rust](https://rustup.rs) for the server and [Node.js](https://nodejs.org) for the site.

```sh
npm install
npm run dev      # http://localhost:5280
npm test
```

How it all works: [docs/development.md](docs/development.md).

## License

[MIT](LICENSE). The map images in `public/maps/` are made from Counter-Strike 2's own files: they belong to Valve and aren't covered by it.

Not affiliated with Valve. Counter-Strike is a trademark of Valve Corporation.
