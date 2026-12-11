# Discord Soundboard

A Discord bot that joins a voice channel and plays sound clips, with a web page to control it.

- **Web panel**: pick a voice channel, join or leave, click a pad to play a sound, search, see who played what. It updates live in every open browser.
- **Slash commands**: `/join`, `/leave`, `/play <sound>` (with suggestions as you type), `/stop`, `/panel`.
- **Add sounds**: upload audio files from the web panel or put them in `sounds/`. They show up right away, with no restart.
- **Join sound**: optionally configure a sound to play whenever the bot joins a voice channel.
- **Log in with Discord**: only members of your server (optionally only one role) can use the panel. People only see and control voice channels they could join themselves.
- **Leave empty channels**: the bot leaves 30 seconds after it is the only member in its voice channel.

Built with TypeScript, [discord.js](https://discord.js.org) + `@discordjs/voice` (which includes the DAVE end-to-end encryption that Discord has required for voice since March 2026), and [Fastify](https://fastify.dev) for the web server. The frontend is plain HTML/CSS/JS with no build step.

---

## 1. Requirements

- **Node.js 22.12 or newer** (`node --version`)
- Nothing else. FFmpeg comes bundled through the `ffmpeg-static` package.

## 2. Create the Discord application

1. Go to <https://discord.com/developers/applications> and click **New Application**.
2. **Bot** tab: click **Reset Token** and copy the token. You don't need to turn on any of the "Privileged Gateway Intents".
3. **OAuth2** tab:
   - Copy the **Client ID** and the **Client Secret**.
   - Under **Redirects**, add `http://localhost:3000/auth/callback` and save.
4. In Discord, turn on **Developer Mode** (User Settings → Advanced), then right-click your server icon → **Copy Server ID**.

## 3. Configure and run

```sh
npm install
cp .env.example .env     # on Windows: copy .env.example .env
```

Fill in `DISCORD_TOKEN`, `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET` and `GUILD_ID` in `.env`, then:

```sh
npm run dev
```

If the bot isn't in your server yet, the console prints an invite link. Open it and add the bot. The slash commands appear in your server right away.

Open **<http://localhost:3000>**, log in, pick a voice channel, click **Join**, and click a sound. Three example sounds are included in `sounds/examples/`.

> Just want to try it quickly? Set `DISABLE_AUTH=true` to skip the login (and the client secret). Anyone who can open the page can then control the bot, so turn it back off before others can reach it.

## 4. Adding sounds

When `ENABLE_FILE_UPLOAD=true`, upload audio from the bottom of the web panel (up to 25 MB per file), or drop files into `sounds/`. Set it to `false` to disable web uploads; adding files directly to `sounds/` remains available. MP3, WAV, OGG, OPUS, FLAC, M4A, AAC, WebM and MP4 all work.

- **Sub-folders become categories**: `sounds/memes/vine-boom.mp3` shows up as **vine boom** under **Memes**. Only one level of folders is read.
- Underscores and dashes in file names become spaces.
- When a file is added, the bot converts it once to Ogg/Opus (Discord's voice format) and applies peak-safe static loudness adjustment. Converted copies live in `.cache/sounds/`. Because of that, clips start playing almost instantly, with no transcoding at play time.
- Playback volume is set globally by `GLOBAL_VOLUME` (0–100 percent, default 25) and applied to sounds after they are converted. Change it in `.env` and restart the bot; a currently playing sound keeps its current level.
- Pressing a new sound interrupts the one that's playing.

## 5. Running it for real

```sh
npm run build
npm start
```

The bot needs to stay running while it's in a voice channel, so run it on an always-on machine: a small VPS, a home server or a Raspberry Pi. Use something like `pm2` or a systemd service to keep it running and restart it after reboots. Serverless hosting won't work.

**Opening the panel from other devices:** set `PUBLIC_URL` to the address you'll use (for example `http://192.168.1.20:3000`), and add `<PUBLIC_URL>/auth/callback` as a redirect in the Developer Portal. The redirect must match `PUBLIC_URL` exactly.

**Over the internet:** put it behind a reverse proxy with HTTPS (Caddy needs only a few lines of config), set `PUBLIC_URL=https://your.domain`, and set `HOST=127.0.0.1` so only the proxy can reach it. Login cookies switch to `Secure` automatically when `PUBLIC_URL` starts with `https://`.

## 6. Settings (`.env`)

| Setting | What it does |
| --- | --- |
| `DISCORD_TOKEN` | Bot token (Bot tab) |
| `DISCORD_CLIENT_ID` | Application ID (General Information or OAuth2 tab) |
| `DISCORD_CLIENT_SECRET` | OAuth2 client secret, used for the web login |
| `GUILD_ID` | The server the soundboard works in |
| `ALLOWED_ROLE_ID` | Optional: only members with this role can use the panel |
| `PUBLIC_URL` | Address of the panel; `/auth/callback` is added to it for the login redirect |
| `PORT`, `HOST` | Where the web server listens (default `3000`, `0.0.0.0`) |
| `DISABLE_AUTH` | `true` skips the login. Only for testing on your own machine |
| `SOUNDS_DIR`, `CACHE_DIR` | Folders for your clips and their converted copies |
| `ENABLE_FILE_UPLOAD` | `false` disables web-panel uploads (default `true`) |
| `GLOBAL_VOLUME` | Global playback volume, a whole number from 0 to 100 (default `25`) |
| `NORMALIZE_VOLUME` | `false` keeps each clip's original loudness |
| `EMPTY_CHANNEL_TIMEOUT_SECONDS` | Seconds alone before the bot leaves (default `30`; whole number from `1` to `2147483`) |
| `JOIN_SOUND` | Optional sound ID to play on joining; leave blank to disable (for example `memes/airhorn`, without the file extension) |

## 7. How the code is organised

```
src/
  index.ts        Starts everything: sound library, Discord client, web server
  config.ts       Reads .env
  sounds.ts       Scans/watches sounds/, converts clips to Ogg/Opus with FFmpeg
  soundboard.ts   Voice logic: join, leave, play, stop, permission checks, state for the panel
  commands.ts     Slash commands (/join, /play, …)
  web/server.ts   HTTP API (/api/join, /api/play, …) and the live-update WebSocket (/ws)
  web/auth.ts     "Log in with Discord" (OAuth2) and sessions
public/
  index.html, style.css, app.js   The control panel
```

Slash commands and the web panel both call the same `Soundboard` class, so a feature only needs to be added in one place. The web server pushes the full panel state over the WebSocket whenever something changes. The page never polls.

Login sessions are kept in memory, so restarting the bot logs everyone out. Logging back in is one click, because Discord remembers that you approved the app.

## 8. Troubleshooting

- **The bot can't connect to voice / disconnects with code 4017**: the voice library is too old for Discord's required encryption (DAVE). Run `npm update @discordjs/voice`.
- **"Invalid OAuth2 redirect_uri" when logging in**: the redirect in the Developer Portal must exactly equal `PUBLIC_URL` + `/auth/callback`.
- **Slash commands don't show up**: look for `slash commands registered` in the console. If registering failed, re-invite the bot with the link it prints; that link includes the `applications.commands` scope.
- **The bot joins but you hear nothing**: check that it has the **Speak** permission in that channel and isn't server-muted.
- **"You need to be a member of the bot's server"**: check `GUILD_ID`.
- **A file doesn't show up**: the console prints why (usually a file FFmpeg can't read).

## 9. Ideas for next steps

- Let sounds overlap by mixing PCM streams instead of replacing the current one
- Favourites, recently played, or keyboard shortcuts for pads
