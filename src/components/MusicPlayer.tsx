import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { AudioLines, ChevronDown, Upload, Play, Pause, RotateCcw, RotateCw, Repeat2, Volume2, VolumeX, X, Link2 } from 'lucide-react';
import type { AcousticFingerprint } from '../../shared/swarmTypes';
import { extractAcousticFingerprint } from '../utils/acousticFingerprint';
import { Button } from './BrandSystem';
export const formatTime = (value: number) => { const s = Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0; return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
function parseStartSec(startTime: string): number {
 const parts = startTime.replace(/[\[\]]/g, '').trim().split(':').map(Number);
 if (parts.length === 2 && Number.isFinite(parts[0]) && Number.isFinite(parts[1])) {
   return parts[0] * 60 + parts[1];
 }
 return 0;
}
type Props = {
 guided?: boolean;
 markersActionLabel?: string;
 busy?: boolean;
 linkImport?: ReactNode;
 importStatus?: ReactNode;
 file: File | null; audioUrl: string | null; audioRef: RefObject<HTMLAudioElement | null>; currentTime: number; duration: number; isPlaying: boolean; volume: number;
 onFile: (file: File) => void; onSeek: (time: number) => void; onToggle: () => void; onVolume: (v: number) => void; onReset: () => void;
 onTimeUpdate: () => void; onLoadedMetadata: () => void; onPlaying: (playing: boolean) => void; onError: (message: string) => void;
 markers: number[]; onMark: (time: number) => void; onRemoveMarker: (time: number) => void; onClearMarkers: () => void; onUseMarkers: () => void;
 segments: {startTime: string; type?: string; sectionType?: string}[];
 activeSegment?: {start: number; end: number | null; index?: number} | null;
 onPrevSegment?: () => void;
 onNextSegment?: () => void;
 onSegmentBoundaryChange?: (index: number, newStartSec: number, commit: boolean) => void;
 onRegionLoop?: (region: { index: number; start: number; end: number } | null) => void;
 fingerprint?: AcousticFingerprint | null;
 onFingerprint?: (fingerprint: AcousticFingerprint | null) => void;
 onAudioDecoded?: (buffer: AudioBuffer | null) => void;
};
export function MusicPlayer(p: Props) {
 const picker = useRef<HTMLInputElement>(null);
 const linkPanel = useRef<HTMLDivElement>(null);
 const waveformRef = useRef<HTMLDivElement>(null);
 const [showLinkImport, setShowLinkImport] = useState(false);
 useEffect(() => {
   if (showLinkImport) linkPanel.current?.querySelector('input')?.focus();
 }, [showLinkImport]);
 const [peaks, setPeaks] = useState<number[]>([]);
 const [noveltyPeaks, setNoveltyPeaks] = useState<number[]>([]);
 const [decoding,setDecoding] = useState(false);
 const [waveError,setWaveError] = useState(false);
 const [dragging,setDragging] = useState(false);
 const [dragState, setDragState] = useState<{ index: number; seconds: number; snapped: boolean } | null>(null);
 const lastEmittedSecRef = useRef<number | null>(null);
 const [hoveredRegionIdx, setHoveredRegionIdx] = useState<number | null>(null);
 const [rate,setRate] = useState(1);
 const [repeat,setRepeat] = useState(false);
 const [loopStart,setLoopStart] = useState<number|null>(null);
 const [loopEnd,setLoopEnd] = useState<number|null>(null);
 const [hoverTime,setHoverTime] = useState<number|null>(null);
 const lastVolume = useRef(.8);
 const onFingerprintRef = useRef(p.onFingerprint);
 onFingerprintRef.current = p.onFingerprint;
 const onDecodedRef = useRef(p.onAudioDecoded);
 onDecodedRef.current = p.onAudioDecoded;
 const largeFile = !!p.file && p.file.size > 30 * 1024 * 1024;
 const looped = loopStart !== null && loopEnd !== null;
 const skipSeconds = p.guided ? 5 : 10;
 const progress = p.duration > 0 ? Math.min(100,p.currentTime/p.duration*100) : 0;
 const hasSegments = p.segments.length > 0 && p.duration > 0;
 const effectiveStartSec = (idx: number): number => {
   if (dragState && dragState.index === idx) return dragState.seconds;
   return Math.max(0, Math.min(p.duration || 0, parseStartSec(p.segments[idx]?.startTime ?? '0:00')));
 };
 const toggleRegionLoop = (idx: number, startSec: number, endSec: number) => {
   if (!p.duration || endSec <= startSec + 0.5) return;
   const isSameLoop =
     looped &&
     Math.abs((loopStart ?? -1) - startSec) < 0.6 &&
     Math.abs((loopEnd ?? -1) - endSec) < 0.6;
   if (isSameLoop) {
     setLoopStart(null);
     setLoopEnd(null);
     p.onRegionLoop?.(null);
     return;
   }
   setLoopStart(startSec);
   setLoopEnd(endSec);
   p.onRegionLoop?.({ index: idx, start: startSec, end: endSec });
   p.onSeek(startSec);
   if (p.audioRef.current?.paused) {
     p.audioRef.current.play().catch(() => {});
   }
 };
 const computeDragSeconds = (clientX: number, minSec: number, maxSec: number, allowSnap: boolean) => {
   const rect = waveformRef.current?.getBoundingClientRect();
   if (!rect || rect.width <= 0 || p.duration <= 0) {
     return { seconds: minSec, snapped: false };
   }
   const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
   const rawSec = Math.max(minSec, Math.min(maxSec, ratio * p.duration));
   if (allowSnap && noveltyPeaks.length) {
     let bestPeak: number | null = null;
     let bestDist = 1.6;
     for (const peak of noveltyPeaks) {
       const roundedPeak = Math.round(peak);
       if (roundedPeak < minSec || roundedPeak > maxSec) continue;
       const d = Math.abs(rawSec - roundedPeak);
       if (d < bestDist) {
         bestDist = d;
         bestPeak = roundedPeak;
       }
     }
     if (bestPeak !== null) {
       return { seconds: bestPeak, snapped: true };
     }
   }
   return { seconds: Math.round(rawSec), snapped: false };
 };
 useEffect(() => {
   setShowLinkImport(false);
   setPeaks([]); setNoveltyPeaks([]); setWaveError(false); setRate(1); setRepeat(false); setLoopStart(null); setLoopEnd(null);
   setDragState(null); lastEmittedSecRef.current = null; setHoveredRegionIdx(null);
   onFingerprintRef.current?.(null);
   onDecodedRef.current?.(null);
   if(!p.file || largeFile) {setDecoding(false);return;}
   let cancelled=false; const context=new AudioContext(); setDecoding(true);
   p.file.arrayBuffer().then(b=>context.decodeAudioData(b)).then(buffer=>{
     if(cancelled)return;
     const data=buffer.getChannelData(0); const count=180; const block=Math.max(1,Math.floor(data.length/count));
     const values=Array.from({length:count},(_,i)=>{let sum=0; for(let j=i*block;j<Math.min((i+1)*block,data.length);j++)sum+=data[j]*data[j];return Math.sqrt(sum/block);});
     const maximum=Math.max(...values,.001);setPeaks(values.map(v=>Math.max(.025,v/maximum)));
     try {
       const fp = extractAcousticFingerprint(buffer);
       setNoveltyPeaks(fp.noveltyPeaks);
       onFingerprintRef.current?.(fp);
       onDecodedRef.current?.(buffer);
     } catch { /* Fingerprint extraction is best-effort. */ }
   }).catch(()=>{if(!cancelled)setWaveError(true);}).finally(()=>{void context.close().catch(()=>{});if(!cancelled)setDecoding(false);});
   return ()=>{cancelled=true;void context.close().catch(()=>{});};
 },[p.file,largeFile]);
 useEffect(()=>{if(p.audioRef.current)p.audioRef.current.playbackRate=rate;},[rate,p.audioUrl]);
 useEffect(()=>{
   const onKey=(e:KeyboardEvent)=>{
     const target=e.target as HTMLElement;
     if(!p.audioUrl || document.querySelector('[role="dialog"], dialog[open]') || target.closest('input,textarea,select,button,a,[contenteditable="true"]'))return;
     if(e.code==='KeyM' && !e.repeat){e.preventDefault();p.onMark(p.audioRef.current?.currentTime ?? p.currentTime);}
     if(e.code==='Space'){e.preventDefault();p.onToggle();}
     if(e.code==='ArrowLeft'){e.preventDefault();p.onSeek(p.currentTime-5);}
     if(e.code==='ArrowRight'){e.preventDefault();p.onSeek(p.currentTime+5);}
     if(e.code==='KeyJ' && p.onPrevSegment){e.preventDefault();p.onPrevSegment();}
     if(e.code==='KeyK' && p.onNextSegment){e.preventDefault();p.onNextSegment();}
     if(e.code==='KeyL' && !e.repeat && p.activeSegment){
       const { start } = p.activeSegment;
       const end = p.activeSegment.end ?? p.duration;
       if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return;
       e.preventDefault();
       if (looped && loopStart === start && loopEnd === end) {
         setLoopStart(null);
         setLoopEnd(null);
         p.onRegionLoop?.(null);
       } else {
         setLoopStart(start);
         setLoopEnd(end);
         const time = p.audioRef.current?.currentTime ?? p.currentTime;
         if (time < start || time >= end) p.onSeek(start);
       }
     }
   };
   window.addEventListener('keydown',onKey);return ()=>window.removeEventListener('keydown',onKey);
 },[p.audioUrl,p.currentTime,p.onToggle,p.onSeek,p.onMark,p.onPrevSegment,p.onNextSegment,p.activeSegment,p.duration,p.audioRef,p.onRegionLoop,looped,loopStart,loopEnd]);
 function mute(){if(p.volume>0){lastVolume.current=p.volume;p.onVolume(0);}else p.onVolume(lastVolume.current);}
 function update(){
   if(looped && p.audioRef.current && p.audioRef.current.currentTime>=loopEnd){p.audioRef.current.currentTime=loopStart;}
   p.onTimeUpdate();
 }
 return <>
 <section className={`track-panel ${dragging?'is-dragging':''}`} aria-label="Audio player" onDragOver={e=>{e.preventDefault();setDragging(true);}} onDragLeave={e=>{if(!e.currentTarget.contains(e.relatedTarget as Node))setDragging(false);}} onDrop={e=>{e.preventDefault();setDragging(false);if(!p.busy && e.dataTransfer.files[0])p.onFile(e.dataTransfer.files[0]);}}>
   <input ref={picker} type="file" accept="audio/*" hidden aria-label="Upload audio file" onChange={e=>{if(!p.busy && e.target.files?.[0])p.onFile(e.target.files[0]);e.target.value='';}}/>
   <div className="track-heading">
     <div className={`track-art ${p.isPlaying ? 'playing' : ''}`}><AudioLines size={23} aria-hidden="true" /></div>
     <div className="track-title">
       <h2 title={p.file?.name}>{p.file ? p.file.name.replace(/\.[^.]+$/, '') : 'Add a track'}</h2>
       {p.file && <p className="muted small">{formatTime(p.duration)} <span>·</span> {(p.file.size / 1048576).toFixed(1)} MB <span>·</span> {p.file.name.split('.').pop()?.toUpperCase()}</p>}
     </div>
     {p.file && <div className="track-replace-actions">
     <Button disabled={p.busy} onClick={() => picker.current?.click()}><Upload /> Replace audio</Button>
     {p.linkImport && <Button aria-expanded={showLinkImport} aria-controls="track-link-panel" disabled={p.busy} onClick={() => setShowLinkImport(open => !open)}><Link2 /> Import from Spotify</Button>}
     </div>}
   </div>
   {p.file ? <>
   <div ref={waveformRef} className={`waveform-wrap ${hasSegments ? 'waveform-wrap--segmented' : ''} ${dragState ? 'is-adjusting-boundary' : ''}`} onPointerMove={e=>{const r=e.currentTarget.getBoundingClientRect();setHoverTime(Math.max(0,Math.min(1,(e.clientX-r.left)/r.width))*p.duration);}} onPointerLeave={()=>{setHoverTime(null);setHoveredRegionIdx(null);}}>
    {hasSegments && (
      <div className="wave-region-strip" role="group" aria-label="Click any region band to loop it">
        {p.segments.map((seg, idx) => {
          const startSec = effectiveStartSec(idx);
          const endSec = idx + 1 < p.segments.length ? effectiveStartSec(idx + 1) : p.duration;
          const leftPct = (startSec / p.duration) * 100;
          const widthPct = Math.max(0.5, ((endSec - startSec) / p.duration) * 100);
          const isLoopedRegion =
            looped &&
            Math.abs((loopStart ?? -1) - startSec) < 0.6 &&
            Math.abs((loopEnd ?? -1) - endSec) < 0.6;
          const label = seg.type || seg.sectionType || `Seg ${idx + 1}`;
          return (
            <button
              key={`band-${idx}`}
              type="button"
              className={`wave-region-band ${isLoopedRegion ? 'is-looped' : ''} ${hoveredRegionIdx === idx ? 'is-hovered' : ''}`}
              style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
              title={`${label} (${formatTime(startSec)} – ${formatTime(endSec)}) · Click to ${isLoopedRegion ? 'stop loop' : 'loop region'}`}
              aria-pressed={isLoopedRegion}
              onMouseEnter={() => setHoveredRegionIdx(idx)}
              onMouseLeave={() => setHoveredRegionIdx(prev => (prev === idx ? null : prev))}
              onClick={e => {
                e.stopPropagation();
                toggleRegionLoop(idx, startSec, endSec);
              }}
            >
              <span>{label}</span>
            </button>
          );
        })}
      </div>
    )}
    <svg viewBox="0 0 1080 100" preserveAspectRatio="none" aria-hidden="true" className="waveform-svg">
      <defs>
        <linearGradient id="aces-wave-played" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#85B6FF" />
          <stop offset="50%" stopColor="#3B82F6" />
          <stop offset="100%" stopColor="#1D5EFF" />
        </linearGradient>
      </defs>
      {p.duration > 0 && p.segments.map((_, idx) => {
        const startSec = effectiveStartSec(idx);
        const endSec = idx + 1 < p.segments.length ? effectiveStartSec(idx + 1) : p.duration;
        const x = (startSec / p.duration) * 1080;
        const w = Math.max(0, ((endSec - startSec) / p.duration) * 1080);
        const isLoopedRegion =
          looped &&
          Math.abs((loopStart ?? -1) - startSec) < 0.6 &&
          Math.abs((loopEnd ?? -1) - endSec) < 0.6;
        const isDraggingDivider = dragState?.index === idx;
        return (
          <g key={`seg-overlay-${idx}`}>
            <rect
              x={x}
              y="0"
              width={w}
              height="100"
              fill={
                isLoopedRegion
                  ? 'rgba(59, 130, 246, 0.22)'
                  : hoveredRegionIdx === idx
                    ? 'rgba(96, 165, 250, 0.14)'
                    : idx % 2 === 0
                      ? 'rgba(59, 130, 246, 0.08)'
                      : 'rgba(148, 175, 225, 0.03)'
              }
            />
            {idx > 0 && (
              <line
                x1={x}
                x2={x}
                y1="0"
                y2="100"
                stroke={isDraggingDivider ? '#FBBF24' : 'rgba(126, 178, 255, 0.45)'}
                strokeWidth={isDraggingDivider ? '2.5' : '1.5'}
              />
            )}
          </g>
        );
      })}
      {peaks.map((v,i)=><rect key={i} x={i*6} y={50-v*44} width="3.5" height={Math.max(2,v*88)} rx="1.75" fill={i/peaks.length<=progress/100?'url(#aces-wave-played)':'#253249'}/>)}
      {p.duration > 0 && noveltyPeaks.map(sec => <line key={sec} className="novelty-tick" x1={(sec / p.duration) * 1080} x2={(sec / p.duration) * 1080} y1="0" y2="12" stroke="#F59E0B" strokeOpacity="0.6" strokeWidth="2" />)}
    </svg>
    {peaks.length===0&&<span className="wave-status">{largeFile?'Waveform preview skipped for large file — playback and seeking remain active.':decoding?'Reading waveform…':waveError?'Waveform unavailable. Playback and seeking still work.':''}</span>}
    {loopStart!==null&&p.duration>0&&<div className="loop-area" style={{left:`${loopStart/p.duration*100}%`,width:`${((loopEnd??p.duration)-loopStart)/p.duration*100}%`}}/>}
    {!p.busy && !p.guided && p.onSegmentBoundaryChange && hasSegments && p.segments.slice(1).map((_, offsetIdx) => {
      const idx = offsetIdx + 1;
      const startSec = effectiveStartSec(idx);
      const minSec = Math.round(parseStartSec(p.segments[idx - 1].startTime)) + 1;
      const maxRaw =
        idx + 1 < p.segments.length
          ? Math.round(parseStartSec(p.segments[idx + 1].startTime)) - 1
          : Math.max(minSec, Math.floor(p.duration) - 1);
      const maxSec = Math.max(minSec, maxRaw);
      const isDraggingThis = dragState?.index === idx;
      const leftPct = (startSec / p.duration) * 100;
      return (
        <div
          key={`divider-${idx}`}
          role="slider"
          tabIndex={0}
          aria-label={`Drag to adjust Segment ${idx + 1} start boundary (${formatTime(startSec)})`}
          aria-valuemin={minSec}
          aria-valuemax={maxSec}
          aria-valuenow={Math.round(startSec)}
          aria-valuetext={formatTime(startSec)}
          className={`wave-divider-handle ${isDraggingThis ? 'is-dragging' : ''}`}
          style={{ left: `${leftPct}%` }}
          title="Drag to shift section boundary (hold Shift to disable novelty snap)"
          onPointerDown={e => {
            e.stopPropagation();
            e.preventDefault();
            e.currentTarget.setPointerCapture(e.pointerId);
            const initSec = Math.max(minSec, Math.min(maxSec, Math.round(parseStartSec(p.segments[idx].startTime))));
            lastEmittedSecRef.current = initSec;
            setDragState({ index: idx, seconds: initSec, snapped: false });
          }}
          onPointerMove={e => {
            if (!dragState || dragState.index !== idx) return;
            e.stopPropagation();
            const next = computeDragSeconds(e.clientX, minSec, maxSec, !e.shiftKey);
            setDragState({ index: idx, seconds: next.seconds, snapped: next.snapped });
            if (next.seconds !== lastEmittedSecRef.current) {
              lastEmittedSecRef.current = next.seconds;
              p.onSegmentBoundaryChange?.(idx, next.seconds, false);
            }
          }}
          onPointerUp={e => {
            if (!dragState || dragState.index !== idx) return;
            e.stopPropagation();
            if (e.currentTarget.hasPointerCapture(e.pointerId)) {
              e.currentTarget.releasePointerCapture(e.pointerId);
            }
            const final = computeDragSeconds(e.clientX, minSec, maxSec, !e.shiftKey);
            setDragState(null);
            lastEmittedSecRef.current = null;
            p.onSegmentBoundaryChange?.(idx, final.seconds, true);
          }}
          onPointerCancel={e => {
            if (!dragState || dragState.index !== idx) return;
            if (e.currentTarget.hasPointerCapture(e.pointerId)) {
              e.currentTarget.releasePointerCapture(e.pointerId);
            }
            const finalSec = dragState.seconds;
            setDragState(null);
            lastEmittedSecRef.current = null;
            p.onSegmentBoundaryChange?.(idx, finalSec, true);
          }}
          onKeyDown={e => {
            if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
            e.preventDefault();
            e.stopPropagation();
            const delta = (e.key === 'ArrowRight' ? 1 : -1) * (e.shiftKey ? 5 : 1);
            const cur = Math.round(parseStartSec(p.segments[idx].startTime));
            const nextSec = Math.max(minSec, Math.min(maxSec, cur + delta));
            if (nextSec !== cur) p.onSegmentBoundaryChange?.(idx, nextSec, true);
          }}
        >
          <span className="wave-divider-grip" aria-hidden="true" />
          {isDraggingThis && (
            <span className="wave-divider-pill">
              {formatTime(dragState.seconds)}{dragState.snapped ? ' · snap' : ''}
            </span>
          )}
        </div>
      );
    })}
    {p.duration>0&&p.markers.map((time,i)=><div key={time} className="split-marker" style={{left:`${time/p.duration*100}%`}} aria-hidden="true"><span>{i+1}</span></div>)}
    <div className="playhead" style={{left:`${progress}%`}}/>
    {hoverTime!==null&&!dragState&&<span className="wave-tooltip" style={{left:`${Math.min(93,Math.max(7,hoverTime/(p.duration||1)*100))}%`}}>{formatTime(hoverTime)}</span>}
    <input className={`wave-seek ${hasSegments ? 'wave-seek--below-bands' : ''}`} type="range" aria-label="Seek audio waveform" aria-valuetext={formatTime(p.currentTime)} min={0} max={p.duration||1} step={.01} value={p.currentTime} disabled={!p.duration} onChange={e=>p.onSeek(Number(e.target.value))}/>
   </div>
   <div className="wave-times"><span>0:00</span><span>{formatTime(p.duration/4)}</span><span>{formatTime(p.duration/2)}</span><span>{formatTime(p.duration*3/4)}</span><span>{formatTime(p.duration)}</span></div>
   <div className="track-tools-row">
     <details className="listening-tools">
       <summary>Listening tools <ChevronDown aria-hidden="true" /></summary>
       {p.fingerprint && (
         <div className="dsp-telemetry-strip" aria-label="Measured acoustic profile">
           {p.fingerprint.estimatedBpm.bpm !== null && (
             <span className="dsp-chip" title={`Estimated tempo (${p.fingerprint.estimatedBpm.confidence} confidence)`}>
               <strong>{p.fingerprint.estimatedBpm.bpm} BPM</strong>
               <small>{p.fingerprint.estimatedBpm.confidence}</small>
             </span>
           )}
           <span className="dsp-chip" title={`Stereo correlation ${p.fingerprint.stereo.correlation}`}>
             <strong>{p.fingerprint.stereo.widthLabel}</strong>
             <small>stereo · r={p.fingerprint.stereo.correlation}</small>
           </span>
           <span
             className="dsp-chip"
             title={`Sub ${Math.round(p.fingerprint.spectrum.sub * 100)}% · Bass ${Math.round(p.fingerprint.spectrum.bass * 100)}% · Mid ${Math.round(p.fingerprint.spectrum.mid * 100)}% · High ${Math.round(p.fingerprint.spectrum.high * 100)}%`}
           >
             <span className="dsp-spectrum" aria-hidden="true">
               {[
                 p.fingerprint.spectrum.sub,
                 p.fingerprint.spectrum.bass,
                 p.fingerprint.spectrum.mid,
                 p.fingerprint.spectrum.high,
               ].map((ratio, idx) => (
                 <span
                   key={idx}
                   className="dsp-spectrum-bar"
                   style={{ height: `${Math.max(22, Math.min(100, Math.round(ratio * 220)))}%` }}
                 />
               ))}
             </span>
             <strong>{p.fingerprint.spectrum.brightnessLabel}</strong>
           </span>
           <span className="dsp-chip" title={`Noise floor ${p.fingerprint.fidelity.noiseFloorDb} dB`}>
             <strong>{p.fingerprint.fidelity.dynamicRangeDb} dB</strong>
             <small>DR</small>
           </span>
           <span className="dsp-chip">
             <strong>{p.fingerprint.ending.type}</strong>
             <small>ending</small>
           </span>
         </div>
       )}
       {!p.guided && <div className="marker-controls" aria-label="Segment split markers">
        <div className="marker-actions"><Button disabled={!p.duration} onClick={()=>p.onMark(p.audioRef.current?.currentTime ?? p.currentTime)}>Mark split · {formatTime(p.currentTime)}</Button><Button disabled={!p.markers.length || p.busy} onClick={p.onUseMarkers}>{p.markersActionLabel || "Use in specific timestamps"}</Button><Button variant="text" disabled={!p.markers.length} onClick={p.onClearMarkers}>Clear markers</Button></div>
        <p className="muted small">Seek on the waveform, then mark a split, or press M while listening. Times use whole seconds. 0:00 is included when adding to the form.</p>
        <div className="marker-list" aria-label="Marked split times">{p.markers.map(time=><span className="marker-chip" key={time}><Button variant="text" onClick={()=>p.onSeek(time)} aria-label={`Seek to split ${formatTime(time)}`}>{formatTime(time)}</Button><Button variant="text" onClick={()=>p.onRemoveMarker(time)} aria-label={`Remove split ${formatTime(time)}`}><X size={14}/></Button></span>)}</div>
        <span role="status" className="sr-only">{p.markers.length} split markers</span>
       </div>
       }
       {p.segments.length>0&&<div className="segment-chips" aria-label="Jump to segment">{p.segments.map((s,i)=><button key={i} onClick={()=>{const parts=s.startTime.replace(/[\[\]]/g,'').split(':').map(Number);p.onSeek(parts[0]*60+parts[1]);}}>{s.startTime} <span>{s.type||s.sectionType||`Segment ${i+1}`}</span></button>)}</div>}
       <div className="loop-controls"><span className="muted small">Loop selection</span><Button aria-pressed={loopStart!==null} disabled={!p.duration} onClick={()=>{setLoopStart(p.currentTime);setLoopEnd(null);p.onSeek(p.currentTime);}}>A {loopStart!==null?formatTime(loopStart):'Start'}</Button><Button aria-pressed={loopEnd!==null} disabled={loopStart===null || p.currentTime<=loopStart+.1} onClick={()=>setLoopEnd(p.currentTime)}>B {loopEnd!==null?formatTime(loopEnd):'End'}</Button>{loopStart!==null&&<Button variant="text" aria-label="Clear loop selection" onClick={()=>{setLoopStart(null);setLoopEnd(null);p.onRegionLoop?.(null);}}><X/></Button>}<span className="loop-state">{looped?'Loop active':''}</span></div>
       <div className="player-shortcuts" aria-label="Keyboard shortcuts">
         <span><kbd>Space</kbd> Play</span>
         <span><kbd>←</kbd><kbd>→</kbd> ±5s</span>
         <span><kbd>M</kbd> Mark split</span>
         {p.segments.length > 0 && <span><kbd>J</kbd><kbd>K</kbd> Prev/Next</span>}
         {p.segments.length > 0 && <span><kbd>L</kbd> Loop section</span>}
         {hasSegments && <span>Drag dividers · Click band to loop</span>}
         <span><kbd>⌘K</kbd> Commands</span>
       </div>
     </details>
     <Button disabled={p.busy} variant="text" aria-label="Remove track" onClick={p.onReset}><X aria-hidden="true" /> Remove</Button>
   </div>
   </> : <div className="track-source-options" role="group" aria-label="Ways to add a track">
     <Button className="track-source-option track-source-option--upload" disabled={p.busy} onClick={() => picker.current?.click()}>
       <span className="track-source-icon"><Upload aria-hidden="true" /></span>
       <strong>Upload audio</strong>
       <span className="track-source-detail">Choose a file or drag it here</span>
     </Button>
     {p.linkImport && <Button className="track-source-option" aria-expanded={showLinkImport} aria-controls="track-link-panel" disabled={p.busy} onClick={() => setShowLinkImport(open => !open)}>
       <span className="track-source-icon"><Link2 aria-hidden="true" /></span>
       <strong>Import from Spotify</strong>
       <span className="track-source-detail">Paste a Spotify track link</span>
     </Button>}
   </div>}
   {p.linkImport && <div ref={linkPanel} id="track-link-panel" className="track-link-import" hidden={!showLinkImport}>{p.linkImport}</div>}
   {p.importStatus}
 </section>
 {p.file && <footer className="player-dock player-dock--floating" aria-label="Playback controls">
  <div className="dock-track"><span className="dock-art"><AudioLines aria-hidden="true" /></span><div><strong title={p.file.name}>{p.file.name}</strong><span>{p.isPlaying ? 'Playing' : 'Paused'}</span></div></div>
  <div className="dock-center"><div className="transport"><Button variant="text" disabled={!p.audioUrl} aria-label={`Skip back ${skipSeconds} seconds`} title={`Back ${skipSeconds} seconds`} onClick={()=>p.onSeek(p.currentTime-skipSeconds)}><RotateCcw/><span className="skip-label">{skipSeconds}</span></Button><Button className="play-button" variant="primary" disabled={!p.audioUrl} aria-label={p.isPlaying?'Pause audio':'Play audio'} onClick={p.onToggle}>{p.isPlaying?<Pause fill="currentColor"/>:<Play fill="currentColor"/>}</Button><Button variant="text" disabled={!p.audioUrl} aria-label={`Skip forward ${skipSeconds} seconds`} title={`Forward ${skipSeconds} seconds`} onClick={()=>p.onSeek(p.currentTime+skipSeconds)}><RotateCw/><span className="skip-label">{skipSeconds}</span></Button><Button className={repeat?'is-active':''} variant="text" aria-label="Repeat track" title="Repeat track" aria-pressed={repeat} disabled={!p.audioUrl} onClick={()=>setRepeat(!repeat)}><Repeat2/></Button></div><div className="dock-progress"><time>{formatTime(p.currentTime)}</time><input type="range" aria-label="Playback position" min={0} max={p.duration||1} step={.01} value={p.currentTime} disabled={!p.duration} onChange={e=>p.onSeek(Number(e.target.value))} style={{'--progress':`${progress}%`} as React.CSSProperties}/><time>{formatTime(p.duration)}</time></div></div>
  <div className="dock-tools"><label className="speed-control"><span className="sr-only">Playback speed</span><select aria-label="Playback speed" value={rate} disabled={!p.audioUrl} onChange={e=>setRate(Number(e.target.value))}>{[.5,.75,1,1.25,1.5,2].map(v=><option key={v} value={v}>{v}×</option>)}</select></label><Button variant="text" onClick={mute} aria-label={p.volume===0?'Unmute':'Mute'}>{p.volume===0?<VolumeX/>:<Volume2/>}</Button><input type="range" aria-label="Volume" min={0} max={1} step={.01} value={p.volume} onChange={e=>p.onVolume(Number(e.target.value))} style={{'--progress':`${p.volume*100}%`} as React.CSSProperties}/></div>
 </footer>}
 {p.audioUrl&&<audio ref={p.audioRef} src={p.audioUrl} loop={repeat&&!looped} onTimeUpdate={update} onLoadedMetadata={p.onLoadedMetadata} onPlay={()=>p.onPlaying(true)} onPause={()=>p.onPlaying(false)} onRateChange={event=>setRate(event.currentTarget.playbackRate)} onEnded={()=>p.onPlaying(false)} onError={()=>p.onError('This audio format could not be played. Try an MP3 or WAV file.')} />}
 </>;
}
