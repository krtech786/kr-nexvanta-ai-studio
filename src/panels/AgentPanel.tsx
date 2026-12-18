import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api';
import type { InputItem, Overview, Session } from '../types';
import { Icon } from '../components/Icon';
import { ModelSelector } from '../components/ModelSelector';
import { EmptyState, Markdown, Spinner, StatusPill, bytes, copyText, timeAgo } from '../ui';
import { native } from '../native';
import { loadState, loadTransient, removeState, saveState, saveTransient, usePersistentState } from '../persistence';

type Notify = (message: string, tone?: 'info' | 'good' | 'bad') => void;

const MAX_ATTACHMENTS = 10;
const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;

const DICTATION_LANGUAGES = [
  { value: 'te-IN', label: 'తెలుగు' },
  { value: 'en-IN', label: 'English (IN)' },
  { value: 'hi-IN', label: 'हिन्दी' },
] as const;
type DictationLanguage = (typeof DICTATION_LANGUAGES)[number]['value'];
const DEFAULT_DICTATION_LANGUAGE: DictationLanguage = 'te-IN';

function isDictationLanguage(value: string): value is DictationLanguage {
  return DICTATION_LANGUAGES.some((language) => language.value === value);
}

function dictationErrorMessage(error: string | undefined, language: DictationLanguage): string {
  const label = DICTATION_LANGUAGES.find((item) => item.value === language)?.label || language;
  switch (error) {
    case 'language-not-supported':
      return `Dictation language ${label} (${language}) is not supported by this browser/WebView. Choose another language or use Record Voice.`;
    case 'not-allowed':
    case 'service-not-allowed':
      return `Microphone access denied for dictation (${label}). Allow microphone permission or use Record Voice.`;
    case 'audio-capture':
      return 'No microphone was found or the microphone is busy. Check the device microphone and try again.';
    case 'network':
      return 'Speech recognition network service is unavailable. Use Record Voice to upload audio for local transcription.';
    case 'no-speech':
      return 'No speech was detected. Try speaking again.';
    case 'aborted':
      return 'Dictation stopped.';
    default:
      return `Dictation failed (${error || 'unknown error'}). Try another dictation language or use Record Voice.`;
  }
}

interface PendingAttachment {
  localId: string;
  file: File;
  previewUrl?: string;
  progress: number;
  status: 'uploading' | 'analyzing' | 'ready' | 'error';
  error?: string;
  input?: InputItem;
}

