import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

export interface ToolServer {
  readonly command: string;
  readonly args: readonly string[];
  /** Holds the run token: the server runs on the host, never in the sandbox. */
  readonly env: Readonly<Record<string, string>>;
}

export interface BridgedTool {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema: unknown;
}

export interface ToolBridge {
  list(): Promise<readonly BridgedTool[]>;
  call(name: string, args: unknown): Promise<{ text: string; isError: boolean }>;
  close(): Promise<void>;
}

/** A permission card waits for the owner, far longer than the client's default minute. */
const CALL_TIMEOUT_MS = 24 * 60 * 60_000;

export async function connectToolServer(server: ToolServer): Promise<ToolBridge> {
  const client = new Client({ name: 'jarvis-engine', version: '0.0.0' });
  await client.connect(
    new StdioClientTransport({
      command: server.command,
      args: [...server.args],
      env: { PATH: '/usr/local/bin:/usr/bin:/bin', ...server.env },
    }),
  );
  return {
    list: async () => (await client.listTools()).tools,
    call: async (name, args) => {
      const result = await client.callTool(
        { name, arguments: args as Record<string, unknown> },
        undefined,
        { timeout: CALL_TIMEOUT_MS },
      );
      const content = result.content as { type: string; text?: string }[];
      return {
        text: content.map((part) => part.text ?? '').join('\n'),
        isError: result.isError === true,
      };
    },
    close: () => client.close(),
  };
}
