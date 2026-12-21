# Contributing to Cineplague

Cineplague is a fork of [Cinephage](https://github.com/Cinephage/Cinephage) maintained by one person. Pull requests are welcome. This page explains how to set up the project and how a change gets into `main`.

**Is it a Cineplague change?** If a bug or feature concerns code that Cineplague has not changed, it probably belongs [upstream](https://github.com/Cinephage/Cinephage), where it helps everyone. Changes that build on what Cineplague adds belong here. If you are not sure, open an issue first.

## Development Setup

### Prerequisites

- Node.js 26, the version in `.nvmrc` and in the Docker image. `package.json` accepts 22.17 or later, but 26 is what gets tested.
- npm 11 or higher
- Optional: a running download client for integration testing (qBittorrent, Transmission, etc.)

### Getting Started (Bare Metal)

1. Fork [p3pp01/Cineplague](https://github.com/p3pp01/Cineplague) on GitHub, then clone your fork:

   ```bash
   git clone https://github.com/<your-user>/Cineplague.git cineplague
   cd cineplague
   ```

2. Install dependencies:

   ```bash
   npm ci
   ```

   This also installs the optional `node-unrar-js` package, used for RAR subtitle archives. It embeds UnRAR under a non-GPL license: see [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md#separately-licensed-optional-component-unrar). The app builds and runs without it.

3. Copy the environment example and configure:

   ```bash
   cp .env.example .env
   ```

   Set `BETTER_AUTH_SECRET` in `.env` to a random value generated with:

   ```bash
   node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
   ```

4. Start the development server:
   ```bash
   npm run dev
   ```

### Getting Started (Devcontainer)

1. a) VS Code: Open the repository in VS Code and choose **Reopen in Container**.  
   b) IntelliJ IDEA: See the [official documentation](https://www.jetbrains.com/help/idea/dev-containers-starting-page.html) on how to use devcontainers.
2. The container will copy `.env.example` to `.env` (if missing), generate a `BETTER_AUTH_SECRET`, and install dependencies.
3. Start the app from the container shell:
   ```bash
   npm run dev:host
   ```

Notes:

- The devcontainer runs as the `node` remote user, and may remap that user UID/GID to your host user when
  `updateRemoteUserUID` is enabled.
- The `.devcontainer/.env` `PUID`/`PGID` values are used by optional sidecars (`transmission`, `qbittorrent`,
  `sabnzbd`), and can be changed in that file.
- On startup, the devcontainer entrypoint repairs `/workspace` ownership to `node` only when an ownership mismatch is
  detected.
- The devcontainer image is `node:24-trixie-slim`, one major version behind the Docker image (Node 26).
- Optional sidecars are available and not started by default:
  - `download-client` profile: Transmission + qBittorrent
  - `usenet-client` profile: SABnzbd

Start optional sidecars from host:

```bash
cd .devcontainer
docker compose --profile download-client up -d transmission qbittorrent
docker compose --profile usenet-client up -d sabnzbd
```

Default sidecar ports:

- Transmission Web UI: `9091`
- qBittorrent Web UI: `8081`
- SABnzbd Web UI: `8080`

## Development Workflow

### Code Style

- We use **Prettier** for code formatting and **ESLint** for linting
- Run `npm run format` before committing to ensure consistent formatting
- Run `npm run lint` to check for linting issues

### Running Tests

```bash
npm run test                # Run all tests
npm run test:unit -- --watch # Run tests in watch mode
```

### Type Checking

```bash
npm run check       # Run svelte-check for TypeScript errors
```

### Dependency Audit

```bash
npm run deps:audit  # Run dependency audit (unused/unlisted packages)
```

### Building

```bash
npm run build       # Build for production
```

## Pull Request Process

1. **Branch from `main`** in your fork, with a short descriptive name: `fix/subsource-rar-limit`, `feat/search-queue-filter`. Do not work on `main` itself.
2. Make your changes, following the code style above. Add or update tests for what you changed.
3. **Text in the interface goes through the translation files.** Add new strings to `messages/en.json`. Adding them to the other catalogs (`de`, `es`, `it`, `ru`) is welcome. If you don't, the maintainer adds them before merging. In user-facing text the app is called **Cineplague**. "Cinephage" names only upstream things, such as Cinephage Streaming or the Jellyfin plugin.
4. Before opening the pull request, run:
   - `npm run test`
   - `npm run check`
   - `npm run lint`
   - `npm run format`
5. **Open the pull request against `main`** of `p3pp01/Cineplague`, with a clear description and screenshots for UI changes.
6. **The maintainer merges.** Pull requests are reviewed and merged by the maintainer only. They may ask for changes, rebase your branch, or squash small fixups. Contributors never push to `main`.

## Commit Messages

Use [conventional commits](https://www.conventionalcommits.org/):

- `feat:` New features
- `fix:` Bug fixes
- `docs:` Documentation changes
- `style:` Code style changes (formatting, etc.)
- `refactor:` Code refactoring
- `test:` Test additions or modifications
- `chore:` Build process or auxiliary tool changes

Example: `feat: add subtitle auto-download scheduler`

## Releases

Releases are cut by the maintainer, by hand, when a set of changes has run well for a while. There is no release on every merge.

- **Versions** are CalVer: `vYYYY.MM.N`, for example `v2026.12.0`, then `v2026.12.1`, then `v2027.01.0`. They never collide with upstream Cinephage's `v0.x` tags. Changes that need attention when upgrading are listed under "Upgrade notes" in the release, not encoded in the number.
- **Cutting one**: the maintainer tags a commit of `main` with an annotated tag and pushes that tag alone (`git push origin v2026.12.0`, never `--tags`: a local clone also holds upstream's tags).
- **The `Release` workflow** (`.github/workflows/release.yml`) then checks that the tag is CalVer and on `main`, runs the full CI, builds and smoke-tests the image natively on amd64 and arm64, pushes `ghcr.io/p3pp01/cineplague:<version>`, `:<YYYY.MM>` and `:latest`, and opens a draft GitHub release with notes generated from the conventional commits (`cliff.toml`). The maintainer edits the notes and publishes the release.
- **Builds from `main`** report version `dev` and their commit. Release images report their tag. The update status in the bug report form follows the same split: release images are compared with the latest release, other builds with the head of `main`.

**CI** (`.github/workflows/ci.yml`) runs on pull requests to `main` and before each release: formatting, lint, type check, the whole test suite and a production build. A pull request needs a green `CI` check. Upstream's issue auto-labelling and flake.lock update workflows are not used by the fork.

## Detailed Documentation

Cinephage's documentation also covers the code Cineplague inherited:

- [Architecture Overview](https://docs.cinephage.net/explanation/architecture)
- [Database schema](https://docs.cinephage.net/reference/database/schema-overview)
- [Adding New Indexers](https://docs.cinephage.net/integrations/indexers)
- [Indexer definitions](https://docs.cinephage.net/reference/yaml/indexer-definitions)
- [API reference](https://docs.cinephage.net/api)

For writing tests, see [src/test/CONTRIBUTING.md](src/test/CONTRIBUTING.md).

## Reporting Issues

Use the [issue forms on this fork](https://github.com/p3pp01/Cineplague/issues/new/choose). The quickest way to fill in a bug report is the in-app bug reporter: the bug icon in the sidebar, or **Settings → Monitoring → Report a Bug**. It collects the version, the error ID and redacted logs for you.

Security problems go through the [security policy](SECURITY.md), never a public issue.

## License

By contributing to Cineplague, you agree that your contributions are licensed under the GNU General Public License v3.0 or later, the license of the project. See [LICENSE](LICENSE).
