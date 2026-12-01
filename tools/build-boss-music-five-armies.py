#!/usr/bin/env python3
"""Builds the boss-fight music for Hartlof The Bull from "Five Armies" by Kevin MacLeod.

Source track: "Five Armies" by Kevin MacLeod (incompetech.com), licensed under Creative Commons: By Attribution 4.0
(https://creativecommons.org/licenses/by/4.0/). Attribution is required: it is in README.md, on the site's Credits page
and in client/public/models/LICENSES.txt. Download the track yourself from
  https://incompetech.com/music/royalty-free/mp3-royaltyfree/Five%20Armies.mp3
then run, with any Python 3 that has numpy (scipy and soundfile are not needed), on macOS:
  python3 tools/build-boss-music-five-armies.py "Five Armies.mp3" client/public/audio/music/boss
The mp3 is decoded and the outputs encoded to AAC (.m4a) with macOS afconvert, so no ffmpeg is needed. Every m4a is
decoded again to measure the decoder's delay, the loop seam and the loudness, and boss-music.json is written.

What was measured in the track (and is fixed below, so a rebuild is repeatable):
  tempo 114 BPM (a beat is 0.5263 s, a bar 2.1053 s), the first downbeat 0.003 s into the decoded file, F minor.
  Bars 54 to 69 (113.69 s to 147.37 s) are the climax: the loudest, most driving part, about 2 dB louder than
  anything before it, in three repeating 4-bar phrases. Bar 66 matches bar 54 (bar features 0.96 similar), so
  bars 54-65 loop on their own. Bar 70 is the final hit; bars 52-53 are the two bars that lead into the climax.

What it makes, in client/public/audio/music/boss/:
  loops, all exactly 12 bars (25.26 s) with the same 0.5 s pre-roll and post-roll (a copy of the loop's start),
  so they stay sample-locked when started together, as client/src/sound.ts does:
    boss-low   the climax below 160 Hz (low + main add back up to the climax exactly)
    boss-main  the climax above 160 Hz
    boss-high  added from half health: a taiko war-drum section (big drums on every beat, mid drums on the
               off-beats with 3+3+2 accents, tom runs into every phrase) and a little extra brightness
    boss-p2    added in phase two: snare 16ths with rolls into every phrase, a sub boom on every downbeat,
               a crash on every phrase, anvils on 2 and 4, an F minor choir pad that swells per phrase,
               and a saturated copy of the climax's upper mids, so phase two is brighter and louder
  one-shots:
    boss-intro         the two bars that lead into the climax, with a drum roll and a riser, into a big hit that
                       lands on the loops' first downbeat
    boss-stinger-stun  a big drum, a boom and a falling, clashing brass cluster (synthesized), 1.5 s
    boss-outro         the track's own final hit and its ring-out, with a boom under it, 6.2 s
    boss-victory       a calm Db, Eb, F major resolution (synthesized), 7 s

The loop's seam: the last 40 ms of the loop are crossfaded (equal power) into the 40 ms that come just before bar 54
in the track, so the sample after the loop's last one is the one the track itself plays next. The synthesized
layers are rendered on a circle, so their tails wrap round to the start. Loudness: all four layers are mastered
together: low + main at -14.5 LUFS (K-weighted, gated), so the high layer brings it to about -13.5 and phase two to
about -12.5, with one shared peak limiter so any mix that can play stays under -1 dBFS after encoding.
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile

import numpy as np

SR = 44100
BPM = 114
BEAT_S = 60.0 / BPM
BAR_S = 4 * BEAT_S
T0 = 0.003                  # the first downbeat in the decoded track, seconds
LOOP_BAR = 54               # the climax's first bar
BARS = 12                   # three 4-bar phrases
INTRO_BAR = 52              # the intro uses bars 52-53
OUTRO_BAR = 70              # the final hit
KEY_ROOT = 41               # F2 (midi)
PRE = SR // 2               # pre-roll and post-roll around the loop
XF = int(0.04 * SR)         # seam crossfade
SPLIT_HZ = 160              # low / main split
BASE_LUFS = -14.5           # low + main, the climax as it is heard from the start
PEAK_DB = -1.5              # summed peak ceiling, under -1 dBFS with room for the AAC encoder's overshoot

RNG = np.random.default_rng(114)


def bar_sample(k):
    """The sample of bar k's downbeat in the decoded track."""
    return int(round((T0 + k * BAR_S) * SR))


S0 = bar_sample(LOOP_BAR)
N = int(round(BARS * BAR_S * SR))       # the loop's length in samples
BEAT_N = N / (BARS * 4)                 # a beat in samples (not a whole number)


