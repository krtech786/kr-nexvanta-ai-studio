import React, { useCallback, useEffect, useState } from 'react';
import { api, ApiError } from '../api';
import type { Approval, Checkpoint, CheckpointDiff, Overview, Workspace } from '../types';
import { Icon } from '../components/Icon';
import { bytes, EmptyState, Spinner, timeAgo } from '../ui';

type Notify = (message: string, tone?: 'info' | 'good' | 'bad') => void;

export function SafetyPanel({ workspace, overview, refreshKey, onChanged, notify }: {
  workspace: Workspace;
  overview: Overview;
  refreshKey: number;
  onChanged: () => void;
  notify: Notify;
}) {
  const [checkpoints, setCheckpoints] = useState<Checkpoint[]>(overview.checkpoints);
  const [label, setLabel] = useState('');
  const [creating, setCreating] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [diff, setDiff] = useState<CheckpointDiff | null>(null);
  const [confirmRestore, setConfirmRestore] = useState(false);
  const [busy, setBusy] = useState(false);

  const [gitStatus, setGitStatus] = useState(overview.git);
  const [gitDiff, setGitDiff] = useState('');
  const [gitLog, setGitLog] = useState<{ hash: string; author: string; date: string; subject: string }[]>([]);
  const [commitMsg, setCommitMsg] = useState('');
  const [pushApproval, setPushApproval] = useState<Approval | null>(null);
  const [repoName, setRepoName] = useState(workspace.slug);
  const [githubApproval, setGithubApproval] = useState<Approval | null>(null);
  const [githubBusy, setGithubBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setCheckpoints(await api.checkpoints(workspace.id));
      setGitStatus(await api.gitStatus(workspace.id));
      setGitLog(await api.gitLog(workspace.id));
      const d = await api.gitDiff(workspace.id);
      setGitDiff(d.diff || d.stat);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load safety data');
    }
  }, [workspace.id]);

  useEffect(() => { load(); }, [load, refreshKey]);

  const create = async () => {
    setCreating(true);
    try {
      const cp = await api.createCheckpoint(workspace.id, label.trim() || `manual ${new Date().toLocaleTimeString()}`);
      setLabel('');
      setCheckpoints(await api.checkpoints(workspace.id));
      setSelected(cp.id);
      notify('Checkpoint created', 'good');
      onChanged();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Checkpoint failed', 'bad');
    } finally {
      setCreating(false);
    }
  };

  const inspect = async (id: string) => {
    setSelected(id);
    setDiff(null);
    setConfirmRestore(false);
    try {
      setDiff(await api.checkpointDiff(workspace.id, id));
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Diff failed', 'bad');
    }
  };

  const restore = async () => {
    if (!selected) return;
    setBusy(true);
    try {
      const result = await api.restoreCheckpoint(workspace.id, selected);
      notify(`Restored ${result.files} files · safety snapshot ${result.safety_checkpoint_id.slice(0, 8)}`, 'good');
      setConfirmRestore(false);
      setSelected(null);
      setDiff(null);
      await load();
      onChanged();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Restore failed', 'bad');
    } finally {
      setBusy(false);
    }
  };

  const commit = async () => {
    if (commitMsg.trim().length < 3) return;
    try {
      const result = await api.gitCommit(workspace.id, commitMsg.trim());
      setCommitMsg('');
      notify(result.committed ? `Committed ${result.head?.slice(0, 8)}` : 'Nothing to commit', result.committed ? 'good' : 'info');
      await load();
      onChanged();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Commit failed', 'bad');
    }
  };

  const push = async (approvalId?: string) => {
    try {
      const result = await api.gitPush(workspace.id, approvalId);
      setPushApproval(null);
      notify(result.verified ? `Pushed and verified ${result.head.slice(0, 8)}` : 'Push finished but remote ref did not verify', result.verified ? 'good' : 'bad');
      await load();
    } catch (err) {
      if (err instanceof ApiError && err.status === 428 && err.approval) setPushApproval(err.approval);
      else notify(err instanceof Error ? err.message : 'Push failed', 'bad');
    }
  };

  const approvePush = async () => {
    if (!pushApproval) return;
    await api.decide(pushApproval.id, true, 'approved git push');
    await push(pushApproval.id);
  };

  const createRepo = async (approvalId?: string) => {
    setGithubBusy(true);
    try {
      const result = await api.createGitHubRepo(workspace.id, approvalId, repoName, true);
      setGithubApproval(null);
      notify(result.verified ? 'GitHub repository created and verified' : 'Repository creation returned without verification', result.verified ? 'good' : 'info');
      await load();
    } catch (err) {
      if (err instanceof ApiError && err.status === 428 && err.approval) setGithubApproval(err.approval);
      else notify(err instanceof Error ? err.message : 'GitHub create failed', 'bad');
    } finally {
      setGithubBusy(false);
    }
  };

  const approveRepo = async () => {
    if (!githubApproval) return;
    await api.decide(githubApproval.id, true, 'approved GitHub repo create');
    await createRepo(githubApproval.id);
  };

  return (
    <div className="safety-grid">
      <section className="card checkpoints-card">
        <div className="mini-head"><span>Checkpoints & rollback</span><span className="count">{checkpoints.length}</span></div>
        <div className="checkpoint-create">
          <input value={label} placeholder="Checkpoint label (optional)" onChange={(e) => setLabel(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && create()} />
          <button className="btn btn-primary btn-sm" onClick={create} disabled={creating}>{creating ? <Spinner /> : <Icon name="plus" size={14} />} Snapshot</button>
        </div>
        <div className="checkpoint-list">
          {checkpoints.map((cp) => (
            <button key={cp.id} className={`checkpoint-item ${selected === cp.id ? 'active' : ''}`} onClick={() => inspect(cp.id)}>
              <div>
                <strong>{cp.label}</strong>
                <span>{cp.file_count} files · {bytes(cp.total_bytes)} · {timeAgo(cp.created_at)}</span>
              </div>
              <Icon name="chevron" size={15} />
            </button>
          ))}
          {checkpoints.length === 0 && <EmptyState icon="shield" title="No checkpoints yet">Every agent run snapshots the workspace before writing.</EmptyState>}
        </div>

        {selected && (
          <div className="diff-box">
            {!diff && <Spinner label="Comparing…" />}
            {diff && (
              <>
                <div className="diff-summary">
                  <span className="add">+{diff.added.length} added</span>
                  <span className="mod">~{diff.modified.length} modified</span>
                  <span className="del">−{diff.removed.length} removed</span>
                </div>
                {diff.added.length > 0 && <div className="diff-files">{diff.added.map((f) => <code key={f.path}>＋ {f.path} <span>{bytes(f.size)}</span></code>)}</div>}
                {diff.removed.length > 0 && <div className="diff-files">{diff.removed.map((f) => <code key={f.path}>－ {f.path}</code>)}</div>}
                {diff.modified.map((f) => (
                  <details key={f.path} className="patch">
                    <summary>± {f.path} <span>{bytes(f.old_size)} → {bytes(f.size)}</span></summary>
                    <pre>{f.patch || 'Binary or large file changed'}</pre>
                  </details>
                ))}
                <div className="restore-row">
                  {confirmRestore ? (
                    <>
                      <span className="hint">A safety snapshot is taken first.</span>
                      <button className="btn btn-danger btn-sm" onClick={restore} disabled={busy}>{busy ? <Spinner /> : <Icon name="refresh" size={14} />} Confirm restore</button>
                      <button className="btn btn-ghost btn-sm" onClick={() => setConfirmRestore(false)}>Cancel</button>
                    </>
                  ) : (
                    <button className="btn btn-ghost btn-sm" onClick={() => setConfirmRestore(true)}><Icon name="refresh" size={14} /> Roll back to this checkpoint</button>
                  )}
                </div>
              </>
            )}
          </div>
        )}
      </section>

      <section className="card git-card">
        <div className="mini-head"><span>Git & delivery</span><span className={`pill ${gitStatus.clean ? 'pill-good' : 'pill-warn'}`}><span className="dot" />{gitStatus.initialized ? (gitStatus.clean ? 'clean' : `${gitStatus.changes.length} changes`) : 'not a repo'}</span></div>
        {!gitStatus.initialized ? (
          <button className="btn btn-ghost btn-sm" onClick={async () => { await api.gitInit(workspace.id); await load(); }}>Initialize repository</button>
        ) : (
          <>
            <div className="git-branch"><Icon name="git" size={14} /> <code>{gitStatus.branch}</code></div>
            <div className="commit-row">
              <input value={commitMsg} placeholder="Commit message" onChange={(e) => setCommitMsg(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && commit()} />
              <button className="btn btn-primary btn-sm" onClick={commit} disabled={commitMsg.trim().length < 3}>Commit local</button>
            </div>
            <details className="git-diff">
              <summary>Working diff</summary>
              <pre>{gitDiff || 'No uncommitted changes.'}</pre>
            </details>
            <details className="git-log">
              <summary>Recent commits</summary>
              <div className="log-list">
                {gitLog.map((l) => <div key={l.hash}><code>{l.hash}</code><span>{l.subject}</span><small>{l.date}</small></div>)}
                {gitLog.length === 0 && <span className="hint">No commits yet.</span>}
              </div>
            </details>
            <div className="delivery-row">
              <button className="btn btn-ghost btn-sm" onClick={() => push()}><Icon name="upload" size={14} /> Push origin</button>
              <span className="hint">verifies remote ref after push</span>
            </div>
            {pushApproval && (
              <div className="inline-approval">
                <Icon name="lock" size={15} />
                <span>Pushing publishes code externally. Approve this exact action?</span>
                <button className="btn btn-primary btn-sm" onClick={approvePush}>Approve & push</button>
                <button className="btn btn-ghost btn-sm" onClick={() => setPushApproval(null)}>Cancel</button>
              </div>
            )}
            <hr />
            <div className="mini-head"><span>Create GitHub repository</span></div>
            <div className="commit-row">
              <input value={repoName} onChange={(e) => setRepoName(e.target.value)} placeholder="repo-name" />
              <button className="btn btn-ghost btn-sm" onClick={() => createRepo()} disabled={githubBusy}>{githubBusy ? <Spinner /> : <Icon name="external" size={14} />} Create private</button>
            </div>
            {githubApproval && (
              <div className="inline-approval">
                <Icon name="lock" size={15} />
                <span>Creates a repository on GitHub using your stored token.</span>
                <button className="btn btn-primary btn-sm" onClick={approveRepo}>Approve create</button>
                <button className="btn btn-ghost btn-sm" onClick={() => setGithubApproval(null)}>Cancel</button>
              </div>
            )}
            <p className="hint">Configure a token in Providers → GitHub. Repository creation and push are approval-gated and verified before success is reported.</p>
          </>
        )}
        {error && <div className="banner banner-bad compact">{error}</div>}
      </section>
    </div>
  );
}
