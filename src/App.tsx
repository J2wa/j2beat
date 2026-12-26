import { BatchExportButton, BatchExportDialog, ExportManagement, type OpenOptions } from './components/BatchExport';
import { RunHistory } from './components/RunHistory';
import { AdminMusicCache, CacheInformation } from './components/MusicCachePanel';
import type { CacheReport } from '../shared/musicCache';
import { vocalInstrumentTags } from '../shared/vocalParts';
import { AdminPaidModelControl } from './components/AdminPaidModelControl';
import { AdminGeminiKeyControl } from './components/AdminGeminiKeyControl';
import { SwarmEvolutionPanel } from './components/SwarmEvolutionPanel';
import { DiffRevisionViewer, type RevisionSnapshot } from './components/DiffRevisionViewer';
import { SegmentInstrumentPicker } from './components/SegmentInstrumentPicker';
import { CommandPalette, type PaletteCommand } from './components/CommandPalette';
import type { PaidModelPolicyStatus } from './services/paidGemini';
import { parseAnnotation, serializeAnnotation, isSectionUnsure, type AnnotationSection, type GlobalMetadata } from "./utils/annotationForm";
import { ensureFinalOutro } from '../shared/annotationParser';
import { ManualMode } from './components/ManualMode';
import { AnnotationGuidelines } from './components/AnnotationGuidelines';
import { importedAudioExpiresAt } from "../shared/importExpiry";
import { attachResearch, splitResearch, researchAsMarkdown, type ResearchReport } from "../shared/research";
import { availableStudioModes, DEFAULT_SWARM_MODE, GEMINI_NEON_MODEL, SWARM_MODE_OPTIONS, normalizeStudioMode, type StudioMode } from '../shared/models';
import { lintAnnotation, type LintIssue } from '../shared/annotationLint';
import type { AcousticFingerprint, LibraryRunSummary, SwarmRunMeta } from '../shared/swarmTypes';
import { applyAllSafeLintFixes, applySingleLintFix, describeLintFix } from './utils/lintAutoFix';
import { buildAnnotationComparison, rollbackGlobalFieldFromBaseline, rollbackSegmentFromBaseline } from './utils/wordDiff';
import { appendTechniqueToDescription } from './utils/instrumentSearch';
import { applyScopedRevision, SCOPED_REVISIONS, type RevisionScope } from './utils/scopedRevision';
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, useRef, useEffect, useMemo, useCallback, memo, type KeyboardEvent as ReactKeyboardEvent } from "react";
import {
  FileAudio,
  ListMusic,
  PencilLine,
  Settings,
  Play,
  Pause,
  Activity,
  CheckCircle2,
  AlertCircle,
  AlertTriangle,
  Copy,
  Download,
  ChevronRight,
  ChevronDown,
  RotateCcw,
  Scissors,
  Sparkles,
  Award,
  Database,
  Search,
  GitCompare,
  Wrench,
  X,
} from "lucide-react";
import { motion, AnimatePresence } from "motion/react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";
import { annotateAudioSwarm, AnnotationGenerationError, reviseMusic } from "./services/geminiService";
import { ANNOTATION_PENDING, type PendingAnnotation } from '../shared/annotationDraft';
import {
  fetchPendingAnnotation,
  fetchTeamLibrary,
  finalizeRun,
  logRevision,
  refineSegmentAudio,
  StorageFetchError,
  toggleGoldStatus,
  type FinalizeRunResult,
} from "./services/swarmService";
import { createAdaptivePoller, isStorageFailure } from "./utils/adaptivePolling";
import { sliceAudioBufferToWavBase64 } from "./utils/audioSlice";


import { Button, Input, Header, SectionContainer } from "./components/BrandSystem";
import { automaticallyHumanize, requestMusicWording } from "./services/humanizerService";
import { musicProseFields } from "../shared/musicHumanizer";
import { DescriptionRevision } from "./components/DescriptionRevision";
import { MusicHumanizer } from "./components/MusicHumanizer";
import { GuidanceDialog } from "./components/GuidanceDialog";
import { FinalizeAnnotationDialog } from "./components/FinalizeAnnotationDialog";
import { MusicPlayer, formatTime } from "./components/MusicPlayer";
import { AcesDistortionLoader } from "./components/AcesDistortionLoader";

const ANALYSIS_STAGES = ['Upload', 'Listen', 'Research', 'Write', 'Review', 'Humanize'];

const RESULT_TABS = [
  { id: 'timeline', label: 'Timeline' },
  { id: 'matrix', label: 'Global Matrix' },
  { id: 'diff', label: 'Diff' },
  { id: 'refine', label: 'Refine & Polish' },
  { id: 'sources', label: 'Sources' },
  { id: 'raw', label: 'Raw' },
] as const;
type ResultTab = typeof RESULT_TABS[number]['id'];
type ArchiveItem = {
  id: string;
  name: string;
  text: string;
  date: string;
  runId?: string | null;
  draftId?: string | null;
  finalized?: boolean;
  audioPath?: string;
  expiresAt?: number;
  sourceUrl?: string;
  duration?: number;
};

function stageIndexForMessage(stage: string): number {
  if (/Humanizing/i.test(stage)) return 5;
  if (/Reviewing/i.test(stage)) return 4;
  if (/Orchestrating|Writing|Repairing|Retrieving/i.test(stage)) return 3;
  if (/Searching/i.test(stage)) return 2;
  if (/Listening|Analyzing|Retrying|Preparing AI|Rechecking/i.test(stage)) return 1;
  return 0;
}

function estimateRunCostRange(mode: StudioMode, durationSec: number): string {
  const costs = { a1: [0.012, 0.029], a2: [0.008, 0.022], b1: [0.015, 0.038] };
  const mins = durationSec > 0 ? Math.max(1, durationSec / 60) : 3;
  const scale = Math.max(0.75, Math.min(1.9, mins / 3));
  const [low, high] = costs[mode].map(cost => (cost * scale).toFixed(3));
  return `~$${low}–$${high}`;
}

/** Utility for Tailwind class merging */
function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

const CopyBadge = memo(({
  text,
  label,
  className,
  onCopyError,
}: {
  text: string;
  label: string;
  className?: string;
  onCopyError: (message: string) => void;
}) => {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  const handleCopy = async (e: React.MouseEvent) => {
    e.stopPropagation();
    try { await navigator.clipboard.writeText(text); } catch { onCopyError("Copy failed. Select and copy the annotation manually."); return; }
    setCopied(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 2000);
  };

  return (
    <Button
      onClick={handleCopy}
      aria-label={label.toLowerCase().startsWith("copy ") ? label : `Copy ${label.toLowerCase()}`}
      title={copied ? "Copied" : label.toLowerCase().startsWith("copy ") ? label : `Copy ${label.toLowerCase()}`}
      className={cn(
        "copy-button",
        copied
          ? "bg-green-500/20 text-green-500 border border-green-500/30"
          : "bg-bg-card text-dim border border-border-dim hover:border-accent/40 hover:text-accent",
        className,
      )}
    >
      {copied ? (
        <CheckCircle2 className="w-2 h-2" />
      ) : (
        <Copy className="w-2 h-2" />
      )}
      {copied ? "Copied" : label}
    </Button>
  );
});

const AnnotationMarkdown = memo(({ text }: { text: string }) => (
  <ReactMarkdown remarkPlugins={[remarkGfm]}>{text}</ReactMarkdown>
));

function ResearchContext({ research }: { research?: ResearchReport }) {
  if (!research) return <aside className="research-panel"><h3>Google Search context</h3><p className="small muted">This saved annotation has no research record. Analyze the track again to add sources.</p></aside>;
  const status = research.status === 'grounded' ? (research.fromCache ? 'Verified sources reused' : 'Sources found') : research.status === 'unverified' ? 'Needs verification' : 'Search unavailable';
  return <aside className="research-panel" aria-label="Google Search research">
    <div className="section-heading"><div><span className="section-eyebrow">Supporting evidence</span><h3>Google Search context</h3></div><span className={`research-status research-status--${research.status}`}>{status}</span></div>
    <p className="research-message">{research.message}</p>
    {research.summary && <details className="research-findings"><summary>Read research findings</summary><div className="markdown-body research-summary"><AnnotationMarkdown text={research.summary} /></div></details>}
    {research.sources.length > 0 && <ol className="research-sources">{research.sources.map(source => <li key={`${source.id}-${source.url}`}><a href={source.url} target="_blank" rel="noopener noreferrer"><span className="source-number">{source.id}</span><span>{source.title}</span><ChevronRight size={16} aria-hidden="true"/></a></li>)}</ol>}
    {research.queries.length > 0 && <details className="research-queries"><summary>Search queries</summary><ul>{research.queries.map((query, i) => <li key={i}>{query}</li>)}</ul></details>}
    {research.searchEntryPoint && <iframe title="Google Search suggestions" className="google-search-suggestions" sandbox="allow-popups allow-popups-to-escape-sandbox" referrerPolicy="no-referrer" srcDoc={`<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src https:; base-uri 'none'; form-action 'none'"><base target="_blank"><style>body{margin:0;padding:4px;background:transparent;color:#dce6f7;font:14px system-ui}a{color:#8ab0ff}</style></head><body>${research.searchEntryPoint}</body></html>`}/>}
    <p className="field-hint">Sources support the generated song context. Review manual edits against those sources and verify recording-specific details by listening.</p>
  </aside>;
}

const IMPORTED_TRACK_NOTE = "Audio imported. Analyze this track to generate its annotation.";