def at(bar, step=0.0):
    """Sample index in the loop of a bar and a 16th step."""
    return int(round((bar * 4 + step / 4) * BEAT_N))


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
        if sig.ndim == 1:
            angle = (pan + 1) * np.pi / 4
            sig = np.vstack([sig * np.cos(angle) * 1.4142, sig * np.sin(angle) * 1.4142])
        sig = sig * gain
        length = sig.shape[1]
        start = int(start)
        if self.circular:
            pos = 0
            while pos < length:
                where = (start + pos) % self.n
                take = min(length - pos, self.n - where)
                self.x[:, where:where + take] += sig[:, pos:pos + take]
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
    t = times(n)
    e = np.ones(n) * hold_level
    if decay:
        e = hold_level * np.exp(-t / decay)
    a = min(n, max(1, int(attack * SR)))
    e[:a] *= np.linspace(0, 1, a) ** 1.5
    r = min(n, max(1, int(release * SR)))
    e[n - r:] *= np.linspace(1, 0, r) ** 2
    return e


def fft_filter(x, response):
    """Zero-phase filtering by a magnitude response of frequency (Hz). On a loop it is exactly circular."""
    n = x.shape[-1]
    spec = np.fft.rfft(x, axis=-1)
    f = np.fft.rfftfreq(n, 1 / SR)
    return np.fft.irfft(spec * response(f), n, axis=-1)


def lowpass_resp(fc, order=2):
    return lambda f: 1.0 / np.sqrt(1.0 + (f / fc) ** (2 * order))


def highpass_resp(fc, order=2):
    return lambda f: 1.0 / np.sqrt(1.0 + (fc / np.maximum(f, 1e-3)) ** (2 * order))


def band_resp(lo, hi, order=2):
    return lambda f: lowpass_resp(hi, order)(f) * highpass_resp(lo, order)(f)


def noise(n):
    return RNG.standard_normal(n)


def onepole_lp(x, fc_series):
    a = np.exp(-2 * np.pi * np.asarray(fc_series) / SR)
    if a.ndim == 0:
        a = np.full(len(x), float(a))
    y = np.empty_like(x)
    s = 0.0
    for i in range(len(x)):
        s = (1 - a[i]) * x[i] + a[i] * s
        y[i] = s
    return y


# ------------------------------------------------------------------------------------- synth voices

def additive(freq, amp_of_harmonic, n, max_hz=9000.0):
    if np.isscalar(freq):
        freq = np.full(n, float(freq))
    z = np.exp(1j * (2 * np.pi * np.cumsum(freq) / SR + RNG.uniform(0, 2 * np.pi)))
    zk = np.ones(n, dtype=complex)
    out = np.zeros(n)
    f_mean = float(np.mean(freq))
    k = 1
    while k * f_mean < max_hz and k < 120:
        zk = zk * z
        out += amp_of_harmonic(k, k * f_mean) * zk.imag
        k += 1
    return out


def saw_voice(f0, n, cutoff, detune_cents=0.0, scoop=0.0, vibrato=0.0, order=2, max_hz=9000.0):
    t = times(n)
    f = f0 * 2 ** (detune_cents / 1200.0) * np.ones(n)
    if scoop:
        f *= 2 ** (-scoop * np.exp(-t / 0.03) / 1200.0)
    if vibrato:
        f *= 1 + vibrato * np.sin(2 * np.pi * 5.3 * t + RNG.uniform(0, 6.28)) * np.clip(t / 0.4, 0, 1)
    cut = cutoff if np.isscalar(cutoff) else np.asarray(cutoff)
    return additive(f, lambda k, fk: (1.0 / k) / np.sqrt(1.0 + (fk / cut) ** (2 * order)), n, max_hz=max_hz)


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
            total = total + db(gain) / (1.0 + ((f - fc) / (bw * 0.9)) ** 2)
        return total + 0.004

    return curve


def choir_voice(f0, n, part, vowel):
    t = times(n)
    vib = 1 + RNG.uniform(0.004, 0.007) * np.sin(2 * np.pi * RNG.uniform(4.6, 5.8) * t + RNG.uniform(0, 6.28)) \
        * np.clip(t / 0.5, 0, 1)
    drift = 1 + 0.0025 * np.sin(2 * np.pi * RNG.uniform(0.2, 0.5) * t + RNG.uniform(0, 6.28))
    f = f0 * 2 ** (RNG.uniform(-7, 7) / 1200.0) * vib * drift
    curve = formant_curve(part, vowel)
    voice = additive(f, lambda k, fk: (1.0 / k ** 1.15) * curve(fk), n, max_hz=5200.0)
    breath = fft_filter(noise(n), lambda fr: curve(fr) * highpass_resp(400)(fr)) * 0.025
    return voice + breath


def choir_chord(notes, n, vowel, swell, singers=2, parts=('bass', 'tenor', 'alto', 'soprano')):
    out = np.zeros((2, n))
    for part, m in zip(parts, notes):
        for s in range(singers):
            pan = (s / max(1, singers - 1) - 0.5) * 0.8 + {'bass': -0.15, 'tenor': 0.2, 'alto': -0.25, 'soprano': 0.25}[part]
            v = choir_voice(midi_hz(m), n, part, vowel)
            v = v / (np.sqrt(np.mean(v ** 2)) + 1e-9) * 0.3
            angle = (np.clip(pan, -1, 1) + 1) * np.pi / 4
            out[0] += v * np.cos(angle)
            out[1] += v * np.sin(angle)
    return out * swell / (len(notes) * singers) * 2.2


