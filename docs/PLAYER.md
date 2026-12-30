# Gharmonize Player

Gharmonize Player streams the music stored on your Gharmonize server to a web
browser or the native Android client. Both clients use the same accounts,
libraries and playlists. Keep the server running while listening.

> **Try it first:** the [live Gharmonize Player demo](https://g-grbz.github.io/demo/gharmonize/)
> runs in your browser with sample data; downloads are simulated.

| Component | Where it runs | What to install |
| --- | --- | --- |
| Music server and Web Player | Your computer or server | Gharmonize desktop, a source installation or Docker |
| Android Player Client | Your phone | The `Gharmonize-Player-Client` APK from the official releases |

## Set up the server

Install and start Gharmonize using either of these guides:

- [Desktop and source installation](INSTALLATION.md)
- [Docker installation](DOCKER.md)

Packaged desktop builds include their own Node.js runtime. For a browser-only
server from an existing source checkout, install its dependencies and start it:

```bash
npm ci
npm run server
```

In Gharmonize, open **Settings → System → Gharmonize Player** and enable Player.
It is disabled by default. The Player shortcut then appears in the Classic
and YTLive interfaces.

Open the shortcut or visit `/player/` on your Gharmonize server. With the default
local server port, the address is `http://localhost:5174/player/`.

### First account and music libraries

1. Complete the first Player account setup. Your existing Gharmonize
   administrator session or administrator password authorizes this step.
2. Use the new Player account to sign in to the web and Android clients.
3. Open **Administration → Libraries** to add music folders and scan them.
   Gharmonize's download folder is included automatically.
4. Use **Administration → Users & access** to manage additional accounts, library
   access and download permissions.

Library paths refer to folders on the server. In Docker, use a mounted container
path such as `/music`, rather than the corresponding host path. The process
running Gharmonize needs read access to these folders.

### Forgotten Player password

Passwords are stored only as a hash, so an old password cannot be shown. To set
a new one, select **Forgot your password?** on the Player sign-in page, enter the
Gharmonize administrator password, choose the account and enter the new password.
The account is then signed out on all other devices, including the Android client.

The administrator password is accepted there only from the home network or the
computer running Gharmonize, and wrong attempts count together with those of the
Gharmonize sign-in. A Player administrator who is signed in can also change passwords
in **Administration → Users & access**.

### Explore from Search

Leave the search box empty on Android or the web to browse **New releases**,
**Popular** or **Moods & genres** above your search history. New music opens
singles and albums. Popular shows a chart, and the third card lets you pick
a mood or a genre from your library. Start typing to see search results.

The server loads only the selected section. When online discovery is off or
a source is unavailable, the first two cards show recent library additions
and your most played tracks. Library genres remain available.

### Artists who share a name

Music stores often put different artists with the same name on one page.
Administrators can separate them: open the artist in the Web Player and choose
**… → Separate artists with this name**. The releases are divided between two
artists automatically, by song titles, language, guest artists, record label
and (where available) Apple Music's own profiles. Unclear labels are at the top,
marked **Please check**; correct what is wrong, give each artist a short note
and save. Open a row to choose single releases. Songs, online pages and
new-release alerts then follow this choice, and so do songs added later.
**Merge into one artist** undoes it without deleting songs.

A new release from a record label you have not assigned yet is announced but
not downloaded automatically.

### What plays after the last song

When automatic continuation is on (the default), similar songs from your library
follow the last song of the queue: random songs of the same genre and by related
artists, preferring ones you have not heard, or not this week. A song picked from
the search results continues this way too, also with **Repeat all**, which repeats
lists of two or more songs. Use **Repeat one** to hear a single song again.

### Recently played tracks

The web and Android players share one list. A track appears after a reported
listen of at least 30 seconds, or half the track for songs under a minute.
If the duration is unknown, the threshold is 30 seconds. Skipping quickly or
seeking to the end leaves the previous order intact. The server applies the
same filter to existing history and keeps skip statistics.

### Smart playlists

A smart playlist picks its songs by rules and keeps itself up to date. Choose
**New smart playlist** when creating a playlist in the Web Player and combine
rules such as genre, artist, year, times played, liked or added in the last 30
days. The Android and TV apps show and play these playlists; they are edited in
the Web Player. The songs follow the likes and listening of the owner, also when
the playlist is shared. **Turn into a normal playlist** keeps the present songs
and lets you edit them by hand.

### Backups

**Administration → Server → Backups** saves accounts, likes, playlists,
listening history and settings, but no music files. A copy is made every day
and the last seven are kept; change or switch this off there. Copies are stored
in the `backups` folder of the Player data directory, on the same disk, so
download one now and then. **Restore** replaces everything with the state of the
backup and first saves the present state. Keep downloaded copies private: they
contain app passwords and the connections to Last.fm and ListenBrainz.

## Optional connections

All of these are off until an administrator switches them on under
**Administration → Server**.

### Last.fm and ListenBrainz

After **Allow sending** is on, every user can connect an account under
**Account → Listening history elsewhere**. A song counts after half of it or
four minutes, whichever comes first, if it is longer than 30 seconds. Songs wait
on the server for up to 13 days when the service cannot be reached. ListenBrainz
is free and only needs the user's token. Last.fm also needs an API key and
shared secret from the administrator, and Last.fm gives these only to accounts
with a paid Pro subscription. Keys created earlier keep working.

### Speakers and TVs

With **Allow playing on other devices**, the speaker button of the Web Player
and the title at the top of the Android player open a list of DLNA devices and
Chromecasts. The server plays the queue there, so the browser or app can be
closed; opened again, it is the remote control. Volume changes apply to the
device. The equalizer, crossfade, online previews and the Android sleep timer do
not work there.

Found devices are remembered for ten minutes, so the list opens at once; **Search
again** looks for new ones. A TV that is just waking up can take a while to
answer: the same song waits for it for about a minute. After that the queue comes
back to the browser or phone.

The device loads the music from the server, so both must be in the same home
network and the server must be reachable from it (see
[Connect devices on your home network](#connect-devices-on-your-home-network)).
Playing can only be started from the home network. Devices are not found by
themselves from inside a Docker bridge network: enter their addresses under
**Device addresses**, or use host networking.

### Other music apps (Subsonic)

With **Allow Subsonic apps**, apps that speak the Subsonic or OpenSubsonic
protocol can play from the server.

1. Open **Account → Other music apps** in the Web Player and choose **Create
   password**. It is shown only once.
2. In the app, enter the server address without `/player/`, your Player username
   and this app password. Your Player password does not work there.

The app sees the libraries your account can see. Browsing, search, streaming
with conversion, covers, lyrics, likes, playlists, play counts and the saved
queue are supported; ratings, podcasts, radio stations and shares are not. Smart
playlists are read-only. The network rules of the Player apply unchanged. Use an
`https` address away from home, as Subsonic sign-in is weak on its own.

## Connect devices on your home network

The desktop application normally listens only on its own computer. Enable
**Let devices on the home network connect** in Gharmonize's Player settings
to start the separate Player listener. Its default port is `5175`.

For example, if the server's LAN address is `192.168.1.10`:

| Client | Address |
| --- | --- |
| Browser | `http://192.168.1.10:5175/player/` |
| Android manual connection | `http://192.168.1.10:5175` |

Use your server's actual address and configured port. Allow incoming connections
to that port in the server's firewall if needed. This listener serves the Player
and its API; it does not expose the Classic downloader interface.

With Docker, the published Gharmonize port can serve the Player directly. The
default Compose configuration publishes port `5174`, so the browser address is
`http://<server-address>:5174/player/` and the Android server address is
`http://<server-address>:5174`.

## Install and pair the Android client

1. Download the `Gharmonize-Player-Client` APK from
   [official GitHub Releases](https://github.com/G-grbz/Gharmonize/releases/latest)
   and install it on your phone.
2. Connect the phone to the same home network for the initial connection.
3. In the Web Player, open **Account → Devices → Pair a phone**.
4. Open the Android app's QR scanner and scan the displayed code.

You can also enter the server address and pairing code manually, or sign in
with your Player username and password. Pairing codes expire and can be used
only once. Scanning a pairing QR with the phone's camera opens the Web Player
in the browser instead of installing the Android app.

The QR includes known server addresses. The Android client selects a reachable
address and checks again when the phone's network changes. Remote listening
requires one of the remote access options below.

### Playback

In the Web Player, open **Now Playing → Queue** to search the current queue.
For a library track, open **More options → Equalizer** and choose **Bass boost**,
**Pop**, **Rock**, **Vocals** or **Off**. The presets require Web Audio support.
Online previews bypass the equalizer.

Use **Cover style** in the Web Player account settings or Android settings to
choose **Classic** or **Full-bleed artwork**. The ring progress bar works with
the classic cover. Switching back restores your saved ring preference.

In the Android client, swipe up on the mini player or album cover to open the
queue. Swipe down from the queue sheet's handle to close it. Create playlists
from the library or save tracks, albums and the queue to an editable playlist.

The clock button beside the song title sets a sleep timer: 15 to 90 minutes or
the end of the song. The music fades out before it stops. On Android TV the
clock button in the player steps through the same choices.

Online discovery uses the enabled providers. Items already in your library play
from your server; supported unowned items may offer preview clips. Accounts with
download permission can add supported items through Gharmonize's download engine.

### Android audio settings

Open **Settings → Equalizer**. To keep a separate setup for a headset, speaker
or DAC, start playback on that output and turn on **Remember settings for this
output**. If you plug different headphones into the same DAC, select the
headphone profile again when you switch pairs.

| Control | How to use it |
| --- | --- |
| **AutoEQ · Headphones** | Search by brand or model and tap a measurement source. The app includes 78 offline profiles for 39 models. **Remove** clears the headphone correction. |
| **Basic** | Pick a preset or adjust the ten bands. Automatic headroom compensates for the largest band boost. |
| **Advanced → Parametric EQ** | Add a peak or shelf filter and set frequency, gain and Q. The switch bypasses your filters without deleting them. |
| **Advanced → ReplayGain** | Choose track or album gain. Album mode falls back to track gain. Playback level stays unchanged when the stream has no usable gain tags. |
| **Advanced → Crossfeed** | Blend low frequencies between stereo channels. The dashed line shows the direct channel response for a signal on one side. |

### Spatial Audio

Open **Settings → Equalizer → Spatial Audio** and tap a card. The intensity
slider applies when released. During playback the selected card shows
**Active** and the intensity once the audio processor has completed the
transition. A selected card alone only indicates your preference. For an
audible comparison, use a stereo recording and switch between Binaural HRTF
and Off at the same volume. Profiles with a room also change recordings
whose two channels are nearly identical. Zero and **Off · Stereo** leave the spatial
stage out of the signal path, including its level. You can still use the
other effects. **Remember settings for this output** also stores the spatial
profile and intensity.

| Profile | Sound and intended use |
| --- | --- |
| Cinema Wide | A clearly wider stage with steady vocals and a medium room, for films and concerts. |
| Resonance | A large hall with a long, soft tail for live music and orchestras. |
| Precision | Clearly wider instruments above the bass without any room, for acoustic music. |
| Immersive Bass | Boosts centered bass, reduces low-frequency stereo differences, spreads higher frequencies and adds a short room. |
| Warm Studio | Softens treble, fills out vocals and adds a small room, for jazz. |
| Reference | Gently emphasizes centered midrange for dialogue and orchestral music. The subtlest profile. |
| Binaural HRTF | Two virtual speakers at ±55° in a room, with generic measured ear responses. Intended for headphones. |

Spatial Audio works independently of the graphic EQ. It needs stereo 16-bit
or float PCM and never changes the stream rate. The six standard profiles
work at 8–384 kHz. Binaural HRTF uses native 44.1 or 48 kHz PCM. On an
unidentified USB DAC or Bluetooth A2DP connection, confirm that you are
wearing headphones. The app remembers the answer for that device until you
turn the switch off.
Built-in speakers do not enable HRTF. Unsupported formats, missing routing
information and processing limits leave the other effects available. The
screen explains why a selected profile is inactive.

HRTF replaces Crossfeed while active. Switching away restores the saved
Crossfeed setting. With Cinema Wide and Resonance, the Crossfeed cutoff
moves from 700 Hz toward 200 Hz as intensity rises. The saved mix remains
in effect for bass while more of the lower midrange stays separated.
Bit-Perfect bypasses both effects together with the rest
of the app DSP. In DSP mode the processing order is spatial audio, compatible
Crossfeed, combined preamp and ReplayGain, AutoEQ, parametric EQ, graphic EQ
and the existing limiter. **Show signal path** reports the active stages.

The **Advanced** graph shows the EQ and its preamps. Open **Show spatial
response** during playback for a separate table of the direct spatial sound
and its level, without room reflections. It shows center and stereo difference, or the two ears
for a left-only HRTF input. Magnitudes in dB do not describe timing or limiter
action. See [implementation and measurements](ANDROID_SPATIAL.md).

**Crossfade** overlaps the end of one song with the beginning of the next.
**Crossfeed** changes the stereo image within a song. You can use both together.

**Import TXT or CSV** accepts AutoEQ ParametricEQ text and Gharmonize CSV with
up to 16 filters. Review the preamp and filter count before applying the file.
Export saves your manual filters or, if there are none, the selected AutoEQ
profile. The two corrections add together, so remove the original AutoEQ
selection if you import the same profile for editing.

### USB DAC and signal path

During playback, tap **Show signal path** to see the source format, available
bitrate, active effects, limiter gain reduction, player PCM format and routed
output. A preferred device can differ from the active output.

**Show DAC capabilities** lists formats reported by Android. Tap **Read USB
capabilities** to query the DAC directly. Android may request USB permission.
The two lists can differ. The EQ processor accepts 16-bit PCM and floating-point
PCM. Device capabilities alone cannot establish the final hardware format.

Check the DAC volume before changing modes.

- **DSP** enables your saved audio processing and crossfade settings.
- **Bit-Perfect** bypasses app effects and crossfade. On Android 14 or later,
  the app requests a matching Bit-Perfect mixer configuration when available.
  Check the status under the mode buttons. Android may still process audio if
  the request is unavailable or declined.
- **USB Exclusive · AAudio** requests exclusive stereo access for this session.
  It can briefly interrupt playback. If the request fails, the app returns to
  Android audio with DSP off. Exclusive access alone cannot verify sample integrity.

## Listen away from home

Remote access is configured on the server under
**Settings → System → Gharmonize Player**. Account sign-in or device pairing is
still required after external connections are enabled.

### Tailscale

Install Tailscale on the server and phone, connect both to the same tailnet and
select **Tailscale only** in Gharmonize's external connection settings. For the
desktop server, enable the Player listener as described above. Use the server's
Tailscale address, or select it when generating a pairing QR.

### Cloudflare Tunnel

Select **Cloudflare Tunnel** in Gharmonize's external connection settings.
Gharmonize starts the tunnel for its dedicated Player endpoint.

- **Quick tunnel:** no Cloudflare account is needed. The generated address can
  change after a restart; generate a new pairing link when that happens.
- **Named tunnel:** configure your tunnel to forward to the dedicated Player
  origin on the Gharmonize server (`http://127.0.0.1:5185` by default), then
  supply its token and public HTTPS hostname in the Player settings.

The Web Player's remote access panel shows the connection status and available
addresses. Create the phone's pairing QR with an address it can reach from
outside the home network.

### Environment configuration

For deployments managed through `.env`, the basic home-network setup is:

```dotenv
GHARMONIZE_PLAYER_ENABLED=1
GHARMONIZE_PLAYER_LISTEN=1
GHARMONIZE_PLAYER_PORT=5175
GHARMONIZE_PLAYER_REMOTE_ACCESS=off
```

Restart the server after editing its active `.env` file manually.

| Variable | Purpose |
| --- | --- |
| `GHARMONIZE_PLAYER_ENABLED` | Enables the Player service |
| `GHARMONIZE_PLAYER_LISTEN` | Enables the separate Player listener |
| `GHARMONIZE_PLAYER_PORT` | Port for the separate listener |
| `GHARMONIZE_PLAYER_REMOTE_ACCESS` | `off`, `tailscale`, `tunnel` or `any`; `any` permits internet connections |
| `GHARMONIZE_PLAYER_TUNNEL_MODE` | `quick` or `token` for a named Cloudflare tunnel |
| `GHARMONIZE_PLAYER_TUNNEL_TOKEN` | Token for a named tunnel |
| `GHARMONIZE_PLAYER_TUNNEL_URL` | Public HTTPS address for a named tunnel |
| `GHARMONIZE_PLAYER_TUNNEL_PORT` | Local Player origin port for Cloudflare Tunnel; defaults to `5185` |

## Troubleshooting

- **Player shortcut is missing:** enable Player in Gharmonize settings.
- **Phone cannot connect:** use the server's LAN address rather than `localhost`;
  check the Player listener, published Docker port and firewall access.
- **Connection works at home but not on mobile data:** configure remote access
  and pair with an address reachable from outside the home network.
- **Pairing code is rejected:** generate a fresh code; previously used or expired
  codes cannot establish a new session.
- **Music is missing:** check the server-side folder path, read permissions,
  library scan and the account's library access.
- **Download controls are unavailable:** grant download permission to the Player
  account and check which online providers are enabled.
- **No speaker or TV is found:** switch the device on, check that it is in the
  server's network, and allow the server's outgoing multicast traffic. With
  Docker, enter the device address.
- **A Subsonic app cannot sign in:** use the app password from the account page
  and the address without `/player/`; a new password signs older apps out.
- **Android update will not install over an older APK:** check that both APKs
  use the same signing key. Switching from a locally signed test APK to the
  official release key requires a reinstall.

## Build the Android client from source

Use JDK 17–23 (17 recommended), Android SDK Platform 36 and the side-by-side
NDK `27.3.13750724` for the AAudio module. Install the SDK components through
Android Studio or run `sdkmanager "platforms;android-36" "ndk;27.3.13750724"`
and accept the SDK licenses. On Linux and macOS, run the build script from the
repository root.

```bash
android/scripts/build-apk.sh            # release APK
android/scripts/build-apk.sh --debug    # debug APK
```

The APK includes the [AutoEQ catalog](../android/app/src/main/assets/autoeq.txt).
Regular builds use the checked-in profiles. To refresh them manually, run
`python3 android/scripts/prepare-autoeq.py` with `curl` installed and review
the catalog and [license](../android/app/src/main/assets/licenses/AutoEq.txt) changes.

The script needs no environment set up by hand. It:

- picks a suitable JDK even when the default `java` is older or newer (it looks
  at `JAVA_HOME`, `/usr/lib/jvm`, macOS `java_home`, Android Studio's bundled
  JDK and `~/.jdks`);
- finds the Android SDK (`ANDROID_HOME`, `ANDROID_SDK_ROOT`, `sdk.dir` in
  `android/local.properties`, `~/Android/Sdk`, `~/Library/Android/sdk`),
  preferring one that already has the Android 36 platform;
- signs a release build with the release key when one is available (see below),
  otherwise with the local debug key, and says which one it used;
- prints the path of the finished APK
  (`android/app/build/outputs/apk/release/app-release.apk`).

Anything it finds can be overridden with `JAVA_HOME` / `ANDROID_HOME`, and extra
Gradle arguments follow `--`, for example `android/scripts/build-apk.sh -- --info`.

Running Gradle directly also works when `java` is JDK 17–23 and the SDK is set
through `ANDROID_HOME` or `android/local.properties`:

```bash
cd android
JAVA_HOME=/path/to/jdk-17 ./gradlew :app:assembleRelease
```

The error `Dependency requires at least JVM runtime version 11. This build uses a
Java 8 JVM` means Gradle started with an old default Java: use the script or set
`JAVA_HOME` as above. On Windows, run `gradlew.bat :app:assembleRelease` from
`android` with `JAVA_HOME` pointing at JDK 17.

### Signing

An APK only installs over an existing app signed with the same key. A release
build is signed with, in this order:

1. the key given in `GHP_KEYSTORE_FILE`, `GHP_KEYSTORE_PASSWORD`,
   `GHP_KEY_ALIAS` and `GHP_KEY_PASSWORD`;
2. `~/.gharmonize/gharmonize-player-release.jks` with the password in
   `~/.gharmonize/gharmonize-player-release.pass` (alias `gharmonize-player`), as
   created by `android/scripts/set-signing-secrets.sh` (script builds only);
3. otherwise the local debug key. Such an APK installs over APKs built on the same
   machine, not over official releases: uninstall the app first.

GitHub Actions publishes the Client APK using a persistent release key. The
required repository secrets are `ANDROID_KEYSTORE_BASE64`,
`ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` and `ANDROID_KEY_PASSWORD`.
Maintainers can configure them with
[`android/scripts/set-signing-secrets.sh`](../android/scripts/set-signing-secrets.sh).
Preserve the signing key and password together so future APKs can update the
installed app.
