# Third-Party Notices

Cineplague is a fork of [Cinephage](https://github.com/Cinephage/Cinephage). Both are licensed under the [GNU General Public License v3.0 or later](LICENSE).

- Copyright (C) 2025-2026 Cinephage Contributors
- Modifications Copyright (C) 2026 p3pp01

This document lists the projects that shaped Cinephage's design, the third-party packages Cineplague ships with, one separately licensed optional component, and the external services the app can talk to.

## Inspiration projects

According to Cinephage, it is an original implementation: no code was copied from these projects, and they are credited for their influence on its approach. Cineplague's own additions, such as the search queue, AI subtitle translation, and the SubSource and AnimeTosho providers, were written for the fork. One exception: the SubSource provider takes two small pieces of data from Bazarr (GPL-3.0, the same license). These are the table of SubSource language names and the comment tags that mark a subtitle as made for the hearing impaired.

| Project                                                                       | License | Inspiration                                               |
| ----------------------------------------------------------------------------- | ------- | --------------------------------------------------------- |
| [Radarr](https://github.com/Radarr/Radarr)                                    | GPL-3.0 | Download management, monitoring system, quality logic     |
| [Sonarr](https://github.com/Sonarr/Sonarr)                                    | GPL-3.0 | TV series handling, episode monitoring, season pack logic |
| [Prowlarr](https://github.com/Prowlarr/Prowlarr)                              | GPL-3.0 | Indexer system, Cardigann YAML format, health tracking    |
| [Bazarr](https://github.com/morpheus65535/bazarr)                             | GPL-3.0 | Subtitle provider architecture                            |
| [Jellyfin-STRM-Audio](https://github.com/blackwhitebear8/Jellyfin-STRM-Audio) | GPL-3.0 | Audio `.strm` playback approach in the Jellyfin plugin    |
| [FlareSolverr](https://github.com/FlareSolverr/FlareSolverr)                  | MIT     | Cloudflare bypass handling patterns                       |
| [Overseerr](https://github.com/sct/overseerr)                                 | MIT     | Modern UI/UX patterns                                     |
| [Seerr](https://github.com/seerr-team/seerr)                                  | MIT     | Request management UI patterns                            |
| [Flyx](https://github.com/Vynx-Velvet/Flyx-main)                              | Unknown | Movie/TV discovery UI patterns                            |
| [Dictionarry](https://github.com/Dictionarry-Hub/database)                    | Unknown | Quality scoring database structure                        |

## Runtime packages

The app bundles or installs these npm packages, among others. Each package's own license file in `node_modules` is authoritative. The MIT, ISC, BSD and Apache-2.0 licenses used by these packages are compatible with GPLv3. The Apache-2.0 compatibility runs one way: Apache-2.0 code can be part of a GPLv3 work, but not the reverse.

| Package           | License    | Purpose                                         |
| ----------------- | ---------- | ----------------------------------------------- |
| better-sqlite3    | MIT        | SQLite database driver                          |
| better-auth       | MIT        | Authentication and sessions                     |
| cheerio           | MIT        | HTML parsing for indexer scraping               |
| fast-xml-parser   | MIT        | XML parsing for Newznab and Torznab feeds       |
| js-yaml           | MIT        | YAML parsing for indexer definitions            |
| parse-torrent     | MIT        | Torrent file and magnet parsing                 |
| adm-zip           | MIT        | ZIP file handling                               |
| fflate            | MIT        | ZIP subtitle archives                           |
| xz-decompress     | MIT        | XZ-compressed downloads                         |
| @parcel/watcher   | MIT        | File system watching                            |
| zod               | MIT        | Runtime type validation                         |
| openai            | Apache-2.0 | AI subtitle translation (OpenAI-compatible API) |
| @anthropic-ai/sdk | Apache-2.0 | AI subtitle translation (Anthropic)             |
| @google/genai     | Apache-2.0 | AI subtitle translation (Google)                |

## Separately licensed optional component: UnRAR

Some subtitle providers (SubSource) serve subtitles as RAR archives. Cineplague reads them with [node-unrar-js](https://github.com/YuJianrong/node-unrar.js). The package's own JavaScript is MIT, but it embeds RARLAB's **UnRAR** library compiled to WebAssembly, and UnRAR has its own license.

The UnRAR license lets anyone use, copy and distribute the library freely. It forbids using the UnRAR source code to recreate the RAR compression algorithm. Because of that restriction, the Free Software Foundation and Debian do not consider it free software, and it is not compatible with the GPL.

For that reason UnRAR is **optional** and is not part of the GPL-licensed source of Cineplague:

- **When `node-unrar-js` is installed at build time**, which is the default (`npm ci` installs it), the build includes UnRAR under its own license. The full terms are in the `license.txt` that RARLAB distributes with the [UnRAR source](https://www.rarlab.com/rar_add.htm). That use is an exception to the GPL licensing of the rest of the program.
- **When it is not installed**, the build contains no UnRAR code. RAR subtitle archives then fail to download with an explanatory error, while ZIP archives and plain subtitles work as usual. To build that way, run `docker compose build --build-arg WITH_UNRAR=false`. For a bare-metal build, run `rm -rf node_modules/node-unrar-js` after `npm ci` and before `npm run build`.

This section describes the situation as the maintainer understands it. It is not legal advice.

## External services

Cineplague can connect to these services. Each one is configured by you, and its own terms of use apply to that use.

| Service                                                                                                                                                                | Used for                                                                  |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| [TMDB](https://www.themoviedb.org/)                                                                                                                                    | Movie and TV metadata and images (API key required)                       |
| [TheTVDB](https://thetvdb.com/)                                                                                                                                        | TV metadata (optional API key)                                            |
| [MusicBrainz](https://musicbrainz.org/)                                                                                                                                | Music metadata                                                            |
| [TheXEM](https://thexem.info/)                                                                                                                                         | Scene and absolute episode numbering for anime                            |
| OpenSubtitles, SubDL, SubSource, AnimeTosho, Podnapisi, Subvault, Addic7ed, Subf2m and the other subtitle providers                                                    | Subtitle search and download                                              |
| [OpenAI](https://openai.com/policies/), [Anthropic](https://www.anthropic.com/legal), [Google](https://ai.google.dev/gemini-api/terms) or any OpenAI-compatible server | AI subtitle translation: subtitle text is sent to the provider you choose |
| Your indexers, download clients, debrid services and media servers                                                                                                     | Searching, downloading and playing media                                  |
| Cinephage Streaming (`api.cinephage.net`), a closed-source service run by the Cinephage project                                                                        | Optional streaming sources and Live TV                                    |

This product uses the TMDB API but is not endorsed or certified by TMDB.

The TMDB logo in `static/attribution/tmdb.svg` belongs to TMDB. It is TMDB's own unmodified logo from its [logos and attribution page](https://www.themoviedb.org/about/logos-attribution), used only for this attribution, and it is not covered by the GPL.

## License compatibility

Cinephage chose GPLv3 because its main inspirations (Radarr, Sonarr, Prowlarr) use it, and because it keeps the project free and open source. Cineplague keeps the same license. In practice:

- You can use, modify and distribute Cineplague freely.
- Modified versions you distribute must also be licensed under GPLv3 or later, with their source code.
- Cineplague's own artwork (the logo, favicon and banner) is part of the repository and licensed the same way. Third-party logos, such as TMDB's, are not.

For the complete license text, see [LICENSE](LICENSE).