def brass_note(m, length_s, vel, drive=0.0):
    n = int(length_s * SR) + int(0.12 * SR)
    t = times(n)
    cutoff = (500 + 900 * vel) + 2600 * vel * np.exp(-t / 0.09)
    sig = np.zeros(n)
    for cents in (-7, 0, 7):
        sig += saw_voice(midi_hz(m), n, cutoff=cutoff, detune_cents=cents + RNG.uniform(-2, 2), scoop=25, vibrato=0.002,
                         max_hz=8000)
    body = np.ones(n)
    k = int(0.06 * SR)
    body[:k] += 0.6 * np.exp(-t[:k] / 0.025)
    sig = sig * env_adsr(n, 0.012, 0.11) * body / 3
    if drive > 0:
        sig = np.tanh(sig * (1 + drive * 4)) / np.tanh(1 + drive * 4) * 0.6
    return sig


def drone_note(m, n, swell):
    t = times(n)
    sig = np.zeros(n)
    for cents in (-6, 0, 6):
        sig += saw_voice(midi_hz(m), n, cutoff=320 + 260 * swell, detune_cents=cents, max_hz=2500)
    return sig * env_adsr(n, 0.25, 0.25) / 3 * (0.75 + 0.25 * np.clip(t / (n / SR), 0, 1) * swell)


# ------------------------------------------------------------------------------------------- drums

def membrane(f0, decay, drop=1.6, drop_time=0.014, slap=0.35, slap_bright=2500):
    n = int(decay * 6 * SR)
    t = times(n)
    ph = 2 * np.pi * np.cumsum(f0 * (1 + drop * np.exp(-t / drop_time))) / SR
    body = np.sin(ph) * np.exp(-t / decay)
    body += 0.35 * np.sin(ph * 1.59 + 0.4) * np.exp(-t / (decay * 0.45))
    body += 0.16 * np.sin(ph * 2.14 + 1.1) * np.exp(-t / (decay * 0.25))
    s = fft_filter(noise(n), band_resp(slap_bright * 0.25, slap_bright)) * np.exp(-t / 0.012)
    out = body + slap * s / max(1e-9, np.abs(s).max())
    k = int(0.0015 * SR)
    out[:k] *= np.linspace(0, 1, k)
    return np.tanh(out * 1.6) / np.tanh(1.6)


def metal(f0, decay, partials=(1.0, 2.76, 5.40, 8.93, 13.34), click=0.4):
    n = int(decay * 5 * SR)
    t = times(n)
    out = np.zeros(n)
    for i, p in enumerate(partials):
        out += np.sin(2 * np.pi * f0 * p * t + RNG.uniform(0, 6.28)) * np.exp(-t / (decay / (1 + i * 0.9))) / (1 + i * 0.5)
    c = fft_filter(noise(n), highpass_resp(3000)) * np.exp(-t / 0.004)
    return out / np.abs(out).max() + click * c / max(1e-9, np.abs(c).max())


def bell(f0, decay=2.8):
    ratios = [0.5, 1.0, 1.183, 1.506, 2.0, 2.514, 2.662, 3.011, 4.166]
    gains = [0.5, 1.0, 0.55, 0.45, 0.6, 0.3, 0.25, 0.2, 0.12]
    n = int(decay * 2.4 * SR)
    t = times(n)
    out = np.zeros(n)
    for i, (r, g) in enumerate(zip(ratios, gains)):
        out += g * np.sin(2 * np.pi * f0 * r * t + RNG.uniform(0, 6.28)) * np.exp(-t / (decay / (1 + 0.35 * i)))
    out[:40] *= np.linspace(0, 1, 40)
    return out / np.abs(out).max()


def snare(decay=0.14, tone=190):
    n = int(decay * 5 * SR)
    t = times(n)
    body = np.sin(2 * np.pi * tone * t * (1 + 0.4 * np.exp(-t / 0.01))) * np.exp(-t / (decay * 0.5))
    rattle = fft_filter(noise(n), band_resp(1200, 7500)) * np.exp(-t / decay)
    out = 0.55 * body + rattle / np.abs(rattle).max()
    return out / np.abs(out).max()


def crash(decay=2.2):
    n = int(decay * 3 * SR)
    t = times(n)
    out = fft_filter(noise(n), lambda f: highpass_resp(2500, 1)(f) * lowpass_resp(12000, 1)(f))
    out *= np.exp(-t / decay) * (1 - np.exp(-t / 0.002))
    return out / np.abs(out).max()


def boom(n_sec=3.0, f0=43.65):
    """A cinematic low hit: a deep falling sine, landing on F1 by default."""
    n = int(n_sec * SR)
    t = times(n)
    f = f0 * (1 + 2.0 * np.exp(-t / 0.05))
    out = np.sin(2 * np.pi * np.cumsum(f) / SR) * np.exp(-t / (n_sec * 0.3))
    out = np.tanh(out * 2) / np.tanh(2)
    out[-int(0.02 * SR):] *= np.linspace(1, 0, int(0.02 * SR))
    return out


