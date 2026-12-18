import React, { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import type { Overview, SystemInfo, Workspace } from '../types';
import { Icon } from '../components/Icon';
import { timeAgo } from '../ui';
import { native } from '../native';

type Notify = (message: string, tone?: 'info' | 'good' | 'bad') => void;

export function SystemPanel({ workspace, overview, refreshKey, onChanged, notify }: {
  workspace: Workspace;
  overview: Overview;
  refreshKey: number;
  onChanged: () => void;
  notify: Notify;
}) {
  const [info, setInfo] = useState<SystemInfo | null>(null);
  const [allowPaid, setAllowPaid] = useState(Boolean(workspace.settings?.allow_paid));
  const [autoCheckpoint, setAutoCheckpoint] = useState(workspace.settings?.auto_checkpoint !== false);
  const [previewEntry, setPreviewEntry] = useState(String(workspace.settings?.preview_entry || 'index.html'));
  const [confirmName, setConfirmName] = useState('');
  const [purge, setPurge] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    try { setInfo(await api.system()); } catch (err) { notify(err instanceof Error ? err.message : 'Could not read system info', 'bad'); }
  }, [notify]);

  useEffect(() => { load(); }, [load, refreshKey]);

  useEffect(() => {
    setAllowPaid(Boolean(workspace.settings?.allow_paid));
    setAutoCheckpoint(workspace.settings?.auto_checkpoint !== false);
    setPreviewEntry(String(workspace.settings?.preview_entry || 'index.html'));
  }, [workspace]);

  const saveSettings = async () => {
    setSaving(true);
    try {
      await api.updateWorkspace(workspace.id, { settings: { allow_paid: allowPaid, auto_checkpoint: autoCheckpoint, preview_entry: previewEntry } });
      notify('Workspace settings saved', 'good');
      onChanged();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Save failed', 'bad');
    } finally { setSaving(false); }
  };

  const removeWorkspace = async () => {
    setDeleting(true);
    try {
      await api.deleteWorkspace(workspace.id, confirmName, purge);
      notify('Workspace unregistered', 'info');
      window.location.reload();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Delete failed', 'bad');
    } finally { setDeleting(false); }
  };

  return (
    <div className="system-panel">
      <div className="system-grid">
        <section className="card">
          <div className="section-title"><div className="section-title-main"><Icon name="cpu" size={17} /><h2>Runtime</h2></div></div>
          {info ? (
            <>
              <div className="kv"><span>App</span><code>v{info.app.version} · {info.app.build}</code></div>
              <div className="kv"><span>Build hash</span><code>{info.app.build_hash || 'not built'}</code></div>
              <div className="kv"><span>Node</span><code>{info.runtime.node} · {info.runtime.platform}/{info.runtime.arch}</code></div>
              <div className="kv"><span>Uptime</span><code>{Math.floor(info.runtime.uptime_s / 60)}m</code></div>
              <div className="kv"><span>Data dir</span><code className="truncate">{info.data_dir}</code></div>
              {info.security && (
                <>
                  <div className="kv"><span>Secrets at rest</span><code>{info.security.secrets_encryption}</code></div>
                  <div className="kv"><span>Master key</span><code>{info.security.master_key_source}</code></div>
                  <div className="kv"><span>Hardware-backed</span><code>{info.security.hardware_backed_key ? 'yes' : 'no (Keystore bridge not implemented)'}</code></div>
                </>
              )}
              {native.available() && (() => {
                const keystore = native.keystoreStatus();
                return (
                  <>
                    <div className="kv"><span>Android shell</span><code>attached</code></div>
                    <div className="kv"><span>App Keystore</span><code>{keystore?.available ? (keystore.hardwareBacked ? 'hardware-backed' : 'software-backed') : 'unavailable'}</code></div>
                    <div className="kv"><span>Background watch</span><code>{native.watchedSession() ? native.watchedSession().slice(0, 8) : 'idle'}</code></div>
                  </>
                );
              })()}
              <div className="kv"><span>Database</span><code>SQLite · WAL</code></div>
            </>
          ) : <div className="rail-empty pad">Loading…</div>}
        </section>

        <section className="card">
          <div className="section-title"><div className="section-title-main"><Icon name="shield" size={17} /><h2>Capabilities</h2></div></div>
          {info && Object.entries(info.capabilities).map(([key, value]) => (
            <div className="kv" key={key}>
              <span>{key.replace(/_/g, ' ').toLowerCase()}</span>
              <span className={`pill ${value ? 'pill-good' : 'pill-mute'}`}><span className="dot" />{value ? 'available' : 'blocked / absent'}</span>
            </div>
          ))}
          {info && (
            <div className="tool-list">
              {Object.entries(info.tools).filter(([, v]) => v).map(([k, v]) => <div key={k}><span>{k}</span><code>{v}</code></div>)}
            </div>
          )}
        </section>

        <section className="card">
          <div className="section-title"><div className="section-title-main"><Icon name="lock" size={17} /><h2>Workspace policy</h2></div></div>
          <label className="check block"><input type="checkbox" checked={allowPaid} onChange={(e) => setAllowPaid(e.target.checked)} /> Allow paid providers (still requires per-run approval)</label>
          <label className="check block"><input type="checkbox" checked={autoCheckpoint} onChange={(e) => setAutoCheckpoint(e.target.checked)} /> Automatic pre-run checkpoint</label>
          <label className="block-field">Preview entry
            <input value={previewEntry} onChange={(e) => setPreviewEntry(e.target.value)} placeholder="index.html" />
          </label>
          <button className="btn btn-primary btn-sm" onClick={saveSettings} disabled={saving}>{saving ? 'Saving…' : 'Save policy'}</button>
          <div className="kv top-gap"><span>Paid usage</span><code>{workspace.settings?.allow_paid ? 'enabled with approval' : 'blocked'}</code></div>
          <div className="kv"><span>Pending approvals</span><code>{overview.approvals.length}</code></div>
          <div className="kv"><span>Journal depth</span><code>{overview.journal[overview.journal.length - 1]?.seq || 0} entries</code></div>
          <div className="kv"><span>Last update</span><code>{timeAgo(workspace.updated_at)}</code></div>
        </section>

        <section className="card">
          <div className="section-title"><div className="section-title-main"><Icon name="book" size={17} /><h2>Evidence & docs</h2></div></div>
          <p className="hint">Claims are only made from executed evidence. The auditable report is committed at <code>docs/COMPLETION.md</code>; architecture, threat model and deployment gates live under <code>docs/</code>.</p>
          <div className="doc-links">
            <a href="/api/system" target="_blank" rel="noreferrer"><Icon name="external" size={14} /> System JSON</a>
            <a href="/api/health" target="_blank" rel="noreferrer"><Icon name="external" size={14} /> Health</a>
            <a href={`/preview/${workspace.id}/`} target="_blank" rel="noreferrer"><Icon name="external" size={14} /> Preview root</a>
          </div>
          <div className="kv top-gap"><span>Live preview</span><code>/preview/{workspace.id}/</code></div>
          <div className="kv"><span>Workspace root</span><code className="truncate">{workspace.path}</code></div>
        </section>
      </div>

      <section className="card danger-zone">
        <div className="section-title"><div className="section-title-main"><Icon name="alert" size={17} /><h2>Danger zone</h2></div></div>
        <p className="hint">Unregistering removes the workspace from the studio database. Purging also deletes files, and is only allowed for managed workspaces under the studio data directory. This cannot be undone.</p>
        <div className="input-inline">
          <input value={confirmName} onChange={(e) => setConfirmName(e.target.value)} placeholder={`Type “${workspace.name}” to confirm`} />
          <label className="check"><input type="checkbox" checked={purge} onChange={(e) => setPurge(e.target.checked)} /> also purge files</label>
          <button className="btn btn-danger btn-sm" onClick={removeWorkspace} disabled={deleting || confirmName !== workspace.name}>{deleting ? 'Deleting…' : 'Unregister workspace'}</button>
        </div>
      </section>
    </div>
  );
}
