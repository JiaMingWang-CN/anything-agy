#!/usr/bin/env node
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { AppError } from '@anything-agy/protocol';
import { HermesBridge } from './hermes-bridge.js';

const DEFAULT_PROTOCOL_VERSION = '2024-11-05';
const SERVER_INFO = {
  name: 'anything-agy-mcp',
  version: '0.1.0',
} as const;

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: unknown;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

/**
 * Creates a stateless JSON-RPC 2.0 request handler implementing the MCP server surface
 * (`initialize`, `ping`, `tools/list`, `tools/call`) backed by a `HermesBridge`.
 */
export function createMcpServerHandler(bridge: HermesBridge) {
  return async function handleMessage(raw: unknown): Promise<JsonRpcResponse | null> {
    if (!isPlainObject(raw)) {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request' },
      };
    }

    const req = raw as JsonRpcRequest;
    const hasId = req.id !== undefined && req.id !== null;
    const id = hasId ? (req.id as string | number) : null;
    const method = typeof req.method === 'string' ? req.method : '';

    // Notifications (no id) do not receive responses per JSON-RPC 2.0
    if (!hasId) {
      return null;
    }

    if (!method) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32600, message: 'Missing method' },
      };
    }

    if (method === 'initialize') {
      const params = isPlainObject(req.params) ? req.params : {};
      const protocolVersion =
        typeof params.protocolVersion === 'string' && params.protocolVersion.trim().length > 0
          ? params.protocolVersion.trim()
          : DEFAULT_PROTOCOL_VERSION;
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: {
            tools: {},
          },
          serverInfo: SERVER_INFO,
        },
      };
    }

    if (method === 'ping') {
      return {
        jsonrpc: '2.0',
        id,
        result: {},
      };
    }

    if (method === 'tools/list') {
      const tools = bridge.getToolDefinitions().map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.parameters,
      }));
      return {
        jsonrpc: '2.0',
        id,
        result: { tools },
      };
    }

    if (method === 'tools/call') {
      const params = isPlainObject(req.params) ? req.params : {};
      const name = typeof params.name === 'string' ? params.name.trim() : '';
      const toolArgs = isPlainObject(params.arguments) ? params.arguments : {};

      if (!name) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'Missing tool name' },
        };
      }

      try {
        const result = await bridge.invokeTool(name, toolArgs);
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
            isError: false,
          },
        };
      } catch (err) {
        const errorPayload =
          err instanceof AppError
            ? {
                error: {
                  code: err.code,
                  message: err.message,
                  ...(err.details !== undefined ? { details: err.details } : {}),
                },
              }
            : {
                error: {
                  code: 'INTERNAL_ERROR',
                  message: err instanceof Error ? err.message : String(err),
                },
              };

        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(errorPayload, null, 2) }],
            isError: true,
          },
        };
      }
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  };
}

export interface StartMcpStdioOptions {
  bridge: HermesBridge;
  input?: Readable;
  output?: Writable;
}

/**
 * Attaches an NDJSON stdio MCP server loop to the given input/output streams.
 */
export function startMcpStdioServer(opts: StartMcpStdioOptions): { close: () => void } {
  const input = opts.input ?? process.stdin;
  const output = opts.output ?? process.stdout;
  const handleMessage = createMcpServerHandler(opts.bridge);

  let buffer = '';
  let closed = false;

  const writeResponse = (res: JsonRpcResponse) => {
    if (closed || output.writableEnded) return;
    output.write(`${JSON.stringify(res)}\n`);
  };

  const processLine = async (rawLine: string) => {
    const line = rawLine.replace(/\r$/, '').trim();
    if (!line) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      writeResponse({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      });
      return;
    }

    const response = await handleMessage(parsed);
    if (response) {
      writeResponse(response);
    }
  };

  const onData = (chunk: Buffer | string) => {
    if (closed) return;
    buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      void processLine(line);
    }
  };

  const onEnd = () => {
    if (closed) return;
    if (buffer.trim().length > 0) {
      const remaining = buffer;
      buffer = '';
      void processLine(remaining);
    }
  };

  input.on('data', onData);
  input.on('end', onEnd);

  return {
    close: () => {
      if (closed) return;
      closed = true;
      input.off('data', onData);
      input.off('end', onEnd);
    },
  };
}

function parseCliOptions(argv: string[]): { baseUrl?: string; token?: string } {
  let baseUrl = process.env.ANYTHING_AGY_URL?.trim() || undefined;
  let token =
    process.env.ANYTHING_AGY_TOKEN?.trim() ||
    process.env.AGY_WORKBENCH_TOKEN?.trim() ||
    undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--url' && argv[i + 1]) {
      baseUrl = argv[i + 1];
      i += 1;
    } else if (arg === '--token' && argv[i + 1]) {
      token = argv[i + 1];
      i += 1;
    }
  }

  return {
    ...(baseUrl ? { baseUrl } : {}),
    ...(token ? { token } : {}),
  };
}

function isDirectEntry(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return path.resolve(entry) === path.resolve(fileURLToPath(import.meta.url));
}

if (isDirectEntry()) {
  const cli = parseCliOptions(process.argv.slice(2));
  const bridge = new HermesBridge(cli);
  startMcpStdioServer({ bridge });
}