def riser(seconds):
    n = int(seconds * SR)
    t = times(n)
    shape = (t / seconds) ** 2.2
    out = onepole_lp(noise(n), 300 + 9000 * shape) * shape
    tone = np.sin(2 * np.pi * np.cumsum(180 * 2 ** (3.2 * t / seconds)) / SR) * shape * 0.35
    out = out / max(1e-9, np.abs(out).max()) + tone
    out[-int(0.01 * SR):] *= np.linspace(1, 0, int(0.01 * SR))
    return out


_cache = {}


def cached(key, make, variants=3):
    if key not in _cache:
        _cache[key] = [make() for _ in range(variants)]
    return _cache[key][RNG.integers(0, len(_cache[key]))]


def taiko_big():
    return membrane(52, 0.42, drop=1.2, drop_time=0.02, slap=0.25, slap_bright=1600)


def taiko_mid():
    return membrane(96, 0.22, drop=1.4, drop_time=0.012, slap=0.5, slap_bright=3200)


def tom(f):
    return membrane(f, 0.16, drop=1.0, drop_time=0.01, slap=0.45, slap_bright=4000)


def anvil():
    return metal(1180, 0.32)


# ------------------------------------------------------------------------------------------- reverb

def make_ir(seconds=2.4, predelay=0.02, bright=6000, seed=7):
    rng = np.random.default_rng(seed)
    n = int(seconds * SR)
    t = times(n)
    out = np.zeros((2, n + int(predelay * SR)))
    for ch in range(2):
        nz = rng.standard_normal(n) * np.exp(-t * 6.9 / seconds)
        nz = fft_filter(nz, lambda f: lowpass_resp(bright, 1)(f) * highpass_resp(120, 1)(f))
        for d, g in ((0.011, 0.5), (0.019, 0.35), (0.031, 0.3), (0.047, 0.2)):
            nz[int((d + ch * 0.003) * SR)] += g * 4
        out[ch, int(predelay * SR):] = nz
    return out / np.sqrt((out ** 2).sum() / 2)


def convolve(x, ir, circular):
    n = x.shape[1]
    out = np.zeros_like(x)
    if circular:
        for ch in range(2):
            h = np.zeros(n)
            h[: min(n, ir.shape[1])] = ir[ch, : min(n, ir.shape[1])]
            out[ch] = np.fft.irfft(np.fft.rfft(x[ch]) * np.fft.rfft(h), n)
    else:
        size = 1 << int(np.ceil(np.log2(n + ir.shape[1])))
        for ch in range(2):
            out[ch] = np.fft.irfft(np.fft.rfft(x[ch], size) * np.fft.rfft(ir[ch], size), size)[:n]
    return out


IR_HALL = make_ir()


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
        out = self.dry.x + wet_gain * convolve(self.wet.x, IR_HALL, self.circular)
        if glue > 0:
            peak = np.abs(out).max() + 1e-9
            out = np.tanh(out / peak * glue) / np.tanh(glue) * peak
        return out


# ------------------------------------------------------------------------------------- the loop layers

def cut_loop(src):
    """Bars 54-65, the last XF samples crossfaded into the XF samples that precede bar 54 in the track."""
    loop = src[:, S0:S0 + N].copy()
    w = np.sin(np.linspace(0, np.pi / 2, XF)) ** 2
    out_gain, in_gain = np.sqrt(1 - w), np.sqrt(w)
    loop[:, N - XF:] = src[:, S0 + N - XF:S0 + N] * out_gain + src[:, S0 - XF:S0] * in_gain
    return loop


def render_high(loop):
    """Taiko war drums: big drums on every beat, mid drums on the off-beats (3+3+2 accents), tom runs into phrases."""
    L = Layer(N, True)
    for bar in range(BARS):
        last = bar % 4 == 3
        for beat in range(4):
            L.add(at(bar, beat * 4), cached('big', taiko_big, 4), pan=-0.15 if beat % 2 else 0.15,
                  gain=1.0 if beat in (0, 2) else 0.75, send=0.22)
        for step, g in ((2, 0.35), (3, 0.55), (6, 0.6), (10, 0.35), (11, 0.55), (14, 0.6)):
            if last and step >= 8:
                continue
            L.add(at(bar, step), cached('mid', taiko_mid, 4), pan=0.35 if step % 4 else -0.35, gain=g, send=0.2)
        if last:
            # A rising tom run in 16ths over the last two beats, into the next phrase.
            for i, step in enumerate(range(8, 16)):
                L.add(at(bar, step), tom(110 + 14 * i), pan=-0.5 + i / 7, gain=0.4 + 0.07 * i, send=0.25)
    drums = L.mix(wet_gain=0.45, glue=1.3)
    # A little extra air from the climax itself.
    air = fft_filter(loop, highpass_resp(5000, 2))
    return drums / (np.sqrt(np.mean(drums ** 2)) + 1e-12), air


