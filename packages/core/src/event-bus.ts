import type { GlobalSseEvent, NormalizedSessionEvent } from '@anything-agy/protocol';

/**
 * In-process event bus distributing normalized session events and global workbench events.
 * Isolates subscriber exceptions so a failing listener never disrupts other listeners or the engine.
 */
export class WorkbenchEventBus {
  private readonly allListeners = new Set<(ev: GlobalSseEvent) => void>();
  private readonly sessionListeners = new Map<
    string,
    Set<(ev: NormalizedSessionEvent) => void>
  >();

  publish(ev: GlobalSseEvent): void {
    for (const listener of [...this.allListeners]) {
      try {
        listener(ev);
      } catch {
        // Isolate subscriber error from publisher and sibling subscribers
      }
    }

    if (ev.type === 'session_event') {
      const listeners = this.sessionListeners.get(ev.event.sessionId);
      if (listeners) {
        for (const listener of [...listeners]) {
          try {
            listener(ev.event);
          } catch {
            // Isolate subscriber error from publisher and sibling subscribers
          }
        }
      }
    }
  }

  subscribeAll(listener: (ev: GlobalSseEvent) => void): () => void {
    this.allListeners.add(listener);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.allListeners.delete(listener);
    };
  }

  subscribeSession(
    sessionId: string,
    listener: (ev: NormalizedSessionEvent) => void,
  ): () => void {
    let listeners = this.sessionListeners.get(sessionId);
    if (!listeners) {
      listeners = new Set();
      this.sessionListeners.set(sessionId, listeners);
    }
    listeners.add(listener);

    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const current = this.sessionListeners.get(sessionId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.sessionListeners.delete(sessionId);
      }
    };
  }
}