export function AgentPanel({ overview, refreshKey, onChanged, notify, targetSessionId, targetNonce, newRunNonce, onTargetConsumed }: {
  overview: Overview;
  refreshKey: number;
  onChanged: () => void;
  notify: Notify;
  targetSessionId?: string | null;
  targetNonce?: number;
  newRunNonce?: number;
  onTargetConsumed?: () => void;
}) {
  const [goal, setGoal] = useState('');
  const [starting, setStarting] = useState(false);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [active, setActive] = useState<Session | null>(null);
  const [loading, setLoading] = useState(false);
  const [deciding, setDeciding] = useState<string | null>(null);
  const [reportView, setReportView] = usePersistentState<'rendered' | 'text'>('agent.reportView', 'rendered');
  const [selectedProviderId, setSelectedProviderId] = usePersistentState<string | null>('agent.provider', null);
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const [attachOpen, setAttachOpen] = useState(false);
  const [recording, setRecording] = useState(false);
  const [dictating, setDictating] = useState(false);
  const [dictationLanguage, setDictationLanguage] = useState<DictationLanguage>(() => {
    const saved = loadTransient('agent.dictationLanguage', DEFAULT_DICTATION_LANGUAGE);
    return isDictationLanguage(saved) ? saved : DEFAULT_DICTATION_LANGUAGE;
  });
  const attachmentsRef = useRef<PendingAttachment[]>([]);
  const previewUrlsRef = useRef(new Set<string>());
  const cameraInputRef = useRef<HTMLInputElement | null>(null);
  const galleryInputRef = useRef<HTMLInputElement | null>(null);
  const mediaInputRef = useRef<HTMLInputElement | null>(null);
  const documentInputRef = useRef<HTMLInputElement | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const mediaChunksRef = useRef<Blob[]>([]);
  const recognitionRef = useRef<{ stop: () => void } | null>(null);
  const goalInputRef = useRef<HTMLTextAreaElement | null>(null);
  const suppressRestoreRef = useRef(false);
  const lastNewRunNonceRef = useRef(0);

  useEffect(() => { attachmentsRef.current = attachments; }, [attachments]);
  useEffect(() => { saveTransient('agent.dictationLanguage', dictationLanguage); }, [dictationLanguage]);

  useEffect(() => () => {
    try { mediaRecorderRef.current?.stop(); } catch { /* already stopped */ }
    mediaStreamRef.current?.getTracks().forEach((track) => track.stop());
    try { recognitionRef.current?.stop(); } catch { /* already stopped */ }
    previewUrlsRef.current.forEach((url) => URL.revokeObjectURL(url));
    previewUrlsRef.current.clear();
  }, []);

  const revokePreview = (url?: string) => {
    if (!url) return;
    URL.revokeObjectURL(url);
    previewUrlsRef.current.delete(url);
  };

  const updateAttachment = (localId: string, patch: Partial<PendingAttachment>) => {
    setAttachments((prev) => prev.map((attachment) => attachment.localId === localId ? { ...attachment, ...patch } : attachment));
  };

  const uploadPending = async (pending: PendingAttachment) => {
    try {
      const input = await api.uploadInputWithProgress(
        overview.workspace.id,
        pending.file,
        (percent) => updateAttachment(pending.localId, { progress: percent }),
      );
      const needsAnalysis = ['image', 'audio', 'video'].includes(input.kind);
      updateAttachment(pending.localId, {
        input, progress: 100, status: needsAnalysis ? 'analyzing' : 'ready', error: undefined,
      });
      if (needsAnalysis) {
        try {
          await api.analyzeInput(input.id, overview.workspace.id);
          const refreshed = (await api.inputs(overview.workspace.id)).find((item) => item.id === input.id) || input;
          updateAttachment(pending.localId, { input: refreshed, status: 'ready', error: undefined });
          onChanged();
        } catch (err) {
          updateAttachment(pending.localId, {
            status: 'ready',
            error: `Uploaded; analysis unavailable (${err instanceof Error ? err.message : 'unknown error'})`,
          });
        }
      } else {
        onChanged();
      }
    } catch (err) {
      updateAttachment(pending.localId, {
        status: 'error',
        error: err instanceof Error ? err.message : 'Upload failed',
      });
    }
  };

  const queueFiles = async (selected: FileList | File[] | null) => {
    const files = Array.from(selected || []);
    if (!files.length) return;
    const room = Math.max(0, MAX_ATTACHMENTS - attachmentsRef.current.length);
    if (files.length > room) notify(`At most ${MAX_ATTACHMENTS} attachments per run; extra files were ignored.`, 'bad');
    const accepted: PendingAttachment[] = [];
    for (const file of files.slice(0, room)) {
      if (file.size > MAX_ATTACHMENT_BYTES) {
        notify(`"${file.name}" exceeds the 50 MB attachment limit.`, 'bad');
        continue;
      }
      const previewUrl = file.type.startsWith('image/') ? URL.createObjectURL(file) : undefined;
      if (previewUrl) previewUrlsRef.current.add(previewUrl);
      accepted.push({
        localId: typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`,
        file,
        previewUrl,
        progress: 0,
        status: 'uploading',
      });
    }
    if (!accepted.length) return;
    setAttachments((prev) => [...prev, ...accepted]);
    attachmentsRef.current = [...attachmentsRef.current, ...accepted];
    for (const pending of accepted) await uploadPending(pending);
    onChanged();
  };

  const removeAttachment = async (attachment: PendingAttachment) => {
    revokePreview(attachment.previewUrl);
    setAttachments((prev) => prev.filter((item) => item.localId !== attachment.localId));
    attachmentsRef.current = attachmentsRef.current.filter((item) => item.localId !== attachment.localId);
    if (attachment.input) {
      try {
        await api.deleteInput(attachment.input.id);
        onChanged();
      } catch {
        notify('Removed from this request; the stored uploaded copy could not be deleted.', 'info');
      }
    }
  };

  const stopMediaTracks = () => {
    mediaStreamRef.current?.getTracks().forEach((track) => track.stop());
    mediaStreamRef.current = null;
  };

  const toggleRecording = async () => {
    if (recording) {
      mediaRecorderRef.current?.stop();
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      notify('Voice recording is not supported in this browser or WebView. Use the audio file picker instead.', 'bad');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      mediaStreamRef.current = stream;
      mediaChunksRef.current = [];
      const recorder = new MediaRecorder(stream);
      mediaRecorderRef.current = recorder;
      recorder.ondataavailable = (event) => { if (event.data.size) mediaChunksRef.current.push(event.data); };
      recorder.onerror = () => {
        notify('Voice recording failed.', 'bad');
        setRecording(false);
        stopMediaTracks();
      };
      recorder.onstop = () => {
        const mimeType = recorder.mimeType || 'audio/webm';
        const blob = new Blob(mediaChunksRef.current, { type: mimeType });
        mediaChunksRef.current = [];
        mediaRecorderRef.current = null;
        stopMediaTracks();
        setRecording(false);
        if (!blob.size) { notify('Recording was empty; nothing was attached.', 'bad'); return; }
        const extension = mimeType.includes('mp4') ? 'm4a' : mimeType.includes('ogg') ? 'ogg' : 'webm';
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        void queueFiles([new File([blob], `voice-note-${stamp}.${extension}`, { type: mimeType })]);
      };
      recorder.start();
      setRecording(true);
      notify('Recording voice note — tap Stop recording to upload it.', 'info');
    } catch (err) {
      stopMediaTracks();
      notify(err instanceof Error ? `Microphone unavailable: ${err.message}` : 'Microphone unavailable.', 'bad');
    }
  };

  const toggleDictation = () => {
    const SpeechRecognitionCtor = (window as unknown as {
      SpeechRecognition?: new () => { lang: string; interimResults: boolean; continuous: boolean; start: () => void; stop: () => void; onresult: unknown; onerror: unknown; onend: unknown };
      webkitSpeechRecognition?: new () => { lang: string; interimResults: boolean; continuous: boolean; start: () => void; stop: () => void; onresult: unknown; onerror: unknown; onend: unknown };
    }).SpeechRecognition || (window as unknown as { webkitSpeechRecognition?: never }).webkitSpeechRecognition;
    if (!SpeechRecognitionCtor) {
      notify('Speech dictation is not supported in this browser/WebView. Use Record voice to attach an audio note.', 'bad');
      return;
    }
    if (dictating) {
      recognitionRef.current?.stop();
      return;
    }
    const recognition = new SpeechRecognitionCtor();
    recognitionRef.current = recognition;
    recognition.lang = dictationLanguage;
    recognition.interimResults = false;
    recognition.continuous = false;
    recognition.onresult = (event: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => {
      const transcript = Array.from(event.results).map((result) => result[0]?.transcript || '').join(' ').trim();
      if (transcript) setGoal((prev) => `${prev} ${transcript}`.trim());
    };
    recognition.onerror = (event: { error?: string }) => {
      notify(dictationErrorMessage(event.error, dictationLanguage), 'bad');
    };
    recognition.onend = () => {
      setDictating(false);
      recognitionRef.current = null;
    };
    try {
      recognition.start();
      setDictating(true);
    } catch {
      notify('Dictation could not be started.', 'bad');
      recognitionRef.current = null;
    }
  };

  const loadDetail = useCallback(async (id: string) => {
    try {
      setActive(await api.session(id));
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not load session', 'bad');
    }
  }, [notify]);

  useEffect(() => {
    if (!activeId) setActive(null);
  }, [activeId]);

  // Topbar "New run": clear only the UI selection (never stored sessions/reports),
  // suppress saved/newest restoration until a run is created or a deep-link arrives,
  // preserve the draft goal, and focus the composer. Repository deep-links win.
  useEffect(() => {
    if (!newRunNonce || newRunNonce === lastNewRunNonceRef.current) return;
    lastNewRunNonceRef.current = newRunNonce;
    suppressRestoreRef.current = true;
    removeState(`agent.active.${overview.workspace.id}`);
    setActiveId(null);
    setActive(null);
    setReportView('rendered');
    const timer = window.setTimeout(() => {
      goalInputRef.current?.scrollIntoView({ block: 'nearest' });
      goalInputRef.current?.focus();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [newRunNonce, overview.workspace.id]);

  useEffect(() => {
    if (!targetSessionId) return;
    suppressRestoreRef.current = false;
    setActiveId(targetSessionId);
    setReportView('rendered');
  }, [targetSessionId, targetNonce]);

  // Restore the per-workspace selection, falling back to the newest run.
  useEffect(() => {
    if (suppressRestoreRef.current && !targetSessionId) return;
    const key = `agent.active.${overview.workspace.id}`;
    if (targetSessionId && targetSessionId === activeId) {
      if (overview.sessions.some((session) => session.id === targetSessionId)) onTargetConsumed?.();
      return;
    }
    if (activeId && overview.sessions.some((session) => session.id === activeId)) return;
    const saved = loadState<string | null>(key, null);
    const next = saved && overview.sessions.some((session) => session.id === saved) ? saved : overview.sessions[0]?.id ?? null;
    setActiveId(next);
  }, [overview.sessions, overview.workspace.id, activeId, targetSessionId, onTargetConsumed]);

  useEffect(() => {
    if (activeId) saveState(`agent.active.${overview.workspace.id}`, activeId);
  }, [activeId, overview.workspace.id]);

  // Draft prompt survives navigation, reloads and process death.
  useEffect(() => {
    const saved = loadState<{ workspaceId: string; text: string } | null>('agent.goal', null);
    setGoal(saved && saved.workspaceId === overview.workspace.id ? saved.text : '');
  }, [overview.workspace.id]);
  useEffect(() => {
    const timer = window.setTimeout(() => saveState('agent.goal', { workspaceId: overview.workspace.id, text: goal }), 250);
    return () => window.clearTimeout(timer);
  }, [goal, overview.workspace.id]);

  // Only a non-terminal run is worth a recovery indicator on the next launch.
  useEffect(() => {
    if (active && ['running', 'planning', 'paused', 'awaiting_approval', 'interrupted'].includes(active.status)) {
      saveState('agent.lastActiveRun', { workspaceId: overview.workspace.id, sessionId: active.id, status: active.status, at: Date.now() });
    } else if (active) {
      removeState('agent.lastActiveRun');
    }
  }, [active, overview.workspace.id]);

  useEffect(() => {
    if (!activeId) { setActive(null); return; }
    setLoading(true);
    loadDetail(activeId).finally(() => setLoading(false));
  }, [activeId, refreshKey, loadDetail]);

  useEffect(() => {
    if (!active || !['running', 'planning', 'awaiting_approval'].includes(active.status)) return;
    const timer = window.setInterval(() => { if (activeId) loadDetail(activeId); }, 3000);
    return () => window.clearInterval(timer);
  }, [active?.status, activeId, loadDetail]);

  const attachmentsBusy = attachments.some((item) => item.status === 'uploading' || item.status === 'analyzing');
  const attachmentsReady = attachments.every((item) => Boolean(item.input));

  const start = async () => {
    if (goal.trim().length < 3) return;
    if (attachmentsBusy) {
      notify('Wait for attachments to finish uploading/analyzing, or remove them.', 'info');
      return;
    }
    if (!attachmentsReady) {
      notify('Remove failed attachments before starting the run.', 'bad');
      return;
    }
    setStarting(true);
    try {
      let providerId = selectedProviderId || null;
      if (providerId && !overview.providers.some((p) => p.id === providerId)) {
        // Stale persisted selection: never send a dead provider id; fall back to Auto explicitly.
        setSelectedProviderId(null);
        notify('Previously selected provider no longer exists. Using Auto routing.', 'info');
        providerId = null;
      }
      const inputIds = attachments.flatMap((item) => item.input ? [item.input.id] : []);
      const session = await api.createSession(overview.workspace.id, goal, undefined, inputIds, providerId || undefined);
      attachments.forEach((item) => revokePreview(item.previewUrl));
      setAttachments([]);
      attachmentsRef.current = [];
      setAttachOpen(false);
      setGoal('');
      suppressRestoreRef.current = false;
      setActiveId(session.id);
      setActive(session);
      setReportView('rendered');
      if (native.available()) native.watchSession(overview.workspace.id, session.id);
      notify('Agent run started', 'good');
      onChanged();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not start the run', 'bad');
    } finally {
      setStarting(false);
    }
  };

  const decide = async (approvalId: string, approve: boolean) => {
    setDeciding(approvalId);
    try {
      await api.decide(approvalId, approve);
      notify(approve ? 'Approved — run resuming' : 'Request denied', approve ? 'good' : 'info');
      if (activeId) await loadDetail(activeId);
      onChanged();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Approval failed', 'bad');
    } finally {
      setDeciding(null);
    }
  };

  const resume = async () => {
    if (!activeId) return;
    try {
      await api.resumeSession(activeId);
      if (native.available()) native.watchSession(overview.workspace.id, activeId);
      notify('Session resumed from durable state', 'good');
      await loadDetail(activeId);
      onChanged();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Resume failed', 'bad');
    }
  };

  const cancel = async () => {
    if (!activeId) return;
    try {
      await api.cancelSession(activeId);
      notify('Run cancelled', 'info');
      await loadDetail(activeId);
      onChanged();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Cancel failed', 'bad');
    }
  };

  const pause = async () => {
    if (!activeId) return;
    try {
      await api.pauseSession(activeId);
      notify('Pause requested — running tasks finish first', 'info');
      await loadDetail(activeId);
      onChanged();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Pause failed', 'bad');
    }
  };

  // Android WebView cannot reliably download blob: URLs, so the report is always shown inline
  // and can be copied to the clipboard (with a textarea fallback for older WebViews).
  const copyReport = async () => {
    if (!active?.report) return;
    const ok = await copyText(active.report);
    notify(ok ? 'Report copied to clipboard' : 'Copy failed — select the report text manually', ok ? 'good' : 'bad');
  };

  const pending = active?.approvals?.filter((a) => a.status === 'pending') || [];

  return (
    <div className="agent">
      <section className="card composer">
        <div className="composer-head">
          <div className="composer-icon"><Icon name="robot" size={20} /></div>
          <div>
            <h2>One-command development</h2>
            <p>Describe an outcome. The planner breaks it down, runs tasks in parallel, writes files, verifies with real commands, and reports what it actually proved.</p>
          </div>
          <span className="soft-tag"><Icon name="shield" size={13} /> checkpointed</span>
        </div>
        <textarea
          ref={goalInputRef}
          className="goal-input"
          rows={3}
          value={goal}
          placeholder="e.g. Add a settings screen with theme toggle, persist the choice, and add a test that verifies it. You can also attach screenshots, voice notes, video or documents."
          onChange={(e) => setGoal(e.target.value)}
          onKeyDown={(e) => { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') void start(); }}
        />
        {attachments.length > 0 && (
          <div className="attachment-list" aria-live="polite">
            {attachments.map((attachment) => (
              <div className="attachment-card" key={attachment.localId}>
                {attachment.previewUrl
                  ? <img className="attachment-preview" src={attachment.previewUrl} alt={attachment.file.name} />
                  : <div className="attachment-icon"><Icon name={attachment.input?.kind === 'video' ? 'eye' : attachment.input?.kind === 'audio' ? 'mic' : 'file'} size={18} /></div>}
                <div className="attachment-main">
                  <strong>{attachment.file.name}</strong>
                  <span>{bytes(attachment.file.size)}{attachment.input ? ` · ${attachment.input.kind}` : ''}</span>
                  {attachment.status === 'uploading' && (
                    <span className="attachment-progress"><span style={{ width: `${attachment.progress}%` }} /></span>
                  )}
                  <span className={attachment.status === 'error' ? 'attachment-status attachment-error' : 'attachment-status'}>
                    {attachment.status === 'uploading' ? `Uploading ${attachment.progress}%`
                      : attachment.status === 'analyzing' ? 'Analyzing locally (OCR/transcription when available)…'
                      : attachment.status === 'error' ? attachment.error || 'Upload failed'
                      : attachment.error || 'Ready to attach'}
                  </span>
                </div>
                <button
                  type="button"
                  className="btn btn-ghost btn-xs attachment-remove"
                  aria-label={`Remove ${attachment.file.name}`}
                  title="Remove attachment"
                  onClick={() => void removeAttachment(attachment)}
                >
                  <Icon name="x" size={13} />
                </button>
              </div>
            ))}
          </div>
        )}
        <div className="composer-actions">
          <div className="composer-tools">
            <div className="attach-wrap">
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setAttachOpen((open) => !open)} disabled={starting}>
                <Icon name="paperclip" size={14} /> Attach
              </button>
              {attachOpen && (
                <div className="attach-menu" role="menu">
                  <button type="button" onClick={() => { setAttachOpen(false); cameraInputRef.current?.click(); }}><Icon name="camera" size={14} /> Camera</button>
                  <button type="button" onClick={() => { setAttachOpen(false); galleryInputRef.current?.click(); }}><Icon name="file" size={14} /> Gallery / images</button>
                  <button type="button" onClick={() => { setAttachOpen(false); mediaInputRef.current?.click(); }}><Icon name="play" size={14} /> Audio / video</button>
                  <button type="button" onClick={() => { setAttachOpen(false); documentInputRef.current?.click(); }}><Icon name="book" size={14} /> Documents</button>
                </div>
              )}
            </div>
            <button
              type="button"
              className={recording ? 'btn btn-danger btn-sm' : 'btn btn-ghost btn-sm'}
              onClick={() => void toggleRecording()}
              disabled={starting}
            >
              <Icon name={recording ? 'stop' : 'mic'} size={14} /> {recording ? 'Stop recording' : 'Record voice'}
            </button>
            <select
              className="dictation-language"
              aria-label="Dictation language"
              title="Dictation language"
              value={dictationLanguage}
              onChange={(e) => setDictationLanguage(e.target.value as DictationLanguage)}
              disabled={starting || dictating}
            >
              {DICTATION_LANGUAGES.map((language) => (
                <option key={language.value} value={language.value}>{language.label}</option>
              ))}
            </select>
            <button type="button" className="btn btn-ghost btn-sm" onClick={toggleDictation} disabled={starting}>
              <Icon name="mic" size={14} /> {dictating ? 'Listening…' : 'Dictate'}
            </button>
          </div>
          <ModelSelector providers={overview.providers} value={selectedProviderId} onChange={setSelectedProviderId} />
          <span className="hint">⌘/Ctrl + Enter to run · {overview.providers.filter((p) => p.enabled).length} provider(s) enabled</span>
          <button className="btn btn-primary" onClick={() => void start()} disabled={starting || attachmentsBusy || !attachmentsReady || goal.trim().length < 3}>
            {starting ? <Spinner /> : <Icon name="play" size={15} />}
            {starting ? 'Planning…' : attachmentsBusy ? 'Preparing attachments…' : 'Run agent'}
          </button>
        </div>
        <input ref={cameraInputRef} type="file" accept="image/*" capture="environment" hidden onChange={(e) => { void queueFiles(e.target.files); e.target.value = ''; }} />
        <input ref={galleryInputRef} type="file" accept="image/*" multiple hidden onChange={(e) => { void queueFiles(e.target.files); e.target.value = ''; }} />
        <input ref={mediaInputRef} type="file" accept="audio/*,video/*,.mp3,.wav,.m4a,.mp4,.mov,.webm" multiple hidden onChange={(e) => { void queueFiles(e.target.files); e.target.value = ''; }} />
        <input ref={documentInputRef} type="file" accept=".pdf,.docx,.txt,.xlsx,application/pdf,text/plain,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" multiple hidden onChange={(e) => { void queueFiles(e.target.files); e.target.value = ''; }} />
      </section>

      <div className="agent-layout">
        <aside className="card session-list">
          <div className="mini-head">
            <span>Runs</span>
            <span className="count">{overview.sessions.length}</span>
          </div>
          {overview.sessions.length === 0 && <div className="rail-empty pad">No runs yet. Start one above.</div>}
          {overview.sessions.map((s) => (
            <button key={s.id} className={`session-item ${s.id === activeId ? 'active' : ''}`} onClick={() => { suppressRestoreRef.current = false; setActiveId(s.id); setReportView('rendered'); }}>
              <div className="session-item-top">
                <span className="session-title">{s.title}</span>
                <StatusPill status={s.status} />
              </div>
              <div className="session-item-bottom">
                <span className="mono">{timeAgo(s.created_at)}</span>
                <span>{s.task_done ?? 0}/{s.task_count ?? s.tasks?.length ?? 0} tasks</span>
              </div>
            </button>
          ))}
        </aside>

        <section className="card session-detail">
          {!activeId && (
            <EmptyState icon="robot" title="No run selected">
              Give the agent a goal and it will create a durable, resumable plan.
            </EmptyState>
          )}
          {activeId && loading && !active && <div className="center-state"><Spinner label="Loading run…" /></div>}
          {active && (
            <>
              <div className="detail-head">
                <div>
                  <div className="detail-eyebrow">AGENT RUN · {new Date(active.created_at).toLocaleString()}</div>
                  <h2>{active.title}</h2>
                  <p className="goal-text">{active.goal}</p>
                  {active.attachments && active.attachments.length > 0 && (
                    <div className="session-attachments">
                      {active.attachments.map((attachment) => (
                        <span key={attachment.id} className="soft-tag" title={`${attachment.name} · ${attachment.kind}`}>
                          <Icon name={attachment.kind === 'image' ? 'eye' : attachment.kind === 'audio' ? 'mic' : attachment.kind === 'video' ? 'play' : 'file'} size={12} />
                          {attachment.name}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
                <div className="detail-actions">
                  <StatusPill status={active.status} />
                  {['interrupted', 'awaiting_approval', 'failed', 'paused'].includes(active.status) && (
                    <button className="btn btn-ghost btn-sm" onClick={resume}><Icon name="play" size={14} /> Resume</button>
                  )}
                  {['running', 'planning'].includes(active.status) && (
                    <button className="btn btn-ghost btn-sm" onClick={pause}><Icon name="stop" size={14} /> Pause</button>
                  )}
                  {['running', 'planning', 'awaiting_approval', 'paused'].includes(active.status) && (
                    <button className="btn btn-ghost btn-sm" onClick={cancel}><Icon name="stop" size={14} /> Cancel</button>
                  )}
                  {active.report && <button className="btn btn-ghost btn-sm" onClick={copyReport}><Icon name="save" size={14} /> Copy report</button>}
                </div>
              </div>

              {pending.length > 0 && (
                <div className="approvals">
                  {pending.map((approval) => (
                    <div className="approval-card" key={approval.id}>
                      <div className="approval-icon"><Icon name="lock" size={18} /></div>
                      <div className="approval-body">
                        <strong>{approval.action.replace(/_/g, ' ')}</strong>
                        <p>{String(approval.payload.reason || approval.payload.command || 'This action needs explicit authorization.')}</p>
                        <details>
                          <summary>Request details</summary>
                          <pre>{JSON.stringify(approval.payload, null, 2)}</pre>
                        </details>
                      </div>
                      <div className="approval-actions">
                        <button className="btn btn-primary btn-sm" disabled={deciding === approval.id} onClick={() => decide(approval.id, true)}>Approve</button>
                        <button className="btn btn-ghost btn-sm" disabled={deciding === approval.id} onClick={() => decide(approval.id, false)}>Deny</button>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {active.error && active.status === 'failed' && <div className="banner banner-bad"><Icon name="alert" size={16} /> {active.error}</div>}

              <div className="task-list">
                <div className="mini-head"><span>Plan</span><span className="count">{active.tasks?.filter((t) => t.status === 'completed').length || 0}/{active.tasks?.length || 0} done</span></div>
                {(active.tasks || []).map((task) => (
                  <details className={`task-row status-${task.status}`} key={task.id}>
                    <summary>
                      <span className="task-seq">{String(task.seq).padStart(2, '0')}</span>
                      {task.phase && <span className={`phase-tag phase-${task.phase}`}>{task.phase}</span>}
                      <span className="task-title">{task.title}</span>
                      {task.attempts > 1 && <span className="task-attempts">try {task.attempts}</span>}
                      <StatusPill status={task.status} />
                    </summary>
                    <div className="task-body">
                      <div className="task-prompt">{task.prompt}</div>
                      {task.result && <div className="task-result"><span>Result</span>{task.result}</div>}
                      {task.error && <div className="task-error">{task.error}</div>}
                    </div>
                  </details>
                ))}
              </div>

              {active.report && (
                <div className="report-box">
                  <div className="mini-head">
                    <span>Completion report</span>
                    <div className="row gap-4">
                      <div className="segmented">
                        <button className={reportView === 'rendered' ? 'active' : ''} onClick={() => setReportView('rendered')}>Readable</button>
                        <button className={reportView === 'text' ? 'active' : ''} onClick={() => setReportView('text')}>Plain text</button>
                      </div>
                      <button className="btn btn-ghost btn-xs" onClick={copyReport}><Icon name="save" size={13} /> Copy</button>
                    </div>
                  </div>
                  {reportView === 'rendered'
                    ? <Markdown text={active.report} />
                    : <pre className="report-text">{active.report}</pre>}
                </div>
              )}

              <div className="timeline">
                <div className="mini-head"><span>Activity</span><span className="count">{active.messages?.length || 0}</span></div>
                {(active.messages || []).slice(-18).map((m) => (
                  <div className={`message role-${m.role}`} key={m.id}>
                    <div className="message-role">{m.role}</div>
                    <div className="message-content">{m.content}</div>
                  </div>
                ))}
                {(!active.messages || active.messages.length === 0) && <div className="rail-empty pad">No messages yet.</div>}
              </div>
            </>
          )}
        </section>
      </div>
    </div>
  );
}