def render_p2(loop):
    """Snare 16ths and rolls, sub booms, crashes, anvils, an F minor choir pad and saturated upper mids."""
    L = Layer(N, True)
    for bar in range(BARS):
        phrase_bar = bar % 4
        if phrase_bar == 0:
            L.add(at(bar), crash(2.4), gain=0.32, send=0.35)
        L.add(at(bar), boom(1.8), gain=0.95, send=0.12)
        for step in range(16):
            accent = step in (4, 12)
            g = 0.55 if accent else (0.2 if step % 2 == 0 else 0.13)
            L.add(at(bar, step), cached('snare', snare, 5), pan=0.1, gain=g, send=0.18)
        L.add(at(bar, 4), cached('anvil', anvil, 2), pan=0.35, gain=0.16, send=0.3)
        L.add(at(bar, 12), cached('anvil', anvil, 2), pan=-0.35, gain=0.16, send=0.3)
        if phrase_bar == 3:
            # A 32nd-note snare roll that grows over the last two beats.
            for i in range(16):
                L.add(at(bar, 8 + i / 2), cached('snare', snare, 5), pan=-0.2 + 0.4 * (i % 2), gain=0.12 + 0.5 * (i / 15) ** 1.6,
                      send=0.2)
    # The choir: F minor (F3 C4 F4 Ab4), swelling over each 4-bar phrase, "ah", "oh", then "ah" again.
    phrase = at(4)
    tt = times(phrase)
    for p, vowel in enumerate(('a', 'o', 'a')):
        swell = (0.55 + 0.45 * (tt / tt[-1]) ** 1.5) * env_adsr(phrase + int(0.4 * SR), 0.3, 0.6)[:phrase]
        notes = [KEY_ROOT + 12, KEY_ROOT + 19, KEY_ROOT + 24, KEY_ROOT + 27]
        chord = choir_chord(notes, phrase + int(0.4 * SR), vowel, np.r_[swell, np.linspace(swell[-1], 0, int(0.4 * SR))])
        L.add(at(4 * p), chord, gain=0.75 + 0.1 * p, send=0.7)
    synth = L.mix(wet_gain=0.55, glue=1.2)
    # Saturated upper mids of the climax: more bite, more edge.
    mids = fft_filter(loop, band_resp(1400, 7000, 2))
    peak = np.abs(mids).max() + 1e-9
    bite = np.tanh(mids / peak * 3) * peak / 3
    return synth / (np.sqrt(np.mean(synth ** 2)) + 1e-12), bite


# --------------------------------------------------------------------------------------- one-shots

