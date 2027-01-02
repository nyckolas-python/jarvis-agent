import { createServer, type Socket } from 'node:net';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { BridgedTool } from '../codex/tool-bridge.js';

export interface ToolHandler {
  readonly tools: () => readonly BridgedTool[];
  call(name: string, args: unknown): Promise<{ text: string; isError: boolean }>;
}

/**
 * The engine's tools for agy, on a Unix socket mounted into the sandbox. Anything inside may
 * connect, so it offers only what this run may call without a card.
 */
export async function serveTools(
  socketPath: string,
  handler: ToolHandler,
): Promise<{ close(): Promise<void> }> {
  const sockets = new Set<Socket>();
  const listener = createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
    const server = new Server(
      { name: 'jarvis', version: '0.0.0' },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: handler.tools().map(({ name, description, inputSchema }) => ({
        name,
        description: description ?? name,
        inputSchema: inputSchema as { type: 'object' },
      })),
    }));
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      const { text, isError } = await handler.call(params.name, params.arguments ?? {});
      return { content: [{ type: 'text' as const, text }], isError };
    });
    void server.connect(new StdioServerTransport(socket, socket)).catch(() => socket.destroy());
  });
  await new Promise<void>((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(socketPath, resolve);
  });
  return {
    close: () =>
      new Promise((resolve) => {
        for (const socket of sockets) socket.destroy();
        listener.close(() => resolve());
      }),
  };
}
