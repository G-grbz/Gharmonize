# Android Spatial Audio

For setup, see [Spatial Audio in the player guide](PLAYER.md#spatial-audio).
All profiles run offline. The filters describe a fixed stereo scene without
tracking, room measurements or personalized ear models.

## Processing

Each player has its own EqualizerProcessor and two independent banks.
The Media3 processor chain handles 16-bit PCM. FloatEqOutput handles float
PCM once, retaining the processed suffix across partial AudioTrack writes.
The exclusive output stays on the existing DSP bypass path.

A stereo frame is processed as one pair. A partial frame can retain up to
seven bytes until the next input. End of stream discards a malformed final
fragment. There is no padding, resampling of the direct sound, lookahead or
added frame. The room tail ends with the stream and is not drained. Flush and Media3 stream discontinuities invalidate the stage history.
A new bank processes 20 ms of audio before a 20 ms linear transition.
Intensity interpolates between dry and wet at the input rate. At zero,
spatial processing and its gain allowance are both disabled.

For the standard profiles, mid is half the sum and side is half the
difference. Each is split in three ranges with one-pole filters at the
current PCM rate and shaped separately. Widening alone cannot change a
centered voice, which is identical in both ears and therefore stays inside
the head. Most profiles add a small room for that reason.

The room takes both channels above 200 Hz. Each channel has four wall
reflections between 5.3 and 23.7 ms. A reflection reaches the near ear first
and the other ear 0.58 ms later, duller and quieter. Eight delay lines of
23.1 to 49.7 ms with damped, energy-preserving feedback add the tail. The
left and right walls have different distances so that centered sound differs
between the ears. The room opens over 20 ms when a profile starts. Above
72 kHz it runs at a rate near 48 kHz with linear interpolation. The direct
sound always keeps the original rate.

The following values describe full intensity.

| Profile | Direct sound | Room decay |
| --- | --- | --- |
| Cinema Wide | Raise side by 80% above 260 Hz, with 25% more above 5.2 kHz. Keep mid unchanged. | 0.55 s |
| Resonance | Raise side by 35% above 210 Hz. | 1.5 s |
| Precision | Raise side by 85% above 190 Hz. Keep mid unchanged. | None |
| Immersive Bass | Raise mid bass by 95%, narrow side bass around 145 Hz and raise upper side by 60%. | 0.40 s |
| Warm Studio | Lift lower mid and soften both mid and side around 4.2 kHz. | 0.35 s |
| Reference | Emphasize centered 450 Hz–3.1 kHz content and trim side by 10%. | None |
| Binaural HRTF | Virtual speakers at ±55°, see below. | 0.45 s |

With Cinema Wide and Resonance the Crossfeed low-pass corner decreases by
5 Hz per percentage point of intensity from 700 Hz to 200 Hz. The bass mix
stays at the saved level. The dashed direct-channel curve uses this cutoff.
The processor reports the active profile and its intensity after the
transition, so a pending selection can be distinguished from active DSP.

Each profile has a fixed level, scaled by intensity, that keeps the loudness
near the original, so switching a profile does not simply sound louder or
quieter. Louder peaks are left to the soft limiter and shown by its gain
reduction meter. The preamp also accounts
for the active Crossfeed side gain and the existing graphic, AutoEQ, manual
EQ and ReplayGain settings. The optional response table evaluates an impulse
through the direct sound at the ten EQ centers, without the room or any other
effects. It runs only when expanded.

## Binaural data and processing limits

[Bill Gardner and Keith Martin, MIT Media Lab, 1994](https://sound.media.mit.edu/resources/KEMAR.html)
measured the [source responses](THIRD_PARTY_LICENSES.md#android-player-assets).
To regenerate the checked-in coefficients, download
[diffuse.zip](https://sound.media.mit.edu/resources/KEMAR/diffuse.zip), then
run `python3 android/scripts/prepare-hrtf.py /path/to/diffuse.zip` with NumPy.
Ordinary builds need neither Python nor the archive.

The script checks SHA-256 and uses `elev0/H0e055a.wav`. It mirrors the
55° measurement, normalizes the common spectral envelope, uses minimum-phase
ear magnitudes, restores the measured interaural peak offset and tapers the
last 12 taps. The delayed far ear would color centered vocals. Both ears are
divided by the third-octave envelope of that color, which keeps the
differences between the ears. Mid stays within 3 dB from 100 Hz to 12 kHz.
These are compact approximations of the measurements. The near ear begins in
frame zero. The opposite ear starts 21 frames later at 44.1 kHz or 23 frames
later at 48 kHz, approximately 0.48 ms. No common delay is applied.
HrtfSource supplies immutable kernels separately from the per-bank history.

Two 48-tap mid/side FIRs implement the symmetric four-path stereo convolution
at up to 4.608 million multiply-accumulates per second per steady-state
player, plus the room. During a bank change each player can briefly run two
kernels. Android cannot tell whether a Bluetooth A2DP or generic USB output
is a headphone. The answer given in the app is stored for that device.
The app requires a headphone route, a supported native rate, at least two
available processors and a device outside Android's low-RAM category.
If three consecutive windows of at least 100 ms each cost over 25% of
their audio duration, that stream switches out of HRTF and reports the
fallback. The saved choice is retained. Crossfeed resumes if selected.
The main stream holds this fallback until the playback service detaches.

## Measurements

Ten randomly chosen songs, 20 seconds each at 48 kHz, were rendered by the
app's SpatialProcessor at 70% intensity. Loudness and the other values use a
simplified K-weighting. Coherence between the ears is the mean of three bands
from 300 Hz to 8 kHz. It was 0.75 in the original songs and a lower value
means a more spacious sound. Change is the energy that differs from a
level-matched original.

| Profile | Change | Coherence | Loudness |
| --- | ---: | ---: | ---: |
| Cinema Wide | −11.2 dB | 0.59 | −0.6 dB |
| Resonance | −8.4 dB | 0.61 | −0.6 dB |
| Precision | −18.3 dB | 0.58 | −0.5 dB |
| Immersive Bass | −12.2 dB | 0.63 | −0.6 dB |
| Warm Studio | −13.3 dB | 0.75 | −0.4 dB |
| Reference | −21.1 dB | 0.83 | −0.3 dB |
| Binaural HRTF | −9.8 dB | 0.69 | −0.7 dB |

The soft limiter touched about 0.4 to 1% of the samples on average. In the
loudest song its difference stayed at least 28 dB below the music, or 23 dB
with Immersive Bass.

On OpenJDK 17 on an Intel i7-7700HQ the spatial stage alone took a median of
about 5 ms per second of 48 kHz audio for profiles with a room, 0.6 ms without
one and 9.4 ms for Binaural HRTF. It has not been measured on a phone. The
room uses 196,608 bytes per bank and allocates them when a profile that needs
it is first used. With Spatial off nothing is allocated or processed.

## Playback checks and limits

With the updated profiles, the 48 kHz PCM16 test used a 500 Hz tone in
the left channel with strong Crossfeed and a manual PEQ band. At full
intensity Cinema Wide raises the side-to-mid ratio by more than 4 dB.
Switching back to Off restored the original ratio within 0.01 dB.
This measures channel separation for that input, not perceived loudness.

During MP3 playback on the emulator, closing the player using its close
button, Android Back or a round trip through the equalizer preserved both
the bottom of the home list and the horizontal shelf offset. The home
feed loaded once. The settings list retained its position as well.

These checks were made during development, before the final tuning of the
profiles. On the Android 15 emulator, playback advanced through three 48 kHz stereo
MP3s with a four-second crossfade, strong Crossfeed and spatial processing.
The media session reported each new item as playing and the UI showed
the final title. The English light and Turkish dark screens were exercised.
Separate runs covered pause and resume, background and screen-off playback,
consecutive items without crossfade, a 48 to 44.1 kHz change, previous and
next, seeking while paused, clearing upcoming items and stopping. Speaker
fallback showed HRTF as inactive and left the selected Crossfeed active.

Android MediaMetrics reported 6 underruns on one 48 kHz AudioTrack during
the first mixed-rate run, while a release build was running. Repeated stop
and flush reports for the same track are counted once. With the build
finished, matched runs of the same pause, resume, screen-off and rate-change
sequence reported 0 underruns with Spatial off and 0 with Resonance enabled.
The cause of the first result remains uncertain. Processor-only benchmarks
cannot measure AudioTrack underruns.

Physical phone power use, long-term thermal behavior, headphone listening,
Bluetooth and USB handoffs, exclusive output, hardware latency, sample-exact
gapless joins and end-to-end bit integrity require device testing.
