#!/usr/bin/env python3
"""Builds the boss-fight music for Hartlof The Bull, fully synthesized in code.

An original composition: no samples, no recordings, nothing downloaded. Every sound (war drums, strings, brass,
choir, bells, anvils, the bit-crushed "binary" percussion) is made here from sine waves and noise with numpy.

Run with any Python 3 that has numpy (Blender's works; no scipy needed):
  /Applications/Blender.app/Contents/Resources/4.3/python/bin/python3.11 tools/build-boss-theme.py \
      client/public/audio/music/boss
It writes WAVs next to the outputs, converts each to AAC (.m4a) with macOS afconvert, deletes the WAVs, decodes the
m4a files again to measure where the loop and the intro's hit really landed, and writes boss-music.json.

The piece: 150 BPM (a bar is 1.6 s), D minor with a Phrygian edge (Eb and Bb colour), 16 bars (25.6 s) in four
4-bar phrases that grow in strength:
  1. the motif: a brass call (D D F A G Eb, syncopated 3+3+2) answered by the choir;
  2. the call again over darker harmony (Dm Eb Gm A);
  3. roles swap: the choir sings the call on "oh", the brass answers;
  4. both together, an octave up, with a drum roll back into the top.
Chords per bar: Dm Dm Bb A | Dm Eb Gm A | Bb C Dm Eb | Dm Eb Bb A.

Layers, sample-locked and the same length (0.5 s pre-roll + 25.6 s loop + 0.5 s post-roll, a copy of the loop's
start, so AAC's priming delay can never put a seam inside loopStart..loopEnd):
  boss-low   o-daiko on 1 and the "and" of 2, sub-bass, low brass drones
  boss-main  mid taiko, frame drum, anvils, tom rolls into every 4th bar, string ostinato in 16ths, brass stabs,
             the brass motif
  boss-high  choir (4 parts, "ah"/"oh", swelling every 4 bars, answering the brass), high string tremolo, bells
  boss-p2    phase two: double-time toms, snare rolls, overdriven brass an octave up, choir an octave up at full
             strength, bit-crushed binary percussion (the bits of "BULL"), a riser into every 4th bar
One-shots: boss-intro (2-bar build into a big hit on the loop's first downbeat), boss-stinger-stun (1.5 s),
boss-outro (6 s dark tail), boss-victory (7 s, resolving to D major).

The loop is rendered on a circle: notes and reverb tails that run past the end wrap round to the start, so the loop
point is seamless by construction. All four layers share one gain and one peak limiter envelope, computed from the
sums that can actually play together, so any mix of them stays under -1 dBFS.
"""
import json
import os
import subprocess
import sys
import wave

import numpy as np

SR = 44100
BPM = 150
STEP = SR * 60 // BPM // 4          # a 16th note: 4410 samples (0.1 s)
BAR = 16 * STEP                     # 70560 samples (1.6 s)
BARS = 16
N = BARS * BAR                      # 1,128,960 samples (25.6 s)
PRE = SR // 2                       # 0.5 s pre-roll and post-roll
TARGET_RMS_DB = -16.0               # the full mix (all four layers)
PEAK_DB = -1.2                      # summed peak ceiling, a little under -1 dBFS for the AAC encoder's overshoot

RNG = np.random.default_rng(150)


# ---------------------------------------------------------------------------------------------- basics

def midi_hz(m):
    return 440.0 * 2.0 ** ((m - 69) / 12.0)


def db(x):
    return 10.0 ** (x / 20.0)


def times(n):
    return np.arange(n) / SR


class Bus:
    """A stereo buffer. A circular bus wraps anything that runs past its end back to the start (for the loop)."""

    def __init__(self, n, circular):
        self.n = n
        self.circular = circular
        self.x = np.zeros((2, n))

    def add(self, start, sig, pan=0.0, gain=1.0):
        """Adds a mono (n,) or stereo (2, n) signal at a sample index, with constant-power pan -1..1."""
        if sig.ndim == 1:
            angle = (pan + 1) * np.pi / 4
            sig = np.vstack([sig * np.cos(angle) * 1.4142, sig * np.sin(angle) * 1.4142])
        sig = sig * gain
        length = sig.shape[1]
        start = int(start)
        if self.circular:
            pos = 0
            while pos < length:
                at = (start + pos) % self.n
                take = min(length - pos, self.n - at)
                self.x[:, at:at + take] += sig[:, pos:pos + take]
                pos += take
        else:
            if start >= self.n:
                return
            if start < 0:
                sig = sig[:, -start:]
                start = 0
            take = min(sig.shape[1], self.n - start)
            self.x[:, start:start + take] += sig[:, :take]


def env_adsr(n, attack, release, hold_level=1.0, decay=None):
    """Attack and release in seconds; optional exponential decay time constant over the body."""
    t = times(n)
    e = np.ones(n) * hold_level
    if decay:
        e = hold_level * np.exp(-t / decay)
    a = max(1, int(attack * SR))
    e[:a] *= np.linspace(0, 1, a) ** 1.5
    r = min(n, max(1, int(release * SR)))
    e[n - r:] *= np.linspace(1, 0, r) ** 2
    return e


def fft_filter(x, response):
    """Filters a 1D signal by a magnitude response function of frequency (Hz). Zero phase."""
    n = len(x)
    spec = np.fft.rfft(x)
    f = np.fft.rfftfreq(n, 1 / SR)
    return np.fft.irfft(spec * response(f), n)


def lowpass_resp(fc, order=2):
    return lambda f: 1.0 / np.sqrt(1.0 + (f / fc) ** (2 * order))


def highpass_resp(fc, order=2):
    return lambda f: 1.0 / np.sqrt(1.0 + (fc / np.maximum(f, 1e-3)) ** (2 * order))


def band_resp(lo, hi, order=2):
    return lambda f: lowpass_resp(hi, order)(f) * highpass_resp(lo, order)(f)


def noise(n):
    return RNG.standard_normal(n)


def onepole_lp(x, fc_series):
    """A one-pole low-pass whose cutoff (Hz) can change every sample. A Python loop, so keep it short."""
    a = np.exp(-2 * np.pi * np.asarray(fc_series) / SR)
    if a.ndim == 0:
        a = np.full(len(x), float(a))
    y = np.empty_like(x)
    s = 0.0
    for i in range(len(x)):
        s = (1 - a[i]) * x[i] + a[i] * s
        y[i] = s
    return y


# ------------------------------------------------------------------------------------- additive voices

