/**
 * Bridge exposed by the native Android shell (android/): Keystore status and background
 * execution controls. In the plain browser every call is a no-op.
 */
export interface NexvantaNativeBridge {
  retry(): void;
  keystoreStatus(): string;
  hasToken(): boolean;
  watchSession(workspaceId: string, sessionId: string): void;
  stopWatching(): void;
  watchedSession(): string;
  setActiveWorkspace(workspaceId: string): void;
}

declare global {
  interface Window {
    NexvantaApp?: NexvantaNativeBridge;
  }
}

export interface KeystoreStatus {
  available: boolean;
  hardwareBacked: boolean;
  error?: string;
}

export const native = {
  available(): boolean {
    return typeof window !== 'undefined' && Boolean(window.NexvantaApp);
  },
  watchSession(workspaceId: string, sessionId: string) {
    window.NexvantaApp?.watchSession(workspaceId, sessionId);
  },
  stopWatching() {
    window.NexvantaApp?.stopWatching();
  },
  watchedSession(): string {
    return window.NexvantaApp?.watchedSession?.() || '';
  },
  setActiveWorkspace(workspaceId: string) {
    window.NexvantaApp?.setActiveWorkspace(workspaceId);
  },
  keystoreStatus(): KeystoreStatus | null {
    try {
      return JSON.parse(window.NexvantaApp?.keystoreStatus() || 'null');
    } catch {
      return null;
    }
  },
};
