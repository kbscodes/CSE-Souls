#!/usr/bin/env python3
"""Build the heavy-attack sound effects (SPEC2.md section 3.8).

Every sound is synthesized with numpy and layered with a few of the project's OWN mp3s (decoded with macOS
afconvert). Nothing is downloaded. Output: mono 16-bit WAV at 24 kHz, peak about -1 dBFS, short fades at both
ends (the charge loop is crossfaded instead, so it repeats without a seam), written to
client/public/audio/sfx/game/<name>.wav, or <name>-1..2.wav for the impact takes.

Run it with Blender's bundled Python, which has numpy (there is no scipy):

  /Applications/Blender.app/Contents/Resources/4.3/python/bin/python3.11 tools/build-heavy-sfx.py \
      [client/public/audio/sfx/game] [--scratch <folder for decoded mp3s>] [--only name,name]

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


def reverb(x, wet=0.3, dur=1.2, tau=0.4, lpf=5000, seed=0, pre=0.012):
    """A dark room: exponentially decaying filtered noise with a pre-delay. The tail is kept within len(x)."""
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


def sine_f(freq, phase=0.0):
    """Sine from an instantaneous-frequency array."""
    return np.sin(2 * np.pi * np.cumsum(freq) / SR + phase)


def saw_f(freq, phase=0.0):
    ph = (np.cumsum(freq) / SR + phase) % 1.0
    return 2 * ph - 1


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
    """Struck bell partials, each fading faster the higher it is."""
    r = np.random.default_rng(seed)
    t = T(d)
    out = np.zeros(len(t))
    wob = 1 + vibrato * np.sin(2 * np.pi * 4.6 * t + r.uniform(0, 6.28))
    for i, k in enumerate(ratios):
        out += sine_f(f0 * k * wob, r.uniform(0, 6.28)) * np.exp(-t / (tau / (1 + 0.45 * i))) / (1 + 0.6 * i)
    return out * np.minimum(1, t / att)


def sweep_noise(d, f0, f1, width=0.5, seed=0, curve=1.0, win=1024, hop=256, centre=None):
    """Noise through a log-gaussian band whose centre moves from f0 to f1 (or follows centre(t))."""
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
    """Sparse bright clicks whose rate moves over the sound."""
    r = np.random.default_rng(seed)
    out = np.zeros(n_of(d))
    t = 0.0
    while t < d:
        i = n_of(t)
        k = min(len(out) - i, int(r.integers(8, 40)))
        if k > 0:
            out[i:i + k] += r.uniform(-1, 1) * np.exp(-np.arange(k) / r.uniform(2, 8)) * np.sign(r.standard_normal(k))
        u = t / d
        t += r.exponential(1 / (density_from + (density_to - density_from) * u))
    return hp(out, 1500)


def sat(x, drive=1.5):
    return np.tanh(drive * x) / np.tanh(drive)


def cut(x, d, fade=0.03):
    y = x[:n_of(d)].copy()
    if len(y) < n_of(d):
        y = np.concatenate([y, np.zeros(n_of(d) - len(y))])
    k = min(len(y), n_of(fade))
    if k:
        y[-k:] *= np.cos(np.linspace(0, np.pi / 2, k))
    return y


def trim(x, th=0.03, pre=0.001):
    a = np.abs(x)
    i = int(np.argmax(a > th * a.max()))
    return x[max(0, i - n_of(pre)):]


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


# ---------------------------------------------------------------- the project's own recordings


class Src:
    def __init__(self, scratch):
        self.scratch = scratch
        self.cache = {}
        os.makedirs(scratch, exist_ok=True)

    def get(self, name):
        if name not in self.cache:
            out = os.path.join(self.scratch, 'heavy-src-' + name + '.wav')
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
            self.cache[name] = N(trim(data, 0.02))
        return self.cache[name].copy()


S = None

# ---------------------------------------------------------------- shared layers


def blips(d, seed, count, lo, hi, spread, tau=0.035, square=True):
    """A run of short digital blips (the 'binary' voice): square or sine pips on a random pitch grid."""
    r = np.random.default_rng(seed)
    m = Mix(d)
    scale = np.array([0, 3, 5, 7, 10, 12, 15, 17, 19, 22, 24])  # minor pentatonic-ish, two octaves
    for i in range(count):
        t0 = (i / max(1, count - 1)) * spread + r.uniform(-0.006, 0.006)
        f = lo * 2 ** (r.choice(scale) / 12) * (hi / lo) ** (i / max(1, count))
        dd = 0.09
        tone = square_f(np.full(n_of(dd), f), 0.35) if square else np.sin(2 * np.pi * f * T(dd))
        tone = 0.7 * tone + 0.3 * np.sin(2 * np.pi * 2 * f * T(dd))
        m.add(tone * expenv(dd, tau, 0.0008), max(0, t0), r.uniform(0.55, 1))
    return m.buf


def whoosh(d, f0, f1, seed, peak_at, width=0.6):
    return N(sweep_noise(d, f0, f1, width, seed, curve=0.8)) * swell(d, peak_at, 1.6, d * 0.25)


def glitch_stutter(x, seed, slices=5, size=0.025):
    """Repeats tiny slices of x, like a skipping disc."""
    r = np.random.default_rng(seed)
    out = x.copy()
    for _ in range(slices):
        a = int(r.integers(0, max(1, len(x) - n_of(size * 3))))
        piece = x[a:a + n_of(size)]
        for k in range(1, int(r.integers(2, 4))):
            b = a + k * len(piece)
            if b + len(piece) < len(out):
                out[b:b + len(piece)] = piece * (0.9 ** k)
    return out


# ---------------------------------------------------------------- windups


def windup_heavy():
    d = 0.9
    m = Mix(d)
    # The hoist: a low noise swell grinding upward.
    grind = sweep_noise(d, 90, 380, 0.55, 11, curve=1.2) * swell(d, 0.75, 1.4, 0.2)
    m.add(N(grind), 0, 0.8)
    # Creaking metal: inharmonic partials with a slow, uneven wobble.
    t = T(d)
    creak = np.zeros(len(t))
    for i, f in enumerate((312.0, 471.0, 689.0, 1043.0)):
        wob = 1 + 0.012 * np.sin(2 * np.pi * (3.1 + i) * t) + 0.006 * lp(noise(d, 20 + i), 30)
        creak += sine_f(f * wob) / (1 + i)
    creak *= (0.5 + 0.5 * np.abs(np.sin(2 * np.pi * 7.3 * t))) * swell(d, 0.5, 1.2, 0.3)
    m.add(N(creak), 0.05, 0.28)
    # A low rune hum climbing a fourth, the magic waking in the head.
    f = 55 * 2 ** ((5 / 12) * np.clip(t / 0.8, 0, 1))
    hum = sat(sine_f(f) + 0.5 * sine_f(f * 2) + 0.25 * sine_f(f * 3.01), 1.6)
    m.add(N(hum) * swell(d, 0.8, 1.8, 0.15), 0, 0.6)
    # Grit from the project's own debris.
    deb = S.get('crit-debris-1')
    deb = cut(lp(varispeed(deb, 0.7), 1800), d)
    m.add(N(deb) * expenv(d, 0.25), 0.0, 0.25)
    return cut(reverb(m.buf, 0.2, seed=3), d)


def windup_blade():
    d = 0.7
    m = Mix(d)
    # The steel ring: inharmonic bell partials around 2.4 kHz.
    ring = bell(d, 2400, ratios=(1.0, 1.47, 2.09, 2.56), tau=0.55, seed=4, vibrato=0.002)
    m.add(N(ring), 0, 0.55)
    # Rising airy shimmer.
    air = sweep_noise(d, 1800, 7000, 0.5, 5, curve=0.9) * swell(d, 0.6, 1.5, 0.15)
    m.add(N(air), 0, 0.45)
    # Soft digital chirps, a few bits falling off the edge.
    m.add(N(blips(d, 6, 6, 1500, 3200, 0.45, tau=0.02, square=False)), 0.12, 0.25)
    # A drawn whisper of steel: the project's own light swing, slowed.
    sw = S.get('swing-light-1')
    m.add(N(hp(varispeed(sw, 0.8), 900)), 0.02, 0.3)
    return cut(reverb(m.buf, 0.28, seed=7, tau=0.5), d)


def windup_bow():
    d = 0.8
    m = Mix(d)
    t = T(d)
    # String creak: pulsed band-passed noise whose pulses quicken as it draws.
    rate = 14 + 30 * (t / d)
    pulses = np.maximum(0, np.sin(2 * np.pi * np.cumsum(rate) / SR)) ** 6
    creak = bp(noise(d, 8), 700, 2400) * pulses * swell(d, 0.65, 1.0, 0.2)
    m.add(N(creak), 0, 0.6)
    # The rising hum of light gathering in the arrow.
    f = 180 * (720 / 180) ** (np.clip(t / 0.75, 0, 1) ** 1.3)
    hum = sine_f(f) + 0.35 * sine_f(f * 2.005) + 0.15 * sine_f(f * 3)
    m.add(N(hum) * swell(d, 0.72, 2.0, 0.12), 0, 0.55)
    bow = S.get('bow-draw')
    m.add(N(bow), 0, 0.45)
    return cut(reverb(m.buf, 0.2, seed=9), d)


def windup_magic():
    d = 0.8
    m = Mix(d)
    t = T(d)
    # The inhale: a reversed noise swell through a rising band-pass.
    swoosh = sweep_noise(d, 400, 3800, 0.45, 12, curve=1.4)
    m.add(N(swoosh) * swell(d, 0.72, 2.4, 0.08), 0, 0.7)
    # A chorus of detuned sines rising together.
    ch = np.zeros(len(t))
    r = np.random.default_rng(13)
    for f in (220.0, 330.0, 440.0, 660.0):
        for _ in range(3):
            ff = f * 2 ** (r.uniform(-14, 14) / 1200) * (1 + 0.25 * (t / d) ** 2)
            ch += sine_f(ff, r.uniform(0, 6.28))
    m.add(N(ch) * swell(d, 0.7, 1.6, 0.12), 0, 0.5)
    # The project's own spell gather, under it.
    gather = S.get('crit-magic-gather')
    m.add(N(cut(gather, d)) * swell(d, 0.6, 1.0, 0.2), 0, 0.35)
    m.add(N(crush(crackle(d, 14, 10, 80), 5, 3)), 0, 0.12)
    return cut(reverb(m.buf, 0.3, seed=15, tau=0.5), d)


# ---------------------------------------------------------------- charge


def charge_loop():
    """1.6 s exactly, seamless: every periodic part repeats on a 1/1.6 Hz grid and the rest is crossfaded."""
    L = n_of(1.6)
    X = n_of(0.25)
    d = (L + X) / SR
    t = np.arange(L + X) / SR
    grid = 1 / 1.6  # 0.625 Hz
    # Two detuned saws a few grid steps apart, so their beating repeats exactly every 1.6 s.
    f1 = 110.0
    f2 = 110.0 + 2 * grid
    saws = saw_f(np.full(len(t), f1)) + saw_f(np.full(len(t), f2), 0.31) + 0.5 * saw_f(np.full(len(t), 2 * f1 + grid), 0.6)
    saws = lp(saws, 700, 3)
    trem = 0.62 + 0.38 * np.sin(2 * np.pi * (10 * grid) * t)  # 6.25 Hz throb
    bed = saws * trem
    sub = np.sin(2 * np.pi * 55.0 * t) * (0.8 + 0.2 * np.sin(2 * np.pi * grid * t))
    crack = crush(crackle(d, 21, 40, 40), 4, 3) * (0.5 + 0.5 * np.sin(2 * np.pi * 2 * grid * t) ** 2)
    shimmer = sum(np.sin(2 * np.pi * f * t + i) for i, f in enumerate((880.0, 880.0 + 3 * grid, 1320.0))) * 0.25
    x = 0.9 * N(bed) + 0.45 * sub + 0.18 * N(crack) + 0.12 * N(shimmer) * (0.6 + 0.4 * np.sin(2 * np.pi * 3 * grid * t))
    return make_loop(x, L, X)


def charged():
    d = 0.6
    m = Mix(d)
    # A bright ping: root, fifth and octave.
    for f, g in ((1318.5, 1.0), (1975.5, 0.6), (2637.0, 0.45)):
        m.add(N(bell(d, f, ratios=(1.0, 2.0, 3.0), tau=0.45, seed=int(f))), 0, g)
    x = N(m.buf)
    # A short glitch stutter on the attack.
    x = glitch_stutter(x, 22, slices=2, size=0.018)
    m2 = Mix(d)
    m2.add(x, 0, 1)
    m2.add(N(crush(hp(noise(0.08, 23), 2000), 3, 6)) * expenv(0.08, 0.02, 0.001), 0, 0.3)
    return cut(reverb(m2.buf, 0.3, seed=24, tau=0.35), d)


# ---------------------------------------------------------------- releases


def release_slam():
    d = 1.8
    m = Mix(d)
    # A huge sub thump.
    m.add(N(sub_drop(d, 110, 32, 0.08, 0.55, drive=3.0)), 0, 1.0)
    # The noise crack.
    crk = hp(noise(0.12, 31), 900) * expenv(0.12, 0.018, 0.0005)
    m.add(N(crk), 0, 0.55)
    # Ground body and the project's own landing.
    land = S.get('boss-leap-land')
    m.add(N(lp(land, 2500)), 0, 0.6)
    # The rubble tail.
    deb = S.get('crit-debris-2')
    m.add(N(deb), 0.08, 0.45)
    rubble = lp(noise(d, 32), 1400) * swell(d, 0.12, 0.6, 0.45)
    rubble *= 0.6 + 0.4 * (lp(np.abs(noise(d, 33)), 25) > 0.6)
    m.add(N(rubble), 0.05, 0.25)
    # A falling rune chord.
    t = T(d)
    fall = 2 ** (-(5 / 12) * np.clip(t / 1.2, 0, 1))
    chord = sum(sine_f(f * fall) / (1 + i) for i, f in enumerate((146.8, 220.0, 293.7, 349.2)))
    m.add(N(chord) * swell(d, 0.1, 1.0, 0.6), 0.04, 0.35)
    return cut(reverb(sat(m.buf, 1.2), 0.3, dur=1.6, tau=0.55, seed=34), d)


def release_wave():
    d = 1.4
    m = Mix(d)
    # The fast whoosh.
    m.add(whoosh(d, 600, 5200, 41, 0.12, 0.55), 0, 0.85)
    # A cut of steel at the start.
    m.add(N(bell(0.5, 3100, ratios=(1.0, 1.5, 2.3), tau=0.18, seed=42)), 0, 0.3)
    # A shimmering cascade of high blips, falling like a binary arpeggio.
    cascade = blips(d, 43, 14, 2600, 1300, 0.55, tau=0.03)
    m.add(N(cascade) * swell(d, 0.15, 0.6, 0.5), 0.05, 0.4)
    # The airy tail.
    tail = sweep_noise(d, 5000, 2200, 0.7, 44) * swell(d, 0.35, 1.0, 0.45)
    m.add(N(tail), 0.08, 0.35)
    sw = S.get('crit-blade-dash')
    m.add(N(hp(sw, 600)), 0, 0.35)
    return cut(reverb(m.buf, 0.3, seed=45, tau=0.6), d)


def release_pierce():
    d = 1.0
    m = Mix(d)
    # The sharp crack.
    m.add(N(hp(noise(0.06, 51), 1500)) * expenv(0.06, 0.01, 0.0003), 0, 0.8)
    m.add(N(sub_drop(0.4, 160, 60, 0.03, 0.08, drive=2.0)), 0, 0.5)
    # The sonic zip: a fast downward sweep.
    t = T(d)
    f = 3800 * (250 / 3800) ** np.clip(t / 0.22, 0, 1)
    zip_ = sine_f(f) + 0.4 * square_f(f * 0.5, 0.3)
    m.add(N(zip_) * expenv(d, 0.12, 0.001), 0, 0.5)
    # The glassy ring.
    m.add(N(bell(d, 1760, ratios=(1.0, 2.32, 3.86, 5.1), tau=0.5, seed=52)), 0.01, 0.4)
    rel = S.get('crit-bow-release')
    m.add(N(rel), 0, 0.4)
    return cut(reverb(m.buf, 0.25, seed=53, tau=0.5), d)


def release_beam():
    d = 1.6
    m = Mix(d)
    t = T(d)
    # The rising whine, snapping at 0.16 s.
    snap = 0.16
    fw = 400 * (2400 / 400) ** np.clip(t / snap, 0, 1)
    whine = sine_f(fw) * np.where(t < snap, (t / snap) ** 2, 0)
    m.add(N(whine), 0, 0.5)
    # The buzzing beam: a square-wave bed for about half a second.
    fb = 82.4 * (1 + 0.01 * np.sin(2 * np.pi * 9 * t))
    buzz = square_f(fb, 0.4) + 0.6 * square_f(fb * 1.5, 0.5) + 0.35 * square_f(fb * 4.01, 0.5)
    buzz = lp(crush(buzz * 0.4, 6, 2), 3800)
    env = np.where(t < snap, 0, np.where(t < snap + 0.5, 1.0, np.exp(-(t - snap - 0.5) / 0.22)))
    m.add(N(buzz) * env, 0, 0.6)
    # The blast at the snap.
    m.add(N(sub_drop(1.0, 140, 45, 0.05, 0.3, drive=2.5)), snap, 0.7)
    m.add(N(hp(noise(0.1, 61), 1200)) * expenv(0.1, 0.02, 0.0005), snap, 0.4)
    blast = S.get('crit-magic-blast')
    m.add(N(blast), snap, 0.4)
    # Scrolling bits over the beam.
    m.add(N(blips(0.6, 62, 16, 900, 2200, 0.5, tau=0.02)), snap + 0.02, 0.18)
    return cut(reverb(m.buf, 0.28, seed=63, tau=0.55), d)


def release_swarm():
    d = 1.0
    m = Mix(d)
    r = np.random.default_rng(71)
    # A burst of chirpy blips spread in pitch and time.
    for i in range(8):
        t0 = 0.02 + i * 0.035 + r.uniform(-0.01, 0.01)
        f0 = r.uniform(900, 2400)
        dd = 0.14
        tt = T(dd)
        f = f0 * (1 + r.choice([-1, 1]) * 0.6 * tt / dd)
        chirp = sine_f(f) + 0.3 * square_f(f * 2, 0.4)
        m.add(chirp * expenv(dd, 0.04, 0.001), t0, r.uniform(0.5, 1))
    # A soft whoosh.
    m.add(whoosh(d, 500, 3000, 72, 0.15, 0.6), 0, 0.5)
    cast = S.get('cast-magic-2')
    m.add(N(cast), 0, 0.35)
    return cut(reverb(m.buf, 0.3, seed=73, tau=0.5), d)


def release_whirl():
    d = 1.2
    m = Mix(d)
    # The circular whoosh: noise with its band swinging at 3 Hz.
    def centre(tt):
        return 1300 * 2 ** (1.1 * np.sin(2 * np.pi * 3.0 * tt))
    circ = sweep_noise(d, 0, 0, 0.5, 81, centre=centre) * swell(d, 0.25, 1.0, 0.4)
    m.add(N(circ), 0, 0.8)
    m.add(N(lp(noise(d, 82), 400)) * swell(d, 0.2, 1.0, 0.35), 0, 0.3)
    # Glitch ticks.
    m.add(N(crush(crackle(d, 83, 30, 10), 4, 4)), 0.05, 0.25)
    m.add(N(blips(d, 84, 6, 700, 1600, 0.35, tau=0.015)), 0.1, 0.15)
    sw = S.get('swing-heavy-2')
    m.add(N(hp(sw, 300)), 0.03, 0.35)
    return cut(reverb(m.buf, 0.25, seed=85, tau=0.45), d)


# ---------------------------------------------------------------- impacts


def impact_heavy(k):
    d = 0.7
    m = Mix(d)
    hit = S.get('hit-heavy-%d' % k)
    m.add(N(hit), 0, 0.9)
    m.add(N(sub_drop(d, 95 + 12 * k, 38, 0.05, 0.22, drive=2.8)), 0, 0.8)
    crunch = crush(bp(noise(0.25, 90 + k), 400, 3500), 4, 2) * expenv(0.25, 0.05, 0.0005)
    m.add(N(crunch), 0.004, 0.35)
    m.add(N(bell(d, 196 * (1.0 + 0.06 * k), ratios=(1.0, 1.5, 2.0), tau=0.3, seed=k)), 0.01, 0.15)
    return cut(reverb(sat(m.buf, 1.3), 0.18, seed=91 + k, tau=0.3), d)


def impact_blade(k):
    d = 0.6
    m = Mix(d)
    # A bright slice.
    m.add(N(sweep_noise(0.18, 6500, 2600, 0.4, 100 + k)) * expenv(0.18, 0.05, 0.001), 0, 0.7)
    flesh = S.get('hit-flesh-%d' % k)
    m.add(N(flesh), 0, 0.55)
    # A glassy shard tinkle.
    r = np.random.default_rng(110 + k)
    for i in range(7):
        f = r.uniform(2600, 5600)
        m.add(N(bell(0.3, f, ratios=(1.0, 2.7, 4.1), tau=0.09, seed=int(f))), 0.02 + i * 0.022 + r.uniform(0, 0.01), r.uniform(0.15, 0.35))
    m.add(N(sub_drop(0.3, 130, 70, 0.02, 0.06)), 0, 0.3)
    return cut(reverb(m.buf, 0.22, seed=120 + k, tau=0.35), d)


def impact_arcane(k):
    d = 0.6
    m = Mix(d)
    # A magical pop: a quick upward chirp on a soft thump.
    t = T(0.2)
    pop = sine_f(320 * (2.6 if k == 1 else 3.0) ** (t / 0.2)) * expenv(0.2, 0.05, 0.0008)
    m.add(N(pop), 0, 0.6)
    m.add(N(sub_drop(0.3, 150, 60, 0.02, 0.08)), 0, 0.5)
    imp = S.get('magic-impact-%d' % k)
    m.add(N(imp), 0, 0.55)
    # Bit-crushed crackle.
    m.add(N(crush(crackle(0.45, 130 + k, 160, 30), 4, 3)), 0.01, 0.3)
    m.add(N(blips(0.4, 140 + k, 5, 1800, 900, 0.18, tau=0.02)), 0.02, 0.2)
    return cut(reverb(m.buf, 0.25, seed=150 + k, tau=0.4), d)


# ---------------------------------------------------------------- output

NAMES = {
    'heavy-windup-heavy': (windup_heavy, 1, False),
    'heavy-windup-blade': (windup_blade, 1, False),
    'heavy-windup-bow': (windup_bow, 1, False),
    'heavy-windup-magic': (windup_magic, 1, False),
    'heavy-charge-loop': (charge_loop, 1, True),
    'heavy-charged': (charged, 1, False),
    'heavy-release-slam': (release_slam, 1, False),
    'heavy-release-wave': (release_wave, 1, False),
    'heavy-release-pierce': (release_pierce, 1, False),
    'heavy-release-beam': (release_beam, 1, False),
    'heavy-release-swarm': (release_swarm, 1, False),
    'heavy-release-whirl': (release_whirl, 1, False),
    'heavy-impact-heavy': (impact_heavy, 2, False),
    'heavy-impact-blade': (impact_blade, 2, False),
    'heavy-impact-arcane': (impact_arcane, 2, False),
}


def finish(x, loop):
    x = np.asarray(x, dtype='float64')
    if loop:
        x = hp(x, 25, 2, circular=True)  # circular, so the end still runs straight into the start
    else:
        x = hp(x, 25, 2)
        a = n_of(0.003)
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
    p.add_argument('out', nargs='?', default=GAME_SFX)
    p.add_argument('--scratch', default=os.path.join(tempfile.gettempdir(), 'cse-souls-heavy-sfx'))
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
            rms = 20 * np.log10(max(1e-9, np.sqrt(np.mean(x ** 2))))
            print(f'{file:30s} {len(x) / SR:5.2f} s  {size / 1024:6.1f} KB  rms {rms:6.1f} dBFS')
    print(f'total {total / 1024 / 1024:.2f} MB')


if __name__ == '__main__':
    sys.exit(main())
