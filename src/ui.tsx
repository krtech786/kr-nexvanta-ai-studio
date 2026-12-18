import React from 'react';
import { Icon } from './components/Icon';

export function StatusPill({ status }: { status: string }) {
  const tone = statusTone(status);
  return <span className={`pill pill-${tone}`}><span className="dot" />{status.replace(/_/g, ' ')}</span>;
}

export function statusTone(status: string) {
  if (['completed', 'ok', 'approved', 'active', 'verified', 'connected'].includes(status)) return 'good';
  if (['failed', 'error', 'denied', 'cancelled', 'blocked'].includes(status)) return 'bad';
  if (['running', 'planning', 'pending', 'interrupted', 'paused', 'recovering'].includes(status)) return 'warn';
  if (['awaiting_approval'].includes(status)) return 'accent';
  return 'mute';
}

export function EmptyState({ icon = 'spark', title, children }: { icon?: React.ComponentProps<typeof Icon>['name']; title: string; children?: React.ReactNode }) {
  return (
    <div className="empty">
      <div className="empty-icon"><Icon name={icon} size={22} /></div>
      <h3>{title}</h3>
      {children && <div className="empty-body">{children}</div>}
    </div>
  );
}

export function Spinner({ label }: { label?: string }) {
  return <span className="spinner-wrap"><span className="spinner" />{label && <span>{label}</span>}</span>;
}

export function SectionTitle({ icon, title, hint, actions }: { icon?: React.ComponentProps<typeof Icon>['name']; title: string; hint?: string; actions?: React.ReactNode }) {
  return (
    <div className="section-title">
      <div className="section-title-main">
        {icon && <Icon name={icon} size={17} />}
        <h2>{title}</h2>
        {hint && <span className="hint">{hint}</span>}
      </div>
      {actions && <div className="section-actions">{actions}</div>}
    </div>
  );
}

function escapeHtml(text: string) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function inline(text: string) {
  const html = escapeHtml(text)
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\[([^\]]+)\]\((https?:[^)]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>');
  return { __html: html };
}

export function Markdown({ text }: { text: string }) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const out: React.ReactNode[] = [];
  let code: string[] | null = null;
  let list: string[] | null = null;
  let table: string[] | null = null;

  const flushList = () => {
    if (list) out.push(<ul key={`ul-${out.length}`}>{list.map((item, i) => <li key={i} dangerouslySetInnerHTML={inline(item)} />)}</ul>);
    list = null;
  };
  const flushTable = () => {
    if (table) {
      const rows = table.filter((r) => !/^\|?\s*-{2,}/.test(r)).map((r) => r.split('|').map((c) => c.trim()).filter((c, i, a) => !(i === 0 && c === '') && !(i === a.length - 1 && c === '')));
      if (rows.length) {
        const [head, ...body] = rows;
        out.push(
          <div className="md-table-wrap" key={`t-${out.length}`}>
            <table>
              <thead><tr>{head.map((c, i) => <th key={i} dangerouslySetInnerHTML={inline(c)} />)}</tr></thead>
              <tbody>{body.map((r, ri) => <tr key={ri}>{r.map((c, ci) => <td key={ci} dangerouslySetInnerHTML={inline(c)} />)}</tr>)}</tbody>
            </table>
          </div>,
        );
      }
      table = null;
    }
  };

  for (const line of lines) {
    if (line.trim().startsWith('```')) {
      if (code) { out.push(<pre className="md-code" key={`c-${out.length}`}>{code.join('\n')}</pre>); code = null; }
      else { flushList(); flushTable(); code = []; }
      continue;
    }
    if (code) { code.push(line); continue; }
    if (/^\|/.test(line.trim())) { flushList(); (table ||= []).push(line); continue; }
    flushTable();
    if (/^#{1,3}\s/.test(line)) {
      flushList();
      const level = line.match(/^#+/)?.[0].length || 1;
      const content = line.replace(/^#+\s*/, '');
      if (level === 1) out.push(<h1 key={out.length} dangerouslySetInnerHTML={inline(content)} />);
      else if (level === 2) out.push(<h2 key={out.length} dangerouslySetInnerHTML={inline(content)} />);
      else out.push(<h3 key={out.length} dangerouslySetInnerHTML={inline(content)} />);
      continue;
    }
    if (/^\s*[-*]\s+/.test(line)) { (list ||= []).push(line.replace(/^\s*[-*]\s+/, '')); continue; }
    flushList();
    if (/^\s*\d+\.\s+/.test(line)) { out.push(<p className="md-num" key={out.length} dangerouslySetInnerHTML={inline(line)} />); continue; }
    if (/^---+$/.test(line.trim())) { out.push(<hr key={out.length} />); continue; }
    if (!line.trim()) { out.push(<div className="md-gap" key={out.length} />); continue; }
    out.push(<p key={out.length} dangerouslySetInnerHTML={inline(line)} />);
  }
  flushList();
  flushTable();
  if (code) out.push(<pre className="md-code" key={`c-${out.length}`}>{code.join('\n')}</pre>);
  return <div className="markdown">{out}</div>;
}

export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* fall through to the legacy path */ }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.top = '0';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

export function bytes(n: number) {
  if (!Number.isFinite(n)) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function timeAgo(iso: string) {
  const delta = Date.now() - Date.parse(iso);
  if (!Number.isFinite(delta)) return '';
  if (delta < 60_000) return 'just now';
  if (delta < 3_600_000) return `${Math.floor(delta / 60_000)}m ago`;
  if (delta < 86_400_000) return `${Math.floor(delta / 3_600_000)}h ago`;
  return `${Math.floor(delta / 86_400_000)}d ago`;
}
