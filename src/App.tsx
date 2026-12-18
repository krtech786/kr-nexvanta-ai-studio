import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError } from './api';
import { createEventSource } from './sse';
import type { Overview, SystemInfo, Workspace } from './types';
import { Icon } from './components/Icon';
import { StatusPill, Spinner } from './ui';
import { AgentPanel } from './panels/AgentPanel';
import { PersonalAgentPanel } from './panels/PersonalAgentPanel';
import { TerminalPanel } from './panels/TerminalPanel';
import { PreviewPanel } from './panels/PreviewPanel';
import { JournalPanel } from './panels/JournalPanel';
import { MemoryPanel } from './panels/MemoryPanel';
import { SafetyPanel } from './panels/SafetyPanel';
import { InputsPanel } from './panels/InputsPanel';
import { ProvidersPanel } from './panels/ProvidersPanel';
import { RepositoryPanel } from './panels/RepositoryPanel';
import { McpPanel } from './panels/McpPanel';
import { SystemPanel } from './panels/SystemPanel';
import { native } from './native';
import { hasDirtyEditorBuffers, hasState, loadTransient, saveTransient, usePersistentState } from './persistence';

const EditorPanel = React.lazy(() => import('./panels/EditorPanel').then((m) => ({ default: m.EditorPanel })));

type Tab = 'agent' | 'repository' | 'personal' | 'editor' | 'terminal' | 'preview' | 'journal' | 'memory' | 'safety' | 'inputs' | 'providers' | 'mcp' | 'system';

const TABS: { id: Tab; label: string; icon: React.ComponentProps<typeof Icon>['name'] }[] = [
  { id: 'agent', label: 'Agent', icon: 'robot' },
  { id: 'repository', label: 'Repositories', icon: 'git' },
  { id: 'personal', label: 'Personal AI', icon: 'spark' },
  { id: 'editor', label: 'Editor', icon: 'code' },
  { id: 'terminal', label: 'Terminal', icon: 'terminal' },
  { id: 'preview', label: 'Preview', icon: 'eye' },
  { id: 'journal', label: 'Journal', icon: 'clock' },
  { id: 'memory', label: 'Memory', icon: 'book' },
  { id: 'safety', label: 'Safety', icon: 'shield' },
  { id: 'inputs', label: 'Inputs', icon: 'upload' },
  { id: 'providers', label: 'Providers', icon: 'cpu' },
  { id: 'mcp', label: 'MCP', icon: 'plug' },
  { id: 'system', label: 'System', icon: 'database' },
];

const EVENT_TYPES = [
  'journal', 'session.created', 'session.planned', 'session.status', 'session.message', 'session.finished',
  'task.status', 'approval.requested', 'approval.decided', 'checkpoint.created', 'checkpoint.restored',
  'file.changed', 'input.created', 'mcp.started', 'mcp.call', 'workspace.updated', 'git.changed',
  'terminal.executed', 'provider.created',
];

