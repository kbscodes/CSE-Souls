#!/usr/bin/env python3
"""Build the classroom demo's new sound effects: the golden fog gate and Hartlof The Bull's new moves.

Every sound is synthesized with numpy, layered with a few of the project's OWN boss and impact mp3s
(decoded with macOS afconvert). Nothing is downloaded. Output: mono 16-bit WAV at 24 kHz, peak about
-1 dBFS, short fades at both ends (loops are crossfaded instead), written to
client/public/audio/sfx/game/<name>.wav, or <name>-1..3.wav for sounds with takes.

Run it with Blender's bundled Python, which has numpy:

  /Applications/Blender.app/Contents/Resources/4.3/python/bin/python3.11 tools/build-demo-sfx.py \
      [--scratch <folder for decoded mp3s>] [--only name,name] [--out client/public/audio/sfx/game]

Deterministic: every random layer has a fixed seed. It only ever writes the files listed in NAMES.
"""
import argparse
import os
import subprocess
import sys
import tempfile
import wave

import numpy as np

SR = 24000
PEAK = 10 ** (-1 / 20)
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
GAME_SFX = os.path.join(ROOT, 'client', 'public', 'audio', 'sfx', 'game')

# The project's own recordings used as layers. Decoded once into the scratch folder.
SOURCES = ['boss-roar-1', 'boss-roar-2', 'boss-leap-land', 'wind-heavy', 'binary-glitch', 'kill-thud',
           'crit-debris-1', 'crit-debris-2', 'boss-snort', 'boss-hoof-1', 'boss-stomp', 'crit-charge',
           'magic-impact-1', 'hit-heavy-1']

# ---------------------------------------------------------------- basics


def n_of(d):
    return int(round(d * SR))


def T(d):
    return np.arange(n_of(d)) / SR


def N(x):
    m = np.max(np.abs(x)) if len(x) else 0
    return x / m if m > 0 else x


def pow2(n):
    return 1 << int(np.ceil(np.log2(max(2, n))))


def varispeed(x, rate):
    """rate > 1 plays faster (higher, shorter)."""
    n = int(len(x) / rate)
    return np.interp(np.arange(n) * rate, np.arange(len(x)), x)


def tape(x, rates):
    """Variable-rate playback, one rate per output sample."""
    pos = np.concatenate([[0.0], np.cumsum(rates)[:-1]])
    pos = pos[pos < len(x) - 1]
    return np.interp(pos, np.arange(len(x)), x)


