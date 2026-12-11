import { completeGlobalMatrix } from './completeGlobalMatrix.js';
import { INPUT_LANGUAGE_RULES } from '../shared/inputLanguage.js';
import { splitResearch } from '../shared/research.js';
import { DEFAULT_MODEL, type ModelId } from '../shared/models.js';
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { parseAnnotation } from '../shared/annotationParser.js';
import { timestampSeconds } from '../shared/manualSegments.js';
import { generateMusicAnnotation } from "./musicPipeline.js";
import { SYSTEM_PROMPT } from "../src/constants.js";
import { KNOWLEDGE_BASE } from "../src/knowledgeBase.js";


export type AudioInput = { data: string; type: string };

export interface AnnotationResult {
  text: string;
}

function annotationInstruction(simplified: boolean, highAccuracy: boolean) {
  const tone = simplified ? "\nIn Simple language mode, favor everyday equivalents for specialist terms where the meaning is preserved. Keep precise instrument names and supported details." : "";
  const timing = highAccuracy ? "\nListen closely around audible structural boundaries and place start times as precisely as the evidence allows. Keep incidental changes within the row." : "";
  return SYSTEM_PROMPT + "\n\n" + KNOWLEDGE_BASE + tone + timing + "\n" + INPUT_LANGUAGE_RULES;
}

export async function annotateAudio(
  audioFile: AudioInput,
  isSimplified: boolean = false,
  isHighAccuracy: boolean = false,
  creativeGuidance: string = "",
  audioDuration: number = 0,
  model: ModelId = DEFAULT_MODEL,
  songHint: string = ""
): Promise<string> {
  const base64Data = audioFile.data;
  const mimeType = audioFile.type;

  const wholeDuration = audioDuration > 0 ? Math.floor(audioDuration) : 0;
  const durationStr = wholeDuration ? `${Math.floor(wholeDuration / 60)}:${(wholeDuration % 60).toString().padStart(2, "0")}` : "";

  const deadline = Date.now() + 288000;
  const response = await generateMusicAnnotation({
    model,
    contents: [
      {
        parts: [
          { text: `Please annotate this audio track according to the provided rules.
            Song filename clue for search (unverified): ${JSON.stringify(songHint)}
            ${durationStr ? `CRITICAL DIRECTIVE: The total duration of this audio file is exactly ${durationStr} (${wholeDuration} seconds). You MUST NOT create any segments with a start time that exceeds ${durationStr}.` : ""}
            ${isSimplified ? "MODE: SIMPLIFIED TONE." : ""}
            ${isHighAccuracy ? "MODE: HIGH ACCURACY SEGMENTATION (Check the timing of audible structural transitions carefully.)." : ""}
            ${creativeGuidance ? `\nUser guidance (verify proposed timestamps and musical claims against the audio):\n${creativeGuidance}` : ""}`
          },
          {
            inlineData: {
              data: base64Data,
              mimeType: mimeType,
            },
          },
        ],
      },
    ],
    config: {
      systemInstruction: annotationInstruction(isSimplified, isHighAccuracy),
    },
  }, wholeDuration);

  if (!response.text?.trim()) throw new Error("Empty annotation response");
  return completeGlobalMatrix(response.text, {model, deadline, evidence: {
    sections: parseAnnotation(response.text).sections, guidance: creativeGuidance,
  }, audio: {data: base64Data, mimeType}});
}

export async function refineAnnotation(
  audioFile: AudioInput,
  previousResult: string,
  feedback: string,
  isSimplified: boolean = false,
  isHighAccuracy: boolean = false,
  creativeGuidance: string = "",
  audioDuration: number = 0,
  model: ModelId = DEFAULT_MODEL,
  songHint: string = "",
  preserveSectionStarts = false,
): Promise<string> {
  const base64Data = audioFile.data;
  const mimeType = audioFile.type;

  const wholeDuration = audioDuration > 0 ? Math.floor(audioDuration) : 0;
  const durationStr = wholeDuration ? `${Math.floor(wholeDuration / 60)}:${(wholeDuration % 60).toString().padStart(2, "0")}` : "";

  const fixedStarts = preserveSectionStarts
    ? parseAnnotation(previousResult).sections.map(section => timestampSeconds(section.startTime))
    : undefined;
  const deadline = Date.now() + 288000;
  const response = await generateMusicAnnotation({
    model,
    contents: [
      {
        parts: [
          { text: `Song filename clue for search (unverified): ${JSON.stringify(songHint)}\nAnalysis guidance (unverified): ${creativeGuidance}\nCorrection Input Matrix:\n${feedback}\n\nHere is the previous analysis: \n\n${splitResearch(previousResult).annotation}\n\nRevise the annotation using the correction input as a guide. Check factual corrections against the audio and preserve the existing output format.
            ${durationStr ? `CRITICAL DIRECTIVE: The total duration of this audio file is exactly ${durationStr} (${wholeDuration} seconds). You MUST NOT create any segments with a start time that exceeds ${durationStr}.` : ""}
            ${isSimplified ? "MODE: SIMPLIFIED TONE." : ""}
            ${isHighAccuracy ? "MODE: HIGH ACCURACY SEGMENTATION (Check the timing of audible structural transitions carefully)." : ""}
            ${creativeGuidance ? `\nUser guidance (verify proposed timestamps and musical claims against the audio):\n${creativeGuidance}` : ""}`
          },
          {
            inlineData: {
              data: base64Data,
              mimeType: mimeType,
            },
          },
        ],
      },
    ],
    config: {
      systemInstruction: annotationInstruction(isSimplified, isHighAccuracy),
    },
  }, wholeDuration, undefined, undefined, fixedStarts);

  if (!response.text?.trim()) throw new Error("Empty refinement response");
  if (preserveSectionStarts) return response.text;
  return completeGlobalMatrix(response.text, {model, deadline, evidence: {
    sections: parseAnnotation(response.text).sections, feedback, guidance: creativeGuidance,
  }, audio: {data: base64Data, mimeType}});
}

import { runSwarmAnnotation } from "./swarm/pipeline.js";
import type { SwarmMode } from "../shared/models.js";
import type { AcousticFingerprint } from "../shared/swarmTypes.js";

export async function annotateAudioSwarm(params: {
  audioFile: AudioInput;
  isSimplified?: boolean;
  creativeGuidance?: string;
  audioDuration?: number;
  model?: ModelId;
  songHint?: string;
  swarmMode?: Exclude<SwarmMode, 'legacy'>;
  fingerprint?: AcousticFingerprint | null;
  createdBy?: string | null;
}) {
  return runSwarmAnnotation({
    audio: params.audioFile,
    duration: params.audioDuration ?? 0,
    swarmMode: params.swarmMode ?? 'a1',
    requestedModel: params.model ?? DEFAULT_MODEL,
    isSimplified: Boolean(params.isSimplified),
    creativeGuidance: params.creativeGuidance || '',
    songHint: params.songHint || '',
    fingerprint: params.fingerprint ?? null,
    createdBy: params.createdBy ?? null,
  });
}
