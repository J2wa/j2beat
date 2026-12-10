import assert from 'node:assert/strict';
import { computeFingerprintFromChannels } from '../src/utils/acousticFingerprint.ts';
import { encodeWavBase64 } from '../src/utils/audioSlice.ts';

const sampleRate = 22050;
const durationSec = 16;
const totalSamples = sampleRate * durationSec;

// 1. Mono sine fading to a silent tail -> widthLabel === 'mono' and silence-tail/fade-out ending
const monoSine = new Float32Array(totalSamples);
for (let i = 0; i < totalSamples; i++) {
  const t = i / sampleRate;
  const env = t < 11 ? 0.6 : t < 13 ? 0.6 * (1 - (t - 11) / 2) : 0;
  monoSine[i] = env * Math.sin(2 * Math.PI * 220 * t);
}
const monoFp = computeFingerprintFromChannels(monoSine, null, sampleRate, durationSec);
assert.equal(monoFp.stereo.channels, 1);
assert.equal(monoFp.stereo.widthLabel, 'mono');
assert.ok(
  monoFp.ending.type === 'silence-tail' || monoFp.ending.type === 'fade-out',
  `Expected fade-out or silence-tail, got ${monoFp.ending.type}`,
);

// 2. Wide stereo signal with energy spike at 8s, 120 BPM beat pulses, and hard-cut ending
const left = new Float32Array(totalSamples);
const right = new Float32Array(totalSamples);
for (let i = 0; i < totalSamples; i++) {
  const t = i / sampleRate;
  const beatPhase = (t * 2) % 1; // 120 BPM (2 Hz)
  const beatPulse = beatPhase < 0.08 ? 0.55 : 0;
  const baseAmp = t < 8 ? 0.08 : 0.7;
  const toneL = Math.sin(2 * Math.PI * 440 * t);
  const toneR = Math.sin(2 * Math.PI * 660 * t + Math.PI * 0.6);
  left[i] = Math.max(-1, Math.min(1, baseAmp * toneL + beatPulse * 0.4));
  right[i] = Math.max(-1, Math.min(1, -baseAmp * toneR + beatPulse * 0.4));
}
const stereoFp = computeFingerprintFromChannels(left, right, sampleRate, durationSec);
assert.equal(stereoFp.stereo.channels, 2);
assert.equal(stereoFp.stereo.widthLabel, 'wide');
assert.equal(stereoFp.ending.type, 'hard-cut');
assert.ok(stereoFp.energyRises.some(sec => Math.abs(sec - 8) <= 2), `Expected rise near 8s, got ${stereoFp.energyRises}`);
assert.ok(stereoFp.noveltyPeaks.some(sec => Math.abs(sec - 8) <= 2), `Expected novelty peak near 8s, got ${stereoFp.noveltyPeaks}`);
if (stereoFp.estimatedBpm.bpm !== null) {
  assert.ok(
    stereoFp.estimatedBpm.bpm >= 112 && stereoFp.estimatedBpm.bpm <= 128,
    `Expected ~120 BPM (or half/exact), got ${stereoFp.estimatedBpm.bpm}`,
  );
}

// 3. encodeWavBase64 produces valid 16-bit mono WAV header and payload
const wavSamples = new Float32Array([0, 0.5, -0.5, 1, -1]);
const wavB64 = encodeWavBase64(wavSamples, 22050);
const raw = Buffer.from(wavB64, 'base64');
assert.equal(raw.toString('ascii', 0, 4), 'RIFF');
assert.equal(raw.toString('ascii', 8, 12), 'WAVE');
assert.equal(raw.toString('ascii', 12, 16), 'fmt ');
assert.equal(raw.readUInt32LE(24), 22050);
assert.equal(raw.readUInt16LE(22), 1);
assert.equal(raw.length, 44 + wavSamples.length * 2);

console.log('Passed browser Web Audio DSP fingerprint and WAV slicing checks.');
