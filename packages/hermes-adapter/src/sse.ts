export interface SseFrame {
  id?: string;
  event: string;
  data: string;
}

/**
 * Parses a Server-Sent Events (text/event-stream) ReadableStream into frames.
 * Handles chunk boundaries, CRLF/LF line endings, multi-line `data:` blocks, and `: comment` heartbeats.
 */
export async function* parseSseStream(
  stream: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<SseFrame> {
  const reader = stream.getReader();
  const decoder = new TextDecoder('utf-8');

  let buffer = '';
  let eventName = 'message';
  let eventId: string | undefined;
  let dataLines: string[] = [];

  const flushFrame = (): SseFrame | null => {
    if (dataLines.length === 0) {
      eventName = 'message';
      eventId = undefined;
      return null;
    }
    const frame: SseFrame = {
      ...(eventId !== undefined ? { id: eventId } : {}),
      event: eventName || 'message',
      data: dataLines.join('\n'),
    };
    eventName = 'message';
    eventId = undefined;
    dataLines = [];
    return frame;
  };

  const onAbort = () => {
    void reader.cancel().catch(() => undefined);
  };

  if (signal) {
    if (signal.aborted) {
      await reader.cancel().catch(() => undefined);
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }

  try {
    while (true) {
      let readResult: ReadableStreamReadResult<Uint8Array>;
      try {
        readResult = await reader.read();
      } catch (err) {
        if (signal?.aborted) {
          break;
        }
        throw err;
      }
      const { value, done } = readResult;
      if (done) {
        break;
      }

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';

      for (const line of lines) {
        if (line === '') {
          const frame = flushFrame();
          if (frame) {
            yield frame;
          }
          continue;
        }

        if (line.startsWith(':')) {
          continue;
        }

        const colonIdx = line.indexOf(':');
        const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
        let fieldValue = colonIdx === -1 ? '' : line.slice(colonIdx + 1);
        if (fieldValue.startsWith(' ')) {
          fieldValue = fieldValue.slice(1);
        }

        if (field === 'event') {
          eventName = fieldValue;
        } else if (field === 'id') {
          if (!fieldValue.includes('\0')) {
            eventId = fieldValue;
          }
        } else if (field === 'data') {
          dataLines.push(fieldValue);
        }
      }
    }

    buffer += decoder.decode();
    if (buffer.length > 0 && !buffer.startsWith(':')) {
      const colonIdx = buffer.indexOf(':');
      const field = colonIdx === -1 ? buffer : buffer.slice(0, colonIdx);
      let fieldValue = colonIdx === -1 ? '' : buffer.slice(colonIdx + 1);
      if (fieldValue.startsWith(' ')) {
        fieldValue = fieldValue.slice(1);
      }
      if (field === 'data') {
        dataLines.push(fieldValue);
      }
    }

    const trailing = flushFrame();
    if (trailing) {
      yield trailing;
    }
  } finally {
    if (signal) {
      signal.removeEventListener('abort', onAbort);
    }
    try {
      await reader.cancel().catch(() => undefined);
    } finally {
      reader.releaseLock();
    }
  }
}
