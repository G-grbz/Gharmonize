<div align="center">

[![CI](https://github.com/G-grbz/Gharmonize/actions/workflows/ci.yml/badge.svg)](https://github.com/G-grbz/Gharmonize/actions/workflows/ci.yml) [![CodeQL](https://github.com/G-grbz/Gharmonize/actions/workflows/codeql.yml/badge.svg)](https://github.com/G-grbz/Gharmonize/actions/workflows/codeql.yml) [![AppImageHub](https://img.shields.io/badge/AppImageHub-Listed-2ea44f?logo=appimage&logoColor=white)](https://appimage.github.io/Gharmonize/)

<img width="2172" height="724"
     alt="gharmonizekolaj"
     src="https://github.com/user-attachments/assets/8331b603-3f1e-41e2-ac31-2477176d8164" />


---

<details>
<summary><b>🎬 Watch Gharmonize Demo</b></summary>

<br>

https://github.com/user-attachments/assets/4083729e-3db9-4936-ac01-28c0f318aebe

</details>

---

### Download • Convert • Rip • Tag • Listen — Web, Desktop & Android Client

Next-generation media processing, powered by **yt-dlp**, **FFmpeg** and **deno**.

Seamlessly download content from YouTube, YouTube Music, and major platforms like X, Facebook, Instagram, Vimeo, Dailymotion, and TikTok. Leverage Spotify, Apple Music, Deezer, TIDAL, and SoundCloud for intelligent metadata matching and track discovery — then fetch high-quality media via yt-dlp. Includes DRM-free disc ripping, iPhone / Android ringtone output, and blazing-fast GPU-accelerated transcoding, all powered by a robust and reliable processing engine.

**[Gharmonize Player](#gharmonize-player)** adds a personal music server for listening to your library in a browser, on an Android phone, or on Android TV and Google TV. **[Try the live demo →](https://g-grbz.github.io/demo/gharmonize/)**

> **Mapped-music note:** Spotify, Apple Music, Deezer, TIDAL, and SoundCloud are used as **metadata/catalog sources for matching and discovery**. Gharmonize matches supported catalog items to YouTube / YouTube Music for media retrieval and does **not** claim DRM bypass of subscription services.


</div>

---

## Official distribution and downloads

> [!IMPORTANT]
> The **only official Gharmonize source repository and release channel** is [`G-grbz/Gharmonize`](https://github.com/G-grbz/Gharmonize). Official desktop binaries and the Android Player Client APK are published through [GitHub Releases](https://github.com/G-grbz/Gharmonize/releases), and the official container image is published through [GitHub Container Registry](https://github.com/G-grbz/Gharmonize/pkgs/container/gharmonize).
>
> Repositories, websites, archives, or executables using the **Gharmonize** name outside these channels are **not official unless this repository explicitly says otherwise**. Never disable Windows Defender or another security product, add antivirus exclusions, or run an unrelated executable as Administrator just because a third-party page claims it is required for Gharmonize.

**Independent third-party listing:** [Softpedia – Gharmonize](https://www.softpedia.com/get/Multimedia/Audio/Other-AUDIO-Tools/Gharmonize.shtml) independently lists and reviews Gharmonize. This listing was created independently; it was **not requested, operated, or managed by the Gharmonize project**. Use the official GitHub release page, `SHA256SUMS`, and GitHub artifact attestations when you need to verify a release.

For guidance on unofficial downloads, impersonation, and reporting suspicious distributions, see [SECURITY.md](SECURITY.md). For use of the Gharmonize name and logo, see [TRADEMARK.md](TRADEMARK.md).

---

## Code signing policy

**Windows builds do not carry a trusted Authenticode signature.** Public releases never use test certificates. Windows may show a publisher or SmartScreen warning, and managed devices may block execution. The GPG-signed checksum manifest verifies downloads separately from Windows publisher trust.

The signing roles, trusted-build requirements, artifact coverage, and verification process are documented in the [Gharmonize Code Signing Policy](CODE_SIGNING_POLICY.md). Runtime data handling and external network connections are documented in the [Privacy Policy](PRIVACY.md).

---

## Quick Start

> **Prebuilt desktop builds:** Official Gharmonize **Windows EXE** and **Linux AppImage, DEB, RPM, and Arch (`.pkg.tar.zst`)** releases include the Node.js runtime through Electron. You **do not need to install Node.js separately** to use these packaged builds. Node.js is only required when running or building Gharmonize from source.

**Local / Desktop (from source)**

```bash
git clone https://github.com/G-grbz/Gharmonize
cd Gharmonize

BUILD_ELECTRON=1 npm i
npm start
```

`npm start` opens the Electron desktop window and system tray, and starts its local server automatically. For a browser-only/headless server, run `npm run server` and open **http://localhost:5174**. Docker continues to run the server without a desktop session.

Gharmonize checks runtime binaries (ffmpeg, ffprobe, mkvmerge, yt-dlp, deno) at startup and downloads or refreshes them automatically when needed.

The DEB, RPM and Arch packages install Electron directly; they do not wrap or extract an AppImage. AppImage remains a separate portable download. For installation commands and Linux tray requirements, see [docs/INSTALLATION.md](docs/INSTALLATION.md).

### Docker

Gharmonize can run from the official **GitHub Container Registry (GHCR)** image or be built locally from source. The default/local Compose configuration does **not** request the NVIDIA runtime.

**Official image:** [`ghcr.io/g-grbz/gharmonize`](https://github.com/G-grbz/Gharmonize/pkgs/container/gharmonize)

```bash
docker pull ghcr.io/g-grbz/gharmonize:latest
docker compose pull
docker compose up -d
```

To pin a release, replace `latest` with the corresponding image tag from [GitHub Packages](https://github.com/G-grbz/Gharmonize/pkgs/container/gharmonize).

**Local source build**

```bash
docker compose -f docker-compose.local.yml up -d --build
```

**Local source build with NVIDIA / NVENC**

```bash
docker compose \
  -f docker-compose.local.yml \
  -f docker-compose-local-nvidia.yml \
  up -d --build
```

> **Important:** `docker-compose-local-nvidia.yml` is an **override**, not a standalone Compose stack. Always load it **after** `docker-compose.local.yml`. It adds the NVIDIA-specific settings (`gpus: all`, NVIDIA runtime/environment, root user, and privileged mode) to the base `web` service. Do **not** run the NVIDIA override by itself. Without the override, the local Compose stack does not request NVIDIA devices or the NVIDIA container runtime.

Docker runtime binaries (FFmpeg, FFprobe, MKVToolNix, yt-dlp, and Deno) are checked at startup and cached under `/opt/gharmonize/cache`; missing or outdated managed binaries can be refreshed automatically. On a new Docker installation, the generated initial admin password is stored at `/opt/gharmonize/cache/INITIAL_ADMIN_PASSWORD.txt`.

Full Docker setup, bind mounts, permissions, `MUSIC_DIR`, NVIDIA Container Toolkit requirements, and `docker run` examples are documented in [docs/DOCKER.md](docs/DOCKER.md).

---

## Gharmonize Player

**▶️ [Try the live Gharmonize Player demo](https://g-grbz.github.io/demo/gharmonize/)** — runs in your browser with sample data and 30-second previews; downloads are simulated.

- **Web Player** streams your library with playlists, a searchable queue, favorites, synchronized lyrics and listening statistics. Choose an EQ preset for library tracks or switch to full-bleed artwork in Now Playing.
- **Android Client** supports offline listening, background playback, lock screen controls and separate Wi-Fi and mobile streaming quality. Get the `Gharmonize-Player-Client` APK from [GitHub Releases](https://github.com/G-grbz/Gharmonize/releases/latest).
- **Android audio settings** combine offline AutoEQ headphone profiles with a 10-band equalizer, parametric filters, ReplayGain and stereo crossfeed. [Inspect the signal path and configure a USB DAC](docs/PLAYER.md#android-audio-settings) to see which output is active and whether Android accepts a Bit-Perfect request.
- **Android TV and Google TV** offer a remote-friendly interface with QR pairing from the Android phone app.
- **Online discovery** lets you follow artists for release notifications, sync supported online playlists to your library and download supported tracks when your account has permission.

Enable Player in **Settings → System → Gharmonize Player**, open `/player/` on your server, and complete the first account setup. Pair the Android client from **Account → Devices → Pair a phone** in the Web Player. To pair a TV, open **Settings → Connect a TV** in the Android phone app and scan the code shown on the TV.

See the **[Player installation and connection guide](docs/PLAYER.md)** for server setup, Android installation, library configuration and remote access.

---

## What You Get

- **YouTube / YouTube Music** downloads for single items, playlists, and mixes
- **YTLive** — a dedicated music-first UI for YouTube discovery, playback, and queueing
- **[Gharmonize Player](#gharmonize-player)** — personal music streaming for web, Android and Android TV, with offline listening on Android and online music discovery
- **X (Twitter) / Facebook / Instagram / Vimeo / Dailymotion / TikTok** download and conversion flows
- **Spotify, Apple Music, Deezer, TIDAL, and SoundCloud** mapped-music workflows with safer YouTube candidate ranking and duration-aware validation
- **TIDAL** track / playlist / album mapping, including album-track URLs and paginated collections
- **SoundCloud** tracks, sets/playlists, profile collections such as `popular-tracks`, plus supported discovery and station-style URLs
- **Phone ringtone output** for iPhone (`.m4r`) and Android (`.mp3`)
- **Audio and video conversion** powered by FFmpeg, with FPS/A-V sync presets for AC3 / EAC3 / AAC
- **GPU acceleration** for local transcoding — NVENC, VAAPI, Intel QSV
- **DRM-free disc ripping** with stream selection in the Web UI
- **Runtime binary management** for ffmpeg, ffprobe, mkvmerge, yt-dlp, and deno
- **Job engine** for batch processing, progress tracking, and reliability

Full details in [docs/FEATURES.md](docs/FEATURES.md).

---

## Documentation

| Guide | Description |
| --- | --- |
| [docs/INSTALLATION.md](docs/INSTALLATION.md) | Requirements, local/desktop setup, build commands |
| [docs/DOCKER.md](docs/DOCKER.md) | Docker Compose, Docker run, NVIDIA/NVENC |
| [docs/FEATURES.md](docs/FEATURES.md) | Full feature list and supported sources |
| [docs/YTLIVE.md](docs/YTLIVE.md) | YTLive music UI guide |
| [docs/PLAYER.md](docs/PLAYER.md) | Player setup, Android installation and pairing, libraries and remote access |
| [docs/CONFIGURATION.md](docs/CONFIGURATION.md) | Full `.env` variable reference |
| [docs/BINARY_MANAGEMENT.md](docs/BINARY_MANAGEMENT.md) | ffmpeg / yt-dlp / deno binary handling |
| [docs/COOKIES.md](docs/COOKIES.md) | Cookies, age-restricted content, environment comparison |
| [docs/HOMEPAGE_WIDGET.md](docs/HOMEPAGE_WIDGET.md) | Homepage dashboard widget setup |
| [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) | Common issues & fixes |
| [CODE_SIGNING_POLICY.md](CODE_SIGNING_POLICY.md) | Windows signing status, artifact coverage, and release verification |
| [PRIVACY.md](PRIVACY.md) | Local data handling and external network connections |
| [LICENSE.md](LICENSE.md) | GPL-3.0 license & redistribution rules |
| [TRADEMARK.md](TRADEMARK.md) | Gharmonize name, logo, and branding policy |
| [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md) | Bundled third-party tool licenses |

---

## Companion Tool: G-TMCE

For users who want a more advanced MKV finishing workflow after ripping or extracting DRM-free media, check out **G-TMCE**:

🔗 https://github.com/G-grbz/G-TMCE

G-TMCE is a cross-platform MKV creation and extraction GUI for Linux and Windows. It focuses on professional remux workflows with TMDB metadata, automatic `tags.xml` generation, artwork downloads, chapter generation, language-aware audio/subtitle handling, forced/SDH subtitle detection, and MKVToolNix automation.

Gharmonize is designed for downloading, conversion, ripping, tagging, and batch processing. G-TMCE can be used as a companion tool when you want to prepare polished MKV outputs for media libraries and home media servers.

---

## Disclaimer

This software is provided "as is", without warranty of any kind. Use it at your own risk.

---

## License

Gharmonize is licensed under the **GPL-3.0 license**.

- Full terms and redistribution rules: [LICENSE.md](LICENSE.md)
- Licenses for bundled third-party tools (FFmpeg, MKVToolNix, yt-dlp, deno): [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md)


## Security and release verification

Gharmonize uses scrypt admin password hashing, AES-256-GCM encryption for supported sensitive settings, configurable server-side application access gating with optional administrator-approved temporary sessions, loopback-by-default native serving, trusted-proxy CIDR validation, SSRF/path hardening, Electron sandbox/IPC restrictions, and runtime-binary origin/digest checks. See [SECURITY.md](SECURITY.md) for the reporting policy and deployment notes.

Official tagged releases are built by GitHub Actions for Windows, Linux and Android and publish Windows NSIS/portable artifacts, a Linux AppImage with AppImageUpdate-compatible `.zsync` metadata, an Android Player Client APK, a source archive, CycloneDX SBOM, a GPG-signed `SHA256SUMS` manifest, the public release-signing key, and GitHub artifact attestations.

```bash
# First authenticate the published release key against the official repository provenance.
gh attestation verify Gharmonize-release-signing-key.asc --repo G-grbz/Gharmonize

# Import the authenticated public key and verify the signed checksum manifest.
gpg --import Gharmonize-release-signing-key.asc
gpg --verify SHA256SUMS.asc SHA256SUMS
sha256sum -c SHA256SUMS

# You can also verify any individual artifact directly against GitHub provenance.
gh attestation verify <artifact> --repo G-grbz/Gharmonize
```
