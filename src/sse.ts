/**
 * Fetch-based Server-Sent Events client.
 *
 * Native EventSource cannot send an Authorization header. The Android WebView injects a bearer
 * header into fetch(), so using fetch for streams keeps non-loopback authenticated sessions
 * working without ever placing the token in a URL or query string.
 */

export interface SseEvent extends MessageEvent {
  data: string;
}

export interface SseSource {
  url: string;
  readyState: number;
  onmessage: ((event: SseEvent) => void) | null;
  onerror: ((event: Event) => void) | null;
  addEventListener(type: string, listener: (event: SseEvent) => void): void;
  removeEventListener(type: string, listener: (event: SseEvent) => void): void;
  close(): void;
}

export function createEventSource(url: string, { retry = 1000 }: { retry?: number } = {}): SseSource {
  const listeners = new Map<string, Set<(event: SseEvent) => void>>();
  let closed = false;
  let controller: AbortController | null = null;
  let retryTimer: number | null = null;

  const source: SseSource = {
    url,
    readyState: 0,
    onmessage: null,
    onerror: null,
    addEventListener(type, listener) {
      const bucket = listeners.get(type) || new Set();
      bucket.add(listener);
      listeners.set(type, bucket);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
    close() {
      closed = true;
      source.readyState = 2;
      if (retryTimer !== null) {
        window.clearTimeout(retryTimer);
        retryTimer = null;
      }
      controller?.abort();
      controller = null;
    },
  };

  function dispatch(type: string, data: string, lastEventId: string): void {
    const event = new MessageEvent(type, {
      data,
      lastEventId,
      origin: window.location.origin,
    }) as SseEvent;
    listeners.get(type)?.forEach((listener) => listener(event));
    if (type === 'message') source.onmessage?.(event);
  }

  function parseBlock(block: string): void {
    let type = 'message';
    let data = '';
    let lastEventId = '';
    for (const line of block.split(/\r?\n/)) {
      if (!line || line.startsWith(':')) continue;
      const colon = line.indexOf(':');
      const field = colon === -1 ? line : line.slice(0, colon);
      const rawValue = colon === -1 ? '' : line.slice(colon + 1);
      const value = rawValue.startsWith(' ') ? rawValue.slice(1) : rawValue;
      if (field === 'event') type = value;
      else if (field === 'data') data += (data ? '\n' : '') + value;
      else if (field === 'id') lastEventId = value;
    }
    if (!data && type === 'message') return;
    dispatch(type, data, lastEventId);
  }

  function fail(error: unknown): void {
    if (closed) return;
    source.readyState = 0;
    const event = new Event('error');
    listeners.get('error')?.forEach((listener) => listener(event as unknown as SseEvent));
    source.onerror?.(event);
    // MessageEvent is not needed for transport errors; log nothing that could contain secrets.
    void error;
    retryTimer = window.setTimeout(() => { retryTimer = null; void connect(); }, retry);
  }

  async function connect(): Promise<void> {
    if (closed) return;
    controller = new AbortController();
    const active = controller;
    try {
      const response = await fetch(source.url, {
        headers: { Accept: 'text/event-stream', 'Cache-Control': 'no-cache' },
        cache: 'no-store',
        signal: active.signal,
      });
      if (!response.ok || !response.body) throw new Error(`SSE stream failed: ${response.status}`);
      source.readyState = 1;
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      while (!closed && !active.signal.aborted) {
        const { done, value } = await reader.read();
        if (done) throw new Error('SSE stream closed');
        buffer += decoder.decode(value, { stream: true });
        const blocks = buffer.split(/\r?\n\r?\n/);
        buffer = blocks.pop() || '';
        for (const block of blocks) parseBlock(block);
      }
    } catch (error) {
      if (active.signal.aborted || closed) return;
      fail(error);
    }
  }

  void connect();
  return source;
}