export default function App() {
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [selectedId, setSelectedId] = usePersistentState<string | null>('workspace.selected', null);
  const [overview, setOverview] = useState<Overview | null>(null);
  const [system, setSystem] = useState<SystemInfo | null>(null);
  const [tab, setTab] = usePersistentState<Tab>('nav.tab', 'agent');
  const [refreshKey, setRefreshKey] = useState(0);
  const [previewNonce, setPreviewNonce] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<{ message: string; tone: 'info' | 'good' | 'bad' } | null>(null);
  const [showNew, setShowNew] = useState(false);
  const [newName, setNewName] = useState('');
  const [newTemplate, setNewTemplate] = useState('blank');
  const [creating, setCreating] = useState(false);
  const [restored, setRestored] = useState(false);
  const [agentTarget, setAgentTarget] = useState<{ id: string; nonce: number } | null>(null);
  const [newRunNonce, setNewRunNonce] = useState(0);
  const consumeAgentTarget = useCallback(() => setAgentTarget(null), []);
  const openAgentSession = useCallback((sessionId: string) => {
    setAgentTarget({ id: sessionId, nonce: Date.now() });
    setTab('agent');
  }, [setTab]);
  const startNewRun = useCallback(() => {
    setAgentTarget(null);
    setNewRunNonce((n) => n + 1);
    setTab('agent');
  }, [setTab]);
  const refreshTimer = useRef<number | undefined>(undefined);
  const panelHost = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    // A persisted tab may be stale after a UI change; fall back to the agent tab.
    if (!TABS.some((item) => item.id === tab)) setTab('agent');
  }, [tab, setTab]);

  useEffect(() => {
    // A genuine recovery indicator: only when an active run or unsaved editor buffer was restored.
    if (hasState('workspace.selected') || hasState('agent.lastActiveRun') || hasDirtyEditorBuffers()) {
      setRestored(true);
      const timer = window.setTimeout(() => setRestored(false), 8000);
      return () => window.clearTimeout(timer);
    }
  }, []);

  useEffect(() => {
    const host = panelHost.current;
    if (!host) return;
    host.scrollTop = Number(loadTransient(`scroll.${tab}`, '0')) || 0;
    const onScroll = () => saveTransient(`scroll.${tab}`, String(host.scrollTop));
    host.addEventListener('scroll', onScroll, { passive: true });
    return () => host.removeEventListener('scroll', onScroll);
  }, [tab]);

  const notify = useCallback((message: string, tone: 'info' | 'good' | 'bad' = 'info') => {
    setToast({ message, tone });
    window.setTimeout(() => setToast(null), 4200);
  }, []);

  const loadOverview = useCallback(async (id: string, silent = false) => {
    if (!silent) setLoading(true);
    try {
      const data = await api.overview(id);
      setOverview(data);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load workspace');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    (async () => {
      try {
        const [list, info] = await Promise.all([api.workspaces(), api.system().catch(() => null)]);
        setWorkspaces(list);
        setSystem(info);
        setSelectedId((current) => (current && list.some((workspace) => workspace.id === current) ? current : list[0]?.id ?? null));
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Could not reach the studio API');
      } finally {
        setLoading(false);
      }
    })();
  }, []);

  useEffect(() => {
    if (selectedId) loadOverview(selectedId);
    else setOverview(null);
  }, [selectedId, loadOverview]);

  const scheduleRefresh = useCallback(() => {
    window.clearTimeout(refreshTimer.current);
    refreshTimer.current = window.setTimeout(() => {
      if (selectedId) loadOverview(selectedId, true);
      setRefreshKey((k) => k + 1);
    }, 450);
  }, [selectedId, loadOverview]);

  useEffect(() => {
    if (!selectedId) return;
    const source = createEventSource(`/api/events?workspaceId=${encodeURIComponent(selectedId)}`);
    const onEvent = (event: MessageEvent) => {
      try {
        const payload = JSON.parse(event.data) as { type: string; data?: { action?: string } };
        if (payload.type === 'file.changed' && payload.data?.action !== 'deleted') setPreviewNonce((n) => n + 1);
      } catch { /* ignore malformed event */ }
      scheduleRefresh();
    };
    for (const type of EVENT_TYPES) source.addEventListener(type, onEvent as EventListener);
    source.onerror = () => { /* EventSource reconnects automatically */ };
    return () => { source.close(); window.clearTimeout(refreshTimer.current); };
  }, [selectedId, scheduleRefresh]);

  const refresh = useCallback(() => {
    if (selectedId) loadOverview(selectedId, true);
    setRefreshKey((k) => k + 1);
  }, [selectedId, loadOverview]);

  const createWorkspace = async (e: React.FormEvent) => {
    e.preventDefault();
    if (newName.trim().length < 2) return;
    setCreating(true);
    try {
      const created = await api.createWorkspace({ name: newName.trim(), template: newTemplate });
      const list = await api.workspaces();
      setWorkspaces(list);
      setSelectedId(created.id);
      setNewName('');
      setShowNew(false);
      setTab('agent');
      notify(`Workspace “${created.name}” created`, 'good');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not create workspace', 'bad');
    } finally {
      setCreating(false);
    }
  };

  const pendingApprovals = overview?.approvals?.length || 0;
  const runningSession = overview?.sessions?.find((s) => ['running', 'planning', 'awaiting_approval'].includes(s.status));
  const selectedWorkspace = useMemo(
    () => workspaces.find((w) => w.id === selectedId) || overview?.workspace || null,
    [workspaces, selectedId, overview],
  );

  useEffect(() => {
    document.title = selectedWorkspace ? `${selectedWorkspace.name} · KK Build` : 'KK Build';
  }, [selectedWorkspace]);

  useEffect(() => {
    if (selectedId && native.available()) native.setActiveWorkspace(selectedId);
  }, [selectedId]);

  return (
    <div className="app">
      <aside className="rail">
        <div className="brand">
          <div className="brand-mark"><Icon name="logo" size={24} /></div>
          <div>
            <div className="brand-name">KK BUILD</div>
            <div className="brand-sub">AI STUDIO</div>
          </div>
        </div>

        <div className="rail-section">
          <div className="rail-label"><span>Workspaces</span><button className="icon-btn" title="New workspace" onClick={() => setShowNew((v) => !v)}><Icon name="plus" size={16} /></button></div>
          {showNew && (
            <form className="new-workspace" onSubmit={createWorkspace}>
              <input autoFocus value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="Project name" maxLength={80} />
              <select value={newTemplate} onChange={(e) => setNewTemplate(e.target.value)}>
                <option value="blank">Blank project</option>
                <option value="demo">Starter demo app</option>
              </select>
              <div className="row">
                <button className="btn btn-primary btn-sm" disabled={creating}>{creating ? 'Creating…' : 'Create'}</button>
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => setShowNew(false)}>Cancel</button>
              </div>
            </form>
          )}
          <div className="workspace-list">
            {workspaces.map((ws) => (
              <button
                key={ws.id}
                className={`workspace-item ${ws.id === selectedId ? 'active' : ''}`}
                onClick={() => setSelectedId(ws.id)}
              >
                <span className="ws-glyph">{ws.name.slice(0, 2).toUpperCase()}</span>
                <span className="ws-meta">
                  <span className="ws-name">{ws.name}</span>
                  <span className="ws-path">{ws.path.split('/').slice(-1)[0]}</span>
                </span>
                {ws.id === selectedId && <span className="ws-active-dot" />}
              </button>
            ))}
            {workspaces.length === 0 && !loading && <div className="rail-empty">No workspaces yet.</div>}
          </div>
        </div>

        <div className="rail-spacer" />
        <div className="rail-footer">
          <div className="rail-status">
            <span className={`live-dot ${overview ? 'on' : ''}`} />
            {overview ? 'Local engine connected' : 'Connecting…'}
          </div>
          <button className="rail-link" onClick={() => setTab('system')}>
            <Icon name="database" size={14} /> v{system?.app.version || '0.1.0'} · {system?.app.build || 'dev'}
          </button>
        </div>
      </aside>

      <main className="main">
        {selectedWorkspace ? (
          <>
            <header className="topbar">
              <div className="topbar-title">
                <h1>{selectedWorkspace.name}</h1>
                <div className="topbar-sub">
                  <span className="mono path" title={selectedWorkspace.path}>{selectedWorkspace.path}</span>
                  {overview?.git?.initialized ? (
                    <span className="git-tag"><Icon name="git" size={13} /> {overview.git.branch}{overview.git.clean === false ? ` · ${overview.git.changes.length} change${overview.git.changes.length === 1 ? '' : 's'}` : ' · clean'}</span>
                  ) : (
                    <button className="mini-link" onClick={async () => { await api.gitInit(selectedWorkspace.id); refresh(); }}>init git</button>
                  )}
                </div>
              </div>
              <div className="topbar-actions">
                {restored && <span className="restored-tag"><Icon name="refresh" size={13} /> Resumed Project</span>}
                {runningSession && <span className="running-tag"><span className="spinner" />{runningSession.status.replace('_', ' ')}</span>}
                <button className="icon-btn" title="Refresh" onClick={refresh}><Icon name="refresh" size={17} /></button>
                <button className="btn btn-primary btn-sm" onClick={startNewRun}><Icon name="spark" size={15} /> New run</button>
              </div>
            </header>

            <nav className="tabs" aria-label="Workbench">
              {TABS.map((item) => (
                <button key={item.id} className={`tab ${tab === item.id ? 'active' : ''}`} onClick={() => setTab(item.id)}>
                  <Icon name={item.icon} size={16} />
                  <span>{item.label}</span>
                  {item.id === 'agent' && pendingApprovals > 0 && <span className="tab-badge">{pendingApprovals}</span>}
                </button>
              ))}
            </nav>

            <div className="panel-host" ref={panelHost}>
              {loading && !overview && <div className="center-state"><Spinner label="Loading workspace…" /></div>}
              {error && <div className="banner banner-bad"><Icon name="alert" size={16} /> {error}</div>}
              {overview && tab === 'agent' && (
                <AgentPanel
                  overview={overview}
                  refreshKey={refreshKey}
                  onChanged={refresh}
                  notify={notify}
                  targetSessionId={agentTarget?.id ?? null}
                  targetNonce={agentTarget?.nonce ?? 0}
                  newRunNonce={newRunNonce}
                  onTargetConsumed={consumeAgentTarget}
                />
              )}
              {overview && tab === 'repository' && (
                <RepositoryPanel
                  workspace={overview.workspace}
                  refreshKey={refreshKey}
                  onChanged={refresh}
                  notify={notify}
                  onOpenAgent={openAgentSession}
                />
              )}
              {overview && tab === 'personal' && <PersonalAgentPanel overview={overview} refreshKey={refreshKey} onChanged={refresh} notify={notify} />}
              {overview && tab === 'editor' && (
                <React.Suspense fallback={<div className="center-state"><Spinner label="Loading editor…" /></div>}>
                  <EditorPanel workspace={overview.workspace} refreshKey={refreshKey} onChanged={refresh} notify={notify} />
                </React.Suspense>
              )}
              {overview && tab === 'terminal' && <TerminalPanel workspace={overview.workspace} notify={notify} onChanged={refresh} />}
              {overview && tab === 'preview' && <PreviewPanel workspace={overview.workspace} previewNonce={previewNonce} />}
              {overview && tab === 'journal' && <JournalPanel workspace={overview.workspace} refreshKey={refreshKey} />}
              {overview && tab === 'memory' && <MemoryPanel workspace={overview.workspace} overview={overview} refreshKey={refreshKey} onChanged={refresh} notify={notify} />}
              {overview && tab === 'safety' && <SafetyPanel workspace={overview.workspace} overview={overview} refreshKey={refreshKey} onChanged={refresh} notify={notify} />}
              {overview && tab === 'inputs' && <InputsPanel workspace={overview.workspace} overview={overview} refreshKey={refreshKey} onChanged={refresh} notify={notify} />}
              {overview && tab === 'providers' && <ProvidersPanel refreshKey={refreshKey} onChanged={refresh} notify={notify} />}
              {overview && tab === 'mcp' && <McpPanel workspace={overview.workspace} refreshKey={refreshKey} onChanged={refresh} notify={notify} />}
              {overview && tab === 'system' && <SystemPanel workspace={overview.workspace} overview={overview} refreshKey={refreshKey} onChanged={refresh} notify={notify} />}
            </div>
          </>
        ) : (
          <div className="welcome">
            <div className="welcome-mark"><Icon name="logo" size={42} /></div>
            <p className="eyebrow">ANDROID-FIRST · LOCAL-FIRST</p>
            <h1>Build software from your pocket.</h1>
            <p className="welcome-sub">Create a workspace to get a real project folder, a durable command journal, and an agent that can edit, run and verify code.</p>
            {error && <div className="banner banner-bad">{error}</div>}
            <button className="btn btn-primary" onClick={() => setShowNew(true)}><Icon name="plus" size={16} /> Create your first workspace</button>
            <div className="welcome-grid">
              <div><Icon name="shield" size={18} /><h3>Durable by design</h3><p>State lives in SQLite and files, never in chat memory.</p></div>
              <div><Icon name="cpu" size={18} /><h3>Zero-budget ready</h3><p>Route local or free providers with quotas and fallback.</p></div>
              <div><Icon name="terminal" size={18} /><h3>Real execution</h3><p>Editor, shell and preview backed by the actual workspace.</p></div>
            </div>
          </div>
        )}
      </main>

      {toast && <div className={`toast toast-${toast.tone}`}>{toast.message}</div>}
    </div>
  );
}
