# More settings

The most common ones are in the [README](../README.md#settings).

| Variable | What it does |
|---|---|
| `NADEBOOK_PROXY` | `cloudflare`, or `forwarded` for another reverse proxy. Only set it when the site can't be reached around the proxy: sign-in limits then count each visitor. Without it, all visitors through the proxy share one limit, and one of them can block sign-in for everyone. |
| `NADEBOOK_STEAM` | `invited` lets people sign in through Steam, see below. Off by default. |
| `NADEBOOK_APP` | Where people get the Windows app. `github` (default): from this project's releases. `own`: from your server, see below. `off`: the site doesn't offer it. |

## Signing in through Steam

Set `NADEBOOK_STEAM=invited`, and `NADEBOOK_URL` to the site's public address. You don't need to register anything with Steam.

- People still need an invitation from you. They can accept it with Steam instead of choosing a password. Their Steam name is filled in, and they can change it.
- Anyone who already has a password can connect Steam on their account page, and use either.
- The site gets their SteamID, a number, and looks up the name on their public profile. It never sees their Steam password. Admins see a link to the profile.
- If someone loses their Steam account, or you turn this off again, send them a new link from the **Users** page.

## Your own version of the app

The app only updates from the address built into it. To give people your own version, build the image with your site's address and run it with `NADEBOOK_APP=own`:

```sh
docker build -t my-nadebook --build-arg NADEBOOK_APP_SOURCE=https://nades.example.com .
```

- Raise `version` in `tools/capture/app.json` for every change, or the app won't update.
- People who already have another version of the app have to download yours from your site once. Installing it keeps their settings.
- Your server can then run code on the PCs of everyone who updates. Keeping it secure is up to you.

For a fork, put your repository's address in `tools/capture/app.json` instead, and publish the app in its releases (see [development.md](development.md#releasing-the-app)).