def additive(freq, amp_of_harmonic, n, max_hz=9000.0, phase=None):
    """Sum of harmonics of a frequency track. freq: (n,) Hz. amp_of_harmonic(k, fk_mean) -> scalar or (n,) array."""
    if np.isscalar(freq):
        freq = np.full(n, float(freq))
    ph = 2 * np.pi * np.cumsum(freq) / SR + (RNG.uniform(0, 2 * np.pi) if phase is None else phase)
    z = np.exp(1j * ph)
    zk = np.ones(n, dtype=complex)
    out = np.zeros(n)
    f_mean = float(np.mean(freq))
    k = 1
    while k * f_mean < max_hz and k < 120:
        zk = zk * z
        a = amp_of_harmonic(k, k * f_mean)
        out += a * zk.imag
        k += 1
    return out


def saw_voice(f0, n, cutoff, detune_cents=0.0, scoop=0.0, vibrato=0.0, order=2, max_hz=9000.0):
    """A band-limited saw through a (possibly moving) low-pass. cutoff: Hz scalar or (n,) array."""
    t = times(n)
    f = f0 * 2 ** (detune_cents / 1200.0) * np.ones(n)
    if scoop:
        f *= 2 ** (-scoop * np.exp(-t / 0.03) / 1200.0)
    if vibrato:
        f *= 1 + vibrato * np.sin(2 * np.pi * 5.3 * t + RNG.uniform(0, 6.28)) * np.clip(t / 0.4, 0, 1)
    cut = cutoff if np.isscalar(cutoff) else np.asarray(cutoff)

    def amp(k, fk):
        return (1.0 / k) / np.sqrt(1.0 + (fk / cut) ** (2 * order))

    return additive(f, amp, n, max_hz=max_hz)


# Vowel formants: (freq, dB, bandwidth) for five formants, per voice part.
FORMANTS = {
    ('bass', 'a'): [(600, 0, 60), (1040, -7, 70), (2250, -9, 110), (2450, -9, 120), (2750, -20, 130)],
    ('bass', 'o'): [(400, 0, 40), (750, -11, 80), (2400, -21, 100), (2600, -20, 120), (2900, -40, 120)],
    ('tenor', 'a'): [(650, 0, 80), (1080, -6, 90), (2650, -7, 120), (2900, -8, 130), (3250, -22, 140)],
    ('tenor', 'o'): [(400, 0, 40), (800, -10, 80), (2600, -12, 100), (2800, -12, 120), (3000, -26, 120)],
    ('alto', 'a'): [(800, 0, 80), (1150, -4, 90), (2800, -20, 120), (3500, -36, 130), (4950, -60, 140)],
    ('alto', 'o'): [(450, 0, 70), (800, -9, 80), (2830, -16, 100), (3500, -28, 130), (4950, -55, 135)],
    ('soprano', 'a'): [(800, 0, 80), (1150, -6, 90), (2900, -32, 120), (3900, -20, 130), (4950, -50, 140)],
    ('soprano', 'o'): [(450, 0, 70), (800, -11, 80), (2830, -22, 100), (3800, -22, 130), (4950, -50, 135)],
}


def formant_curve(part, vowel):
    table = FORMANTS[(part, vowel)]

    def curve(f):
        f = np.asarray(f, dtype=float)
        total = np.zeros_like(f)
        for fc, gain, bw in table:
            half = bw * 0.9
            total = total + db(gain) / (1.0 + ((f - fc) / half) ** 2)
        return total + 0.004

    return curve


def choir_voice(f0, n, part, vowel, brightness=1.0):
    """One singer: a glottal-like source (harmonics falling 12 dB/oct) shaped by the vowel's formants, with vibrato."""
    t = times(n)
    rate = RNG.uniform(4.6, 5.8)
    depth = RNG.uniform(0.004, 0.007)
    drift = 1 + 0.0025 * np.sin(2 * np.pi * RNG.uniform(0.2, 0.5) * t + RNG.uniform(0, 6.28))
    vib = 1 + depth * np.sin(2 * np.pi * rate * t + RNG.uniform(0, 6.28)) * np.clip(t / 0.5, 0, 1)
    f = f0 * 2 ** (RNG.uniform(-7, 7) / 1200.0) * vib * drift
    curve = formant_curve(part, vowel)
    tilt = 1.0 if brightness >= 1 else brightness

    def amp(k, fk):
        return (1.0 / k ** (1.15 / max(0.6, tilt))) * curve(fk)

    voice = additive(f, amp, n, max_hz=5200.0)
    # Breath: a little noise through the same formants.
    breath = fft_filter(noise(n), lambda fr: curve(fr) * highpass_resp(400)(fr)) * 0.025
    return voice + breath


# ------------------------------------------------------------------------------------------- drums

def membrane(f0, decay, drop=1.6, drop_time=0.014, slap=0.35, slap_bright=2500, length=None, modes=True):
    """A pitched drum skin: sine with a fast pitch drop, a second mode, and a noise slap from the stick."""
    n = int((length or decay * 6) * SR)
    t = times(n)
    f = f0 * (1 + drop * np.exp(-t / drop_time))
    ph = 2 * np.pi * np.cumsum(f) / SR
    body = np.sin(ph) * np.exp(-t / decay)
    if modes:
        body += 0.35 * np.sin(ph * 1.59 + 0.4) * np.exp(-t / (decay * 0.45))
        body += 0.16 * np.sin(ph * 2.14 + 1.1) * np.exp(-t / (decay * 0.25))
    s = fft_filter(noise(n), band_resp(slap_bright * 0.25, slap_bright)) * np.exp(-t / 0.012)
    s /= max(1e-9, np.abs(s).max())
    out = body + slap * s
    out[: int(0.0015 * SR)] *= np.linspace(0, 1, int(0.0015 * SR))
    out = np.tanh(out * 1.6) / np.tanh(1.6)
    return out


def metal(f0, decay, partials=(1.0, 2.76, 5.40, 8.93, 13.34), click=0.4):
    """An anvil or a struck bar: inharmonic partials, the higher ones dying sooner, and a click."""
    n = int(decay * 5 * SR)
    t = times(n)
    out = np.zeros(n)
    for i, p in enumerate(partials):
        out += np.sin(2 * np.pi * f0 * p * t + RNG.uniform(0, 6.28)) * np.exp(-t / (decay / (1 + i * 0.9))) / (1 + i * 0.5)
    c = fft_filter(noise(n), highpass_resp(3000)) * np.exp(-t / 0.004)
    out = out / np.abs(out).max() + click * c / max(1e-9, np.abs(c).max())
    return out


def bell(f0, decay=2.8):
    ratios = [0.5, 1.0, 1.183, 1.506, 2.0, 2.514, 2.662, 3.011, 4.166]
    gains = [0.5, 1.0, 0.55, 0.45, 0.6, 0.3, 0.25, 0.2, 0.12]
    n = int(decay * 2.4 * SR)
    t = times(n)
    out = np.zeros(n)
    for i, (r, g) in enumerate(zip(ratios, gains)):
        out += g * np.sin(2 * np.pi * f0 * r * t + RNG.uniform(0, 6.28)) * np.exp(-t / (decay / (1 + 0.35 * i)))
    out[: 40] *= np.linspace(0, 1, 40)
    return out / np.abs(out).max()


