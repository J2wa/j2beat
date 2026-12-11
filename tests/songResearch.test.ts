import assert from 'node:assert/strict';
import { researchFromResponse, researchSong, researchInstruction, unavailableResearch } from '../server/songResearch.ts';
import { attachResearch, splitResearch, researchAsMarkdown } from '../shared/research.ts';
import { generateMusicAnnotation } from '../server/musicPipeline.ts';
import { SYSTEM_PROMPT } from '../src/constants.ts';
import { KNOWLEDGE_BASE } from '../src/knowledgeBase.ts';
import { MELODY_INSTRUCTION } from '../shared/melody.ts';
import { parseAnnotation } from '../shared/annotationParser.ts';
import { resolveLyricalEvocation } from '../server/lyricalEvocation.ts';

const groundedResponse = {
  text: 'MATCH_SUPPORTED\nAn official release describes the song as a farewell.',
  candidates: [{finishReason:'STOP',groundingMetadata:{
    webSearchQueries:['Example Artist Example Song official meaning'],
    groundingChunks:[{web:{uri:'https://example.com/credits',title:'Official credits'}},{web:{uri:'javascript:alert(1)',title:'Unsafe'}}],
    groundingSupports:[{segment:{text:'The song explores farewell.'},groundingChunkIndices:[0]}, {segment:{text:'Untrusted passage'},groundingChunkIndices:[1]}],
    searchEntryPoint:{renderedContent:'<style>.x{color:blue}</style><a href="https://google.com/search?q=test">Search</a>'},
  }}],
};
const report = researchFromResponse(groundedResponse);
assert.equal(report.status,'grounded');
assert.equal(report.sources.length,1);
assert.match(report.summary,/\[1\]\(<https:\/\/example.com\/credits>\)/);
assert.ok(!report.summary.includes('Untrusted passage'));
assert.ok(!report.summary.includes('official release')); // Uncited prose never enters the writer.
assert.equal(researchFromResponse({...groundedResponse,text:'NO_RELIABLE_MATCH\nConflicting versions.'}).status,'unverified');
assert.equal(researchFromResponse({text:'MATCH_SUPPORTED',candidates:[{finishReason:'STOP'}]}).status,'unverified');
assert.equal(researchFromResponse({...groundedResponse,candidates:[{finishReason:'MAX_TOKENS'}]}).status,'unavailable');
const noQueries = structuredClone(groundedResponse);
noQueries.candidates[0].groundingMetadata.webSearchQueries=[];
assert.equal(researchFromResponse(noQueries).status,'grounded');
const prefix = '**MATCH_SUPPORTED**\nBeyoncé: ';
const cited = 'The arrangement uses piano.';
const withOffsets = {text:prefix+cited, candidates:[{finishReason:'STOP',content:{parts:[{text:prefix+cited}]},
  groundingMetadata:{groundingChunks:noQueries.candidates[0].groundingMetadata.groundingChunks,
    groundingSupports:[{segment:{startIndex:Buffer.byteLength(prefix),endIndex:Buffer.byteLength(prefix+cited)},groundingChunkIndices:[0]}]}}]};
assert.match(researchFromResponse(withOffsets).summary, /^The arrangement uses piano\. \[1\]/);
withOffsets.candidates[0].groundingMetadata.groundingSupports[0].segment.endIndex += 1;
assert.equal(researchFromResponse(withOffsets).status, 'unverified');
assert.ok(!researchInstruction(unavailableResearch()).includes('example.com'));

const multilingualResponse = structuredClone(groundedResponse);
const theme = 'The singer looks back on a missed chance to say goodbye.';
multilingualResponse.text = `MATCH_SUPPORTED\nLYRICAL_THEME: ${theme}\nLYRICAL_THEME: An unsupported claim about forgiveness.`;
multilingualResponse.candidates[0].groundingMetadata.webSearchQueries = ['Halimbawang awit kahulugan ng kanta'];
multilingualResponse.candidates[0].groundingMetadata.groundingSupports = [
  {segment:{text:theme}, groundingChunkIndices:[0]},
  {segment:{text:'An unsupported claim about forgiveness.'}, groundingChunkIndices:[1]},
];
const multilingualReport = researchFromResponse(multilingualResponse);
assert.equal(multilingualReport.lyricalTheme, `${theme} [1](<https://example.com/credits>)`);
assert.equal(researchFromResponse({...multilingualResponse, text:multilingualResponse.text.replace('MATCH_SUPPORTED', 'NO_RELIABLE_MATCH')}).lyricalTheme, undefined);
assert.equal(splitResearch(attachResearch('Draft', multilingualReport)).research?.lyricalTheme, multilingualReport.lyricalTheme);
assert.deepEqual(resolveLyricalEvocation({lyrics:'Lyrics unavailable', lyricsTags:'Old tag'}, {research:multilingualReport}), {lyrics:multilingualReport.lyricalTheme, lyricsTags:''});
assert.deepEqual(resolveLyricalEvocation({lyrics:'Lyrics unavailable'}, {instrumental:true, research:multilingualReport}), {lyrics:'N/A', lyricsTags:''});
assert.deepEqual(resolveLyricalEvocation({lyrics:''}, {research:unavailableResearch()}), {lyrics:'Lyrics unavailable', lyricsTags:''});
assert.deepEqual(resolveLyricalEvocation({lyrics:''}, {heard:{lyrics:'The singer misses home.', lyricsTags:'Longing'}}), {lyrics:'The singer misses home.', lyricsTags:'Longing'});

