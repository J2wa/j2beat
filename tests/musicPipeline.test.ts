import {GEMINI_NEON_MODEL} from '../shared/models.ts';
import {AnalysisError} from '../server/providers.ts';
import {unavailableResearch} from '../server/songResearch.ts';
const noResearch = async () => unavailableResearch();
import {splitResearch} from '../shared/research.ts';
import assert from 'node:assert/strict';
import {cleanEvidence, generateMusicAnnotation} from '../server/musicPipeline.ts';
const section = {start:0,end:10,label:'opening',observations:'Piano enters.'};
const raw = JSON.stringify({overview:'Piano',sections:[section,{...section,start:9,end:12},{...section,start:12,end:25},{...section,start:-1,end:2},null],uncertainties:['Tempo unclear']});
const clean = cleanEvidence(raw,20);
assert.equal(clean.sections.length,1);
assert.ok(clean.uncertainties.some(s=>s.includes('4 invalid')));
assert.throws(()=>cleanEvidence('not json',20));
assert.throws(()=>cleanEvidence('{}',20));
assert.equal(cleanEvidence('```json\n'+JSON.stringify({overview:'x',sections:[]})+'\n```',0).sections.length,0);
const fullRaw = JSON.stringify({overview:'Piano',sections:[{...section,end:20}]});
const finalText = '- **Start Time:** 00:00\nFinal annotation';
const request = {model:'gemini-2.5-flash',contents:[{parts:[{text:'User notes'}, {inlineData:{data:'YQ==',mimeType:'audio/wav'}}]}],config:{systemInstruction:'Keep output labels'}};
let calls:any[]=[];
const generate = async (r:any, options:any) => {calls.push({r,options});return {text:calls.length===1?fullRaw:finalText};};
assert.equal(splitResearch((await generateMusicAnnotation(request,20,generate,noResearch)).text).annotation,finalText.replace('\n', '\n- **Section Type:** outro\n'));
assert.equal(calls.length,3);
assert.ok(calls[1].r.contents.every((c:any)=>c.parts.every((p:any)=>!p.inlineData)));
assert.equal(calls[1].options.metadataOnly,true);
assert.ok(calls[1].r.config.systemInstruction.includes('Segment 1:'));
assert.ok(calls[1].r.config.systemInstruction.includes('OPTIONAL WORDING CUES'));
assert.match(calls[0].r.config.systemInstruction, /shape or change the section's feel/);
assert.ok(calls[2].r.config.systemInstruction.includes('AUDIO QA'));
assert.match(calls[2].r.config.systemInstruction, /arrangement change makes it feel that way/);
assert.ok(calls[2].r.contents[0].parts.some((part:any)=>part.inlineData?.data==='YQ=='));
assert.ok(calls[2].r.contents[0].parts[0].text.includes(finalText));
assert.ok(calls[2].options.deadline > calls[1].options.deadline);
assert.equal(calls[0].options.maxAttempts,1);
assert.equal(calls[0].r.model,request.model);
assert.equal(calls[0].r.contents[0].parts.find((p:any)=>p.inlineData).inlineData.data,'YQ==');
assert.ok(calls[1].r.config.systemInstruction.includes('Validated preliminary'));
assert.ok(!calls[1].r.config.systemInstruction.includes('"end":25'));
assert.equal(request.config.systemInstruction,'Keep output labels');
calls=[];
await generateMusicAnnotation(request,20,async(r:any)=>{calls.push(r);if(calls.length===1)throw Error('offline');return {text:'- **Start Time:** 00:00\ndirect'};},noResearch);
assert.ok(calls[1].config.systemInstruction.includes('extraction was unavailable'));
console.log('Passed evidence cleanup, duration/overlap rejection, two-stage audio flow and graceful fallback.');
const {progressContext} = await import('../server/progress.ts');
const stages:string[]=[];
await progressContext.run(stage=>stages.push(stage),()=>generateMusicAnnotation(request,20,async(r:any)=>({text:r.config.responseMimeType?fullRaw:finalText}),noResearch));
assert.deepEqual(stages,['Analyzing audio','Searching Google for song context','Writing annotation from analysis','Reviewing draft against audio']);
console.log('Passed actual pipeline progress events.');


const {coverageIssues,timelineIssues} = await import('../server/musicPipeline.ts');
const intervals = [0,45,90,127,170].map((start,i,a)=>({...section,start,end:a[i+1]??210}));
const full210 = JSON.stringify({overview:'Guitar track',sections:intervals});
const final210 = intervals.map((s, index) => '- **Start Time:** '+Math.floor(s.start/60)+':'+String(s.start%60).padStart(2,'0')+'\n- **Section Type:** '+(index === intervals.length - 1 ? 'outro' : 'section')).join('\n\n');
const short210 = intervals.slice(0,4).map(s=>'- **Start Time:** '+Math.floor(s.start/60)+':'+String(s.start%60).padStart(2,'0')).join('\n');
assert.ok(coverageIssues([{start:0,end:60},{start:60,end:127}],210).length);
assert.ok(coverageIssues([{start:0,end:60},{start:65,end:120},{start:120,end:170},{start:170,end:210}],210).length);
assert.equal(coverageIssues(intervals,210).length,0);
assert.ok(timelineIssues(short210,210).length);
assert.equal(timelineIssues(final210,210,intervals.map(s=>s.start)).length,0);
assert.ok(timelineIssues('- **Start Time:** 00:00\n- **Start Time:** 00:00',20).length);
assert.match(timelineIssues('- **Start Time:** 0:01',20).join(), /first interval must start at 0:00/);
assert.match(timelineIssues('- **Start Time:** 0:00\n- **Start Time:** 0:60',65).join(), /Invalid Start Time format/);
assert.deepEqual(timelineIssues('- **Start Time:** 0:00\n- **Section Type:** chorus\n- **Start Time:** 0:12\n- **Section Type:** verse',20), []);
// An early ending triggers another audio pass, not a text-only guess.
calls=[];
await generateMusicAnnotation(request,210,async(r:any,o:any)=>{
  calls.push({r,o});
  return {text:calls.length===1 ? JSON.stringify({overview:'x',sections:intervals.slice(0,3)}) : calls.length===2 ? full210 : final210};
},noResearch);
assert.equal(calls.length,4);
assert.ok(calls[1].r.contents[0].parts.some((p:any)=>p.inlineData));
assert.equal(calls[2].o.metadataOnly,true);
// Writer omissions are retried against the full listening evidence.
calls=[];
await generateMusicAnnotation(request,210,async(r:any,o:any)=>{
  calls.push({r,o}); return {text:calls.length===1?full210:calls.length===2?short210:final210};
},noResearch);
assert.equal(calls.length,4);
// Persistent truncation must never be returned as a successful annotation.
let count=0;
await assert.rejects(generateMusicAnnotation(request,210,async()=>({text:++count===1?full210:short210}),noResearch),/full recording/);
// If both evidence passes miss the ending, final analysis keeps the original audio.
calls=[];
await generateMusicAnnotation(request,210,async(r:any,o:any)=>{
  calls.push({r,o}); return {text:calls.length<=2?fullRaw:final210};
},noResearch);
assert.equal(calls[2].o.metadataOnly,false);
assert.ok(calls[2].r.contents[0].parts.some((p:any)=>p.inlineData));
console.log('Passed 3:30 coverage, missing tail/gap checks, audio recheck, writer repair and incomplete-result rejection.');

const completeDraft = 'Timeline Sections\n- **Start Time:** 0:00\n- **Section Type:** outro\n- **Narrative Description:** Piano plays.\n- **Instruments:** Piano\n- **Vibe Tags:** Calm\n- **Melody:** Piano clipped notes\n\nGlobal Musical Matrix\n3. Tempo, Rhythm & Groove Tags: Slow\n4. Tempo, Rhythm & Groove: The slow pulse follows the piano chords.\n8. Instrumentation: Piano supplies harmony.\n21. Lyrical Evocation Tags: Lyrics unavailable, Theme unverified\n22. Lyrical Evocation: Lyrics unavailable';
const correctedDraft = completeDraft.replace('Piano plays.', 'Piano anchors the harmony with clipped chords.');
const review = async (output: string | Error) => splitResearch((await generateMusicAnnotation(request,20,async(r:any)=>{
  if (r.config.responseMimeType) return {text:fullRaw};
  if (r.config.systemInstruction.includes('AUDIO QA')) {
    if (output instanceof Error) throw output;
    return {text:output};
  }
  return {text:completeDraft};
},noResearch)).text);
const reviewed = await review(correctedDraft);
assert.equal(reviewed.annotation,correctedDraft);
assert.equal(reviewed.audioQaIncomplete,false);
for (const invalidReview of [new Error('provider offline'), correctedDraft.replace('0:00','0:01'), correctedDraft.split('\n8. Instrumentation')[0]]) {
  const fallback = await review(invalidReview);
  assert.equal(fallback.annotation,completeDraft);
  assert.equal(fallback.audioQaIncomplete,true);
}
console.log('Passed audio QA corrections, malformed review rejection, and incomplete QA status.');

// The last timestamp is 2:30, so a 3:30.84 track has a 60-second
// final segment at the format's whole-second resolution.
const fractional = JSON.stringify({overview:'Piano',sections:[
  {...section,start:0,end:59.75},
  {...section,start:59.75,end:119.81},
  {...section,start:119.81,end:149.69},
  {...section,start:149.69,end:210.84},
]});
const rounded = cleanEvidence(fractional, 210).sections;
assert.deepEqual(rounded.map(({start,end})=>[start,end]), [[0,60],[60,120],[120,150],[150,210]]);
assert.deepEqual(coverageIssues(rounded,210),[]);
const fractionalEnd = cleanEvidence(fractional,210.84).sections;
assert.deepEqual(fractionalEnd.map(s=>s.end),[60,120,150,210.84]);
assert.deepEqual(coverageIssues(fractionalEnd,210.84),[]);
const minuteBoundaries = 'Timeline Sections\n- **Start Time:** 0:00\n- **Start Time:** 01:00\n- **Start Time:** 2:00\n- **Start Time:** 2:30';
assert.deepEqual(timelineIssues(minuteBoundaries,210.84),[]);
assert.ok(timelineIssues(minuteBoundaries,211).some(issue=>issue.includes('exceeds 60 seconds')));
assert.equal(cleanEvidence(fractional.replace('210.84','212'),210).sections.length,3);
console.log('Passed whole-second evidence rounding, end clamping, and 60-second timeline boundaries.');

// Simulate slow provider calls so the test exercises real deadline arithmetic.
const neonRequest = {...request, model: GEMINI_NEON_MODEL};
const clock = Date.now;
const start = clock();
let now = start;
Date.now = () => now;
try {
  let pass = 0;
  const result = await generateMusicAnnotation(neonRequest, 210, async (input, options) => {
    pass++;
    if (pass === 1) {
      assert.equal(options?.deadline, start + 65000);
      now = options.deadline;
      return {text: fullRaw}; // Incomplete evidence requires a second listen.
    }
    if (pass === 2) {
      assert.equal(options?.deadline, start + 110000);
      now = options.deadline;
      throw new AnalysisError('AI_TIMEOUT',504,'Provider deadline expired');
    }
    assert.equal(pass,3);
    assert.equal(options?.deadline, start + 240000);
    assert.equal(options.deadline - now,110000);
    assert.ok(input.contents[0].parts.some(part => part.inlineData));
    now = start + 232000;
    return {text:final210};
  }, async (_, __, researchDeadline) => {
    assert.equal(researchDeadline, start + 130000);
    now = researchDeadline;
    throw new Error('Research timed out');
  });
  assert.equal(splitResearch(result.text).annotation,final210);
  assert.equal(splitResearch(result.text).audioQaIncomplete,true);
  assert.equal(pass,3);
} finally {
  Date.now = clock;
}
await assert.rejects(generateMusicAnnotation(neonRequest, 20, async (input) => {
  if (input.config.responseMimeType) return {text:fullRaw};
  throw new AnalysisError('AI_TIMEOUT',504,'Provider deadline expired');
},noResearch), /Gemini 4 Neon timed out while writing the annotation/);
console.log('Passed Neon listening and writing deadlines, optional-stage limits, and stage-specific timeout messages.');

let lockedAttempts = 0;
const lockedRevision = await generateMusicAnnotation(request, 85, async input => {
  assert.match(input.config.systemInstruction, /LOCKED SECTION STARTS in seconds: 0, 70/);
  assert.ok(input.contents[0].parts.some((part: {inlineData?: unknown}) => part.inlineData));
  lockedAttempts++;
  return {text: lockedAttempts === 1
    ? 'Timeline Sections\n- **Start Time:** 0:00\n- **Start Time:** 1:00'
    : 'Timeline Sections\n- **Start Time:** 0:00\n- **Start Time:** 1:10'};
}, async () => {
  assert.fail('Section description revision should use the audio without researching the song');
}, [0, 70]);
assert.equal(lockedAttempts, 2);
assert.match(lockedRevision.text, /Start Time:\*\* 1:10/);
