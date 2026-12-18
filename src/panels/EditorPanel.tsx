import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { basicSetup } from 'codemirror';
import { EditorView } from '@codemirror/view';
import { EditorState } from '@codemirror/state';
import { oneDark } from '@codemirror/theme-one-dark';
import { javascript } from '@codemirror/lang-javascript';
import { html } from '@codemirror/lang-html';
import { css } from '@codemirror/lang-css';
import { json } from '@codemirror/lang-json';
import { markdown } from '@codemirror/lang-markdown';
import { python } from '@codemirror/lang-python';
import { api } from '../api';
import type { FileEntry, Workspace } from '../types';
import { Icon } from '../components/Icon';
import { bytes, Spinner } from '../ui';
import { loadState, removeState, saveState } from '../persistence';

type Notify = (message: string, tone?: 'info' | 'good' | 'bad') => void;

function languageFor(path: string) {
  const ext = path.split('.').pop()?.toLowerCase();
  if (ext === 'js' || ext === 'mjs' || ext === 'cjs') return javascript();
  if (ext === 'jsx') return javascript({ jsx: true });
  if (ext === 'ts') return javascript({ typescript: true });
  if (ext === 'tsx') return javascript({ typescript: true, jsx: true });
  if (ext === 'html' || ext === 'htm') return html();
  if (ext === 'css') return css();
  if (ext === 'json') return json();
  if (ext === 'md' || ext === 'mdx') return markdown();
  if (ext === 'py') return python();
  return [];
}

function CodeEditor({ path, value, onChange }: { path: string; value: string; onChange: (v: string) => void }) {
  const host = useRef<HTMLDivElement | null>(null);
  const changeRef = useRef(onChange);
  changeRef.current = onChange;

  useEffect(() => {
    if (!host.current) return;
    const view = new EditorView({
      state: EditorState.create({
        doc: value,
        extensions: [
          basicSetup,
          oneDark,
          languageFor(path),
          EditorView.lineWrapping,
          EditorView.updateListener.of((update) => {
            if (update.docChanged) changeRef.current(update.state.doc.toString());
          }),
        ],
      }),
      parent: host.current,
    });
    return () => view.destroy();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path]);

  return <div className="code-editor" ref={host} />;
}

