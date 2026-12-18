import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api';
import type { ChatConversation, InputItem, Message, Overview } from '../types';
import { Icon } from '../components/Icon';
import { Markdown, Spinner, bytes, timeAgo } from '../ui';
import { loadState, loadTransient, saveState, saveTransient } from '../persistence';

type Notify = (message: string, tone?: 'info' | 'good' | 'bad') => void;
type ChatLanguage = 'te-IN' | 'en-IN' | 'hi-IN';

const CHAT_LANGUAGES: { value: ChatLanguage; label: string }[] = [
  { value: 'te-IN', label: 'తెలుగు' },
  { value: 'en-IN', label: 'English (IN)' },
  { value: 'hi-IN', label: 'हिन्दी' },
];
const MAX_ATTACHMENTS = 10;
const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;

interface PendingAttachment {
  localId: string;
  file: File;
  previewUrl?: string;
  progress: number;
  status: 'uploading' | 'analyzing' | 'ready' | 'error';
  error?: string;
  input?: InputItem;
}

function isChatLanguage(value: string): value is ChatLanguage {
  return CHAT_LANGUAGES.some((language) => language.value === value);
}

function dictationErrorMessage(error: string | undefined, language: ChatLanguage): string {
  const label = CHAT_LANGUAGES.find((item) => item.value === language)?.label || language;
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

function assistantProviderLabel(message: Message): string {
  const meta = message.meta || {};
  const providerName = typeof meta.provider_name === 'string' ? meta.provider_name : '';
  const model = typeof meta.model === 'string' ? meta.model : '';
  if (meta.provider_kind === 'offline') return 'KK AI · Offline demo fallback';
  if (providerName) return `KK AI · ${providerName}${model ? ` · ${model}` : ''}`;
  return 'KK AI';
}

function assistantFallbackReason(message: Message): string | null {
  const meta = message.meta || {};
  if (meta.provider_kind !== 'offline') return null;
  return typeof meta.fallback_reason === 'string' && meta.fallback_reason ? meta.fallback_reason : null;
}

const QUICK_ACTIONS: { title: string; prompt: string; icon: 'spark' | 'book' | 'code' | 'search' }[] = [
  { title: 'Explain simply', prompt: 'Explain this topic simply with an example.', icon: 'book' },
  { title: 'Summarize attachments', prompt: 'Summarize the attached inputs and list the key actions.', icon: 'spark' },
  { title: 'Plan my work', prompt: 'Help me plan this work step by step.', icon: 'code' },
  { title: 'Ask a question', prompt: 'Answer my question clearly and briefly.', icon: 'search' },
];

export function PersonalAgentPanel({ overview, refreshKey, onChanged, notify }: {
  overview: Overview;
  refreshKey: number;
  onChanged: () => void;
  notify: Notify;
}) {
  const [conversations, setConversations] = useState<ChatConversation[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [loading, setLoading] = useState(false);
  const [attachOpen, setAttachOpen] = useState(false);
  const [recording, setRecording] = useState(false);
  const [dictating, setDictating] = useState(false);
  const [language, setLanguage] = useState<ChatLanguage>(() => {
    const saved = loadTransient('agent.dictationLanguage', 'te-IN');
    return isChatLanguage(saved) ? saved : 'te-IN';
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
  const threadRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => { attachmentsRef.current = attachments; }, [attachments]);
  useEffect(() => { saveTransient('agent.dictationLanguage', language); }, [language]);
  useEffect(() => () => {
    try { mediaRecorderRef.current?.stop(); } catch { /* already stopped */ }
    mediaStreamRef.current?.getTracks().forEach((track) => track.stop());
    try { recognitionRef.current?.stop(); } catch { /* already stopped */ }
    previewUrlsRef.current.forEach((url) => URL.revokeObjectURL(url));
    previewUrlsRef.current.clear();
  }, []);

  const loadConversations = useCallback(async () => {
    try {
      const list = await api.chatConversations(overview.workspace.id);
      setConversations(list);
      setActiveId((current) => {
        if (current && list.some((item) => item.id === current)) return current;
        const saved = loadState<string | null>(`personal.active.${overview.workspace.id}`, null);
        return saved && list.some((item) => item.id === saved) ? saved : list[0]?.id || null;
      });
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not load personal conversations', 'bad');
    }
  }, [notify, overview.workspace.id]);

  useEffect(() => { void loadConversations(); }, [loadConversations, refreshKey]);
  useEffect(() => {
    if (activeId) saveState(`personal.active.${overview.workspace.id}`, activeId);
  }, [activeId, overview.workspace.id]);

  const loadDetail = useCallback(async (id: string) => {
    setLoading(true);
    try {
      const detail = await api.chatConversation(id);
      setMessages(detail.messages);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not load conversation', 'bad');
    } finally { setLoading(false); }
  }, [notify]);

  useEffect(() => {
    if (activeId) void loadDetail(activeId);
    else setMessages([]);
  }, [activeId, loadDetail]);

  useEffect(() => {
    const thread = threadRef.current;
    if (!thread) return;
    const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const frame = window.requestAnimationFrame(() => {
      thread.scrollTo({ top: thread.scrollHeight, behavior: reduceMotion ? 'auto' : 'smooth' });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [messages, sending]);

  const revokePreview = (url?: string) => {
    if (!url) return;
    URL.revokeObjectURL(url);
    previewUrlsRef.current.delete(url);
  };

  const updateAttachment = (localId: string, patch: Partial<PendingAttachment>) => {
    setAttachments((prev) => prev.map((item) => item.localId === localId ? { ...item, ...patch } : item));
  };

  const uploadPending = async (pending: PendingAttachment) => {
    try {
      const input = await api.uploadInputWithProgress(overview.workspace.id, pending.file, (percent) => {
        updateAttachment(pending.localId, { progress: percent });
      });
      const needsAnalysis = ['image', 'audio', 'video'].includes(input.kind);
      updateAttachment(pending.localId, { input, progress: 100, status: needsAnalysis ? 'analyzing' : 'ready', error: undefined });
      if (needsAnalysis) {
        try {
          await api.analyzeInput(input.id, overview.workspace.id);
          const refreshed = (await api.inputs(overview.workspace.id)).find((item) => item.id === input.id) || input;
          updateAttachment(pending.localId, { input: refreshed, status: 'ready', error: undefined });
        } catch (err) {
          updateAttachment(pending.localId, {
            status: 'ready',
            error: `Uploaded; analysis unavailable (${err instanceof Error ? err.message : 'unknown error'})`,
          });
        }
      }
    } catch (err) {
      updateAttachment(pending.localId, { status: 'error', error: err instanceof Error ? err.message : 'Upload failed' });
    }
  };

  const queueFiles = async (selected: FileList | File[] | null) => {
    const files = Array.from(selected || []);
    if (!files.length) return;
    const room = Math.max(0, MAX_ATTACHMENTS - attachmentsRef.current.length);
    if (files.length > room) notify(`At most ${MAX_ATTACHMENTS} attachments per chat; extra files were ignored.`, 'bad');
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
        file, previewUrl, progress: 0, status: 'uploading',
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
      try { await api.deleteInput(attachment.input.id); onChanged(); }
      catch { notify('Removed from this chat; the stored uploaded copy could not be deleted.', 'info'); }
    }
  };

  const stopMediaTracks = () => {
    mediaStreamRef.current?.getTracks().forEach((track) => track.stop());
    mediaStreamRef.current = null;
  };

  const toggleRecording = async () => {
    if (recording) { mediaRecorderRef.current?.stop(); return; }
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
      recorder.onerror = () => { notify('Voice recording failed.', 'bad'); setRecording(false); stopMediaTracks(); };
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
    if (dictating) { recognitionRef.current?.stop(); return; }
    const recognition = new SpeechRecognitionCtor();
    recognitionRef.current = recognition;
    recognition.lang = language;
    recognition.interimResults = false;
    recognition.continuous = false;
    recognition.onresult = (event: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => {
      const transcript = Array.from(event.results).map((result) => result[0]?.transcript || '').join(' ').trim();
      if (transcript) setDraft((prev) => `${prev} ${transcript}`.trim());
    };
    recognition.onerror = (event: { error?: string }) => {
      notify(dictationErrorMessage(event.error, language), 'bad');
    };
    recognition.onend = () => { setDictating(false); recognitionRef.current = null; };
    try { recognition.start(); setDictating(true); }
    catch { notify('Dictation could not be started.', 'bad'); recognitionRef.current = null; }
  };

  const newConversation = async () => {
    try {
      const detail = await api.createChatConversation(overview.workspace.id, { language });
      setActiveId(detail.conversation.id);
      setMessages(detail.messages);
      setConversations((prev) => [detail.conversation, ...prev]);
      onChanged();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not start a new conversation', 'bad');
    }
  };

  const attachmentsBusy = attachments.some((item) => item.status === 'uploading' || item.status === 'analyzing');
  const attachmentsReady = attachments.every((item) => Boolean(item.input));

  const send = async () => {
    const content = draft.trim();
    if (!content && !attachments.length) return;
    if (attachmentsBusy || !attachmentsReady) {
      notify('Wait for attachments to finish, or remove failed attachments.', 'info');
      return;
    }
    setSending(true);
    try {
      let conversationId = activeId;
      if (!conversationId) {
        const created = await api.createChatConversation(overview.workspace.id, { language });
        conversationId = created.conversation.id;
        setActiveId(conversationId);
      }
      const inputIds = attachments.flatMap((item) => item.input ? [item.input.id] : []);
      const result = await api.postChatMessage(conversationId, { content, inputIds, language });
      attachments.forEach((item) => revokePreview(item.previewUrl));
      setAttachments([]);
      attachmentsRef.current = [];
      setAttachOpen(false);
      setDraft('');
      await loadDetail(conversationId);
      await loadConversations();
      onChanged();
      void result;
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not send message', 'bad');
      if (activeId) await loadDetail(activeId);
    } finally { setSending(false); }
  };

  const chatProvider = overview.personal_chat_provider?.provider || null;
  const chatProviderLabel = !chatProvider
    ? 'No AI provider available'
    : chatProvider.kind === 'offline'
      ? 'Offline demo fallback'
      : `${chatProvider.name} · ${chatProvider.model}`;

  return (
    <div className={`personal-agent${messages.length > 0 || sending ? ' pa-has-messages' : ''}`}>
      <aside className="card pa-sidebar">
        <button type="button" className="btn btn-primary pa-new" onClick={() => void newConversation()}>
          <Icon name="plus" size={15} /> New conversation
        </button>
        <div className="mini-head pa-recent-head"><span>Recent conversations</span><span className="count">{conversations.length}</span></div>
        <div className="pa-list">
          {conversations.length === 0 && <div className="rail-empty pad">No personal conversations yet.</div>}
          {conversations.map((conversation) => (
            <button
              key={conversation.id}
              type="button"
              className={`pa-item ${conversation.id === activeId ? 'active' : ''}`}
              onClick={() => setActiveId(conversation.id)}
            >
              <strong>{conversation.title}</strong>
              <span>{conversation.last_message?.content || 'No messages yet'}</span>
              <small>{timeAgo(conversation.updated_at)} · {conversation.message_count} messages</small>
            </button>
          ))}
        </div>
      </aside>

      <section className="card pa-main">
        <div className="pa-hero">
          <div>
            <div className="detail-eyebrow">KK PERSONAL AI</div>
            <h2>{language === 'te-IN' ? 'నమస్కారం! నేను మీతో చాట్ చేయడానికి సిద్ధంగా ఉన్నాను.' : language === 'hi-IN' ? 'नमस्ते! मैं आपसे चैट करने के लिए तैयार हूँ।' : 'Hello! I am ready to chat with you.'}</h2>
            <p>Ask questions, dictate in Telugu/English/Hindi, attach images, documents, audio or video, and continue the conversation anytime.</p>
          </div>
          <span className="soft-tag pa-provider-chip" title={chatProviderLabel}><Icon name="shield" size={13} /> AI: {chatProviderLabel}</span>
        </div>

        <div className="pa-thread" ref={threadRef}>
          {loading && <div className="center-state"><Spinner label="Loading conversation…" /></div>}
          {!loading && messages.length === 0 && (
            <div className="pa-quick-actions">
              {QUICK_ACTIONS.map((action) => (
                <button key={action.title} type="button" onClick={() => setDraft(action.prompt)}>
                  <Icon name={action.icon} size={18} />
                  <strong>{action.title}</strong>
                  <span>{action.prompt}</span>
                </button>
              ))}
            </div>
          )}
          {messages.map((message) => (
            <div key={message.id} className={`pa-message pa-${message.role}`}>
              <div className="pa-bubble-wrap">
                <div className="pa-message-label">{message.role === 'assistant' ? assistantProviderLabel(message) : 'You'}</div>
                <div className="pa-bubble">
                  {message.role === 'assistant' ? <Markdown text={message.content} /> : <span>{message.content}</span>}
                </div>
                {message.role === 'assistant' && assistantFallbackReason(message) && (
                  <div className="pa-provider-note">Offline demo fallback: {assistantFallbackReason(message)}</div>
                )}
              </div>
            </div>
          ))}
          {sending && <div className="pa-message pa-assistant"><div className="pa-bubble"><Spinner label="Thinking…" /></div></div>}
        </div>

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
                  {attachment.status === 'uploading' && <span className="attachment-progress"><span style={{ width: `${attachment.progress}%` }} /></span>}
                  <span className={attachment.status === 'error' ? 'attachment-status attachment-error' : 'attachment-status'}>
                    {attachment.status === 'uploading' ? `Uploading ${attachment.progress}%`
                      : attachment.status === 'analyzing' ? 'Analyzing locally (OCR/transcription when available)…'
                      : attachment.status === 'error' ? attachment.error || 'Upload failed'
                      : attachment.error || 'Ready to attach'}
                  </span>
                </div>
                <button type="button" className="btn btn-ghost btn-xs attachment-remove" aria-label={`Remove ${attachment.file.name}`} onClick={() => void removeAttachment(attachment)}>
                  <Icon name="x" size={13} />
                </button>
              </div>
            ))}
          </div>
        )}

        <div className="pa-composer">
          <textarea
            className="goal-input pa-input"
            rows={3}
            value={draft}
            placeholder={language === 'te-IN' ? 'ఇక్కడ మీ సందేశాన్ని రాయండి…' : language === 'hi-IN' ? 'यहाँ अपना संदेश लिखें…' : 'Write your message…'}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') void send(); }}
          />
          <div className="composer-actions">
            <div className="composer-tools">
              <div className="attach-wrap">
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => setAttachOpen((open) => !open)} disabled={sending}>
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
              <button type="button" className={recording ? 'btn btn-danger btn-sm' : 'btn btn-ghost btn-sm'} onClick={() => void toggleRecording()} disabled={sending}>
                <Icon name={recording ? 'stop' : 'mic'} size={14} /> {recording ? 'Stop recording' : 'Record voice'}
              </button>
              <select
                className="dictation-language"
                aria-label="Dictation language"
                title="Dictation language"
                value={language}
                onChange={(e) => setLanguage(e.target.value as ChatLanguage)}
                disabled={sending || dictating}
              >
                {CHAT_LANGUAGES.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
              </select>
              <button type="button" className="btn btn-ghost btn-sm" onClick={toggleDictation} disabled={sending}>
                <Icon name="mic" size={14} /> {dictating ? 'Listening…' : 'Dictate'}
              </button>
            </div>
            <button type="button" className="btn btn-primary" onClick={() => void send()} disabled={sending || attachmentsBusy || !attachmentsReady || (!draft.trim() && attachments.length === 0)}>
              {sending ? <Spinner /> : <Icon name="send" size={15} />} {sending ? 'Sending…' : 'Send'}
            </button>
          </div>
          <input ref={cameraInputRef} type="file" accept="image/*" capture="environment" hidden onChange={(e) => { void queueFiles(e.target.files); e.target.value = ''; }} />
          <input ref={galleryInputRef} type="file" accept="image/*" multiple hidden onChange={(e) => { void queueFiles(e.target.files); e.target.value = ''; }} />
          <input ref={mediaInputRef} type="file" accept="audio/*,video/*,.mp3,.wav,.m4a,.mp4,.mov,.webm" multiple hidden onChange={(e) => { void queueFiles(e.target.files); e.target.value = ''; }} />
          <input ref={documentInputRef} type="file" accept=".pdf,.docx,.txt,.xlsx,application/pdf,text/plain,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" multiple hidden onChange={(e) => { void queueFiles(e.target.files); e.target.value = ''; }} />
        </div>
      </section>
    </div>
  );
}
