import { createInterface } from 'node:readline';

export type Message = Record<string, unknown>;

export const record = (value: unknown): Message =>
  typeof value === 'object' && value !== null ? (value as Message) : {};

export interface AcpHandlers {
  notification(method: string, params: Message): void;
  /** A request of the agent. A rejection is answered with a JSON-RPC error. */
  request(method: string, params: Message): Promise<unknown>;
}

/** The client end of the Agent Client Protocol: JSON-RPC 2.0, one message a line. */
export class AcpClient {
  private nextId = 1;
  private closed = false;
  private readonly waiting = new Map<
    unknown,
    { resolve(result: Message): void; reject(error: Error): void }
  >();

  constructor(
    private readonly input: NodeJS.WritableStream,
    output: NodeJS.ReadableStream,
    private readonly handlers: AcpHandlers,
  ) {
    createInterface({ input: output }).on('line', (line) => this.read(line));
  }

  call(method: string, params: unknown): Promise<Message> {
    if (this.closed) return Promise.reject(new Error('agy is gone'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      this.write({ id, method, params });
    });
  }

  close(): void {
    this.closed = true;
    for (const { reject } of this.waiting.values()) reject(new Error('agy is gone'));
    this.waiting.clear();
  }

  private write(message: Message): void {
    if (!this.closed) this.input.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  }

  private read(line: string): void {
    let message: Message;
    try {
      message = record(JSON.parse(line));
    } catch {
      return;
    }
    const { id, method } = message;
    if (typeof method !== 'string') {
      const pending = this.waiting.get(id);
      if (pending === undefined) return;
      this.waiting.delete(id);
      const error = message['error'];
      if (error === undefined) return pending.resolve(record(message['result']));
      const { message: said, data } = record(error);
      const more = data === undefined ? '' : ` ${JSON.stringify(data)}`;
      pending.reject(new Error(`${String(said)}${more}`));
    } else if (id === undefined) {
      this.handlers.notification(method, record(message['params']));
    } else {
      this.handlers.request(method, record(message['params'])).then(
        (result) => this.write({ id, result }),
        (error: Error) => this.write({ id, error: { code: -32601, message: error.message } }),
      );
    }
  }
}
