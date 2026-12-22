<p align="center">
  <img src="screenshots/cineplague-banner.webp" alt="Cineplague — a fork of Cinephage. Your whole media stack, one self-hosted app, with extras." width="100%">
</p>

<p align="center">
  <a href="https://github.com/Cinephage/Cinephage"><img src="https://img.shields.io/badge/fork%20of-Cinephage-ef4444?style=flat-square&labelColor=334155" alt="Fork of Cinephage"></a>&nbsp;
  <a href="https://github.com/p3pp01/Cineplague/commits/main"><img src="https://img.shields.io/github/last-commit/p3pp01/Cineplague/main?style=flat-square&labelColor=334155&color=ef4444" alt="Last commit"></a>&nbsp;
  <a href="https://github.com/p3pp01/Cineplague/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-GPL--3.0-ef4444?style=flat-square&labelColor=334155" alt="GPL-3.0 license"></a>
</p>

<p align="center">
  <a href="#what-cineplague-adds">What it adds</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#features">Features</a> ·
  <a href="#screenshots">Screenshots</a> ·
  <a href="#reporting-problems">Reporting problems</a> ·
  <a href="#contributing">Contributing</a>
</p>

**Cineplague** is a fork of [Cinephage](https://github.com/Cinephage/Cinephage) that anyone can use. It is Cinephage with my own changes on top: a persistent search queue, AI subtitle translation, more subtitle providers, better anime and audio-language handling, safer imports and an Italian interface. Everything Cinephage does, Cineplague does too.

It is an independent fork. The Cinephage project does not maintain or endorse it, so please report problems with Cineplague [here](#reporting-problems), not to Cinephage.

## What Cineplague adds

Cineplague started from Cinephage's `dev` branch, as of 15 December 2026. Upstream changes are brought in by hand, so Cineplague can be behind Cinephage for a while.

### Search

- **A persistent search queue.** Searches started when you add a title, plus re-searches, wait in a queue you can see, and they survive restarts. After an indexer outage a search is retried after 15 minutes, 1 hour, 3 hours and 6 hours.
- **You are told when automatic search stops working**, instead of finding out weeks later.
- An indexer outage is recorded as an error, not as "no results". Rate limits get a short pause, while outages keep their cooldown.
- Two users can no longer request the same title at the same moment and get it twice.
- Automatic TV searches skip, for 12 hours, a title a tracker just had nothing for, so rate-limited trackers keep up. Interactive searches never skip.

### Subtitles

- **AI subtitle translation**: subtitles in a language you have, translated into the one you want, with OpenAI (or any OpenAI-compatible server), Anthropic or Google models. Translations run in a queue with a character sheet to keep names consistent. A scheduled task can translate missing subtitles, and **Activity → Translations** follows jobs live. A translation can start from a subtitle track inside the video, and subtitles made with AI can be translated again from another source, replacing the AI one. **Compare models** translates a few library titles with several models, has a judge model score them blind (against a human subtitle when there is one), and shows quality, cost and time per title side by side.
- Translation details: a sidecar source is synced to its video first, notes for the hearing impaired are removed unless the subtitle you want is HI, and batches the translator flags are reviewed by a stronger model. Movie and series pages show each translation's progress, and a notification tells you when one finishes.
- **New providers**: SubSource (it also reads RAR archives) and AnimeTosho for anime, which uses the release's own subtitle tracks.
- OpenSubtitles results leave out AI and machine translations, and the provider pauses until its download quota resets.
- Gestdown now points at its new name, Subvault. Podnapisi falls back to its other mirror when one fails. The retired OpenSubtitles.org provider is removed.
- Season subtitle coverage is counted against your language profile.
- SubDL results are kept to the requested episode.
- A subtitle search started in the first seconds after a restart waits for the providers to finish loading, instead of finding none.

### Audio languages

- The original language can rank first in the audio list, and subtitles the audio already covers are skipped.
- A language profile can upgrade audio up to a language you choose.
- Upgrade decisions compare against the audio languages actually probed in the file, not only the release name.
- Italian and French subtitle tags are read as subtitles, not as audio.

### Anime

- Anime episodes are searched and matched by their absolute number, including season-1 releases numbered that way.
- "Season 2 - 05" naming is read as an episode, not as a range of seasons.
- Packs matched only by absolute number stay out of automatic grabs. Renumbered packs are mapped to library episodes by title.
- Absolute episode numbers are filled from TheXEM when a series is refreshed.

### Indexers and Cloudflare

- One browser solve per Cloudflare host is shared across waiting searches. Clearances survive restarts, and mirrors that already hold one are tried first.
- A browser that hangs on close no longer freezes searches.
- Cardigann fixes: the `andmatch` row filter and sizes in cells with trailing text.

### Imports and files

- A file transfer never loses the source or the destination, and the import journal recovers properly after a crash.
- Manual import deletes a moved source only after the import commits.
- Renames take subtitle and thumbnail sidecars along. Deletes go to the recycle bin when it is on, including "delete with files".
- File management explains hardlinks and warns when they fail.
- Before an automatic grab takes a pack, its file list is checked. Full discs stay banned even when the title names AVC or HEVC.
- qBittorrent: finished torrents waiting for a seeding slot are imported. The stalled-torrent sweep only touches torrents Cineplague added.
- Titles added by a library scan or a smart list get their alternate titles, so releases under another name are found.
- Generated file names stay within the filesystem's length limit. Hardlinked imports keep the download client's permissions.
- A manual import retry works even after the automatic attempts ran out. The Activity badge counts only downloads in progress and marks new failures with a red dot.

### Interface and deployment

- **Its own look**: the Cineplague name, logo and favicon, and a bone-coloured light theme and a graphite dark theme, both with the logo's red. They are the defaults; every other theme is still in the picker.
- **A complete Italian interface.** Text that was hard-coded in English across the app now goes through the translation files, so German, Spanish and Russian cover it too.
- Graceful shutdown honours `SHUTDOWN_TIMEOUT`, and the compose file gives it time to finish.
- Tailscale addresses count as local, and the External URL set in Settings is trusted by the CSRF check.

## Quick start

Cineplague publishes a Docker image for `linux/amd64` and `linux/arm64`: `ghcr.io/p3pp01/cineplague`. The container, database and port (`3000`) are the same as Cinephage's.

```bash
mkdir cineplague && cd cineplague
curl -fsSLO https://raw.githubusercontent.com/p3pp01/Cineplague/main/docker-compose.yaml
curl -fsSL -o .env https://raw.githubusercontent.com/p3pp01/Cineplague/main/.env.example
```

Set `BETTER_AUTH_SECRET` in `.env` (`openssl rand -base64 32`) and point the `/data` volume in `docker-compose.yaml` at the folder that holds your media and downloads, then start:

```bash
docker compose up -d
```

Open `http://localhost:3000` and follow the setup wizard.

- **Updating**: `docker compose pull && docker compose up -d`. `latest` follows the newest release; pin a version (`ghcr.io/p3pp01/cineplague:2026.12.0`) to update only when you choose. Read the release notes first: [Releases](https://github.com/p3pp01/Cineplague/releases).
- **One `/data` folder** for media and downloads lets imports hardlink instead of copying: the file in the library and the one your download client seeds are the same file. Mount the same folder at the same path in the download client.
- **Data**: `./config` holds the database and generated files; logs go to container stdout. Never mount `/app`.
- **First start** downloads the Camoufox browser (~1.4 GB) used for Cloudflare-protected indexers, so it takes a few minutes.
- **Behind a proxy**: set `BETTER_AUTH_URL` and `ORIGIN` to the public URL, or the External URL under **Settings → System**.
- **Synology**: see [deploy/synology](deploy/synology/README.md).
- **RAR subtitle archives** (some SubSource subtitles) need the optional `node-unrar-js` package, which embeds UnRAR under its own license. The published image includes it. See [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md#separately-licensed-optional-component-unrar).
- **Coming from Cinephage**: Cineplague reads an existing `./config`. Back it up first. Cineplague adds its own tables, so going back to Cinephage afterwards is not guaranteed to be clean.

### Building from source

To run the latest `main`, or a build without UnRAR:

```bash
git clone https://github.com/p3pp01/Cineplague.git cineplague
cd cineplague
cp .env.example .env
```

In `docker-compose.yaml`, enable `build: .` and set `image: cineplague:local` (the comments there show how), then `docker compose up -d --build`. The build takes several minutes and a few GB of RAM. To leave UnRAR out, build with `--build-arg WITH_UNRAR=false`. Update with `git pull` and the same command.

Cinephage's documentation covers [bare metal](https://docs.cinephage.net/getting-started/installation/bare-metal) installs and the [environment variables](https://docs.cinephage.net/reference/environment-variables/). It applies to Cineplague too, except that its Docker page pulls the upstream image.

On bare metal, the Jellyfin plugin is not downloaded. To use **Install Cinephage plugin**, build it first with `jellyfin-plugin/build.sh` (needs Docker).

Start Cineplague with `node server.js` (`npm start`), not `node build/index.js`: `server.js` loads `.env` and ignores forwarded client addresses unless the proxy is listed in `TRUSTED_PROXY_ADDRESSES`. The systemd unit in [deploy/cinephage.service](deploy/cinephage.service) does this, with `UMask=0077` so the database and logs stay private to the service user. With the NixOS module, pass `BETTER_AUTH_SECRET` through `services.cinephage.environmentFile` and the master key through `encryptionMasterKeyFile`, never through `environment`, which ends up in the world-readable Nix store.

## What you need

- **A TMDB API key**: free from [themoviedb.org](https://www.themoviedb.org/settings/api), and required before the setup wizard will finish. Music metadata also uses MusicBrainz.
- **A source of media**: either Cinephage Streaming or a stack of your own.
- **For AI subtitle translation** (optional): an API key for OpenAI, Anthropic or Google, or an OpenAI-compatible server.

Cinephage Streaming is a hosted service (closed source) at `api.cinephage.net`, run by the Cinephage project, not by this fork. Bring your own indexers and download clients instead and the streaming layer stays out of the way.

## What it replaces

The usual setup is five apps that each own a slice of the same problem, wired together by hand. Cineplague, like Cinephage, does all of it in one app, with one database and one interface:

- **Radarr and Sonarr**: movies and TV, with monitoring, quality profiles, cutoff searches, calendar, plus their API endpoints
- **Prowlarr**: indexer management on Cardigann definitions, with a bundled browser for Cloudflare challenges
- **Bazarr**: subtitles from 14 providers, plus AI translation
- **Lidarr**: artists, album completeness, missing-album search
- **Overseerr and Jellyseerr**: discovery and a household request queue
- **Live TV add-ons**: IPTV, channel lineups, EPG, M3U/XMLTV export, HDHomeRun emulation for Plex

## Features

### Movies and TV

- Monitor movies and series, grab automatically or by hand, and import from your download folders
- Quality profiles and scoring decide what counts as an upgrade; cutoff searches fill the gaps
- A release calendar for upcoming movies and episodes, plus Radarr and Sonarr-compatible API endpoints

### Music

- Artist-first library on MusicBrainz: artists, release groups and tracks, with album completeness badges
- Add an artist, a discography or a single album; a lossless-first ladder covers lossless, lossy and streaming
- Album grabs search your indexers plus Soulseek when slskd is configured

### Streaming without downloading

- `.strm` files let Jellyfin, Emby and Kodi play a source directly, with no disk space used and no waiting
- NZB playback starts while segments are still arriving, seekable and backed by a segment cache
- HLS sources go through a session proxy, so the player sees an ordinary stream

### Indexers and download clients

- Multi-indexer search with de-duplication on Cardigann-compatible definitions
- A bundled browser for Cloudflare challenges, with no FlareSolverr container
- qBittorrent, Transmission, Deluge, rTorrent, aria2, SABnzbd, NZBGet and slskd
- Debrid imports from Real-Debrid, TorBox, Debrid-Link, AllDebrid and Premiumize

### Subtitles

- Automatic search and download across 14 providers, including OpenSubtitles, SubDL, SubSource, AnimeTosho, Subf2m and Addic7ed
- AI translation into your languages when no provider has them
- Per-item languages or one shared language profile; embedded tracks found during library scans

### Live TV

- IPTV portals and playlists, a numbered channel lineup with categories and logos, and EPG matched to it
- Export M3U and XMLTV, or let Plex find the app as a tuner through HDHomeRun emulation
- Guide data and DVR scheduling included

### Discover, requests and smart lists

- Catalogue search with genre, year, rating, language and watch-provider filters
- Household requests land in a queue you approve
- Smart lists build themselves from TMDB filters and can add straight to the library

### Quality scoring

- Custom formats and scoring profiles over codec, resolution, HDR, audio and release group
- Dictionarry-derived defaults, quality presets and naming rules

## Screenshots

Taken from a running Cineplague instance with the Cineplague Dark theme.

<p align="center">
  <img src="screenshots/dashboard.webp" alt="Dashboard with library totals, quick actions, recently added movies and TV, and recent history" width="100%">
  <br>
  <sub><b>Dashboard</b>: library totals, quick actions and recent history</sub>
</p>

<p align="center">
  <img src="screenshots/discover.webp" alt="Discover with a poster grid of Japanese movies and TV shows" width="100%">
  <br>
  <sub><b>Discover</b>: catalogue search with filters and smart lists</sub>
</p>

<p align="center">
  <img src="screenshots/search-queue.webp" alt="Activity, Searches tab: a table of search records with status, failures, quality profile, source and next attempt" width="100%">
  <br>
  <sub><b>Search queue</b>: every automatic search, its failures and when it runs again</sub>
</p>

<p align="center">
  <img src="screenshots/ai-translation-queue.webp" alt="Activity, Translations tab: finished AI translation jobs, one expanded with lines, time, cost, model calls and retries" width="100%">
  <br>
  <sub><b>AI translation queue</b>: running and finished jobs, with cost and model calls per job</sub>
</p>

<p align="center">
  <img src="screenshots/ai-translation-settings.webp" alt="AI translation settings: AI backends, translation options, line length, and a spending meter showing $0.38 of a $5.00 monthly budget" width="100%">
  <br>
  <sub><b>AI translation settings</b>: backends, translation options, line length, and this month's spend against the budget</sub>
</p>

## What it is not

- **Not a media server.** The player you already run stays the player: Jellyfin, Emby, Plex or Kodi.
- **Not a source.** Cineplague hosts nothing. Every file and stream comes from something you configure.
- **Not a downloader.** It drives yours and imports the result.

## Reporting problems

- **[GitHub Issues on this fork](https://github.com/p3pp01/Cineplague/issues)**: bugs and requests for Cineplague
- Please don't take Cineplague problems to Cinephage's Discord or issue tracker. If you can reproduce a bug on plain Cinephage, report it [upstream](https://github.com/Cinephage/Cinephage/issues).
- **[Security policy](SECURITY.md)**: how to report a vulnerability

## Contributing

Pull requests are welcome. Work on a branch of your fork and open the pull request against `main`. The maintainer reviews and merges it. [CONTRIBUTING.md](CONTRIBUTING.md) covers the setup, the checks to run and the conventions.

## Acknowledgments

Cineplague exists because of [Cinephage](https://github.com/Cinephage/Cinephage) and its contributors. All the groundwork is theirs, and their [documentation](https://docs.cinephage.net/) and [Discord](https://discord.gg/scGCBTSWEt) are the place to learn how Cinephage works.

Cinephage draws on [Radarr](https://github.com/Radarr/Radarr), [Sonarr](https://github.com/Sonarr/Sonarr), [Prowlarr](https://github.com/Prowlarr/Prowlarr) and [Bazarr](https://github.com/morpheus65535/bazarr) for the shape of its domain, and [Overseerr](https://github.com/sct/overseerr) for interface patterns. Scoring data from [Dictionarry](https://github.com/Dictionarry-Hub/database), metadata from [TMDB](https://www.themoviedb.org/), music metadata from MusicBrainz, anime numbering from [TheXEM](https://thexem.info/). Full attribution in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

This product uses the TMDB API but is not endorsed or certified by TMDB.

The name: Cinephage is _cine_ for motion pictures and _phage_ for devour. Cineplague is what happens when it spreads. The logo is a plague doctor with a beak of film.

## AI disclosure

Cinephage was built with AI assistance.

## Legal notice

Cineplague is a media management tool. It does not host, store, or distribute any media content. All content comes from external sources you configure, and you are responsible for how you use them. Live TV/IPTV functionality depends entirely on third-party services.

- **Not affiliated with Cinephage.** Cineplague is an independent fork. The Cinephage name belongs to the Cinephage project, and it is used here only to say where Cineplague comes from.
- **AI subtitle translation sends data to a third party.** When you turn it on, the text of the subtitles being translated goes to the AI provider you configure. That provider's terms, privacy policy and prices apply. Nothing is sent unless you configure an AI backend and a translation or model comparison runs.
- **Cinephage Streaming** (`api.cinephage.net`) is a service run by the Cinephage project, not by this fork, under its own terms.

## License

Cineplague is free software under the [GNU General Public License v3.0](LICENSE) or later, like Cinephage. The Cineplague logo, favicon and banner are licensed the same way.

- Copyright (C) 2025-2026 Cinephage Contributors
- Modifications Copyright (C) 2026 p3pp01

Distributed without warranty, without even the implied warranty of merchantability or fitness for a particular purpose. The optional UnRAR component is the one exception to the GPL licensing: see [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
