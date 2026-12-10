import type { AcousticFingerprint } from '../../shared/swarmTypes';

const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v));

function toDb(rms: number): number {
  return Number((20 * Math.log10(Math.max(rms, 1e-6))).toFixed(1));
}

function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return -60;
  const idx = clamp(Math.floor((sorted.length - 1) * p), 0, sorted.length - 1);
  return sorted[idx];
}

export function computeFingerprintFromChannels(
  left: Float32Array,
  right: Float32Array | null,
  sampleRate: number,
  durationSec: number,
): AcousticFingerprint {
  const totalSamples = left.length;
  const safeRate = Math.max(8000, sampleRate || 44100);
  const safeDuration = Math.max(1, Math.round(durationSec || totalSamples / safeRate));

  // Stereo, clipping & 4-band spectral energy estimation in a single strided pass.
  const stride = Math.max(1, Math.floor(totalSamples / 450_000));
  const effRate = safeRate / stride;

  // One-pole lowpass filter coefficients for sub (120Hz), bass (400Hz), mid (3500Hz).
  const alphaSub = 1 - Math.exp((-2 * Math.PI * 120) / effRate);
  const alphaBass = 1 - Math.exp((-2 * Math.PI * 400) / effRate);
  const alphaMid = 1 - Math.exp((-2 * Math.PI * 3500) / effRate);
  let lpSub = 0;
  let lpBass = 0;
  let lpMid = 0;

  let eSub = 0;
  let eBass = 0;
  let eMid = 0;
  let eHigh = 0;

  let sumLL = 0;
  let sumRR = 0;
  let sumLR = 0;
  let sumMidSq = 0;
  let sumSideSq = 0;
  let clipped = 0;
  let counted = 0;

  for (let i = 0; i < totalSamples; i += stride) {
    const l = left[i];
    const r = right ? right[i] : l;
    const mono = (l + r) * 0.5;
    if (Math.abs(l) >= 0.995 || Math.abs(r) >= 0.995) clipped++;
    counted++;

    sumLL += l * l;
    sumRR += r * r;
    sumLR += l * r;
    const mid = (l + r) * 0.5;
    const side = (l - r) * 0.5;
    sumMidSq += mid * mid;
    sumSideSq += side * side;

    lpSub += alphaSub * (mono - lpSub);
    lpBass += alphaBass * (mono - lpBass);
    lpMid += alphaMid * (mono - lpMid);

    const bSub = lpSub;
    const bBass = lpBass - lpSub;
    const bMid = lpMid - lpBass;
    const bHigh = mono - lpMid;

    eSub += bSub * bSub;
    eBass += bBass * bBass;
    eMid += bMid * bMid;
    eHigh += bHigh * bHigh;
  }

  const totalBand = Math.max(1e-12, eSub + eBass + eMid + eHigh);
  const subRatio = Number((eSub / totalBand).toFixed(3));
  const bassRatio = Number((eBass / totalBand).toFixed(3));
  const midRatio = Number((eMid / totalBand).toFixed(3));
  const highRatio = Number((eHigh / totalBand).toFixed(3));
  const brightnessLabel: AcousticFingerprint['spectrum']['brightnessLabel'] =
    highRatio > 0.28 ? 'bright' : highRatio < 0.09 && subRatio + bassRatio > 0.48 ? 'dark' : subRatio + bassRatio > 0.42 ? 'warm' : 'balanced';

  const hasStereo = Boolean(right && right.length === left.length);
  const denom = Math.sqrt(Math.max(1e-12, sumLL * sumRR));
  const correlation = hasStereo ? Number(clamp(sumLR / denom, -1, 1).toFixed(3)) : 1;
  const midSideRatio = hasStereo ? Number((Math.sqrt(sumSideSq) / Math.max(1e-9, Math.sqrt(sumMidSq))).toFixed(3)) : 0;
  const balanceDb = hasStereo ? Number((10 * Math.log10(Math.max(1e-9, sumRR) / Math.max(1e-9, sumLL))).toFixed(2)) : 0;
  const widthLabel: AcousticFingerprint['stereo']['widthLabel'] =
    !hasStereo || (correlation >= 0.985 && midSideRatio < 0.05)
      ? 'mono'
      : correlation >= 0.85
        ? 'narrow'
        : correlation >= 0.45
          ? 'balanced'
          : 'wide';

  // 1-second RMS curve & multi-band novelty for transition detection.
  const secCount = Math.max(1, safeDuration);
  const samplesPerSec = Math.max(1, Math.floor(totalSamples / secCount));
  const rmsDb: number[] = [];
  const bandProfile: [number, number, number][] = [];

  for (let s = 0; s < secCount; s++) {
    const start = s * samplesPerSec;
    const end = s === secCount - 1 ? totalSamples : Math.min(totalSamples, (s + 1) * samplesPerSec);
    const localStride = Math.max(1, Math.floor((end - start) / 4000));
    let sq = 0;
    let n = 0;
    let lSub = 0;
    let lMid = 0;
    let lowE = 0;
    let midE = 0;
    let highE = 0;
    const a1 = 1 - Math.exp((-2 * Math.PI * 250) / (safeRate / localStride));
    const a2 = 1 - Math.exp((-2 * Math.PI * 2500) / (safeRate / localStride));

    for (let i = start; i < end; i += localStride) {
      const m = right ? (left[i] + right[i]) * 0.5 : left[i];
      sq += m * m;
      n++;
      lSub += a1 * (m - lSub);
      lMid += a2 * (m - lMid);
      lowE += lSub * lSub;
      midE += (lMid - lSub) * (lMid - lSub);
      highE += (m - lMid) * (m - lMid);
    }
    const rms = Math.sqrt(sq / Math.max(1, n));
    rmsDb.push(toDb(rms));
    const tot = Math.max(1e-12, lowE + midE + highE);
    bandProfile.push([lowE / tot, midE / tot, highE / tot]);
  }

  const energyDrops: number[] = [];
  const energyRises: number[] = [];
  const noveltyScores: { sec: number; score: number }[] = [];

  for (let s = 1; s < rmsDb.length; s++) {
    const dbDelta = rmsDb[s] - rmsDb[s - 1];
    if (dbDelta <= -4.5) energyDrops.push(s);
    if (dbDelta >= 4.5) energyRises.push(s);
    const specFlux =
      Math.abs(bandProfile[s][0] - bandProfile[s - 1][0]) +
      Math.abs(bandProfile[s][1] - bandProfile[s - 1][1]) +
      Math.abs(bandProfile[s][2] - bandProfile[s - 1][2]);
    const score = Math.abs(dbDelta) * 0.45 + specFlux * 12;
    if (score >= 2.2) noveltyScores.push({ sec: s, score });
  }

  // Pick local peaks separated by at least 6 seconds.
  const noveltyPeaks: number[] = [];
  for (const candidate of noveltyScores.sort((a, b) => b.score - a.score)) {
    if (noveltyPeaks.length >= 24) break;
    if (noveltyPeaks.every(existing => Math.abs(existing - candidate.sec) >= 6)) {
      noveltyPeaks.push(candidate.sec);
    }
  }
  noveltyPeaks.sort((a, b) => a - b);

  // Fidelity & dynamic range.
  const sortedDb = [...rmsDb].sort((a, b) => a - b);
  const noiseFloorDb = percentile(sortedDb, 0.05);
  const dynamicRangeDb = Number(Math.max(0, percentile(sortedDb, 0.95) - percentile(sortedDb, 0.1)).toFixed(1));
  const clippingRatio = Number((clipped / Math.max(1, counted)).toFixed(5));

  // Ending behavior.
  let ending: AcousticFingerprint['ending'] = { type: 'hard-cut' };
  let silenceStartSec: number | undefined;
  for (let s = rmsDb.length - 1; s >= 0; s--) {
    if (rmsDb[s] <= -52) silenceStartSec = s;
    else break;
  }
  if (silenceStartSec !== undefined && rmsDb.length - silenceStartSec >= 2) {
    ending = { type: 'silence-tail', silenceStartSec };
  } else if (rmsDb.length >= 6) {
    const tail = rmsDb.slice(-Math.min(12, rmsDb.length));
    const drop = tail[0] - tail[tail.length - 1];
    let monotonicDrops = 0;
    for (let i = 1; i < tail.length; i++) if (tail[i] <= tail[i - 1] + 0.5) monotonicDrops++;
    if (drop >= 6 && monotonicDrops >= Math.floor(tail.length * 0.65)) {
      ending = { type: 'fade-out', fadeStartSec: Math.max(0, rmsDb.length - tail.length) };
    } else if (drop >= 2.5) {
      ending = { type: 'sustained-decay', fadeStartSec: Math.max(0, rmsDb.length - Math.min(6, tail.length)) };
    }
  }

  // Onset-envelope autocorrelation BPM over a central 45s window.
  const frameRate = 50; // 20ms frames
  const windowSec = Math.min(45, safeDuration);
  const windowStartSec = safeDuration > 60 ? Math.floor(safeDuration * 0.25) : 0;
  const startSample = Math.floor(windowStartSec * safeRate);
  const endSample = Math.min(totalSamples, Math.floor((windowStartSec + windowSec) * safeRate));
  const hop = Math.max(1, Math.floor(safeRate / frameRate));
  const env: number[] = [];
  let prevE = 0;
  for (let i = startSample; i < endSample; i += hop) {
    let e = 0;
    const step = Math.max(1, Math.floor(hop / 8));
    for (let j = i; j < Math.min(endSample, i + hop); j += step) {
      const m = right ? (left[j] + right[j]) * 0.5 : left[j];
      e += m * m;
    }
    const flux = Math.max(0, e - prevE);
    env.push(flux);
    prevE = e;
  }

  let bestBpm: number | null = null;
  let bestScore = 0;
  let totalScore = 0;
  let tested = 0;
  if (env.length > frameRate * 4) {
    for (let bpm = 60; bpm <= 180; bpm++) {
      const lag = Math.round((60 / bpm) * frameRate);
      if (lag <= 1 || lag >= env.length) continue;
      let corr = 0;
      for (let i = 0; i < env.length - lag; i++) corr += env[i] * env[i + lag];
      totalScore += corr;
      tested++;
      if (corr > bestScore) {
        bestScore = corr;
        bestBpm = bpm;
      }
    }
  }
  const avgScore = tested ? totalScore / tested : 0;
  const ratio = avgScore > 0 ? bestScore / avgScore : 0;
  const bpmConfidence: AcousticFingerprint['estimatedBpm']['confidence'] =
    ratio >= 2.1 ? 'high' : ratio >= 1.45 ? 'medium' : 'low';

  return {
    durationSec: safeDuration,
    rmsDb,
    energyDrops,
    energyRises,
    noveltyPeaks,
    stereo: {
      channels: hasStereo ? 2 : 1,
      correlation,
      midSideRatio,
      balanceDb,
      widthLabel,
    },
    spectrum: {
      sub: subRatio,
      bass: bassRatio,
      mid: midRatio,
      high: highRatio,
      brightnessLabel,
    },
    fidelity: {
      clippingRatio,
      noiseFloorDb,
      dynamicRangeDb,
    },
    ending,
    estimatedBpm: {
      bpm: bpmConfidence === 'low' ? null : bestBpm,
      confidence: bpmConfidence,
    },
  };
}

export function extractAcousticFingerprint(buffer: AudioBuffer): AcousticFingerprint {
  const left = buffer.getChannelData(0);
  const right = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : null;
  return computeFingerprintFromChannels(left, right, buffer.sampleRate, buffer.duration);
}
