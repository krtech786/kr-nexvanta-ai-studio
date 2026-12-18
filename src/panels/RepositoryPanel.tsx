import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError } from '../api';
import type {
  Approval,
  OAuthConnection,
  OAuthProviderInfo,
  RepositoryAnalysis,
  RepositoryAnalysisList,
  RepositoryBranches,
  RepositoryCompare,
  RepositoryConnection,
  RepositoryFileDiff,
  RepositorySearchItem,
  RepositorySearchResponse,
  RepositorySyncConflict,
  RepositorySyncRun,
  RepositorySyncStatus,
  Session,
  SystemInfo,
  Workspace,
} from '../types';
import { Icon } from '../components/Icon';
import { EmptyState, Markdown, Spinner, StatusPill, bytes, copyText, timeAgo } from '../ui';

type Notify = (message: string, tone?: 'info' | 'good' | 'bad') => void;
type IconName = React.ComponentProps<typeof Icon>['name'];

type RepoSection =
  | 'discover' | 'analysis' | 'reports' | 'connections' | 'sync' | 'compare'
  | 'diff' | 'conflicts' | 'history' | 'oauth' | 'integrations' | 'security';

const SECTIONS: { id: RepoSection; label: string; icon: IconName }[] = [
  { id: 'discover', label: 'Discovery', icon: 'search' },
  { id: 'analysis', label: 'Analysis', icon: 'cpu' },
  { id: 'reports', label: 'Reports', icon: 'book' },
  { id: 'connections', label: 'Connections', icon: 'folder' },
  { id: 'sync', label: 'Two-Way Sync', icon: 'refresh' },
  { id: 'compare', label: 'Branch Compare', icon: 'git' },
  { id: 'diff', label: 'File Diff', icon: 'file' },
  { id: 'conflicts', label: 'Merge Conflicts', icon: 'merge' },
  { id: 'history', label: 'Sync History', icon: 'clock' },
  { id: 'oauth', label: 'OAuth Connections', icon: 'key' },
  { id: 'integrations', label: 'API Integrations', icon: 'plug' },
  { id: 'security', label: 'Security & Permissions', icon: 'shield' },
];

interface PendingAction {
  approval: Approval;
  label: string;
  retry: (approvalId: string) => Promise<void>;
}

interface ResolutionDraft {
  choice: 'ours' | 'theirs' | 'content';
  content?: string;
}

const EMPTY_CONN_FORM = {
  provider: 'github',
  fullName: '',
  defaultBranch: 'main',
  localPath: '.',
  privateRepo: false,
  oauthConnectionId: '',
};

const EMPTY_IMPORT_FORM = {
  fullName: '',
  branch: '',
  targetDir: '',
  oauthConnectionId: '',
  defaultBranch: 'main',
};

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : 'Request failed';
}

function shortSha(value?: string | null): string {
  return value ? value.slice(0, 7) : '—';
}

function formatDate(iso?: string | null): string {
  if (!iso) return '—';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
}

function canRollback(run: RepositorySyncRun): boolean {
  if (run.status === 'rolled_back' || run.direction !== 'pull') return false;
  if (typeof run.can_rollback === 'boolean') return run.can_rollback;
  return Boolean(run.checkpoint_id) && ['completed', 'failed'].includes(run.status);
}

function decisionClass(decision?: string): string {
  const value = String(decision || '').toUpperCase();
  if (value === 'REUSE') return 'decision-reuse';
  if (value === 'ADAPT') return 'decision-adapt';
  if (value === 'REBUILD') return 'decision-rebuild';
  if (value === 'REJECT') return 'decision-reject';
  return 'decision-unknown';
}

