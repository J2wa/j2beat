export function encodeWavBase64(samples: Float32Array, sampleRate: number): string {
  const numSamples = samples.length;
  const dataBytes = numSamples * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);

  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };

  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, 'data');
  view.setUint32(40, dataBytes, true);

  let offset = 44;
  for (let i = 0; i < numSamples; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
    offset += 2;
  }

  const bytes = new Uint8Array(buffer);
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function sliceAudioBufferToWavBase64(
  buffer: AudioBuffer,
  startSec: number,
  endSec: number,
  padSec = 5,
): { data: string; type: 'audio/wav'; clipStartSec: number; clipEndSec: number } {
  const duration = Math.max(1, buffer.duration);
  const clipStartSec = Math.max(0, Math.floor(startSec - padSec));
  const rawEnd = Math.min(duration, Math.ceil((endSec > startSec ? endSec : startSec + 30) + padSec));
  const clipEndSec = Math.min(duration, Math.max(clipStartSec + 1, Math.min(clipStartSec + 75, rawEnd)));

  const targetRate = 22050;
  const srcRate = buffer.sampleRate;
  const srcStart = Math.floor(clipStartSec * srcRate);
  const srcEnd = Math.min(buffer.length, Math.ceil(clipEndSec * srcRate));
  const srcLen = Math.max(1, srcEnd - srcStart);
  const outLen = Math.max(1, Math.floor((srcLen / srcRate) * targetRate));
  const monoOut = new Float32Array(outLen);

  const ch0 = buffer.getChannelData(0);
  const ch1 = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : null;
  const ratio = srcLen / outLen;

  for (let i = 0; i < outLen; i++) {
    const srcIdx = Math.min(buffer.length - 1, srcStart + Math.floor(i * ratio));
    monoOut[i] = ch1 ? (ch0[srcIdx] + ch1[srcIdx]) * 0.5 : ch0[srcIdx];
  }

  return {
    data: encodeWavBase64(monoOut, targetRate),
    type: 'audio/wav',
    clipStartSec,
    clipEndSec: Math.round(clipEndSec),
  };
}