def snare(decay=0.14, tone=190):
    n = int(decay * 5 * SR)
    t = times(n)
    body = np.sin(2 * np.pi * tone * t * (1 + 0.4 * np.exp(-t / 0.01))) * np.exp(-t / (decay * 0.5))
    rattle = fft_filter(noise(n), band_resp(1200, 7500)) * np.exp(-t / decay)
    rattle /= np.abs(rattle).max()
    out = 0.55 * body + rattle
    return out / np.abs(out).max()


def crash(decay=2.2):
    n = int(decay * 3 * SR)
    t = times(n)
    out = fft_filter(noise(n), lambda f: highpass_resp(2500, 1)(f) * lowpass_resp(12000, 1)(f))
    out *= np.exp(-t / decay) * (1 - np.exp(-t / 0.002))
    return out / np.abs(out).max()


def boom(n_sec=3.0, f0=34):
    """A cinematic low hit: a deep falling sine under the drums."""
    n = int(n_sec * SR)
    t = times(n)
    f = f0 * (1 + 2.0 * np.exp(-t / 0.05))
    out = np.sin(2 * np.pi * np.cumsum(f) / SR) * np.exp(-t / (n_sec * 0.3))
    return np.tanh(out * 2) / np.tanh(2)


# Cache rendered hits: the same drum is reused with a few variants.
_cache = {}


def cached(key, make, variants=3):
    if key not in _cache:
        _cache[key] = [make() for _ in range(variants)]
    return _cache[key][RNG.integers(0, len(_cache[key]))]


# ------------------------------------------------------------------------------------------- the score

CHORD_NAMES = ['Dm', 'Dm', 'Bb', 'A', 'Dm', 'Eb', 'Gm', 'A', 'Bb', 'C', 'Dm', 'Eb', 'Dm', 'Eb', 'Bb', 'A']
ROOT = {'Dm': 38, 'Bb': 34, 'A': 33, 'Eb': 39, 'Gm': 31, 'C': 36}          # bass register (D2 = 38)
# Choir voicings: bass, tenor, alto, soprano.
VOICING = {
    'Dm': [50, 57, 65, 69],
    'Bb': [46, 53, 62, 70],
    'Gm': [43, 55, 62, 70],
    'A': [45, 57, 64, 73],
    'Eb': [51, 58, 67, 70],
    'C': [48, 55, 64, 72],
}
# Brass stab voicings (low-mid).
STAB = {
    'Dm': [50, 57, 62, 65],
    'Bb': [46, 53, 58, 62],
    'Gm': [43, 50, 55, 58],
    'A': [45, 52, 57, 61],
    'Eb': [51, 58, 63, 67],
    'C': [48, 55, 60, 64],
}
# The motif, in (step, length in 16ths, midi). 3+3+2 syncopation, then a climb and a Phrygian fall.
CALL_A = [(0, 2, 62), (3, 2, 62), (6, 2, 65), (8, 3, 69), (11, 1, 67), (12, 4, 63)]
CALL_B = [(0, 2, 62), (3, 2, 62), (6, 2, 65), (8, 3, 70), (11, 1, 69), (12, 4, 65)]
CALL_C = [(0, 2, 62), (3, 2, 62), (6, 2, 65), (8, 3, 70), (11, 1, 69), (12, 4, 67)]
CALL_TOP = [(0, 2, 74), (3, 2, 74), (6, 2, 77), (8, 3, 81), (11, 1, 79), (12, 4, 75)]
CALL_TOP_B = [(0, 2, 74), (3, 2, 74), (6, 2, 77), (8, 3, 82), (11, 1, 81), (12, 2, 79), (14, 2, 73)]
# Phrase dynamics (the piece grows every 4 bars) and the swell inside each phrase.
PHRASE_DYN = [0.78, 0.88, 0.84, 1.0]