export default function App({ userRole = 'user' }: { userRole?: 'admin' | 'user' }) {
  const [manualMode,setManualMode]=useState(false);
  const [manualMarks,setManualMarks]=useState<{id:number;times:number[]}>({id:0,times:[]});
  const [sessionRole, setSessionRole] = useState<'admin' | 'user'>(userRole);
  useEffect(() => { setSessionRole(userRole); }, [userRole]);
  const isAdmin = sessionRole === 'admin';
  const [paidModelStatus, setPaidModelStatus] = useState<PaidModelPolicyStatus | null>(null);
  const studioNeonAvailable = paidModelStatus?.serverNeonAvailable === true;
  const [preferredSwarmMode, setPreferredSwarmMode] = useState<StudioMode | undefined>(() => {
    try { return normalizeStudioMode(localStorage.getItem('aces_music_swarm_mode')); }
    catch { return undefined; }
  });
  const disabledModes = paidModelStatus?.disabledModes ?? [];
  const availableModes = availableStudioModes(disabledModes, studioNeonAvailable);
  const defaultMode = normalizeStudioMode(paidModelStatus?.swarmMode) ?? DEFAULT_SWARM_MODE;
  const activeMode = availableModes.find(mode => mode.id === preferredSwarmMode)
    ?? availableModes.find(mode => mode.id === defaultMode)
    ?? availableModes[0];
  const writingModel = activeMode?.writer ?? SWARM_MODE_OPTIONS[0].writer;
  const selectSwarmMode = useCallback((mode: StudioMode) => {
    setPreferredSwarmMode(mode);
    try { localStorage.setItem('aces_music_swarm_mode', mode); } catch {}
  }, []);
  const [view, setView] = useState<'workspace' | 'guidelines' | 'archive'>('workspace');
  const [archive, setArchive] = useState<ArchiveItem[]>(() => {
    try { return JSON.parse(localStorage.getItem('aces_music_archive_v1') || '[]'); } catch { return []; }
  });
  useEffect(() => {
    const expiration = (item: typeof archive[number]) =>
      item.expiresAt ?? importedAudioExpiresAt(item.date);
    const discardExpired = () => {
      const now = Date.now();
      const active = archive.flatMap(item => {
        if (!item.audioPath || !(expiration(item) <= now)) return [item];
        return item.text === IMPORTED_TRACK_NOTE ? [] : [{ ...item, audioPath: undefined }];
      });
      if (active.length !== archive.length || active.some((item, index) => item !== archive[index])) {
        setArchive(active);
        try { localStorage.setItem('aces_music_archive_v1', JSON.stringify(active)); } catch {}
      }
    };
    const nextExpiry = Math.min(...archive.filter(item => item.audioPath).map(expiration));
    if (!Number.isFinite(nextExpiry)) return;
    const timer = window.setTimeout(discardExpired, Math.min(2_147_483_647, Math.max(0, nextExpiry - Date.now())));
    return () => window.clearTimeout(timer);
  }, [archive]);
  const [serviceReady, setServiceReady] = useState<boolean | null>(null);
  const [supabaseEnabled, setSupabaseEnabled] = useState(false);
  const [teamLibrary, setTeamLibrary] = useState<LibraryRunSummary[]>([]);
  const [libraryFilter, setLibraryFilter] = useState<'all' | 'gold'>('all');
  const [batchExport, setBatchExport] = useState<OpenOptions | null>(null);
  const [storageNotice, setStorageNotice] = useState<{
    unavailable: boolean;
    code?: string;
    message?: string;
    retryAt?: number;
    recoveryRequired?: boolean;
  } | null>(null);
  const signedOutRef = useRef(false);
  const statusPollerRef = useRef<ReturnType<typeof createAdaptivePoller> | null>(null);
  const loadStatus = useCallback(() => {
    void statusPollerRef.current?.trigger('mutation');
  }, []);
  useEffect(() => {
    signedOutRef.current = false;
    const poller = createAdaptivePoller({
      baseIntervalMs: 300_000,
      minIntervalMs: 60_000,
      initialBackoffMs: 30_000,
      maxBackoffMs: 900_000,
      isEnabled: () => !signedOutRef.current,
      onUnauthorized: () => {
        signedOutRef.current = true;
      },
      fetcher: async (signal) => {
        const r = await fetch('/api/status', { signal });
        if (r.status === 401) return { unauthorized: true };
        const data = await r.json().catch(() => ({}));
        if (!r.ok) {
          if (isStorageFailure(r.status, data)) {
            const retryHeader = Number(r.headers?.get?.('Retry-After'));
            const backoffSeconds = Number.isFinite(data.retryAfterSeconds)
              ? Number(data.retryAfterSeconds)
              : Number.isFinite(retryHeader) && retryHeader > 0
                ? retryHeader
                : undefined;
            const code = typeof data.code === 'string' ? data.code : undefined;
            setStorageNotice({
              unavailable: true,
              code,
              message: typeof data.error === 'string'
                ? data.error
                : 'Cloud storage is temporarily unavailable. Local audio playback and saved annotations remain available.',
              retryAt: backoffSeconds ? Date.now() + backoffSeconds * 1000 : undefined,
              recoveryRequired: data.recoveryRequired === true || code === 'STATE_RECOVERY_REQUIRED',
            });
            return { storageUnavailable: true, backoffSeconds };
          }
          setServiceReady(false);
          return { transientError: true };
        }
        setServiceReady(Boolean(data.ready));
        setSupabaseEnabled(Boolean(data.supabaseConfigured));
        if (data.role === 'admin' || data.role === 'user') setSessionRole(data.role);
        if (data.paidModel && typeof data.paidModel.serverNeonAvailable === 'boolean') {
          const next: PaidModelPolicyStatus = data.paidModel;
          setPaidModelStatus(previous => (previous?.updatedAt ?? '') > (next.updatedAt ?? '') ? previous : next);
        }
        if (data.storage?.state === 'unavailable') {
          setStorageNotice({
            unavailable: true,
            code: 'STORAGE_UNAVAILABLE',
            message: 'Cloud state storage is not configured. Local playback and saved annotations remain available.',
          });
        } else if (data.storage?.state === 'degraded' && data.storage?.audioBackend === 'unconfigured') {
          setStorageNotice({
            unavailable: true,
            code: 'STORAGE_UNAVAILABLE',
            message: 'Cloud audio uploads are temporarily unavailable until private audio storage is configured. Local playback and completed annotations remain available.',
          });
        } else {
          setStorageNotice(null);
        }
        return 'ok';
      },
      onStateChange: (state) => {
        if (state.nextRetryAt) {
          setStorageNotice(previous => previous?.unavailable ? { ...previous, retryAt: state.nextRetryAt ?? undefined } : previous);
        }
      },
    });
    statusPollerRef.current = poller;
    void poller.trigger('mount');
    const onVisibility = () => poller.handleVisibilityOrOnline('visibility');
    const onOnline = () => poller.handleVisibilityOrOnline('online');
    const onOffline = () => poller.pause();
    const onSignout = () => {
      signedOutRef.current = true;
      poller.pause();
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    window.addEventListener('aces-signout', onSignout);
    return () => {
      statusPollerRef.current = null;
      poller.stop();
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('aces-signout', onSignout);
    };
  }, []);
  useEffect(() => {
    if (view !== 'archive' || !supabaseEnabled) return;
    let active = true;
    void fetchTeamLibrary({ limit: 50, goldOnly: libraryFilter === 'gold' }).then(res => {
      if (active) setTeamLibrary(res.runs);
    });
    return () => { active = false; };
  }, [view, supabaseEnabled, libraryFilter]);
  const importedSource = useRef<{path:string;sourceUrl:string;expiresAt?:number} | null>(null);
  const [spotifyLink,setSpotifyLink]=useState('');
  const [importing,setImporting]=useState(false);
  const [importProgress,setImportProgress]=useState<{stage:string;percent:number|null}>({stage:'Preparing import',percent:null});
  const [rightsConfirmed,setRightsConfirmed]=useState(()=>{try{return sessionStorage.getItem('aces_spotify_rights')==='1';}catch{return false;}});useEffect(()=>{try{if(rightsConfirmed)sessionStorage.setItem('aces_spotify_rights','1');else sessionStorage.removeItem('aces_spotify_rights');}catch{}},[rightsConfirmed]);
  const deletedAudioPaths=useRef(new Set<string>());
  const currentArchiveId = useRef<string | null>(null);
  const currentDraftId = useRef<string | null>(null);
  const saveAnnotation = useCallback((
    text: string, audioFile: File | null, audioDuration: number, existingId?: string | null, runId?: string | null,
    details?: { finalized?: boolean; name?: string; draftId?: string | null; keepCurrent?: boolean },
  ) => {
    const id = existingId || (details?.keepCurrent ? null : currentArchiveId.current) || crypto.randomUUID();
    if (!details?.keepCurrent) currentArchiveId.current = id;
    const previous = archive.find(item => item.id === id);
    const source = details?.keepCurrent ? undefined : importedSource.current;
    const entry: ArchiveItem = {
      id, text, date: new Date().toISOString(), duration: audioDuration,
      name: details?.name || audioFile?.name || previous?.name || 'Untitled annotation',
      runId: runId === undefined ? previous?.runId : runId,
      draftId: details?.draftId ?? (details?.keepCurrent ? previous?.draftId : currentDraftId.current ?? previous?.draftId),
      finalized: details?.finalized ?? (previous?.text === text && previous.finalized === true),
      audioPath: source?.path, expiresAt: source?.expiresAt, sourceUrl: source?.sourceUrl,
    };
    const next = [entry, ...archive.filter(item => item.id !== id && (item.text !== IMPORTED_TRACK_NOTE || !deletedAudioPaths.current.has(item.audioPath || '')))
      .map(item=>deletedAudioPaths.current.has(item.audioPath||'')?{...item,audioPath:undefined}:item)].slice(0, 30);
    try { localStorage.setItem('aces_music_archive_v1', JSON.stringify(next)); setArchive(next); }
    catch { setError('Analysis completed, but this browser could not save the archive. Download your result.'); }
    return id;
  }, [archive]);
  const [file, setFile] = useState<File | null>(null);
  const [acousticFingerprint, setAcousticFingerprint] = useState<AcousticFingerprint | null>(null);
  const decodedAudioRef = useRef<AudioBuffer | null>(null);
  const [currentRunId, setCurrentRunId] = useState<string | null>(null);
  const [initialAiDraft, setInitialAiDraft] = useState<string | null>(null);
  const [revisionHistory, setRevisionHistory] = useState<RevisionSnapshot[]>([]);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [swarmMeta, setSwarmMeta] = useState<SwarmRunMeta | null>(null);
  const [cacheReport, setCacheReport] = useState<CacheReport | null>(null);
  const [forceFresh, setForceFresh] = useState(false);
  const [assignmentScope, setAssignmentScope] = useState('');
  const [resultTab, setResultTab] = useState<ResultTab>('timeline');
  const [quickTagsIdx, setQuickTagsIdx] = useState<number | null>(null);
  const [copiedFull, setCopiedFull] = useState(false);
  const [libraryQuery, setLibraryQuery] = useState('');
  const copyFullTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(copyFullTimer.current), []);
  const [surgicalIndex, setSurgicalIndex] = useState<number | null>(null);
  const [surgicalFeedback, setSurgicalFeedback] = useState("");
  const [isSurgicalBusy, setIsSurgicalBusy] = useState(false);
  const [isFinalizing, setIsFinalizing] = useState(false);
  const [markAsGold, setMarkAsGold] = useState(false);
  const [finalizedResult, setFinalizedResult] = useState<FinalizeRunResult | null>(null);
  const [finalizedText, setFinalizedText] = useState<string | null>(null);
  const [pendingAnnotation, setPendingAnnotation] = useState<PendingAnnotation | null>(null);
  const [finalizePrompt, setFinalizePrompt] = useState(false);
  const [finalizeError, setFinalizeError] = useState<string | null>(null);
  const pendingPollerRef = useRef<ReturnType<typeof createAdaptivePoller> | null>(null);
  const pendingValueRef = useRef<PendingAnnotation | null>(null);
  const rememberPending = useCallback((pending: PendingAnnotation | null) => {
    pendingValueRef.current = pending;
    setPendingAnnotation(pending);
  }, []);
  const refreshPending = useCallback(async () => {
    const poller = pendingPollerRef.current;
    if (!poller) return pendingValueRef.current;
    await poller.trigger('mutation');
    return pendingValueRef.current;
  }, []);
  useEffect(() => {
    const poller = createAdaptivePoller({
      baseIntervalMs: 0,
      minIntervalMs: 30_000,
      initialBackoffMs: 30_000,
      maxBackoffMs: 900_000,
      isEnabled: () => !signedOutRef.current,
      onUnauthorized: () => {
        signedOutRef.current = true;
      },
      fetcher: async (signal) => {
        try {
          const pending = await fetchPendingAnnotation(signal);
          if (signal.aborted) return 'ok';
          pendingValueRef.current = pending;
          setPendingAnnotation(pending);
          return 'ok';
        } catch (error) {
          if (signal.aborted) return { transientError: true };
          if (error instanceof StorageFetchError) {
            if (error.status === 401) return { unauthorized: true };
            if (error.storageUnavailable) {
              setStorageNotice(previous => ({
                unavailable: true,
                code: error.code ?? previous?.code ?? 'STORAGE_UNAVAILABLE',
                message: error.message || previous?.message || 'Cloud storage is temporarily unavailable. Pending drafts are preserved.',
                retryAt: error.retryAfterSeconds ? Date.now() + error.retryAfterSeconds * 1000 : previous?.retryAt,
                recoveryRequired: error.recoveryRequired || previous?.recoveryRequired,
              }));
              return { storageUnavailable: true, backoffSeconds: error.retryAfterSeconds };
            }
          }
          // Never discard an existing pendingAnnotation on a failed fetch.
          return { transientError: true };
        }
      },
    });
    pendingPollerRef.current = poller;
    void poller.trigger('mount');
    const onVisibility = () => poller.handleVisibilityOrOnline('visibility');
    const onOnline = () => poller.handleVisibilityOrOnline('online');
    const onOffline = () => poller.pause();
    const onSignout = () => {
      signedOutRef.current = true;
      poller.pause();
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    window.addEventListener('aces-signout', onSignout);
    return () => {
      pendingPollerRef.current = null;
      poller.stop();
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('aces-signout', onSignout);
    };
  }, []);
  const [splitMarkers, setSplitMarkers] = useState<number[]>([]);
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  useEffect(() => {
    return () => {
      if (audioUrl?.startsWith('blob:')) URL.revokeObjectURL(audioUrl);
    };
  }, [audioUrl]);
  const [isProcessing, setIsProcessing] = useState(false);
  const [isHumanizing, setIsHumanizing] = useState(false);
  const [isEditing, setIsEditing] = useState(false);
  const [editTab, setEditTab] = useState<"form" | "raw">("form");
  const [sections, setSections] = useState<AnnotationSection[]>([]);
  const [activeSegment, setActiveSegment] = useState<{
    start: number;
    end: number | null;
    index: number;
  } | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolume] = useState(1);
  const [isSimplified, setIsSimplified] = useState(false);
  const [isHighAccuracy, setIsHighAccuracy] = useState(false);
  const [guidanceDialog, setGuidanceDialog] = useState<"form" | "confirm" | null>(null);

  const [creativeGuidance, setCreativeGuidance] = useState("");

  const [generalGuidance, setGeneralGuidance] = useState("");
  const [accurateData, setAccurateData] = useState({
    segmentsCount: "",
    timestamps: "",
    instruments: "",
    vocals: "",
  });
  const [result, setResult] = useState<string | null>(null);
  const needsFinalization = Boolean(pendingAnnotation || (result && (result !== finalizedText || isEditing)));
  const [humanizationNotice, setHumanizationNotice] = useState("");
  const proseFields = useMemo(()=>musicProseFields(result || ""),[result]);
  const liveLintReport = useMemo(() => (result ? lintAnnotation(result, duration) : null), [result, duration]);
  const diffComparison = useMemo(
    () => (result && initialAiDraft ? buildAnnotationComparison(initialAiDraft, result) : null),
    [initialAiDraft, result],
  );
  const diffChangeCount = diffComparison?.totalChanges ?? 0;
  const { annotation: annotationText, research, audioQaIncomplete } = useMemo(() => splitResearch(result || ""), [result]);
  const [globalMetadata, setGlobalMetadata] = useState<GlobalMetadata>({});
  const [credits, setCredits] = useState<number>(() => {
    const getLast8AMPHT = () => {
      const now = new Date();
      // 8 AM PHT is exactly 00:00 UTC
      const lastMidnightUTC = new Date(
        Date.UTC(
          now.getUTCFullYear(),
          now.getUTCMonth(),
          now.getUTCDate(),
          0,
          0,
          0,
          0,
        ),
      );
      return lastMidnightUTC.getTime();
    };

    const lastReset = localStorage.getItem("j2_last_reset");
    const currentLast8AM = getLast8AMPHT();

    if (!lastReset || parseInt(lastReset, 10) < currentLast8AM) {
      localStorage.setItem("j2_last_reset", currentLast8AM.toString());
      localStorage.setItem("j2_credits_v3", "1000");
      return 1000;
    }

    const saved = localStorage.getItem("j2_credits_v3");
    if (saved !== null) return parseInt(saved, 10);

    // Check old credits to potentially migrate, or just start at 1000
    const oldSaved =
      localStorage.getItem("j2_credits_v2") ||
      localStorage.getItem("j2_credits");
    const oldAmount = oldSaved !== null ? parseInt(oldSaved, 10) : 1000;
    return oldAmount > 1000 ? oldAmount : 1000;
  });

  useEffect(() => {
    localStorage.setItem("j2_credits_v3", credits.toString());
  }, [credits]);

  const GENERATE_COST = 10;
  const REFINE_COST = 5;

  const [userFeedback, setUserFeedback] = useState("");
  const [isRefining, setIsRefining] = useState(false);
  const [annotationPreview, setAnnotationPreview] = useState('');
  const [analysisStage, setAnalysisStage] = useState('Preparing audio');
  useEffect(() => {
    const update = (event: Event) => setAnalysisStage((event as CustomEvent<string>).detail);
    window.addEventListener('analysis-progress',update);
    return () => window.removeEventListener('analysis-progress',update);
  }, []);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  useEffect(() => {
    if (!isProcessing && !isRefining) return;
    const start = Date.now();
    setElapsedSeconds(0);
    const timer = window.setInterval(() => setElapsedSeconds(Math.floor((Date.now()-start)/1000)),1000);
    return () => window.clearInterval(timer);
  }, [isProcessing, isRefining]);
  const [error, setError] = useState<string | null>(null);
  const audioRef = useRef<HTMLAudioElement>(null);

  useEffect(() => {
    return () => { if (audioUrl) URL.revokeObjectURL(audioUrl); };
  }, [audioUrl]);

  const sectionsRef = useRef(sections);
  sectionsRef.current = sections;
  const parseSections = useCallback((text: string) => {
    const parsed = parseAnnotation(text);
    setSections(parsed.sections.map(section => ({
      ...section, instruments: vocalInstrumentTags(section.description, section.instruments),
    })));
    setGlobalMetadata({...parsed.globalMetadata, instrumentationTags: vocalInstrumentTags(
      parsed.globalMetadata.instrumentation ?? '', parsed.globalMetadata.instrumentationTags ?? '',
    )});
  }, []);

  const commitAnnotationChange = useCallback(
    (nextText: string, label: string, options?: { resetHistory?: boolean }) => {
      const id = `rev-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      setResult(nextText);
      setFinalizedResult(null);
      parseSections(nextText);
      saveAnnotation(nextText, file, duration);
      setRevisionHistory(prev => {
        if (options?.resetHistory) {
          return [{ id, label, timestamp: Date.now(), text: nextText }];
        }
        if (prev[prev.length - 1]?.text === nextText) return prev;
        return [...prev, { id, label, timestamp: Date.now(), text: nextText }].slice(-25);
      });
    },
    [duration, file, parseSections, saveAnnotation],
  );

  const handleSegmentBoundaryChange = useCallback(
    (index: number, newStartSec: number, commit: boolean) => {
      const current = sectionsRef.current;
      if (index <= 0 || !current[index]) return;
      const nextStart = formatTime(newStartSec);
      const updated = current.map((sec, i) => (i === index ? { ...sec, startTime: nextStart } : sec));
      sectionsRef.current = updated;
      setSections(updated);
      if (commit) {
        const serialized = serializeAnnotation(updated, globalMetadata, research, audioQaIncomplete);
        commitAnnotationChange(serialized, `Shifted Segment ${index + 1} to ${nextStart}`);
      }
    },
    [audioQaIncomplete, commitAnnotationChange, globalMetadata, research],
  );

  const handleRegionLoop = useCallback(
    (region: { index: number; start: number; end: number } | null) => {
      if (region) {
        setActiveSegment({ start: region.start, end: null, index: region.index });
      } else {
        setActiveSegment(null);
      }
    },
    [],
  );

  const handleLintAutoFix = useCallback(
    (issue: LintIssue) => {
      if (!result) return;
      const res = applySingleLintFix(result, issue, duration, acousticFingerprint);
      if (!res.changed) return;
      commitAnnotationChange(res.text, `Lint fix: ${res.summary}`);
      setHumanizationNotice(res.summary);
    },
    [acousticFingerprint, commitAnnotationChange, duration, result],
  );

  const handleLintAutoFixAll = useCallback(() => {
    if (!result || !liveLintReport?.issues.length) return;
    const res = applyAllSafeLintFixes(result, liveLintReport.issues, duration, acousticFingerprint);
    if (!res.fixedCount) return;
    const label = `Applied ${res.fixedCount} lint auto-fix${res.fixedCount === 1 ? '' : 'es'}`;
    commitAnnotationChange(res.text, label);
    setHumanizationNotice(`${label}: ${res.summaries.slice(0, 3).join('; ')}`);
  }, [acousticFingerprint, commitAnnotationChange, duration, liveLintReport, result]);

  const launchClipRefineForSegment = useCallback(
    (segmentIndex: number, prefillPrompt: string) => {
      setView('workspace');
      setManualMode(false);
      setIsEditing(false);
      setResultTab('timeline');
      setSurgicalIndex(segmentIndex);
      setSurgicalFeedback(prefillPrompt);
      window.setTimeout(() => {
        document
          .querySelector(`[data-segment-index="${segmentIndex}"]`)
          ?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }, 60);
    },
    [],
  );

  const handleToggleSegmentInstrument = useCallback(
    (idx: number, instrumentName: string) => {
      const target = sectionsRef.current[idx];
      if (!target) return;
      const currentList = target.instruments
        .split(',')
        .map(s => s.trim())
        .filter(Boolean);
      const exists = currentList.some(item => item.toLowerCase() === instrumentName.toLowerCase());
      const nextList = exists
        ? currentList.filter(item => item.toLowerCase() !== instrumentName.toLowerCase())
        : [...currentList, instrumentName];
      const nextSections = sectionsRef.current.map((sec, sIdx) =>
        sIdx === idx ? { ...sec, instruments: nextList.join(', ') } : sec,
      );
      const serialized = serializeAnnotation(nextSections, globalMetadata, research, audioQaIncomplete);
      commitAnnotationChange(
        serialized,
        `${exists ? 'Removed' : 'Added'} ${instrumentName} (Seg ${idx + 1})`,
      );
    },
    [audioQaIncomplete, commitAnnotationChange, globalMetadata, research],
  );

  const handleInsertTechniqueNote = useCallback(
    (idx: number, techniqueLabel: string, instrumentName?: string) => {
      const target = sectionsRef.current[idx];
      if (!target) return;
      const nextDescription = appendTechniqueToDescription(
        target.description,
        techniqueLabel,
        instrumentName,
      );
      const nextSections = sectionsRef.current.map((sec, sIdx) =>
        sIdx === idx ? { ...sec, description: nextDescription } : sec,
      );
      const serialized = serializeAnnotation(nextSections, globalMetadata, research, audioQaIncomplete);
      commitAnnotationChange(serialized, `Added technique "${techniqueLabel}" (Seg ${idx + 1})`);
    },
    [audioQaIncomplete, commitAnnotationChange, globalMetadata, research],
  );

  const handleRollbackSegment = useCallback(
    (baselineText: string, segmentIndex: number) => {
      if (!result) return;
      const nextText = rollbackSegmentFromBaseline(baselineText, result, segmentIndex);
      commitAnnotationChange(nextText, `Rolled back Segment ${segmentIndex + 1}`);
      setHumanizationNotice(`Restored Segment ${segmentIndex + 1} from comparison baseline.`);
    },
    [commitAnnotationChange, result],
  );

  const handleRollbackGlobalField = useCallback(
    (baselineText: string, key: keyof GlobalMetadata) => {
      if (!result) return;
      const nextText = rollbackGlobalFieldFromBaseline(baselineText, result, key);
      commitAnnotationChange(nextText, `Rolled back ${String(key)}`);
      setHumanizationNotice(`Restored Global field from comparison baseline.`);
    },
    [commitAnnotationChange, result],
  );

  const handleRestoreSnapshot = useCallback(
    (text: string, label: string) => {
      commitAnnotationChange(text, label);
      setHumanizationNotice(label);
    },
    [commitAnnotationChange],
  );

  const handleToggleEditing = () => {
    setHumanizationNotice("");
    if (isEditing) {
      const before = result || "";
      const text = editTab === "raw"
        ? ensureFinalOutro(before)
        : serializeAnnotation(sections, globalMetadata, research, audioQaIncomplete);
      if (text.trim() !== before.trim()) {
        commitAnnotationChange(text, editTab === "raw" ? "Raw markdown edit" : "Form edit");
        void logRevision({
          runId: currentRunId,
          revisionType: editTab === "raw" ? "manual_raw" : "manual_form",
          beforeText: before,
          afterText: text,
          accepted: true,
        });
      } else {
        setResult(text);
        parseSections(text);
        saveAnnotation(text, file, duration);
      }
      setIsEditing(false);
    } else {
      setIsEditing(true);
    }
  };

  const handleFileSelection = (selectedFile: File) => {
    importedSource.current=null;
    currentArchiveId.current = null;
    if (
      selectedFile.type.startsWith("audio/") ||
      selectedFile.name.endsWith(".mp3") ||
      selectedFile.name.endsWith(".wav")
    ) {
      audioRef.current?.pause();
      setCurrentTime(0); setDuration(0); setIsPlaying(false); setActiveSegment(null);
      setFile(selectedFile);
      currentDraftId.current = null;
      setIsEditing(false);
      setSplitMarkers([]);
      setAudioUrl(URL.createObjectURL(selectedFile));
      setResult(null);
      setSections([]);
      setCurrentRunId(null);
      setInitialAiDraft(null);
      setRevisionHistory([]);
      setSwarmMeta(null);
      setCacheReport(null);
      setResultTab('timeline');
      setQuickTagsIdx(null);
      setFinalizedResult(null);
      setFinalizedText(null);
      setSurgicalIndex(null);
      setError(null);
    } else {
      setError("Please upload a valid audio file (MP3, WAV, etc.)");
    }
  };

  const playNotificationSound = () => {
    const audio = new Audio(
      "https://actions.google.com/sounds/v1/alarms/bell_chime_medium.ogg",
    );
    audio.play().catch((e) => console.log("Failed to play audio:", e));
  };

  const handleResetCredits = () => {
    setCredits(1000);
    localStorage.setItem("j2_credits_v3", "1000");
    playNotificationSound();
  };

  const compileCreativeGuidance = () => {
    const items = [];
    if (generalGuidance.trim()) {
      items.push(`- General Creative/Aesthetic Guidance: ${generalGuidance.trim()}`);
    }
    if (accurateData.segmentsCount.trim()) {
      items.push(`- Total Segments: ${accurateData.segmentsCount.trim()}`);
    }
    if (accurateData.timestamps.trim()) {
      items.push(`- Timestamps: ${accurateData.timestamps.trim()}`);
    }
    if (accurateData.instruments.trim()) {
      items.push(`- Instruments Used: ${accurateData.instruments.trim()}`);
    }
    if (accurateData.vocals.trim()) {
      items.push(`- Audible vocal qualities: ${accurateData.vocals.trim()}`);
    }
    return items.join("\n");
  };

  const hasGuidance = Boolean(generalGuidance.trim() || Object.values(accurateData).some(value => value.trim()));
  const canAnalyze = Boolean(
    file &&
    !importing &&
    !isProcessing &&
    !isRefining &&
    !isHumanizing &&
    !isSurgicalBusy &&
    activeMode &&
    (activeMode.requiresNeonKey ? studioNeonAvailable : serviceReady === true),
  );

  const showFinalizePrompt = () => {
    setGuidanceDialog(null);
    setFinalizeError(null);
    setFinalizePrompt(true);
  };

  const allowGeneration = () => {
    if (!needsFinalization) return true;
    showFinalizePrompt();
    return false;
  };

  const handleGenerationBlocked = async (cause: unknown) => {
    if (!(cause instanceof AnnotationGenerationError) || cause.code !== ANNOTATION_PENDING) return false;
    try {
      const pending = await refreshPending();
      if (!pending) return false;
      showFinalizePrompt();
      return true;
    } catch {
      return false;
    }
  };

  const handleProcess = async () => {
    if (!allowGeneration()) return;
    if (!file || !canAnalyze || !activeMode) return;
    if (credits < GENERATE_COST) {
      setError(
        "Insufficient credits. You need 10 credits for a new generation.",
      );
      return;
    }

    const compiledGuidance = compileCreativeGuidance();

    setGuidanceDialog(null);
    setCreativeGuidance(compiledGuidance);

    setAnnotationPreview('');
    setAnalysisStage('Preparing audio');
    setIsProcessing(true);
    setIsEditing(false);
    setResultTab('timeline');
    setQuickTagsIdx(null);
    setUserFeedback("");
    setFinalizedResult(null);
    setFinalizedText(null);
    setMarkAsGold(false);
    setError(null);
    currentArchiveId.current = null;
    currentDraftId.current = null;
    let receivedDraft = '';
    try {
      setHumanizationNotice("");
      const swarmRes = await annotateAudioSwarm(file, {
        isSimplified, isHighAccuracy, forceFresh, assignmentScope:assignmentScope.trim(),
        creativeGuidance: compiledGuidance,
        audioDuration: duration,
        swarmMode: activeMode.id,
        onPreview: text => {
          receivedDraft = text;
          setAnnotationPreview(text);
        },
        acousticFingerprint,
      });
      const annotation = swarmRes.text;
      receivedDraft = '';
      currentDraftId.current = swarmRes.draftId ?? null;
      if (swarmRes.draftId) rememberPending({
        id: swarmRes.draftId, runId: swarmRes.runId, trackName: file.name, duration, text: annotation,
      });
      setCurrentRunId(swarmRes.runId);
      setInitialAiDraft(annotation);
      setRevisionHistory([{ id: `rev-${Date.now()}-init`, label: 'Initial AI Draft', timestamp: Date.now(), text: annotation }]);
      setSwarmMeta(swarmRes.swarmMeta ?? null);
      setCacheReport(swarmRes.cache ?? null);
      if (swarmRes.swarmMeta) {
        const cost = swarmRes.swarmMeta.estimatedCostUsd.toFixed(3);
        const completion = swarmRes.swarmMeta.humanizedAutomatically ? 'finished with polished wording' : 'completed';
        setHumanizationNotice(`${activeMode.label} ${completion}. Est. $${cost}.`);
      }
      if (swarmRes.incomplete) setHumanizationNotice(
        `Draft recovered. ${swarmRes.recoveryReason ?? 'Processing stopped before all checks finished.'} Review the draft before finalizing.`
      );
      else setCredits((prev) => prev - GENERATE_COST);
      setResult(annotation);
      const savedPath=importedSource.current?.path;
      if(savedPath && !swarmRes.incomplete){
        try{
          const cleanup=await fetch('/api/audio?path='+encodeURIComponent(savedPath),{method:'DELETE'});
          if(!cleanup.ok)throw new Error('cleanup');
          importedSource.current=null;
          deletedAudioPaths.current.add(savedPath);
        }catch{setError('Annotation completed, but stored audio cleanup failed. Analyze again to retry cleanup.');}
      }
      saveAnnotation(annotation, file, duration, currentArchiveId.current, swarmRes.runId);
      parseSections(annotation);
      playNotificationSound();
    } catch (err) {
      if (await handleGenerationBlocked(err)) {
        return;
      } else if (receivedDraft) {
        setResult(receivedDraft);
        parseSections(receivedDraft);
        setInitialAiDraft(receivedDraft);
        setCurrentRunId(null);
        setSwarmMeta(null);
        setCacheReport(null);
        setRevisionHistory([{ id: `rev-${Date.now()}-draft`, label: 'Recovered AI Draft', timestamp: Date.now(), text: receivedDraft }]);
        saveAnnotation(receivedDraft, file, duration, currentArchiveId.current, null);
        setHumanizationNotice(err instanceof Error && /timed out/.test(err.message)
          ? `Draft recovered. ${err.message.split(' Retry the same track')[0]} Review the draft before finalizing.`
          : 'Draft recovered. Processing stopped before all checks finished. Review the draft before finalizing.');
      } else {
        if (
          err instanceof AnnotationGenerationError &&
          err.code &&
          /^(?:STORAGE_|STATE_RECOVERY_REQUIRED|ANNOTATION_STORAGE)/.test(err.code)
        ) {
          setStorageNotice({
            unavailable: true,
            code: err.code,
            message: err.message,
            recoveryRequired: err.code === 'STATE_RECOVERY_REQUIRED' || err.code === 'ANNOTATION_STORAGE_RECOVERY',
          });
        }
        setError(err instanceof Error ? err.message : "Analysis failed. Please try again.");
      }
    } finally {
      setIsProcessing(false);
      setAnnotationPreview('');
    }
  };

  const loadStoredAudio = async (path:string,name:string) => {
    const response=await fetch('/api/audio?path='+encodeURIComponent(path));
    if (response.status === 410 || response.status === 404) throw new Error('This imported audio is no longer available. Import the track again.');
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      if (isStorageFailure(response.status, data)) {
        const retryHeader = Number(response.headers?.get?.('Retry-After'));
        const retryAfterSeconds = Number.isFinite(data.retryAfterSeconds)
          ? Number(data.retryAfterSeconds)
          : Number.isFinite(retryHeader) && retryHeader > 0 ? retryHeader : undefined;
        setStorageNotice({
          unavailable: true,
          code: typeof data.code === 'string' ? data.code : 'STORAGE_UNAVAILABLE',
          message: typeof data.error === 'string' ? data.error : 'Remote audio storage is temporarily unavailable. Completed annotations remain viewable.',
          retryAt: retryAfterSeconds ? Date.now() + retryAfterSeconds * 1000 : undefined,
        });
        throw new StorageFetchError(
          typeof data.error === 'string' ? data.error : 'Remote audio storage is temporarily unavailable.',
          response.status,
          typeof data.code === 'string' ? data.code : 'STORAGE_UNAVAILABLE',
          true,
          retryAfterSeconds,
        );
      }
      throw new Error(typeof data.error === 'string' ? data.error : 'Could not load the saved audio.');
    }
    const expiresAt = Date.parse(response.headers.get('X-Audio-Expires-At') ?? '');
    return { file: new File([await response.blob()], name, { type: 'audio/mpeg' }), expiresAt: Number.isFinite(expiresAt) ? expiresAt : undefined };
  };
  const importSpotify = async () => {
    if (!spotifyLink.trim() || !rightsConfirmed || importing || isProcessing || isRefining || isHumanizing) return;
    setImporting(true);setImportProgress({stage:'Connecting to downloader',percent:null});setError(null);setView('workspace');
    try {
      const response=await fetch('/api/spotify',{method:'POST',headers:{'Content-Type':'application/json','Accept':'application/x-ndjson'},body:JSON.stringify({url:spotifyLink.trim(),rightsConfirmed}),signal:AbortSignal.timeout(290000)});
      if(!response.ok){const error=await response.json();throw new Error(error.error||'Music import failed.');}
      if(!response.body)throw new Error('Download connection was interrupted.');
      const reader=response.body.getReader();const decoder=new TextDecoder();let buffer='';
      let data:{path:string;name:string;sourceUrl:string}|undefined;
      while(true){
        const chunk=await reader.read();buffer+=decoder.decode(chunk.value,{stream:!chunk.done});
        const lines=buffer.split('\n');buffer=lines.pop()||'';
        for(const line of lines){
          if(!line.trim())continue;const event=JSON.parse(line);
          if(event.type==='error')throw new Error(event.error||'Music import failed.');
          if(event.type==='progress')setImportProgress({stage:event.stage,percent:event.percent??null});
          if(event.type==='result')data=event;
        }
        if(chunk.done)break;
      }
      if(!data?.path)throw new Error('Download connection ended before completion. Please retry.');
      setImportProgress({stage:'Loading audio into player',percent:null});
      const { file: downloaded, expiresAt } = await loadStoredAudio(data.path, data.name);
      const trackDuration=await new Promise<number>((resolve,reject)=>{
        const audio=new Audio();const url=URL.createObjectURL(downloaded);
        const cleanup=()=>{clearTimeout(timer);audio.removeAttribute('src');URL.revokeObjectURL(url);};
        const timer=setTimeout(()=>{cleanup();reject(new Error('Could not read imported audio duration.'));},15000);
        audio.onloadedmetadata=()=>{const value=audio.duration;cleanup();Number.isFinite(value)&&value>0?resolve(value):reject(new Error('Invalid imported duration.'));};
        audio.onerror=()=>{cleanup();reject(new Error('The downloaded recording could not be played.'));};audio.src=url;
      });
      handleFileSelection(downloaded);importedSource.current={path:data.path,sourceUrl:data.sourceUrl,expiresAt};
      setDuration(trackDuration);
      saveAnnotation(IMPORTED_TRACK_NOTE, downloaded, trackDuration);
      setSpotifyLink('');
      setRightsConfirmed(false);
    }catch(error){setError(error instanceof Error?error.message:'Music import failed.');}
    finally{setImporting(false);}
  };
  const openSaved = async (item:typeof archive[number]) => {
    if(isProcessing || isRefining || isHumanizing || importing)return;
    setHumanizationNotice('');
    currentArchiveId.current = item.id;
    setCurrentRunId(null);
    setSwarmMeta(null);
    setCacheReport(null);
    setResultTab('timeline');
    setQuickTagsIdx(null);
    setFinalizedResult(null);
    setFinalizedText(null);
    setIsEditing(false);
    let audioLoadError: string | null = null;
    try {
      if (item.audioPath) {
        try {
          const audio = await loadStoredAudio(item.audioPath, item.name);
          handleFileSelection(audio.file);
          importedSource.current = { path: item.audioPath, sourceUrl: item.sourceUrl || '', expiresAt: audio.expiresAt };
        } catch (audioErr) {
          if (item.text === IMPORTED_TRACK_NOTE) throw audioErr;
          audioRef.current?.pause();
          setFile(null);
          setAudioUrl(null);
          importedSource.current = null;
          setDuration(item.duration || 0);
          audioLoadError = 'Remote audio attachment is currently unavailable. Opened the saved annotation for reading and editing.';
        }
      }
      else {audioRef.current?.pause();setFile(null);setAudioUrl(null);importedSource.current=null;setDuration(item.duration||0);setSections([]);}
      currentArchiveId.current = item.id;
      currentDraftId.current = item.draftId ?? null;
      setCurrentRunId(item.runId ?? null);
      if (item.text === IMPORTED_TRACK_NOTE) {
        setResult(null);
        setSections([]);
        setInitialAiDraft(null);
        setRevisionHistory([]);
      } else {
        setResult(item.text);
        setFinalizedText(item.finalized ? item.text : null);
        setInitialAiDraft(item.text);
        setRevisionHistory([{ id: `rev-${Date.now()}-loaded`, label: 'Loaded draft', timestamp: Date.now(), text: item.text }]);
        parseSections(item.text);
      }
      setView('workspace');
      setError(audioLoadError);
    }catch(error){setError(error instanceof Error?error.message:'Could not open saved audio.');}
  };

  const applyWordingResult = useCallback((text:string) => {
    const previousText = result;
    setHumanizationNotice("");
    commitAnnotationChange(text, "Word choice polish");
    if (previousText && previousText !== text) {
      void logRevision({
        runId: currentRunId,
        revisionType: "humanizer",
        beforeText: previousText,
        afterText: text,
        accepted: true,
      });
    }
  }, [commitAnnotationChange, currentRunId, result]);

  const handleRefine = useCallback(async (scope?: RevisionScope) => {
    const scoped = scope ? SCOPED_REVISIONS[scope] : undefined;
    const instruction = scoped?.instruction ?? userFeedback.trim();
    if ((!file && !(scope && currentRunId)) || !result || !instruction || isProcessing || isRefining || isHumanizing || isSurgicalBusy || importing || isFinalizing) return;
    if (credits < REFINE_COST) {
      setError("Insufficient credits. You need 5 credits for refinement.");
      return;
    }

    const beforeText = result;
    setAnalysisStage('Preparing audio');
    setIsRefining(true);
    setError(null);
    try {
      setHumanizationNotice("");
      const revision = await reviseMusic(file, {
        previousResult: result, feedback:instruction, isSimplified, isHighAccuracy, creativeGuidance,
        audioDuration:duration, model:writingModel, revisionScope:scope, runId:currentRunId,
        forceFresh, assignmentScope:assignmentScope.trim(),
      });
      setCacheReport(revision.cache ?? null);
      const draft = revision.text;
      let refinedAnnotation: string;
      if (scope) {
        refinedAnnotation = revision.scoped ? draft : applyScopedRevision(beforeText, draft, scope);
      } else {
        saveAnnotation(draft, file, duration); // Keep a completed draft if the page closes during the wording pass.
        setAnalysisStage("Humanizing wording");
        const polished = await automaticallyHumanize(draft, writingModel, request=>requestMusicWording({...request,forceFresh,assignmentScope:assignmentScope.trim()}));
        refinedAnnotation = polished.text;
        setHumanizationNotice(polished.notice);
      }
      setCredits((prev) => prev - REFINE_COST);
      commitAnnotationChange(refinedAnnotation, scoped?.label ?? "Full refine");
      void logRevision({
        runId: currentRunId,
        revisionType: "full_refine",
        instruction,
        beforeText,
        afterText: refinedAnnotation,
        accepted: true,
      });
      if (!scope) setUserFeedback("");
      playNotificationSound();
    } catch (err) {
      console.error(err);
      setError(err instanceof Error ? err.message : "Refinement failed. Please try again.");
    } finally {
      setIsRefining(false);
    }
  }, [REFINE_COST, commitAnnotationChange, creativeGuidance, credits, currentRunId, duration, file, importing,
      isFinalizing, isHighAccuracy, isHumanizing, isProcessing, isRefining, isSimplified, isSurgicalBusy,
      result, saveAnnotation, userFeedback, writingModel, forceFresh, assignmentScope]);

  const handleSurgicalRefine = async (idx: number) => {
    if (!result || !surgicalFeedback.trim() || isSurgicalBusy || isProcessing || isRefining || isHumanizing) return;
    const buffer = decodedAudioRef.current;
    if (!buffer) {
      setError("Audio buffer unavailable for clip slicing (large file). Use the full Refine panel below.");
      return;
    }
    const sec = sections[idx];
    if (!sec) return;
    const startSec = parseTimeToSeconds(sec.startTime);
    const nextSec = sections[idx + 1] ? parseTimeToSeconds(sections[idx + 1].startTime) : duration;

    setIsSurgicalBusy(true);
    setError(null);
    try {
      const clip = sliceAudioBufferToWavBase64(buffer, startSec, nextSec, 5);
      const res = await refineSegmentAudio({
        runId: currentRunId,
        fullAnnotation: result,
        segmentIndex: idx,
        totalDuration: duration,
        audioClip: clip,
        feedback: surgicalFeedback,
        model: writingModel,
        forceFresh, assignmentScope:assignmentScope.trim(),
      });
      setCacheReport(res.cache ?? null);
      commitAnnotationChange(res.text, `Clip Refine (Seg ${idx + 1})`);
      setHumanizationNotice(`Updated Segment ${idx + 1} (${res.modelUsed}, ~$${res.estimatedCostUsd.toFixed(4)}). Other segments left intact.`);
      setSurgicalIndex(null);
      setSurgicalFeedback("");
      playNotificationSound();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Segment refinement failed.");
    } finally {
      setIsSurgicalBusy(false);
    }
  };

  const pendingIsOpen = !!pendingAnnotation && !!result && (
    currentDraftId.current === pendingAnnotation.id || (!!currentRunId && pendingAnnotation.runId === currentRunId)
  );
  const savedPending = pendingAnnotation && archive.find(item => item.draftId === pendingAnnotation.id);
  const currentTrackName = file?.name || archive.find(item => item.id === currentArchiveId.current)?.name
    || globalMetadata.songTitle || 'Untitled annotation';

  const reviewPending = () => {
    setFinalizePrompt(false);
    setManualMode(false);
    setView('workspace');
    if (!pendingAnnotation || pendingIsOpen) return;
    const text = savedPending?.text ?? pendingAnnotation.text;
    audioRef.current?.pause();
    importedSource.current = null;
    currentArchiveId.current = savedPending?.id ?? null;
    currentDraftId.current = pendingAnnotation.id;
    setFile(null);
    setAudioUrl(null);
    setDuration(pendingAnnotation.duration);
    setCurrentRunId(pendingAnnotation.runId);
    setInitialAiDraft(pendingAnnotation.text);
    setRevisionHistory([{ id: crypto.randomUUID(), label: 'Recovered pending annotation', timestamp: Date.now(), text }]);
    setFinalizedResult(null);
    setFinalizedText(null);
    setSwarmMeta(null);
    setCacheReport(null);
    setIsEditing(false);
    setResultTab('timeline');
    setResult(text);
    parseSections(text);
    saveAnnotation(text, null, pendingAnnotation.duration, savedPending?.id, pendingAnnotation.runId, { name: pendingAnnotation.trackName });
  };

  const handleFinalizeRun = async (fromPrompt = false) => {
    if (isFinalizing || isProcessing || isRefining || isHumanizing || isSurgicalBusy || importing) return;
    const backgroundDraft = fromPrompt && pendingAnnotation && !pendingIsOpen ? pendingAnnotation : null;
    const currentText = result && isEditing
      ? editTab === 'raw' ? ensureFinalOutro(result) : serializeAnnotation(sections, globalMetadata, research, audioQaIncomplete)
      : result;
    const text = backgroundDraft ? (savedPending?.text ?? backgroundDraft.text) : currentText;
    if (!text?.trim()) {
      const message = 'Add annotation text before finalizing.';
      if (fromPrompt) setFinalizeError(message);
      else setError(message);
      return;
    }
    const draftId = backgroundDraft?.id ?? (pendingIsOpen ? pendingAnnotation?.id : undefined);
    const runId = backgroundDraft ? backgroundDraft.runId : currentRunId;
    const trackName = backgroundDraft?.trackName ?? (pendingIsOpen ? pendingAnnotation.trackName : currentTrackName);
    const trackDuration = backgroundDraft?.duration ?? duration;
    setIsFinalizing(true);
    setError(null);
    setFinalizeError(null);
    try {
      const finalized = await finalizeRun({
        runId, draftId, trackName,
        originalFilename: backgroundDraft ? undefined : file?.name.slice(0, 500),
        audioDuration: trackDuration,
        initialText: backgroundDraft?.text || initialAiDraft || text,
        finalText: text,
        isGold: !backgroundDraft && markAsGold,
      });
      if (draftId) rememberPending(null);
      if (!backgroundDraft) {
        currentDraftId.current = null;
        setResult(text);
        parseSections(text);
        setIsEditing(false);
        setFinalizedText(text);
        setFinalizedResult(finalized);
      }
      saveAnnotation(text, backgroundDraft ? null : file, trackDuration, backgroundDraft ? savedPending?.id : currentArchiveId.current, runId, {
        finalized: true, name: trackName, draftId, keepCurrent: !!backgroundDraft,
      });
      setFinalizePrompt(false);
      if (backgroundDraft) setHumanizationNotice(`${trackName} finalized.`);
      playNotificationSound();
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Could not finalize annotation.';
      if (fromPrompt) setFinalizeError(message);
      else setError(message);
    } finally {
      setIsFinalizing(false);
    }
  };

  const copyToClipboard = async (text: string) => {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedFull(true);
      clearTimeout(copyFullTimer.current);
      copyFullTimer.current = setTimeout(() => setCopiedFull(false), 2000);
    } catch {
      setError("Copy failed. Select and copy the annotation manually.");
    }
  };

  const reset = () => {
    importedSource.current = null;
    currentArchiveId.current = null;
    currentDraftId.current = null;
    decodedAudioRef.current = null;
    audioRef.current?.pause();
    setCurrentTime(0); setDuration(0); setIsPlaying(false); setActiveSegment(null);
    setFile(null);
    setAcousticFingerprint(null);
    setSplitMarkers([]);
    setAudioUrl(null);
    setResult(null);
    setSections([]);
    setCurrentRunId(null);
    setInitialAiDraft(null);
    setRevisionHistory([]);
    setCommandPaletteOpen(false);
    setSwarmMeta(null);
    setCacheReport(null);
    setResultTab('timeline');
    setQuickTagsIdx(null);
    setFinalizedResult(null);
    setFinalizedText(null);
    setIsEditing(false);
    setSurgicalIndex(null);
    setError(null);
    setIsProcessing(false);
  };

  const parseTimeToSeconds = (timeStr: string): number => {
    const parts = timeStr.replace(/[\[\]]/g, "").split(":");
    if (parts.length === 2) {
      return parseInt(parts[0], 10) * 60 + parseInt(parts[1], 10);
    }
    return 0;
  };

  const seekAndPlaySegment = useCallback((index: number) => {
    if (audioRef.current) {
      const currentSection = sections[index];
      const nextSection = sections[index + 1];

      const start = parseTimeToSeconds(currentSection.startTime);
      const end = nextSection
        ? parseTimeToSeconds(nextSection.startTime)
        : null;

      // If we are already playing this segment, toggle pause
      if (activeSegment?.index === index && !audioRef.current.paused) {
        audioRef.current.pause();
      } else {
        audioRef.current.currentTime = start;
        setActiveSegment({ start, end, index });
        audioRef.current.play().catch(() => setError("Playback could not start. Try another audio file."));
      }
    }
  }, [sections, activeSegment?.index]);

  const handleTimeUpdate = () => {
    if (audioRef.current) {
      setCurrentTime(audioRef.current.currentTime);
      if (activeSegment && activeSegment.end !== null) {
        if (audioRef.current.currentTime >= activeSegment.end) {
          audioRef.current.pause();
          setActiveSegment(null);
        }
      }
    }
  };

  const handleLoadedMetadata = () => {
    if (audioRef.current) {
      setDuration(audioRef.current.duration);
    }
  };

  const seekTo = (time: number) => {
    if(!audioRef.current || !Number.isFinite(duration)) return;
    const next = Math.max(0,Math.min(duration,time));
    audioRef.current.currentTime=next; setCurrentTime(next); setActiveSegment(null);
  };

  const togglePlay = () => {
    if (audioRef.current) {
      if (isPlaying) {
        audioRef.current.pause();
      } else {
        audioRef.current.play().catch(() => setError("Playback could not start. Try another audio file."));
      }
    }
  };



  useEffect(() => {
    if (audioRef.current) {
      audioRef.current.volume = volume;
    }
  }, [volume, audioUrl]);

  useEffect(() => {
    const onGlobalKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setCommandPaletteOpen(prev => !prev);
      }
    };
    window.addEventListener('keydown', onGlobalKeyDown);
    return () => window.removeEventListener('keydown', onGlobalKeyDown);
  }, []);

  const revisionBusy = isProcessing || isRefining || isHumanizing || importing || isSurgicalBusy || isFinalizing;
  const runCostEstimate = activeMode ? estimateRunCostRange(activeMode.id, duration) : null;
  const modePicker = (
    <div className="settings-field">
      <div className="analysis-mode-buttons" role="group" aria-label="Analysis mode">
        {SWARM_MODE_OPTIONS.map(mode => {
          const selected = activeMode?.id === mode.id;
          const disabledByAdmin = disabledModes.includes(mode.id);
          const unavailable = disabledByAdmin || (mode.requiresNeonKey && !studioNeonAvailable);
          const hint = disabledByAdmin ? 'Disabled by admin' : unavailable && paidModelStatus ? 'Requires Neon access' : mode.hint;
          return (
            <Button
              key={mode.id}
              aria-pressed={selected}
              disabled={revisionBusy || unavailable}
              onClick={() => selectSwarmMode(mode.id)}
            >
              <span className="mode-choice-text">
                <strong>{mode.label}</strong>
                {(!manualMode || unavailable) && <small>{hint}</small>}
              </span>
              <span className="mode-choice-indicator" aria-hidden="true">{selected && <CheckCircle2 />}</span>
            </Button>
          );
        })}
      </div>
      {!activeMode && <p className="field-hint">No analysis modes are available. Ask a Studio admin to enable a mode.</p>}
    </div>
  );
  const playingSegmentIndex = useMemo(() => {
    if (activeSegment && activeSegment.index >= 0) return activeSegment.index;
    if (currentTime <= 0 || !sections.length) return -1;
    let match = -1;
    for (let i = 0; i < sections.length; i++) {
      if (parseTimeToSeconds(sections[i].startTime) <= currentTime + 0.25) match = i;
    }
    return match;
  }, [activeSegment, currentTime, sections]);

  const safeLintFixCount = useMemo(
    () =>
      liveLintReport?.issues.filter(issue => describeLintFix(issue, acousticFingerprint).canAutoFix)
        .length ?? 0,
    [liveLintReport, acousticFingerprint],
  );

  const paletteCommands: PaletteCommand[] = useMemo(() => {
    const cmds: PaletteCommand[] = [
      {
        id: 'nav-studio',
        group: 'Navigation',
        label: 'Go to Studio workspace',
        keywords: 'workspace home player',
        run: () => setView('workspace'),
      },
      {
        id: 'nav-guidelines',
        group: 'Navigation',
        label: 'Open Annotation Guidelines',
        keywords: 'rules docs reference',
        run: () => setView('guidelines'),
      },
      {
        id: 'nav-library',
        group: 'Navigation',
        label: 'Open Saved Library',
        keywords: 'archive history gold',
        run: () => setView('archive'),
      },
    ];

    if (audioUrl) {
      cmds.push(
        {
          id: 'play-toggle',
          group: 'Playback',
          label: isPlaying ? 'Pause audio playback' : 'Play audio track',
          shortcut: 'Space',
          run: togglePlay,
        },
        {
          id: 'seek-start',
          group: 'Playback',
          label: 'Seek to start (0:00)',
          run: () => seekTo(0),
        },
      );
    }

    if (file || needsFinalization) {
      cmds.push({
        id: 'analyze-track',
        group: 'Analysis',
        label: result ? 'Analyze track again' : 'Analyze track',
        hint: needsFinalization ? 'Finalize the current annotation first' : activeMode?.label,
        disabled: revisionBusy || (!canAnalyze && !needsFinalization),
        run: () => void handleProcess(),
      });
    }

    cmds.push({
      id: 'open-guidance',
      group: 'Analysis',
      label: hasGuidance ? 'Edit listening guidance' : 'Add listening guidance',
      run: () => {
        setView('workspace');
        setGuidanceDialog('form');
      },
    });

    SWARM_MODE_OPTIONS.forEach(mode => {
      const disabledByAdmin = disabledModes.includes(mode.id);
      cmds.push({
        id: `mode-${mode.id}`,
        group: 'Pipeline Mode',
        label: `Switch pipeline to ${mode.label}`,
        hint: disabledByAdmin ? 'Disabled by admin' : mode.requiresNeonKey && !studioNeonAvailable ? 'Requires Neon access' : mode.hint,
        disabled: revisionBusy || disabledByAdmin || (mode.requiresNeonKey && !studioNeonAvailable),
        run: () => selectSwarmMode(mode.id),
      });
    });

    if (result) {
      cmds.push(
        {
          id: 'tab-timeline',
          group: 'Annotation Views',
          label: 'View Timeline segments',
          run: () => { setView('workspace'); setManualMode(false); setIsEditing(false); setResultTab('timeline'); },
        },
        {
          id: 'tab-matrix',
          group: 'Annotation Views',
          label: 'View Global Musical Matrix',
          run: () => { setView('workspace'); setManualMode(false); setIsEditing(false); setResultTab('matrix'); },
        },
        {
          id: 'tab-diff',
          group: 'Annotation Views',
          label: `Review Diff & Revision History${diffChangeCount > 0 ? ` (${diffChangeCount} changes)` : ''}`,
          keywords: 'compare rollback initial',
          run: () => { setView('workspace'); setManualMode(false); setIsEditing(false); setResultTab('diff'); },
        },
        {
          id: 'tab-refine',
          group: 'Annotation Views',
          label: 'Open Refine & Polish panel',
          run: () => { setView('workspace'); setManualMode(false); setIsEditing(false); setResultTab('refine'); },
        },
        {
          id: 'tab-sources',
          group: 'Annotation Views',
          label: 'View Research Sources',
          run: () => { setView('workspace'); setManualMode(false); setIsEditing(false); setResultTab('sources'); },
        },
        {
          id: 'tab-raw',
          group: 'Annotation Views',
          label: 'View Raw Markdown',
          run: () => { setView('workspace'); setManualMode(false); setIsEditing(false); setResultTab('raw'); },
        },
        {
          id: 'toggle-edit',
          group: 'Annotation Actions',
          label: isEditing ? 'Save form/raw edits' : 'Edit annotation manually',
          disabled: revisionBusy,
          run: handleToggleEditing,
        },
        {
          id: 'fix-all-lint',
          group: 'Annotation Actions',
          label: `Auto-fix safe lint issues (${safeLintFixCount})`,
          hint: liveLintReport ? `Current score ${liveLintReport.score}/100` : undefined,
          disabled: revisionBusy || safeLintFixCount === 0,
          run: handleLintAutoFixAll,
        },
        {
          id: 'save-final',
          group: 'Annotation Actions',
          label: 'Save Final Output',
          hint: markAsGold ? 'Will mark as Gold exemplar' : undefined,
          disabled: revisionBusy,
          run: () => void handleFinalizeRun(),
        },
        {
          id: 'copy-full',
          group: 'Annotation Actions',
          label: 'Copy full annotation + research',
          run: () => void copyToClipboard(annotationText + researchAsMarkdown(research)),
        },
        {
          id: 'export-pdf',
          group: 'Annotation Actions',
          label: 'Export annotation as PDF',
          run: async () =>
            (await import('./utils/pdfGenerator')).generatePDF(
              file?.name || 'audio_transcription',
              duration ? `${Math.floor(duration / 60)}:${Math.floor(duration % 60).toString().padStart(2, '0')}` : '0:00',
              globalMetadata,
              sections,
              research,
            ),
        },
      );

      if (revisionHistory.length >= 2) {
        const prevSnap = revisionHistory[revisionHistory.length - 2];
        cmds.push({
          id: 'undo-revision',
          group: 'Annotation Actions',
          label: `Undo last revision (restore "${prevSnap.label}")`,
          disabled: revisionBusy,
          run: () => handleRestoreSnapshot(prevSnap.text, `Undo to ${prevSnap.label}`),
        });
      }

      sections.forEach((sec, idx) => {
        cmds.push({
          id: `jump-seg-${idx}`,
          group: 'Jump to Segment',
          label: `${sec.startTime} · ${sec.type || `Segment ${idx + 1}`}`,
          hint: sec.instruments || undefined,
          disabled: !audioUrl,
          run: () => {
            setView('workspace');
            setManualMode(false);
            setIsEditing(false);
            setResultTab('timeline');
            seekAndPlaySegment(idx);
          },
        });
      });
    }

    return cmds;
  }, [
    activeMode?.label,
    annotationText,
    audioUrl,
    canAnalyze,
    copyToClipboard,
    diffChangeCount,
    disabledModes,
    duration,
    file,
    globalMetadata,
    handleFinalizeRun,
    handleLintAutoFixAll,
    handleProcess,
    handleRestoreSnapshot,
    handleToggleEditing,
    hasGuidance,
    isEditing,
    isHumanizing,
    isPlaying,
    isProcessing,
    isRefining,
    liveLintReport,
    markAsGold,
    needsFinalization,
    research,
    result,
    revisionBusy,
    revisionHistory,
    safeLintFixCount,
    sections,
    seekAndPlaySegment,
    seekTo,
    selectSwarmMode,
    studioNeonAvailable,
    togglePlay,
  ]);
  const matrixCount = useMemo(() => [
    [globalMetadata.genreEraSceneTags, globalMetadata.genreEraScene],
    [globalMetadata.tempoRhythmGrooveTags, globalMetadata.tempoRhythmGroove],
    [globalMetadata.harmonyChordsKeyTags, globalMetadata.harmonyChordsKey],
    [globalMetadata.instrumentationTags, globalMetadata.instrumentation],
    [globalMetadata.playingStyleTags, globalMetadata.playingStyle],
    [globalMetadata.wowFactorTags, globalMetadata.wowFactor],
    [globalMetadata.emotionVibeSettingTags, globalMetadata.emotionVibeSetting],
    [globalMetadata.mixTags, globalMetadata.mix],
    [globalMetadata.fidelityTags, globalMetadata.fidelity],
    [globalMetadata.vocalTags, globalMetadata.vocal],
    [globalMetadata.lyricsTags, globalMetadata.lyrics],
  ].filter(([tags, desc]) => Boolean(tags || desc)).length, [globalMetadata]);
  const filteredArchive = useMemo(() => {
    const q = libraryQuery.trim().toLowerCase();
    if (!q) return archive;
    return archive.filter(item => item.name.toLowerCase().includes(q));
  }, [archive, libraryQuery]);
  const filteredTeamLibrary = useMemo(() => {
    const q = libraryQuery.trim().toLowerCase();
    if (!q) return teamLibrary;
    return teamLibrary.filter(
      run =>
        run.trackName.toLowerCase().includes(q) ||
        run.genreTags.some(tag => tag.toLowerCase().includes(q)),
    );
  }, [teamLibrary, libraryQuery]);
  const matrixView = useMemo(() => result && !isEditing ? (
    <div className="matrix-section">
      <div className="section-heading">
        <h2 className="text-xs uppercase tracking-wide text-accent font-bold mb-0">
          Global Musical Matrix
        </h2>
        <div className="section-actions">
          <Button type="button" disabled={revisionBusy || (!file && !currentRunId)} title={`Uses ${REFINE_COST} credits`} onClick={() => void handleRefine('matrix')}>
            {SCOPED_REVISIONS.matrix.label}
          </Button>
          <CopyBadge onCopyError={setError} text={JSON.stringify(globalMetadata, null, 2)} label="Copy JSON" />
        </div>
      </div>

      <div className="matrix-grid">
        {[
          {
            category: "Genre, Era & Scene",
            tags: globalMetadata.genreEraSceneTags,
            desc: globalMetadata.genreEraScene,
            id: "genreEraScene",
          },
          {
            category: "Tempo, Rhythm & Groove",
            tags: globalMetadata.tempoRhythmGrooveTags,
            desc: globalMetadata.tempoRhythmGroove,
            id: "tempoRhythmGroove",
          },
          {
            category: "Harmony, Chords & Key",
            tags: globalMetadata.harmonyChordsKeyTags,
            desc: globalMetadata.harmonyChordsKey,
            id: "harmonyChordsKey",
          },
          {
            category: "Instrumentation",
            tags: globalMetadata.instrumentationTags,
            desc: globalMetadata.instrumentation,
            id: "instrumentation",
          },
          {
            category: "Playing Style",
            tags: globalMetadata.playingStyleTags,
            desc: globalMetadata.playingStyle,
            id: "playingStyle",
          },
          {
            category: "Wow Factor",
            tags: globalMetadata.wowFactorTags,
            desc: globalMetadata.wowFactor,
            id: "wowFactor",
          },
          {
            category: "Emotion, Vibe & Setting",
            tags: globalMetadata.emotionVibeSettingTags,
            desc: globalMetadata.emotionVibeSetting,
            id: "emotionVibeSetting",
          },
          {
            category: "Mix & Production",
            tags: globalMetadata.mixTags,
            desc: globalMetadata.mix,
            id: "mix",
          },
          {
            category: "Sonic Fidelity",
            tags: globalMetadata.fidelityTags,
            desc: globalMetadata.fidelity,
            id: "fidelity",
          },
          {
            category: "Vocal Expression",
            tags: globalMetadata.vocalTags,
            desc: globalMetadata.vocal,
            id: "vocal",
          },
          {
            category: "Lyrical Evocation",
            tags: globalMetadata.lyricsTags,
            desc: globalMetadata.lyrics,
            id: "lyrics",
          },
        ].map(
          (item) =>
            (item.tags || item.desc) && (
              <div
                key={item.id}
                className="matrix-card"
              >
                <div className="flex justify-between items-center mb-1 pb-1 border-b border-border-dim">
                  <h4 className="text-sm font-bold uppercase tracking-[0.2em] text-accent">
                    {item.category}
                  </h4>
                </div>

                {item.tags && (
                  <div className="space-y-2">
                    <div className="flex justify-between items-center">
                      <span className="text-sm font-black uppercase tracking-[0.15em] text-primary">
                        Tags
                      </span>
                      <CopyBadge onCopyError={setError}
                        text={item.tags}
                        label="Tags"
                        className="bg-accent/10 border-accent/20 text-accent hover:bg-accent hover:text-bg-main text-sm px-2 py-0.5"
                      />
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {item.tags
                        .split(",")
                        .map((t) => t.trim())
                        .filter(Boolean)
                        .map((tag, i) => (
                          <span
                            key={i}
                            className="text-sm font-mono font-bold tracking-tight bg-accent/5 hover:bg-accent/10 text-accent/80 border border-accent/25 px-2 py-0.5 rounded-full transition-colors uppercase"
                          >
                            {tag}
                          </span>
                        ))}
                    </div>
                  </div>
                )}

                {item.desc ? (
                  <div className={cn("space-y-2", item.tags ? "mt-3 border-t border-white/[0.03] pt-3" : "")}>
                    <div className="flex justify-between items-center">
                      <span className="text-sm font-black uppercase tracking-[0.15em] text-primary">
                        Description
                      </span>
                      <CopyBadge onCopyError={setError}
                        text={item.desc}
                        label="Description"
                        className="bg-accent/10 border-accent/20 text-accent hover:bg-accent hover:text-bg-main text-sm px-2 py-0.5"
                      />
                    </div>
                    <div className="text-xs text-primary font-medium leading-relaxed markdown-body mt-1">
                      <AnnotationMarkdown text={item.desc} />
                    </div>
                    <DescriptionRevision runId={currentRunId} forceFresh={forceFresh} assignmentScope={assignmentScope.trim()} onCache={setCacheReport} source={result} fieldId={proseFields.find(field=>field.label===item.category)?.id} label={item.category} model={writingModel} disabled={revisionBusy} onBusy={setIsHumanizing} onApply={applyWordingResult} />
                  </div>
                ) : (
                  <div className="space-y-1.5 mt-3 border-t border-white/[0.03] pt-3">
                    <span className="text-sm font-black uppercase tracking-[0.15em] text-primary">
                      Description
                    </span>
                    <p className="text-xs text-dim italic mt-1">
                      No description available — open Edit or Raw to inspect.
                    </p>
                  </div>
                )}
              </div>
            ),
        )}
      </div>
    </div>
  ) : null, [result, isEditing, globalMetadata, proseFields, writingModel, revisionBusy, applyWordingResult, file, currentRunId, handleRefine, REFINE_COST, forceFresh, assignmentScope]);

  const timelineView = useMemo(() => result && !isEditing && (
    sections.length > 0 && (
      <div className="space-y-4">
        <div className="section-heading">
          <h2 className="text-xs uppercase tracking-wide text-accent font-bold mb-0 flex items-center gap-4">
            Timeline Segmentation
          </h2>
          <div className="section-actions">
            <Button type="button" disabled={revisionBusy || (!file && !currentRunId)} title={`Uses ${REFINE_COST} credits`} onClick={() => void handleRefine('sections')}>
              {SCOPED_REVISIONS.sections.label}
            </Button>
            <CopyBadge onCopyError={setError}
              text={sections
                .map(
                  (s) =>
                    `[${s.startTime}] ${s.type}: ${s.description}`,
                )
                .join("\n")}
              label="Copy All Segments"
            />
            <span className="text-sm font-mono text-dim uppercase tracking-widest">
              {sections.length} segments
            </span>
          </div>
        </div>
        <div className="grid gap-3">
          {sections.map((section, idx) => {
            const startSec = parseTimeToSeconds(section.startTime);
            const nextSec = sections[idx + 1]
              ? parseTimeToSeconds(sections[idx + 1].startTime)
              : duration;
            const segmentDuration = nextSec > startSec ? nextSec - startSec : 0;
            const isActiveSeg = playingSegmentIndex === idx;
            const instrumentList = section.instruments
              .split(",")
              .map((inst: string) => inst.trim())
              .filter(Boolean);
            const quickTagsOpen = quickTagsIdx === idx;

            return (
            <motion.div
              key={idx}
              data-segment-index={idx}
              initial={{ opacity: 0, x: -10 }}
              animate={{ opacity: 1, x: 0 }}
              transition={{ delay: idx * 0.04 }}
              className={cn("segment-card group", isActiveSeg && "segment-card--active")}
            >
              <div className="flex flex-col items-center gap-2">
                <span className="mono text-sm text-accent font-bold mb-1">
                  {section.startTime}
                </span>
                <Button
                  aria-label={`${activeSegment?.index === idx && isPlaying ? "Pause" : "Play"} segment ${idx + 1}`}
                  disabled={!audioUrl}
                  onClick={() => seekAndPlaySegment(idx)}
                  className={cn(
                    "w-10 h-10 rounded-full flex items-center justify-center transition-all group-hover:scale-110 active:scale-95",
                    activeSegment?.index === idx && isPlaying
                      ? "bg-accent text-bg-main"
                      : "bg-accent/10 text-accent hover:bg-accent hover:text-bg-main",
                  )}
                >
                  {activeSegment?.index === idx &&
                  isPlaying ? (
                    <Pause size={14} fill="currentColor" />
                  ) : (
                    <Play size={14} fill="currentColor" />
                  )}
                </Button>
              </div>
              <div className="segment-body space-y-2">
                <div className="segment-heading">
                  <div className="segment-title">
                    <h4 className="text-sm font-bold text-primary uppercase tracking-wider">
                      {section.type}
                    </h4>
                    {(duration > 0 || sections[idx + 1]) && segmentDuration > 0 && (
                      <span className="segment-duration-pill">
                        {section.startTime} – {formatTime(nextSec)} · {Math.round(segmentDuration)}s
                      </span>
                    )}
                    {(() => {
                      const conf =
                        swarmMeta?.segmentConfidence.find((c) => c.startTime === section.startTime) ??
                        swarmMeta?.segmentConfidence[idx];
                      if (!conf) return null;
                      return (
                        <span
                          className={`segment-confidence-badge segment-confidence-badge--${conf.level}`}
                          title={conf.reason || `Model confidence: ${conf.level}`}
                        >
                          {conf.level === 'high' ? 'High conf' : conf.level === 'medium' ? 'Med conf' : 'Low conf'}
                        </span>
                      );
                    })()}
                    {section.isUnsure && (
                      <div className="flex items-center gap-1.5 px-2 py-0.5 rounded bg-accent/5 border border-accent/25 text-accent text-sm font-bold uppercase tracking-widest animate-pulse">
                        <AlertCircle className="w-2.5 h-2.5" />{" "}
                        Identity uncertain
                      </div>
                    )}
                    {segmentDuration > 50 && (
                      <div className="flex items-center gap-1.5 px-2 py-0.5 rounded bg-rose-500/10 border border-rose-500/20 text-rose-500 text-sm font-bold uppercase tracking-widest animate-pulse">
                        <AlertTriangle className="w-2.5 h-2.5" />{" "}
                        LONG SEGMENT PLEASE SPLIT <button type="button" onClick={(e)=>{e.stopPropagation();const splitSec=currentTime>startSec+1&&currentTime<nextSec-1?Math.round(currentTime):Math.round((startSec+nextSec)/2);const nextSections=[...sections.slice(0,idx+1),{...section,startTime:formatTime(splitSec)},...sections.slice(idx+1)];const serialized=serializeAnnotation(nextSections,globalMetadata,research,audioQaIncomplete);commitAnnotationChange(serialized, `Split Segment ${idx + 1} at ${formatTime(splitSec)}`);}} className="ml-1.5 px-1.5 py-0.5 rounded bg-rose-500 text-white hover:bg-rose-600 transition-colors text-xs font-semibold">Split segment</button>
                      </div>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={(event) => {
                        event.stopPropagation();
                        const prefix = `Refine segment ${section.startTime}: `;
                        setUserFeedback(previous => {
                          if (previous.includes(prefix)) return previous;
                          const trimmed = previous.trim();
                          return trimmed ? `${trimmed}\n${prefix}` : prefix;
                        });
                        setResultTab('refine');
                        setTimeout(() => document.querySelector(".correction-panel")?.scrollIntoView({ behavior: "smooth", block: "center" }), 60);
                      }}
                      className="text-xs px-2 py-0.5 rounded bg-bg-card border border-border-subtle hover:border-accent/50 text-secondary hover:text-primary transition-colors"
                    >
                      Refine
                    </button>
                    <button
                      type="button"
                      disabled={revisionBusy}
                      onClick={(event) => {
                        event.stopPropagation();
                        setSurgicalFeedback("");
                        setSurgicalIndex(previous => (previous === idx ? null : idx));
                      }}
                      className="text-xs px-2 py-0.5 rounded bg-bg-card border border-border-subtle hover:border-accent/50 text-secondary hover:text-primary transition-colors inline-flex items-center gap-1"
                    >
                      <Scissors size={11} aria-hidden="true" />
                      Clip Refine
                    </button>
                  </div>
                  {section.vibe && (
                    <span className="text-sm px-2 py-0.5 rounded bg-accent/10 text-accent/80 border border-accent/20">
                      {section.vibe}
                    </span>
                  )}
                </div>
                <p className="text-xs text-primary leading-relaxed font-medium">
                  {section.description}
                </p>
                <DescriptionRevision runId={currentRunId} forceFresh={forceFresh} assignmentScope={assignmentScope.trim()} onCache={setCacheReport} source={result} fieldId={proseFields.find(field=>field.label===`Section ${idx+1}: Narrative Description` || field.label===`Section ${idx+1}: Description`)?.id} label={`Segment ${idx+1} at ${section.startTime}`} model={writingModel} disabled={revisionBusy} onBusy={setIsHumanizing} onApply={applyWordingResult} />
                {surgicalIndex === idx && (
                  <div
                    className="surgical-refine-box"
                    onClick={(event) => event.stopPropagation()}
                  >
                    <div className="flex items-center justify-between gap-2 mb-1.5">
                      <span className="text-xs font-semibold text-accent">
                        Clip Refine — Segment {idx + 1} ({section.startTime})
                      </span>
                      <span className="text-[11px] text-dim">
                        Sends only [start-5s .. end+5s] WAV clip
                      </span>
                    </div>
                    {!decodedAudioRef.current ? (
                      <div className="space-y-2">
                        <p className="field-hint">
                          Clip buffer is unavailable (large file or missing audio). Use the full Refine panel below.
                        </p>
                        <Button
                          disabled={isSurgicalBusy}
                          onClick={() => {
                            setSurgicalIndex(null);
                            setSurgicalFeedback("");
                          }}
                        >
                          Close
                        </Button>
                      </div>
                    ) : (
                      <>
                        <textarea
                          aria-label={`Clip refinement instructions for segment ${idx + 1}`}
                          value={surgicalFeedback}
                          onChange={(event) => setSurgicalFeedback(event.target.value)}
                          placeholder="e.g., Clarify synth pluck vs muted guitar, or shift start to 1:16."
                          rows={2}
                          disabled={revisionBusy}
                        />
                        <div className="flex items-center gap-2 mt-2">
                          <Button
                            variant="primary"
                            disabled={!surgicalFeedback.trim() || revisionBusy}
                            onClick={() => void handleSurgicalRefine(idx)}
                          >
                            {isSurgicalBusy ? "Refining clip…" : "Update only this segment"}
                          </Button>
                          <Button
                            disabled={isSurgicalBusy}
                            onClick={() => {
                              setSurgicalIndex(null);
                              setSurgicalFeedback("");
                            }}
                          >
                            Cancel
                          </Button>
                        </div>
                      </>
                    )}
                  </div>
                )}
                {section.melody && (
                  <div className="bg-bg-card p-3 rounded border-l-2 border-accent/20 relative group/melody">
                    <p className="text-sm uppercase text-accent/60 font-bold mb-1 tracking-wider">
                      Melody
                    </p>
                    <p className="text-sm text-primary italic">
                      {section.melody}
                    </p>
                  </div>
                )}
                <div className="instrument-pills-wrap">
                  {instrumentList.map((inst: string, i: number) => (
                    <span key={`${inst}-${i}`} className="instrument-pill">
                      <span>{inst}</span>
                      <button
                        type="button"
                        className="instrument-pill-remove"
                        aria-label={`Remove ${inst}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleToggleSegmentInstrument(idx, inst);
                        }}
                      >
                        ×
                      </button>
                    </span>
                  ))}
                  <button
                    type="button"
                    className="quick-tags-toggle"
                    aria-expanded={quickTagsOpen}
                    onClick={(e) => {
                      e.stopPropagation();
                      setQuickTagsIdx(prev => prev === idx ? null : idx);
                    }}
                  >
                    {quickTagsOpen ? 'Close picker' : '+ Instrument / Technique'}
                  </button>
                </div>
                {quickTagsOpen && (
                  <SegmentInstrumentPicker
                    segmentIndex={idx}
                    currentInstruments={instrumentList}
                    disabled={revisionBusy}
                    onToggleInstrument={(name) => handleToggleSegmentInstrument(idx, name)}
                    onInsertTechniqueNote={(techniqueLabel, instrumentName) =>
                      handleInsertTechniqueNote(idx, techniqueLabel, instrumentName)
                    }
                    onRefineWithTechnique={(techniqueLabel, instrumentName) =>
                      launchClipRefineForSegment(
                        idx,
                        `Verify and integrate ${techniqueLabel.toLowerCase()} playing technique${instrumentName ? ` on ${instrumentName}` : ''} cleanly in this segment.`,
                      )
                    }
                    onClose={() => setQuickTagsIdx(null)}
                  />
                )}

                <div className="pt-3 mt-3 border-t border-border-dim flex flex-wrap gap-2 items-center">
                  <span className="text-sm uppercase tracking-widest text-primary font-bold mr-1">
                    Copy:
                  </span>
                  <CopyBadge onCopyError={setError}
                    text={section.startTime}
                    label="Time"
                  />
                  <CopyBadge onCopyError={setError}
                    text={section.description}
                    label="Description"
                  />
                  <CopyBadge onCopyError={setError}
                    text={
                      section.instruments.endsWith(",")
                        ? section.instruments
                        : `${section.instruments}${section.instruments ? "," : ""}`
                    }
                    label="Instruments"
                  />
                  {section.vibe && (
                    <CopyBadge onCopyError={setError}
                      text={section.vibe}
                      label="Vibe"
                    />
                  )}
                  {section.melody && (
                    <CopyBadge onCopyError={setError}
                      text={section.melody}
                      label="Melody"
                    />
                  )}
                </div>
              </div>
            </motion.div>
            );
          })}
        </div>
      </div>
    )
  ), [result, isEditing, sections, duration, activeSegment?.index, playingSegmentIndex, quickTagsIdx, isPlaying, audioUrl,
      seekAndPlaySegment, proseFields, writingModel, revisionBusy, applyWordingResult, forceFresh, assignmentScope,
      swarmMeta, surgicalIndex, surgicalFeedback, isSurgicalBusy, file, globalMetadata,
      research, audioQaIncomplete, commitAnnotationChange, handleToggleSegmentInstrument, handleInsertTechniqueNote, launchClipRefineForSegment, currentTime, handleRefine, REFINE_COST]);

  const currentStage = stageIndexForMessage(analysisStage);
  const uploadPercent = analysisStage.match(/Uploading audio.*?(\d+)%/)?.[1];
  const resultTabCounts = {
    timeline: sections.length,
    matrix: matrixCount,
    diff: diffChangeCount,
    refine: 0,
    sources: research?.sources.length ?? 0,
    raw: 0,
  };

  function handleResultTabKey(event: ReactKeyboardEvent<HTMLButtonElement>, index: number) {
    const positions: Record<string, number | undefined> = {
      ArrowLeft: (index - 1 + RESULT_TABS.length) % RESULT_TABS.length,
      ArrowRight: (index + 1) % RESULT_TABS.length,
      Home: 0,
      End: RESULT_TABS.length - 1,
    };
    const target = positions[event.key];
    if (target === undefined) return;
    event.preventDefault();
    const next = RESULT_TABS[target].id;
    setResultTab(next);
    document.getElementById(`result-tab-${next}`)?.focus();
  }

  return (
    <div className={cn("app-shell", view === "workspace" && "studio-shell")}>
      <Header view={view} onNavigate={setView} isAdmin={isAdmin} onOpenCommandPalette={() => setCommandPaletteOpen(true)} />
      <div className={cn("page-title", view === 'workspace' && "studio-title")}>
        <h1>{view === 'workspace' ? 'Music Studio' : view === 'archive' ? 'Library' : 'Guidelines'}</h1>
        {view === 'workspace' && (
          <div className="annotation-mode-picker" role="group" aria-label="Choose annotation workflow">
            <Button aria-pressed={!manualMode} disabled={revisionBusy} onClick={() => setManualMode(false)}>
              <Sparkles aria-hidden="true" /> Automatic annotation
            </Button>
            <Button aria-pressed={manualMode} disabled={revisionBusy} onClick={() => setManualMode(true)}>
              <PencilLine aria-hidden="true" /> Manual annotation
            </Button>
          </div>
        )}
      </div>
      {storageNotice?.unavailable && (
        <div role="status" className="service-notice service-notice--storage">
          <p>
            <strong>Storage unavailable.</strong>{' '}
            {storageNotice.message || 'Cloud storage is temporarily unavailable.'}{' '}
            Local audio playback, waveform review, editing, and saved annotations remain available.
            {storageNotice.retryAt && storageNotice.retryAt > Date.now()
              ? ` Next automatic check at ${new Date(storageNotice.retryAt).toLocaleTimeString()}.`
              : ''}
          </p>
          <Button
            variant="secondary"
            onClick={() => {
              void statusPollerRef.current?.trigger('mutation');
              void pendingPollerRef.current?.trigger('mutation');
            }}
          >
            Retry now
          </Button>
        </div>
      )}
      {view === 'workspace' && serviceReady === false && !activeMode?.requiresNeonKey && !storageNotice?.unavailable && <p className="service-notice">Standard analysis is unavailable. Ask the project owner to check the studio analysis service.</p>}
      {error && (view !== 'workspace' || manualMode) && <div role="alert" className="error-notice">{error}</div>}
      {view === "guidelines" && <AnnotationGuidelines onOpenStudio={() => setView("workspace")} />}
      {view === 'archive' && <SectionContainer className="document-view"><RunHistory admin={isAdmin} onExport={account => setBatchExport({ filters:account ? { accounts:[account] } : {} })} />{isAdmin && <ExportManagement refresh={batchExport === null} open={seed => setBatchExport(seed ?? {})} />}<h2>Saved annotations</h2><p>Annotations are saved in this browser. Unannotated imports expire after 24 hours. Successful analysis removes the stored audio and keeps the annotation.</p>
        <div className="library-search-bar" role="search">
          <Search size={16} className="text-dim" aria-hidden="true" />
          <input
            type="search"
            aria-label="Filter saved annotations and team library"
            placeholder="Filter tracks by title or genre tag…"
            value={libraryQuery}
            onChange={e => setLibraryQuery(e.target.value)}
          />
          {libraryQuery && (
            <Button variant="text" aria-label="Clear search" onClick={() => setLibraryQuery('')}>
              <X size={14} />
            </Button>
          )}
        </div>
        {filteredArchive.length === 0 ? <p className="archive-empty">{archive.length === 0 ? 'No saved annotations yet.' : 'No saved annotations match your search.'}</p> : filteredArchive.map(item => <article className="archive-row" key={item.id}><div><h3>{item.name}</h3><p>{new Date(item.date).toLocaleString()}</p>{item.audioPath && item.text === IMPORTED_TRACK_NOTE && <p>Expires {new Date(item.expiresAt ?? importedAudioExpiresAt(item.date)).toLocaleString()}</p>}</div><div className="archive-actions"><Button disabled={revisionBusy} onClick={()=>openSaved(item)}><FileAudio />{item.audioPath?'Open & play':'Open annotation'}</Button>{item.text !== IMPORTED_TRACK_NOTE && <Button onClick={async()=>{try{(await import('./utils/pdfGenerator')).exportSavedPDF(item.name,item.text,item.date);}catch{setError('PDF export failed. Please retry.');}}}><Download/>Export PDF</Button>}{item.audioPath&&<a className="aces-button aces-button--secondary" href={'/api/audio?path='+encodeURIComponent(item.audioPath)} download={item.name}>Download audio</a>}</div></article>)}
        {supabaseEnabled && (
          <section className="team-library-section" aria-label="Team Library and Gold Exemplars">
            <div className="team-library-header">
              <div>
                <h3>Team Library &amp; Gold Exemplars</h3>
                <p className="field-hint">Shared finalized annotations synced with Supabase pgvector for continuous swarm retrieval.</p>
              </div>
              <div className="team-library-filters" role="group" aria-label="Filter team library">
                <BatchExportButton onClick={() => setBatchExport({ filters:{ title:libraryQuery || undefined, goldOnly:libraryFilter === 'gold' } })} />
                <Button variant={libraryFilter === 'all' ? 'primary' : 'secondary'} onClick={() => setLibraryFilter('all')}>All</Button>
                <Button variant={libraryFilter === 'gold' ? 'primary' : 'secondary'} onClick={() => setLibraryFilter('gold')}>
                  <Award size={14} aria-hidden="true" /> Gold only
                </Button>
              </div>
            </div>
            {filteredTeamLibrary.length === 0 ? (
              <p className="archive-empty">{teamLibrary.length === 0 ? 'No finalized Supabase runs found yet.' : 'No Supabase runs match your search.'}</p>
            ) : (
              filteredTeamLibrary.map(run => (
                <article className="archive-row" key={run.id}>
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <h3>{run.trackName}</h3>
                      {run.isGold && (
                        <span className="gold-badge"><Award size={12} aria-hidden="true" /> Gold</span>
                      )}
                      {run.isEvalHoldout && (
                        <span className="holdout-badge">Holdout</span>
                      )}
                      <span className="text-xs text-dim">
                        Edit rate: {(run.editDistanceRatio * 100).toFixed(0)}%
                      </span>
                    </div>
                    <p>{new Date(run.createdAt).toLocaleString()}{isAdmin && ` · Finalized by ${run.finalizedBy || "Not recorded"}`}</p>
                    {run.genreTags.length > 0 && (
                      <p className="field-hint">{run.genreTags.join(' · ')}</p>
                    )}
                  </div>
                  <div className="archive-actions">
                    <Button
                      disabled={revisionBusy}
                      onClick={() => {
                        audioRef.current?.pause();
                        setFile(null);
                        setAudioUrl(null);
                        importedSource.current = null;
                        currentArchiveId.current = null;
                        currentDraftId.current = null;
                        setDuration(run.audioDurationSec || 0);
                        setCurrentRunId(run.runId);
                        setInitialAiDraft(run.finalOutput);
                        setRevisionHistory([{ id: `rev-${Date.now()}-lib`, label: 'Loaded from Library', timestamp: Date.now(), text: run.finalOutput }]);
                        setResult(run.finalOutput);
                        setSwarmMeta(null);
                        setCacheReport(null);
                        setResultTab('timeline');
                        setQuickTagsIdx(null);
                        setFinalizedResult(null);
                        setFinalizedText(run.finalOutput);
                        setIsEditing(false);
                        setManualMode(false);
                        parseSections(run.finalOutput);
                        setView('workspace');
                        setError(null);
                      }}
                    >
                      Open in Studio
                    </Button>
                    {isAdmin && (
                      <>
                        <Button
                          onClick={async () => {
                            try {
                              await toggleGoldStatus(run.id, { isGold: !run.isGold });
                              const res = await fetchTeamLibrary({ limit: 50, goldOnly: libraryFilter === 'gold' });
                              setTeamLibrary(res.runs);
                            } catch (err) {
                              setError(err instanceof Error ? err.message : 'Could not update Gold status.');
                            }
                          }}
                        >
                          {run.isGold ? 'Unmark Gold' : 'Mark Gold'}
                        </Button>
                        <Button
                          onClick={async () => {
                            try {
                              await toggleGoldStatus(run.id, { isEvalHoldout: !run.isEvalHoldout });
                              const res = await fetchTeamLibrary({ limit: 50, goldOnly: libraryFilter === 'gold' });
                              setTeamLibrary(res.runs);
                            } catch (err) {
                              setError(err instanceof Error ? err.message : 'Could not update holdout status.');
                            }
                          }}
                        >
                          {run.isEvalHoldout ? 'Remove Holdout' : 'Eval Holdout'}
                        </Button>
                      </>
                    )}
                  </div>
                </article>
              ))
            )}
          </section>
        )}
      </SectionContainer>}
      {view === 'workspace' && isAdmin && <AdminPaidModelControl status={paidModelStatus} onChange={setPaidModelStatus}
        disabled={revisionBusy} />}
      {view === 'workspace' && isAdmin && <AdminGeminiKeyControl disabled={revisionBusy} onSelectionChange={loadStatus} />}
      {view === 'workspace' && isAdmin && <AdminMusicCache />}
      {view === 'workspace' && isAdmin && <SwarmEvolutionPanel disabled={revisionBusy} />}
      {view === 'workspace' && (
        <details className="analysis-options">
          <summary>Cache options</summary>
          <fieldset className="settings-options" disabled={revisionBusy}>
            <label className="toggle-row"><span>Force fresh analysis and revisions</span><input type="checkbox" checked={forceFresh} onChange={event=>setForceFresh(event.target.checked)}/></label>
            <label className="admin-key-field">Assignment identifier (optional)
              <input value={assignmentScope} maxLength={120} onChange={event=>setAssignmentScope(event.target.value)}/>
            </label>
            <p className="field-hint">Use a separate identifier or force fresh processing for independent evaluations.</p>
          </fieldset>
        </details>
      )}
      {view === 'workspace' && cacheReport && <CacheInformation report={cacheReport} />}
      {view === 'workspace' && pendingAnnotation && !pendingIsOpen && (
        <div className="service-notice">
          <p><strong>{pendingAnnotation.trackName}</strong> is waiting to be finalized.</p>
          <Button disabled={revisionBusy} onClick={reviewPending}>Review pending annotation</Button>
        </div>
      )}
      <main
        id="workspace"
        className={cn("studio-workspace", !manualMode && "studio-workspace--automatic")}
        aria-label="Music Studio workspace"
        hidden={view !== 'workspace'}
      >
      <ManualMode
        modePicker={modePicker}
        cacheOptions={{forceFresh,assignmentScope:assignmentScope.trim()}}
        onCache={setCacheReport}
        needsFinalization={needsFinalization}
        beforeGenerate={allowGeneration}
        onGenerationBlocked={handleGenerationBlocked}
        swarmMode={paidModelStatus ? activeMode?.id : undefined}
        listeningModel={activeMode?.requiresNeonKey ? GEMINI_NEON_MODEL : writingModel}
        writingModel={writingModel}
        active={manualMode && view === 'workspace'}
        marksRequest={manualMarks}
        playerMarks={splitMarkers}
        file={file}
        duration={duration}
        currentTime={currentTime}
        onSeek={seekTo}
        onPlaySection={(start, end) => {
          const audio = audioRef.current;
          if (!audio || !Number.isFinite(start) || end <= start) return;
          audio.playbackRate = 0.5;
          audio.currentTime = start;
          setActiveSegment({start, end, index: -1});
          audio.play().catch(() => setError("Playback could not start. Try another audio file."));
        }}
        onBusy={setIsProcessing}
        onDraftReady={(text, runId, draftId) => {
          currentArchiveId.current = null;
          currentDraftId.current = draftId ?? null;
          if (draftId) rememberPending({ id: draftId, runId, text, trackName: file?.name || 'Untitled annotation', duration });
          setCurrentRunId(runId);
          setInitialAiDraft(text);
          setSwarmMeta(null);
          setCacheReport(null);
          setResult(text);
          setFinalizedResult(null);
          setFinalizedText(null);
          parseSections(text);
          setRevisionHistory([{id: crypto.randomUUID(), label: 'Manual annotation', timestamp: Date.now(), text}]);
          saveAnnotation(text, file, duration, null, runId);
        }}
        onComplete={() => {
          setIsEditing(true);
          setEditTab('form');
          setManualMode(false);
        }}
        renderPlayer={(manualStarts, canMark) => (
          <div className="player-section">
            <MusicPlayer guided={manualMode} markersActionLabel="Use in specific timestamps" linkImport={
              <form onSubmit={event => { event.preventDefault(); void importSpotify(); }}>
                <label htmlFor="spotify-link">Spotify track link</label>
                <div className="track-link-controls">
                  <input id="spotify-link" type="url" value={spotifyLink} placeholder="https://open.spotify.com/track/…" onChange={event => setSpotifyLink(event.target.value)} disabled={importing || isProcessing || isRefining || isHumanizing} required />
                  <Button type="submit" disabled={!spotifyLink.trim() || !rightsConfirmed || importing || isProcessing || isRefining || isHumanizing}>{importing ? 'Importing…' : 'Import track'}</Button>
                </div>
                <p className="field-hint">Loads a matched recording into the player. Check the version before analyzing. Unannotated imports expire after 24 hours.</p>
                <label className="import-permission"><input type="checkbox" checked={rightsConfirmed} disabled={importing || isProcessing || isRefining || isHumanizing} onChange={event => setRightsConfirmed(event.target.checked)} />I have permission to download and analyze this recording.</label>
              </form>
            } importStatus={importing && <div className="track-import-status" role="status">
              <p>{importProgress.stage}{importProgress.percent !== null ? ` · ${importProgress.percent}%` : '…'}</p>
              <progress aria-label={importProgress.stage} max={100} value={importProgress.percent ?? undefined} />
            </div>} onPrevSegment={!manualMode && sections.length>0?()=>{const idx=activeSegment?activeSegment.index:Math.max(0,sections.reduce((acc,s,i)=>parseTimeToSeconds(s.startTime)<=currentTime+0.5?i:acc,0));const target=Math.max(0,idx-1);if(activeSegment?.index===target&&audioRef.current){audioRef.current.currentTime=parseTimeToSeconds(sections[target].startTime);}else{seekAndPlaySegment(target);}}:undefined} onNextSegment={!manualMode && sections.length>0?()=>{const idx=activeSegment?activeSegment.index:Math.max(0,sections.reduce((acc,s,i)=>parseTimeToSeconds(s.startTime)<=currentTime+0.5?i:acc,0));const target=Math.min(sections.length-1,idx+1);if(activeSegment?.index===target&&audioRef.current){audioRef.current.currentTime=parseTimeToSeconds(sections[target].startTime);}else{seekAndPlaySegment(target);}}:undefined} markers={manualMode ? manualStarts : splitMarkers} onMark={time=>{
              if (!Number.isFinite(time) || !duration || time < 0 || time >= duration) return;
              const second = Math.floor(time);
              if (manualMode) {
                if (canMark && !isProcessing && !importing) setManualMarks(previous => ({id: previous.id + 1, times: [second]}));
                return;
              }
              const next = [...new Set([...splitMarkers, second])].sort((a, b) => a - b);
              setSplitMarkers(next);
              setAccurateData(previous => ({ ...previous, timestamps: [...new Set([0, ...next])].map(formatTime).join(', ') }));
            }} onRemoveMarker={time=>{const next=splitMarkers.filter(value=>value!==time);setSplitMarkers(next);const withZero=[...new Set([0,...next])].sort((a,b)=>a-b);setAccurateData(previous=>({...previous,timestamps:withZero.map(formatTime).join(', ')}));}} onClearMarkers={()=>{setSplitMarkers([]);setAccurateData(previous=>({...previous,timestamps:'0:00'}));}} onUseMarkers={()=>{
              const times=[...new Set([0,...splitMarkers])].sort((a,b)=>a-b).map(formatTime);
              setAccurateData(previous=>{
                const existing=previous.timestamps.trim();
                const present=new Set(existing.match(/\b\d+:\d{2}\b/g) || []);
                const added=times.filter(time=>!present.has(time));
                return {...previous,timestamps:existing+(existing && added.length ? ', ' : '')+added.join(', ')};
              });
              setGuidanceDialog("form");
            }} file={file} audioUrl={audioUrl} audioRef={audioRef} currentTime={currentTime} duration={duration} isPlaying={isPlaying} volume={volume} onFile={handleFileSelection} onSeek={seekTo} onToggle={togglePlay} onVolume={setVolume} onReset={reset} onTimeUpdate={handleTimeUpdate} onLoadedMetadata={handleLoadedMetadata} onPlaying={setIsPlaying} onError={setError} fingerprint={acousticFingerprint} onFingerprint={setAcousticFingerprint} onAudioDecoded={buf => { decodedAudioRef.current = buf; }} segments={manualMode ? [] : sections} activeSegment={activeSegment} onSegmentBoundaryChange={!manualMode && result && !isEditing ? handleSegmentBoundaryChange : undefined} onRegionLoop={!manualMode ? handleRegionLoop : undefined} busy={revisionBusy}/>
          </div>
        )}
      />
        <section className="settings-panel" aria-labelledby="analysis-settings-title" hidden={manualMode}>
          <div className="settings-heading">
            <Settings size={18} aria-hidden="true" />
            <h2 id="analysis-settings-title">Analysis settings</h2>
          </div>

          {modePicker}

          <div className="settings-actions">
            <Button
              variant="primary"
              className="generate-button"
              disabled={revisionBusy || (!canAnalyze && !needsFinalization)}
              aria-busy={isProcessing}
              onClick={() => void handleProcess()}
            >
              {isProcessing ? <Activity aria-hidden="true" /> : <Sparkles aria-hidden="true" />}
              {isProcessing ? 'Analyzing…' : result ? 'Analyze again' : 'Analyze track'}
            </Button>
            {runCostEstimate && <div className="run-estimate-row" aria-label="Estimated analysis cost">
              <span>Estimated analysis cost</span>
              <span className="run-estimate-cost">{runCostEstimate}</span>
            </div>}
          </div>

          <Button className="guidance-button" disabled={revisionBusy} onClick={() => setGuidanceDialog("form")}>
            <PencilLine aria-hidden="true" />
            {hasGuidance ? 'Edit listening guidance' : 'Add listening guidance'}
            {hasGuidance && <span className="status-dot" />}
          </Button>

          <details className="analysis-options">
            <summary>More settings <ChevronDown aria-hidden="true" /></summary>
            <fieldset className="settings-options" disabled={revisionBusy}>
              <label className="toggle-row"><span>Simple language</span><input type="checkbox" checked={isSimplified} onChange={e => setIsSimplified(e.target.checked)} /></label>
              <label className="toggle-row"><span>Detailed segmentation</span><input type="checkbox" checked={isHighAccuracy} onChange={e => setIsHighAccuracy(e.target.checked)} /></label>
              <p className="field-hint">Natural writing is automatic.</p>
            </fieldset>
          </details>

          <details className="credit-details">
            <summary>{credits} local credits</summary>
            <Button variant="text" onClick={handleResetCredits}><RotateCcw aria-hidden="true" /> Reset credits</Button>
          </details>
        </section>

        <section className="output-column" aria-labelledby="annotation-output-title" hidden={manualMode}>
          <div className="hardware-card annotation-panel">
            <header className="annotation-toolbar">
              <div className="annotation-heading">
                <ListMusic size={20} aria-hidden="true" />
                <h2 id="annotation-output-title">Annotations</h2>
              </div>
              {result && !isProcessing && (
                <div className="annotation-actions">
                  <Button
                    onClick={handleToggleEditing}
                    disabled={revisionBusy}
                    variant={isEditing ? 'primary' : 'secondary'}
                  >
                    {isEditing ? <CheckCircle2 aria-hidden="true" /> : <PencilLine aria-hidden="true" />}
                    {isEditing ? "Save changes" : "Edit"}
                  </Button>
                  <Button
                    onClick={() => void copyToClipboard(annotationText + researchAsMarkdown(research))}
                    className={cn(copiedFull && "text-green-500")}
                  >
                    {copiedFull ? <CheckCircle2 aria-hidden="true" /> : <Copy aria-hidden="true" />}
                    {copiedFull ? "Copied" : "Copy"}
                  </Button>
                  <Button onClick={async () => {
                    try {
                      const { generatePDF } = await import("./utils/pdfGenerator");
                      generatePDF(file?.name || "audio_transcription", formatTime(duration), globalMetadata, sections, research);
                    } catch {
                      setError("PDF export failed. Please retry.");
                    }
                  }}>
                    <Download aria-hidden="true" /> Export PDF
                  </Button>
                </div>
              )}
            </header>

            <div className="annotation-content">
              {error && <div className="annotation-error">
                <p role="alert"><AlertCircle size={17} aria-hidden="true" /> {error}</p>
                <Button variant="text" onClick={() => setError(null)}>Dismiss</Button>
              </div>}
              {(isProcessing || isRefining) && !manualMode && (
                <section className="analysis-progress-panel" aria-label="Annotation progress">
                  <div className="analysis-progress-heading">
                    <div className="analysis-progress-title">
                      <AcesDistortionLoader variant="compact" />
                      <strong>{isRefining ? 'Refining annotation' : 'Analyzing track'}</strong>
                    </div>
                    <time aria-label="Elapsed time">{formatTime(elapsedSeconds)}</time>
                  </div>
                  <p role="status">{analysisStage}</p>
                  <ol className="analysis-stage-track" aria-label="Processing stages">
                    {ANALYSIS_STAGES.map((label, index) => (
                      <li
                        key={label}
                        aria-current={index === currentStage ? 'step' : undefined}
                        className={index < currentStage ? 'complete' : undefined}
                      >
                        {index < currentStage && <CheckCircle2 size={12} aria-hidden="true" />}
                        {label}
                      </li>
                    ))}
                  </ol>
                  <div
                    className="analysis-meter"
                    role="progressbar"
                    aria-label="Current operation"
                    aria-valuenow={uploadPercent === undefined ? undefined : Number(uploadPercent)}
                    aria-valuetext={analysisStage}
                  >
                    <span className={uploadPercent === undefined ? 'indeterminate' : 'determinate'} style={uploadPercent === undefined ? undefined : { width: `${uploadPercent}%` }} />
                  </div>
                  <small>{elapsedSeconds > 90 ? 'Taking longer than usual. You can keep listening while you wait.' : 'You can keep listening while the annotation runs.'}</small>
                </section>
              )}
              {isProcessing && annotationPreview && (
                <section aria-label="Annotation draft" className="markdown-body">
                  <h3>Annotation draft</h3>
                  <AnnotationMarkdown text={splitResearch(annotationPreview).annotation} />
                </section>
              )}
              {audioQaIncomplete && !isProcessing && (
                <p className="small muted mb-4" role="status">Draft · audio QA incomplete</p>
              )}
              <AnimatePresence mode="wait">
                {isProcessing ? null : result ? (
                  isEditing ? (
                    <motion.div
                      initial={{ opacity: 0 }}
                      animate={{ opacity: 1 }}
                      key="editing"
                      className="h-full flex flex-col space-y-6"
                    >
                      <div className="flex gap-2 border-b border-border-dim pb-4">
                        <Button
                          disabled={isHumanizing}
                          onClick={() => { if (editTab === "raw") parseSections(result || ""); setEditTab("form"); }}
                          className={cn(
                            "px-4 py-2 text-sm font-bold uppercase tracking-widest border transition-all rounded",
                            editTab === "form"
                              ? "bg-accent/10 border-accent/30 text-accent"
                              : "bg-transparent border-border-dim text-dim hover:border-border-dim hover:text-primary"
                          )}
                        >
                          Form Editor
                        </Button>
                        <Button
                          disabled={isHumanizing}
                          onClick={() => {
                            if (editTab === "form") setResult(serializeAnnotation(sections, globalMetadata, research, audioQaIncomplete));
                            setEditTab("raw");
                          }}
                          className={cn(
                            "px-4 py-2 text-sm font-bold uppercase tracking-widest border transition-all rounded",
                            editTab === "raw"
                              ? "bg-accent/10 border-accent/30 text-accent"
                              : "bg-transparent border-border-dim text-dim hover:border-border-dim hover:text-primary"
                          )}
                        >
                          Raw Editor
                        </Button>
                      </div>

                      {editTab === "raw" ? (
                        <div className="flex-1 min-h-[400px]">
                          <textarea
                            aria-label="Raw annotation"
                            value={annotationText}
                            onChange={(e) => setResult(attachResearch(e.target.value, research, audioQaIncomplete))}
                            className="w-full h-full min-h-[400px] bg-transparent text-primary p-0 focus:outline-none mono text-sm resize-none"
                            spellCheck={false}
                          />
                        </div>
                      ) : (
                        <div className="matrix-editor">
                          <h2>Timeline Segmentation</h2>
                          {sections.map((section, index) => (
                            <section className="matrix-editor-card" key={index} aria-label={`Edit segment ${index + 1}`}>
                              <h3>Segment {index + 1}</h3>
                              {([
                                ["startTime", "Start time"], ["type", "Section type"],
                                ["description", "Narrative description"], ["instruments", "Instruments"],
                                ["vibe", "Vibe tags"], ["melody", "Melody"],
                              ] as const).map(([key, label]) => {
                                const change = (value: string) => setSections(previous => previous.map((item, i) => {
                                  if (i !== index) return item;
                                  const next = { ...item, [key]: value };
                                  return { ...next, isUnsure: isSectionUnsure(next.instruments, next.description) };
                                }));
                                const props = {
                                  value: key === "type" && index === sections.length - 1 ? "outro" : section[key],
                                  disabled: revisionBusy || (key === "type" && index === sections.length - 1),
                                  className: "w-full bg-bg-card border border-border-dim rounded px-4 py-2.5 text-sm",
                                  onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => change(event.target.value),
                                };
                                return (
                                  <div key={key}>
                                    <label className="editor-label block">
                                      {label}
                                      {key === "description" ? <textarea {...props} rows={4} /> : <input {...props} />}
                                    </label>
                                    {key === "description" && (
                                      <DescriptionRevision
                                        source={`- **Start Time:** ${section.startTime}\n- **Narrative Description:** ${section.description}`}
                                        fieldId="f0" label={`Segment ${index + 1} at ${section.startTime}`}
                                        model={writingModel} disabled={revisionBusy} onBusy={setIsHumanizing}
                                        onApply={text => {
                                          const field = musicProseFields(text)[0];
                                          if (field) change(field.text);
                                        }}
                                      />
                                    )}
                                  </div>
                                );
                              })}
                            </section>
                          ))}
                          <h2>Global Musical Matrix</h2>
                          <p className="field-hint">Use detailed descriptions that explain every matching tag and the evidence behind it.</p>
                          {[
                            {
                              id: "genreEraScene",
                              label: "Genre, Era & Scene",
                              tagKey: "genreEraSceneTags",
                              descKey: "genreEraScene",
                              tagLabel: "Genre, Era & Scene Tags *",
                              descLabel: "Genre, Era & Scene *",
                              tagPlaceholder: "Examples: blues, electric blues, rock, 1990s (comma-separated)",
                              descPlaceholder: "Describe the genre, era or scene, and why...",
                              help: "What style does it sound like? Use familiar genre names. Add an era or scene only when supported."
                            },
                            {
                              id: "tempoRhythmGroove",
                              label: "Tempo, Rhythm & Groove",
                              tagKey: "tempoRhythmGrooveTags",
                              descKey: "tempoRhythmGroove",
                              tagLabel: "Tempo, Rhythm & Groove Tags *",
                              descLabel: "Tempo, Rhythm & Groove *",
                              tagPlaceholder: "Examples: mid-tempo, steady, swing, bouncy, offbeat accents (comma-separated)",
                              descPlaceholder: "Describe the tempo, rhythmic feel, and groove elements in detail...",
                              help: "State the tempo category in words and omit numeric BPM. Explain the beat, accents, and how the bass and drums work together."
                            },
                            {
                              id: "harmonyChordsKey",
                              label: "Harmony, Chords & Key",
                              tagKey: "harmonyChordsKeyTags",
                              descKey: "harmonyChordsKey",
                              tagLabel: "Harmony, Chords & Key Tags *",
                              descLabel: "Harmony, Chords & Key *",
                              tagPlaceholder: "Examples: repeating chords, blues chords, bright, tense (comma-separated)",
                              descPlaceholder: "Describe tonal stability, chord movement, harmonic color, and tension...",
                              help: "Do the chords repeat or change? Do they sound bright, dark, tense, or relaxed? Avoid guessing an exact key or chord sequence."
                            },
                            {
                              id: "instrumentation",
                              label: "Instrumentation",
                              tagKey: "instrumentationTags",
                              descKey: "instrumentation",
                              tagLabel: "Instrumentation Tags *",
                              descLabel: "Instrumentation *",
                              tagPlaceholder: "Examples: guitar, bass, drums, piano, horns (comma-separated)",
                              descPlaceholder: "Describe the role, contributions, and interplay of the instruments...",
                              help: "Explain every tagged part’s role. Distinguish male and female lead or backing vocals when clear, and describe their roles when the sound is ambiguous."
                            },
                            {
                              id: "playingStyle",
                              label: "Playing Style",
                              tagKey: "playingStyleTags",
                              descKey: "playingStyle",
                              tagLabel: "Playing Style Tags *",
                              descLabel: "Playing Style *",
                              tagPlaceholder: "Examples: strumming, picking, bending notes, gentle, loose (comma-separated)",
                              descPlaceholder: "Describe the performance qualities, techniques, or playing styles in detail...",
                              help: "How are the parts played? Listen for strumming, picking, bent notes, gentle playing, or a loose feel."
                            },
                            {
                              id: "wowFactor",
                              label: "Wow Factor",
                              tagKey: "wowFactorTags",
                              descKey: "wowFactor",
                              tagLabel: "Wow Factor Tags *",
                              descLabel: "Wow Factor (Optional)",
                              tagPlaceholder: "Examples: guitar solo, sudden pause, big chorus, spoken part (comma-separated)",
                              descPlaceholder: "Describe any highlights, surprises, or standout elements in detail...",
                              help: "What catches your ear? A solo, sudden pause, unusual sound, or a big chorus? Do not force a highlight."
                            },
                            {
                              id: "emotionVibeSetting",
                              label: "Emotion, Vibe & Setting",
                              tagKey: "emotionVibeSettingTags",
                              descKey: "emotionVibeSetting",
                              tagLabel: "Emotion, Vibe & Setting Tags *",
                              descLabel: "Emotion, Vibe & Setting *",
                              tagPlaceholder: "Examples: happy, sad, energetic, relaxed, nostalgic (comma-separated)",
                              descPlaceholder: "Describe the overall emotional tone, vibe, and ideal listening setting...",
                              help: "How does it feel: happy, sad, energetic, relaxed? What listening setting fits?"
                            },
                            {
                              id: "mix",
                              label: "Mix & Production",
                              tagKey: "mixTags",
                              descKey: "mix",
                              tagLabel: "Mix & Production Tags *",
                              descLabel: "Mix & Production *",
                              tagPlaceholder: "Examples: vocals up front, wide, echo, heavy bass (comma-separated)",
                              descPlaceholder: "Describe the spatial soundstage, panning, effects, and production style...",
                              help: "Which sounds are up front or in the background? Is there echo, heavy bass, or sound spread across both sides?"
                            },
                            {
                              id: "fidelity",
                              label: "Sonic Fidelity",
                              tagKey: "fidelityTags",
                              descKey: "fidelity",
                              tagLabel: "Sonic Fidelity Tags *",
                              descLabel: "Sonic Fidelity *",
                              tagPlaceholder: "Examples: clear, warm, muffled, noisy, distorted (comma-separated)",
                              descPlaceholder: "Describe the audio quality, fidelity characteristics, or styling choices...",
                              help: "Is the sound clear, warm, muffled, noisy, or distorted? Describe what you hear without guessing the equipment or studio."
                            },
                            {
                              id: "vocal",
                              label: "Vocal Expression",
                              tagKey: "vocalTags",
                              descKey: "vocal",
                              tagLabel: "Vocal Expression Tags *",
                              descLabel: "Vocal Expression *",
                              tagPlaceholder: "Examples: raspy, breathy, soft, shouting, spoken, harmonies (comma-separated)",
                              descPlaceholder: "Describe audible register, pitch range, timbre, phrasing, and delivery...",
                              help: "Is the voice raspy, breathy, soft, loud, spoken, or layered with harmonies? Use N/A if there is no voice."
                            },
                            {
                              id: "lyrics",
                              label: "Lyrical Evocation",
                              tagKey: "lyricsTags",
                              descKey: "lyrics",
                              tagLabel: "Lyrical Evocation Tags *",
                              descLabel: "Lyrical Evocation *",
                              tagPlaceholder: "Examples: love, heartbreak, relationship problems, loss, storytelling (comma-separated)",
                              descPlaceholder: "Summarize the lyrical theme or story in English…",
                              help: "Lyrics can be in any language. Use verified song sources when the words are unclear. Enter N/A for instrumental music."
                            }
                          ].map((cat) => (
                            <div
                              key={cat.id}
                              className="matrix-editor-card"
                            >
                              <div className="matrix-editor-fields space-y-4"><h3>{cat.label}</h3>
                                <div className="space-y-1.5">
                                  <label htmlFor={`${cat.id}-tags`} className="editor-label">
                                    Tags
                                  </label>
                                  <Input
                                    disabled={isHumanizing}
                                    id={`${cat.id}-tags`}
                                    type="text"
                                    value={(globalMetadata as any)[cat.tagKey] || ""}
                                    onChange={(e) =>
                                      setGlobalMetadata((prev) => ({
                                        ...prev,
                                        [cat.tagKey]: e.target.value,
                                      }))
                                    }
                                    placeholder={cat.tagPlaceholder}
                                    className="w-full bg-bg-card border border-border-dim rounded px-4 py-2.5 text-xs text-primary placeholder:text-primary focus:outline-none focus:border-accent/40 focus:bg-bg-card transition-all"
                                  />
                                </div>
                                <div className="space-y-1.5">
                                  <label htmlFor={`${cat.id}-description`} className="editor-label">
                                    Description
                                  </label>
                                  <textarea
                                    disabled={isHumanizing}
                                    id={`${cat.id}-description`}
                                    value={(globalMetadata as any)[cat.descKey] || ""}
                                    onChange={(e) =>
                                      setGlobalMetadata((prev) => ({
                                        ...prev,
                                        [cat.descKey]: e.target.value,
                                      }))
                                    }
                                    placeholder={cat.descPlaceholder}
                                    className="w-full bg-bg-card border border-border-dim rounded px-4 py-2.5 text-xs text-primary placeholder:text-primary focus:outline-none focus:border-accent/40 focus:bg-bg-card min-h-[110px] resize-y transition-all leading-relaxed"
                                  />
                                  <DescriptionRevision runId={currentRunId} forceFresh={forceFresh} assignmentScope={assignmentScope.trim()} onCache={setCacheReport} source={`${cat.label}: ${(globalMetadata as any)[cat.descKey] || ""}`} fieldId="f0" label={cat.label} model={writingModel} disabled={isHumanizing || isProcessing || isRefining || importing} onBusy={setIsHumanizing} onApply={text=>{const field=musicProseFields(text)[0];if(field)setGlobalMetadata(previous=>({...previous,[cat.descKey]:field.text}));}} />
                                </div>
                              </div>
                              <details className="field-guidance">
                                <summary>Writing guidance</summary>
                                <div className="text-sm text-dim font-medium leading-relaxed whitespace-pre-line">
                                  {cat.help}
                                </div>
                              </details>
                            </div>
                          ))}
                        </div>
                      )}
                    </motion.div>
                  ) : (
                    <motion.div
                      initial={{ opacity: 0 }}
                      animate={{ opacity: 1 }}
                      key="result"
                      className="annotation-results"
                    >
                      <div className="result-tabs" role="tablist" aria-label="Annotation views">
                        {RESULT_TABS.map(({ id, label }, index) => (
                          <button
                            key={id}
                            id={`result-tab-${id}`}
                            type="button"
                            role="tab"
                            aria-selected={resultTab === id}
                            aria-controls={`result-panel-${id}`}
                            tabIndex={resultTab === id ? 0 : -1}
                            className="result-tab"
                            onClick={() => setResultTab(id)}
                            onKeyDown={event => handleResultTabKey(event, index)}
                          >
                            {label}
                            {resultTabCounts[id] > 0 && <span className="result-tab-count">{resultTabCounts[id]}</span>}
                            {id === 'refine' && userFeedback.trim() && <span className="result-tab-dot result-tab-dot--active" aria-hidden="true" />}
                            {id === 'sources' && research && <span className={cn("result-tab-dot", research.status === 'grounded' ? "result-tab-dot--grounded" : "result-tab-dot--warn")} aria-hidden="true" />}
                          </button>
                        ))}
                      </div>
                      {humanizationNotice && <p className="field-hint" role="status">{humanizationNotice}</p>}
                      <section className="swarm-lint-bar" aria-label="Annotation quality, telemetry, and save">
                        {liveLintReport && (
                          <div className="swarm-lint-bar-top">
                            <div className="flex flex-wrap items-center gap-2">
                              <span
                                className={cn(
                                  "lint-score-pill",
                                  liveLintReport.score >= 90
                                    ? "lint-score-pill--good"
                                    : liveLintReport.score >= 75
                                      ? "lint-score-pill--mid"
                                      : "lint-score-pill--low",
                                )}
                              >
                                <CheckCircle2 size={13} aria-hidden="true" />
                                Lint {liveLintReport.score}/100
                              </span>
                              <span className="text-xs text-dim">
                                {liveLintReport.stats.errorCount} errors · {liveLintReport.stats.warningCount} warnings
                              </span>
                              {safeLintFixCount > 0 && (
                                <button
                                  type="button"
                                  disabled={revisionBusy}
                                  className="lint-fix-all-btn"
                                  onClick={handleLintAutoFixAll}
                                >
                                  <Wrench size={11} aria-hidden="true" />
                                  Fix all safe ({safeLintFixCount})
                                </button>
                              )}
                            </div>
                            <div className="flex flex-wrap items-center gap-2 text-xs text-dim">
                              {acousticFingerprint && (
                                <span>
                                  DSP: {acousticFingerprint.estimatedBpm.bpm ? `${acousticFingerprint.estimatedBpm.bpm} BPM · ` : ''}
                                  {acousticFingerprint.stereo.widthLabel} stereo · {acousticFingerprint.ending.type}
                                </span>
                              )}
                              {swarmMeta && (
                                <span className="inline-flex items-center gap-1 text-accent">
                                  <Sparkles size={12} aria-hidden="true" />
                                  {swarmMeta.swarmMode} · {swarmMeta.orchestratorModel} · v{swarmMeta.playbookVersion} · ~${swarmMeta.estimatedCostUsd.toFixed(3)}
                                </span>
                              )}
                            </div>
                          </div>
                        )}
                        {liveLintReport && liveLintReport.issues.length > 0 && (
                          <details className="swarm-lint-issues">
                            <summary className="text-xs cursor-pointer text-secondary">
                              Review {liveLintReport.issues.length} lint {liveLintReport.issues.length === 1 ? 'note' : 'notes'}
                            </summary>
                            <ul>
                              {liveLintReport.issues.map((issue, idx) => {
                                const fixInfo = describeLintFix(issue, acousticFingerprint);
                                return (
                                  <li key={`${issue.code}-${idx}`} className="lint-issue-row">
                                    <span className="lint-issue-copy">
                                      <strong>{issue.severity.toUpperCase()}</strong> [{issue.field}]: {issue.message}
                                    </span>
                                    <span className="lint-issue-actions">
                                      {fixInfo.canAutoFix && (
                                        <button
                                          type="button"
                                          disabled={revisionBusy}
                                          className="lint-fix-btn"
                                          onClick={() => handleLintAutoFix(issue)}
                                        >
                                          <Wrench size={11} aria-hidden="true" />
                                          {fixInfo.autoFixLabel}
                                        </button>
                                      )}
                                      {fixInfo.canClipRefine ? (
                                        <button
                                          type="button"
                                          disabled={revisionBusy}
                                          className="lint-fix-btn lint-fix-btn--ai"
                                          onClick={() =>
                                            launchClipRefineForSegment(issue.segmentIndex!, fixInfo.refinePrompt)
                                          }
                                        >
                                          <Scissors size={11} aria-hidden="true" />
                                          Clip Refine
                                        </button>
                                      ) : !fixInfo.canAutoFix ? (
                                        <button
                                          type="button"
                                          disabled={revisionBusy}
                                          className="lint-fix-btn lint-fix-btn--ai"
                                          onClick={() => {
                                            setUserFeedback(fixInfo.refinePrompt);
                                            setResultTab('refine');
                                          }}
                                        >
                                          Refine
                                        </button>
                                      ) : null}
                                    </span>
                                  </li>
                                );
                              })}
                            </ul>
                          </details>
                        )}
                        {swarmMeta && swarmMeta.calls.length > 0 && (
                          <details className="swarm-cost-details">
                            <summary>
                              Breakdown ({swarmMeta.calls.length} calls · {(swarmMeta.totalTokens.inputTokens + swarmMeta.totalTokens.outputTokens).toLocaleString()} tokens)
                            </summary>
                            <table className="swarm-cost-table">
                              <thead>
                                <tr>
                                  <th scope="col">Agent</th>
                                  <th scope="col">Model</th>
                                  <th scope="col">Tokens (in / cached / out)</th>
                                  <th scope="col">Time</th>
                                  <th scope="col">Cost</th>
                                </tr>
                              </thead>
                              <tbody>
                                {swarmMeta.calls.map((call, idx) => (
                                  <tr key={`${call.agent}-${idx}`}>
                                    <td>{call.agent}</td>
                                    <td className="mono">{call.model}</td>
                                    <td className="mono">
                                      {call.usage.inputTokens.toLocaleString()} / {call.usage.cachedInputTokens.toLocaleString()} / {call.usage.outputTokens.toLocaleString()}
                                    </td>
                                    <td className="mono">{(call.durationMs / 1000).toFixed(1)}s</td>
                                    <td className="mono">${call.costUsd.toFixed(4)}</td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </details>
                        )}
                        <div className="swarm-finalize-inline" aria-label="Finalize and save annotation">
                          <label className="swarm-finalize-toggle">
                            <input
                              type="checkbox"
                              checked={markAsGold}
                              disabled={revisionBusy}
                              onChange={(event) => setMarkAsGold(event.target.checked)}
                            />
                            <span>Mark as verified Gold exemplar</span>
                          </label>
                          <div className="flex flex-wrap items-center gap-2">
                            {diffChangeCount > 0 && (
                              <Button
                                disabled={revisionBusy}
                                onClick={() => setResultTab('diff')}
                              >
                                <GitCompare size={14} aria-hidden="true" />
                                Review Diff ({diffChangeCount})
                              </Button>
                            )}
                            <Button
                              variant="primary"
                              disabled={revisionBusy}
                              onClick={() => void handleFinalizeRun()}
                            >
                              <Database size={14} aria-hidden="true" />
                              {isFinalizing ? "Saving…" : "Save Final Output"}
                            </Button>
                          </div>
                        </div>
                        {finalizedResult && (
                          <div className="swarm-diff-summary" role="status">
                            <strong>{finalizedResult.supabaseConfigured ? "Saved to Supabase" : "Saved locally"}</strong>
                            {finalizedResult.isGold && (
                              <span className="gold-badge"><Award size={12} aria-hidden="true" /> Gold exemplar</span>
                            )}
                            <span>Edit rate: {(finalizedResult.diff.editDistanceRatio * 100).toFixed(1)}%</span>
                            <span>Boundary MAE: {finalizedResult.diff.boundaryMaeSec.toFixed(1)}s</span>
                            <span>
                              Instruments +{finalizedResult.diff.instrumentsAdded.length}/-{finalizedResult.diff.instrumentsRemoved.length}
                            </span>
                          </div>
                        )}
                      </section>

                      {resultTab === 'timeline' && (
                        <div id="result-panel-timeline" role="tabpanel" aria-labelledby="result-tab-timeline" tabIndex={0}>
                          {timelineView || <p className="field-hint">No timeline sections parsed in this draft. Switch to Raw or Edit to inspect.</p>}
                        </div>
                      )}

                      {resultTab === 'matrix' && (
                        <div id="result-panel-matrix" role="tabpanel" aria-labelledby="result-tab-matrix" tabIndex={0}>
                          {matrixView}
                        </div>
                      )}

                      {resultTab === 'diff' && result && (
                        <DiffRevisionViewer
                          panelId="result-panel-diff"
                          labelledBy="result-tab-diff"
                          initialAiDraft={initialAiDraft}
                          currentText={result}
                          revisionHistory={revisionHistory}
                          disabled={revisionBusy}
                          onRollbackSegment={handleRollbackSegment}
                          onRollbackGlobalField={handleRollbackGlobalField}
                          onRestoreSnapshot={handleRestoreSnapshot}
                        />
                      )}

                      {resultTab === 'refine' && (
                        <div id="result-panel-refine" role="tabpanel" aria-labelledby="result-tab-refine" tabIndex={0} className="space-y-6">
                          <section className="correction-panel">
                            <div className="flex justify-between items-center mb-4">
                              <h4 className="text-sm font-bold uppercase tracking-[0.2em] text-accent flex items-center gap-2">
                                Refine the annotation
                              </h4>
                              <span className="text-sm text-dim uppercase">
                                Optional
                              </span>
                            </div>
                            <div className="relative">
                              <textarea
                                aria-label="Correction instructions" value={userFeedback}
                                onChange={(e) => setUserFeedback(e.target.value)}
                                placeholder="Describe what to correct, such as a bridge starting at 1:15 or a shift to a higher vocal register."
                                className="w-full bg-bg-main/50 border border-border-dim rounded p-4 text-xs text-primary focus:outline-none focus:border-accent/30 min-h-[80px] resize-none"
                                disabled={isRefining}
                              />
                              <div className="correction-actions">
                                <Button
                                  onClick={() => void handleRefine()}
                                  disabled={!userFeedback.trim() || isRefining || isProcessing || isHumanizing}
                                  className={cn(
                                    "py-2 px-4 rounded text-sm font-bold uppercase tracking-widest transition-all h-8 flex items-center gap-2",
                                    userFeedback.trim() && !isRefining
                                      ? "bg-accent/20 text-accent hover:bg-accent hover:text-bg-main"
                                      : "bg-bg-card text-dim cursor-not-allowed",
                                  )}
                                >
                                  {isRefining ? (
                                    <Activity className="w-3 h-3 animate-spin" />
                                  ) : (
                                    <>
                                      Apply Correction{" "}
                                      <span
                                        className={cn(
                                          "px-1.5 py-0.5 rounded ml-1",
                                          userFeedback.trim() && !isRefining
                                            ? "bg-bg-main/20"
                                            : "bg-black/20",
                                        )}
                                      >
                                        {REFINE_COST} CR
                                      </span>
                                    </>
                                  )}
                                </Button>
                              </div>
                            </div>
                            <p className="field-hint">Describe what should change. The model will review the audio and update its draft.</p>
                          </section>
                          <MusicHumanizer forceFresh={forceFresh} assignmentScope={assignmentScope.trim()} onCache={setCacheReport} text={result} model={writingModel} disabled={isProcessing || isRefining || isHumanizing || importing || isEditing} onBusy={setIsHumanizing} onApply={applyWordingResult} />
                        </div>
                      )}

                      {resultTab === 'sources' && (
                        <div id="result-panel-sources" role="tabpanel" aria-labelledby="result-tab-sources" tabIndex={0}>
                          <ResearchContext research={research} />
                        </div>
                      )}

                      {resultTab === 'raw' && (
                        <section id="result-panel-raw" role="tabpanel" aria-labelledby="result-tab-raw" tabIndex={0} className="raw-annotation-view">
                          <div className="section-heading mb-4">
                            <h2>Full annotation</h2>
                            <CopyBadge onCopyError={setError}
                              text={annotationText + researchAsMarkdown(research)}
                              label="Copy full annotation"
                            />
                          </div>
                          <div className="markdown-body">
                            <AnnotationMarkdown text={annotationText} />
                          </div>
                        </section>
                      )}
                    </motion.div>
                  )
                ) : (
                  <motion.div
                    key="empty"
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    className="annotation-empty-state"
                  >
                    <span className="annotation-empty-emblem"><ListMusic size={25} aria-hidden="true" /></span>
                    <div>
                      <p className="annotation-empty-title">No annotations yet</p>
                      <p className="annotation-empty-copy">
                        {file ? 'Choose an analysis mode and select Analyze track.' : 'Add a track to create its timeline and musical summary.'}
                      </p>
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>
            </div>

            {result && !isProcessing && (
              <footer className="annotation-footer">
                <span><CheckCircle2 size={15} aria-hidden="true" /> {result === finalizedText && !isEditing ? 'Final annotation saved' : 'Finalize this draft before generating another'}</span>
              </footer>
            )}
          </div>
        </section>
      </main>

      {batchExport && <BatchExportDialog admin={isAdmin} seed={batchExport} onClose={() => setBatchExport(null)} />}
      {finalizePrompt && <FinalizeAnnotationDialog
        trackName={pendingAnnotation?.trackName ?? currentTrackName}
        database={supabaseEnabled}
        saving={isFinalizing}
        error={finalizeError}
        onReview={reviewPending}
        onClose={() => setFinalizePrompt(false)}
        onFinalize={() => void handleFinalizeRun(true)}
      />}

      {guidanceDialog && <GuidanceDialog
        mode={guidanceDialog}
        notes={generalGuidance}
        onNotesChange={setGeneralGuidance}
        details={accurateData}
        onDetailChange={(field, value) => setAccurateData(previous => ({ ...previous, [field]: value }))}
        onClose={() => setGuidanceDialog(null)}
        onAddGuidance={() => setGuidanceDialog("form")}
        onProceed={() => void handleProcess()}
      />}

      <CommandPalette
        open={commandPaletteOpen}
        onClose={() => setCommandPaletteOpen(false)}
        commands={paletteCommands}
      />

    </div>
  );
}
