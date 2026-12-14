import { EventEmitter } from 'node:events';

const bus = new EventEmitter();
bus.setMaxListeners(200);

export function emitWorkspaceEvent(workspaceId, type, data = {}) {
  const event = { type, workspaceId, at: new Date().toISOString(), data };
  bus.emit('event', event);
  bus.emit(`workspace:${workspaceId}`, event);
  return event;
}

export function subscribeWorkspace(workspaceId, handler) {
  const channel = `workspace:${workspaceId}`;
  bus.on(channel, handler);
  return () => bus.off(channel, handler);
}

export function subscribeAll(handler) {
  bus.on('event', handler);
  return () => bus.off('event', handler);
}