export function RepositoryPanel({ workspace, refreshKey, onChanged, notify, onOpenAgent }: {
  workspace: Workspace;
  refreshKey: number;
  onChanged: () => void;
  notify: Notify;
  onOpenAgent?: (sessionId: string) => void;
}) {
  const [section, setSection] = useState<RepoSection>('discover');
  const [initialLoading, setInitialLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<PendingAction | null>(null);

  const [connections, setConnections] = useState<RepositoryConnection[]>([]);
  const [selectedConnId, setSelectedConnId] = useState<string | null>(null);
  const [analyses, setAnalyses] = useState<RepositoryAnalysisList[]>([]);
  const [activeAnalysis, setActiveAnalysis] = useState<RepositoryAnalysis | null>(null);
  const [oauthProviders, setOauthProviders] = useState<OAuthProviderInfo[]>([]);
  const [oauthConnections, setOauthConnections] = useState<OAuthConnection[]>([]);
  const [scopeSelection, setScopeSelection] = useState<Record<string, string[]>>({});
  const [systemInfo, setSystemInfo] = useState<SystemInfo | null>(null);

  const [query, setQuery] = useState('');
  const [searchOAuthId, setSearchOAuthId] = useState('');
  const [searchResult, setSearchResult] = useState<RepositorySearchResponse | null>(null);
  const [importForm, setImportForm] = useState(EMPTY_IMPORT_FORM);
  const [importSummary, setImportSummary] = useState<string | null>(null);
  const [connForm, setConnForm] = useState(EMPTY_CONN_FORM);
  const [confirmDeleteConn, setConfirmDeleteConn] = useState<string | null>(null);

  const [analyzeDir, setAnalyzeDir] = useState('.');
  const [aiError, setAiError] = useState<string | null>(null);
  const [sessionGoal, setSessionGoal] = useState('');
  const [sessionMode, setSessionMode] = useState('readonly');
  const [createdSession, setCreatedSession] = useState<Session | null>(null);

  const [syncStatus, setSyncStatus] = useState<RepositorySyncStatus | null>(null);
  const [syncBranches, setSyncBranches] = useState<RepositoryBranches | null>(null);
  const [syncCommits, setSyncCommits] = useState<{ hash: string; short_hash?: string; author?: string; date?: string; subject?: string }[]>([]);
  const [syncHistoryItems, setSyncHistoryItems] = useState<RepositorySyncRun[]>([]);
  const [syncLoading, setSyncLoading] = useState(false);
  const [syncLoadError, setSyncLoadError] = useState<string | null>(null);
  const [syncBranch, setSyncBranch] = useState('');
  const [activeRun, setActiveRun] = useState<RepositorySyncRun | null>(null);
  const [resolutions, setResolutions] = useState<Record<string, ResolutionDraft>>({});
  const resolutionsRef = useRef<Record<string, ResolutionDraft>>({});
  const [createdPr, setCreatedPr] = useState<{ number: number; html_url: string; state: string; verified: boolean } | null>(null);
  const [prForm, setPrForm] = useState({ title: '', body: '', head: '', base: '' });

  const [compareBase, setCompareBase] = useState('');
  const [compareHead, setCompareHead] = useState('');
  const [compareResult, setCompareResult] = useState<RepositoryCompare | null>(null);
  const [diffBase, setDiffBase] = useState('');
  const [diffHead, setDiffHead] = useState('');
  const [diffPath, setDiffPath] = useState('');
  const [fileDiff, setFileDiff] = useState<RepositoryFileDiff | null>(null);

  const [configProvider, setConfigProvider] = useState<string | null>(null);
  const [configForm, setConfigForm] = useState({ clientId: '', clientSecret: '' });
  const [confirmRevoke, setConfirmRevoke] = useState<string | null>(null);

  useEffect(() => {
    resolutionsRef.current = resolutions;
  }, [resolutions]);

  const selectedConnection = useMemo(
    () => connections.find((conn) => conn.id === selectedConnId) || null,
    [connections, selectedConnId],
  );
  const githubOAuthConnections = useMemo(
    () => oauthConnections.filter((conn) => conn.provider === 'github' && conn.status === 'connected'),
    [oauthConnections],
  );

  const handleError = useCallback((err: unknown, label: string, retry: (approvalId: string) => Promise<void>) => {
    if (err instanceof ApiError && err.status === 428 && err.approval) {
      setPending({ approval: err.approval, label, retry });
      notify(`Approval required: ${label}`, 'info');
      onChanged();
      return;
    }
    const message = errMessage(err);
    setError(message);
    notify(message, 'bad');
  }, [notify, onChanged]);

  const loadSyncFor = useCallback(async (connectionId: string, { silent = false } = {}) => {
    if (!silent) setSyncLoading(true);
    const [statusRes, branchesRes, commitsRes, historyRes] = await Promise.allSettled([
      api.syncStatus(workspace.id, connectionId),
      api.syncBranches(workspace.id, connectionId),
      api.syncCommits(workspace.id, connectionId),
      api.syncHistory(workspace.id, connectionId),
    ]);
    const errors: string[] = [];
    if (statusRes.status === 'fulfilled') setSyncStatus(statusRes.value);
    else { setSyncStatus(null); errors.push(errMessage(statusRes.reason)); }
    if (branchesRes.status === 'fulfilled') setSyncBranches(branchesRes.value);
    else setSyncBranches(null);
    if (commitsRes.status === 'fulfilled') setSyncCommits(commitsRes.value);
    else setSyncCommits([]);
    if (historyRes.status === 'fulfilled') setSyncHistoryItems(historyRes.value);
    else { setSyncHistoryItems([]); errors.push(errMessage(historyRes.reason)); }
    setSyncLoadError(errors.length ? errors[0] : null);
    setSyncLoading(false);
  }, [workspace.id]);

  const loadAll = useCallback(async () => {
    const [connRes, analysesRes, providersRes, oauthRes, systemRes] = await Promise.allSettled([
      api.repoConnections(workspace.id),
      api.repoAnalyses(workspace.id),
      api.oauthProviders(),
      api.oauthConnections(workspace.id),
      api.system(),
    ]);
    const errors: string[] = [];
    if (connRes.status === 'fulfilled') setConnections(connRes.value);
    else errors.push(errMessage(connRes.reason));
    if (analysesRes.status === 'fulfilled') setAnalyses(analysesRes.value);
    else errors.push(errMessage(analysesRes.reason));
    if (providersRes.status === 'fulfilled') {
      const providers = providersRes.value;
      setOauthProviders(providers);
      setScopeSelection((prev) => {
        const next = { ...prev };
        for (const provider of providers) {
          if (!next[provider.id]) next[provider.id] = [...provider.default_scopes];
        }
        return next;
      });
    } else errors.push(errMessage(providersRes.reason));
    if (oauthRes.status === 'fulfilled') setOauthConnections(oauthRes.value);
    else errors.push(errMessage(oauthRes.reason));
    if (systemRes.status === 'fulfilled') setSystemInfo(systemRes.value);
    if (errors.length) setError(errors.join(' · '));
    setInitialLoading(false);
  }, [workspace.id]);

  useEffect(() => {
    void loadAll();
  }, [loadAll, refreshKey]);

  useEffect(() => {
    setSelectedConnId((prev) => (prev && connections.some((conn) => conn.id === prev) ? prev : connections[0]?.id ?? null));
  }, [connections]);

  useEffect(() => {
    setActiveRun(null);
    setResolutions({});
    setResolutionsRefCurrent({});
    setCreatedPr(null);
    setCompareResult(null);
    setFileDiff(null);
    setSessionGoal('');
    setCreatedSession(null);
    setSyncLoadError(null);
    if (selectedConnId) void loadSyncFor(selectedConnId);
    else {
      setSyncStatus(null);
      setSyncBranches(null);
      setSyncCommits([]);
      setSyncHistoryItems([]);
    }
  }, [selectedConnId, refreshKey, loadSyncFor]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const result = params.get('oauth');
    if (!result) return;
    const provider = params.get('provider') || '';
    // Do not show success toast solely based on URL param — refresh actual server
    // connection status first. loadAll() below will confirm the real state.
    if (result === 'error') {
      const message = `OAuth authorization did not complete${provider ? ` for ${provider}` : ''}. Check provider configuration and try again.`;
      setError(message);
      notify(message, 'bad');
      setSection('oauth');
    }
    try { window.history.replaceState({}, '', window.location.pathname + window.location.hash); } catch { /* ignore */ }
    void loadAll();
  }, [loadAll, notify]);

  function setResolutionsRefCurrent(value: Record<string, ResolutionDraft>) {
    resolutionsRef.current = value;
  }

  const decidePending = async (approve: boolean) => {
    if (!pending) return;
    const action = pending;
    setBusy('approval');
    setError(null);
    try {
      await api.decide(action.approval.id, approve, approve ? `approved in repository panel: ${action.label}` : `denied in repository panel: ${action.label}`);
      setPending(null);
      onChanged();
      if (approve) {
        notify(`Approved — continuing: ${action.label}`, 'info');
        await action.retry(action.approval.id);
      } else {
        notify('Request denied — no changes were made', 'info');
      }
    } catch (err) {
      setError(errMessage(err));
      notify(errMessage(err), 'bad');
    } finally {
      setBusy(null);
    }
  };

  /* ------------------------------ discovery ------------------------------ */

  const doSearch = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const value = query.trim();
    if (value.length < 2) {
      notify('Search query must be at least 2 characters', 'bad');
      return;
    }
    setBusy('search');
    setError(null);
    try {
      const result = await api.repoSearch(workspace.id, value, searchOAuthId || undefined);
      setSearchResult(result);
    } catch (err) {
      setSearchResult(null);
      setError(errMessage(err));
      notify(errMessage(err), 'bad');
    } finally {
      setBusy(null);
    }
  };

  const listAuthorizedRepos = async () => {
    if (!searchOAuthId) return;
    setBusy('search-auth');
    setError(null);
    try {
      const result = await api.repoAuthenticated(workspace.id, searchOAuthId);
      setSearchResult({
        query: 'authorized repositories',
        authenticated: true,
        public_only: false,
        total_count: result.items.length,
        items: result.items,
        source: 'github',
      });
    } catch (err) {
      setSearchResult(null);
      setError(errMessage(err));
      notify(errMessage(err), 'bad');
    } finally {
      setBusy(null);
    }
  };

  const selectForImport = (item: RepositorySearchItem) => {
    const safeName = `${item.owner}-${item.name}`.replace(/[^A-Za-z0-9._-]/g, '-');
    if (item.private && !searchOAuthId && !importForm.oauthConnectionId) {
      notify('Private repositories require an authorized GitHub OAuth connection in the import form', 'bad');
      return;
    }
    setImportForm({
      fullName: item.full_name,
      branch: item.default_branch || '',
      targetDir: `repos/${safeName}`,
      oauthConnectionId: item.private ? (searchOAuthId || importForm.oauthConnectionId) : importForm.oauthConnectionId,
      defaultBranch: item.default_branch || 'main',
    });
    setImportSummary(null);
    notify('Import form filled — review destination and approve the import', 'info');
  };

  const doImport = async (approvalId?: string) => {
    const fullName = importForm.fullName.trim();
    const targetDir = importForm.targetDir.trim();
    if (!fullName || !targetDir) {
      notify('Repository (owner/name) and an empty destination folder are required', 'bad');
      return;
    }
    setBusy('import');
    setError(null);
    try {
      const result = await api.importRepo(workspace.id, {
        fullName,
        targetDir,
        branch: importForm.branch.trim() || undefined,
        approvalId,
        oauthConnectionId: importForm.oauthConnectionId || undefined,
        defaultBranch: importForm.defaultBranch.trim() || undefined,
      });
      if (result.imported) {
        const label = result.connection?.full_name || fullName;
        const folder = result.target_dir || result.connection?.local_path || targetDir;
        setImportSummary(`Imported ${label} into ${folder}${result.commit_sha ? ` at ${shortSha(result.commit_sha)}` : ''}.`);
        notify(`Repository imported: ${label}`, 'good');
        setImportForm(EMPTY_IMPORT_FORM);
        if (result.connection) setSelectedConnId(result.connection.id);
        await loadAll();
        if (result.connection) await loadSyncFor(result.connection.id);
        onChanged();
      } else {
        const message = 'Import response did not confirm success; check the workspace files before relying on it.';
        setError(message);
        notify(message, 'bad');
      }
    } catch (err) {
      handleError(err, 'import repository', (id) => doImport(id));
    } finally {
      setBusy(null);
    }
  };

  /* ------------------------------ connections ---------------------------- */

  const addConnection = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!connForm.fullName.trim()) {
      notify('Repository full name is required', 'bad');
      return;
    }
    setBusy('add-conn');
    setError(null);
    try {
      const created = await api.addRepoConnection(workspace.id, {
        provider: connForm.provider,
        fullName: connForm.fullName.trim(),
        defaultBranch: connForm.defaultBranch.trim() || 'main',
        localPath: connForm.localPath.trim() || '.',
        private: connForm.privateRepo,
        oauthConnectionId: connForm.oauthConnectionId || null,
      });
      notify(`Repository connection linked: ${created.full_name}`, 'good');
      setConnForm(EMPTY_CONN_FORM);
      await loadAll();
      setSelectedConnId(created.id);
      onChanged();
    } catch (err) {
      setError(errMessage(err));
      notify(errMessage(err), 'bad');
    } finally {
      setBusy(null);
    }
  };

  const removeConnection = async (id: string) => {
    setBusy(`delconn:${id}`);
    setError(null);
    try {
      await api.deleteRepoConnection(workspace.id, id);
      setConfirmDeleteConn(null);
      notify('Repository connection removed (workspace files were not deleted)', 'info');
      await loadAll();
      onChanged();
    } catch (err) {
      setError(errMessage(err));
      notify(errMessage(err), 'bad');
    } finally {
      setBusy(null);
    }
  };

  /* ------------------------------- analysis ------------------------------ */

  const runAnalyze = async (opts: { connectionId?: string; targetDir?: string }) => {
    setBusy('analyze');
    setError(null);
    setAiError(null);
    try {
      const analysis = await api.analyzeRepo(workspace.id, opts);
      setActiveAnalysis(analysis);
      setCreatedSession(null);
      setSection('analysis');
      notify(`Analysis complete — ${analysis.report?.decision?.decision || 'decision'} (${analysis.report?.license?.spdx || 'license unknown'})`, 'good');
      setAnalyses(await api.repoAnalyses(workspace.id));
      onChanged();
    } catch (err) {
      setError(errMessage(err));
      notify(errMessage(err), 'bad');
    } finally {
      setBusy(null);
    }
  };

  const submitAnalyzeDir = async (e: React.FormEvent) => {
    e.preventDefault();
    const targetDir = analyzeDir.trim();
    if (!targetDir) {
      notify('Enter a workspace-relative directory to analyze', 'bad');
      return;
    }
    await runAnalyze({ targetDir });
  };

  const openAnalysis = async (id: string) => {
    setBusy(`analysis:${id}`);
    setError(null);
    setAiError(null);
    try {
      const full = await api.repoAnalysis(workspace.id, id);
      setActiveAnalysis(full);
      setCreatedSession(null);
      setSessionGoal('');
    } catch (err) {
      setError(errMessage(err));
      notify(errMessage(err), 'bad');
    } finally {
      setBusy(null);
    }
  };

  const runAiInsights = async (analysisId: string, approvalId?: string) => {
    setBusy('ai');
    setError(null);
    setAiError(null);
    try {
      const result = await api.repoAnalyzeAi(workspace.id, analysisId, approvalId);
      setActiveAnalysis(result.analysis);
      if (result.insights?.ok) {
        notify(`AI insights generated${result.insights.provider?.name ? ` via ${result.insights.provider.name}` : ''}`, 'good');
      } else {
        const message = result.insights?.error || 'AI provider unavailable; the static report was preserved.';
        setAiError(message);
        notify(`AI insights unavailable: ${message}`, 'bad');
      }
      setAnalyses(await api.repoAnalyses(workspace.id));
    } catch (err) {
      handleError(err, 'generate repository AI insights', (id) => runAiInsights(analysisId, id));
    } finally {
      setBusy(null);
    }
  };

  const startSession = async (approvalId?: string) => {
    if (!activeAnalysis) return;
    setBusy('session');
    setError(null);
    try {
      const result = await api.repoCreateSession(workspace.id, activeAnalysis.id, {
        goal: sessionGoal.trim(),
        mode: sessionMode,
      });
      setCreatedSession(result.session);
      setSessionGoal('');
      notify(`Repository agent session created (${result.session.status})`, 'good');
      onChanged();
    } catch (err) {
      const message = errMessage(err);
      setError(message);
      notify(message, 'bad');
    } finally {
      setBusy(null);
    }
  };

  /* --------------------------------- sync -------------------------------- */

  const createPreview = async (direction: 'pull' | 'push') => {
    if (!selectedConnId) return;
    const branch = syncBranch.trim() || undefined;
    setBusy(direction === 'pull' ? 'pull-preview' : 'push-preview');
    setError(null);
    try {
      const run = direction === 'pull'
        ? await api.syncPullPreview(workspace.id, selectedConnId, branch)
        : await api.syncPushPreview(workspace.id, selectedConnId, branch);
      setActiveRun(run);
      setResolutions({});
      setResolutionsRefCurrent({});
      setCreatedPr(null);
      notify(`${direction === 'pull' ? 'Pull' : 'Push'} preview ready — review before applying`, 'good');
      try { setSyncHistoryItems(await api.syncHistory(workspace.id, selectedConnId)); } catch { /* history refresh is non-critical */ }
    } catch (err) {
      setError(errMessage(err));
      notify(errMessage(err), 'bad');
    } finally {
      setBusy(null);
    }
  };

  const buildResolutions = (run: RepositorySyncRun) => {
    const out: Record<string, 'ours' | 'theirs' | { choice: 'content'; content: string }> = {};
    for (const conflict of run.preview?.conflicts || []) {
      const draft = resolutionsRef.current[conflict.path];
      if (!draft) continue;
      out[conflict.path] = draft.choice === 'content'
        ? { choice: 'content', content: draft.content ?? '' }
        : draft.choice;
    }
    return out;
  };

  const applyRun = async (run: RepositorySyncRun, approvalId?: string) => {
    setBusy('apply');
    setError(null);
    try {
      const updated = await api.syncApply(workspace.id, run.id, {
        approvalId,
        ...(run.direction === 'pull' ? { resolutions: buildResolutions(run) } : {}),
      });
      setActiveRun(updated);
      if (updated.direction === 'pull') {
        setResolutions({});
        setResolutionsRefCurrent({});
      }
      const applied = updated.result?.applied === true;
      const pushedVerified = updated.result?.pushed === true && updated.result?.verified === true;
      if (run.direction === 'pull' && applied) {
        notify(`Pull applied${updated.result?.merge_commit ? ' with merge commit' : ''}${updated.result?.checkpoint_id ? ' · checkpoint recorded' : ''}`, 'good');
      } else if (run.direction === 'push' && pushedVerified) {
        notify('Push completed and verified against remote head', 'good');
      } else {
        notify('Sync finished without a verified success flag — review the result', 'bad');
      }
      await loadSyncFor(run.connection_id, { silent: true });
      await loadAll();
      onChanged();
    } catch (err) {
      handleError(err, run.direction === 'pull' ? 'apply pull sync' : 'push commits', (id) => applyRun(run, id));
      await loadSyncFor(run.connection_id, { silent: true });
    } finally {
      setBusy(null);
    }
  };

  const rollbackRun = async (runId: string, approvalId?: string) => {
    setBusy(`rollback:${runId}`);
    setError(null);
    try {
      const result = await api.syncRollback(workspace.id, runId, approvalId);
      if (result.rolled_back === true) {
        notify(`Rollback restored ${result.files ?? 0} file(s)${result.history_reset ? ' · local history reset' : ''}`, 'good');
        if (activeRun?.id === runId) setActiveRun(result.run);
      } else {
        notify('Rollback response did not confirm success', 'bad');
      }
      if (selectedConnId) await loadSyncFor(selectedConnId, { silent: true });
      await loadAll();
      onChanged();
    } catch (err) {
      handleError(err, 'rollback sync run', (id) => rollbackRun(runId, id));
      if (selectedConnId) await loadSyncFor(selectedConnId, { silent: true });
    } finally {
      setBusy(null);
    }
  };

  const submitPr = async (approvalId?: string) => {
    if (!selectedConnection) return;
    const title = prForm.title.trim();
    if (title.length < 3) {
      notify('Pull request title must be at least 3 characters', 'bad');
      return;
    }
    const head = prForm.head.trim() || syncStatus?.branch || selectedConnection.default_branch;
    const base = prForm.base.trim() || selectedConnection.default_branch;
    setBusy('pr');
    setError(null);
    setCreatedPr(null);
    try {
      const result = await api.createRepoPullRequest(workspace.id, selectedConnection.id, {
        title,
        body: prForm.body,
        head,
        base,
        approvalId,
      });
      const pr = result.pull_request;
      if (result.created && pr?.number && pr?.html_url) {
        setCreatedPr(pr);
        notify(`Pull request #${pr.number} created on GitHub`, 'good');
      } else {
        const message = 'Pull request response did not confirm creation';
        setError(message);
        notify(message, 'bad');
      }
    } catch (err) {
      handleError(err, 'create pull request', (id) => submitPr(id));
    } finally {
      setBusy(null);
    }
  };

  const updateResolution = (path: string, value: string, fallbackContent: string) => {
    setResolutions((prev) => {
      const next = { ...prev };
      if (!value) {
        delete next[path];
      } else if (value === 'content') {
        next[path] = { choice: 'content', content: prev[path]?.content ?? fallbackContent };
      } else if (value === 'ours' || value === 'theirs') {
        next[path] = { choice: value };
      }
      return next;
    });
  };

  const updateResolutionContent = (path: string, content: string) => {
    setResolutions((prev) => ({ ...prev, [path]: { choice: 'content', content } }));
  };

  /* ------------------------------- compare ------------------------------- */

  const runCompare = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!selectedConnId) return;
    const base = compareBase.trim() || selectedConnection?.default_branch || 'main';
    const head = compareHead.trim() || syncStatus?.branch || '';
    if (!head) {
      notify('Enter a head branch or revision to compare', 'bad');
      return;
    }
    setBusy('compare');
    setError(null);
    try {
      const result = await api.syncCompare(workspace.id, selectedConnId, base, head);
      setCompareResult(result);
      setCompareBase(result.base);
      setCompareHead(result.head);
      notify(`${result.files.length} changed file(s), ${result.ahead} commit(s) ahead`, 'good');
    } catch (err) {
      setCompareResult(null);
      setError(errMessage(err));
      notify(errMessage(err), 'bad');
    } finally {
      setBusy(null);
    }
  };

  const loadFileDiff = async (base: string, head: string, filePath: string) => {
    if (!selectedConnId) return;
    if (!base.trim() || !head.trim() || !filePath.trim()) {
      notify('Base revision, head revision and file path are required', 'bad');
      return;
    }
    setBusy('diff');
    setError(null);
    try {
      const result = await api.syncFileDiff(workspace.id, selectedConnId, base.trim(), head.trim(), filePath.trim());
      setFileDiff(result);
      setDiffBase(base.trim());
      setDiffHead(head.trim());
      setDiffPath(result.path);
      setSection('diff');
    } catch (err) {
      setFileDiff(null);
      setError(errMessage(err));
      notify(errMessage(err), 'bad');
    } finally {
      setBusy(null);
    }
  };

  /* -------------------------------- oauth -------------------------------- */

  const saveProviderConfig = async (e: React.FormEvent, providerId: string) => {
    e.preventDefault();
    const clientId = configForm.clientId.trim();
    const clientSecret = configForm.clientSecret.trim();
    if (!clientId && !clientSecret) {
      notify('Enter a client ID or client secret', 'bad');
      return;
    }
    setBusy(`config:${providerId}`);
    setError(null);
    try {
      const updated = await api.configureOAuthProvider(providerId, {
        ...(clientId ? { clientId } : {}),
        ...(clientSecret ? { clientSecret } : {}),
      });
      setOauthProviders((prev) => prev.map((item) => (item.id === providerId ? updated : item)));
      setConfigForm({ clientId: '', clientSecret: '' });
      setConfigProvider(null);
      notify(`OAuth client configuration saved for ${updated.label}`, 'good');
    } catch (err) {
      setError(errMessage(err));
      notify(errMessage(err), 'bad');
    } finally {
      setBusy(null);
    }
  };

  const startOAuth = async (provider: OAuthProviderInfo) => {
    const scopes = scopeSelection[provider.id] || provider.default_scopes;
    if (scopes.length === 0) {
      notify('Select at least one OAuth scope', 'bad');
      return;
    }
    setBusy(`oauth:${provider.id}`);
    setError(null);
    try {
      const started = await api.startOAuth(workspace.id, provider.id, scopes);
      if (!started?.authorization_url) throw new Error('OAuth start did not return an authorization URL');
      notify(`Redirecting to ${provider.label} authorization (${started.scopes.length} scope(s))…`, 'info');
      window.location.assign(started.authorization_url);
    } catch (err) {
      setError(errMessage(err));
      notify(errMessage(err), 'bad');
    } finally {
      setBusy(null);
    }
  };

  const refreshOAuth = async (connId: string) => {
    setBusy(`oauth-refresh:${connId}`);
    setError(null);
    try {
      await api.refreshOAuth(workspace.id, connId);
      notify('OAuth tokens refreshed', 'good');
      await loadAll();
    } catch (err) {
      setError(errMessage(err));
      notify(errMessage(err), 'bad');
    } finally {
      setBusy(null);
    }
  };

  const revokeOAuth = async (connId: string) => {
    setBusy(`oauth-revoke:${connId}`);
    setError(null);
    try {
      await api.revokeOAuth(workspace.id, connId);
      setConfirmRevoke(null);
      notify('OAuth connection revoked', 'info');
      await loadAll();
      onChanged();
    } catch (err) {
      setError(errMessage(err));
      notify(errMessage(err), 'bad');
    } finally {
      setBusy(null);
    }
  };

  /* -------------------------------- render ------------------------------- */

  const renderConflictEditor = (conflict: RepositorySyncConflict) => {
    const draft = resolutions[conflict.path];
    const choice = draft?.choice || '';
    const fallback = conflict.local_preview ?? conflict.remote_preview ?? conflict.conflict_preview ?? '';
    const risky = ['binary', 'too_large', 'too_many_lines', 'overlap_internal'].includes(conflict.type || '')
      || (conflict.type || '').includes('delete_modify');
    return (
      <div className="repo-conflict" key={conflict.path}>
        <div className="repo-conflict-head">
          <code>{conflict.path}</code>
          <span className="tag">{conflict.type || 'content'}</span>
          {choice
            ? <span className="tag tag-offline">resolved: {choice}</span>
            : <span className="tag tag-paid">unresolved</span>}
        </div>
        {risky && (
          <div className="hint">Conflict type <code>{conflict.type}</code> may involve binary or deleted content. Prefer “Keep local” unless you have verified a text replacement.</div>
        )}
        {(conflict.local_preview != null || conflict.remote_preview != null || conflict.conflict_preview) && (
          <details className="repo-conflict-preview">
            <summary>Inspect local / remote / marker previews</summary>
            <div className="repo-conflict-sides">
              {conflict.local_preview != null && <div><strong>Local</strong><pre>{conflict.local_preview}</pre></div>}
              {conflict.remote_preview != null && <div><strong>Remote</strong><pre>{conflict.remote_preview}</pre></div>}
              {conflict.conflict_preview && <div><strong>Conflict markers</strong><pre>{conflict.conflict_preview}</pre></div>}
            </div>
          </details>
        )}
        <div className="resolution-row">
          <select
            value={choice}
            aria-label={`Resolution for ${conflict.path}`}
            onChange={(e) => updateResolution(conflict.path, e.target.value, fallback)}
          >
            <option value="">Choose resolution…</option>
            <option value="ours">Keep local (ours)</option>
            <option value="theirs">Take remote (theirs)</option>
            <option value="content">Custom content</option>
          </select>
          {conflict.preview && <span className="hint">Preview truncated ({conflict.preview.length} chars shown)</span>}
        </div>
        {choice === 'content' && (
          <>
            <textarea
              className="repo-resolution-content"
              rows={5}
              value={draft?.content ?? ''}
              onChange={(e) => updateResolutionContent(conflict.path, e.target.value)}
              placeholder="Exact file content to write (an empty file is allowed)"
            />
            <div className="hint">Custom content applies exactly the text above. Previews may be truncated; verify before applying.</div>
          </>
        )}
      </div>
    );
  };

  const renderAnalysisDetail = (analysis: RepositoryAnalysis) => {
    const report = analysis.report;
    const insights = report.ai_insights;
    const decision = report.decision?.decision || 'UNKNOWN';
    const license = report.license;
    const counts = report.security?.counts || {};
    return (
      <div className="repo-analysis">
        <section className="card repo-card repo-analysis-head">
          <div className="section-title">
            <div className="section-title-main">
              <Icon name="cpu" size={17} />
              <h2>{analysis.full_name || report.source?.full_name || 'Repository analysis'}</h2>
              <span className={`repo-decision ${decisionClass(decision)}`}>{decision}</span>
            </div>
            <div className="section-actions">
              <button className="btn btn-ghost btn-xs" onClick={async () => {
                const ok = await copyText(analysis.markdown || '');
                notify(ok ? 'Report markdown copied' : 'Copy failed', ok ? 'good' : 'bad');
              }}><Icon name="save" size={13} /> Copy markdown</button>
              <button className="btn btn-ghost btn-xs" onClick={async () => {
                const token = document.querySelector('meta[name="nexvanta-auth-token"]')?.getAttribute('content')?.trim() || null;
                const res = await fetch(`/api/workspaces/${workspace.id}/repositories/analyses/${analysis.id}/report`, {
                  headers: token ? { authorization: `Bearer ${token}` } : {},
                });
                if (res.status === 401) throw new Error('Authentication required to download the report.');
                if (res.status === 403) throw new Error('You do not have access to this workspace report.');
                if (!res.ok) throw new Error(`Download failed: ${res.status}`);
                const markdown = await res.text();
                const contentType = res.headers.get('content-type') || 'text/markdown; charset=utf-8';
                const disposition = res.headers.get('content-disposition');
                let filename = `repository-report-${String(analysis.id).slice(0, 8)}.md`;
                if (disposition && disposition.includes('filename=')) {
                  const match = disposition.match(/filename="?([^";]+)"?/);
                  if (match?.[1]) filename = match[1];
                }
                const blob = new Blob([markdown], { type: contentType });
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = filename;
                document.body.appendChild(a);
                a.click();
                document.body.removeChild(a);
                URL.revokeObjectURL(url);
              }}><Icon name="download" size={13} /> Download .md</button>
            </div>
          </div>
          <div className="repo-meta-grid">
            <div><span>License</span><strong>{license?.spdx || 'unknown'}</strong><span className="hint">{license?.family || 'unknown family'}{license?.source ? ` · ${license.source}` : ''}</span></div>
            <div><span>Commit</span><code>{shortSha(analysis.commit_sha)}</code><span className="hint">{analysis.ref || report.source?.branch || '—'}</span></div>
            <div><span>Source</span><span className="hint truncate">{analysis.source_url || report.source?.url || report.source?.local_path || '—'}</span></div>
            <div><span>Analyzed</span><span className="hint">{formatDate(analysis.created_at)}</span></div>
          </div>
          {license?.note && <div className="hint">{license.note}</div>}
          <div className="repo-chip-row">
            <span className="tag">compatible: {license?.compatible ? 'yes' : 'no'}</span>
            <span className="tag">files: {report.tree?.file_count ?? 0}</span>
            <span className="tag">size: {bytes(report.tree?.total_bytes ?? 0)}</span>
            <span className="tag">truncated: {report.tree?.truncated ? 'yes' : 'no'}</span>
            {report.tree?.symlinks_skipped ? <span className="tag">symlinks skipped: {report.tree.symlinks_skipped}</span> : null}
            <span className="tag">status: {analysis.status}</span>
          </div>
          <div className="repo-rationale">
            <h3>Decision rationale</h3>
            <ul>{(report.decision?.rationale || []).map((line, i) => <li key={i}>{line}</li>)}</ul>
            {report.decision?.conditions?.length ? (
              <>
                <h3>Conditions</h3>
                <ul>{report.decision.conditions.map((line, i) => <li key={i}>{line}</li>)}</ul>
              </>
            ) : null}
          </div>
        </section>

        <div className="repo-analysis-grid">
          <section className="card repo-card">
            <div className="section-title"><div className="section-title-main"><Icon name="code" size={16} /><h2>Languages & architecture</h2></div></div>
            <div className="repo-chip-row">
              {(report.languages || []).slice(0, 12).map((lang) => <span className="tag" key={lang.language}>{lang.language} · {lang.files}</span>)}
              {(!report.languages || report.languages.length === 0) && <span className="hint">No recognized languages.</span>}
            </div>
            <dl className="repo-dl">
              <dt>Frameworks</dt><dd>{report.architecture?.frameworks?.join(', ') || 'none detected'}</dd>
              <dt>Entrypoints</dt><dd>{report.architecture?.entrypoints?.join(', ') || 'none detected'}</dd>
              <dt>Docs</dt><dd>{report.docs?.count ?? 0} doc file(s){report.docs?.readme_title ? ` · README: ${report.docs.readme_title}` : ''}</dd>
              <dt>Build config</dt><dd>{report.build?.config_files?.join(', ') || 'none'}</dd>
              <dt>CI files</dt><dd>{report.build?.ci_files?.join(', ') || 'none'}</dd>
              <dt>Build scripts</dt><dd>{Object.entries(report.build?.scripts || {}).map(([k, v]) => `${k}: ${v}`).join(' · ') || 'none'}</dd>
              <dt>Tests</dt><dd>{report.tests?.test_file_count ?? 0} test file(s){report.tests?.has_tests ? ' · detected' : ' · none detected'}</dd>
              <dt>Build safety</dt><dd>{report.build?.run_safe_note || 'Repository scripts were not executed.'}</dd>
            </dl>
          </section>

          <section className="card repo-card">
            <div className="section-title"><div className="section-title-main"><Icon name="database" size={16} /><h2>Dependencies, database & APIs</h2></div></div>
            <dl className="repo-dl">
              <dt>Ecosystems</dt><dd>{report.dependencies?.ecosystems?.join(', ') || 'none'}</dd>
              <dt>Dependencies</dt><dd>{report.dependencies?.count ?? 0} total · {report.dependencies?.dev_count ?? 0} dev{report.dependencies?.truncated ? ' · truncated' : ''}</dd>
              <dt>Vulnerability audit</dt><dd>{report.dependencies?.vulnerability_note || report.dependencies?.vulnerability_audit || 'not run — no dependency install or audit script was executed'}</dd>
              <dt>Database</dt><dd>{report.database?.detected ? `${report.database.orms?.join(', ') || 'detected'} · engines: ${report.database.engines?.join(', ') || 'unknown'} · migrations: ${report.database.migration_count ?? 0}` : 'not detected'}</dd>
              <dt>API endpoints</dt><dd>{report.apis?.count ?? 0} detected{report.apis?.truncated ? ' (truncated)' : ''}</dd>
              <dt>Auth signals</dt><dd>{report.auth?.signals?.join(', ') || 'none detected'}</dd>
            </dl>
            {!!report.apis?.endpoints?.length && (
              <details className="repo-details">
                <summary>Endpoint sample ({Math.min(report.apis.endpoints.length, 30)})</summary>
                <pre className="repo-code">{report.apis.endpoints.slice(0, 30).map((ep) => `${ep.method} ${ep.path} — ${ep.file}`).join('\n')}</pre>
              </details>
            )}
          </section>

          <section className="card repo-card repo-security-summary">
            <div className="section-title"><div className="section-title-main"><Icon name="shield" size={16} /><h2>Security findings</h2></div></div>
            <div className="repo-chip-row">
              <span className="tag tag-paid">high {counts.high || 0}</span>
              <span className="tag tag-audio">medium {counts.medium || 0}</span>
              <span className="tag">low {counts.low || 0}</span>
              <span className="tag">scanned files {report.security?.scanned_files ?? 0}</span>
              {report.security?.truncated && <span className="tag">truncated</span>}
            </div>
            <p className="hint">{report.security?.note || 'Heuristic static analysis only; findings are signals, not a full audit.'}</p>
            {!!report.security?.findings?.length && (
              <details className="repo-details" open={report.security.findings.length <= 6}>
                <summary>Findings ({report.security.findings.length})</summary>
                <ul className="repo-finding-list">
                  {report.security.findings.slice(0, 80).map((finding, i) => (
                    <li key={i}>
                      <span className={`tag ${finding.severity === 'high' ? 'tag-paid' : finding.severity === 'medium' ? 'tag-audio' : ''}`}>{finding.severity}</span>
                      <code>{finding.kind}</code> <span>{finding.file}{finding.line ? `:${finding.line}` : ''}</span>
                      {finding.message && <span className="hint"> — {finding.message}</span>}
                    </li>
                  ))}
                </ul>
                {report.security.findings.length > 80 && <div className="hint">Showing first 80 findings; full list is in the markdown report.</div>}
              </details>
            )}
          </section>

          <section className="card repo-card">
            <div className="section-title"><div className="section-title-main"><Icon name="alert" size={16} /><h2>Limits & coverage</h2></div></div>
            <dl className="repo-dl">
              <dt>Files scanned</dt><dd>{String(analysis.coverage?.files_scanned ?? report.tree?.file_count ?? '—')} · read {String(analysis.coverage?.files_read ?? '—')}</dd>
              <dt>Max files</dt><dd>{report.limits?.max_files ?? '—'}</dd>
              <dt>Max read file</dt><dd>{bytes(report.limits?.max_read_file_bytes ?? 0)}</dd>
              <dt>Max total read</dt><dd>{bytes(report.limits?.max_total_read_bytes ?? 0)}</dd>
              <dt>Truncated</dt><dd>{report.limits?.read_truncated ? 'read truncated' : 'read complete'}{report.limits?.skipped_entries ? ` · skipped ${report.limits.skipped_entries} entries` : ''}</dd>
              <dt>Scripts executed</dt><dd>{String(analysis.coverage?.scripts_executed ?? false)}</dd>
            </dl>
            <p className="hint">{report.limits?.note || 'Static heuristic analysis only; repository scripts, hooks and dependency installs were not executed.'}</p>
          </section>
        </div>

        <section className="card repo-card repo-ai-card">
          <div className="section-title">
            <div className="section-title-main"><Icon name="spark" size={17} /><h2>AI insights & plan</h2><span className="hint">report persisted before AI call</span></div>
            <button className="btn btn-primary btn-sm" onClick={() => void runAiInsights(analysis.id)} disabled={busy === 'ai'}>
              {busy === 'ai' ? <Spinner label="Asking routed provider…" /> : <><Icon name="spark" size={14} /> Generate AI insights</>}
            </button>
          </div>
          <p className="hint">Uses the existing routed provider chain, memory context and paid-provider approvals. If providers fail, the failure is recorded and the static report remains unchanged.</p>
          {aiError && <div className="banner banner-bad compact"><Icon name="alert" size={15} /> {aiError}</div>}
          {insights && (
            <div className="repo-ai-result">
              {insights.ok ? (
                <div className="banner banner-good compact"><Icon name="check" size={15} /> AI insights generated{insights.provider?.name ? ` via ${insights.provider.name}` : ''} · context preserved</div>
              ) : (
                <div className="banner banner-bad compact"><Icon name="alert" size={15} /> AI insights did not complete: {insights.error || 'provider unavailable'}. The static report and analysis context are preserved.</div>
              )}
              {insights.summary && <p className="repo-ai-summary">{insights.summary}</p>}
              {!!insights.recommendations?.length && (
                <div><h3>Recommendations</h3><ul>{insights.recommendations.map((item, i) => <li key={i}>{item}</li>)}</ul></div>
              )}
              {!!insights.risks?.length && (
                <div><h3>Risks</h3><ul>{insights.risks.map((item, i) => <li key={i}>{item}</li>)}</ul></div>
              )}
              {!!insights.suggested_plan?.length && (
                <div><h3>Suggested plan</h3><ol>{insights.suggested_plan.map((item, i) => <li key={i}>{item}</li>)}</ol></div>
              )}
              {!!insights.suggested_tests?.length && (
                <div><h3>Suggested tests</h3><ul>{insights.suggested_tests.map((item, i) => <li key={i}>{item}</li>)}</ul></div>
              )}
              {!!insights.approval_needed?.length && (
                <div className="repo-chip-row">{insights.approval_needed.map((item) => <span className="tag tag-audio" key={item}>{item}</span>)}</div>
              )}
              {insights.provider_failures && insights.provider_failures.length > 0 && (
                <details className="repo-details">
                  <summary>Provider failures ({insights.provider_failures.length})</summary>
                  <pre className="repo-code">{JSON.stringify(insights.provider_failures, null, 2)}</pre>
                </details>
              )}
              {insights.task_context && (
                <div className="hint">Task context: analysis {shortSha(insights.task_context.analysis_id)} · decision {insights.task_context.decision} · memory refs {insights.task_context.memory_ids?.length || 0}</div>
              )}
            </div>
          )}
        </section>

        <section className="card repo-card">
          <div className="section-title"><div className="section-title-main"><Icon name="robot" size={17} /><h2>Repository agent session</h2><span className="hint">reuses agent engine · checkpoints · approvals</span></div></div>
          <p className="hint">Starts an existing engine session with this analysis embedded as durable context. Read-only is the default and does not edit files; other modes still require approvals for destructive or external actions.</p>
          <form className="repo-session-form" onSubmit={(e) => { e.preventDefault(); void startSession(); }}>
            <textarea rows={2} value={sessionGoal} onChange={(e) => setSessionGoal(e.target.value)} placeholder="Optional goal, e.g. prepare a safe integration plan and tests for reusing the MIT-licensed utilities" />
            <div className="row gap-6 wrap">
              <select value={sessionMode} onChange={(e) => setSessionMode(e.target.value)} aria-label="Agent execution mode">
                <option value="readonly">Read-only plan (default)</option>
                <option value="mixed">Mixed (approval-gated edits)</option>
                <option value="autonomous">Autonomous (approval-gated)</option>
              </select>
              <button className="btn btn-primary btn-sm" disabled={busy === 'session'}>
                {busy === 'session' ? <Spinner /> : <Icon name="play" size={14} />} Start session
              </button>
            </div>
          </form>
          {createdSession && (
            <div className="banner banner-good compact repo-session-created">
              <Icon name="check" size={15} />
              <span>Session created · <StatusPill status={createdSession.status} /> · {createdSession.mode || 'readonly'}</span>
              {onOpenAgent && (
                <button className="btn btn-ghost btn-xs" onClick={() => onOpenAgent(createdSession.id)}>
                  <Icon name="external" size={12} /> Open in Agent tab
                </button>
              )}
            </div>
          )}
        </section>

        <section className="card repo-card">
          <details className="repo-details">
            <summary>Full markdown report</summary>
            <Markdown text={analysis.markdown || '_No markdown report was stored._'} />
          </details>
        </section>
      </div>
    );
  };

  const renderRun = (run: RepositorySyncRun) => {
    const preview = run.preview || {};
    const result = run.result || {};
    const isPull = run.direction === 'pull';
    const conflicts = preview.conflicts || [];
    const unresolved = conflicts.filter((conflict) => !resolutions[conflict.path]).length;
    const blockers = preview.blockers || [];
    const protectedCurrent = Boolean(syncStatus?.branch && syncStatus.protected_branches?.includes(syncStatus.branch));
    const dirtyWarning = preview.working_tree && preview.working_tree.clean === false;
    const canApplyPull = run.status === 'preview' && !dirtyWarning && !protectedCurrent && unresolved === 0;
    const canApplyPush = run.status === 'preview' && preview.can_apply === true;
    const canApply = isPull ? canApplyPull : canApplyPush;
    const rollbackAllowed = canRollback(run);
    return (
      <section className="card repo-card repo-run">
        <div className="section-title">
          <div className="section-title-main">
            <Icon name={isPull ? 'download' : 'upload'} size={17} />
            <h2>{isPull ? 'Pull' : 'Push'} · {run.branch}</h2>
            <StatusPill status={run.status} />
          </div>
          <div className="section-actions">
            <span className="hint">{timeAgo(run.updated_at || run.created_at)}</span>
          </div>
        </div>
        <div className="repo-meta-grid">
          <div><span>Local commit</span><code>{shortSha(preview.local_commit)}</code><span className="hint">{preview.local_branch || '—'}</span></div>
          <div><span>Remote commit</span><code>{shortSha(preview.remote_commit)}</code></div>
          <div><span>Merge base</span><code>{shortSha(preview.merge_base)}</code></div>
          <div><span>Ahead / behind</span><strong>{preview.ahead ?? preview.summary?.remote_changes ?? 0} / {preview.behind ?? 0}</strong></div>
        </div>
        {preview.summary && (
          <div className="repo-chip-row">
            <span className="tag">files changed: {preview.summary.total ?? 0}</span>
            <span className="tag">remote changes: {preview.summary.remote_changes ?? 0}</span>
            <span className="tag">writes: {preview.summary.writes ?? 0}</span>
            <span className="tag">deletes: {preview.summary.deletes ?? 0}</span>
            <span className={`tag ${preview.summary.conflicts ? 'tag-paid' : ''}`}>conflicts: {preview.summary.conflicts ?? 0}</span>
            <span className="tag">auto-merged: {preview.summary.auto_merged ?? 0}</span>
          </div>
        )}
        {dirtyWarning && (
          <div className="banner banner-bad compact"><Icon name="alert" size={15} /> Working tree was not clean when this preview was created. Commit or discard manually before applying; nothing is auto-overwritten or stashed.</div>
        )}
        {protectedCurrent && (
          <div className="banner banner-bad compact"><Icon name="alert" size={15} /> Current branch “{syncStatus?.branch}” is protected. Switch to a working branch before pulling or pushing.</div>
        )}
        {!isPull && blockers.length > 0 && (
          <div className="banner banner-bad compact">
            <Icon name="alert" size={15} />
            <div><strong>Push blockers</strong><ul>{blockers.map((blocker, i) => <li key={i}>{blocker}</li>)}</ul></div>
          </div>
        )}
        {isPull && conflicts.length > 0 && (
          <div className="banner compact">
            <Icon name="merge" size={15} />
            <div>
              <strong>{conflicts.length} merge conflict(s)</strong> · {unresolved} unresolved.
              <button className="btn btn-ghost btn-xs" onClick={() => setSection('conflicts')}>Resolve conflicts</button>
            </div>
          </div>
        )}
        {!!preview.files?.length && (
          <details className="repo-details" open={preview.files.length <= 12}>
            <summary>Changed files ({preview.files.length})</summary>
            <div className="repo-file-list">
              {preview.files.map((file) => (
                <div className="repo-file-row" key={file.path}>
                  <span className={`tag ${file.action === 'conflict' ? 'tag-paid' : file.status === 'auto_merged' ? 'tag-offline' : ''}`}>{file.status}{file.action && file.action !== 'none' ? ` · ${file.action}` : ''}</span>
                  <code>{file.path}</code>
                  {file.binary && <span className="tag">binary</span>}
                  {file.conflict_type && <span className="hint">{file.conflict_type}</span>}
                </div>
              ))}
            </div>
          </details>
        )}
        {!!preview.commits?.length && (
          <details className="repo-details" open={preview.commits.length <= 6}>
            <summary>Commits ({preview.commits.length})</summary>
            <div className="repo-commit-list">
              {preview.commits.slice(0, 30).map((commit) => (
                <div className="repo-commit" key={commit.hash}>
                  <code>{shortSha(commit.hash)}</code>
                  <span>{commit.subject || '(no subject)'}</span>
                  <span className="hint">{commit.author || ''} {commit.date || ''}</span>
                </div>
              ))}
            </div>
          </details>
        )}
        {(preview.diff || preview.remote_diff) && (
          <details className="repo-details">
            <summary>Preview diff{(preview.diff_truncated || preview.remote_diff_truncated) ? ' (truncated)' : ''}</summary>
            <pre className="repo-diff">{preview.diff || preview.remote_diff}</pre>
          </details>
        )}
        {run.status === 'preview' ? (
          <div className="repo-run-actions">
            <button
              className="btn btn-primary btn-sm"
              disabled={busy === 'apply' || !canApply}
              title={!canApply ? (isPull ? (unresolved ? `${unresolved} unresolved conflict(s)` : dirtyWarning ? 'Working tree is not clean' : protectedCurrent ? 'Protected branch' : undefined) : blockers.join(' ') || 'Preview is not applicable') : undefined}
              onClick={() => void applyRun(run)}
            >
              {busy === 'apply' ? <Spinner label="Waiting for result…" /> : <Icon name="lock" size={14} />}
              {isPull ? 'Apply pull (approval required)' : 'Push (approval required)'}
            </button>
            {isPull && unresolved > 0 && <span className="hint">{unresolved} conflict(s) must be resolved before applying.</span>}
            {!isPull && !preview.can_apply && <span className="hint">Push preview is not applicable; resolve blockers first.</span>}
          </div>
        ) : (
          <div className="repo-result-block">
            {result.applied === true && (
              <div className="banner banner-good compact"><Icon name="check" size={15} /> Pull applied · written {(result.written || []).length} · deleted {(result.deleted || []).length} · local commit {shortSha(result.local_commit)}{result.merge_commit ? ' · merge commit created' : ''}{result.checkpoint_id ? ` · checkpoint ${shortSha(String(result.checkpoint_id))}` : ''}</div>
            )}
            {result.pushed === true && result.verified === true && (
              <div className="banner banner-good compact"><Icon name="check" size={15} /> Push verified against remote head {shortSha(result.remote_head)}.</div>
            )}
            {result.pushed === true && result.verified !== true && (
              <div className="banner banner-bad compact"><Icon name="alert" size={15} /> Push was not verified against the remote head; not claiming success.</div>
            )}
            {result.error && <div className="banner banner-bad compact"><Icon name="alert" size={15} /> {result.error}</div>}
            {rollbackAllowed && (
              <div className="row gap-6 wrap">
                <button className="btn btn-danger btn-sm" disabled={busy === `rollback:${run.id}`} onClick={() => void rollbackRun(run.id)}>
                  {busy === `rollback:${run.id}` ? <Spinner /> : <Icon name="refresh" size={14} />} Request rollback (approval required)
                </button>
                <span className="hint">Restores the pre-sync checkpoint and resets local sync history only if no newer commits exist.</span>
              </div>
            )}
          </div>
        )}
      </section>
    );
  };

  const renderDiscover = () => (
    <div className="repo-section">
      <section className="card repo-card">
        <div className="section-title">
          <div className="section-title-main"><Icon name="search" size={17} /><h2>Repository discovery</h2><span className="hint">public GitHub search · authorized private listing</span></div>
        </div>
        <form className="repo-search-form" onSubmit={doSearch}>
          <div className="repo-search-input">
            <Icon name="search" size={15} />
            <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search public repositories (e.g. express middleware)" maxLength={200} />
          </div>
          <select value={searchOAuthId} onChange={(e) => setSearchOAuthId(e.target.value)} aria-label="GitHub OAuth connection for private repositories">
            <option value="">Public discovery only</option>
            {githubOAuthConnections.map((conn) => (
              <option key={conn.id} value={conn.id}>Authorized: {conn.account_label || conn.account_id}</option>
            ))}
          </select>
          <button className="btn btn-primary btn-sm" disabled={busy === 'search'}>
            {busy === 'search' ? <Spinner /> : <Icon name="search" size={14} />} Search
          </button>
          {searchOAuthId && (
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => void listAuthorizedRepos()} disabled={busy === 'search-auth'}>
              {busy === 'search-auth' ? <Spinner /> : <Icon name="lock" size={14} />} List authorized repos
            </button>
          )}
        </form>
        <p className="hint">Public discovery never requests private repositories. Private repositories are listed only via an authorized GitHub OAuth connection. Network errors and GitHub rate limits are surfaced honestly; repositories are never cloned automatically.</p>
        {searchResult && (
          <>
            <div className="repo-result-meta">
              <span><strong>{searchResult.total_count}</strong> result(s) for “{searchResult.query}”</span>
              <span className={`tag ${searchResult.public_only ? '' : 'tag-offline'}`}>{searchResult.public_only ? 'public only' : 'authenticated'}</span>
              <span className="hint">source: {searchResult.source}</span>
            </div>
            <div className="repo-result-list">
              {searchResult.items.map((item) => (
                <article className="repo-result-card" key={item.full_name}>
                  <div className="repo-result-head">
                    <strong>{item.full_name}</strong>
                    {item.private && <span className="tag tag-paid">private</span>}
                    {item.archived && <span className="tag">archived</span>}
                    {item.fork && <span className="tag">fork</span>}
                    <span className="repo-stars">★ {item.stars}</span>
                  </div>
                  <p>{item.description || 'No description provided.'}</p>
                  <div className="repo-result-tags">
                    {item.language && <span className="tag">{item.language}</span>}
                    <span className="tag">{item.license || 'license unknown'}</span>
                    <span className="hint">branch {item.default_branch}</span>
                    {item.updated_at && <span className="hint">updated {timeAgo(item.updated_at)}</span>}
                  </div>
                  <div className="row gap-6 wrap">
                    <button className="btn btn-primary btn-xs" onClick={() => selectForImport(item)}><Icon name="download" size={12} /> Use for import</button>
                    {item.html_url && <a className="btn btn-ghost btn-xs" href={item.html_url} target="_blank" rel="noreferrer"><Icon name="external" size={12} /> Open on GitHub</a>}
                  </div>
                </article>
              ))}
              {searchResult.items.length === 0 && <EmptyState icon="search" title="No repositories found">Try a different query or check authentication / rate limits.</EmptyState>}
            </div>
          </>
        )}
      </section>

      <section className="card repo-card">
        <div className="section-title">
          <div className="section-title-main"><Icon name="download" size={17} /><h2>Import repository</h2><span className="hint">approval required · empty destination only</span></div>
        </div>
        <p className="hint">Clones server-side with git hooks disabled into a workspace-relative empty folder. Existing files are never overwritten. The clone starts only after explicit approval and creates a pre-import safety checkpoint.</p>
        {importSummary && <div className="banner banner-good compact"><Icon name="check" size={15} /> {importSummary}</div>}
        <form className="repo-form" onSubmit={(e) => { e.preventDefault(); void doImport(); }}>
          <div className="form-grid">
            <label className="span-2">Repository (owner/name)
              <input value={importForm.fullName} onChange={(e) => setImportForm({ ...importForm, fullName: e.target.value })} placeholder="owner/repo" required />
            </label>
            <label>Branch (optional)
              <input value={importForm.branch} onChange={(e) => setImportForm({ ...importForm, branch: e.target.value })} placeholder="default branch" />
            </label>
            <label>Empty destination folder
              <input value={importForm.targetDir} onChange={(e) => setImportForm({ ...importForm, targetDir: e.target.value })} placeholder="repos/owner-repo" required />
            </label>
            <label>GitHub OAuth connection (optional)
              <select value={importForm.oauthConnectionId} onChange={(e) => setImportForm({ ...importForm, oauthConnectionId: e.target.value })}>
                <option value="">None (public clone)</option>
                {githubOAuthConnections.map((conn) => <option key={conn.id} value={conn.id}>{conn.account_label || conn.account_id}</option>)}
              </select>
            </label>
            <label>Default branch label
              <input value={importForm.defaultBranch} onChange={(e) => setImportForm({ ...importForm, defaultBranch: e.target.value })} placeholder="main" />
            </label>
          </div>
          <div className="row gap-6 wrap repo-form-actions">
            <button className="btn btn-primary btn-sm" disabled={busy === 'import'}>
              {busy === 'import' ? <Spinner label="Importing…" /> : <Icon name="lock" size={14} />} Import with approval
            </button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => { setImportForm(EMPTY_IMPORT_FORM); setImportSummary(null); }}>Clear</button>
            <span className="hint">Import never targets an existing non-empty folder.</span>
          </div>
        </form>
      </section>
    </div>
  );

  const renderAnalysis = () => (
    <div className="repo-section">
      <section className="card repo-card">
        <div className="section-title">
          <div className="section-title-main"><Icon name="cpu" size={17} /><h2>Repository analysis</h2><span className="hint">deep static report · scripts are never executed</span></div>
        </div>
        <form className="repo-inline-form" onSubmit={submitAnalyzeDir}>
          <input value={analyzeDir} onChange={(e) => setAnalyzeDir(e.target.value)} placeholder="Workspace-relative directory (e.g. . or repos/owner-repo)" />
          <button className="btn btn-primary btn-sm" disabled={busy === 'analyze'}>
            {busy === 'analyze' ? <Spinner label="Analyzing…" /> : <Icon name="play" size={14} />} Analyze directory
          </button>
        </form>
        <p className="hint">Inspects tree, docs, architecture, dependencies, database, APIs, auth signals, security findings, build/tests, license and integration decision. Repository scripts, hooks and installs are never run.</p>
        {connections.length > 0 && (
          <div className="repo-chip-row">
            {connections.map((conn) => (
              <button key={conn.id} className="btn btn-ghost btn-xs" onClick={() => void runAnalyze({ connectionId: conn.id })} disabled={busy === 'analyze'}>
                <Icon name="cpu" size={12} /> Analyze {conn.full_name}
              </button>
            ))}
          </div>
        )}
      </section>
      {activeAnalysis ? renderAnalysisDetail(activeAnalysis) : (
        <EmptyState icon="cpu" title="No analysis selected">Run an analysis on a workspace directory or open a saved report from Reports.</EmptyState>
      )}
    </div>
  );

  const renderReports = () => (
    <div className="repo-section">
      <section className="card repo-card">
        <div className="section-title">
          <div className="section-title-main"><Icon name="book" size={17} /><h2>Saved reports</h2><span className="hint">{analyses.length} analysis record(s)</span></div>
          <button className="btn btn-ghost btn-xs" onClick={() => void loadAll()}><Icon name="refresh" size={13} /> Refresh</button>
        </div>
        {analyses.length === 0 ? (
          <EmptyState icon="book" title="No saved reports">Run a repository analysis first.</EmptyState>
        ) : (
          <div className="repo-list">
            {analyses.map((item) => {
              const decision = item.report?.decision?.decision || 'UNKNOWN';
              const counts = item.report?.security?.counts || {};
              return (
                <article className="repo-list-item" key={item.id}>
                  <div className="repo-list-main">
                    <div className="repo-result-head">
                      <strong>{item.full_name || 'Workspace tree'}</strong>
                      <span className={`repo-decision ${decisionClass(decision)}`}>{decision}</span>
                      <span className="tag">{item.report?.license?.spdx || 'license unknown'}</span>
                      <span className="hint">{timeAgo(item.created_at)}</span>
                    </div>
                    <div className="repo-result-tags">
                      <span className="hint">files {item.report?.tree?.file_count ?? 0}</span>
                      <span className="hint">high {counts.high || 0} · medium {counts.medium || 0} · low {counts.low || 0}</span>
                      <span className="hint">commit {shortSha(item.commit_sha)}</span>
                      {item.report?.ai_insights && <span className={`tag ${item.report.ai_insights.ok ? 'tag-offline' : 'tag-paid'}`}>AI {item.report.ai_insights.ok ? 'insights' : 'failed'}</span>}
                    </div>
                  </div>
                  <button className="btn btn-ghost btn-sm" disabled={busy === `analysis:${item.id}`} onClick={() => void openAnalysis(item.id)}>
                    {busy === `analysis:${item.id}` ? <Spinner /> : <Icon name="eye" size={14} />} View report
                  </button>
                </article>
              );
            })}
          </div>
        )}
      </section>
      {activeAnalysis && renderAnalysisDetail(activeAnalysis)}
    </div>
  );

  const renderConnections = () => {
    const providerOAuth = oauthConnections.filter((conn) => conn.provider === connForm.provider && conn.status === 'connected');
    return (
      <div className="repo-section">
        <section className="card repo-card">
          <div className="section-title"><div className="section-title-main"><Icon name="folder" size={17} /><h2>Repository connections</h2><span className="hint">linked local folders & remotes</span></div></div>
          <p className="hint">Connections link a repository identity to a workspace folder. Importing clones files; adding a connection here never clones, downloads or overwrites files. Removing a connection only unlinks metadata and leaves workspace files untouched.</p>
          {connections.length === 0 ? (
            <EmptyState icon="folder" title="No repository connections">Import a repository from Discovery or add a connection below.</EmptyState>
          ) : (
            <div className="repo-list">
              {connections.map((conn) => (
                <article className={`repo-list-item ${conn.id === selectedConnId ? 'selected' : ''}`} key={conn.id}>
                  <div className="repo-list-main">
                    <div className="repo-result-head">
                      <strong>{conn.full_name}</strong>
                      <span className="tag">{conn.provider}</span>
                      {conn.private && <span className="tag tag-paid">private</span>}
                      <span className="tag">{conn.auth_mode === 'oauth' ? 'OAuth' : 'public/none'}</span>
                      {conn.id === selectedConnId && <span className="tag tag-offline">active</span>}
                    </div>
                    <div className="repo-result-tags">
                      <span className="hint">default branch {conn.default_branch}</span>
                      <span className="hint">local path {conn.local_path || '.'}</span>
                      <span className="hint">last synced {conn.last_synced_commit ? shortSha(conn.last_synced_commit) : 'never'}{conn.last_synced_at ? ` · ${timeAgo(conn.last_synced_at)}` : ''}</span>
                    </div>
                    {conn.url && <a className="hint repo-url" href={conn.url} target="_blank" rel="noreferrer">{conn.url} <Icon name="external" size={11} /></a>}
                  </div>
                  <div className="repo-list-actions">
                    <button className="btn btn-ghost btn-xs" onClick={() => { setSelectedConnId(conn.id); setSection('sync'); }}><Icon name="refresh" size={12} /> Sync</button>
                    <button className="btn btn-ghost btn-xs" disabled={busy === 'analyze'} onClick={() => void runAnalyze({ connectionId: conn.id })}><Icon name="cpu" size={12} /> Analyze</button>
                    {confirmDeleteConn === conn.id ? (
                      <>
                        <button className="btn btn-danger btn-xs" disabled={busy === `delconn:${conn.id}`} onClick={() => void removeConnection(conn.id)}>Confirm</button>
                        <button className="btn btn-ghost btn-xs" onClick={() => setConfirmDeleteConn(null)}>Cancel</button>
                      </>
                    ) : (
                      <button className="icon-btn" title="Remove connection" onClick={() => setConfirmDeleteConn(conn.id)}><Icon name="trash" size={14} /></button>
                    )}
                  </div>
                </article>
              ))}
            </div>
          )}
        </section>

        <section className="card repo-card">
          <div className="section-title"><div className="section-title-main"><Icon name="plus" size={17} /><h2>Add connection</h2><span className="hint">metadata only · no clone</span></div></div>
          <form className="repo-form" onSubmit={addConnection}>
            <div className="form-grid">
              <label>Provider
                <select value={connForm.provider} onChange={(e) => setConnForm({ ...connForm, provider: e.target.value, oauthConnectionId: '' })}>
                  <option value="github">GitHub</option>
                  <option value="gitlab">GitLab</option>
                </select>
              </label>
              <label>Repository (owner/name)
                <input value={connForm.fullName} onChange={(e) => setConnForm({ ...connForm, fullName: e.target.value })} placeholder="owner/repo" required />
              </label>
              <label>Default branch
                <input value={connForm.defaultBranch} onChange={(e) => setConnForm({ ...connForm, defaultBranch: e.target.value })} placeholder="main" />
              </label>
              <label>Local path (workspace-relative)
                <input value={connForm.localPath} onChange={(e) => setConnForm({ ...connForm, localPath: e.target.value })} placeholder="." />
              </label>
              <label>OAuth connection (optional)
                <select value={connForm.oauthConnectionId} onChange={(e) => setConnForm({ ...connForm, oauthConnectionId: e.target.value })}>
                  <option value="">None</option>
                  {providerOAuth.map((conn) => <option key={conn.id} value={conn.id}>{conn.account_label || conn.account_id}</option>)}
                </select>
              </label>
              <label className="check repo-check"><input type="checkbox" checked={connForm.privateRepo} onChange={(e) => setConnForm({ ...connForm, privateRepo: e.target.checked })} /> Private repository</label>
            </div>
            <div className="row gap-6 wrap repo-form-actions">
              <button className="btn btn-primary btn-sm" disabled={busy === 'add-conn'}>
                {busy === 'add-conn' ? <Spinner /> : <Icon name="plus" size={14} />} Link connection
              </button>
              <span className="hint">Use Discovery → Import to clone files into an empty folder.</span>
            </div>
          </form>
        </section>
      </div>
    );
  };

  const renderSync = () => {
    if (!selectedConnection) {
      return (
        <div className="repo-section">
          <EmptyState icon="refresh" title="No repository connection selected">
            <p>Import a repository or link a connection first, then create a preview before any pull or push.</p>
            <div className="row gap-6 repo-center-actions">
              <button className="btn btn-primary btn-sm" onClick={() => setSection('discover')}>Open Discovery</button>
              <button className="btn btn-ghost btn-sm" onClick={() => setSection('connections')}>Open Connections</button>
            </div>
          </EmptyState>
        </div>
      );
    }
    const branchOptions = Array.from(new Set([
      selectedConnection.default_branch,
      ...(syncBranches?.local_branches || []),
      'HEAD',
    ].filter(Boolean)));
    const providerIsGithub = selectedConnection.provider === 'github';
    const canCreatePr = providerIsGithub && selectedConnection.auth_mode === 'oauth' && Boolean(selectedConnection.oauth_connection_id);
    return (
      <div className="repo-section">
        <datalist id="repo-branch-options">
          {branchOptions.map((branch) => <option key={branch} value={branch} />)}
        </datalist>
        <section className="card repo-card">
          <div className="section-title">
            <div className="section-title-main"><Icon name="refresh" size={17} /><h2>Two-way sync</h2><span className="hint">preview → explicit approval → apply</span></div>
            <button className="btn btn-ghost btn-xs" onClick={() => void loadSyncFor(selectedConnection.id)} disabled={syncLoading}><Icon name="refresh" size={13} /> Refresh status</button>
          </div>
          {syncLoading && !syncStatus && <div className="center-state compact"><Spinner label="Reading git status…" /></div>}
          {syncLoadError && <div className="banner banner-bad compact"><Icon name="alert" size={15} /> {syncLoadError}</div>}
          {syncStatus && (
            <>
              <div className="repo-meta-grid">
                <div><span>Branch</span><strong>{syncStatus.branch || '—'}</strong><span className="hint">{syncStatus.connection.full_name}</span></div>
                <div><span>Working tree</span><strong className={syncStatus.clean ? 'good-text' : 'bad-text'}>{syncStatus.clean ? 'clean' : `${syncStatus.changes.length} uncommitted change(s)`}</strong></div>
                <div><span>HEAD</span><code>{shortSha(syncStatus.head)}</code></div>
                <div><span>Protected branches</span><code>{syncStatus.protected_branches.join(', ')}</code></div>
              </div>
              {!syncStatus.clean && (
                <div className="banner banner-bad compact"><Icon name="alert" size={15} /> Uncommitted local changes are present. Pull/push apply is blocked until the working tree is clean; nothing is auto-overwritten or auto-committed.</div>
              )}
              {(syncStatus.changes || []).length > 0 && (
                <details className="repo-details">
                  <summary>Uncommitted changes ({syncStatus.changes.length})</summary>
                  <pre className="repo-code">{syncStatus.changes.map((change) => `${change.code} ${change.path}`).join('\n')}</pre>
                </details>
              )}
            </>
          )}
          <div className="repo-chip-row">
            {(syncBranches?.local_branches || []).map((branch) => (
              <span key={branch} className={`tag ${syncBranches?.protected_branches?.includes(branch) ? 'tag-paid' : ''}`}>
                {branch}{syncStatus?.branch === branch ? ' · current' : ''}{branchOptions.includes(branch) ? '' : ''}
              </span>
            ))}
            {syncCommits.length > 0 && <span className="hint">{syncCommits.length} recent commit(s)</span>}
          </div>
          {!!syncCommits.length && (
            <details className="repo-details">
              <summary>Local commit history</summary>
              <div className="repo-commit-list">
                {syncCommits.slice(0, 20).map((commit) => (
                  <div className="repo-commit" key={commit.hash}>
                    <code>{shortSha(commit.hash)}</code>
                    <span>{commit.subject || '(no subject)'}</span>
                    <span className="hint">{commit.author || ''} {commit.date || ''}</span>
                  </div>
                ))}
              </div>
            </details>
          )}
          <div className="repo-sync-controls">
            <label>Branch for preview (optional)
              <input value={syncBranch} onChange={(e) => setSyncBranch(e.target.value)} placeholder={selectedConnection.default_branch} list="repo-branch-options" />
            </label>
            <button className="btn btn-ghost btn-sm" disabled={busy === 'pull-preview' || syncLoading} onClick={() => void createPreview('pull')}>
              {busy === 'pull-preview' ? <Spinner /> : <Icon name="download" size={14} />} Preview pull
            </button>
            <button className="btn btn-ghost btn-sm" disabled={busy === 'push-preview' || syncLoading} onClick={() => void createPreview('push')}>
              {busy === 'push-preview' ? <Spinner /> : <Icon name="upload" size={14} />} Preview push
            </button>
          </div>
          <p className="hint">Pull preview fetches the remote branch and computes a three-way merge against the local branch; push preview checks ahead/behind commits and blockers. Applying either requires explicit approval. main/master are protected and never pushed to automatically.</p>
        </section>

        {activeRun && renderRun(activeRun)}

        {providerIsGithub && (
          <section className="card repo-card">
            <div className="section-title"><div className="section-title-main"><Icon name="git" size={17} /><h2>Pull request</h2><span className="hint">GitHub only · explicit approval</span></div></div>
            <p className="hint">Creating a pull request writes to GitHub and requires approval plus a linked GitHub OAuth connection. No pull request is created automatically.</p>
            {!canCreatePr ? (
              <div className="banner compact"><Icon name="lock" size={15} /> Connect GitHub OAuth (OAuth Connections) and link it to this repository connection before creating a pull request.</div>
            ) : (
              <form className="repo-form" onSubmit={(e) => { e.preventDefault(); void submitPr(); }}>
                <div className="form-grid">
                  <label className="span-2">Title
                    <input value={prForm.title} onChange={(e) => setPrForm({ ...prForm, title: e.target.value })} placeholder="Short pull request title" required minLength={3} maxLength={200} />
                  </label>
                  <label>Head branch
                    <input value={prForm.head} onChange={(e) => setPrForm({ ...prForm, head: e.target.value })} placeholder={syncStatus?.branch || selectedConnection.default_branch} />
                  </label>
                  <label>Base branch
                    <input value={prForm.base} onChange={(e) => setPrForm({ ...prForm, base: e.target.value })} placeholder={selectedConnection.default_branch} />
                  </label>
                  <label className="span-2">Body
                    <textarea rows={3} value={prForm.body} onChange={(e) => setPrForm({ ...prForm, body: e.target.value })} placeholder="Describe the change and verification performed" />
                  </label>
                </div>
                <div className="row gap-6 wrap repo-form-actions">
                  <button className="btn btn-primary btn-sm" disabled={busy === 'pr'}>
                    {busy === 'pr' ? <Spinner /> : <Icon name="lock" size={14} />} Request approval & create PR
                  </button>
                </div>
              </form>
            )}
            {createdPr && (
              <div className="banner banner-good compact">
                <Icon name="check" size={15} /> Pull request #{createdPr.number} created ({createdPr.state}) · <a href={createdPr.html_url} target="_blank" rel="noreferrer">Open on GitHub</a>
              </div>
            )}
          </section>
        )}
      </div>
    );
  };

  const renderCompare = () => {
    const branchOptions = Array.from(new Set([
      selectedConnection?.default_branch || 'main',
      ...(syncBranches?.local_branches || []),
      'HEAD',
    ].filter(Boolean)));
    if (!selectedConnection) {
      return <div className="repo-section"><EmptyState icon="git" title="No repository connection selected">Link a repository connection to compare branches.</EmptyState></div>;
    }
    return (
      <div className="repo-section">
        <datalist id="repo-branch-options">
          {branchOptions.map((branch) => <option key={branch} value={branch} />)}
        </datalist>
        <section className="card repo-card">
          <div className="section-title"><div className="section-title-main"><Icon name="git" size={17} /><h2>Branch comparison</h2><span className="hint">commits & changed files</span></div></div>
          <form className="repo-inline-form repo-compare-form" onSubmit={runCompare}>
            <label>Base<input value={compareBase} onChange={(e) => setCompareBase(e.target.value)} placeholder={selectedConnection.default_branch} list="repo-branch-options" /></label>
            <label>Head<input value={compareHead} onChange={(e) => setCompareHead(e.target.value)} placeholder={syncStatus?.branch || 'working-branch'} list="repo-branch-options" /></label>
            <button className="btn btn-primary btn-sm" disabled={busy === 'compare'}>
              {busy === 'compare' ? <Spinner /> : <Icon name="search" size={14} />} Compare
            </button>
          </form>
          <p className="hint">Compares two local branches/revisions in the linked repository. File diffs are read-only previews; nothing is modified.</p>
        </section>
        {compareResult && (
          <section className="card repo-card">
            <div className="section-title">
              <div className="section-title-main"><Icon name="git" size={17} /><h2>{compareResult.base} → {compareResult.head}</h2>{compareResult.same && <span className="tag tag-offline">same commit</span>}</div>
            </div>
            <div className="repo-meta-grid">
              <div><span>Base</span><code>{shortSha(compareResult.base_sha)}</code></div>
              <div><span>Head</span><code>{shortSha(compareResult.head_sha)}</code></div>
              <div><span>Merge base</span><code>{shortSha(compareResult.merge_base)}</code></div>
              <div><span>Behind / ahead</span><strong>{compareResult.behind} / {compareResult.ahead}</strong></div>
            </div>
            <div className="repo-chip-row">
              <span className="tag">commits {compareResult.commits.length}</span>
              <span className="tag">files {compareResult.files.length}</span>
              {compareResult.diff_truncated && <span className="tag tag-audio">diff truncated</span>}
            </div>
            {!!compareResult.commits.length && (
              <div className="repo-commit-list">
                {compareResult.commits.slice(0, 40).map((commit) => (
                  <div className="repo-commit" key={commit.hash}>
                    <code>{shortSha(commit.hash)}</code>
                    <span>{commit.subject || '(no subject)'}</span>
                    <span className="hint">{commit.author || ''} {commit.date || ''}</span>
                  </div>
                ))}
              </div>
            )}
            {compareResult.files.length === 0 ? (
              <div className="hint">No changed files between these revisions.</div>
            ) : (
              <div className="repo-file-list">
                {compareResult.files.map((file) => (
                  <div className="repo-file-row" key={`${file.status}:${file.path}`}>
                    <span className="tag">{file.status}</span>
                    <code>{file.path}</code>
                    <button className="btn btn-ghost btn-xs" disabled={busy === 'diff'} onClick={() => void loadFileDiff(compareResult.base, compareResult.head, file.path)}>
                      <Icon name="file" size={12} /> View diff
                    </button>
                  </div>
                ))}
              </div>
            )}
            {compareResult.diff && (
              <details className="repo-details">
                <summary>Branch diff{compareResult.diff_truncated ? ' (truncated)' : ''}</summary>
                <pre className="repo-diff">{compareResult.diff}</pre>
              </details>
            )}
          </section>
        )}
      </div>
    );
  };

  const renderDiff = () => {
    if (!selectedConnection) {
      return <div className="repo-section"><EmptyState icon="file" title="No repository connection selected">Link a repository connection to inspect file differences.</EmptyState></div>;
    }
    return (
      <div className="repo-section">
        <section className="card repo-card">
          <div className="section-title"><div className="section-title-main"><Icon name="file" size={17} /><h2>File differences</h2><span className="hint">read-only diff between revisions</span></div></div>
          <form className="repo-inline-form repo-diff-form" onSubmit={(e) => { e.preventDefault(); void loadFileDiff(diffBase, diffHead, diffPath); }}>
            <label>Base<input value={diffBase} onChange={(e) => setDiffBase(e.target.value)} placeholder={selectedConnection.default_branch} /></label>
            <label>Head<input value={diffHead} onChange={(e) => setDiffHead(e.target.value)} placeholder={compareHead || syncStatus?.branch || 'HEAD'} /></label>
            <label className="span-2">File path<input value={diffPath} onChange={(e) => setDiffPath(e.target.value)} placeholder="src/index.js" /></label>
            <button className="btn btn-primary btn-sm" disabled={busy === 'diff'}>
              {busy === 'diff' ? <Spinner /> : <Icon name="search" size={14} />} Load file diff
            </button>
          </form>
          <p className="hint">Loads a single-file diff via git without modifying files. Paths are validated server-side; traversal is rejected.</p>
        </section>
        {busy === 'diff' && !fileDiff && <div className="center-state"><Spinner label="Computing diff…" /></div>}
        {fileDiff && (
          <section className="card repo-card">
            <div className="section-title">
              <div className="section-title-main"><Icon name="file" size={17} /><h2>{fileDiff.path}</h2></div>
              <span className="hint">{fileDiff.base} → {fileDiff.head}</span>
            </div>
            <div className="repo-chip-row">
              {fileDiff.binary && <span className="tag tag-audio">binary</span>}
              {fileDiff.truncated && <span className="tag tag-paid">truncated</span>}
              <button className="btn btn-ghost btn-xs" onClick={() => void loadFileDiff(fileDiff.base, fileDiff.head, fileDiff.path)}><Icon name="refresh" size={12} /> Reload</button>
            </div>
            <pre className="repo-diff large">{fileDiff.diff || '(no textual diff available)'}</pre>
          </section>
        )}
      </div>
    );
  };

  const renderConflicts = () => {
    const conflicts = activeRun?.preview?.conflicts || [];
    if (!activeRun) {
      return (
        <div className="repo-section">
          <EmptyState icon="merge" title="No active pull preview">
            <p>Create a pull preview in Two-Way Sync, then resolve any conflicts here before applying.</p>
            <button className="btn btn-primary btn-sm" onClick={() => setSection('sync')}>Open Two-Way Sync</button>
          </EmptyState>
        </div>
      );
    }
    const unresolved = conflicts.filter((conflict) => !resolutions[conflict.path]).length;
    const dirtyWarning = activeRun.preview?.working_tree?.clean === false;
    const protectedCurrent = Boolean(syncStatus?.branch && syncStatus.protected_branches?.includes(syncStatus.branch));
    return (
      <div className="repo-section">
        <section className="card repo-card">
          <div className="section-title">
            <div className="section-title-main"><Icon name="merge" size={17} /><h2>Merge conflicts</h2><span className="hint">three-way merge · explicit resolution</span></div>
            <StatusPill status={activeRun.status} />
          </div>
          <p className="hint">Pull preview for branch {activeRun.branch}. Each conflict must be resolved explicitly; binary/oversized conflicts prefer keeping local files. Applying requires explicit approval and a clean working tree.</p>
          {conflicts.length === 0 ? (
            <div className="banner banner-good compact"><Icon name="check" size={15} /> No merge conflicts in this preview. Apply from Two-Way Sync when the working tree is clean.</div>
          ) : (
            <div className="repo-conflict-list">{conflicts.map(renderConflictEditor)}</div>
          )}
          {dirtyWarning && <div className="banner banner-bad compact"><Icon name="alert" size={15} /> The preview recorded a non-clean working tree. Applying is blocked until changes are committed or discarded manually.</div>}
          {protectedCurrent && <div className="banner banner-bad compact"><Icon name="alert" size={15} /> Current branch is protected; switch to a working branch before applying.</div>}
          <div className="row gap-6 wrap repo-form-actions">
            <button className="btn btn-ghost btn-sm" onClick={() => setSection('sync')}><Icon name="git" size={14} /> Back to sync</button>
            {activeRun.direction === 'pull' && activeRun.status === 'preview' && conflicts.length > 0 && (
              <button
                className="btn btn-primary btn-sm"
                disabled={busy === 'apply' || unresolved > 0 || dirtyWarning || protectedCurrent}
                onClick={() => void applyRun(activeRun)}
              >
                {busy === 'apply' ? <Spinner /> : <Icon name="lock" size={14} />} Apply pull with approval
              </button>
            )}
            {unresolved > 0 && <span className="hint">{unresolved} conflict(s) unresolved.</span>}
          </div>
        </section>
      </div>
    );
  };

  const renderHistory = () => (
    <div className="repo-section">
      <section className="card repo-card">
        <div className="section-title">
          <div className="section-title-main"><Icon name="clock" size={17} /><h2>Sync history</h2><span className="hint">{selectedConnection ? selectedConnection.full_name : 'all repositories'}</span></div>
          <button className="btn btn-ghost btn-xs" onClick={() => { if (selectedConnId) void loadSyncFor(selectedConnId); }} disabled={!selectedConnId || syncLoading}><Icon name="refresh" size={13} /> Refresh</button>
        </div>
        <p className="hint">Every preview/apply/rollback is journaled. Rollback is only available for pull runs with a safety checkpoint and is refused when newer commits exist.</p>
        {syncHistoryItems.length === 0 ? (
          <EmptyState icon="clock" title="No sync history">Create pull or push previews to start a sync history.</EmptyState>
        ) : (
          <div className="repo-list">
            {syncHistoryItems.map((run) => {
              const rollbackAllowed = canRollback(run);
              return (
                <article className="repo-list-item" key={run.id}>
                  <div className="repo-list-main">
                    <div className="repo-result-head">
                      <strong>{run.direction === 'pull' ? 'Pull' : 'Push'} · {run.branch}</strong>
                      <StatusPill status={run.status} />
                      <span className="hint">{formatDate(run.created_at)}</span>
                    </div>
                    <div className="repo-result-tags">
                      <span className="hint">connection {run.connection_full_name || run.connection_id.slice(0, 8)}</span>
                      <span className="hint">local {shortSha(run.preview?.local_commit)} · remote {shortSha(run.preview?.remote_commit)}</span>
                      {run.result?.applied === true && <span className="tag tag-offline">applied</span>}
                      {run.result?.pushed === true && <span className={`tag ${run.result?.verified ? 'tag-offline' : 'tag-paid'}`}>{run.result?.verified ? 'pushed · verified' : 'push unverified'}</span>}
                      {run.result?.error && <span className="tag tag-paid">failed</span>}
                      {run.checkpoint_id && <span className="hint">checkpoint {shortSha(run.checkpoint_id)}</span>}
                    </div>
                    {run.result?.error && <div className="hint bad-text">{String(run.result.error)}</div>}
                  </div>
                  <div className="repo-list-actions">
                    <button className="btn btn-ghost btn-xs" onClick={() => { setActiveRun(run); setResolutions({}); setResolutionsRefCurrent({}); setSection('sync'); }}><Icon name="eye" size={12} /> View</button>
                    {rollbackAllowed && (
                      <button className="btn btn-danger btn-xs" disabled={busy === `rollback:${run.id}`} onClick={() => void rollbackRun(run.id)}>
                        {busy === `rollback:${run.id}` ? <Spinner /> : <Icon name="refresh" size={12} />} Rollback…
                      </button>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );

  const scopeDescription = (provider: OAuthProviderInfo, scope: string) =>
    provider.default_permissions.find((perm) => perm.scope === scope)?.description || 'Optional provider scope';

  const isBroadScope = (scope: string, provider: OAuthProviderInfo) => {
    const permission = provider.default_permissions.find((perm) => perm.scope === scope);
    if (permission?.broad) return true;
    return ['repo', 'api', 'https://www.googleapis.com/auth/gmail.compose', 'https://www.googleapis.com/auth/gmail.send'].includes(scope);
  };

  const renderOAuth = () => (
    <div className="repo-section">
      <section className="card repo-card">
        <div className="section-title">
          <div className="section-title-main"><Icon name="key" size={17} /><h2>OAuth connections</h2><span className="hint">official OAuth 2.0 · PKCE where supported · encrypted tokens</span></div>
        </div>
        <p className="hint">Client credentials come from environment variables or encrypted local settings and are never shown again. Access/refresh tokens are stored server-side through the secrets service and never returned to this UI. Request only the minimum scopes needed; broad scopes are marked.</p>
        {oauthProviders.length === 0 && <div className="center-state"><Spinner label="Loading providers…" /></div>}
        <div className="repo-oauth-providers">
          {oauthProviders.map((provider) => {
            const selected = scopeSelection[provider.id] || provider.default_scopes;
            return (
              <article className="repo-oauth-card" key={provider.id}>
                <div className="repo-result-head">
                  <strong>{provider.label}</strong>
                  <span className="tag">{provider.id}</span>
                  <span className={`pill ${provider.configured ? 'pill-good' : 'pill-warn'}`}><span className="dot" />{provider.configured ? 'configured' : 'needs client credentials'}</span>
                  {provider.pkce && <span className="tag tag-offline">PKCE</span>}
                </div>
                <p className="hint">{provider.notes}</p>
                <div className="repo-result-tags">
                  <span className="hint">callback <code>{provider.callback_path}</code></span>
                  {!provider.configured && provider.missing.length > 0 && <span className="hint">missing: <code>{provider.missing.join(', ')}</code></span>}
                </div>
                <details className="repo-details" open={provider.id === 'github'}>
                  <summary>Requested scopes ({selected.length})</summary>
                  <div className="repo-scope-list">
                    {provider.allowed_scopes.map((scope) => {
                      const checked = selected.includes(scope);
                      const required = provider.default_scopes.includes(scope);
                      return (
                        <label className={`repo-scope ${isBroadScope(scope, provider) ? 'broad' : ''}`} key={scope}>
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={(e) => setScopeSelection((prev) => {
                              const current = prev[provider.id] || provider.default_scopes;
                              const next = e.target.checked ? [...new Set([...current, scope])] : current.filter((item) => item !== scope);
                              return { ...prev, [provider.id]: next };
                            })}
                          />
                          <span>
                            <code>{scope}</code>
                            {required && <span className="tag tag-offline">default</span>}
                            {isBroadScope(scope, provider) && <span className="tag tag-paid">broad</span>}
                            <span className="hint"> {scopeDescription(provider, scope)}</span>
                          </span>
                        </label>
                      );
                    })}
                  </div>
                </details>
                <div className="row gap-6 wrap">
                  <button
                    className="btn btn-primary btn-sm"
                    disabled={!provider.configured || busy === `oauth:${provider.id}`}
                    title={!provider.configured ? 'Configure official app credentials first' : undefined}
                    onClick={() => void startOAuth(provider)}
                  >
                    {busy === `oauth:${provider.id}` ? <Spinner /> : <Icon name="lock" size={14} />} Connect {provider.label}
                  </button>
                  <button className="btn btn-ghost btn-sm" onClick={() => { setConfigProvider(configProvider === provider.id ? null : provider.id); setConfigForm({ clientId: '', clientSecret: '' }); }}>
                    <Icon name="key" size={14} /> {provider.configured ? 'Update client' : 'Configure client'}
                  </button>
                </div>
                {configProvider === provider.id && (
                  <form className="repo-config-form" onSubmit={(e) => void saveProviderConfig(e, provider.id)}>
                    <div className="form-grid">
                      <label>Client ID<input value={configForm.clientId} onChange={(e) => setConfigForm({ ...configForm, clientId: e.target.value })} placeholder="OAuth app client ID" autoComplete="off" /></label>
                      <label>Client secret<input type="password" value={configForm.clientSecret} onChange={(e) => setConfigForm({ ...configForm, clientSecret: e.target.value })} placeholder="Stored encrypted; never shown" autoComplete="off" /></label>
                    </div>
                    <div className="row gap-6 wrap">
                      <button className="btn btn-primary btn-sm" disabled={busy === `config:${provider.id}`}>{busy === `config:${provider.id}` ? <Spinner /> : <Icon name="save" size={14} />} Save encrypted config</button>
                      <button type="button" className="btn btn-ghost btn-sm" onClick={() => setConfigProvider(null)}>Cancel</button>
                      <span className="hint">Env variables take precedence. Values are never displayed after saving.</span>
                    </div>
                  </form>
                )}
              </article>
            );
          })}
        </div>
      </section>

      <section className="card repo-card">
        <div className="section-title"><div className="section-title-main"><Icon name="lock" size={17} /><h2>Active OAuth accounts</h2><span className="hint">{oauthConnections.length} connection(s)</span></div></div>
        {oauthConnections.length === 0 ? (
          <EmptyState icon="key" title="No connected OAuth accounts">Configure a provider and connect an account to enable private discovery, imports, sync and pull requests.</EmptyState>
        ) : (
          <div className="repo-list">
            {oauthConnections.map((conn) => (
              <article className="repo-oauth-connection" key={conn.id}>
                <div className="repo-list-main">
                  <div className="repo-result-head">
                    <strong>{conn.provider_label} · {conn.account_label || conn.account_id}</strong>
                    <StatusPill status={conn.status} />
                    <span className="hint">updated {timeAgo(conn.updated_at)}</span>
                  </div>
                  <div className="repo-result-tags">
                    <span className="hint">account {conn.account_id}</span>
                    <span className="hint">access token {conn.has_access_token ? 'stored encrypted' : 'missing'}</span>
                    <span className="hint">refresh token {conn.has_refresh_token ? 'stored encrypted' : 'none'}</span>
                    <span className="hint">expires {conn.expires_at ? formatDate(conn.expires_at) : 'no expiry reported'}</span>
                  </div>
                  <div className="repo-chip-row">
                    {conn.scopes.map((scope) => <span className="tag" key={scope}>{scope}</span>)}
                  </div>
                  {conn.permissions.length > 0 && (
                    <details className="repo-details">
                      <summary>Granted permissions ({conn.permissions.length})</summary>
                      <ul className="repo-permission-list">
                        {conn.permissions.map((perm) => (
                          <li key={perm.scope}>
                            <code>{perm.scope}</code>{perm.broad && <span className="tag tag-paid">broad</span>} — {perm.description}
                          </li>
                        ))}
                      </ul>
                    </details>
                  )}
                  {conn.last_error && <div className="hint bad-text">{conn.last_error}</div>}
                </div>
                <div className="repo-list-actions">
                  <button className="btn btn-ghost btn-xs" disabled={busy === `oauth-refresh:${conn.id}` || conn.status !== 'connected'} onClick={() => void refreshOAuth(conn.id)}>
                    {busy === `oauth-refresh:${conn.id}` ? <Spinner /> : <Icon name="refresh" size={12} />} Refresh
                  </button>
                  {confirmRevoke === conn.id ? (
                    <>
                      <button className="btn btn-danger btn-xs" disabled={busy === `oauth-revoke:${conn.id}`} onClick={() => void revokeOAuth(conn.id)}>Confirm revoke</button>
                      <button className="btn btn-ghost btn-xs" onClick={() => setConfirmRevoke(null)}>Cancel</button>
                    </>
                  ) : (
                    <button className="btn btn-ghost btn-xs" onClick={() => setConfirmRevoke(conn.id)}><Icon name="x" size={12} /> Revoke…</button>
                  )}
                </div>
              </article>
            ))}
          </div>
        )}
      </section>
    </div>
  );

  const renderIntegrations = () => {
    const integrationCopy: Record<string, { summary: string; capabilities: string[] }> = {
      github: {
        summary: 'Repository discovery, private repo listing, import, branch sync and pull request creation.',
        capabilities: ['Public repository search', 'Private authenticated repository listing', 'Import with explicit approval', 'Two-way pull/push preview + approval', 'GitHub pull request creation with approval'],
      },
      google: {
        summary: 'OpenID Connect identity only; no Google Drive/Gmail content scopes are requested by default.',
        capabilities: ['Sign-in identity (openid, email, profile)', 'Google verification requirements apply for external production apps'],
      },
      gmail: {
        summary: 'Gmail API scopes where authorized. Default is read-only; full mailbox scope is intentionally not offered.',
        capabilities: ['Default: openid, email, gmail.readonly', 'Optional: gmail.send / gmail.compose with explicit scope selection', 'Google app verification / security assessment may be required'],
      },
      gitlab: {
        summary: 'GitLab OAuth for profile and repository metadata/sync; default scope is read-only profile.',
        capabilities: ['Default: read_user', 'Optional repository scopes only when selected', 'Pull requests are currently GitHub-only'],
      },
    };
    return (
      <div className="repo-section">
        <section className="card repo-card">
          <div className="section-title"><div className="section-title-main"><Icon name="plug" size={17} /><h2>API integrations</h2><span className="hint">official provider APIs only</span></div></div>
          <p className="hint">All external calls go through SSRF-safe HTTPS transport with timeouts and response size caps. Credentials live in environment variables or encrypted local settings; no credentials are bundled or fabricated. Real provider use requires you to register official apps and complete provider authorization.</p>
          <div className="repo-integration-grid">
            {oauthProviders.map((provider) => {
              const copy = integrationCopy[provider.id] || { summary: provider.notes, capabilities: [] };
              const activeCount = oauthConnections.filter((conn) => conn.provider === provider.id && conn.status === 'connected').length;
              return (
                <article className="repo-integration-card" key={provider.id}>
                  <div className="repo-result-head">
                    <strong>{provider.label}</strong>
                    <span className={`pill ${provider.configured ? 'pill-good' : 'pill-warn'}`}><span className="dot" />{provider.configured ? 'configured' : 'unconfigured'}</span>
                    {activeCount > 0 && <span className="tag tag-offline">{activeCount} active</span>}
                  </div>
                  <p>{copy.summary}</p>
                  <ul className="repo-cap-list">{copy.capabilities.map((item) => <li key={item}>{item}</li>)}</ul>
                  <div className="repo-result-tags">
                    <span className="hint">callback <code>{provider.callback_path}</code></span>
                    <span className="hint">default scopes: <code>{provider.default_scopes.join(' ')}</code></span>
                  </div>
                  <div className="row gap-6 wrap">
                    <button className="btn btn-ghost btn-xs" onClick={() => setSection('oauth')}><Icon name="key" size={12} /> OAuth settings</button>
                    <button className="btn btn-ghost btn-xs" onClick={() => { setSection('oauth'); setConfigProvider(provider.id); setConfigForm({ clientId: '', clientSecret: '' }); }}><Icon name="plug" size={12} /> Configure</button>
                  </div>
                </article>
              );
            })}
          </div>
        </section>
        <section className="card repo-card">
          <div className="section-title"><div className="section-title-main"><Icon name="shield" size={17} /><h2>Integration limitations</h2></div></div>
          <ul className="repo-plain-list">
            <li>OAuth authorization, token exchange, repository sync over HTTPS and GitHub API calls require real registered provider apps and network access; this build shows honest errors when unconfigured or offline.</li>
            <li>Google/Gmail use is subject to Google OAuth verification and API restrictions; test apps may be limited to added test users. Full mailbox control scopes are not offered.</li>
            <li>GitLab pull requests are not implemented; push/pull sync support depends on provider OAuth/network configuration.</li>
            <li>Repository discovery and analysis are heuristic/static and never execute repository scripts, hooks or dependency installs.</li>
          </ul>
        </section>
      </div>
    );
  };

  const renderSecurity = () => {
    const security = systemInfo?.security;
    return (
      <div className="repo-section">
        <div className="repo-security-grid">
          <section className="card repo-card">
            <div className="section-title"><div className="section-title-main"><Icon name="key" size={17} /><h2>Token & secret storage</h2></div></div>
            <div className="kv"><span>Secrets at rest</span><code>{security?.secrets_encryption || 'encrypted via secrets service'}</code></div>
            <div className="kv"><span>Master key source</span><code>{security?.master_key_source || 'environment / local key file'}</code></div>
            <div className="kv"><span>Hardware-backed key</span><code>{security?.hardware_backed_key ? 'yes' : 'no (software key)'}</code></div>
            <div className="kv"><span>OAuth tokens</span><code>server-side only · never sent to UI</code></div>
            <div className="kv"><span>PKCE verifier</span><code>single-use · encrypted · state hashed</code></div>
            <p className="hint">{security?.note || 'Tokens, client secrets and PKCE verifiers are stored encrypted; state values are hashed and expire after 10 minutes.'}</p>
          </section>

          <section className="card repo-card">
            <div className="section-title"><div className="section-title-main"><Icon name="shield" size={17} /><h2>Write safety controls</h2></div></div>
            <ul className="repo-plain-list">
              <li><strong>Protected branches:</strong> main and master are never pushed to or modified by sync operations.</li>
              <li><strong>No auto-overwrite:</strong> imports require an empty destination folder; pull apply requires a clean working tree.</li>
              <li><strong>No force push:</strong> push previews verify remote head and refuse stale or diverged branches.</li>
              <li><strong>Preview binding:</strong> approvals are bound to run id, branch, preview hash and connection.</li>
              <li><strong>Checkpoints:</strong> import and pull apply create a safety checkpoint; rollback is explicit and refuses if newer commits exist.</li>
              <li><strong>No untrusted execution:</strong> repository scripts, hooks and dependency installs are never executed.</li>
              <li><strong>Path safety:</strong> repository paths are validated and prevented from escaping the workspace.</li>
            </ul>
          </section>

          <section className="card repo-card">
            <div className="section-title"><div className="section-title-main"><Icon name="lock" size={17} /><h2>Approval-gated actions</h2></div></div>
            <div className="repo-approval-list">
              {[
                ['repository_import', 'Clone external repository contents into an empty workspace folder.'],
                ['repository_sync_pull', 'Apply remote changes and merge commits to the local working tree.'],
                ['repository_sync_push', 'Publish local commits to the external repository.'],
                ['repository_sync_rollback', 'Restore a pre-sync checkpoint, overwriting newer files when safe.'],
                ['repository_sync_pr', 'Create a pull request on GitHub.'],
                ['paid_provider', 'Use a provider marked as paid (in addition to workspace paid policy).'],
              ].map(([action, description]) => (
                <div className="repo-approval-row" key={action}>
                  <code>{action}</code>
                  <span>{description}</span>
                </div>
              ))}
            </div>
            <p className="hint">Every approval is requested with details, recorded in the journal, single-use and bound to its payload. Denied approvals perform no action.</p>
          </section>

          <section className="card repo-card">
            <div className="section-title"><div className="section-title-main"><Icon name="eye" size={17} /><h2>Permission visibility</h2></div></div>
            {oauthConnections.length === 0 ? (
              <p className="hint">No OAuth accounts connected. Connect an account to see granted scopes and human-readable permission descriptions here.</p>
            ) : (
              <div className="repo-permission-connections">
                {oauthConnections.map((conn) => (
                  <div className="repo-permission-connection" key={conn.id}>
                    <div className="repo-result-head">
                      <strong>{conn.provider_label} · {conn.account_label || conn.account_id}</strong>
                      <StatusPill status={conn.status} />
                    </div>
                    <div className="repo-chip-row">{conn.scopes.map((scope) => <span className={`tag ${isBroadScope(scope, oauthProviders.find((p) => p.id === conn.provider) || { default_permissions: [] } as unknown as OAuthProviderInfo) ? 'tag-paid' : ''}`} key={scope}>{scope}</span>)}</div>
                    <ul className="repo-permission-list">
                      {conn.permissions.map((perm) => (
                        <li key={perm.scope}><code>{perm.scope}</code>{perm.broad ? ' (broad)' : ''} — {perm.description}</li>
                      ))}
                    </ul>
                  </div>
                ))}
              </div>
            )}
            <p className="hint">Default OAuth scopes are minimal (e.g. GitHub read:user/user:email; Google openid/email/profile; Gmail adds only gmail.readonly; GitLab read_user). Broad scopes require explicit selection and are flagged.</p>
          </section>
        </div>

        <section className="card repo-card">
          <div className="section-title"><div className="section-title-main"><Icon name="alert" size={17} /><h2>Honest limitations</h2></div></div>
          <ul className="repo-plain-list">
            <li>Static analysis is heuristic and size/file limited; it is not a substitute for a full security/license audit or dependency vulnerability scan (no installs or scripts were run).</li>
            <li>Real external OAuth/API/PR operations require valid credentials, provider configuration and network access. Automated tests use local mocks and localhost transports.</li>
            <li>Device/APK end-to-end verification is not performed in this phase; no APK was rebuilt or exported.</li>
            <li>Tokens are never displayed; if a provider lacks refresh support or consent is revoked, reconnect explicitly.</li>
          </ul>
        </section>
      </div>
    );
  };

  const renderSection = () => {
    if (initialLoading && !connections.length && !oauthProviders.length && !analyses.length) {
      return <div className="center-state"><Spinner label="Loading repository tools…" /></div>;
    }
    switch (section) {
      case 'discover': return renderDiscover();
      case 'analysis': return renderAnalysis();
      case 'reports': return renderReports();
      case 'connections': return renderConnections();
      case 'sync': return renderSync();
      case 'compare': return renderCompare();
      case 'diff': return renderDiff();
      case 'conflicts': return renderConflicts();
      case 'history': return renderHistory();
      case 'oauth': return renderOAuth();
      case 'integrations': return renderIntegrations();
      case 'security': return renderSecurity();
      default: return null;
    }
  };

  return (
    <div className="repository-panel">
      <section className="repo-hero">
        <div>
          <p className="eyebrow">REPOSITORY INTELLIGENCE · TWO-WAY SYNC · SECURE OAUTH</p>
          <h2><Icon name="git" size={20} /> Repositories & sync</h2>
          <p className="hint">Discover, import, analyze and sync repositories with explicit approvals. Static analysis never executes repository code; sync never auto-pushes or overwrites uncommitted work; OAuth tokens stay encrypted server-side.</p>
        </div>
        <div className="repo-hero-actions">
          <label>Active connection
            <select value={selectedConnId || ''} onChange={(e) => setSelectedConnId(e.target.value || null)} aria-label="Active repository connection">
              <option value="">{connections.length ? 'Select connection…' : 'No repository connection yet'}</option>
              {connections.map((conn) => <option key={conn.id} value={conn.id}>{conn.full_name} · {conn.provider}</option>)}
            </select>
          </label>
          <button
            className="btn btn-ghost btn-sm"
            onClick={() => { setError(null); void loadAll(); if (selectedConnId) void loadSyncFor(selectedConnId); }}
            disabled={initialLoading}
          >
            <Icon name="refresh" size={14} /> Refresh
          </button>
        </div>
      </section>

      <nav className="repo-nav" aria-label="Repository tools">
        {SECTIONS.map((item) => (
          <button key={item.id} className={`repo-nav-btn ${section === item.id ? 'active' : ''}`} onClick={() => setSection(item.id)}>
            <Icon name={item.icon} size={14} />
            <span>{item.label}</span>
          </button>
        ))}
      </nav>

      {error && (
        <div className="banner banner-bad repo-banner">
          <Icon name="alert" size={16} />
          <span>{error}</span>
          <button className="icon-btn repo-banner-close" onClick={() => setError(null)} aria-label="Dismiss error"><Icon name="x" size={14} /></button>
        </div>
      )}

      {pending && (
        <div className="approval-card repo-approval">
          <div className="approval-icon"><Icon name="lock" size={18} /></div>
          <div className="approval-body">
            <strong>Approval required · {pending.label}</strong>
            <p>{String(pending.approval.payload?.reason || 'This action requires explicit authorization before it can continue.')}</p>
            <details>
              <summary>Request details</summary>
              <pre>{JSON.stringify(pending.approval.payload, null, 2)}</pre>
            </details>
          </div>
          <div className="approval-actions">
            <button className="btn btn-primary btn-sm" disabled={busy === 'approval'} onClick={() => void decidePending(true)}>
              {busy === 'approval' ? <Spinner /> : <Icon name="check" size={14} />} Approve & continue
            </button>
            <button className="btn btn-ghost btn-sm" disabled={busy === 'approval'} onClick={() => void decidePending(false)}>
              Deny
            </button>
          </div>
        </div>
      )}

      {renderSection()}
    </div>
  );
}
