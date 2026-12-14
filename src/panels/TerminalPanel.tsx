import React, { useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../api';
import type { Approval, Workspace } from '../types';
import { Icon } from '../components/Icon';
import { Spinner } from '../ui';

type Notify = (message: string, tone?: 'info' | 'good' | 'bad') => void;

interface Line { id: number; kind: 'cmd' | 'out' | 'err' | 'meta' | 'approval'; text: string }

const QUICK = ['git status --short', 'ls -la', 'git log --oneline -5'];

export function TerminalPanel({ workspace, notify, onChanged }: { workspace: Workspace; notify: Notify; onChanged: () => void }) {
  const [lines, setLines] = useState<Line[]>([{ id: 1, kind: 'meta', text: `Nexvanta shell · ${workspace.path}\nCommands run inside the workspace with a 30s timeout and a destructive-command denylist.` }]);
  const [command, setCommand] = useState('');
  const [running, setRunning] = useState(false);
  const [history, setHistory] = useState<string[]>([]);
  const [histIndex, setHistIndex] = useState(-1);
  const [pending, setPending] = useState<{ approval: Approval; command: string } | null>(null);
  const counter = useRef(2);
  const scroller = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight;
  }, [lines, running]);

  const push = (kind: Line['kind'], text: string) => {
    setLines((prev) => [...prev, { id: counter.current++, kind, text }]);
  };

  const execute = async (raw: string, approvalId?: string) => {
    const cmd = raw.trim();
    if (!cmd || running) return;
    push('cmd', cmd);
    setRunning(true);
    try {
      const result = await api.terminal(workspace.id, cmd, approvalId);
      if (result.stdout) push('out', result.stdout.replace(/\n$/, ''));
      if (result.stderr) push('err', result.stderr.replace(/\n$/, ''));
      push('meta', `exit ${result.code} · ${result.durationMs}ms${result.timedOut ? ' · timed out' : ''}${result.truncated ? ' · output truncated' : ''}`);
      if (!approvalId) setHistory((h) => [cmd, ...h].slice(0, 100));
      onChanged();
    } catch (err) {
      if (err instanceof ApiError && err.status === 428 && err.approval) {
        setPending({ approval: err.approval, command: cmd });
        push('approval', 'This command needs explicit approval before it can run.');
      } else {
        push('err', err instanceof Error ? err.message : 'Command failed');
      }
    } finally {
      setRunning(false);
    }
  };

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const value = command;
    setCommand('');
    setHistIndex(-1);
    execute(value);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      const next = Math.min(history.length - 1, histIndex + 1);
      if (history[next] !== undefined) { setHistIndex(next); setCommand(history[next]); }
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      const next = histIndex - 1;
      if (next < 0) { setHistIndex(-1); setCommand(''); }
      else { setHistIndex(next); setCommand(history[next] || ''); }
    } else if (e.ctrlKey && e.key.toLowerCase() === 'l') {
      e.preventDefault();
      setLines([]);
    }
  };

  const decide = async (approve: boolean) => {
    if (!pending) return;
    try {
      await api.decide(pending.approval.id, approve, approve ? 'approved from terminal' : 'denied from terminal');
      if (approve) {
        const cmd = pending.command;
        setPending(null);
        await execute(cmd, pending.approval.id);
      } else {
        setPending(null);
        push('meta', 'Command denied.');
        notify('Command denied', 'info');
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Approval failed', 'bad');
    }
  };

  return (
    <div className="card terminal-card">
      <div className="terminal-head">
        <div className="terminal-lights"><span /><span /><span /></div>
        <div className="terminal-title"><Icon name="terminal" size={14} /> workspace shell</div>
        <button className="icon-btn" title="Clear" onClick={() => setLines([])}><Icon name="trash" size={14} /></button>
      </div>
      <div className="terminal-output" ref={scroller}>
        {lines.map((line) => (
          <div key={line.id} className={`term-line term-${line.kind}`}>
            {line.kind === 'cmd' && <span className="term-prompt">$</span>}
            <pre>{line.text}</pre>
          </div>
        ))}
        {running && <div className="term-line term-meta"><Spinner label="running…" /></div>}
        {pending && (
          <div className="term-approval">
            <div>
              <strong><Icon name="lock" size={14} /> Approval required</strong>
              <p>{String(pending.approval.payload.reason || 'This command is gated.')}</p>
              <code>{pending.command}</code>
            </div>
            <div className="row gap-6">
              <button className="btn btn-primary btn-sm" onClick={() => decide(true)}>Approve & run</button>
              <button className="btn btn-ghost btn-sm" onClick={() => decide(false)}>Deny</button>
            </div>
          </div>
        )}
      </div>
      <div className="terminal-quick">
        {QUICK.map((cmd) => <button key={cmd} className="chip" onClick={() => execute(cmd)} disabled={running}>{cmd}</button>)}
      </div>
      <form className="terminal-input" onSubmit={submit}>
        <span className="term-prompt">$</span>
        <input
          value={command}
          onChange={(e) => setCommand(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder="Type a command"
          autoComplete="off"
          spellCheck={false}
          disabled={running}
        />
        <button className="btn btn-primary btn-sm" disabled={running || !command.trim()}>{running ? <Spinner /> : <Icon name="send" size={14} />} Run</button>
      </form>
    </div>
  );
}
