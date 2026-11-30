#!/usr/bin/env python3
"""Build the five sounds of Hartlof The Bull's awakening (SPEC2.md section 6.3).

  boss-awaken-gather.wav  3.0 s  slowed roar + a climbing bit-crushed binary arpeggio + a sub swell
  boss-awaken-launch.wav  2.2 s  a huge boom (sub drop + noise burst) + an upward rushing whoosh fading away
  boss-awaken-fall.wav    3.6 s  a whistle rising in pitch and loudness the whole way, ending on the crash
  boss-awaken-crash.wav   3.5 s  a massive explosion (sub thump, crack, fire roar), a glitch burst, a debris tail
  boss-awaken-aura.wav    4.0 s  a seamless loop: low crackling fire and a deep binary hum

Synthesized with numpy, layered with the project's OWN boss recordings (decoded with macOS afconvert into a
scratch folder). Nothing is downloaded. Mono 16-bit WAV at 24 kHz, peak about -1 dBFS, short fades (the aura is
built circularly so it loops without a seam). Deterministic: every random layer has a fixed seed.

Run it with Blender's bundled Python, which has numpy:

  /Applications/Blender.app/Contents/Resources/4.3/python/bin/python3.11 tools/build-awaken-sfx.py \
      client/public/audio/sfx/game [--scratch <folder for decoded mp3s>]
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
SOURCES = ['boss-roar-1', 'boss-roar-2', 'boss-stomp', 'boss-leap-land', 'binary-glitch', 'crit-debris-1', 'crit-debris-2', 'wind-heavy']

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


def fit(x, d):
    """Pads or cuts to exactly d seconds."""
    n = n_of(d)
    if len(x) >= n:
        return x[:n]
    return np.concatenate([x, np.zeros(n - len(x))])


def at(x, d, offset):
    """x placed offset seconds into a d-second buffer."""
    out = np.zeros(n_of(d))
    i = n_of(offset)
    k = min(len(x), len(out) - i)
    if k > 0:
        out[i:i + k] = x[:k]
    return out


def varispeed(x, rate):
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


def reverb(x, wet=0.3, dur=1.8, tau=0.55, lpf=4000, seed=0, pre=0.02):
    """A dark hall: decaying filtered noise after a pre-delay. The tail is kept within len(x)."""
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


def noise(d, seed):
    return np.random.default_rng(seed).standard_normal(n_of(d))


def sine_f(freq, phase=0.0):
    return np.sin(2 * np.pi * np.cumsum(freq) / SR + phase)


def square_f(freq, duty=0.5):
    ph = (np.cumsum(freq) / SR) % 1.0
    return np.where(ph < duty, 1.0, -1.0)


def sub_drop(d, f_start, f_end, sweep_tau, tau, att=0.003, drive=2.0):
    t = T(d)
    f = f_end + (f_start - f_end) * np.exp(-t / sweep_tau)
    s = np.tanh(drive * sine_f(f)) / np.tanh(drive)
    return s * expenv(d, tau, att)


def sweep_noise(d, f0, f1, width=0.5, seed=0, curve=1.0, win=1024, hop=256):
    """Noise through a log-gaussian band whose centre glides from f0 to f1."""
    n = n_of(d)
    src = np.random.default_rng(seed).standard_normal(n + win)
    out = np.zeros(n + win)
    w = np.hanning(win)
    fr = np.maximum(np.fft.rfftfreq(win, 1 / SR), 1)
    for s in range(0, n, hop):
        u = s / max(1, n - 1)
        fc = f0 * (f1 / f0) ** (u ** curve)
        X = np.fft.rfft(src[s:s + win] * w) * np.exp(-0.5 * (np.log2(fr / fc) / width) ** 2)
        out[s:s + win] += np.fft.irfft(X, win) * w
    return out[:n]


def crush(x, bits=5, hold=4):
    y = np.repeat(x[::hold], hold)[:len(x)]
    q = 2 ** (bits - 1)
    return np.round(y * q) / q


def crackle(d, seed, rate_from=20.0, rate_to=200.0, circular=False):
    """Sparse bright clicks, their rate going from rate_from to rate_to."""
    r = np.random.default_rng(seed)
    n = n_of(d)
    out = np.zeros(n)
    t = 0.0
    while t < d:
        i = n_of(t)
        k = r.integers(8, 48)
        burst = r.uniform(-1, 1) * np.exp(-np.arange(k) / r.uniform(2, 9)) * np.sign(r.standard_normal(k))
        for j in range(k):
            if circular:
                out[(i + j) % n] += burst[j]
            elif i + j < n:
                out[i + j] += burst[j]
        u = t / d
        t += r.exponential(1 / (rate_from + (rate_to - rate_from) * u))
    return hp(out, 1400, circular=circular)


def fade(x, a=0.004, b=0.03):
    x = x.copy()
    na, nb = n_of(a), n_of(b)
    if na > 0:
        x[:na] *= np.linspace(0, 1, na)
    if nb > 0:
        x[-nb:] *= np.linspace(1, 0, nb)
    return x


def master(x, drive=1.4):
    """Soft-clips and sets the peak to about -1 dBFS."""
    x = N(x)
    x = np.tanh(drive * x) / np.tanh(drive)
    return N(x) * PEAK


def write(path, x):
    data = np.clip(np.round(x * 32767), -32768, 32767).astype('<i2')
    with wave.open(path, 'wb') as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes(data.tobytes())
    print(f'{os.path.basename(path)}  {len(x) / SR:.2f} s  {os.path.getsize(path) / 1024:.0f} KB')


def decode(name, scratch):
    src = os.path.join(GAME_SFX, f'{name}.mp3')
    dst = os.path.join(scratch, f'{name}.wav')
    if not os.path.exists(dst):
        subprocess.run(['afconvert', '-f', 'WAVE', '-d', f'LEI16@{SR}', '-c', '1', src, dst], check=True)
    with wave.open(dst, 'rb') as w:
        raw = w.readframes(w.getnframes())
    return np.frombuffer(raw, dtype='<i2').astype(np.float64) / 32768


# ---------------------------------------------------------------- the five sounds


def gather(src):
    d = 3.0
    t = T(d)
    # The roar, slowed and lowered, layered with the second take for weight.
    roar = N(varispeed(src['boss-roar-1'], 0.72))
    roar2 = N(varispeed(src['boss-roar-2'], 0.62))
    body = at(roar, d, 0.05) * 0.9 + at(roar2, d, 0.25) * 0.45
    body = lp(body, 3800) * np.minimum(1, t / 0.05)
    # A binary arpeggio climbing over the whole gather: square steps through a minor scale, bit-crushed, faster
    # and higher as it rises.
    steps = np.array([0, 3, 7, 10, 12, 15, 19, 22, 24, 27, 31, 34, 36])
    rate = 7 + 16 * (t / d) ** 1.6
    idx = (np.cumsum(rate) / SR).astype(int)
    pattern = np.array([0, 2, 1, 3, 2, 4, 3, 5])
    note = steps[np.minimum(len(steps) - 1, (idx // 8) + pattern[idx % 8])]
    freq = 110 * 2 ** (note / 12) * (1 + 0.8 * (t / d))
    arp = square_f(freq, 0.35) * 0.5 + square_f(freq * 2.003, 0.5) * 0.18
    arp = crush(lp(arp, 5200), 4, 3)
    arp *= (0.15 + 0.85 * (t / d) ** 1.3) * np.minimum(1, (d - t) / 0.15)
    # A swirl of air turning round it, rising.
    swirl = sweep_noise(d, 300, 2600, 0.45, seed=11, curve=1.2) * (0.2 + 0.8 * (t / d))
    swirl *= 1 + 0.5 * np.sin(2 * np.pi * (1.5 + 4 * t / d) * t)
    # The sub swell that pushes into the launch.
    sub = sine_f(36 + 22 * (t / d) ** 2) * (t / d) ** 2 * np.minimum(1, (d - t) / 0.08)
    x = body * 1.0 + arp * 0.32 + N(swirl) * 0.28 + sub * 0.7
    x = reverb(x, 0.28, seed=3)
    return fade(master(x, 1.3), 0.01, 0.12)


def launch(src):
    d = 2.2
    t = T(d)
    boom = sub_drop(d, 120, 32, 0.06, 0.55, drive=3.0)
    crack = hp(noise(d, 21), 900) * expenv(d, 0.05, 0.001)
    burst = lp(noise(d, 22), 1800) * expenv(d, 0.28, 0.002)
    stomp = at(N(varispeed(src['boss-stomp'], 0.7)), d, 0.0) * 0.55
    # The rush: noise through a band climbing four octaves, swelling in then thinning out up and away.
    rush = sweep_noise(d, 180, 4200, 0.42, seed=23, curve=0.8)
    rush_env = np.minimum(1, t / 0.12) * np.exp(-np.maximum(0, t - 0.25) / 0.6)
    whoosh = N(rush) * rush_env
    glyph = crush(sine_f(600 + 2400 * (t / d)) * expenv(d, 0.5, 0.01), 4, 5) * 0.12
    x = boom * 1.0 + crack * 0.45 + N(burst) * 0.5 + stomp + whoosh * 0.55 + glyph
    x = reverb(x, 0.32, dur=2.0, tau=0.6, seed=4)
    return fade(master(x, 1.6), 0.002, 0.25)


def fall(src):
    d = 3.6
    t = T(d)
    u = t / d
    # A whistle gliding from 300 Hz to 1400 Hz, exponential in pitch, with a slow wobble, louder all the way.
    f = 300 * (1400 / 300) ** (u ** 1.15)
    wob = 1 + 0.012 * np.sin(2 * np.pi * 6.5 * t)
    tone = sine_f(f * wob) + 0.35 * sine_f(f * 2.01 * wob) + 0.15 * sine_f(f * 0.5)
    air = sweep_noise(d, 400, 3200, 0.35, seed=31, curve=1.15)
    roar = lp(noise(d, 32), 600) * u ** 2
    env = (0.05 + 0.95 * u ** 2.2)
    x = (tone * 0.55 + N(air) * 0.45 + N(roar) * 0.4) * env
    # Ends right on the crash: a last breath of rush, then cut, so the crash sound takes over.
    x *= np.minimum(1, (d - t) / 0.03)
    return fade(master(x, 1.3), 0.02, 0.01)


def crash(src):
    d = 3.5
    t = T(d)
    thump = sub_drop(d, 140, 28, 0.05, 0.9, drive=3.5)
    crack = hp(noise(d, 41), 1200) * expenv(d, 0.03, 0.0005)
    blast = lp(noise(d, 42), 2600) * expenv(d, 0.22, 0.001)
    # Fire roaring up after the blast and dying away.
    fire = bp(noise(d, 43), 120, 1400) * np.minimum(1, t / 0.08) * np.exp(-t / 1.1)
    fire *= 1 + 0.35 * np.sin(2 * np.pi * 9 * t) * np.exp(-t / 0.8)
    land = at(N(varispeed(src['boss-leap-land'], 0.62)), d, 0.0) * 0.6
    stomp = at(N(varispeed(src['boss-stomp'], 0.55)), d, 0.01) * 0.45
    # A glitch burst: the project's binary glitch, crushed and pitched down, plus a stutter of square bits.
    glitch = at(crush(N(varispeed(src['binary-glitch'], 0.8)), 4, 4), d, 0.04) * 0.3
    stut = crush(square_f(np.where((t * 18).astype(int) % 2 == 0, 220.0, 440.0)), 3, 6) * ((t > 0.05) & (t < 0.45)) * expenv(d, 0.25) * 0.18
    # The long tail: rubble falling back, then crackling embers.
    debris = at(N(src['crit-debris-1']), d, 0.35) * 0.4 + at(N(varispeed(src['crit-debris-2'], 0.85)), d, 0.9) * 0.3
    embers = crackle(d, 44, 160, 25) * np.minimum(1, t / 0.3) * np.exp(-t / 1.6) * 0.5
    x = (thump * 1.1 + crack * 0.5 + N(blast) * 0.7 + N(fire) * 0.45 + land + stomp + glitch + stut + debris + N(embers) * 0.25)
    x = reverb(x, 0.35, dur=2.4, tau=0.8, seed=5)
    return fade(master(x, 1.8), 0.001, 0.4)


def aura(src):
    d = 4.0
    t = T(d)
    # Everything here is periodic over 4 s (whole cycles, circular filters), so the loop has no seam.
    hum = (np.sin(2 * np.pi * 41.0 * t) * 0.7 + np.sin(2 * np.pi * 82.0 * t) * 0.3 + np.sin(2 * np.pi * 123.25 * t) * 0.12)
    hum *= 0.8 + 0.2 * np.sin(2 * np.pi * 0.5 * t)
    # The binary in the hum: a soft square stepping between two notes, eight steps a second, filtered down.
    bits = np.where(np.random.default_rng(51).integers(0, 2, 32)[(t * 8).astype(int) % 32] == 1, 164.0, 123.0)
    ph = np.cumsum(bits) / SR
    ph *= np.round(ph[-1]) / ph[-1]
    sq = np.where((ph % 1.0) < 0.5, 1.0, -1.0)
    sq = lp(sq, 700, circular=True) * (0.6 + 0.4 * np.sin(2 * np.pi * 2.0 * t) ** 2)
    fire = bp(noise(d, 52), 90, 900, circular=True) * (0.8 + 0.2 * np.sin(2 * np.pi * 0.75 * t))
    crack = crackle(d, 53, 30, 30, circular=True)
    x = hum * 0.55 + N(sq) * 0.12 + N(fire) * 0.5 + N(crack) * 0.3
    return master(x, 1.2)


BUILDERS = {
    'boss-awaken-gather': gather,
    'boss-awaken-launch': launch,
    'boss-awaken-fall': fall,
    'boss-awaken-crash': crash,
    'boss-awaken-aura': aura,
}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('out', nargs='?', default=GAME_SFX)
    parser.add_argument('--scratch', default=None)
    args = parser.parse_args()
    scratch = args.scratch or tempfile.mkdtemp(prefix='awaken-sfx-')
    os.makedirs(scratch, exist_ok=True)
    os.makedirs(args.out, exist_ok=True)
    src = {name: decode(name, scratch) for name in SOURCES}
    total = 0
    for name, build in BUILDERS.items():
        path = os.path.join(args.out, f'{name}.wav')
        write(path, build(src))
        total += os.path.getsize(path)
    print(f'total {total / 1024:.0f} KB')
    if total > 0.8 * 1024 * 1024:
        print('over the 0.8 MB budget', file=sys.stderr)
        sys.exit(1)


if __name__ == '__main__':
    main()
