import React, { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import type { MemoryItem, MemorySnapshot, Overview, ProjectState, Workspace } from '../types';
import { Icon } from '../components/Icon';
import { EmptyState, Spinner, copyText, timeAgo } from '../ui';

type Notify = (message: string, tone?: 'info' | 'good' | 'bad') => void;

const KINDS = ['requirement', 'decision', 'preference', 'constraint', 'fact', 'question', 'blocker'] as const;
const STATUSES = ['active', 'superseded', 'resolved', 'rejected', 'all'];

const blankForm = { mode: 'add' as 'add' | 'supersede', targetId: '', kind: 'requirement', title: '', content: '', tags: '' };

export function MemoryPanel({ workspace, overview, refreshKey, onChanged, notify }: {
  workspace: Workspace;
  overview: Overview;
  refreshKey: number;
  onChanged: () => void;
  notify: Notify;
}) {
  const [state, setState] = useState<ProjectState | null>(null);
  const [items, setItems] = useState<MemoryItem[]>([]);
  const [snapshots, setSnapshots] = useState<MemorySnapshot[]>([]);
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState('');
  const [status, setStatus] = useState('active');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState(blankForm);
  const [snapshotLabel, setSnapshotLabel] = useState('');
  const [restoreId, setRestoreId] = useState<string | null>(null);
  const [itemConfirm, setItemConfirm] = useState<string | null>(null);
  const [archive, setArchive] = useState<{ mode: 'export' | 'import'; text: string } | null>(null);
  const [importConfirm, setImportConfirm] = useState('');
  const [wipeConfirm, setWipeConfirm] = useState('');
  const [purgeSnapshots, setPurgeSnapshots] = useState(false);
  const [profile, setProfile] = useState({ architecture: '', repository: '', branch: '' });

  const loadState = useCallback(async () => {
    const data = await api.memoryState(workspace.id);
    setState(data);
    setProfile({
      architecture: data.profile?.architecture || '',
      repository: data.profile?.repository || '',
      branch: data.profile?.branch || '',
    });
  }, [workspace.id]);

  const loadItems = useCallback(async () => {
    setItems(await api.memoryList(workspace.id, {
      query: query || undefined,
      kind: kind || undefined,
      status: status || undefined,
    }));
  }, [workspace.id, query, kind, status]);

  const loadSnapshots = useCallback(async () => {
    setSnapshots(await api.memorySnapshots(workspace.id));
  }, [workspace.id]);

  useEffect(() => {
    (async () => {
      try {
        await Promise.all([loadState(), loadSnapshots()]);
        setError(null);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Could not load project memory');
      } finally {
        setLoading(false);
      }
    })();
  }, [loadState, loadSnapshots, refreshKey]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      loadItems().catch((err) => setError(err instanceof Error ? err.message : 'Could not load memory'));
    }, 200);
    return () => window.clearTimeout(timer);
  }, [loadItems]);

  const reload = async () => {
    await Promise.all([loadState(), loadItems(), loadSnapshots()]);
    onChanged();
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!form.title.trim() || !form.content.trim()) return;
    setBusy('form');
    try {
      const tags = form.tags.split(',').map((tag) => tag.trim()).filter(Boolean);
      if (form.mode === 'supersede' && form.targetId) {
        await api.memorySupersede(form.targetId, { title: form.title, content: form.content, tags });
        notify('Decision superseded; the old entry is kept as history', 'good');
      } else {
        await api.memoryAdd(workspace.id, { kind: form.kind, title: form.title, content: form.content, tags });
        notify('Memory saved', 'good');
      }
      setForm(blankForm);
      await reload();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not save memory', 'bad');
    } finally {
      setBusy(null);
    }
  };

  const startSupersede = (item: MemoryItem) => {
    setForm({ mode: 'supersede', targetId: item.id, kind: item.kind, title: item.title, content: '', tags: item.tags.join(', ') });
  };

  const removeItem = async (item: MemoryItem) => {
    setBusy(`delete:${item.id}`);
    try {
      await api.memoryDelete(item.id);
      setItemConfirm(null);
      notify('Memory entry deleted', 'info');
      await reload();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Delete failed', 'bad');
    } finally {
      setBusy(null);
    }
  };

  const createSnapshot = async () => {
    setBusy('snapshot');
    try {
      await api.memoryCreateSnapshot(workspace.id, snapshotLabel.trim() || `manual ${new Date().toLocaleString()}`);
      setSnapshotLabel('');
      notify('Snapshot saved', 'good');
      await reload();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Snapshot failed', 'bad');
    } finally {
      setBusy(null);
    }
  };

  const restore = async (id: string) => {
    if (restoreId !== id) { setRestoreId(id); return; }
    setBusy(`restore:${id}`);
    try {
      const result = await api.memoryRestore(workspace.id, id);
      setRestoreId(null);
      notify(`Restored ${result.restored} memory entries (a safety snapshot was kept)`, 'good');
      await reload();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Restore failed', 'bad');
    } finally {
      setBusy(null);
    }
  };

  const saveProfile = async () => {
    setBusy('profile');
    try {
      await api.memoryProfile(workspace.id, profile);
      notify('Project profile saved', 'good');
      await reload();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Profile save failed', 'bad');
    } finally {
      setBusy(null);
    }
  };

  const exportMemory = async () => {
    setBusy('export');
    try {
      const data = await api.memoryExport(workspace.id);
      setArchive({ mode: 'export', text: JSON.stringify(data, null, 2) });
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Export failed', 'bad');
    } finally {
      setBusy(null);
    }
  };

  const importMemory = async () => {
    if (!archive || archive.mode !== 'import') return;
    if (importConfirm !== workspace.name) { notify('Type the workspace name to confirm the import', 'info'); return; }
    setBusy('import');
    try {
      const payload = JSON.parse(archive.text);
      const result = await api.memoryImport(workspace.id, payload, importConfirm);
      setArchive(null);
      setImportConfirm('');
      notify(`Imported ${result.imported} memory entries (pre-import snapshot kept)`, 'good');
      await reload();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Import failed (invalid JSON?)', 'bad');
    } finally {
      setBusy(null);
    }
  };

  const deleteAll = async () => {
    setBusy('wipe');
    try {
      await api.memoryDeleteAll(workspace.id, wipeConfirm, purgeSnapshots);
      setWipeConfirm('');
      notify(purgeSnapshots ? 'All memory and snapshots deleted' : 'All memory deleted; a safety snapshot was kept', 'info');
      await reload();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Delete failed', 'bad');
    } finally {
      setBusy(null);
    }
  };

  const activeSession = state?.active_sessions?.[0];

  return (
    <div className="memory-panel">
      <section className="card memory-head">
        <div className="section-title">
          <div className="section-title-main">
            <Icon name="book" size={17} />
            <h2>Permanent project memory</h2>
            <span className="hint">SQLite + append-only journal · survives restarts, process death, reboot and APK updates</span>
          </div>
          <span className="soft-tag"><Icon name="shield" size={13} /> no credentials stored</span>
        </div>

        {loading && !state && <div className="center-state"><Spinner label="Loading project memory…" /></div>}
        {state && (
          <>
            <div className="memory-facts">
              <div><span>Project</span><strong>{state.workspace.name}</strong></div>
              <div><span>Stack</span><strong>{state.profile?.stack?.join(' · ') || 'not set'}</strong></div>
              <div><span>Branch</span><strong>{state.git?.branch || state.profile?.branch || '—'}</strong></div>
              <div><span>Memory</span><strong>{state.memory.active} active · {state.memory.snapshots} snapshots</strong></div>
              <div><span>Active runs</span><strong>{state.active_sessions.length}</strong></div>
              <div><span>Pending tasks</span><strong>{state.pending_tasks.length}</strong></div>
            </div>
            {activeSession && (
              <div className="banner banner-good">
                <Icon name="refresh" size={15} />
                Resumed Project · {activeSession.title} · {activeSession.task_done}/{activeSession.task_count} tasks · {activeSession.status}
                {state.pending_approvals > 0 ? ` · ${state.pending_approvals} approval(s) waiting` : ''}
              </div>
            )}
            {state.last_snapshot && (
              <p className="hint">Last durable snapshot: “{state.last_snapshot.label}” · {state.last_snapshot.memory_count} entries · {timeAgo(state.last_snapshot.created_at)}</p>
            )}

            <div className="profile-grid">
              <label>Architecture<textarea rows={2} value={profile.architecture} onChange={(e) => setProfile({ ...profile, architecture: e.target.value })} placeholder="Single Node service, WebView shell, SQLite…" /></label>
              <label>Repository<input value={profile.repository} onChange={(e) => setProfile({ ...profile, repository: e.target.value })} placeholder="owner/repo" /></label>
              <label>Branch<input value={profile.branch} onChange={(e) => setProfile({ ...profile, branch: e.target.value })} placeholder="development" /></label>
              <button className="btn btn-ghost btn-sm" onClick={saveProfile} disabled={busy === 'profile'}>{busy === 'profile' ? <Spinner /> : 'Save profile'}</button>
            </div>
          </>
        )}
      </section>

      <div className="memory-layout">
        <section className="card memory-list-card">
          <div className="mini-head"><span>Memory entries</span><span className="count">{items.length}</span></div>
          <div className="memory-tools">
            <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search memory (FTS)…" />
            <select value={kind} onChange={(e) => setKind(e.target.value)}>
              <option value="">All kinds</option>
              {KINDS.map((value) => <option key={value} value={value}>{value}</option>)}
            </select>
            <select value={status} onChange={(e) => setStatus(e.target.value)}>
              {STATUSES.map((value) => <option key={value} value={value}>{value}</option>)}
            </select>
          </div>

          <form className="memory-form" onSubmit={submit}>
            <div className="row gap-6">
              <select value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value })} disabled={form.mode === 'supersede'}>
                {KINDS.map((value) => <option key={value} value={value}>{value}</option>)}
              </select>
              <input value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} placeholder="Title (a requirement, decision, constraint…)" maxLength={200} />
            </div>
            <textarea rows={3} value={form.content} onChange={(e) => setForm({ ...form, content: e.target.value })} placeholder={form.mode === 'supersede' ? 'New decision that replaces the old entry (the old one is kept as superseded)' : 'Details the agent must remember for every future run'} maxLength={20000} />
            <div className="row gap-6">
              <input value={form.tags} onChange={(e) => setForm({ ...form, tags: e.target.value })} placeholder="tags, comma, separated" />
              <button className="btn btn-primary btn-sm" disabled={busy === 'form' || !form.title.trim() || !form.content.trim()}>
                {busy === 'form' ? <Spinner /> : <Icon name="save" size={14} />} {form.mode === 'supersede' ? 'Supersede' : 'Remember'}
              </button>
              {form.mode === 'supersede' && <button type="button" className="btn btn-ghost btn-sm" onClick={() => setForm(blankForm)}>Cancel</button>}
            </div>
            {form.mode === 'supersede' && <p className="hint">Superseding keeps the old entry with status “superseded” so decisions are never silently rewritten.</p>}
          </form>

          {error && <div className="banner banner-bad compact">{error}</div>}
          <div className="memory-items">
            {items.map((item) => (
              <article className="memory-item" key={item.id}>
                <div className="memory-item-head">
                  <span className={`tag tag-${item.kind}`}>{item.kind}</span>
                  <strong>{item.title}</strong>
                  <span className={`pill ${item.status === 'active' ? 'pill-good' : 'pill-mute'}`}><span className="dot" />{item.status}</span>
                </div>
                <p>{item.content}</p>
                <div className="memory-meta">
                  <span>{item.source}</span>
                  <span>{timeAgo(item.updated_at)}</span>
                  {item.tags.map((tag) => <code key={tag}>{tag}</code>)}
                </div>
                <div className="row gap-4">
                  {item.status === 'active' && item.kind !== 'profile' && (
                    <button className="btn btn-ghost btn-xs" onClick={() => startSupersede(item)}>Supersede</button>
                  )}
                  {itemConfirm === item.id ? (
                    <>
                      <button className="btn btn-danger btn-xs" onClick={() => removeItem(item)} disabled={busy === `delete:${item.id}`}>Confirm delete</button>
                      <button className="btn btn-ghost btn-xs" onClick={() => setItemConfirm(null)}>Cancel</button>
                    </>
                  ) : (
                    <button className="icon-btn" title="Delete memory" onClick={() => setItemConfirm(item.id)}><Icon name="trash" size={14} /></button>
                  )}
                </div>
              </article>
            ))}
            {items.length === 0 && <EmptyState icon="book" title="No memory entries">Record requirements and decisions once; the agent reuses them in every future run.</EmptyState>}
          </div>
        </section>

        <div className="memory-side">
          <section className="card">
            <div className="mini-head"><span>Snapshots</span><span className="count">{snapshots.length}</span></div>
            <div className="input-inline pad">
              <input value={snapshotLabel} onChange={(e) => setSnapshotLabel(e.target.value)} placeholder="Snapshot label" />
              <button className="btn btn-primary btn-sm" onClick={createSnapshot} disabled={busy === 'snapshot'}>{busy === 'snapshot' ? <Spinner /> : 'Create'}</button>
            </div>
            <div className="snapshot-list">
              {snapshots.map((snapshot) => (
                <div className="snapshot-item" key={snapshot.id}>
                  <div>
                    <strong>{snapshot.label}</strong>
                    <span>{snapshot.memory_count} entries · {snapshot.reason} · {timeAgo(snapshot.created_at)}</span>
                  </div>
                  {restoreId === snapshot.id ? (
                    <div className="row gap-4">
                      <button className="btn btn-danger btn-xs" onClick={() => restore(snapshot.id)} disabled={busy === `restore:${snapshot.id}`}>Confirm</button>
                      <button className="btn btn-ghost btn-xs" onClick={() => setRestoreId(null)}>Cancel</button>
                    </div>
                  ) : (
                    <button className="btn btn-ghost btn-xs" onClick={() => restore(snapshot.id)}>Restore</button>
                  )}
                </div>
              ))}
              {snapshots.length === 0 && <div className="rail-empty pad">No snapshots yet. One is created automatically when a run finishes.</div>}
            </div>
            <p className="hint pad">Restoring always keeps a safety snapshot of the current memory first.</p>
          </section>

          <section className="card">
            <div className="mini-head"><span>Backup & control</span></div>
            <div className="row gap-6 pad">
              <button className="btn btn-ghost btn-sm" onClick={exportMemory} disabled={busy === 'export'}>Export</button>
              <button className="btn btn-ghost btn-sm" onClick={() => setArchive({ mode: 'import', text: '' })}>Import</button>
            </div>
            {archive && (
              <div className="archive-box">
                <div className="row gap-6">
                  <strong>{archive.mode === 'export' ? 'Exported memory (JSON)' : 'Import memory (JSON)'}</strong>
                  {archive.mode === 'export' && (
                    <button className="btn btn-ghost btn-xs" onClick={async () => notify(await copyText(archive.text) ? 'Copied to clipboard' : 'Copy failed', 'info')}>Copy</button>
                  )}
                  <button className="icon-btn" onClick={() => setArchive(null)}><Icon name="x" size={14} /></button>
                </div>
                <textarea
                  className="archive-text"
                  rows={8}
                  value={archive.text}
                  readOnly={archive.mode === 'export'}
                  onChange={(e) => setArchive({ ...archive, text: e.target.value })}
                  spellCheck={false}
                  placeholder={archive.mode === 'import' ? 'Paste a KK Build memory export here…' : ''}
                />
                {archive.mode === 'import' && (
                  <div className="row gap-6">
                    <input value={importConfirm} onChange={(e) => setImportConfirm(e.target.value)} placeholder={`Type “${workspace.name}” to confirm`} />
                    <button className="btn btn-primary btn-sm" onClick={importMemory} disabled={busy === 'import' || importConfirm !== workspace.name}>{busy === 'import' ? <Spinner /> : 'Import'}</button>
                  </div>
                )}
              </div>
            )}
            <div className="memory-danger">
              <p className="hint">Delete all memory for this workspace. A safety snapshot is kept unless you explicitly purge it.</p>
              <input value={wipeConfirm} onChange={(e) => setWipeConfirm(e.target.value)} placeholder={`Type “${workspace.name}” to confirm`} />
              <label className="check"><input type="checkbox" checked={purgeSnapshots} onChange={(e) => setPurgeSnapshots(e.target.checked)} /> also delete all snapshots</label>
              <button className="btn btn-danger btn-sm" disabled={wipeConfirm !== workspace.name || busy === 'wipe'} onClick={deleteAll}>{busy === 'wipe' ? <Spinner /> : 'Delete all memory'}</button>
            </div>
          </section>

          <section className="card">
            <div className="mini-head"><span>Where this lives</span></div>
            <div className="kv"><span>Structured store</span><code>SQLite · project_memory</code></div>
            <div className="kv"><span>Search index</span><code>FTS5</code></div>
            <div className="kv"><span>Event history</span><code>hash-chained journal</code></div>
            <div className="kv"><span>Snapshots</span><code>{overview.memory?.snapshots ?? snapshots.length}</code></div>
            <div className="kv"><span>APK updates</span><code>app-private data is preserved</code></div>
          </section>
        </div>
      </div>
    </div>
  );
}
