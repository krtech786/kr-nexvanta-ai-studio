import { useEffect, useState, type Dispatch, type SetStateAction } from 'react';

/**
 * Durable UI session state.
 *
 * Critical state (workspace, tab, drafts, unsaved editor buffers, selected run) lives in
 * localStorage so it survives WebView reloads, Activity recreation and process death. Transient
 * state (scroll positions) uses sessionStorage. Nothing here is sent anywhere.
 */
const PREFIX = 'kk.';

interface Envelope<T> { v: T; at: number }

export function loadState<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(PREFIX + key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Envelope<T>;
    return parsed && typeof parsed === 'object' && 'v' in parsed ? parsed.v : fallback;
  } catch {
    return fallback;
  }
}

export function saveState<T>(key: string, value: T): boolean {
  try {
    localStorage.setItem(PREFIX + key, JSON.stringify({ v: value, at: Date.now() } satisfies Envelope<T>));
    return true;
  } catch {
    return false;
  }
}

export function removeState(key: string): void {
  try { localStorage.removeItem(PREFIX + key); } catch { /* storage unavailable */ }
}

export function hasState(key: string): boolean {
  try { return localStorage.getItem(PREFIX + key) !== null; } catch { return false; }
}

export function hasDirtyEditorBuffers(): boolean {
  try {
    for (let i = 0; i < localStorage.length; i += 1) {
      if (localStorage.key(i)?.startsWith(`${PREFIX}editor.dirty.`)) return true;
    }
    return false;
  } catch { return false; }
}

export function loadTransient(key: string, fallback = ''): string {
  try { return sessionStorage.getItem(PREFIX + key) ?? fallback; } catch { return fallback; }
}

export function saveTransient(key: string, value: string): void {
  try { sessionStorage.setItem(PREFIX + key, value); } catch { /* storage unavailable */ }
}

export function usePersistentState<T>(key: string, initial: T | (() => T)): [T, Dispatch<SetStateAction<T>>] {
  const [value, setValue] = useState<T>(() => loadState<T>(key, typeof initial === 'function' ? (initial as () => T)() : initial));
  useEffect(() => { saveState(key, value); }, [key, value]);
  return [value, setValue];
}
