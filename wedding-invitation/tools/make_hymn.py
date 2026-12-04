#!/usr/bin/env python3
"""Render a four-part hymn as a gentle orchestral arrangement (instrumental).

The notes come from a score file (tools/scores/*.json) that holds the hymn's four
voices exactly as printed in the hymnal. This script only orchestrates them: it never
changes a pitch or a rhythm of the hymn itself.

  intro    last phrase, soft strings + harp
  verse 1  melody on solo oboe, strings underneath, harp arpeggios
  verse 2  melody on violins, full string choir, horn warming the tenor, flute echo
  verse 3  full orchestra: violins + flute an octave up, horns, organ, timpani at cadences
  ending   final chord held, harp roll

Pipeline: score -> MIDI (mido) -> FluidSynth + General MIDI soundfont -> hall reverb
(convolution with a synthesised impulse response) -> loudness normalise -> MP3.

Usage:
  python3 tools/make_hymn.py --score tools/scores/o-perfect-love.json --out assets/audio/hymn-604.mp3
"""
from __future__ import annotations

import argparse
import json
import math
import random
import shutil
import subprocess
import sys
import tempfile
import wave
from dataclasses import dataclass
from pathlib import Path

import mido
import numpy as np

from audio_master import master

TICKS = 480
SOUNDFONTS = [
    "/usr/share/sounds/sf3/MuseScore_General_Full.sf3",
    "/usr/share/sounds/sf3/MuseScore_General.sf3",
    "/usr/share/sounds/sf2/FluidR3_GM.sf2",
]

# General MIDI programs (0-based)
PROGRAM = {
    "violins": 48,   # string ensemble 1
    "violas": 48,
    "cellos": 48,
    "basses": 43,    # contrabass
    "harp": 46,
    "oboe": 68,
    "flute": 73,
    "horn": 60,
    "organ": 19,
    "timpani": 47,
}
# channel, pan (0 left .. 127 right), base volume (CC7), reverb send (CC91)
SEAT = {
    "violins": (0, 42, 104, 70),
    "violas": (1, 72, 98, 70),
    "cellos": (2, 86, 102, 68),
    "basses": (3, 96, 100, 60),
    "harp": (4, 30, 100, 78),
    "oboe": (5, 60, 96, 82),
    "flute": (6, 54, 92, 82),
    "horn": (7, 36, 92, 88),
    "organ": (8, 64, 70, 74),
    "timpani": (10, 76, 96, 80),
}
SUSTAINED = {"violins", "violas", "cellos", "basses", "oboe", "flute", "horn", "organ"}

NOTE_INDEX = {"C": 0, "D": 2, "E": 4, "F": 5, "G": 7, "A": 9, "B": 11}


@dataclass
class Note:
    start: float   # in quarter-note beats from the start of the hymn
    dur: float
    pitch: int     # MIDI number


def parse_pitch(token: str) -> int:
    """'Eb4' -> 63, 'F#3' -> 54 (scientific pitch, middle C = C4 = 60)."""
    name = token[0].upper()
    rest = token[1:]
    accidental = 0
    while rest and rest[0] in "#b":
        accidental += 1 if rest[0] == "#" else -1
        rest = rest[1:]
    return 12 * (int(rest) + 1) + NOTE_INDEX[name] + accidental


def parse_voice(text: str) -> list[Note]:
    """Voice text: 'Eb4:2 G4:1 r:1 | ...' = pitch:quarter-beats, 'r' = rest, '|' = bar line (ignored)."""
    notes: list[Note] = []
    position = 0.0
    for token in text.split():
        if token == "|":
            continue
        pitch_text, _, dur_text = token.partition(":")
        duration = float(dur_text)
        if pitch_text.lower() != "r":
            notes.append(Note(position, duration, parse_pitch(pitch_text)))
        position += duration
    return notes


def load_score(path: Path) -> dict:
    data = json.loads(path.read_text(encoding="utf-8"))
    voices = {name: parse_voice(text) for name, text in data["voices"].items()}
    lengths = {name: (notes[-1].start + notes[-1].dur if notes else 0.0) for name, notes in voices.items()}
    total = max(lengths.values())
    for name, length in lengths.items():
        if abs(length - total) > 1e-6:
            raise SystemExit(f"voice {name} is {length} beats long but the hymn is {total} beats: fix the score")
    data["parsed"] = voices
    data["beats"] = total
    return data


