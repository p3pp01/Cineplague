# Security Policy

Cineplague is a fork of Cinephage maintained by one person in their spare time. This policy says what you can expect, without promising more than that.

## Supported versions

Only the latest release and the latest commit on `main` are supported. Fixes land on `main` first and reach the image with the next release; there are no backports to older releases. To get a fix, pull the latest image (`docker compose pull && docker compose up -d`), or update a source build with `git pull` and `docker compose up -d --build`.

## Reporting a vulnerability

**Do not open a public issue for a security problem.**

1. Use GitHub's private vulnerability reporting: on [github.com/p3pp01/Cineplague](https://github.com/p3pp01/Cineplague), open the **Security** tab and choose **Report a vulnerability**.
2. Include a description, steps to reproduce, the impact as you see it, and the commit you tested. A suggested fix is welcome but optional.
3. **If the problem also exists in plain Cinephage**, please report it privately to [Cinephage](https://github.com/Cinephage/Cinephage) as well. Most of the code is theirs, and they fix it for everyone.

### What to expect

- **Best effort, no fixed deadlines.** Reports are read and answered as soon as the maintainer can, usually within a few days. Serious problems come first.
- You will be told whether the report is confirmed, and roughly when a fix should land.
- Disclosure is coordinated with you. Fixed problems are published as GitHub security advisories on the fork, with credit to you unless you prefer to stay anonymous.
- No legal action is taken against anyone who researches and reports in good faith.

## Running Cineplague safely

Cineplague, like Cinephage, is designed for trusted networks. If you expose it beyond one, follow these steps.

### Network

1. **Put it behind a reverse proxy with HTTPS** (nginx, Caddy, Traefik) and do not publish port 3000 to the internet. In `docker-compose.yaml`, bind the port to one address if you only need local access (`127.0.0.1:3000:3000`).
2. **Set the public URL.** Set `ORIGIN` and `BETTER_AUTH_URL` to the URL you use, or set the External URL under **Settings → System → General**.
3. **Trust only your proxy.** `X-Forwarded-For` is honoured only from addresses in `TRUSTED_PROXY_ADDRESSES` (loopback by default). Behind Docker port publishing, the peer is the compose network's gateway (for example `172.24.0.1/32`). Behind a CDN such as Cloudflare, also list the CDN's ranges. Otherwise rate limits see the proxy's address instead of the client's. See `.env.example`.
4. **Forwarded hosts.** When the instance is not behind a reverse proxy, set `BETTER_AUTH_TRUST_FORWARDED_ORIGINS=false`, and keep `BETTER_AUTH_TRUSTED_ORIGINS` to the exact origins you use.
5. Consider a VPN, such as Tailscale or WireGuard, instead of public exposure.

### Accounts and API keys

- The first account created by the setup wizard is the administrator. Only admins create further accounts, and the last admin cannot be demoted or deleted.
- Non-admin accounts are confined to the read-only library, discover and calendar pages, plus their own preferences, sessions, notifications and media requests. Admin-only pages and API routes return 403.
- Sessions are stored in the database and can be revoked. Banning an account revokes its sessions and disables its API keys.
- API keys are per account. A **main** key has full API access. A **streaming** key only authenticates Live TV and streaming endpoints, but it is embedded in `.strm` files and playlist URLs: treat media folders and proxy logs as sensitive.

### Secrets and stored credentials

Integration credentials are stored in the SQLite database **encrypted at rest**. That covers indexers, download clients, subtitle providers, Live TV portals, media servers, TMDB/TVDB keys and Cineplague's **AI translation API keys**. The database also holds password hashes and sessions.

- AES-256-GCM with a random nonce per value. Keys are derived with HKDF-SHA256 from a master key, and each ciphertext is bound to its record.
- The master key is `ENCRYPTION_MASTER_KEY` (or `ENCRYPTION_MASTER_KEY_FILE` for Docker secrets). When neither is set, it is derived from `BETTER_AUTH_SECRET`, so keep that secret safe.
- To rotate, set the new master key plus `ENCRYPTION_PREVIOUS_KEYS`, run the `rotate-credentials` task in **Settings → Tasks**, then remove the old key. A wrong master key fails closed: the affected credentials are dropped and must be entered again.
- **Configuration backups contain credentials in plaintext** so they can be restored on another instance. Set the backup passphrase, or protect the file.

Keep these private and readable only by the app (mode 600 or 640):

- `.env`
- the `./config` folder, which holds the database (`config/data/cinephage.db` and its `-wal`/`-shm` files)
- backups

If any of them was ever exposed, rotate the credentials it contained.

### AI subtitle translation

- When it is enabled, subtitle text is sent to the AI provider you configure. Use a provider whose terms you accept.
- Use an API key dedicated to Cineplague, with a spending limit on the provider's side if it offers one. Set the monthly budget in the translation settings too.
- Pointing a backend at a different server, or changing its type, asks for the API key again: a stored key is never sent to a new host.

### Download clients

- Use strong passwords for download client web interfaces, and HTTPS if you reach them remotely.
- Consider a VPN for torrent traffic, and review your client's privacy settings.

### Logs

Logs go to the container's standard output. They can contain search queries, file names, paths and URLs. Limit who can read the Docker logs. The built-in bug reporter redacts the log excerpt it assembles, but read it before you paste it into a public issue.

## Security updates

Fixes are announced in the commit history of `main` and, for confirmed vulnerabilities, as GitHub security advisories on the fork. Watch the repository (**Watch → Custom → Security alerts**) to be notified.
