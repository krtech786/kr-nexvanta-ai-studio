import React, { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import type { JournalEntry, Workspace } from '../types';
import { Icon } from '../components/Icon';
import { Spinner, timeAgo } from '../ui';

const FILTERS = [
  { id: '', label: 'All' },
  { id: 'command.', label: 'Commands' },
  { id: 'file.', label: 'Files' },
  { id: 'task.', label: 'Tasks' },
  { id: 'provider.', label: 'Providers' },
  { id: 'approval.', label: 'Approvals' },
  { id: 'checkpoint.', label: 'Checkpoints' },
];

export function JournalPanel({ workspace, refreshKey }: { workspace: Workspace; refreshKey: number }) {
  const [entries, setEntries] = useState<JournalEntry[]>([]);
  const [filter, setFilter] = useState('');
  const [loading, setLoading] = useState(true);
  const [verify, setVerify] = useState<{ ok: boolean; checked: number; head?: string; brokenAt?: number; reason?: string } | null>(null);
  const [verifying, setVerifying] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const data = await api.journal(workspace.id, 0, 250);
      setEntries(data);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load journal');
    } finally {
      setLoading(false);
    }
  }, [workspace.id]);

  useEffect(() => { load(); }, [load, refreshKey]);

  const shown = filter ? entries.filter((e) => e.type.startsWith(filter)) : entries;

  const runVerify = async () => {
    setVerifying(true);
    try {
      setVerify(await api.verifyJournal(workspace.id));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Verification failed');
    } finally {
      setVerifying(false);
    }
  };

  const exportJson = () => {
    const blob = new Blob([JSON.stringify(entries, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `journal-${workspace.slug}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="journal-panel">
      <div className="card journal-head">
        <div>
          <h2>Command journal</h2>
          <p>Append-only, SHA-256 hash-chained record of every command, file change, tool call, approval and provider response.</p>
        </div>
        <div className="row gap-6">
          <button className="btn btn-ghost btn-sm" onClick={exportJson}><Icon name="download" size={14} /> Export</button>
          <button className="btn btn-primary btn-sm" onClick={runVerify} disabled={verifying}>
            {verifying ? <Spinner /> : <Icon name="shield" size={14} />} Verify chain
          </button>
        </div>
      </div>

      {verify && (
        <div className={`banner ${verify.ok ? 'banner-good' : 'banner-bad'}`}>
          <Icon name={verify.ok ? 'check' : 'alert'} size={16} />
          {verify.ok
            ? `Chain verified across ${verify.checked} entries. Head ${verify.head?.slice(0, 12)}…`
            : `Chain broken at entry #${verify.brokenAt}: ${verify.reason}`}
        </div>
      )}
      {error && <div className="banner banner-bad">{error}</div>}

      <div className="card journal-table-card">
        <div className="journal-tools">
          <div className="segmented wrap">
            {FILTERS.map((f) => (
              <button key={f.id} className={filter === f.id ? 'active' : ''} onClick={() => setFilter(f.id)}>{f.label}</button>
            ))}
          </div>
          <span className="hint">{shown.length} shown · {entries.length} loaded</span>
        </div>
        {loading && <div className="center-state"><Spinner label="Reading journal…" /></div>}
        <div className="journal-list">
          {shown.slice().reverse().map((entry) => (
            <details className="journal-entry" key={entry.id}>
              <summary>
                <span className="seq">#{entry.seq}</span>
                <span className={`type type-${entry.type.split('.')[0]}`}>{entry.type}</span>
                <span className="actor">{entry.actor}</span>
                <span className="when">{timeAgo(entry.created_at)}</span>
                <span className="hash mono">{entry.hash.slice(0, 10)}</span>
              </summary>
              <div className="journal-body">
                <pre>{JSON.stringify(entry.payload, null, 2)}</pre>
                <div className="hash-row">
                  <span>prev: <code>{entry.prev_hash.slice(0, 20)}…</code></span>
                  <span>hash: <code>{entry.hash.slice(0, 20)}…</code></span>
                </div>
              </div>
            </details>
          ))}
          {!loading && shown.length === 0 && <div className="rail-empty pad">No journal entries for this filter.</div>}
        </div>
      </div>
    </div>
  );
}