def check_bars(score: dict) -> None:
    """Every bar of every voice must add up to the meter (after an optional pickup)."""
    per_bar = score["beatsPerBar"]
    pickup = score.get("pickupBeats", 0)
    for name, text in score["voices"].items():
        bars = [bar.split() for bar in text.split("|")]
        bars = [bar for bar in bars if bar]
        for index, bar in enumerate(bars):
            beats = sum(float(token.partition(":")[2]) for token in bar)
            expected = per_bar
            if index == 0 and pickup:
                expected = pickup
            if index == len(bars) - 1 and pickup:
                expected = per_bar - pickup
            if abs(beats - expected) > 1e-6:
                raise SystemExit(f"voice {name}, bar {index + 1}: {beats} beats, expected {expected}")


class Arrangement:
    def __init__(self, score: dict, seed: int = 604) -> None:
        self.score = score
        self.rng = random.Random(seed)
        self.events: list[tuple[float, int, mido.Message]] = []   # (beat, order, message)
        self.tempo_points: list[tuple[float, float]] = []          # (beat, bpm)
        self.cursor = 0.0

    # -- low level -----------------------------------------------------------------
    def add(self, beat: float, message: mido.Message, order: int = 1) -> None:
        self.events.append((max(0.0, beat), order, message))

    def note(self, part: str, beat: float, dur: float, pitch: int, velocity: int, legato: bool = True) -> None:
        channel = SEAT[part][0]
        jitter = self.rng.uniform(-0.012, 0.012)
        velocity = max(1, min(127, int(velocity + self.rng.uniform(-4, 4))))
        length = dur * (1.02 if legato and part in SUSTAINED else 0.94)
        self.add(beat + jitter, mido.Message("note_on", channel=channel, note=pitch, velocity=velocity), order=2)
        self.add(beat + length, mido.Message("note_off", channel=channel, note=pitch, velocity=0), order=0)

    def swell(self, part: str, start: float, end: float, low: int, high: int, peak: float = 0.6) -> None:
        """Expression (CC11) rising to `high` at `peak` of the span, then relaxing."""
        channel = SEAT[part][0]
        steps = max(4, int((end - start) * 4))
        for step in range(steps + 1):
            t = step / steps
            shape = math.sin(math.pi * min(t / peak, 1.0) / 2) if t <= peak else math.cos(math.pi * (t - peak) / (1 - peak) / 2) * 0.75 + 0.25
            value = int(low + (high - low) * shape)
            self.add(start + (end - start) * t, mido.Message("control_change", channel=channel, control=11, value=max(1, min(127, value))), order=1)

    def tempo(self, beat: float, bpm: float) -> None:
        self.tempo_points.append((beat, bpm))

    # -- material ------------------------------------------------------------------
    def voice(self, name: str, lo: float = 0.0, hi: float | None = None) -> list[Note]:
        hi = self.score["beats"] if hi is None else hi
        return [n for n in self.score["parsed"][name] if lo - 1e-9 <= n.start < hi - 1e-9]

    def play_voice(self, part: str, voice: str, at: float, velocity: int, transpose: int = 0,
                   lo: float = 0.0, hi: float | None = None) -> None:
        for n in self.voice(voice, lo, hi):
            self.note(part, at + n.start - lo, n.dur, n.pitch + transpose, velocity)

    def chord_at(self, beat: float) -> list[int]:
        pitches = set()
        for name in ("B", "T", "A", "S"):
            for n in self.score["parsed"][name]:
                if n.start - 1e-9 <= beat < n.start + n.dur - 1e-9:
                    pitches.add(n.pitch)
        return sorted(pitches)

    def harp(self, at: float, lo: float, hi: float, velocity: int, pattern: str = "flow") -> None:
        """Arpeggiate whatever harmony the four voices sound on each beat (eighth notes)."""
        beat = lo
        while beat < hi - 1e-9:
            chord = self.chord_at(beat)
            if chord:
                bass = chord[0] - 12 if chord[0] > 43 else chord[0]
                upper = [p for p in chord[1:]] or [chord[0] + 12]
                if pattern == "flow":
                    figure = [bass, upper[len(upper) // 2]] if len(upper) > 1 else [bass, upper[0]]
                    figure = [bass, upper[0] if len(upper) < 2 else upper[1]]
                    self.note("harp", at + beat - lo, 1.9, figure[0], velocity, legato=False)
                    self.note("harp", at + beat - lo + 0.5, 1.4, figure[1] + (12 if figure[1] < 67 else 0), velocity - 14, legato=False)
                else:  # rolled chord on the beat
                    for i, pitch in enumerate([bass] + upper + [upper[-1] + 12]):
                        self.note("harp", at + beat - lo + i * 0.07, 2.5, pitch, velocity - i * 3, legato=False)
            beat += 1.0

    def roll_timpani(self, at: float, dur: float, pitch: int, start_vel: int, end_vel: int) -> None:
        strokes = max(2, int(dur * 8))
        for i in range(strokes):
            velocity = int(start_vel + (end_vel - start_vel) * i / (strokes - 1))
            self.note("timpani", at + dur * i / strokes, 0.3, pitch, velocity, legato=False)

    # -- the arrangement -----------------------------------------------------------
    def build(self) -> None:
        score = self.score
        total = score["beats"]
        bar = score["beatsPerBar"]
        bpm = float(score.get("tempo", 80))
        intro_from = float(score.get("introFromBeat", max(0.0, total - 4 * bar)))
        phrases = score.get("phraseBeats") or [i * 4 * bar for i in range(int(total // (4 * bar)) + 1)]
        if phrases[-1] < total:
            phrases.append(total)
        tonic = score.get("tonicMidi", 51)        # Eb3 by default
        dominant = tonic + 7 - 12

        for part, (channel, pan, volume, reverb) in SEAT.items():
            self.add(0, mido.Message("program_change", channel=channel, program=PROGRAM[part]), order=0)
            self.add(0, mido.Message("control_change", channel=channel, control=7, value=volume), order=0)
            self.add(0, mido.Message("control_change", channel=channel, control=10, value=pan), order=0)
            self.add(0, mido.Message("control_change", channel=channel, control=91, value=reverb), order=0)
            self.add(0, mido.Message("control_change", channel=channel, control=11, value=90), order=0)

        at = 1.0  # a breath of silence before the first sound
        self.tempo(0, bpm * 0.94)

        # intro: the hymn's last phrase, hushed
        length = total - intro_from
        for part, voice_name, vel in (("violins", "S", 78), ("violas", "A", 68), ("cellos", "T", 68), ("cellos", "B", 70)):
            self.play_voice(part, voice_name, at, vel, lo=intro_from)
            self.swell(part, at, at + length, 88, 110)
        self.harp(at, intro_from, total, 78)
        self.tempo(at + length - 2, bpm * 0.84)
        at += length + 1.0
        self.tempo(at - 0.5, bpm)

        def phrase_swells(parts: list[str], start: float, low: int, high: int) -> None:
            for a, b in zip(phrases, phrases[1:]):
                for part in parts:
                    self.swell(part, start + a, start + b, low, high)

        # verse 1: oboe sings, strings cushion
        self.play_voice("oboe", "S", at, 82)
        self.play_voice("violas", "A", at, 72)
        self.play_voice("cellos", "T", at, 72)
        self.play_voice("cellos", "B", at, 76)
        self.harp(at, 0, total, 80)
        phrase_swells(["oboe"], at, 96, 114)
        phrase_swells(["violas", "cellos"], at, 88, 108)
        self.tempo(at + total - 2, bpm * 0.9)
        at += total + 0.75
        self.tempo(at - 0.25, bpm * 1.02)

        # verse 2: the string choir, horn on the tenor, flute echoing the second half
        self.play_voice("violins", "S", at, 92)
        self.play_voice("violas", "A", at, 76)
        self.play_voice("cellos", "T", at, 76)
        self.play_voice("horn", "T", at, 58)
        self.play_voice("cellos", "B", at, 78)
        self.play_voice("basses", "B", at, 66, transpose=-12)
        self.play_voice("flute", "S", at + total / 2, 68, transpose=12, lo=total / 2)
        self.harp(at, 0, total, 64)
        phrase_swells(["violins", "violas", "cellos", "basses"], at, 102, 122)
        phrase_swells(["horn", "flute"], at, 84, 104)
        self.tempo(at + total - 2, bpm * 0.9)
        at += total + 0.75
        self.tempo(at - 0.25, bpm * 0.98)

        # verse 3: full orchestra, broad
        self.play_voice("violins", "S", at, 80)
        self.play_voice("violins", "S", at, 66, transpose=12)
        self.play_voice("flute", "S", at, 70, transpose=12)
        self.play_voice("oboe", "A", at, 60)
        self.play_voice("violas", "A", at, 74)
        self.play_voice("horn", "A", at, 62)
        self.play_voice("cellos", "T", at, 74)
        self.play_voice("horn", "T", at, 64)
        self.play_voice("cellos", "B", at, 70)
        self.play_voice("basses", "B", at, 64, transpose=-12)
        for voice_name in ("S", "A", "T", "B"):
            self.play_voice("organ", voice_name, at, 50)
        self.harp(at, 0, total, 70, pattern="roll")
        phrase_swells(["violins", "violas", "cellos", "basses"], at, 100, 120)
        phrase_swells(["horn", "flute", "oboe", "organ"], at, 88, 108)
        last_phrase = phrases[-2]
        self.roll_timpani(at + last_phrase - 2, 2, dominant, 36, 70)
        self.note("timpani", at + last_phrase, 2, tonic - 12, 78, legato=False)
        self.roll_timpani(at + total - bar - 2, 2, dominant, 40, 84)
        self.tempo(at + total - 2 * bar, bpm * 0.9)
        self.tempo(at + total - bar, bpm * 0.8)
        self.tempo(at + total - 2, bpm * 0.66)

        # ending: hold the final chord, harp rolls upward
        end = at + total
        final = self.chord_at(total - 0.01)
        hold = 5.0
        for pitch in final:
            self.note("violins", end, hold, pitch + (12 if pitch < 60 else 0), 60)
            self.note("organ", end, hold, pitch, 40)
        self.note("basses", end, hold, final[0] - 12, 60)
        self.note("timpani", end, 3, tonic - 12, 70, legato=False)
        spread = sorted(set(final + [p + 12 for p in final] + [p + 24 for p in final if p + 24 < 96]))
        for i, pitch in enumerate(spread):
            self.note("harp", end + 0.15 + i * 0.11, 4.0, pitch, 66 - i, legato=False)
        for part in ("violins", "organ", "basses"):
            self.swell(part, end, end + hold, 40, 96, peak=0.2)
        self.tempo(end, bpm * 0.6)
        self.cursor = end + hold + 1.0

    # -- output --------------------------------------------------------------------
    def write_midi(self, path: Path) -> float:
        midi = mido.MidiFile(ticks_per_beat=TICKS)
        tempo_track = mido.MidiTrack()
        midi.tracks.append(tempo_track)
        last = 0
        for beat, bpm in sorted(self.tempo_points):
            tick = int(round(beat * TICKS))
            tempo_track.append(mido.MetaMessage("set_tempo", tempo=mido.bpm2tempo(bpm), time=max(0, tick - last)))
            last = max(last, tick)
        track = mido.MidiTrack()
        midi.tracks.append(track)
        last = 0
        for beat, _order, message in sorted(self.events, key=lambda e: (int(round(e[0] * TICKS)), e[1])):
            tick = int(round(beat * TICKS))
            track.append(message.copy(time=max(0, tick - last)))
            last = max(last, tick)
        midi.save(str(path))
        return midi.length


def impulse_response(path: Path, seconds: float = 2.6, rate: int = 44100, seed: int = 7) -> None:
    """A simple concert-hall impulse response: early reflections + dense decaying tail."""
    rng = np.random.default_rng(seed)
    n = int(seconds * rate)
    t = np.arange(n) / rate
    tail = rng.standard_normal((n, 2))
    # darker as it decays: one-pole low-pass whose cutoff falls over time
    out = np.zeros_like(tail)
    state = np.zeros(2)
    for i in range(n):
        alpha = 0.55 * math.exp(-t[i] * 1.1) + 0.06
        state = state + alpha * (tail[i] - state)
        out[i] = state
    envelope = np.exp(-t * (6.9 / 2.1))[:, None]          # ~2.1 s RT60
    out *= envelope
    predelay = int(0.022 * rate)
    out = np.vstack([np.zeros((predelay, 2)), out])[:n]
    for delay_ms, gain in ((13, 0.5), (19, 0.42), (27, 0.36), (37, 0.3), (53, 0.24), (71, 0.18)):
        index = int(delay_ms / 1000 * rate)
        out[index, 0] += gain * (1 if delay_ms % 2 else 0.8)
        out[index + 97, 1] += gain * (0.8 if delay_ms % 2 else 1)
    out /= np.max(np.abs(out)) * 1.05
    with wave.open(str(path), "wb") as handle:
        handle.setnchannels(2)
        handle.setsampwidth(2)
        handle.setframerate(rate)
        handle.writeframes((out * 32767).astype("<i2").tobytes())


def run(command: list[str]) -> None:
    result = subprocess.run(command, capture_output=True, text=True)
    if result.returncode != 0:
        sys.stderr.write(result.stderr[-2000:])
        raise SystemExit(f"command failed: {' '.join(command[:3])} ...")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--score", required=True, type=Path)
    parser.add_argument("--out", required=True, type=Path)
    parser.add_argument("--soundfont", type=Path)
    parser.add_argument("--keep-midi", type=Path, help="also save the orchestrated MIDI here")
    parser.add_argument("--wet", type=float, default=0.3, help="reverb amount (0-1)")
    parser.add_argument("--lufs", type=float, default=-16.0, help="integrated loudness of the MP3")
    args = parser.parse_args()

    for tool in ("fluidsynth", "ffmpeg"):
        if not shutil.which(tool):
            raise SystemExit(f"{tool} is required")
    soundfont = args.soundfont or next((Path(p) for p in SOUNDFONTS if Path(p).exists()), None)
    if not soundfont:
        raise SystemExit("no General MIDI soundfont found (apt install musescore-general-soundfont)")

    score = load_score(args.score)
    check_bars(score)
    arrangement = Arrangement(score)
    arrangement.build()

    args.out.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        tmp_path = Path(tmp)
        midi_path = tmp_path / "hymn.mid"
        seconds = arrangement.write_midi(midi_path)
        if args.keep_midi:
            args.keep_midi.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(midi_path, args.keep_midi)
        dry = tmp_path / "dry.wav"
        run(["fluidsynth", "-ni", "-q", "-F", str(dry), "-r", "44100", "-g", "0.55",
             "-o", "synth.reverb.active=no", "-o", "synth.chorus.active=no", "-o", "synth.polyphony=512",
             str(soundfont), str(midi_path)])
        ir = tmp_path / "ir.wav"
        impulse_response(ir)
        total = seconds + 3.0
        graph = (
            f"[0:a]apad=pad_dur=3,asplit=2[dry][send];"
            f"[send][1:a]afir=dry=0:wet=1[wet];"
            f"[dry][wet]amix=inputs=2:weights='1 {args.wet}':normalize=0,"
            f"highpass=f=28,equalizer=f=280:t=q:w=1.2:g=-1.5,equalizer=f=3200:t=q:w=1.4:g=-1,"
            f"atrim=0:{total:.2f},afade=t=in:st=0:d=0.4,afade=t=out:st={total - 3.2:.2f}:d=3.2,"
            f"aresample=44100[out]"
        )
        mix = tmp_path / "mix.wav"
        run(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-i", str(dry), "-i", str(ir),
             "-filter_complex", graph, "-map", "[out]", "-ar", "44100", "-ac", "2", "-c:a", "pcm_s24le", str(mix)])
        if args.out.suffix.lower() == ".mp3":
            report = master(mix, args.out, lufs=args.lufs, title=score.get("title", ""))
            print(f"loudness {report['after']['lufs']:.1f} LUFS, peak {report['after']['peak']:.1f} dBTP, "
                  f"range {report['after']['range']:.1f} LU, limiter {'on' if report['limited'] else 'off'}")
        else:
            shutil.copyfile(mix, args.out)
    print(f"wrote {args.out} ({args.out.stat().st_size / 1e6:.2f} MB, about {total:.0f} s) using {soundfont.name}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
