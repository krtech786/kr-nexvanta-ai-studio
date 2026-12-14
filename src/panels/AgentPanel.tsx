import React, { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import type { Overview, Session } from '../types';
import { Icon } from '../components/Icon';
import { EmptyState, Markdown, Spinner, StatusPill, timeAgo } from '../ui';

type Notify = (message: string, tone?: 'info' | 'good' | 'bad') => void;

export function AgentPanel({ overview, refreshKey, onChanged, notify }: {
  overview: Overview;
  refreshKey: number;
  onChanged: () => void;
  notify: Notify;
}) {
  const [goal, setGoal] = useState('');
  const [starting, setStarting] = useState(false);
  const [activeId, setActiveId] = useState<string | null>(overview.sessions[0]?.id || null);
  const [active, setActive] = useState<Session | null>(null);
  const [loading, setLoading] = useState(false);
  const [deciding, setDeciding] = useState<string | null>(null);
  const [showReport, setShowReport] = useState(false);

  const loadDetail = useCallback(async (id: string) => {
    try {
      setActive(await api.session(id));
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not load session', 'bad');
    }
  }, [notify]);

  useEffect(() => {
    if (!activeId && overview.sessions[0]) setActiveId(overview.sessions[0].id);
    if (activeId && !overview.sessions.some((s) => s.id === activeId) && overview.sessions[0]) setActiveId(overview.sessions[0].id);
  }, [overview.sessions, activeId]);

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

  const start = async () => {
    if (goal.trim().length < 3) return;
    setStarting(true);
    try {
      const session = await api.createSession(overview.workspace.id, goal.trim());
      setGoal('');
      setActiveId(session.id);
      setActive(session);
      setShowReport(false);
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

  const downloadReport = () => {
    if (!active?.report) return;
    const blob = new Blob([active.report], { type: 'text/markdown' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `nexvanta-report-${active.id.slice(0, 8)}.md`;
    a.click();
    URL.revokeObjectURL(url);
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
          className="goal-input"
          rows={3}
          value={goal}
          placeholder="e.g. Add a settings screen with theme toggle, persist the choice, and add a test that verifies it."
          onChange={(e) => setGoal(e.target.value)}
          onKeyDown={(e) => { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') start(); }}
        />
        <div className="composer-actions">
          <span className="hint">⌘/Ctrl + Enter to run · {overview.providers.filter((p) => p.enabled).length} provider(s) eligible</span>
          <button className="btn btn-primary" onClick={start} disabled={starting || goal.trim().length < 3}>
            {starting ? <Spinner /> : <Icon name="play" size={15} />} {starting ? 'Planning…' : 'Run agent'}
          </button>
        </div>
      </section>

      <div className="agent-layout">
        <aside className="card session-list">
          <div className="mini-head">
            <span>Runs</span>
            <span className="count">{overview.sessions.length}</span>
          </div>
          {overview.sessions.length === 0 && <div className="rail-empty pad">No runs yet. Start one above.</div>}
          {overview.sessions.map((s) => (
            <button key={s.id} className={`session-item ${s.id === activeId ? 'active' : ''}`} onClick={() => { setActiveId(s.id); setShowReport(false); }}>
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
                </div>
                <div className="detail-actions">
                  <StatusPill status={active.status} />
                  {['interrupted', 'awaiting_approval', 'failed'].includes(active.status) && (
                    <button className="btn btn-ghost btn-sm" onClick={resume}><Icon name="play" size={14} /> Resume</button>
                  )}
                  {['running', 'planning', 'awaiting_approval'].includes(active.status) && (
                    <button className="btn btn-ghost btn-sm" onClick={cancel}><Icon name="stop" size={14} /> Cancel</button>
                  )}
                  {active.report && <button className="btn btn-ghost btn-sm" onClick={() => setShowReport((v) => !v)}><Icon name="book" size={14} /> {showReport ? 'Hide report' : 'Report'}</button>}
                  {active.report && <button className="icon-btn" title="Download report" onClick={downloadReport}><Icon name="download" size={16} /></button>}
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

              {showReport && active.report && (
                <div className="report-box">
                  <div className="mini-head"><span>Completion report</span><button className="icon-btn" onClick={downloadReport}><Icon name="download" size={15} /></button></div>
                  <Markdown text={active.report} />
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