def render_intro(src):
    """0.1 s of air, bars 52-53 of the track with a drum roll and a riser, and the big hit where bar 54 would start."""
    lead = int(0.1 * SR)
    a = bar_sample(INTRO_BAR)
    length = S0 - a
    hit = lead + length
    n = hit + int(3.4 * SR)
    L = Layer(n, False)
    part = src[:, a:S0].copy()
    fi, fo = int(0.03 * SR), int(0.012 * SR)
    part[:, :fi] *= np.linspace(0, 1, fi)
    part[:, -fo:] *= np.linspace(1, 0, fo)
    L.add(lead, part, gain=0.9, send=0.0)
    two = length / SR
    for i in range(32):
        s = i / 31
        start = lead + int(length * (1 - (1 - s) ** 1.35))
        L.add(start, cached('mid', taiko_mid, 4), pan=-0.3 + 0.6 * (i % 2), gain=0.12 + 0.45 * s ** 1.5, send=0.25)
    for i in range(16):
        L.add(lead + length // 2 + int(i * length / 32), cached('snare', snare, 5), gain=0.04 + 0.22 * (i / 15) ** 2, send=0.25)
    L.add(lead, riser(two), gain=0.3, send=0.35)
    # The hit: F minor.
    L.add(hit, boom(3.0), gain=0.9, send=0.25)
    L.add(hit, cached('big', taiko_big, 4), gain=1.0, send=0.25)
    L.add(hit, cached('mid', taiko_mid, 4), gain=0.6, send=0.25)
    L.add(hit, cached('anvil', anvil, 2), gain=0.3, send=0.4)
    L.add(hit, crash(2.6), gain=0.35, send=0.4)
    for m in (KEY_ROOT + 12, KEY_ROOT + 19, KEY_ROOT + 24, KEY_ROOT + 27, KEY_ROOT + 31):
        L.add(hit, brass_note(m, 0.9, 1.0, drive=0.3), gain=0.2, send=0.45)
    ln = int(2.2 * SR)
    L.add(hit, choir_chord([KEY_ROOT + 12, KEY_ROOT + 19, KEY_ROOT + 27, KEY_ROOT + 31], ln, 'a',
                           env_adsr(ln, 0.01, 1.4, decay=0.9)), gain=1.0, send=0.7)
    return L.mix(wet_gain=0.5, glue=1.0), hit


def render_stinger():
    n = int(1.5 * SR)
    L = Layer(n, False)
    L.add(0, cached('big', taiko_big, 4), gain=1.0, send=0.3)
    L.add(0, boom(1.4, 34), gain=0.7, send=0.2)
    L.add(0, metal(620, 0.7), gain=0.35, send=0.5)
    # A falling, clashing brass cluster round F: the beast staggers.
    for m, pan in ((53, -0.3), (54, 0.3), (60, -0.1), (66, 0.2)):
        note = brass_note(m, 1.1, 0.9, drive=0.4)
        t = times(len(note))
        bend = 2 ** (-np.clip(t - 0.25, 0, None) * 2.2 / 12)
        idx = np.clip(np.cumsum(bend), 0, len(note) - 1).astype(int)
        L.add(0, note[idx] * env_adsr(len(note), 0.005, 0.5), pan=pan, gain=0.26, send=0.5)
    return L.mix(wet_gain=0.7, glue=1.0)


def render_outro(src):
    """The track's own final hit (bar 70) and its ring-out, with a boom and a drum under it."""
    n = int(6.2 * SR)
    L = Layer(n, False)
    a = bar_sample(OUTRO_BAR)
    part = src[:, a:a + n].copy()
    L.add(0, part, gain=1.0, send=0.0)
    L.add(0, cached('big', taiko_big, 4), gain=0.8, send=0.35)
    L.add(0, boom(4.0), gain=0.7, send=0.3)
    ln = int(5.6 * SR)
    L.add(int(0.3 * SR), choir_chord([KEY_ROOT + 12, KEY_ROOT + 19, KEY_ROOT + 24, KEY_ROOT + 27], ln - int(0.3 * SR), 'o',
                                     env_adsr(ln - int(0.3 * SR), 0.6, 3.6)), gain=0.45, send=0.8)
    out = L.mix(wet_gain=0.6, glue=0.0)
    fade = int(1.4 * SR)
    out[:, -fade:] *= np.linspace(1, 0, fade) ** 2
    return out


def render_victory():
    n = int(7.0 * SR)
    L = Layer(n, False)
    # Db -> Eb -> F major: the darkness lifts.
    plan = [(0.0, [49, 56, 65, 73], 2.0), (1.6, [51, 58, 67, 75], 1.6), (3.0, [53, 60, 69, 77], 4.0)]
    for start, notes, length in plan:
        ln = int(length * SR)
        L.add(int(start * SR), choir_chord(notes, ln, 'a', env_adsr(ln, 0.6, 1.4 if start < 3 else 2.6)), gain=0.9, send=0.8)
        for m in notes[1:]:
            note = brass_note(m - 12, length - 0.1, 0.55)
            L.add(int(start * SR), note * env_adsr(len(note), 0.5, 1.0), gain=0.15, send=0.6)
    for i, m in enumerate((77, 81, 84, 89)):
        L.add(int((3.0 + 0.25 * i) * SR), bell(midi_hz(m), 2.5), pan=-0.4 + 0.27 * i, gain=0.14, send=0.8)
    L.add(int(3.0 * SR), membrane(52, 0.8, drop=0.6, slap=0.1), gain=0.5, send=0.4)
    out = L.mix(wet_gain=0.85, glue=0.7)
    fade = int(1.5 * SR)
    out[:, -fade:] *= np.linspace(1, 0, fade) ** 2
    return out


# --------------------------------------------------------------------------------------- mastering

def k_weight(x):
    """An FFT approximation of the K-weighting used for LUFS: a high shelf of +4 dB above about 1.5 kHz and a low cut."""
    def resp(f):
        shelf = 1 + (db(4.0) - 1) * f ** 2 / (f ** 2 + 1500.0 ** 2)
        return shelf * highpass_resp(38, 2)(f)
    return fft_filter(x, resp)


def lufs(x):
    """Integrated loudness, gated as in BS.1770 (400 ms blocks, -70 LUFS absolute and -10 LU relative gates)."""
    k = k_weight(x)
    block, hop = int(0.4 * SR), int(0.1 * SR)
    powers = np.array([np.sum(np.mean(k[:, i:i + block] ** 2, axis=1)) for i in range(0, k.shape[1] - block + 1, hop)])
    if len(powers) == 0:
        powers = np.array([np.sum(np.mean(k ** 2, axis=1))])
    loud = -0.691 + 10 * np.log10(powers + 1e-15)
    powers = powers[loud > -70]
    rel = -0.691 + 10 * np.log10(powers.mean() + 1e-15) - 10
    powers = powers[-0.691 + 10 * np.log10(powers + 1e-15) > rel]
    return float(-0.691 + 10 * np.log10(powers.mean() + 1e-15))


def limiter_env(x, ceiling, circular, window=512, smooth=256):
    peak = np.abs(x).max(axis=0)
    need = np.minimum(1.0, ceiling / np.maximum(peak, 1e-9))
    n = len(need)
    blocks = -(-n // window)
    padded = np.ones(blocks * window)
    padded[:n] = need
    bmin = padded.reshape(blocks, window).min(axis=1)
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
    import wave
    data = (np.clip(x, -1, 1).T * 32767).astype('<i2')
    with wave.open(path, 'wb') as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes(data.tobytes())


def read_wav(path):
    """Reads 16-bit PCM WAV, including the 'extensible' header afconvert writes (the wave module refuses it)."""
    with open(path, 'rb') as f:
        raw = f.read()
    pos, channels, data = 12, 2, b''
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
    x = x.reshape(-1, channels).T
    return np.vstack([x, x]) if channels == 1 else x[:2]


def decode(path, tmp_dir):
    tmp = os.path.join(tmp_dir, 'decoded.wav')
    subprocess.run(['afconvert', '-f', 'WAVE', '-d', 'LEI16@44100', path, tmp], check=True)
    x = read_wav(tmp)
    os.remove(tmp)
    return x


def to_m4a(wav, m4a, bitrate):
    subprocess.run(['afconvert', '-f', 'm4af', '-d', 'aac', '-b', str(bitrate), wav, m4a], check=True)


def offset_of(decoded, reference, search=4096):
    """Samples by which decoded lags reference (positive = later), by cross-correlation on the first seconds."""
    a = reference.mean(axis=0)[: SR * 3]
    b = decoded.mean(axis=0)[: SR * 3 + search]
    best, best_lag = -1e18, 0
    for lag in range(-search // 4, search):
        if lag >= 0:
            seg, ref = b[lag: lag + len(a)], a
            ref = ref[: len(seg)]
        else:
            seg = b[: len(a) + lag]
            ref = a[-lag: -lag + len(seg)]
        c = float(np.dot(seg, ref))
        if c > best:
            best, best_lag = c, lag
    return best_lag


def seam_report(x, s0, s1):
    """What the player hears at the loop point: ... x[s1-1], then x[s0] ... compared with the rest of the loop."""
    played = np.concatenate([x[:, s1 - SR // 2:s1], x[:, s0:s0 + SR // 2]], axis=1)
    steps = np.abs(np.diff(played, axis=1)).max(axis=0)
    seam_step = float(steps[SR // 2 - 1])
    typical = float(np.percentile(steps, 99.9))
    win = int(0.02 * SR)
    before = rms_db(x[:, s1 - win:s1])
    after = rms_db(x[:, s0:s0 + win])
    corr = float(np.corrcoef(x[:, s0 - win:s0].ravel(), x[:, s1 - win:s1].ravel())[0, 1])
    return {
        'seamStep': round(seam_step, 5), 'step99_9': round(typical, 5),
        'rmsBeforeDb': round(before, 2), 'rmsAfterDb': round(after, 2), 'periodicCorrelation': round(corr, 5),
    }


# ------------------------------------------------------------------------------------------- main

def main():
    if len(sys.argv) < 2:
        print(__doc__)
        sys.exit(1)
    source = sys.argv[1]
    out_dir = sys.argv[2] if len(sys.argv) > 2 else 'client/public/audio/music/boss'
    os.makedirs(out_dir, exist_ok=True)
    tmp_dir = tempfile.mkdtemp(prefix='boss-music-')
    try:
        build(source, out_dir, tmp_dir)
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


def build(source, out_dir, tmp_dir):
    src = decode(source, tmp_dir)
    print(f'source: {src.shape[1] / SR:.2f} s, loop bars {LOOP_BAR}-{LOOP_BAR + BARS - 1} '
          f'({S0 / SR:.3f} s to {(S0 + N) / SR:.3f} s), {N} samples')

    loop = cut_loop(src)
    pre = seam_report(np.concatenate([loop, loop], axis=1), N, 2 * N)
    print('seam before encoding:', pre)

    low = fft_filter(loop, lowpass_resp(SPLIT_HZ, 4))
    main_ = loop - low
    drums, air = render_high(loop)
    synth, bite = render_p2(loop)

    base_rms = rms_db(loop)
    high = drums * db(base_rms - 6.0) + air * 0.5
    p2 = synth * db(base_rms - 5.0) + bite * db(-7.0)
    layers = {'low': low, 'main': main_, 'high': high, 'p2': p2}

    gain = db(BASE_LUFS - lufs(layers['low'] + layers['main']))
    for name in layers:
        layers[name] = layers[name] * gain
    ceiling = db(PEAK_DB)
    combos = [('low', 'main'), ('low', 'main', 'high'), ('low', 'main', 'p2'), ('low', 'main', 'high', 'p2')]
    env = np.ones(N)
    for combo in combos:
        env = np.minimum(env, limiter_env(sum(layers[c] for c in combo), ceiling, True))
    for name in layers:
        layers[name] = layers[name] * env
    print(f'limiter: min gain {20 * np.log10(env.min()):.2f} dB, {100 * np.mean(env < 0.999):.1f}% of samples touched')
    mixes = {}
    for combo in combos:
        s = sum(layers[c] for c in combo)
        mixes['+'.join(combo)] = {'lufs': round(lufs(s), 2), 'rmsDb': round(rms_db(s), 2), 'peakDb': round(peak_db(s), 2)}
        print(f'  {"+".join(combo)}: {mixes["+".join(combo)]}')

    report = {'layers': {}, 'oneShots': {}, 'mixes': mixes, 'seamBeforeEncoding': pre}
    files = {}
    decoded = {}
    bitrate = {'low': 96000, 'main': 192000, 'high': 128000, 'p2': 160000}
    for name, x in layers.items():
        framed = np.concatenate([x[:, -PRE:], x, x[:, :PRE]], axis=1)
        wav = os.path.join(tmp_dir, f'boss-{name}.wav')
        m4a = os.path.join(out_dir, f'boss-{name}.m4a')
        write_wav(wav, framed)
        to_m4a(wav, m4a, bitrate[name])
        os.remove(wav)
        files[name] = os.path.basename(m4a)
        dec = decode(m4a, tmp_dir)
        lag = offset_of(dec, framed)
        decoded[name] = (dec, lag)
        seam = seam_report(dec, PRE + lag, PRE + N + lag)
        report['layers'][name] = {
            'decoderLagSamples': int(lag), **seam,
            'peakDecodedDb': round(peak_db(dec), 2), 'rmsDb': round(rms_db(x), 2), 'bytes': os.path.getsize(m4a),
        }
        print(f'  boss-{name}.m4a {os.path.getsize(m4a)} bytes, lag {lag}, seam {seam}, decoded peak {peak_db(dec):.2f} dB')

    # The summed decoded layers, as the browser plays them.
    lag0 = decoded['main'][1]
    length = min(d.shape[1] for d, _ in decoded.values())
    for combo in combos:
        s = sum(decoded[c][0][:, :length] for c in combo)
        key = '+'.join(combo)
        mixes[key]['decodedPeakDb'] = round(peak_db(s), 2)
        mixes[key]['decodedSeam'] = seam_report(s, PRE + lag0, PRE + N + lag0)
        print(f'  decoded {key}: peak {peak_db(s):.2f} dB, seam {mixes[key]["decodedSeam"]}')

    lags = [v['decoderLagSamples'] for v in report['layers'].values()]
    lag_s = float(np.median(lags)) / SR

    intro, hit = render_intro(src)
    shots = {'intro': intro, 'stinger': render_stinger(), 'outro': render_outro(src), 'victory': render_victory()}
    names = {'intro': 'boss-intro', 'stinger': 'boss-stinger-stun', 'outro': 'boss-outro', 'victory': 'boss-victory'}
    shot_lufs = {'intro': -14.0, 'stinger': -14.0, 'outro': -15.5, 'victory': -17.0}
    intro_lag = 0
    for key, x in shots.items():
        x = x * db(shot_lufs[key] - lufs(x))
        x = x * limiter_env(x, ceiling, False)
        wav = os.path.join(tmp_dir, names[key] + '.wav')
        m4a = os.path.join(out_dir, names[key] + '.m4a')
        write_wav(wav, x)
        to_m4a(wav, m4a, 128000)
        os.remove(wav)
        files[key] = os.path.basename(m4a)
        dec = decode(m4a, tmp_dir)
        if key == 'intro':
            intro_lag = offset_of(dec, x)
        report['oneShots'][key] = {'lufs': round(lufs(x), 2), 'peakDb': round(peak_db(x), 2),
                                   'peakDecodedDb': round(peak_db(dec), 2), 'bytes': os.path.getsize(m4a)}
        print(f'  {names[key]}.m4a {report["oneShots"][key]}')

    total = sum(os.path.getsize(os.path.join(out_dir, f)) for f in files.values())
    print(f'total {total} bytes')

    meta = {
        'version': 2,
        'title': 'Hartlof The Bull',
        'bpm': BPM,
        'barSeconds': round(N / BARS / SR, 6),
        'loopBars': BARS,
        'loopStart': PRE / SR,
        'loopEnd': round((PRE + N) / SR, 6),
        'firstBeatAfterLoopStart': round(max(0.0, lag_s), 6),
        'introHitAt': round((0.0 + hit + intro_lag) / SR, 6),
        'format': 'm4a',
        'files': {k: files[k] for k in ('low', 'main', 'high', 'p2', 'intro', 'stinger', 'outro', 'victory')},
        'key': 'F minor',
        'source': '"Five Armies" by Kevin MacLeod (incompetech.com), licensed under CC BY 4.0 '
                  '(https://creativecommons.org/licenses/by/4.0/). Edited and layered by tools/build-boss-music-five-armies.py.',
        'sourceBars': {'loop': [LOOP_BAR, LOOP_BAR + BARS - 1], 'intro': [INTRO_BAR, LOOP_BAR - 1], 'outro': OUTRO_BAR},
        'measured': report,
    }
    with open(os.path.join(out_dir, 'boss-music.json'), 'w') as f:
        json.dump(meta, f, indent=2)
        f.write('\n')
    print(json.dumps({k: meta[k] for k in ('barSeconds', 'loopStart', 'loopEnd', 'firstBeatAfterLoopStart', 'introHitAt')}))


if __name__ == '__main__':
    main()
