import React, { useCallback, useEffect, useState } from 'react';
import { api, ApiError } from '../api';
import type { Approval, McpServer, Workspace } from '../types';
import { Icon } from '../components/Icon';
import { EmptyState, Spinner } from '../ui';

type Notify = (message: string, tone?: 'info' | 'good' | 'bad') => void;

export function McpPanel({ workspace, refreshKey, onChanged, notify }: {
  workspace: Workspace;
  refreshKey: number;
  onChanged: () => void;
  notify: Notify;
}) {
  const [servers, setServers] = useState<McpServer[]>([]);
  const [showForm, setShowForm] = useState(false);
  const [name, setName] = useState('');
  const [command, setCommand] = useState('npx');
  const [args, setArgs] = useState('-y @modelcontextprotocol/server-filesystem .');
  const [envText, setEnvText] = useState('{}');
  const [busy, setBusy] = useState<string | null>(null);
  const [pending, setPending] = useState<{ approval: Approval; name: string } | null>(null);
  const [activeTool, setActiveTool] = useState<Record<string, string>>({});
  const [toolArgs, setToolArgs] = useState('{}');
  const [callResult, setCallResult] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try { setServers(await api.mcp(workspace.id)); setError(null); } catch (err) { setError(err instanceof Error ? err.message : 'Could not load MCP servers'); }
  }, [workspace.id]);

  useEffect(() => { load(); }, [load, refreshKey]);

  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    let env: Record<string, string> = {};
    try { env = JSON.parse(envText || '{}'); } catch { notify('Env must be valid JSON', 'bad'); return; }
    setBusy('add');
    try {
      await api.addMcpServer(workspace.id, { name: name.trim(), command: command.trim(), args: args.split(/\s+/).filter(Boolean), env });
      setName('');
      setShowForm(false);
      await load();
      onChanged();
      notify('MCP server configured', 'good');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not add server', 'bad');
    } finally { setBusy(null); }
  };

  const start = async (serverName: string, approvalId?: string) => {
    setBusy(`start:${serverName}`);
    try {
      const result = await api.startMcpServer(workspace.id, serverName, approvalId);
      setPending(null);
      notify(`Started · ${result.tools.length} tool(s) exposed`, 'good');
      await load();
      onChanged();
    } catch (err) {
      if (err instanceof ApiError && err.status === 428 && err.approval) setPending({ approval: err.approval, name: serverName });
      else notify(err instanceof Error ? err.message : 'Start failed', 'bad');
    } finally { setBusy(null); }
  };

  const approve = async () => {
    if (!pending) return;
    await api.decide(pending.approval.id, true, 'approved MCP server start');
    await start(pending.name, pending.approval.id);
  };

  const stop = async (serverName: string) => {
    setBusy(`stop:${serverName}`);
    try {
      await api.stopMcpServer(workspace.id, serverName);
      await load();
      notify('MCP server stopped', 'info');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Stop failed', 'bad');
    } finally { setBusy(null); }
  };

  const remove = async (serverName: string) => {
    try {
      await api.removeMcpServer(workspace.id, serverName);
      await load();
      notify('Server removed', 'info');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Remove failed', 'bad');
    }
  };

  const call = async (serverName: string) => {
    const tool = activeTool[serverName];
    if (!tool) return;
    let parsed: Record<string, unknown>;
    try { parsed = JSON.parse(toolArgs || '{}'); } catch { notify('Arguments must be valid JSON', 'bad'); return; }
    setBusy(`call:${serverName}`);
    try {
      const result = await api.callMcpTool(workspace.id, serverName, tool, parsed);
      setCallResult(JSON.stringify(result, null, 2));
      notify('Tool call completed', 'good');
      onChanged();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Tool call failed', 'bad');
    } finally { setBusy(null); }
  };

  return (
    <div className="mcp-panel">
      <section className="card">
        <div className="section-title">
          <div className="section-title-main"><Icon name="plug" size={17} /><h2>Model Context Protocol</h2><span className="hint">stdio servers · explicit approval to start</span></div>
          <button className="btn btn-primary btn-sm" onClick={() => setShowForm((v) => !v)}><Icon name="plus" size={14} /> Add server</button>
        </div>
        <p className="hint pad-x">Servers run as local processes with a minimal environment. Their tools are available to you here; starting a server is an approval-gated external action. Config lives in <code>.nexvanta/mcp.json</code>.</p>

        {showForm && (
          <form className="provider-form" onSubmit={add}>
            <div className="form-grid">
              <label>Name<input value={name} onChange={(e) => setName(e.target.value)} placeholder="filesystem" required /></label>
              <label>Command<input value={command} onChange={(e) => setCommand(e.target.value)} placeholder="npx" required /></label>
              <label className="span-2">Arguments<input value={args} onChange={(e) => setArgs(e.target.value)} placeholder="-y @modelcontextprotocol/server-filesystem ." /></label>
              <label className="span-2">Env JSON<textarea rows={2} value={envText} onChange={(e) => setEnvText(e.target.value)} /></label>
            </div>
            <div className="row gap-6">
              <button className="btn btn-primary btn-sm" disabled={busy === 'add'}>{busy === 'add' ? <Spinner /> : <Icon name="save" size={14} />} Save server</button>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setShowForm(false)}>Cancel</button>
            </div>
          </form>
        )}
        {error && <div className="banner banner-bad compact">{error}</div>}

        {pending && (
          <div className="approval-card">
            <div className="approval-icon"><Icon name="lock" size={18} /></div>
            <div className="approval-body"><strong>Start MCP server “{pending.name}”</strong><p>This executes a local process from your configuration. Approve this start?</p></div>
            <div className="approval-actions">
              <button className="btn btn-primary btn-sm" onClick={approve}>Approve & start</button>
              <button className="btn btn-ghost btn-sm" onClick={() => setPending(null)}>Cancel</button>
            </div>
          </div>
        )}

        <div className="mcp-list">
          {servers.map((server) => (
            <article className="mcp-server" key={server.name}>
              <div className="mcp-head">
                <div className="provider-title">
                  <span className={`health-dot ${server.running ? 'ok' : 'unknown'}`} />
                  <strong>{server.name}</strong>
                  <span className={`tag ${server.running ? 'tag-openai' : ''}`}>{server.running ? `running · pid ${server.pid}` : 'stopped'}</span>
                </div>
                <div className="row gap-4">
                  {server.running ? (
                    <button className="btn btn-ghost btn-xs" onClick={() => stop(server.name)} disabled={busy === `stop:${server.name}`}>Stop</button>
                  ) : (
                    <button className="btn btn-primary btn-xs" onClick={() => start(server.name)} disabled={busy === `start:${server.name}`}>{busy === `start:${server.name}` ? <Spinner /> : <Icon name="play" size={12} />} Start</button>
                  )}
                  <button className="icon-btn" title="Remove server" onClick={() => remove(server.name)}><Icon name="trash" size={14} /></button>
                </div>
              </div>
              <code className="mcp-cmd">{server.command} {server.args.join(' ')}</code>
              {server.stderr_tail && <pre className="mcp-stderr">{server.stderr_tail}</pre>}
              {server.tools.length > 0 && (
                <div className="mcp-tools">
                  <div className="row gap-6">
                    <select value={activeTool[server.name] || ''} onChange={(e) => setActiveTool((t) => ({ ...t, [server.name]: e.target.value }))}>
                      <option value="">Select a tool…</option>
                      {server.tools.map((t) => <option key={t.name} value={t.name}>{t.name}</option>)}
                    </select>
                    <button className="btn btn-ghost btn-xs" onClick={() => call(server.name)} disabled={!activeTool[server.name] || busy === `call:${server.name}`}>{busy === `call:${server.name}` ? <Spinner /> : 'Call'}</button>
                  </div>
                  <textarea rows={2} value={toolArgs} onChange={(e) => setToolArgs(e.target.value)} placeholder='{"path":"."}' />
                  <div className="tool-chips">{server.tools.map((t) => <code key={t.name} title={t.description}>{t.name}</code>)}</div>
                </div>
              )}
            </article>
          ))}
          {servers.length === 0 && <EmptyState icon="plug" title="No MCP servers">Add a stdio MCP server to expose external tools to the studio.</EmptyState>}
        </div>
      </section>

      {callResult && (
        <section className="card">
          <div className="mini-head"><span>Tool result</span><button className="icon-btn" onClick={() => setCallResult(null)}><Icon name="x" size={14} /></button></div>
          <pre className="json-result">{callResult}</pre>
        </section>
      )}
    </div>
  );
}