def spec(x, fn, circular=False):
    n = len(x)
    if circular:
        f = np.fft.rfftfreq(n, 1 / SR)
        return np.fft.irfft(np.fft.rfft(x) * fn(f), n)
    M = pow2(n + SR // 2)
    X = np.fft.rfft(x, M)
    f = np.fft.rfftfreq(M, 1 / SR)
    return np.fft.irfft(X * fn(f), M)[:n]


def lp(x, fc, order=2, circular=False):
    return spec(x, lambda f: 1 / np.sqrt(1 + (f / fc) ** (2 * order)), circular)


def hp(x, fc, order=2, circular=False):
    return spec(x, lambda f: 1 / np.sqrt(1 + (fc / np.maximum(f, 1e-3)) ** (2 * order)), circular)


def bp(x, lo, hi, order=2, circular=False):
    return hp(lp(x, hi, order, circular), lo, order, circular)


def conv(a, b):
    n = len(a) + len(b) - 1
    M = pow2(n)
    return np.fft.irfft(np.fft.rfft(a, M) * np.fft.rfft(b, M), M)[:n]


def reverb(x, wet=0.3, dur=1.6, tau=0.5, lpf=4500, seed=0, pre=0.015):
    """A dark hall: exponentially decaying filtered noise with a pre-delay. The tail is kept within len(x)."""
    r = np.random.default_rng(seed)
    t = T(dur)
    ir = lp(r.standard_normal(len(t)) * np.exp(-t / tau), lpf)
    ir[:n_of(pre)] = 0
    ir /= np.sqrt(np.sum(ir ** 2))
    w = conv(x, ir)[:len(x)]
    w = w * (np.max(np.abs(x)) / max(1e-9, np.max(np.abs(w))))
    return x + wet * w


def expenv(d, tau, att=0.002):
    t = T(d)
    a = np.minimum(1, t / att) if att > 0 else 1
    return np.exp(-t / tau) * a


def swell(d, peak_at, rise=2.0, fall_tau=0.4):
    """Rises as a power curve to 1 at peak_at, then decays."""
    t = T(d)
    up = np.clip(t / max(1e-4, peak_at), 0, 1) ** rise
    down = np.where(t > peak_at, np.exp(-(t - peak_at) / fall_tau), 1.0)
    return up * down


def noise(d, seed):
    return np.random.default_rng(seed).standard_normal(n_of(d))


def pink(d, seed):
    return N(spec(noise(d, seed), lambda f: 1 / np.sqrt(np.maximum(f, 20))))


def sine_f(freq, phase=0.0):
    """Sine from an instantaneous-frequency array."""
    return np.sin(2 * np.pi * np.cumsum(freq) / SR + phase)


def square_f(freq, duty=0.5):
    ph = (np.cumsum(freq) / SR) % 1.0
    return np.where(ph < duty, 1.0, -1.0)


def sub_drop(d, f_start, f_end, sweep_tau, tau, att=0.003, drive=2.0):
    """A sine that falls fast from f_start to f_end and then holds, gently driven."""
    t = T(d)
    f = f_end + (f_start - f_end) * np.exp(-t / sweep_tau)
    s = sine_f(f)
    s = np.tanh(drive * s) / np.tanh(drive)
    return s * expenv(d, tau, att)


def bell(d, f0, ratios=(1.0, 2.0, 2.76, 4.07, 5.40), tau=0.9, seed=0, vibrato=0.0, att=0.002):
    """Struck bell partials, each fading faster the higher it is, with optional slow vibrato."""
    r = np.random.default_rng(seed)
    t = T(d)
    out = np.zeros(len(t))
    wob = 1 + vibrato * np.sin(2 * np.pi * 4.6 * t + r.uniform(0, 6.28))
    for i, k in enumerate(ratios):
        out += sine_f(f0 * k * wob, r.uniform(0, 6.28)) * np.exp(-t / (tau / (1 + 0.45 * i))) / (1 + 0.6 * i)
    return out * np.minimum(1, t / att)


def sweep_noise(d, f0, f1, width=0.5, seed=0, curve=1.0, win=1024, hop=256, centre=None):
    """Noise through a log-gaussian band whose centre moves from f0 to f1 (or follows centre(u))."""
    n = n_of(d)
    src = np.random.default_rng(seed).standard_normal(n + win)
    out = np.zeros(n + win)
    w = np.hanning(win)
    fr = np.maximum(np.fft.rfftfreq(win, 1 / SR), 1)
    for s in range(0, n, hop):
        u = s / max(1, n - 1)
        fc = centre(s / SR) if centre else f0 * (f1 / f0) ** (u ** curve)
        X = np.fft.rfft(src[s:s + win] * w) * np.exp(-0.5 * (np.log2(fr / fc) / width) ** 2)
        out[s:s + win] += np.fft.irfft(X, win) * w
    return out[:n]


def crush(x, bits=5, hold=4):
    """Bit crusher: sample-and-hold plus coarse quantizing."""
    y = np.repeat(x[::hold], hold)[:len(x)]
    q = 2 ** (bits - 1)
    return np.round(y * q) / q


def crackle(d, seed, density_from=20.0, density_to=200.0):
    """Sparse bright clicks whose rate rises over the sound."""
    r = np.random.default_rng(seed)
    out = np.zeros(n_of(d))
    t = 0.0
    while t < d:
        i = n_of(t)
        k = min(len(out) - i, r.integers(8, 40))
        if k > 0:
            out[i:i + k] += r.uniform(-1, 1) * np.exp(-np.arange(k) / r.uniform(2, 8)) * np.sign(r.standard_normal(k))
        u = t / d
        t += r.exponential(1 / (density_from + (density_to - density_from) * u))
    return hp(out, 1500)


def trim(x, th=0.03, pre=0.001):
    a = np.abs(x)
    i = int(np.argmax(a > th * a.max()))
    return x[max(0, i - n_of(pre)):]


def cut(x, d, fade=0.03):
    y = x[:n_of(d)].copy()
    k = min(len(y), n_of(fade))
    if k:
        y[-k:] *= np.cos(np.linspace(0, np.pi / 2, k))
    return y


def sat(x, drive=1.5):
    return np.tanh(drive * x) / np.tanh(drive)


class Mix:
    def __init__(self, d):
        self.buf = np.zeros(n_of(d))

    def add(self, x, t=0.0, g=1.0):
        i = n_of(t)
        if i >= len(self.buf):
            return self
        seg = x[:len(self.buf) - i]
        self.buf[i:i + len(seg)] += g * seg
        return self


def make_loop(x, L, X):
    """x has L+X samples of continuous material: blend the overhang into the head (equal power)."""
    out = x[:L].copy()
    th = np.linspace(0, np.pi / 2, X)
    out[:X] = x[L:L + X] * np.cos(th) + x[:X] * np.sin(th)
    return out


# ---------------------------------------------------------------- sources


class Src:
    def __init__(self, scratch):
        self.scratch = scratch
        self.cache = {}
        os.makedirs(scratch, exist_ok=True)

    def get(self, name):
        if name not in self.cache:
            out = os.path.join(self.scratch, name + '.wav')
            if not os.path.exists(out):
                src = os.path.join(GAME_SFX, name + '.mp3')
                subprocess.run(['afconvert', '-f', 'WAVE', '-d', 'LEI16@24000', src, out], check=True)
            with wave.open(out, 'rb') as w:
                ch = w.getnchannels()
                rate = w.getframerate()
                data = np.frombuffer(w.readframes(w.getnframes()), dtype='<i2').astype('float64') / 32768
            if ch > 1:
                data = data.reshape(-1, ch).mean(1)
            if rate != SR:
                data = varispeed(data, rate / SR)
            self.cache[name] = N(data)
        return self.cache[name].copy()


S = None

# ---------------------------------------------------------------- shared layers


def choir(d, seed, notes=(146.8, 220.0, 293.7, 349.2), spread=10, vowel=((700, 1), (1150, 0.55), (2600, 0.25))):
    """Additive 'ah' pad: detuned voices with vibrato, shaped by vowel formants."""
    r = np.random.default_rng(seed)
    t = T(d)
    out = np.zeros(len(t))
    for f in notes:
        for _ in range(3):
            cents = r.uniform(-spread, spread)
            ff = f * 2 ** (cents / 1200) * (1 + 0.005 * np.sin(2 * np.pi * r.uniform(4.6, 5.8) * t + r.uniform(0, 6)))
            ph = 2 * np.pi * np.cumsum(ff) / SR + r.uniform(0, 6)
            out += sum(np.sin(k * ph) / k for k in range(1, int(5000 / f) + 1))

    def formant(f):
        lf = np.log2(np.maximum(f, 20))
        return sum(a * np.exp(-0.5 * ((lf - np.log2(fc)) / 0.2) ** 2) for fc, a in vowel) + 0.02
    return N(spec(out, formant))


def gold_chord(d, seed, notes=(440.0, 554.4, 659.3, 987.8), gap=0.11, tau=1.4, att=0.12, vibrato=0.003):
    """A soft shimmering chord of bell partials, each note entering a little after the last."""
    m = Mix(d)
    for i, f in enumerate(notes):
        b = bell(d, f, ratios=(1.0, 2.0, 3.0, 4.2), tau=tau, seed=seed + i, vibrato=vibrato, att=att)
        m.add(b, i * gap, 1 / (1 + 0.25 * i))
    return N(m.buf)


def sparkle(d, seed, count=40, lo=1800, hi=5200):
    r = np.random.default_rng(seed)
    m = Mix(d)
    for _ in range(count):
        t0 = r.uniform(0, d * 0.9)
        f = r.uniform(lo, hi)
        g = bell(0.25, f, ratios=(1.0, 2.7), tau=0.08, seed=int(r.integers(1 << 30)))
        m.add(g, t0, r.uniform(0.2, 1))
    return N(m.buf)


def boom(d, seed, f_start=90, f_end=30, tau=0.7, noise_g=0.5):
    """A huge low hit: driven sub drop plus a lowpassed noise body."""
    m = Mix(d)
    m.add(N(sub_drop(d, f_start, f_end, 0.09, tau, drive=2.5)), 0, 1)
    body = lp(noise(d, seed), 260, 3) * expenv(d, tau * 0.35, 0.002)
    m.add(N(body), 0, noise_g)
    crackt = hp(noise(0.05, seed + 1), 1200, 2) * expenv(0.05, 0.008, 0.0005)
    m.add(N(crackt), 0, 0.35)
    return m.buf


def zap(d, f0, f1, seed, rough=0.35):
    """An electric zap: a buzzy square sweeping from f0 to f1, rough with noise FM, crushed."""
    r = np.random.default_rng(seed)
    t = T(d)
    f = f0 * (f1 / f0) ** (t / d)
    f = f * (1 + rough * lp(r.standard_normal(len(t)), 900))
    x = square_f(np.maximum(f, 30), 0.3) + 0.6 * square_f(np.maximum(f * 1.503, 30), 0.5)
    x = crush(x * 0.5, bits=4, hold=3)
    return hp(x, 300) * expenv(d, d * 0.35, 0.001)


def hum_bed(d, seed):
    """The fog's voice, exactly periodic in 4 s: sines on a 0.25 Hz grid with slow LFOs on the same grid."""
    t = T(d)
    out = np.zeros(len(t))
    voices = [(110.0, 1.0, 0.25), (110.5, 0.8, 0.5), (165.0, 0.55, 0.75), (164.75, 0.45, 0.25),
              (220.0, 0.5, 0.5), (220.75, 0.4, 0.75), (330.0, 0.25, 0.25), (329.5, 0.2, 0.5),
              (440.0, 0.16, 0.75), (440.75, 0.12, 0.25), (660.0, 0.06, 0.5), (55.0, 0.3, 0.25)]
    r = np.random.default_rng(seed)
    for f, a, lfo in voices:
        ph = r.uniform(0, 6.28)
        out += a * np.sin(2 * np.pi * f * t + ph) * (0.75 + 0.25 * np.sin(2 * np.pi * lfo * t + r.uniform(0, 6.28)))
    return out


# ---------------------------------------------------------------- the sounds


def fog_enter():
    """Reaching into the mist: a breath opening, a gold shimmer, pressure, and a soft pop as you pass the middle."""
    d = 2.2
    m = Mix(d)
    breath = sweep_noise(d, 260, 2600, width=0.55, seed=11, curve=0.8) * swell(d, 1.05, 1.6, 0.45)
    m.add(N(breath), 0, 0.55)
    air = bp(pink(d, 12), 3000, 9000) * swell(d, 1.0, 2.0, 0.3)
    m.add(N(air), 0, 0.12)
    chord = gold_chord(d, 13, notes=(440.0, 554.4, 659.3, 830.6, 1318.5), gap=0.09, tau=1.2, att=0.18)
    m.add(chord * swell(d, 0.5, 1.2, 0.9), 0.02, 0.42)
    m.add(sparkle(d, 14, count=26, lo=2200, hi=5200) * swell(d, 0.9, 1.0, 0.5), 0, 0.12)
    t = T(d)
    pressure = (np.sin(2 * np.pi * 55 * t) + 0.6 * np.sin(2 * np.pi * 82.4 * t)) * swell(d, 1.05, 2.5, 0.35)
    m.add(N(pressure), 0, 0.5)
    # The pop of passing the mist's middle, about 1.05 s in (0.35 s reach + 0.7 s walking).
    pop = N(lp(noise(0.25, 15), 380, 3) * expenv(0.25, 0.04, 0.003)) * 0.6 + N(sub_drop(0.25, 120, 48, 0.03, 0.09)) * 0.8
    m.add(pop, 1.05, 0.7)
    muffle = lp(N(sweep_noise(0.9, 1800, 300, width=0.6, seed=16)) * expenv(0.9, 0.3, 0.02), 1200)
    m.add(N(muffle), 1.08, 0.25)
    return reverb(m.buf, wet=0.35, dur=1.4, tau=0.45, seed=17)


def fog_hum():
    """The mist humming while it stands: detuned drones and faint air, seamless at 4 s."""
    L = n_of(4.0)
    X = n_of(0.6)
    bed = hum_bed(4.0, 21)
    bed = lp(bed, 1600, circular=True)
    airy = bp(pink(4.0 + 0.6, 22), 1800, 5200)
    t = T(4.6)
    airy = airy * (0.7 + 0.3 * np.sin(2 * np.pi * 0.5 * t)) * (0.85 + 0.15 * np.sin(2 * np.pi * 0.25 * t + 1))
    airy = make_loop(airy, L, X)
    shimmer = hum_bed(4.0, 23)
    shimmer = hp(shimmer * shimmer, 600, circular=True)  # its own soft upper partials, still periodic
    return N(bed) * 0.8 + N(airy) * 0.09 + N(shimmer) * 0.06


def fog_seal():
    """The mist closing: a reversed swell sucked into a deep boom and a bright chime."""
    d = 1.8
    hit = 0.55
    m = Mix(d)
    swell_src = hum_bed(hit, 31) * expenv(hit, 0.3, 0.01) + 0.35 * bp(pink(hit, 32), 500, 4000) * expenv(hit, 0.2, 0.01)
    rev = reverb(N(swell_src), wet=0.7, dur=hit, tau=0.25, seed=33)[::-1]
    m.add(N(rev) * np.linspace(0.1, 1, len(rev)) ** 1.5, 0, 0.6)
    m.add(boom(d - hit, 34, 70, 30, 0.55, 0.45), hit, 0.75)
    whump = bp(noise(d - hit, 39), 180, 1400) * expenv(d - hit, 0.12, 0.004)
    m.add(N(whump), hit, 0.45)
    chime = bell(d - hit, 1318.5, ratios=(1.0, 2.0, 2.76, 3.9, 5.4), tau=1.0, seed=35, vibrato=0.002)
    chime += 0.6 * bell(d - hit, 1975.5, ratios=(1.0, 2.76, 5.4), tau=0.8, seed=36)
    m.add(N(chime), hit + 0.005, 0.55)
    m.add(sparkle(d - hit, 37, count=18, lo=2500, hi=6000) * expenv(d - hit, 0.35, 0.01), hit, 0.1)
    return reverb(m.buf, wet=0.35, dur=1.6, tau=0.5, seed=38)


def fog_clear():
    """The mist dissolving: a descending sparkle arpeggio, an exhale and a low release."""
    d = 2.4
    m = Mix(d)
    notes = [2637.0, 2217.5, 1975.5, 1661.2, 1480.0, 1318.5, 1108.7, 987.8, 830.6, 740.0, 659.3]
    for i, f in enumerate(notes):
        b = bell(0.9, f, ratios=(1.0, 2.0, 2.76, 4.07), tau=0.45, seed=41 + i, vibrato=0.002)
        m.add(N(b), 0.03 + i * 0.105, 0.42 * (1 - 0.04 * i))
    exhale = sweep_noise(d, 3200, 500, width=0.6, seed=52, curve=0.7) * swell(d, 0.35, 1.2, 0.6)
    m.add(N(exhale), 0, 0.42)
    t = T(d)
    release = (np.sin(2 * np.pi * 98 * t) + 0.5 * np.sin(2 * np.pi * 146.8 * t) + 0.3 * np.sin(2 * np.pi * 196 * t))
    m.add(N(release) * swell(d, 0.35, 1.0, 0.8), 0, 0.45)
    m.add(sparkle(d, 53, count=30, lo=2500, hi=6500) * swell(d, 0.4, 1, 0.6), 0, 0.1)
    return reverb(m.buf, wet=0.5, dur=2.0, tau=0.7, seed=54)


def boss_name_reveal():
    """The title card: a huge gong-like hit with inharmonic partials under a distant choir."""
    d = 3.0
    m = Mix(d)
    t = T(d)
    f0 = 55.0
    gong = np.zeros(len(t))
    ratios = [1.0, 1.47, 2.09, 2.56, 2.97, 3.84, 4.7, 5.93, 7.2, 8.7]
    r = np.random.default_rng(61)
    for i, k in enumerate(ratios):
        glide = 1 + 0.012 * np.exp(-t / 0.25)  # gongs sag in pitch just after the strike
        bloom = 1 - np.exp(-t / (0.01 + 0.025 * i))  # upper partials bloom in a moment late
        tau = 2.6 / (1 + 0.3 * i)
        gong += sine_f(f0 * k * glide, r.uniform(0, 6.28)) * np.exp(-t / tau) * bloom / (1 + 0.35 * i)
    m.add(N(sat(N(gong), 1.6)), 0, 0.9)
    strike = lp(noise(0.3, 62), 1400, 2) * expenv(0.3, 0.05, 0.001)
    m.add(N(strike), 0, 0.35)
    m.add(N(bell(d, 220.0, ratios=(1.0, 2.32, 3.17, 4.53), tau=1.2, seed=65)), 0, 0.22)
    m.add(N(sub_drop(d, 70, 41, 0.12, 1.3, drive=1.8)), 0, 0.7)
    pad = choir(d, 63, notes=(146.8, 220.0, 293.7, 349.2, 440.0))
    pad = lp(pad, 2200) * swell(d, 1.1, 1.4, 1.4)
    m.add(N(pad), 0.05, 0.32)
    out = reverb(m.buf, wet=0.55, dur=2.6, tau=0.9, lpf=3500, seed=64, pre=0.03)
    out[-n_of(0.8):] *= np.linspace(1, 0, n_of(0.8)) ** 1.5
    return out


def boss_gravity_charge():
    """Gravity Well tell: a rising sub swell, a warbling tone and crackle closing in."""
    d = 1.3
    m = Mix(d)
    t = T(d)
    sub = sine_f(34 + 40 * (t / d) ** 1.5) * swell(d, 1.15, 1.6, 0.1)
    m.add(N(sat(sub, 2.0)), 0, 0.9)
    wob = (180 + 420 * (t / d) ** 1.4) * (1 + 0.06 * np.sin(2 * np.pi * (7 + 14 * t / d) * t))
    tone = sine_f(wob) + 0.45 * sine_f(wob * 1.5) + 0.25 * square_f(wob * 0.5, 0.25)
    m.add(N(lp(tone, 2400)) * swell(d, 1.15, 2.2, 0.08), 0, 0.42)
    m.add(N(crackle(d, 71, 15, 240)) * swell(d, 1.2, 1.5, 0.1), 0, 0.3)
    suck = sweep_noise(d, 3500, 250, width=0.5, seed=72, curve=1.2) * swell(d, 1.2, 2.0, 0.08)
    m.add(N(suck), 0, 0.35)
    charge = cut(S.get('crit-charge'), d, 0.1)
    m.add(N(varispeed(charge, 0.7))[:n_of(d)], 0, 0.3)
    return reverb(m.buf, wet=0.25, dur=1.0, tau=0.35, seed=73)


def boss_gravity_pull():
    """The pull: a swirling whoosh circling the listener over a low drone, seamless at 2 s."""
    L = n_of(2.0)
    X = n_of(0.4)
    d = 2.4
    # The band centre and the level circle on a 2 s period, so the crossfaded loop never jumps.
    swirl = sweep_noise(d, 0, 0, width=0.45, seed=81, centre=lambda s: 800 * 2 ** (0.9 * np.sin(2 * np.pi * 1.0 * s)))
    t = T(d)
    circle = 0.6 + 0.4 * np.sin(2 * np.pi * 1.5 * t)
    swirl = make_loop(N(swirl) * circle, L, X)
    rush = make_loop(bp(pink(d, 82), 150, 900) * (0.75 + 0.25 * np.sin(2 * np.pi * 1.5 * t + 2.0)), L, X)
    tt = T(2.0)
    drone = np.sin(2 * np.pi * 49 * tt) + 0.6 * np.sin(2 * np.pi * 73.5 * tt) + 0.3 * np.sin(2 * np.pi * 98.5 * tt)
    drone *= 0.8 + 0.2 * np.sin(2 * np.pi * 0.5 * tt)
    drone = np.tanh(1.5 * drone)
    return N(swirl) * 0.55 + N(rush) * 0.35 + N(drone) * 0.6


def boss_gravity_burst():
    """The well collapsing: 0.3 s sucked in backwards, then a massive boom with debris."""
    d = 1.8
    hit = 0.3
    m = Mix(d)
    pre = bp(noise(0.6, 91), 300, 6000) * expenv(0.6, 0.15, 0.002)
    pre = reverb(N(pre), wet=0.8, dur=0.6, tau=0.25, seed=92)[::-1]
    pre = pre[-n_of(hit):] * np.linspace(0.2, 1, n_of(hit)) ** 2
    m.add(N(pre), 0, 0.6)
    m.add(boom(d - hit, 93, 95, 26, 0.8, 0.6), hit, 0.8)
    m.add(N(S.get('hit-heavy-1')), hit, 0.55)
    m.add(N(bp(noise(0.8, 95), 250, 2500)) * expenv(0.8, 0.14, 0.002), hit, 0.45)
    m.add(N(varispeed(S.get('kill-thud'), 0.72)), hit, 0.75)
    m.add(N(varispeed(S.get('boss-leap-land'), 0.85)), hit, 0.55)
    m.add(N(varispeed(S.get('crit-debris-1'), 0.9)), hit + 0.12, 0.6)
    gl = N(crush(N(varispeed(S.get('binary-glitch'), 0.75)), bits=5, hold=3))
    m.add(gl * expenv(len(gl) / SR, 0.35), hit + 0.03, 0.18)
    return reverb(m.buf, wet=0.4, dur=1.6, tau=0.55, seed=94)


def boss_rain_cast():
    """Binary Rain tell: the boss's roar pitched down, under a rising bit-crushed arpeggio."""
    d = 1.4
    m = Mix(d)
    roar = cut(varispeed(S.get('boss-roar-2'), 0.88), d, 0.2)
    m.add(N(roar), 0, 0.75)
    notes = [220.0, 261.6, 329.6, 392.0, 440.0, 523.3, 659.3, 784.0, 880.0, 1046.5, 1318.5, 1568.0, 1760.0]
    step = 0.075
    for i, f in enumerate(notes):
        tt = T(step * 1.6)
        blip = square_f(np.full(len(tt), f), 0.5) * expenv(step * 1.6, step * 0.7, 0.001)
        m.add(crush(blip * 0.8, bits=3, hold=4), 0.2 + i * step, 0.17 * (0.7 + 0.3 * i / len(notes)))
    m.add(N(hp(S.get('binary-glitch'), 400)), 0.25, 0.2)
    return reverb(m.buf, wet=0.3, dur=1.2, tau=0.4, seed=101)


def boss_glyph_impact(k):
    """One falling glyph landing: a crushed digital crack, a high square blip and a short thud."""
    d = 0.6
    m = Mix(d)
    seed = 110 + 10 * k
    r = np.random.default_rng(seed)
    click = crush(N(hp(noise(0.03, seed), 1500, 2)) * expenv(0.03, 0.006, 0.0003), bits=3, hold=2)
    m.add(click, 0, 1.0)
    m.add(N(bp(noise(0.12, seed + 4), 700, 3200)) * expenv(0.12, 0.018, 0.0004), 0, 0.6)
    f = [1760.0, 2349.3, 1567.98][k - 1]
    tt = T(0.09)
    blip = square_f(f * (1 - 0.35 * tt / 0.09), 0.5) * expenv(0.09, 0.03, 0.0005)
    m.add(crush(blip, bits=4, hold=2), 0.004, 0.5)
    m.add(N(sub_drop(0.35, 140 + 20 * k, 48, 0.02, 0.07, drive=2.5)), 0, 0.7)
    m.add(N(lp(noise(0.2, seed + 1), 900, 2) * expenv(0.2, 0.03, 0.001)), 0, 0.4)
    m.add(N(hp(noise(0.3, seed + 2), 3000)) * expenv(0.3, 0.06, 0.002) * r.uniform(0.6, 1), 0.01, 0.12)
    return reverb(m.buf, wet=0.25, dur=0.5, tau=0.15, seed=seed + 3)


def boss_dive_launch():
    """Stack Overflow take-off: hooves scraping stone, then a heavy upward whoosh."""
    d = 1.1
    m = Mix(d)
    scrape = bp(noise(0.3, 121), 1200, 4200) * (0.6 + 0.4 * np.sign(np.sin(2 * np.pi * 31 * T(0.3)))) * expenv(0.3, 0.09, 0.005)
    m.add(N(scrape), 0, 0.4)
    m.add(N(varispeed(S.get('boss-hoof-1'), 0.8)), 0, 0.7)
    m.add(N(varispeed(S.get('boss-stomp'), 1.1)), 0.02, 0.45)
    whoosh = sweep_noise(d - 0.12, 180, 2600, width=0.5, seed=122, curve=0.6) * swell(d - 0.12, 0.45, 1.4, 0.3)
    m.add(N(whoosh), 0.12, 0.8)
    wind = varispeed(S.get('wind-heavy'), 0.75)
    m.add(N(wind), 0.1, 0.45)
    m.add(N(sub_drop(0.6, 75, 40, 0.06, 0.2)), 0.02, 0.6)
    return reverb(m.buf, wet=0.3, dur=1.0, tau=0.35, seed=123)


def boss_dive_fall():
    """Before the impact: a descending scream and a rush of air growing louder."""
    d = 1.5
    m = Mix(d)
    t = T(d)
    f = 2400 * (520 / 2400) ** (t / d)
    grow = (t / d) ** 2.2
    scream = sine_f(f) + 0.5 * sine_f(f * 1.008) + 0.35 * sine_f(f * 0.5)
    scream = np.tanh(2.2 * scream) * (1 + 0.15 * np.sin(2 * np.pi * 23 * t))
    m.add(N(lp(scream, 4000)) * grow, 0, 0.55)
    rush = sweep_noise(d, 900, 2600, width=0.6, seed=131, curve=1.5) * grow
    m.add(N(rush), 0, 0.6)
    m.add(N(lp(noise(d, 132), 300) * grow ** 1.4), 0, 0.5)
    out = reverb(m.buf, wet=0.2, dur=0.8, tau=0.25, seed=133)
    k = n_of(0.05)
    out[-k:] *= np.linspace(1, 0, k)  # the impact takes over at once
    return out


def boss_dive_impact():
    """Stack Overflow landing: the leap landing, a sub drop, a glitch burst and a long debris tail."""
    d = 2.4
    m = Mix(d)
    m.add(N(S.get('boss-leap-land')), 0, 0.8)
    m.add(boom(d, 141, 110, 24, 0.9, 0.55), 0, 0.8)
    m.add(N(S.get('hit-heavy-1')), 0, 0.5)
    m.add(N(varispeed(S.get('magic-impact-1'), 0.7)), 0.01, 0.4)
    m.add(N(varispeed(S.get('kill-thud'), 0.65)), 0, 0.6)
    glitch = crush(N(varispeed(S.get('binary-glitch'), 0.9)), bits=4, hold=3)
    m.add(glitch * expenv(len(glitch) / SR, 0.25), 0.04, 0.4)
    m.add(N(varispeed(S.get('crit-debris-1'), 0.85)), 0.15, 0.6)
    m.add(N(varispeed(S.get('crit-debris-2'), 0.95)), 0.45, 0.3)
    return reverb(m.buf, wet=0.45, dur=2.0, tau=0.7, seed=142)


def boss_fork_launch():
    """Fork Bomb: an electric charge zap and an orb whooshing away."""
    d = 0.9
    m = Mix(d)
    m.add(N(zap(0.35, 220, 1400, 151, 0.4)), 0, 0.55)
    m.add(N(crackle(0.4, 152, 120, 300)) * expenv(0.4, 0.15), 0, 0.3)
    orb = sweep_noise(d - 0.08, 500, 2200, width=0.45, seed=153, centre=lambda s: 600 + 1600 * np.sin(np.pi * min(1, s / 0.8)))
    m.add(N(orb) * swell(d - 0.08, 0.25, 1.2, 0.25), 0.08, 0.6)
    t = T(d - 0.05)
    hum = sine_f(330 + 80 * np.sin(2 * np.pi * 9 * t)) * swell(d - 0.05, 0.15, 1, 0.25)
    m.add(N(hum), 0.05, 0.25)
    m.add(N(varispeed(S.get('magic-impact-1'), 1.3)), 0, 0.3)
    return reverb(m.buf, wet=0.3, dur=0.8, tau=0.3, seed=154)


def boss_fork_split():
    """An orb splitting: two crackling zaps a breath apart."""
    d = 0.6
    m = Mix(d)
    m.add(N(zap(0.16, 1500, 600, 161, 0.5)), 0, 0.7)
    m.add(N(zap(0.2, 1300, 420, 162, 0.5)), 0.085, 0.7)
    m.add(N(crackle(0.35, 163, 400, 120)) * expenv(0.35, 0.1), 0, 0.35)
    m.add(N(sub_drop(0.25, 160, 70, 0.02, 0.06)), 0, 0.4)
    return reverb(m.buf, wet=0.3, dur=0.5, tau=0.15, seed=164)


def boss_phase_shift():
    """Phase two, played at the nova: a boom and a glitch burst, then a long slowed roar over a swelling choir."""
    d = 3.2
    m = Mix(d)
    m.add(boom(1.6, 173, 110, 26, 0.7, 0.6), 0, 1.0)
    m.add(N(varispeed(S.get('kill-thud'), 0.6)), 0, 0.6)
    m.add(N(S.get('hit-heavy-1')), 0, 0.4)
    gl = crush(N(S.get('binary-glitch')), bits=4, hold=4)
    m.add(gl * expenv(len(gl) / SR, 0.3), 0.02, 0.3)
    # The glitch keeps climbing under the roar, like something overclocking.
    t = T(1.6)
    rise = square_f(160 * 2 ** (3 * (t / 1.6) ** 1.2), 0.4)
    rise = crush(rise * swell(1.6, 1.2, 1.2, 0.2), bits=3, hold=5)
    m.add(N(hp(rise, 200)), 0.25, 0.14)
    m.add(N(crackle(1.8, 172, 260, 20)) * expenv(1.8, 0.7), 0.05, 0.16)
    roar = varispeed(S.get('boss-roar-1'), 0.62)
    roar = np.tanh(1.6 * N(lp(roar, 3500)))
    m.add(N(roar), 0.12, 0.75)
    pad = choir(d, 171, notes=(110.0, 164.8, 220.0, 261.6, 329.6), vowel=((600, 1), (1000, 0.5), (2500, 0.25)))
    m.add(pad * swell(d, 1.3, 1.5, 0.9), 0, 0.42)
    out = reverb(m.buf, wet=0.45, dur=1.8, tau=0.6, seed=174)
    out[-n_of(0.6):] *= np.linspace(1, 0, n_of(0.6)) ** 1.5
    return out


def boss_respawn():
    """The professor returns: a rising rumble and a reversed roar, sealed with a chime and a thump."""
    d = 2.6
    hit = 1.85
    m = Mix(d)
    t = T(d)
    rumble = lp(noise(d, 181), 180, 3) * swell(d, hit, 1.8, 0.25)
    m.add(N(rumble), 0, 0.7)
    sub = sine_f(32 + 26 * np.clip(t / hit, 0, 1)) * swell(d, hit, 2.0, 0.3)
    m.add(N(sat(sub, 2)), 0, 0.6)
    roar = varispeed(S.get('boss-roar-2'), 0.8)
    roar = reverb(N(roar), wet=0.6, dur=1.2, tau=0.4, seed=182)[::-1]
    roar = roar[-n_of(hit):]
    m.add(N(roar) * np.linspace(0.2, 1, len(roar)) ** 1.5, 0, 0.7)
    chime = bell(d - hit, 987.8, ratios=(1.0, 2.0, 2.76, 4.07, 5.4), tau=0.9, seed=183) + 0.5 * bell(d - hit, 1480.0, seed=184, tau=0.7)
    m.add(N(chime), hit, 0.5)
    m.add(boom(d - hit, 185, 80, 32, 0.4, 0.4), hit, 0.6)
    m.add(N(S.get('hit-heavy-1')), hit, 0.35)
    return reverb(m.buf, wet=0.4, dur=1.4, tau=0.5, seed=186)


# name -> (builder, takes, loop)
NAMES = {
    'fog-enter': (fog_enter, 1, False),
    'fog-hum': (fog_hum, 1, True),
    'fog-seal': (fog_seal, 1, False),
    'fog-clear': (fog_clear, 1, False),
    'boss-name-reveal': (boss_name_reveal, 1, False),
    'boss-gravity-charge': (boss_gravity_charge, 1, False),
    'boss-gravity-pull': (boss_gravity_pull, 1, True),
    'boss-gravity-burst': (boss_gravity_burst, 1, False),
    'boss-rain-cast': (boss_rain_cast, 1, False),
    'boss-glyph-impact': (boss_glyph_impact, 3, False),
    'boss-dive-launch': (boss_dive_launch, 1, False),
    'boss-dive-fall': (boss_dive_fall, 1, False),
    'boss-dive-impact': (boss_dive_impact, 1, False),
    'boss-fork-launch': (boss_fork_launch, 1, False),
    'boss-fork-split': (boss_fork_split, 1, False),
    'boss-phase-shift': (boss_phase_shift, 1, False),
    'boss-respawn': (boss_respawn, 1, False),
}


def finish(x, loop):
    x = np.asarray(x, dtype='float64')
    if loop:
        x = hp(x, 25, 2, circular=True)  # circular, so the end still runs straight into the start
    else:
        x = hp(x, 25, 2)
        a = n_of(0.004)
        x[:a] *= np.linspace(0, 1, a)
        k = n_of(0.03)
        x[-k:] *= np.cos(np.linspace(0, np.pi / 2, k)) ** 2
    return x * (PEAK / max(1e-9, np.max(np.abs(x))))


def write_wav(path, x):
    data = np.clip(np.round(x * 32767), -32768, 32767).astype('<i2')
    with wave.open(path, 'wb') as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes(data.tobytes())


def main():
    global S
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('--scratch', default=os.path.join(tempfile.gettempdir(), 'cse-souls-demo-sfx'))
    p.add_argument('--out', default=GAME_SFX)
    p.add_argument('--only', default='')
    a = p.parse_args()
    S = Src(a.scratch)
    only = {n for n in a.only.split(',') if n}
    total = 0
    for name, (build, takes, loop) in NAMES.items():
        if only and name not in only:
            continue
        for k in range(1, takes + 1):
            x = finish(build(k) if takes > 1 else build(), loop)
            file = f'{name}-{k}.wav' if takes > 1 else f'{name}.wav'
            path = os.path.join(a.out, file)
            write_wav(path, x)
            size = os.path.getsize(path)
            total += size
            # How much of the file is the loud part, as a quick check that nothing is mostly silence.
            rms = 20 * np.log10(max(1e-9, np.sqrt(np.mean(x ** 2))))
            print(f'{file:28s} {len(x) / SR:5.2f} s  {size / 1024:6.1f} KB  rms {rms:6.1f} dBFS')
    print(f'total {total / 1024 / 1024:.2f} MB')


if __name__ == '__main__':
    sys.exit(main())