const stored = attachResearch('Timeline Sections\n\nGlobal Musical Matrix',report);
assert.equal(splitResearch(stored).annotation,'Timeline Sections\n\nGlobal Musical Matrix');
assert.deepEqual(splitResearch(stored).research,report);
assert.equal((attachResearch(stored,report).match(/ACES_RESEARCH_V1/g)||[]).length,1);
assert.ok(!stored.includes('<style>'));
assert.match(researchAsMarkdown(report),/Official credits/);
assert.equal(splitResearch('legacy annotation').annotation,'legacy annotation');
assert.equal(splitResearch('text\n\n<!-- ACES_RESEARCH_V1 broken -->').annotation,'text');

let calls:any[]=[];
const request = {model:'gemini-3.5-flash',contents:[{parts:[{text:stored},{inlineData:{data:'private-audio',mimeType:'audio/wav'}}]}],config:{systemInstruction:'Write labels'}};
const found = await researchSong(request, {overview:'Piano'}, Date.now()+60000, async r => {calls.push(r);return groundedResponse;});
assert.equal(found.status,'grounded');
assert.equal((await researchSong(request, {}, Date.now()+25000, async () => noQueries)).status,'grounded');
let searches = 0;
const retryReport = await researchSong(request, {}, Date.now()+25000, async r => {
  if (++searches === 1) {
    assert.ok(r.config.httpOptions.timeout <= 12500);
    return {...groundedResponse,candidates:[{finishReason:'STOP',groundingMetadata:{webSearchQueries:['song']}}]};
  }
  return noQueries;
});
assert.equal(searches,2);
assert.equal(retryReport.status,'grounded');
assert.deepEqual(calls[0].config.tools,[{googleSearch:{}}]);
assert.equal(calls[0].config.responseMimeType,undefined); // Search stays separate from structured listening.
assert.ok(!JSON.stringify(calls[0].contents).includes('private-audio'));
assert.ok(!JSON.stringify(calls[0].contents).includes('ACES_RESEARCH_V1'));
calls=[];
await researchSong(request,{},Date.now()+60000,async r=>{calls.push(r);if(calls.length===1)throw Error('model unavailable');return groundedResponse;});
assert.deepEqual(calls.map(r=>r.model),['gemini-3.5-flash','gemini-2.5-flash']);
calls=[];
assert.equal((await researchSong(request,{},Date.now()-1,async r=>{calls.push(r);return groundedResponse;})).status,'unavailable');
assert.equal(calls.length,0);
calls=[];
await researchSong({...request, model:'gemini-4-neon'}, {}, Date.now()+22000, async r => {calls.push(r); return groundedResponse;});
assert.equal(calls[0].config.thinkingConfig.thinkingLevel,'LOW');
assert.ok(calls[0].config.httpOptions.timeout <= 22000);

calls=[];
const final = await generateMusicAnnotation(request,20,async(r:any,o:any)=>{
  calls.push({r,o});
  return {text:calls.length===1 ? JSON.stringify({overview:'Piano',sections:[{start:0,end:20,observations:'Piano repeats two clipped notes.'}],
    songClues:'one two three four five six seven eight nine ten eleven', lyricalEvocation:'The singer reflects on leaving home.'}) : '- **Start Time:** 00:00\nFinal annotation'};
},async()=>report);
assert.equal(splitResearch(final.text).research?.status,'grounded');
assert.ok(calls[1].r.config.systemInstruction.includes('example.com/credits'));
assert.ok(calls[1].r.config.systemInstruction.includes('ONLY the Global Musical Matrix'));
assert.match(calls[0].r.config.systemInstruction, /in any language, including mixed-language lyrics/);
assert.match(calls[1].r.config.systemInstruction, /"lyricalEvocation":"The singer reflects on leaving home."/);
assert.match(calls[1].r.config.systemInstruction, /Use the verified Google Search context to complete Lyrical Evocation/);
assert.match(calls[2].r.config.systemInstruction, /Keep a cited lyrical theme/);
assert.ok(!calls[1].r.contents[0].parts.some((p:any)=>p.inlineData));
assert.ok(!calls[1].r.config.systemInstruction.includes('ten eleven'));
const researchedDraft = await generateMusicAnnotation(request,20,async(req:any)=>({
  text: req.config.responseMimeType === 'application/json'
    ? JSON.stringify({overview:'A song with Tagalog vocals',isInstrumental:false,sections:[{start:0,end:20,observations:'Lead vocals enter over piano.'}],songClues:'halimbawang awit',lyricalEvocation:'Lyrics unavailable'})
    : 'Timeline Sections\n- **Start Time:** 0:00\n- **Narrative Description:** A quiet voice enters over piano.\n\nGlobal Musical Matrix\n21. Lyrical Evocation Tags: \n22. Lyrical Evocation: Lyrics unavailable',
}),async()=>multilingualReport);
assert.equal(parseAnnotation(researchedDraft.text).globalMetadata.lyrics, multilingualReport.lyricalTheme);
for (const prompt of [SYSTEM_PROMPT, KNOWLEDGE_BASE]) {
  assert.ok(prompt.includes(MELODY_INSTRUCTION));
  assert.ok(!prompt.includes('Standard Melody Phrases'));
  assert.ok(!prompt.includes('Select exactly ONE of the standard melody phrases'));
}
console.log('Passed Google Search tool wiring, citation provenance, uncertain matches, fallback/deadline, draft persistence, evidence separation and melody prompt regression checks.');

assert.match(MELODY_INSTRUCTION, /one complete sentence/);
assert.match(MELODY_INSTRUCTION, /voice only for a cappella, aria, or choral music/);
assert.match(MELODY_INSTRUCTION, /omit rhythm, groove, chords, key, and time signature/);
assert.match(MELODY_INSTRUCTION, /Leave it blank/);
