# Running Cineplague on a Synology NAS

Cineplague runs in Container Manager, Synology's Docker package, from the published image `ghcr.io/p3pp01/cineplague` (amd64 and arm64). Nothing is built on the NAS.

## What you need

- **DSM 7.2 or later with Container Manager.** Container Manager runs on Synology's x86-64 models (Intel, AMD) and on some ARMv8 (64-bit ARM) models. The "Applied Models" list on [Synology's Container Manager page](https://www.synology.com/dsm/packages/ContainerManager) says whether yours is one of them. Models with a 32-bit ARM CPU cannot run Cineplague.
- **Memory**: at least 2 GB of RAM, 4 GB or more if the NAS runs other containers. Cineplague itself uses around 700 MB; the Camoufox browser it starts for Cloudflare-protected indexers needs more while it runs.
- **Disk**: about 1.6 GB for the image and 1.4 GB for the Camoufox browser, downloaded into the config folder on the first start.
- **A TMDB API key**: free from [themoviedb.org](https://www.themoviedb.org/settings/api).

## 1. Folders

In **Control Panel → Shared Folder**, use (or create) two shared folders:

- `docker`, for the app's own files: create `docker/cineplague` and, inside it, `config`.
- `data`, for media and downloads, all in one shared folder so that imports can hardlink instead of copying:

  ```
  /volume1/data/media/movies
  /volume1/data/media/tv
  /volume1/data/downloads
  ```

Your volume may be `volume2` or another number: the Shared Folder page shows it. Use the real path everywhere below.

If your download client also runs on the NAS, mount the same `data` folder at `/data` in its container too, so that both see the same paths.

## 2. The user the app runs as

Cineplague writes its files as the user given by `PUID` and `PGID`. Use your own DSM user, or create a dedicated one with read/write access to `docker` and `data`.

To find its IDs, enable SSH (**Control Panel → Terminal & SNMP**), connect, and run `id` as that user. The output looks like `uid=1026(cineplague) gid=100(users)`: here `PUID=1026` and `PGID=100`.

## 3. The project

Generate a secret first, on any computer: `openssl rand -base64 32`. Keep a copy: changing it later logs everyone out and makes the stored API keys unreadable.

In **Container Manager → Project → Create**:

- **Project name**: `cineplague`
- **Path**: `/docker/cineplague`
- **Source**: "Create docker-compose.yml", with:

```yaml
services:
  cineplague:
    image: ghcr.io/p3pp01/cineplague:latest
    container_name: cineplague
    restart: unless-stopped
    init: true
    stop_grace_period: 45s
    shm_size: 256m
    security_opt:
      - no-new-privileges:true
    ports:
      - '3000:3000'
    environment:
      PUID: '1026'
      PGID: '100'
      TZ: Europe/Rome
      BETTER_AUTH_SECRET: 'paste-the-secret-here'
      # The address you open Cineplague at, with the NAS IP:
      ORIGIN: http://192.168.1.20:3000
      BETTER_AUTH_URL: http://192.168.1.20:3000
    volumes:
      - /volume1/docker/cineplague/config:/config
      - /volume1/data:/data
```

Replace the IDs, the time zone, the secret, the NAS address and the volume paths with yours. If port 3000 is taken on the NAS, change only the left side, e.g. `'3080:3000'`, and use that port in `ORIGIN` and `BETTER_AUTH_URL`.

Skip the web portal step, then **Done**: Container Manager pulls the image and starts the container. The first start downloads the Camoufox browser and takes a few minutes; the container shows "healthy" when it is ready.

Open `http://<NAS IP>:3000` and follow the setup wizard. When you add root folders, use the paths inside the container: `/data/media/movies` and `/data/media/tv`.

## Updating

Releases are listed at [github.com/p3pp01/Cineplague/releases](https://github.com/p3pp01/Cineplague/releases): read the notes before updating.

- **Container Manager**: **Project → cineplague → Action → Stop**, then **Image**, select `ghcr.io/p3pp01/cineplague`, and update or re-download it; then **Project → cineplague → Action → Build** to recreate the container from the new image.
- **SSH** (the same thing in two commands):

  ```sh
  cd /volume1/docker/cineplague
  sudo docker compose pull && sudo docker compose up -d
  ```

The database in `config` is upgraded on the first start of the new version. Back up `config` before a big update.

## Reaching it from outside the LAN

Use DSM's reverse proxy (**Control Panel → Login Portal → Advanced → Reverse Proxy**) with an HTTPS host name pointing at `localhost:3000`. Then set `ORIGIN` and `BETTER_AUTH_URL` to the HTTPS address, and add the proxy to `TRUSTED_PROXY_ADDRESSES` (see `.env.example` in the repository for what to put there). A VPN such as Tailscale avoids exposing the app at all.

## Troubleshooting

- **The container stops right after starting**: usually the IDs. Check that `PUID`/`PGID` can write to `docker/cineplague/config`. The container log (**Container → cineplague → Log**) says which path it could not write.
- **"BETTER_AUTH_SECRET" errors**: the secret is missing or shorter than 32 bytes.
- **Login loops or "invalid origin"**: `ORIGIN` and `BETTER_AUTH_URL` must match the address in the browser bar exactly, port included.
- **Imports copy instead of hardlinking**: the download client and Cineplague must see the same `data` shared folder; two different shared folders are two file systems as far as hardlinks go.
