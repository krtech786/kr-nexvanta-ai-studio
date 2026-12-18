import React, { useMemo, useState } from 'react';
import type { Provider } from '../types';
import { Icon } from './Icon';

/**
 * Capability-aware model selector.
 *
 * Groups configured provider rows by provider family (OpenRouter, Groq, Ollama/local,
 * Offline Demo, other), shows accurate Free / Local / Paid status, tool capability,
 * context limits, health and remaining quota, and lets the user manually pick the
 * provider+model used for the next run (or Auto for smart routing).
 */
export function ModelSelector({ providers, value, onChange }: {
  providers: Provider[];
  value: string | null;
  onChange: (providerId: string | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const groups = useMemo(() => groupProviders(providers), [providers]);
  const selected = providers.find((p) => p.id === value) || null;
  const label = selected
    ? `${familyOf(selected)} · ${selected.model}`
    : 'Auto (smart routing)';

  return (
    <div className="model-selector">
      <button type="button" className="model-selector-trigger" aria-haspopup="listbox" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <Icon name="cpu" size={13} />
        <span className="model-selector-current">{label}</span>
        {selected && <span className={`model-badge ${selected.paid ? 'badge-paid' : selected.kind === 'ollama' || selected.kind === 'offline' ? 'badge-local' : 'badge-free'}`}>{selected.paid ? 'Paid' : selected.kind === 'offline' ? 'Demo' : selected.kind === 'ollama' ? 'Local' : 'Free'}</span>}
        <Icon name="chevron" size={12} />
      </button>
      {open && (
        <div className="model-selector-menu" role="listbox" aria-label="Model selection">
          <button type="button" role="option" aria-selected={value === null} className={`model-option ${value === null ? 'active' : ''}`} onClick={() => { onChange(null); setOpen(false); }}>
            <span className="model-option-name">Auto (smart routing)</span>
            <span className="model-option-meta">Eligible free models by capability, health and quota</span>
          </button>
          {groups.map((group) => (
            <div className="model-group" key={group.family}>
              <div className="model-group-head">{group.family}<span>{group.providers.length}</span></div>
              {group.providers.map((p) => (
                <ModelOption key={p.id} provider={p} active={p.id === value} onSelect={() => { onChange(p.id); setOpen(false); }} />
              ))}
            </div>
          ))}
          {providers.length === 0 && <div className="model-option-meta pad">No providers configured yet.</div>}
        </div>
      )}
    </div>
  );
}

function ModelOption({ provider, active, onSelect }: { provider: Provider; active: boolean; onSelect: () => void }) {
  const caps = provider.capabilities;
  const remaining = provider.daily_requests > 0 ? Math.max(0, provider.daily_requests - provider.usage.requests) : null;
  const cooling = provider.health?.cooldown_until && Date.parse(provider.health.cooldown_until) > Date.now();
  return (
    <button type="button" role="option" aria-selected={active} className={`model-option ${active ? 'active' : ''}`} onClick={onSelect}>
      <span className="model-option-row">
        <span className="model-option-name">{provider.name}</span>
        <span className={`model-badge ${provider.paid ? 'badge-paid' : provider.kind === 'ollama' || provider.kind === 'offline' ? 'badge-local' : 'badge-free'}`}>
          {provider.paid ? 'Paid' : provider.kind === 'offline' ? 'Demo' : provider.kind === 'ollama' ? 'Local' : 'Free'}
        </span>
      </span>
      <span className="model-option-meta mono">{provider.model}</span>
      <span className="model-option-row model-option-chips">
        {caps?.tools === true && <span className="tiny-chip ok">tools</span>}
        {caps?.tools === false && <span className="tiny-chip bad">no tools</span>}
        {caps?.contextLimit ? <span className="tiny-chip">ctx {Math.round(caps.contextLimit / 1000)}k</span> : null}
        {provider.daily_requests > 0 ? <span className="tiny-chip">quota {remaining}/{provider.daily_requests}</span> : <span className="tiny-chip">quota unlimited</span>}
        {provider.health?.status && <span className={`tiny-chip ${provider.health.status === 'ok' ? 'ok' : 'bad'}`}>{cooling ? 'cooldown' : provider.health.status}</span>}
        {!provider.enabled && <span className="tiny-chip bad">disabled</span>}
        {!provider.has_key && provider.kind === 'openai' && <span className="tiny-chip bad">no key</span>}
      </span>
    </button>
  );
}

function familyOf(p: Provider): string {
  if (p.kind === 'offline') return 'Offline Demo';
  if (p.kind === 'ollama') return 'Ollama (Local)';
  try {
    const host = new URL(p.base_url).hostname;
    if (host.includes('openrouter.ai')) return 'OpenRouter';
    if (host.includes('groq.com')) return 'Groq';
    if (host === '127.0.0.1' || host === 'localhost') return 'Local server';
    return host;
  } catch {
    return p.kind;
  }
}

function groupProviders(providers: Provider[]): { family: string; providers: Provider[] }[] {
  const map = new Map<string, Provider[]>();
  for (const p of providers) {
    const family = familyOf(p);
    if (!map.has(family)) map.set(family, []);
    map.get(family)!.push(p);
  }
  return [...map.entries()]
    .map(([family, list]) => ({ family, providers: [...list].sort((a, b) => a.priority - b.priority) }))
    .sort((a, b) => a.family.localeCompare(b.family));
}