export function EditorPanel({ workspace, refreshKey, onChanged, notify }: {
  workspace: Workspace;
  refreshKey: number;
  onChanged: () => void;
  notify: Notify;
}) {
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [treeLoading, setTreeLoading] = useState(true);
  const [openPath, setOpenPath] = useState<string | null>(null);
  const [content, setContent] = useState('');
  const [original, setOriginal] = useState('');
  const [loadingFile, setLoadingFile] = useState(false);
  const [saving, setSaving] = useState(false);
  const [newFile, setNewFile] = useState('');
  const [showNew, setShowNew] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const saveRef = useRef<() => void>(() => {});

  const loadTree = useCallback(async () => {
    try {
      const data = await api.files(workspace.id, '.', 6);
      setEntries(data.entries);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not list files');
    } finally {
      setTreeLoading(false);
    }
  }, [workspace.id]);

  useEffect(() => { loadTree(); }, [loadTree, refreshKey]);

  const open = async (path: string) => {
    setLoadingFile(true);
    setError(null);
    try {
      const file = await api.readFile(workspace.id, path);
      const dirty = loadState<string | null>(`editor.dirty.${workspace.id}.${path}`, null);
      setOpenPath(path);
      setContent(dirty !== null ? dirty : file.content);
      setOriginal(file.content);
      setConfirmDelete(false);
      saveState(`editor.open.${workspace.id}`, path);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not open file');
    } finally {
      setLoadingFile(false);
    }
  };

  // Reopen the last file of this workspace after a reload or process death.
  const restoredWorkspace = useRef<string | null>(null);
  useEffect(() => {
    if (restoredWorkspace.current === workspace.id) return;
    restoredWorkspace.current = workspace.id;
    const savedPath = loadState<string | null>(`editor.open.${workspace.id}`, null);
    if (savedPath) open(savedPath);
    // open is intentionally not a dependency: it only depends on workspace.id at restore time.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspace.id]);

  // Keep unsaved edits durable without writing to the workspace.
  useEffect(() => {
    if (!openPath || content === original) return;
    const timer = window.setTimeout(() => {
      if (content.length <= 256_000) saveState(`editor.dirty.${workspace.id}.${openPath}`, content);
    }, 400);
    return () => window.clearTimeout(timer);
  }, [content, original, openPath, workspace.id]);

  const save = async () => {
    if (!openPath || saving) return;
    setSaving(true);
    try {
      await api.writeFile(workspace.id, openPath, content);
      removeState(`editor.dirty.${workspace.id}.${openPath}`);
      setOriginal(content);
      notify(`Saved ${openPath}`, 'good');
      onChanged();
      loadTree();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Save failed', 'bad');
    } finally {
      setSaving(false);
    }
  };
  saveRef.current = save;

  const create = async () => {
    const path = newFile.trim().replace(/^\/+/, '');
    if (!path) return;
    try {
      const starter = path.endsWith('.html') ? '<!doctype html>\n<html lang="en">\n<head>\n  <meta charset="utf-8" />\n  <meta name="viewport" content="width=device-width, initial-scale=1" />\n  <title>New page</title>\n</head>\n<body>\n  <h1>Hello</h1>\n</body>\n</html>\n' : path.endsWith('.css') ? '/* styles */\n' : path.endsWith('.js') ? '// code\n' : '';
      await api.writeFile(workspace.id, path, starter);
      setNewFile('');
      setShowNew(false);
      await loadTree();
      await open(path);
      notify(`Created ${path}`, 'good');
      onChanged();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not create file', 'bad');
    }
  };

  const remove = async () => {
    if (!openPath) return;
    try {
      await api.deleteFile(workspace.id, openPath);
      removeState(`editor.dirty.${workspace.id}.${openPath}`);
      removeState(`editor.open.${workspace.id}`);
      notify(`Deleted ${openPath}`, 'info');
      setOpenPath(null);
      setConfirmDelete(false);
      await loadTree();
      onChanged();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Delete failed', 'bad');
    }
  };

  const dirty = openPath !== null && content !== original;
  const sorted = useMemo(() => [...entries].sort((a, b) => {
    if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
    return a.path.localeCompare(b.path);
  }), [entries]);
  const lineCount = content ? content.split('\n').length : 0;

  return (
    <div className="editor-layout">
      <aside className="card file-tree">
        <div className="mini-head">
          <span>Explorer</span>
          <div className="row gap-4">
            <button className="icon-btn" title="New file" onClick={() => setShowNew((v) => !v)}><Icon name="plus" size={15} /></button>
            <button className="icon-btn" title="Refresh" onClick={loadTree}><Icon name="refresh" size={14} /></button>
          </div>
        </div>
        {showNew && (
          <div className="new-file">
            <input
              autoFocus
              value={newFile}
              placeholder="path/to/file.ts"
              onChange={(e) => setNewFile(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') create(); if (e.key === 'Escape') setShowNew(false); }}
            />
            <button className="btn btn-primary btn-sm" onClick={create}>Add</button>
          </div>
        )}
        {treeLoading && <div className="pad"><Spinner /></div>}
        {error && <div className="banner banner-bad compact">{error}</div>}
        <div className="tree-scroll">
          {sorted.map((entry) => {
            const depth = entry.path.split('/').length - 1;
            const name = entry.path.split('/').pop();
            return (
              <button
                key={entry.path}
                className={`tree-row ${entry.type} ${openPath === entry.path ? 'active' : ''}`}
                style={{ paddingLeft: `${10 + depth * 14}px` }}
                onClick={() => entry.type === 'file' && open(entry.path)}
                title={entry.path}
              >
                <Icon name={entry.type === 'dir' ? 'folder' : 'file'} size={14} />
                <span className="tree-name">{name}</span>
                {entry.type === 'file' && <span className="tree-size">{entry.size > 1024 ? bytes(entry.size) : ''}</span>}
              </button>
            );
          })}
          {!treeLoading && sorted.length === 0 && <div className="rail-empty pad">No files yet. Create one.</div>}
        </div>
      </aside>

      <section
        className="card editor-shell"
        onKeyDown={(e) => { if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') { e.preventDefault(); save(); } }}
      >
        <div className="editor-toolbar">
          <div className="breadcrumb">
            <Icon name="code" size={15} />
            <span className="mono">{openPath || 'No file open'}</span>
            {dirty && <span className="dirty-dot" title="Unsaved changes" />}
          </div>
          <div className="row gap-4">
            {confirmDelete ? (
              <>
                <button className="btn btn-danger btn-sm" onClick={remove}>Delete forever</button>
                <button className="btn btn-ghost btn-sm" onClick={() => setConfirmDelete(false)}>Cancel</button>
              </>
            ) : (
              <>
                <button className="icon-btn" title="Delete file" disabled={!openPath} onClick={() => setConfirmDelete(true)}><Icon name="trash" size={15} /></button>
                <button className="btn btn-primary btn-sm" disabled={!dirty || saving} onClick={save}>
                  {saving ? <Spinner /> : <Icon name="save" size={14} />} Save
                </button>
              </>
            )}
          </div>
        </div>
        <div className="editor-body">
          {!openPath && !loadingFile && (
            <div className="editor-placeholder">
              <div className="empty-icon"><Icon name="code" size={22} /></div>
              <h3>Open a file to edit</h3>
              <p>Changes are written to the real project folder on this device.</p>
            </div>
          )}
          {loadingFile && <div className="center-state"><Spinner label="Opening…" /></div>}
          {openPath && !loadingFile && (
            <CodeEditor key={openPath} path={openPath} value={content} onChange={setContent} />
          )}
        </div>
        <div className="editor-status">
          <span>{openPath ? openPath.split('.').pop()?.toUpperCase() : '—'}</span>
          <span>{lineCount} lines</span>
          <span>{bytes(new Blob([content]).size)}</span>
          <span className="mono">{dirty ? 'modified' : 'saved'}</span>
        </div>
      </section>
    </div>
  );
}
