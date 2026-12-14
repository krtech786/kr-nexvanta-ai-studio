import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../api';
import type { Approval, InputItem, Overview, Workspace } from '../types';
import { Icon } from '../components/Icon';
import { bytes, EmptyState, Spinner, timeAgo } from '../ui';

type Notify = (message: string, tone?: 'info' | 'good' | 'bad') => void;

export function InputsPanel({ workspace, overview, refreshKey, onChanged, notify }: {
  workspace: Workspace;
  overview: Overview;
  refreshKey: number;
  onChanged: () => void;
  notify: Notify;
}) {
  const [items, setItems] = useState<InputItem[]>(overview.inputs);
  const [url, setUrl] = useState('');
  const [text, setText] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [sessionId, setSessionId] = useState(overview.sessions[0]?.id || '');
  const [pending, setPending] = useState<{ approval: Approval; inputId: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement | null>(null);
  const [dragging, setDragging] = useState(false);

  const load = useCallback(async () => {
    try { setItems(await api.inputs(workspace.id)); } catch (err) { setError(err instanceof Error ? err.message : 'Could not load inputs'); }
  }, [workspace.id]);

  useEffect(() => { load(); }, [load, refreshKey]);

  useEffect(() => {
    if (!sessionId && overview.sessions[0]) setSessionId(overview.sessions[0].id);
  }, [overview.sessions, sessionId]);

  const addUrl = async () => {
    if (!url.trim()) return;
    setBusy('url');
    try {
      await api.addUrlInput(workspace.id, url.trim());
      setUrl('');
      notify('URL ingested', 'good');
      await load();
      onChanged();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'URL ingest failed', 'bad');
    } finally { setBusy(null); }
  };

  const addText = async () => {
    if (!text.trim()) return;
    setBusy('text');
    try {
      await api.addTextInput(workspace.id, text.trim(), text.trim().split('\n')[0].slice(0, 60));
      setText('');
      notify('Text input saved', 'good');
      await load();
      onChanged();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not save text', 'bad');
    } finally { setBusy(null); }
  };

  const upload = async (files: FileList | null) => {
    if (!files?.length) return;
    setBusy('file');
    try {
      for (const file of Array.from(files).slice(0, 5)) {
        await api.uploadInput(workspace.id, file);
      }
      notify(`${Math.min(files.length, 5)} file(s) uploaded`, 'good');
      await load();
      onChanged();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Upload failed', 'bad');
    } finally {
      setBusy(null);
      if (fileInput.current) fileInput.current.value = '';
    }
  };

  const attach = async (input: InputItem) => {
    if (!sessionId) { notify('Start an agent run first, then attach inputs to it', 'info'); return; }
    try {
      await api.attachInput(input.id, sessionId);
      notify('Attached to the selected run', 'good');
      onChanged();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Attach failed', 'bad');
    }
  };

  const transcribe = async (input: InputItem, approvalId?: string) => {
    setBusy(input.id);
    try {
      await api.transcribeInput(input.id, workspace.id, approvalId);
      setPending(null);
      notify('Transcription saved', 'good');
      await load();
    } catch (err) {
      if (err instanceof ApiError && err.status === 428 && err.approval) setPending({ approval: err.approval, inputId: input.id });
      else notify(err instanceof Error ? err.message : 'Transcription failed', 'bad');
    } finally { setBusy(null); }
  };

  const approveTranscribe = async () => {
    if (!pending) return;
    const input = items.find((i) => i.id === pending.inputId);
    await api.decide(pending.approval.id, true, 'approved transcription');
    if (input) await transcribe(input, pending.approval.id);
  };

  const remove = async (input: InputItem) => {
    try {
      await api.deleteInput(input.id);
      await load();
      onChanged();
      notify('Input deleted', 'info');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Delete failed', 'bad');
    }
  };

  return (
    <div className="inputs-panel">
      <div className="input-grid">
        <section className="card input-card">
          <div className="mini-head"><span><Icon name="external" size={14} /> URL</span></div>
          <p className="hint">Fetch a public page, strip scripts/styles, and store readable text for the agent. Private addresses are blocked.</p>
          <div className="input-inline">
            <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://docs.example.com/guide" type="url" />
            <button className="btn btn-primary btn-sm" onClick={addUrl} disabled={busy === 'url' || !url.trim()}>{busy === 'url' ? <Spinner /> : <Icon name="download" size={14} />} Fetch</button>
          </div>
        </section>

        <section className="card input-card">
          <div className="mini-head"><span><Icon name="book" size={14} /> Text</span></div>
          <p className="hint">Paste requirements, transcripts or notes. Stored durably with the workspace.</p>
          <textarea rows={3} value={text} onChange={(e) => setText(e.target.value)} placeholder="Paste text…" />
          <button className="btn btn-primary btn-sm" onClick={addText} disabled={busy === 'text' || !text.trim()}>{busy === 'text' ? <Spinner /> : <Icon name="plus" size={14} />} Save text</button>
        </section>

        <section className="card input-card">
          <div className="mini-head"><span><Icon name="upload" size={14} /> Files, images, audio, video</span></div>
          <div
            className={`drop-zone ${dragging ? 'dragging' : ''}`}
            onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
            onDragLeave={() => setDragging(false)}
            onDrop={(e) => { e.preventDefault(); setDragging(false); upload(e.dataTransfer.files); }}
            onClick={() => fileInput.current?.click()}
          >
            <Icon name="upload" size={20} />
            <strong>{busy === 'file' ? 'Uploading…' : 'Drop files or tap to choose'}</strong>
            <span>Up to 50 MB each · images, audio, video, PDF, text</span>
          </div>
          <input ref={fileInput} type="file" multiple hidden onChange={(e) => upload(e.target.files)} />
        </section>
      </div>

      {pending && (
        <div className="approval-card">
          <div className="approval-icon"><Icon name="lock" size={18} /></div>
          <div className="approval-body"><strong>Paid transcription</strong><p>Transcription uses a configured provider and may cost money. Approve this single request?</p></div>
          <div className="approval-actions">
            <button className="btn btn-primary btn-sm" onClick={approveTranscribe}>Approve</button>
            <button className="btn btn-ghost btn-sm" onClick={() => setPending(null)}>Deny</button>
          </div>
        </div>
      )}

      <div className="card inputs-list">
        <div className="mini-head">
          <span>Ingested inputs</span>
          <div className="row gap-6">
            <span className="count">{items.length}</span>
            {overview.sessions.length > 0 && (
              <select value={sessionId} onChange={(e) => setSessionId(e.target.value)} title="Attach target">
                {overview.sessions.map((s) => <option key={s.id} value={s.id}>{s.title.slice(0, 40)}</option>)}
              </select>
            )}
          </div>
        </div>
        {error && <div className="banner banner-bad compact">{error}</div>}
        <div className="input-items">
          {items.map((input) => (
            <article className="input-item" key={input.id}>
              {input.kind === 'image' ? (
                <img className="input-thumb" src={`/api/inputs/${input.id}/file`} alt={input.name} loading="lazy" />
              ) : (
                <div className={`input-kind kind-${input.kind}`}><Icon name={input.kind === 'audio' ? 'send' : input.kind === 'video' ? 'eye' : input.kind === 'url' ? 'external' : 'file'} size={18} /></div>
              )}
              <div className="input-main">
                <div className="input-title">
                  <strong>{input.name}</strong>
                  <span className={`tag tag-${input.kind}`}>{input.kind}</span>
                </div>
                <div className="input-meta">
                  {input.size > 0 && <span>{bytes(input.size)}</span>}
                  {typeof input.meta.width === 'number' && <span>{String(input.meta.width)}×{String(input.meta.height)}</span>}
                  {typeof input.meta.url === 'string' && <span className="truncate">{input.meta.url}</span>}
                  <span>{timeAgo(input.created_at)}</span>
                </div>
                {input.text && <p className="input-preview">{input.text.slice(0, 220)}</p>}
                {input.stored_path && <div className="input-details"><span className="mono">{input.stored_path.split('/').slice(-1)[0]}</span></div>}
              </div>
              <div className="input-actions">
                <button className="btn btn-ghost btn-xs" onClick={() => attach(input)}>Attach</button>
                {['audio', 'video'].includes(input.kind) && (
                  <button className="btn btn-ghost btn-xs" onClick={() => transcribe(input)} disabled={busy === input.id}>{busy === input.id ? <Spinner /> : 'Transcribe'}</button>
                )}
                <button className="icon-btn" title="Delete" onClick={() => remove(input)}><Icon name="trash" size={14} /></button>
              </div>
            </article>
          ))}
          {items.length === 0 && <EmptyState icon="upload" title="No inputs yet">Add a URL, paste text, or upload an image, audio or video file.</EmptyState>}
        </div>
      </div>
    </div>
  );
}
