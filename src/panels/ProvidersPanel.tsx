import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api';
import type { Provider } from '../types';
import { Icon } from '../components/Icon';
import { EmptyState, Spinner, timeAgo } from '../ui';

type Notify = (message: string, tone?: 'info' | 'good' | 'bad') => void;

const blank = {
  name: '', kind: 'openai', base_url: '', model: '', api_key: '', priority: 100,
  paid: false, supports_tools: true, daily_requests: 0, daily_tokens: 0, enabled: true,
};

// Verified setup presets (docs-verified endpoints/models; key is entered by the user
// and never pre-filled, logged or displayed).
const PRESETS = [
  { id: 'openrouter', label: 'OpenRouter Free', patch: { name: 'OpenRouter Free', kind: 'openai', base_url: 'https://openrouter.ai/api', model: 'openrouter/free', supports_tools: true, priority: 100 } },
  { id: 'groq', label: 'Groq Free', patch: { name: 'Groq Free', kind: 'openai', base_url: 'https://api.groq.com/openai/v1', model: 'openai/gpt-oss-120b', supports_tools: true, priority: 100 } },
  { id: 'ollama', label: 'Ollama Local', patch: { name: 'Ollama Local', kind: 'ollama', base_url: 'http://127.0.0.1:11434', model: 'qwen3:8b', supports_tools: false, priority: 100 } },
] as const;