def dyn(bar):
    return PHRASE_DYN[bar // 4] * (0.9 + 0.1 * (bar % 4) / 3)


def neighbor(chord):
    return 1 if chord in ('Dm', 'A') else 2


# --------------------------------------------------------------------------------------- instruments

def taiko_big():
    return membrane(52, 0.42, drop=1.2, drop_time=0.02, slap=0.25, slap_bright=1600)


def taiko_mid():
    return membrane(96, 0.22, drop=1.4, drop_time=0.012, slap=0.5, slap_bright=3200)


def tom(f):
    return membrane(f, 0.16, drop=1.0, drop_time=0.01, slap=0.45, slap_bright=4000)


def frame_drum():
    return membrane(170, 0.09, drop=0.8, drop_time=0.006, slap=0.9, slap_bright=6000)


def anvil():
    return metal(1180, 0.32)


def string_note(m, steps, accent):
    n = steps * STEP + int(0.06 * SR)
    sig = np.zeros(n)
    for cents, pan_w in ((-9, 0.9), (0, 1.0), (8, 0.9)):
        sig += saw_voice(midi_hz(m), n, cutoff=2100 + 2000 * accent, detune_cents=cents, max_hz=7000) * pan_w
    e = env_adsr(n, 0.006, 0.05, decay=0.18 + 0.1 * accent)
    return sig * e / 3


def brass_note(m, length_s, vel, drive=0.0, bright=1.0):
    """A brass section note: three detuned saws through a low-pass whose cutoff jumps on the attack and falls."""
    n = int(length_s * SR) + int(0.12 * SR)
    t = times(n)
    cutoff = (500 + 900 * vel) * bright + (2600 * vel * bright) * np.exp(-t / 0.09)
    sig = np.zeros(n)
    for cents in (-7, 0, 7):
        sig += saw_voice(midi_hz(m), n, cutoff=cutoff, detune_cents=cents + RNG.uniform(-2, 2), scoop=25, vibrato=0.002,
                         max_hz=8000)
    e = env_adsr(n, 0.012, 0.11)
    body = np.ones(n)
    body[: int(0.06 * SR)] += 0.6 * np.exp(-t[: int(0.06 * SR)] / 0.025)
    sig = sig * e * body / 3
    if drive > 0:
        sig = np.tanh(sig * (1 + drive * 4)) / np.tanh(1 + drive * 4) * 0.6
    return sig


def sub_note(m, n):
    t = times(n)
    f = midi_hz(m)
    s = np.sin(2 * np.pi * f * t) + 0.25 * np.sin(4 * np.pi * f * t) + 0.5 * np.sin(np.pi * f * t)
    return s * env_adsr(n, 0.01, 0.1)


def drone_note(m, n, swell):
    t = times(n)
    sig = np.zeros(n)
    for cents in (-6, 0, 6):
        sig += saw_voice(midi_hz(m), n, cutoff=320 + 260 * swell, detune_cents=cents, max_hz=2500)
    return sig * env_adsr(n, 0.25, 0.25) / 3 * (0.75 + 0.25 * np.clip(t / (n / SR), 0, 1) * swell)


def choir_chord(notes, n, vowel, swell_shape, bright=1.0, singers=2, parts=('bass', 'tenor', 'alto', 'soprano')):
    """A 4-part choir chord in stereo: singers spread left and right. swell_shape: (n,) amplitude."""
    out = np.zeros((2, n))
    for part, m in zip(parts, notes):
        for s in range(singers):
            pan = (s / max(1, singers - 1) - 0.5) * 0.8 + {'bass': -0.15, 'tenor': 0.2, 'alto': -0.25, 'soprano': 0.25}[part]
            v = choir_voice(midi_hz(m), n, part, vowel, brightness=bright)
            # Every singer at the same loudness, so no chord or vowel jumps out of the mix.
            v = v / (np.sqrt(np.mean(v ** 2)) + 1e-9) * 0.3
            angle = (np.clip(pan, -1, 1) + 1) * np.pi / 4
            out[0] += v * np.cos(angle)
            out[1] += v * np.sin(angle)
    return out * swell_shape / (len(notes) * singers) * 2.2


def tremolo_note(m, n):
    t = times(n)
    sig = np.zeros(n)
    for cents in (-6, 6):
        sig += saw_voice(midi_hz(m), n, cutoff=3800, detune_cents=cents, max_hz=9000)
    trem = 0.55 + 0.45 * np.abs(np.sin(np.pi * 20 * t + 0.3))     # 32nd-note bowing at 150 BPM
    return sig * trem * env_adsr(n, 0.05, 0.1) / 2


def crush(x, hold=6, bits=4):
    """Sample-rate and bit-depth reduction: the 'binary' sound."""
    y = np.repeat(x[::hold], hold)[: len(x)]
    q = 2 ** (bits - 1)
    return np.round(y * q) / q


def binary_blip(bit, vel):
    n = int(0.09 * SR)
    t = times(n)
    if bit:
        f = 1760 * (1 + 0.5 * np.exp(-t / 0.01))
        s = np.sign(np.sin(2 * np.pi * np.cumsum(f) / SR)) * np.exp(-t / 0.03)
        s += 0.6 * fft_filter(noise(n), highpass_resp(5000)) * np.exp(-t / 0.008)
    else:
        f = 330 * (1 + 1.5 * np.exp(-t / 0.006))
        s = np.sign(np.sin(2 * np.pi * np.cumsum(f) / SR)) * np.exp(-t / 0.018)
    return crush(s * vel, hold=5 if bit else 8, bits=3 if bit else 4)


def riser(seconds):
    n = int(seconds * SR)
    t = times(n)
    shape = (t / seconds) ** 2.2
    nz = noise(n)
    out = onepole_lp(nz, 300 + 9000 * shape) * shape
    f = 180 * 2 ** (3.2 * t / seconds)
    tone = np.sin(2 * np.pi * np.cumsum(f) / SR) * shape * 0.35
    out = out / max(1e-9, np.abs(out).max()) + tone
    out[-int(0.01 * SR):] *= np.linspace(1, 0, int(0.01 * SR))
    return out


# ------------------------------------------------------------------------------------------- reverb

def make_ir(seconds=2.4, predelay=0.02, bright=6000, seed=7):
    rng = np.random.default_rng(seed)
    n = int(seconds * SR)
    t = times(n)
    out = np.zeros((2, n + int(predelay * SR)))
    for ch in range(2):
        nz = rng.standard_normal(n) * np.exp(-t * 6.9 / seconds)
        nz = fft_filter(nz, lambda f: lowpass_resp(bright, 1)(f) * highpass_resp(120, 1)(f))
        # early reflections
        for d, g in ((0.011, 0.5), (0.019, 0.35), (0.031, 0.3), (0.047, 0.2)):
            k = int((d + ch * 0.003) * SR)
            nz[k] += g * 4
        out[ch, int(predelay * SR):] = nz
    return out / np.sqrt((out ** 2).sum() / 2)


def convolve(bus_x, ir, circular):
    """FFT convolution. Circular for the loop (tails wrap round), linear for one-shots."""
    n = bus_x.shape[1]
    out = np.zeros_like(bus_x)
    if circular:
        size = n
        for ch in range(2):
            h = np.zeros(size)
            h[: min(size, ir.shape[1])] = ir[ch, : min(size, ir.shape[1])]
            out[ch] = np.fft.irfft(np.fft.rfft(bus_x[ch]) * np.fft.rfft(h), size)
    else:
        size = 1 << int(np.ceil(np.log2(n + ir.shape[1])))
        for ch in range(2):
            y = np.fft.irfft(np.fft.rfft(bus_x[ch], size) * np.fft.rfft(ir[ch], size), size)
            out[ch] = y[:n]
    return out


IR_HALL = None


def hall():
    global IR_HALL
    if IR_HALL is None:
        IR_HALL = make_ir()
    return IR_HALL


class Layer:
    """A dry bus and a reverb send bus."""

    def __init__(self, n, circular):
        self.dry = Bus(n, circular)
        self.wet = Bus(n, circular)
        self.circular = circular

    def add(self, start, sig, pan=0.0, gain=1.0, send=0.2):
        self.dry.add(start, sig, pan, gain)
        if send > 0:
            self.wet.add(start, sig, pan, gain * send)

    def mix(self, wet_gain=0.5, glue=1.0):
        out = self.dry.x + wet_gain * convolve(self.wet.x, hall(), self.circular)
        if glue > 0:
            peak = np.abs(out).max() + 1e-9
            out = np.tanh(out / peak * glue) / np.tanh(glue) * peak
        return out


# -------------------------------------------------------------------------------------- the layers

def at(bar, step=0):
    return bar * BAR + step * STEP


def render_low():
    L = Layer(N, True)
    for bar in range(BARS):
        d = dyn(bar)
        chord = CHORD_NAMES[bar]
        fill = bar % 4 == 3
        # O-daiko on 1 and the "and" of 2; the 4th bar of each phrase adds more.
        hits = [(0, 1.0), (6, 0.85)]
        if fill:
            hits += [(8, 0.7), (11, 0.75), (14, 0.9)]
        elif bar % 2 == 1:
            hits += [(10, 0.55)]
        for step, v in hits:
            L.add(at(bar, step), cached('big', taiko_big), pan=0.0, gain=0.9 * v * d, send=0.18)
        # Sub-bass: root, pumping a little after each big hit.
        n = BAR
        sub = sub_note(ROOT[chord], n)
        t = times(n)
        pump = np.ones(n)
        for step, v in hits:
            k = step * STEP
            pump[k:] *= 1 - 0.45 * np.exp(-(t[k:] - t[k]) / 0.12)
        L.add(at(bar), sub * pump, gain=0.55 * d, send=0.0)
        # Low brass drones (root and fifth), swelling through each phrase.
        swell = (bar % 4 + 1) / 4
        for m, pan in ((ROOT[chord] + 12, -0.3), (ROOT[chord] + 19, 0.3)):
            L.add(at(bar), drone_note(m, BAR + int(0.2 * SR), swell), pan=pan, gain=0.34 * d, send=0.35)
    # The roll's last big hit into the top: a deep boom on bar 16's last beat.
    L.add(at(15, 12), boom(1.2, 40), gain=0.5, send=0.2)
    return L.mix(wet_gain=0.45, glue=1.2)


TAIKO_MID = {0: 1.0, 3: 0.55, 6: 0.9, 8: 0.8, 10: 0.5, 11: 0.6, 12: 0.9, 14: 0.7, 15: 0.35}


def render_main():
    L = Layer(N, True)
    for bar in range(BARS):
        d = dyn(bar)
        chord = CHORD_NAMES[bar]
        phrase, pos = divmod(bar, 4)
        fill = pos == 3
        # --- drums
        for step, v in TAIKO_MID.items():
            if fill and step >= 8:
                continue
            L.add(at(bar, step), cached('mid', taiko_mid, 4), pan=-0.25 + 0.5 * (step % 2), gain=0.55 * v * d, send=0.2)
        for step in (4, 12):
            L.add(at(bar, step), cached('frame', frame_drum, 4), pan=0.15, gain=0.42 * d, send=0.25)
        if bar % 2 == 1 or phrase == 3:
            L.add(at(bar, 12), cached('anvil', anvil, 2), pan=0.35, gain=0.17 * d, send=0.3)
        if pos == 0:
            L.add(at(bar, 0), cached('crash', crash, 2), pan=-0.2, gain=0.10 * d, send=0.3)
        if fill:
            # Tom roll down the kit, 16ths then 32nds, growing.
            toms = [150, 150, 125, 125, 105, 105, 88, 88]
            for i, f in enumerate(toms):
                v = 0.5 + 0.5 * i / 7
                L.add(at(bar, 8 + i), cached(('tom', f), lambda f=f: tom(f), 3), pan=0.4 - 0.1 * i, gain=0.5 * v * d, send=0.2)
            for i in range(8):
                L.add(at(bar, 12) + i * STEP // 2, cached('snare', snare, 4), pan=-0.1, gain=(0.12 + 0.05 * i) * d, send=0.2)
        # --- string ostinato in 16ths (low strings plus a softer octave below)
        root = ROOT[chord] + 12
        nb = neighbor(chord)
        pattern = [0, 0, 7, 0, nb, 0, 7, 0, 0, 0, 7, 0, 12, 7, nb, 0]
        accents = {0: 1.0, 3: 0.9, 6: 0.9, 10: 0.8, 12: 0.85, 14: 0.8}
        for step, iv in enumerate(pattern):
            acc = accents.get(step, 0.45)
            note = cached(('str', root + iv, acc), lambda m=root + iv, a=acc: string_note(m, 1, a), 2)
            L.add(at(bar, step), note, pan=-0.35, gain=0.28 * acc * d, send=0.25)
            if step % 2 == 0:
                low = cached(('str', root + iv - 12, acc), lambda m=root + iv - 12, a=acc: string_note(m, 1, a), 2)
                L.add(at(bar, step), low, pan=0.3, gain=0.2 * acc * d, send=0.2)
        # --- brass: the call (bars 1 and 3 of phrases 1, 2 and 4), answers in phrase 3, stabs everywhere else
        call = None
        if phrase in (0, 1) and pos in (0, 2):
            call = CALL_A if pos == 0 else (CALL_B if phrase == 0 else CALL_C)
        elif phrase == 3 and pos in (0, 2):
            call = CALL_A if pos == 0 else CALL_C
        if call:
            for step, length, m in call:
                for octave, pan, g in ((0, -0.15, 1.0), (-12, 0.2, 0.55)):
                    note = brass_note(m + octave, length * STEP / SR, 0.9 * d)
                    L.add(at(bar, step), note, pan=pan, gain=0.4 * g * d, send=0.3)
            stabs = [14]
        elif phrase == 2 and pos in (1, 3):
            # The brass answers the choir's call: three hits and a falling line.
            stabs = [0, 3, 6]
            for step, m in ((10, 69), (11, 67), (12, 65), (14, 62)):
                L.add(at(bar, step), brass_note(m, 0.2 if step < 14 else 0.3, 0.85 * d), pan=-0.1, gain=0.36 * d, send=0.3)
        else:
            stabs = [3, 6, 11, 14] if pos in (1, 3) else [6, 14]
        for step in stabs:
            for i, m in enumerate(STAB[chord]):
                note = cached(('stab', m), lambda m=m: brass_note(m, 0.14, 0.85), 2)
                L.add(at(bar, step), note, pan=-0.3 + 0.2 * i, gain=0.16 * d, send=0.3)
    return L.mix(wet_gain=0.5, glue=1.3)


def render_high():
    L = Layer(N, True)
    for bar in range(BARS):
        d = dyn(bar)
        chord = CHORD_NAMES[bar]
        phrase, pos = divmod(bar, 4)
        vowel = 'a' if phrase in (0, 1, 3) else 'o'
        voicing = VOICING[chord]
        n = BAR + int(0.5 * SR)
        t = times(n)
        swell_phrase = 0.55 + 0.45 * (pos + t / (BAR / SR)) / 4      # rises through each 4-bar phrase
        if phrase == 2 and pos in (0, 2):
            # The choir takes the call: the motif's notes on the soprano line, the chord beneath.
            call = CALL_A if pos == 0 else CALL_C
            shape = env_adsr(n, 0.08, 0.5) * swell_phrase
            L.add(at(bar), choir_chord(voicing[:3], n, 'o', shape * 0.8, parts=('bass', 'tenor', 'alto')), gain=0.9 * d, send=0.6)
            for step, length, m in call:
                ln = length * STEP + int(0.15 * SR)
                sh = env_adsr(ln, 0.03, 0.12)
                L.add(at(bar, step), choir_chord([m + 12], ln, 'o', sh, singers=3, parts=('soprano',)), gain=0.55 * d, send=0.6)
        elif pos in (1, 3) and phrase != 2:
            # The answer to the brass: syncopated chord hits, then a held swell.
            for step, length in ((0, 3), (3, 3)):
                ln = length * STEP + int(0.08 * SR)
                L.add(at(bar, step), choir_chord(voicing, ln, vowel, env_adsr(ln, 0.02, 0.08)), gain=1.0 * d, send=0.55)
            ln = 10 * STEP + int(0.5 * SR)
            tt = times(ln)
            shape = env_adsr(ln, 0.12, 0.45) * (0.7 + 0.5 * tt / (ln / SR))
            L.add(at(bar, 6), choir_chord(voicing, ln, vowel, shape), gain=1.0 * d, send=0.6)
        else:
            shape = env_adsr(n, 0.3, 0.5) * swell_phrase
            L.add(at(bar), choir_chord(voicing, n, vowel, shape), gain=0.85 * d, send=0.6)
        # High string tremolo on the top two chord tones.
        for m, pan in ((voicing[2] + 12, -0.5), (voicing[3] + 12, 0.5)):
            L.add(at(bar), tremolo_note(m, BAR + int(0.1 * SR)), pan=pan, gain=0.1 * d, send=0.45)
        # Bells every other bar.
        if bar % 2 == 0:
            L.add(at(bar), cached(('bell', ROOT[chord]), lambda m=ROOT[chord]: bell(midi_hz(m + 36)), 1), pan=0.3,
                  gain=0.16 * d, send=0.6)
    return L.mix(wet_gain=0.75, glue=1.0)


BITS = ''.join(f'{ord(c):08b}' for c in 'BULL')    # 32 bits = two bars of 16ths


def render_p2():
    L = Layer(N, True)
    for bar in range(BARS):
        d = dyn(bar)
        chord = CHORD_NAMES[bar]
        phrase, pos = divmod(bar, 4)
        fill = pos == 3
        # Double-time toms: 16ths all bar, accents on the syncopation.
        for step in range(16):
            v = 1.0 if step in (0, 3, 6, 10, 12, 14) else 0.45
            f = (130, 110, 92)[step % 3]
            L.add(at(bar, step), cached(('tom', f), lambda f=f: tom(f), 3), pan=-0.4 + 0.4 * (step % 3), gain=0.32 * v * d, send=0.2)
        # Snare roll building into every 4th bar.
        if fill:
            for i in range(32):
                L.add(at(bar) + i * STEP // 2, cached('snare', snare, 4), pan=0.1, gain=(0.05 + 0.3 * (i / 31) ** 1.5) * d, send=0.25)
        else:
            for step in (4, 12):
                L.add(at(bar, step), cached('snare', snare, 4), pan=0.1, gain=0.3 * d, send=0.25)
        # Binary percussion: the bits of "BULL", 1s high and bright, 0s low ticks, bit-crushed.
        for step in range(16):
            bit = BITS[(bar % 2) * 16 + step] == '1'
            L.add(at(bar, step), binary_blip(bit, 1.0), pan=0.55 if bit else -0.55, gain=(0.13 if bit else 0.08) * d, send=0.15)
        # Overdriven brass: the call an octave up, and driven stabs.
        if pos in (0, 2):
            call = CALL_TOP if pos == 0 else CALL_TOP_B
            for step, length, m in call:
                L.add(at(bar, step), brass_note(m, length * STEP / SR, 1.0, drive=0.7, bright=1.2), pan=0.15, gain=0.33 * d, send=0.3)
        else:
            for step in (0, 3, 6, 11, 14):
                for i, m in enumerate(STAB[chord][1:]):
                    note = cached(('dstab', m), lambda m=m: brass_note(m + 12, 0.13, 1.0, drive=0.8, bright=1.2), 2)
                    L.add(at(bar, step), note, pan=-0.3 + 0.3 * i, gain=0.12 * d, send=0.3)
        # Choir an octave up, at full strength, on "ah".
        n = BAR + int(0.4 * SR)
        voicing = [m + 12 for m in VOICING[CHORD_NAMES[bar]]]
        shape = env_adsr(n, 0.15, 0.4) * (0.85 + 0.15 * pos / 3)
        L.add(at(bar), choir_chord(voicing, n, 'a', shape, bright=1.0), gain=0.75 * d, send=0.6)
        # A riser into each phrase's top.
        if fill:
            L.add(at(bar), riser(BAR / SR), pan=0.0, gain=0.22 * d, send=0.4)
    return L.mix(wet_gain=0.55, glue=1.6)


# -------------------------------------------------------------------------------------- one-shots

def render_intro():
    """0.1 s of air, a 2-bar build, and the big hit at 0.1 + 3.2 = 3.3 s, then a tail."""
    lead = int(0.1 * SR)
    hit = lead + 2 * BAR
    n = hit + int(3.4 * SR)
    L = Layer(n, False)
    # A drum roll that speeds up: 8ths, 16ths, then 32nds.
    for i in range(32):
        s = i / 31
        start = lead + int(2 * BAR * (1 - (1 - s) ** 1.35))
        L.add(start, cached('mid', taiko_mid, 4), pan=-0.3 + 0.6 * (i % 2), gain=0.18 + 0.5 * s ** 1.5, send=0.25)
    for i in range(16):
        L.add(lead + BAR + i * STEP, cached('snare', snare, 4), gain=0.05 + 0.25 * (i / 15) ** 2, send=0.25)
    for step in (0, 6, 16, 22, 28):
        L.add(lead + step * STEP, cached('big', taiko_big), gain=0.6 + 0.02 * step, send=0.2)
    # Choir and brass swell on the dominant (A), rising into the hit.
    ln = 2 * BAR
    tt = times(ln)
    L.add(lead, choir_chord(VOICING['A'], ln, 'a', (tt / (ln / SR)) ** 2 * 1.2), gain=0.9, send=0.6)
    for m in (45, 52, 57, 61):
        note = brass_note(m, 2 * BAR / SR - 0.1, 0.8)
        note *= (times(len(note)) / (len(note) / SR)) ** 1.6
        L.add(lead, note, gain=0.3, send=0.35)
    L.add(lead, riser(2 * BAR / SR), gain=0.35, send=0.35)
    # The hit: everything on D minor.
    L.add(hit, boom(3.0, 36), gain=0.85, send=0.25)
    L.add(hit, cached('big', taiko_big), gain=1.0, send=0.25)
    L.add(hit, cached('mid', taiko_mid, 4), gain=0.6, send=0.25)
    L.add(hit, cached('anvil', anvil, 2), gain=0.3, send=0.4)
    L.add(hit, crash(2.6), gain=0.35, send=0.4)
    for m in STAB['Dm'] + [69]:
        L.add(hit, brass_note(m, 0.9, 1.0, drive=0.3), gain=0.22, send=0.45)
    ln = int(2.2 * SR)
    L.add(hit, choir_chord(VOICING['Dm'], ln, 'a', env_adsr(ln, 0.01, 1.4, decay=0.9)), gain=1.0, send=0.7)
    return L.mix(wet_gain=0.6, glue=1.2), hit / SR


def render_stinger():
    n = int(1.5 * SR)
    L = Layer(n, False)
    L.add(0, cached('big', taiko_big), gain=1.0, send=0.3)
    L.add(0, boom(1.4, 32), gain=0.7, send=0.2)
    L.add(0, metal(620, 0.7), gain=0.35, send=0.5)
    # A falling, clashing brass cluster: the beast staggers.
    for m, pan in ((50, -0.3), (51, 0.3), (57, -0.1), (63, 0.2)):
        note = brass_note(m, 1.1, 0.9, drive=0.4)
        t = times(len(note))
        bend = 2 ** (-np.clip(t - 0.25, 0, None) * 2.2 / 12)
        idx = np.clip(np.cumsum(bend), 0, len(note) - 1).astype(int)
        L.add(0, note[idx] * env_adsr(len(note), 0.005, 0.5), pan=pan, gain=0.26, send=0.5)
    return L.mix(wet_gain=0.7, glue=1.0)


def render_outro():
    n = int(6.0 * SR)
    L = Layer(n, False)
    L.add(0, cached('big', taiko_big), gain=1.0, send=0.35)
    L.add(0, boom(4.0, 34), gain=0.8, send=0.3)
    L.add(0, crash(3.5), gain=0.25, send=0.5)
    ln = int(5.6 * SR)
    for m, pan in ((38, -0.2), (45, 0.2), (50, 0.0)):
        L.add(0, drone_note(m, ln, 0.4) * env_adsr(ln, 0.02, 3.5), pan=pan, gain=0.4, send=0.5)
    L.add(int(0.2 * SR), choir_chord([50, 57, 65, 62], ln - int(0.2 * SR), 'o',
                                     env_adsr(ln - int(0.2 * SR), 0.5, 3.8)), gain=0.8, send=0.8)
    L.add(int(1.6 * SR), bell(midi_hz(62), 3.0), gain=0.12, send=0.8)
    out = L.mix(wet_gain=0.8, glue=0.8)
    fade = int(1.2 * SR)
    out[:, -fade:] *= np.linspace(1, 0, fade) ** 2
    return out


def render_victory():
    n = int(7.0 * SR)
    L = Layer(n, False)
    # Bb -> C -> D major: the darkness lifts.
    plan = [(0.0, [46, 53, 62, 70], 2.0), (1.6, [48, 55, 64, 72], 1.6), (3.0, [50, 57, 66, 74], 4.0)]
    for start, notes, length in plan:
        ln = int(length * SR)
        shape = env_adsr(ln, 0.6, 1.4 if start < 3 else 2.6)
        L.add(int(start * SR), choir_chord(notes, ln, 'a', shape), gain=0.9, send=0.8)
        for m in notes[1:]:
            note = brass_note(m - 12, length - 0.1, 0.55)
            L.add(int(start * SR), note * env_adsr(len(note), 0.5, 1.0), gain=0.15, send=0.6)
    for i, m in enumerate((74, 78, 81, 86)):
        L.add(int((3.0 + 0.25 * i) * SR), bell(midi_hz(m), 2.5), pan=-0.4 + 0.27 * i, gain=0.14, send=0.8)
    L.add(int(3.0 * SR), membrane(52, 0.8, drop=0.6, slap=0.1), gain=0.5, send=0.4)
    out = L.mix(wet_gain=0.85, glue=0.7)
    fade = int(1.5 * SR)
    out[:, -fade:] *= np.linspace(1, 0, fade) ** 2
    return out


# --------------------------------------------------------------------------------------- mastering

def limiter_env(x, ceiling, circular, window=512, smooth=256):
    """Gain that keeps |x| under ceiling: block minimum of the needed gain, spread, then smoothed."""
    peak = np.abs(x).max(axis=0)
    need = np.minimum(1.0, ceiling / np.maximum(peak, 1e-9))
    n = len(need)
    blocks = -(-n // window)
    padded = np.ones(blocks * window)
    padded[:n] = need
    bmin = padded.reshape(blocks, window).min(axis=1)
    # Each block takes the minimum of itself and its neighbours, so the smoothing never undercuts a peak.
    if circular:
        spread = np.minimum(np.minimum(np.roll(bmin, 1), bmin), np.roll(bmin, -1))
    else:
        spread = np.minimum(np.minimum(np.r_[1.0, bmin[:-1]], bmin), np.r_[bmin[1:], 1.0])
    g = np.repeat(spread, window)[:n]
    kernel = np.hanning(smooth * 2 + 1)
    kernel /= kernel.sum()
    if circular:
        g = np.fft.irfft(np.fft.rfft(g) * np.fft.rfft(np.roll(np.pad(kernel, (0, n - len(kernel))), -smooth)), n)
    else:
        g = np.convolve(np.pad(g, smooth, mode='edge'), kernel, mode='valid')
    return np.minimum(g, 1.0)


def rms_db(x):
    return 20 * np.log10(np.sqrt(np.mean(x ** 2)) + 1e-12)


def peak_db(x):
    return 20 * np.log10(np.abs(x).max() + 1e-12)


def write_wav(path, x):
    x = np.clip(x, -1, 1)
    data = (x.T * 32767).astype('<i2')
    with wave.open(path, 'wb') as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes(data.tobytes())


def read_wav(path):
    """Reads 16-bit PCM WAV, including the 'extensible' header afconvert writes (the wave module refuses it)."""
    with open(path, 'rb') as f:
        raw = f.read()
    pos = 12
    channels = 2
    data = b''
    while pos + 8 <= len(raw):
        cid = raw[pos:pos + 4]
        size = int.from_bytes(raw[pos + 4:pos + 8], 'little')
        body = raw[pos + 8:pos + 8 + size]
        if cid == b'fmt ':
            channels = int.from_bytes(body[2:4], 'little')
        elif cid == b'data':
            data = body
        pos += 8 + size + (size & 1)
    x = np.frombuffer(data[: len(data) // (2 * channels) * 2 * channels], '<i2').astype(float) / 32768
    return x.reshape(-1, channels).T


def to_m4a(wav, m4a, bitrate):
    subprocess.run(['afconvert', '-f', 'm4af', '-d', 'aac', '-b', str(bitrate), wav, m4a], check=True)


def decode(m4a, tmp):
    subprocess.run(['afconvert', '-f', 'WAVE', '-d', 'LEI16@44100', m4a, tmp], check=True)
    x = read_wav(tmp)
    os.remove(tmp)
    return x


def offset_of(decoded, reference, search=4096):
    """Samples by which decoded lags reference (positive = later), by cross-correlation on the first seconds."""
    a = reference.mean(axis=0)[: SR * 3]
    b = decoded.mean(axis=0)[: SR * 3 + search]
    best, best_lag = -1e18, 0
    for lag in range(-search // 4, search):
        if lag >= 0:
            seg = b[lag: lag + len(a)]
            ref = a[: len(seg)]
        else:
            seg = b[: len(a) + lag]
            ref = a[-lag: -lag + len(seg)]
        c = float(np.dot(seg, ref))
        if c > best:
            best, best_lag = c, lag
    return best_lag


def main():
    out_dir = sys.argv[1] if len(sys.argv) > 1 else 'client/public/audio/music/boss'
    os.makedirs(out_dir, exist_ok=True)

    print('rendering layers...')
    layers = {}
    for name, fn in (('low', render_low), ('main', render_main), ('high', render_high), ('p2', render_p2)):
        layers[name] = fn()
        print(f'  {name}: rms {rms_db(layers[name]):.1f} dB, peak {peak_db(layers[name]):.1f} dB')

    # Balance the layers against each other, then set one gain for all so the full mix sits at the target.
    balance = {'low': -19.5, 'main': -19.0, 'high': -21.5, 'p2': -20.0}
    for name in layers:
        layers[name] *= db(balance[name] - rms_db(layers[name]))
    full = sum(layers.values())
    gain = db(TARGET_RMS_DB - rms_db(full))
    for name in layers:
        layers[name] *= gain
    # One limiter envelope from every sum that can play together, applied to all layers alike.
    ceiling = db(PEAK_DB)
    combos = [('low', 'main'), ('low', 'main', 'high'), ('low', 'main', 'p2'), ('low', 'main', 'high', 'p2')]
    env = np.ones(N)
    for combo in combos:
        env = np.minimum(env, limiter_env(sum(layers[c] for c in combo), ceiling, True))
    for name in layers:
        layers[name] *= env
    full = sum(layers.values())
    print(f'full mix: rms {rms_db(full):.2f} dB, peak {peak_db(full):.2f} dB, limiter min gain {20 * np.log10(env.min()):.1f} dB')
    for combo in combos:
        s = sum(layers[c] for c in combo)
        print(f'  {"+".join(combo)}: rms {rms_db(s):.1f} dB, peak {peak_db(s):.2f} dB')

    report = {'layers': {}, 'oneShots': {}}
    files = {}
    bitrate = {'low': 112000, 'main': 160000, 'high': 160000, 'p2': 160000}
    for name, x in layers.items():
        framed = np.concatenate([x[:, -PRE:], x, x[:, :PRE]], axis=1)
        wav = os.path.join(out_dir, f'boss-{name}.wav')
        m4a = os.path.join(out_dir, f'boss-{name}.m4a')
        write_wav(wav, framed)
        to_m4a(wav, m4a, bitrate[name])
        files[name] = os.path.basename(m4a)
        decoded = decode(m4a, wav + '.dec.wav')
        lag = offset_of(decoded, framed)
        # Seam check on the decoded file: loopStart..loopEnd shifted by the decoder's lag.
        s0 = PRE + lag
        s1 = PRE + N + lag
        jump = float(np.abs(decoded[:, s1 - 1] - decoded[:, s0 - 1]).max())
        corr = float(np.corrcoef(decoded[:, s0:s0 + SR // 2].ravel(), decoded[:, s1:s1 + SR // 2].ravel())[0, 1])
        report['layers'][name] = {
            'decoderLagSamples': int(lag), 'seamJump': round(jump, 5), 'seamCorrelation': round(corr, 5),
            'rmsDb': round(rms_db(x), 2), 'peakDb': round(peak_db(x), 2), 'bytes': os.path.getsize(m4a),
        }
        os.remove(wav)
        print(f'  boss-{name}.m4a {os.path.getsize(m4a)} bytes, decoder lag {lag} samples, seam corr {corr:.4f}')

    lags = [v['decoderLagSamples'] for v in report['layers'].values()]
    lag_s = float(np.median(lags)) / SR

    print('rendering one-shots...')
    intro, hit_at = render_intro()
    shots = {'intro': intro, 'stinger': render_stinger(), 'outro': render_outro(), 'victory': render_victory()}
    names = {'intro': 'boss-intro', 'stinger': 'boss-stinger-stun', 'outro': 'boss-outro', 'victory': 'boss-victory'}
    shot_rms = {'intro': -16.5, 'stinger': -16.0, 'outro': -19.0, 'victory': -19.0}
    intro_lag = 0
    for key, x in shots.items():
        x = x * db(shot_rms[key] - rms_db(x))
        x = x * limiter_env(x, ceiling, False)
        wav = os.path.join(out_dir, names[key] + '.wav')
        m4a = os.path.join(out_dir, names[key] + '.m4a')
        write_wav(wav, x)
        to_m4a(wav, m4a, 128000)
        files[key] = os.path.basename(m4a)
        if key == 'intro':
            intro_lag = offset_of(decode(m4a, wav + '.dec.wav'), x)
        os.remove(wav)
        report['oneShots'][key] = {'rmsDb': round(rms_db(x), 2), 'peakDb': round(peak_db(x), 2), 'bytes': os.path.getsize(m4a)}
        print(f'  {names[key]}.m4a {os.path.getsize(m4a)} bytes, rms {rms_db(x):.1f}, peak {peak_db(x):.1f}')

    total = sum(os.path.getsize(os.path.join(out_dir, f)) for f in files.values())
    print(f'total {total} bytes')

    # The loop's first downbeat is the first sample of the loop. After decoding it sits lag seconds later, and the
    # player's loopStart stays 0.5 (the content is periodic, so the seam is clean either way); the beat grid
    # follows the measured lag.
    meta = {
        'version': 2,
        'title': 'Hartlof The Bull',
        'bpm': BPM,
        'barSeconds': BAR / SR,
        'loopBars': BARS,
        'loopStart': PRE / SR,
        'loopEnd': (PRE + N) / SR,
        'firstBeatAfterLoopStart': round(max(0.0, lag_s), 6),
        'introHitAt': round(hit_at + intro_lag / SR, 6),
        'format': 'm4a',
        'files': {k: files[k] for k in ('low', 'main', 'high', 'p2', 'intro', 'stinger', 'outro', 'victory')},
        'chords': CHORD_NAMES,
        'source': 'Original, synthesized by tools/build-boss-theme.py',
        'measured': report,
    }
    with open(os.path.join(out_dir, 'boss-music.json'), 'w') as f:
        json.dump(meta, f, indent=2)
        f.write('\n')
    print(json.dumps({k: meta[k] for k in ('loopStart', 'loopEnd', 'firstBeatAfterLoopStart', 'introHitAt')}))


if __name__ == '__main__':
    main()
