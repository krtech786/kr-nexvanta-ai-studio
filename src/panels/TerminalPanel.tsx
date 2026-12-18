import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../api';
import { createEventSource, type SseSource } from '../sse';
import type { Approval, TerminalChunk, TerminalJob, Workspace } from '../types';
import { Icon } from '../components/Icon';
import { Spinner } from '../ui';
import { loadState, saveState } from '../persistence';

type Notify = (message: string, tone?: 'info' | 'good' | 'bad') => void;

interface Line { id: number; kind: 'cmd' | 'out' | 'err' | 'meta' | 'approval' | 'stdin'; text: string }

const QUICK = ['git status --short', 'ls -la', 'git log --oneline -5'];
const MAX_LINES = 1500;
const introLine = (workspacePath: string): Line => ({
  id: 1,
  kind: 'meta',
  text: `KK Build shell · ${workspacePath}\nStreaming jobs with live output, stdin and cancellation. Commands run inside the workspace with a timeout and a destructive-command denylist.`,
});

export function TerminalPanel({ workspace, notify, onChanged }: { workspace: Workspace; notify: Notify; onChanged: () => void }) {
  const [lines, setLines] = useState<Line[]>(() => {
    const saved = loadState<Line[]>(`terminal.${workspace.id}`, []);
    return saved.length ? saved : [introLine(workspace.path)];
  });
  const [command, setCommand] = useState('');
  const [running, setRunning] = useState(false);
  const [job, setJob] = useState<TerminalJob | null>(null);
  const [history, setHistory] = useState<string[]>(() => loadState<string[]>(`terminal.history.${workspace.id}`, []));
  const [histIndex, setHistIndex] = useState(-1);
  const [pending, setPending] = useState<{ approval: Approval; command: string } | null>(null);
  const counter = useRef(2);
  const loadedFor = useRef(workspace.id);
  const lastSeq = useRef(0);
  const source = useRef<SseSource | null>(null);
  const openStreamRef = useRef<(jobId: string) => void>(() => {});
  const finished = useRef(true);
  const reconnectTimer = useRef<number | undefined>(undefined);
  const scroller = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight;
  }, [lines, running]);

  // Workspace switches reuse this component: reload its durable output and history.
  useEffect(() => {
    if (loadedFor.current === workspace.id) return;
    loadedFor.current = workspace.id;
    const saved = loadState<Line[]>(`terminal.${workspace.id}`, []);
    setLines(saved.length ? saved : [introLine(workspace.path)]);
    setHistory(loadState<string[]>(`terminal.history.${workspace.id}`, []));
    counter.current = Math.max(2, ...saved.map((line) => line.id + 1));
  }, [workspace.id, workspace.path]);

  // Persist a bounded copy: enough context after process death, never unbounded growth.
  useEffect(() => {
    const timer = window.setTimeout(() => {
      let total = lines.reduce((sum, line) => sum + line.text.length, 0);
      let bounded = lines;
      while (bounded.length > 200 || (bounded.length > 40 && total > 150_000)) {
        total -= bounded[0].text.length;
        bounded = bounded.slice(1);
      }
      saveState(`terminal.${workspace.id}`, bounded);
    }, 500);
    return () => window.clearTimeout(timer);
  }, [lines, workspace.id]);

  useEffect(() => {
    saveState(`terminal.history.${workspace.id}`, history.slice(0, 100));
  }, [history, workspace.id]);

  useEffect(() => () => {
    source.current?.close();
    window.clearTimeout(reconnectTimer.current);
  }, []);

  const push = useCallback((kind: Line['kind'], text: string) => {
    setLines((prev) => {
      const next = [...prev, { id: counter.current++, kind, text }];
      return next.length > MAX_LINES ? next.slice(next.length - MAX_LINES) : next;
    });
  }, []);

  // Merge consecutive stream chunks of the same kind so output is not split per read().
  const appendChunk = useCallback((kind: Line['kind'], text: string) => {
    if (!text) return;
    setLines((prev) => {
      const last = prev[prev.length - 1];
      if (last && last.kind === kind && last.text.length < 60_000) {
        const merged = [...prev];
        merged[merged.length - 1] = { ...last, text: last.text + text };
        return merged;
      }
      return [...prev, { id: counter.current++, kind, text }];
    });
  }, []);

  const openStream = useCallback((jobId: string) => {
    source.current?.close();
    const es = createEventSource(`/api/terminal/jobs/${jobId}/stream?after=${lastSeq.current}`);
    source.current = es;

    es.addEventListener('chunk', (event) => {
      const chunk = JSON.parse((event as MessageEvent).data) as TerminalChunk;
      lastSeq.current = Math.max(lastSeq.current, chunk.seq);
      appendChunk(chunk.stream === 'stderr' ? 'err' : 'out', chunk.text);
    });
    es.addEventListener('exit', (event) => {
      const info = JSON.parse((event as MessageEvent).data) as TerminalJob;
      finished.current = true;
      setJob(info);
      setRunning(false);
      push('meta', `[${info.status}] exit ${info.code ?? '?'} · ${info.duration_ms}ms${info.timed_out ? ' · timed out' : ''}${info.cancelled ? ' · cancelled' : ''}${info.truncated ? ' · output truncated' : ''}`);
      es.close();
      source.current = null;
      onChanged();
    });
    es.addEventListener('error', () => {
      // EventSource would silently reconnect from seq 0 and duplicate output. Reconnect
      // ourselves from the last received chunk, and never after the job has finished.
      es.close();
      if (finished.current) return;
      window.clearTimeout(reconnectTimer.current);
      reconnectTimer.current = window.setTimeout(() => openStreamRef.current(jobId), 1000);
    });
  }, [appendChunk, onChanged, push]);
  openStreamRef.current = openStream;

  const run = useCallback(async (raw: string, approvalId?: string) => {
    const cmd = raw.trim();
    if (!cmd || running) return;
    push('cmd', cmd);
    setRunning(true);
    setJob(null);
    finished.current = false;
    lastSeq.current = 0;
    try {
      const started = await api.terminalStart(workspace.id, cmd, approvalId);
      setJob(started);
      if (!approvalId) setHistory((h) => [cmd, ...h].slice(0, 100));
      setPending(null);
      openStream(started.id);
    } catch (err) {
      setRunning(false);
      finished.current = true;
      if (err instanceof ApiError && err.status === 428 && err.approval) {
        setPending({ approval: err.approval, command: cmd });
        push('approval', 'This command needs explicit approval before it can run.');
      } else {
        push('err', err instanceof Error ? err.message : 'Command failed');
      }
    }
  }, [openStream, push, running, workspace.id]);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    const value = command;
    setCommand('');
    setHistIndex(-1);
    if (running && job?.status === 'running') {
      if (!value) return;
      try {
        const result = await api.terminalInput(job.id, `${value}\n`);
        push('stdin', `stdin → ${result.written} bytes`);
      } catch (err) {
        push('err', err instanceof Error ? err.message : 'Could not write to stdin');
      }
      return;
    }
    await run(value);
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      const next = Math.min(history.length - 1, histIndex + 1);
      if (history[next] !== undefined) { setHistIndex(next); setCommand(history[next]); }
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      const next = histIndex - 1;
      if (next < 0) { setHistIndex(-1); setCommand(''); }
      else { setHistIndex(next); setCommand(history[next] || ''); }
    } else if (event.ctrlKey && event.key.toLowerCase() === 'l') {
      event.preventDefault();
      setLines([]);
    }
  };

  const cancel = async () => {
    if (!job) return;
    try {
      await api.terminalCancel(job.id);
      push('meta', 'Cancellation requested…');
    } catch (err) {
      push('err', err instanceof Error ? err.message : 'Cancel failed');
    }
  };

  const decide = async (approve: boolean) => {
    if (!pending) return;
    try {
      await api.decide(pending.approval.id, approve, approve ? 'approved from terminal' : 'denied from terminal');
      if (approve) await run(pending.command, pending.approval.id);
      else { setPending(null); push('meta', 'Command denied.'); notify('Command denied', 'info'); }
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Approval failed', 'bad');
    }
  };

  return (
    <div className="card terminal-card">
      <div className="terminal-head">
        <div className="terminal-lights"><span /><span /><span /></div>
        <div className="terminal-title">
          <Icon name="terminal" size={14} /> workspace shell
          {running && <span className="term-live"><span className="spinner" /> {job?.status === 'running' ? 'streaming' : 'starting'}</span>}
        </div>
        {running
          ? <button className="btn btn-ghost btn-xs" onClick={cancel}><Icon name="stop" size={12} /> Cancel</button>
          : <button className="icon-btn" title="Clear" onClick={() => setLines([])}><Icon name="trash" size={14} /></button>}
      </div>
      <div className="terminal-output" ref={scroller}>
        {lines.map((line) => (
          <div key={line.id} className={`term-line term-${line.kind}`}>
            {line.kind === 'cmd' && <span className="term-prompt">$</span>}
            {line.kind === 'stdin' && <span className="term-prompt">›</span>}
            <pre>{line.text}</pre>
          </div>
        ))}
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
        {QUICK.map((cmd) => <button key={cmd} className="chip" onClick={() => run(cmd)} disabled={running}>{cmd}</button>)}
      </div>
      <form className="terminal-input" onSubmit={submit}>
        <span className="term-prompt">{running ? '›' : '$'}</span>
        <input
          value={command}
          onChange={(event) => setCommand(event.target.value)}
          onKeyDown={onKeyDown}
          placeholder={running ? 'Send a line to the running process' : 'Type a command'}
          autoComplete="off"
          spellCheck={false}
        />
        <button className="btn btn-primary btn-sm" disabled={!command.trim()}>
          {running ? <><Icon name="send" size={14} /> Send</> : <><Icon name="play" size={14} /> Run</>}
        </button>
      </form>
    </div>
  );
}