export function ProvidersPanel({ refreshKey, onChanged, notify }: { refreshKey: number; onChanged: () => void; notify: Notify }) {
  const [providers, setProviders] = useState<Provider[]>([]);
  const [form, setForm] = useState<typeof blank>(blank);
  const [editing, setEditing] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [models, setModels] = useState<Record<string, string[]>>({});
  const [results, setResults] = useState<Record<string, string>>({});
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [github, setGithub] = useState<{ configured: boolean; authenticated: boolean; login?: string | null; error?: string | null } | null>(null);
  const [token, setToken] = useState('');
  const [configStatus, setConfigStatus] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    try {
      const [list, gh] = await Promise.all([api.providers(), api.githubStatus().catch(() => null)]);
      setProviders(list);
      setGithub(gh);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load providers');
    }
  }, []);

  useEffect(() => { load(); }, [load, refreshKey]);

  const openNew = () => {
    setForm(blank);
    setEditing(null);
    setShowForm(true);
  };

  const openEdit = (p: Provider) => {
    setForm({
      name: p.name, kind: p.kind, base_url: p.base_url, model: p.model, api_key: '', priority: p.priority,
      paid: p.paid, supports_tools: p.supports_tools, daily_requests: p.daily_requests,
      daily_tokens: p.daily_tokens, enabled: p.enabled,
    });
    setEditing(p.id);
    setShowForm(true);
  };

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy('save');
    try {
      const payload: Record<string, unknown> = {
        ...form,
        priority: Number(form.priority),
        daily_requests: Number(form.daily_requests),
        daily_tokens: Number(form.daily_tokens),
      };
      if (!form.api_key) delete payload.api_key;
      if (editing) await api.updateProvider(editing, payload);
      else await api.createProvider(payload);
      setShowForm(false);
      setEditing(null);
      setForm(blank);
      notify(editing ? 'Provider updated' : 'Provider added', 'good');
      await load();
      onChanged();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Save failed', 'bad');
    } finally { setBusy(null); }
  };

  const discover = async (p: Provider) => {
    setBusy(`discover:${p.id}`);
    try {
      const result = await api.discoverProvider(p.id);
      setModels((m) => ({ ...m, [p.id]: result.models }));
      notify(`${result.models.length} model(s) discovered in ${result.latency_ms}ms`, 'good');
      await load();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Discovery failed', 'bad');
    } finally { setBusy(null); }
  };

  const test = async (p: Provider) => {
    setBusy(`test:${p.id}`);
    try {
      const result = await api.testProvider(p.id);
      setResults((r) => ({ ...r, [p.id]: `${result.reply} · ${result.latency_ms}ms` }));
      notify('Provider responded', 'good');
      await load();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Provider test failed', 'bad');
    } finally { setBusy(null); }
  };

  const toggle = async (p: Provider) => {
    try {
      await api.updateProvider(p.id, { enabled: !p.enabled });
      await load();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Update failed', 'bad');
    }
  };

  const remove = async (p: Provider) => {
    try {
      await api.deleteProvider(p.id);
      setConfirmDelete(null);
      notify('Provider removed', 'info');
      await load();
      onChanged();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Delete failed', 'bad');
    }
  };

  const exportConfig = async () => {
    setBusy('export');
    try {
      const config = await api.exportProviderConfig();
      const blob = new Blob([JSON.stringify(config, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `kk-build-providers-${new Date().toISOString().slice(0, 10)}.json`;
      link.click();
      URL.revokeObjectURL(url);
      const configured = config.providers.filter((p) => p.key_configured).length;
      setConfigStatus(`Exported ${config.providers.length} providers (no API keys; ${configured} key slots marked as configured).`);
      notify('Provider configuration exported without keys', 'good');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Export failed', 'bad');
    } finally { setBusy(null); }
  };

  const importConfig = async (file: File | undefined) => {
    if (!file) return;
    setBusy('import');
    try {
      const text = await file.text();
      const config = JSON.parse(text);
      const result = await api.importProviderConfig(config);
      setConfigStatus(`Imported: ${result.created} created, ${result.updated} updated, ${result.skipped} skipped, ${result.paid} paid. Keys are never imported.`);
      if (result.needs_key.length) setConfigStatus((prev) => `${prev} ${result.needs_key.length} provider(s) need a locally entered API key.`);
      notify(result.created + result.updated > 0 ? 'Provider configuration imported' : 'No providers imported', result.created + result.updated > 0 ? 'good' : 'info');
      await load();
      onChanged();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Import failed', 'bad');
    } finally {
      setBusy(null);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const saveToken = async () => {
    if (!token.trim()) return;
    setBusy('github');
    try {
      const result = await api.saveGithubToken(token.trim());
      setToken('');
      setGithub({ configured: true, ...result.status });
      notify(result.status.authenticated ? `GitHub connected as ${result.status.login}` : 'Token saved', result.status.authenticated ? 'good' : 'info');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Token save failed', 'bad');
    } finally { setBusy(null); }
  };

  return (
    <div className="providers-panel">
      <section className="card">
        <div className="section-title">
          <div className="section-title-main">
            <Icon name="cpu" size={17} />
            <h2>AI providers</h2>
            <span className="hint">routing order by priority · circuit breaker · daily quotas</span>
          </div>
          <div className="provider-actions">
            <button className="btn btn-ghost btn-sm" onClick={exportConfig} disabled={busy === 'export'}>{busy === 'export' ? <Spinner /> : <Icon name="download" size={14} />} Export config</button>
            <button className="btn btn-ghost btn-sm" onClick={() => fileRef.current?.click()} disabled={busy === 'import'}>{busy === 'import' ? <Spinner /> : <Icon name="upload" size={14} />} Import config</button>
            <input ref={fileRef} type="file" accept="application/json,.json" hidden onChange={(e) => void importConfig(e.target.files?.[0])} />
            <button className="btn btn-primary btn-sm" onClick={openNew}><Icon name="plus" size={14} /> Add provider</button>
          </div>
        </div>
        <p className="hint pad-x">The router skips disabled, cooling-down, over-quota and unapproved paid providers, then tries the next one. The built-in offline demo always provides a zero-budget fallback.</p>
        {configStatus && <p className="hint pad-x" role="status">{configStatus}</p>}

        {showForm && (
          <form className="provider-form" onSubmit={save}>
            <div className="provider-presets" role="group" aria-label="Quick setup presets">
              <span className="hint">Quick setup:</span>
              {PRESETS.map((preset) => (
                <button key={preset.id} type="button" className="chip" onClick={() => setForm({ ...form, ...preset.patch })}>{preset.label}</button>
              ))}
            </div>
            <div className="form-grid">
              <label>Name<input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="My provider" required /></label>
              <label>Kind
                <select value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value })}>
                  <option value="openai">OpenAI-compatible</option>
                  <option value="ollama">Ollama (local)</option>
                  <option value="offline">Offline demo</option>
                </select>
              </label>
              <label>Base URL<input value={form.base_url} onChange={(e) => setForm({ ...form, base_url: e.target.value })} placeholder="https://api.example.com/v1" disabled={form.kind === 'offline'} /></label>
              <label>Model<input value={form.model} onChange={(e) => setForm({ ...form, model: e.target.value })} placeholder="gpt-4o-mini" disabled={form.kind === 'offline'} /></label>
              <label>API key<input type="password" value={form.api_key} onChange={(e) => setForm({ ...form, api_key: e.target.value })} placeholder={editing ? 'unchanged' : 'sk-…'} autoComplete="off" /></label>
              <label>Priority<input type="number" value={form.priority} onChange={(e) => setForm({ ...form, priority: Number(e.target.value) })} min={0} max={10000} /></label>
              <label>Daily requests<input type="number" value={form.daily_requests} onChange={(e) => setForm({ ...form, daily_requests: Number(e.target.value) })} min={0} /></label>
              <label>Daily tokens<input type="number" value={form.daily_tokens} onChange={(e) => setForm({ ...form, daily_tokens: Number(e.target.value) })} min={0} /></label>
            </div>
            <div className="check-row">
              <label className="check"><input type="checkbox" checked={form.paid} onChange={(e) => setForm({ ...form, paid: e.target.checked })} /> Paid provider (requires approval)</label>
              <label className="check"><input type="checkbox" checked={form.supports_tools} onChange={(e) => setForm({ ...form, supports_tools: e.target.checked })} /> Supports tools</label>
              <label className="check"><input type="checkbox" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} /> Enabled</label>
            </div>
            <div className="row gap-6">
              <button className="btn btn-primary btn-sm" disabled={busy === 'save'}>{busy === 'save' ? <Spinner /> : <Icon name="save" size={14} />} {editing ? 'Save changes' : 'Add provider'}</button>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => { setShowForm(false); setEditing(null); }}>Cancel</button>
            </div>
          </form>
        )}

        {error && <div className="banner banner-bad compact">{error}</div>}

        <div className="provider-list">
          {providers.map((p) => (
            <article className={`provider-card ${!p.enabled ? 'disabled' : ''}`} key={p.id}>
              <div className="provider-main">
                <div className="provider-title">
                  <span className={`health-dot ${p.health.status || 'unknown'}`} />
                  <strong>{p.name}</strong>
                  <span className={`tag tag-${p.kind}`}>{p.kind}</span>
                  {p.paid && <span className="tag tag-paid">paid</span>}
                  {!p.enabled && <span className="tag">disabled</span>}
                </div>
                <div className="provider-meta">
                  <span className="mono">{p.model}</span>
                  {p.base_url && <span className="truncate">{p.base_url}</span>}
                  <span>priority {p.priority}</span>
                  <span>{p.has_key ? 'key: stored' : p.kind === 'offline' ? 'no key needed' : 'no key'}</span>
                </div>
                <div className="provider-health">
                  {p.health.status === 'error' ? (
                    <span className="bad-text"><Icon name="alert" size={13} /> {p.health.error || 'error'} · cooled until {p.health.cooldown_until ? timeAgo(p.health.cooldown_until) : '—'}</span>
                  ) : p.health.status === 'ok' ? (
                    <span className="good-text"><Icon name="check" size={13} /> healthy · {p.health.latency_ms ?? '—'}ms</span>
                  ) : <span className="hint">health unknown</span>}
                  <span>today: {p.usage.requests} req / {p.usage.tokens} tok{p.daily_requests ? ` · limit ${p.daily_requests} · remaining ${Math.max(0, p.daily_requests - p.usage.requests)}` : ''}</span>
                  {p.health.cooldown_until && Date.parse(p.health.cooldown_until) > Date.now() && (
                    <span className="bad-text"><Icon name="clock" size={12} /> cooldown until {new Date(p.health.cooldown_until).toLocaleTimeString()}</span>
                  )}
                </div>
                {p.kind === 'openai' && !p.has_key && (
                  <div className="provider-guidance"><Icon name="key" size={13} /> No API key stored. Use Edit to add your own provider key (it is encrypted on this device and never shown again).</div>
                )}
                {p.kind === 'ollama' && (
                  <div className="provider-guidance"><Icon name="cpu" size={13} /> Local Ollama: http://127.0.0.1:11434 on this phone (if Ollama is installed), or http://&lt;pc-ip&gt;:11434 from a PC on the same Wi-Fi. Use Discover to list its models.</div>
                )}
                {p.capabilities && (
                  <div className="model-chips">
                    {p.capabilities.tools === true && <code>tools</code>}
                    {p.capabilities.tools === false && <code>no tools</code>}
                    {p.capabilities.contextLimit ? <code>ctx {Math.round(p.capabilities.contextLimit / 1000)}k</code> : null}
                    {p.capabilities.free === true && <code>free</code>}
                    {p.capabilities.local && <code>local</code>}
                  </div>
                )}
                {models[p.id]?.length > 0 && (
                  <div className="model-chips">{models[p.id].slice(0, 12).map((m) => <code key={m}>{m}</code>)}</div>
                )}
                {results[p.id] && <div className="provider-result"><Icon name="check" size={13} /> {results[p.id]}</div>}
              </div>
              <div className="provider-actions">
                <button className="btn btn-ghost btn-xs" onClick={() => test(p)} disabled={busy === `test:${p.id}`}>{busy === `test:${p.id}` ? <Spinner /> : 'Test'}</button>
                <button className="btn btn-ghost btn-xs" onClick={() => discover(p)} disabled={p.kind === 'offline' || busy === `discover:${p.id}`}>{busy === `discover:${p.id}` ? <Spinner /> : 'Discover'}</button>
                <button className="btn btn-ghost btn-xs" onClick={() => openEdit(p)}>Edit</button>
                <button className="btn btn-ghost btn-xs" onClick={() => toggle(p)}>{p.enabled ? 'Disable' : 'Enable'}</button>
                {confirmDelete === p.id ? (
                  <>
                    <button className="btn btn-danger btn-xs" onClick={() => remove(p)}>Confirm</button>
                    <button className="btn btn-ghost btn-xs" onClick={() => setConfirmDelete(null)}>Cancel</button>
                  </>
                ) : (
                  <button className="icon-btn" title="Delete" onClick={() => setConfirmDelete(p.id)}><Icon name="trash" size={14} /></button>
                )}
              </div>
            </article>
          ))}
          {providers.length === 0 && <EmptyState icon="cpu" title="No providers configured">The offline demo provider is created automatically. Add a local or hosted provider to reason about code.</EmptyState>}
        </div>
      </section>

      <section className="card">
        <div className="section-title">
          <div className="section-title-main"><Icon name="git" size={17} /><h2>GitHub</h2><span className="hint">token is encrypted at rest</span></div>
          {github?.authenticated && <span className="pill pill-good"><span className="dot" />{github.login}</span>}
        </div>
        <p className="hint pad-x">A token is only needed for repository creation or push. It is stored with AES-256-GCM under a local master key and never returned by the API.</p>
        <div className="input-inline pad-x">
          <input type="password" value={token} onChange={(e) => setToken(e.target.value)} placeholder="ghp_… (repo scope)" autoComplete="off" />
          <button className="btn btn-primary btn-sm" onClick={saveToken} disabled={busy === 'github' || !token.trim()}>{busy === 'github' ? <Spinner /> : <Icon name="lock" size={14} />} Save token</button>
        </div>
        {github && !github.configured && <p className="hint pad-x">Not configured. Paste a token or set GH_TOKEN in the service environment.</p>}
        {github?.configured && !github.authenticated && <p className="bad-text pad-x">Token present but not authenticated: {github.error || 'unknown error'}</p>}
      </section>
    </div>
  );
}
