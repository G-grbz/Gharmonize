# Third-Party Licenses

Gharmonize bundles several third-party command-line tools in its desktop and Docker builds. These tools are **not** licensed under the Gharmonize project license (see [LICENSE.md](LICENSE.md)) — they keep their own original licenses.

---

## Bundled Tools

| Tool | License |
| --- | --- |
| FFmpeg / FFprobe | GNU GPL / LGPL (depending on the specific build) |
| MKVToolNix (`mkvmerge`, `mkvextract`, `mkvinfo`, `mkvpropedit`) | GNU General Public License v2 (GPLv2) |
| yt-dlp | The Unlicense (public domain) |
| deno | MIT License |

## Android Player assets

The Android APK bundles a selection of AutoEQ headphone profiles. The
[AutoEQ license and source revision](../android/app/src/main/assets/licenses/AutoEq.txt)
are included in the APK under `assets/licenses/AutoEq.txt`.

The Android binaural filters derive from Bill Gardner and Keith Martin,
[HRTF Measurements of a KEMAR Dummy-Head Microphone](https://sound.media.mit.edu/resources/KEMAR.html),
MIT Media Lab, 1994. Copyright 1994 by the MIT Media Laboratory. The
authors permit free use with attribution for research or commercial use.
The APK includes the [attribution and terms](../android/app/src/main/assets/licenses/KEMAR.txt).
The [offline preparation script](../android/scripts/prepare-hrtf.py) verifies
the original archive and derives two rate-specific sets of stereo filters.

---

## License Text Locations

Detailed license texts are included in the distributed builds under:

- `build/licenses/FFmpeg-LICENSE.txt`
- `build/licenses/MKVToolNix-GPLv2.txt`
- `build/licenses/yt-dlp-Unlicense.txt`
- `build/licenses/Deno-LICENSE.txt`

Additional license details are also available in `THIRD_PARTY_LICENSES.md` at the project root.
