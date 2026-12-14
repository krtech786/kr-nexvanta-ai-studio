import React, { useEffect, useState } from 'react';
import type { Workspace } from '../types';
import { Icon } from '../components/Icon';

const WIDTHS = [
  { id: 'mobile', label: '390px', width: 390 },
  { id: 'tablet', label: '768px', width: 768 },
  { id: 'desktop', label: 'Full', width: 0 },
];

export function PreviewPanel({ workspace, previewNonce }: { workspace: Workspace; previewNonce: number }) {
  const [width, setWidth] = useState(0);
  const [nonce, setNonce] = useState(0);
  const [auto, setAuto] = useState(true);
  const [full, setFull] = useState(false);
  const url = `/preview/${workspace.id}/`;
  const entry = String(workspace.settings?.preview_entry || 'index.html');

  useEffect(() => { if (auto) setNonce((n) => n + 1); }, [previewNonce, auto]);

  return (
    <div className={`preview-panel ${full ? 'fullscreen' : ''}`}>
      <div className="preview-toolbar card">
        <div className="preview-url">
          <span className="live-dot on" />
          <code>{url}</code>
          <span className="hint">entry: {entry}</span>
        </div>
        <div className="row gap-6">
          <div className="segmented">
            {WIDTHS.map((w) => (
              <button key={w.id} className={width === w.width ? 'active' : ''} onClick={() => setWidth(w.width)}>{w.label}</button>
            ))}
          </div>
          <label className="check">
            <input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} /> Auto reload
          </label>
          <button className="icon-btn" title="Reload" onClick={() => setNonce((n) => n + 1)}><Icon name="refresh" size={15} /></button>
          <button className="icon-btn" title={full ? 'Exit full screen' : 'Full screen'} onClick={() => setFull((v) => !v)}><Icon name="eye" size={15} /></button>
        </div>
      </div>
      <div className="preview-stage">
        <div className="preview-frame" style={width ? { width: `${width}px` } : undefined}>
          <iframe
            key={`${nonce}-${previewNonce}`}
            src={url}
            title="Live preview"
            sandbox="allow-scripts allow-forms allow-modals allow-popups allow-downloads"
          />
        </div>
      </div>
      <div className="preview-foot">
        <span><Icon name="shield" size={13} /> Preview is sandboxed and served read-only from the workspace.</span>
        <span className="mono">reload #{nonce + previewNonce + 1}</span>
      </div>
    </div>
  );
}
