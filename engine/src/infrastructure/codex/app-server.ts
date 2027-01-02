import { createInterface } from 'node:readline';

export type Message = Record<string, unknown>;

export const record = (value: unknown): Message =>
  typeof value === 'object' && value !== null ? (value as Message) : {};

export interface AppServerHandlers {
  notification(method: string, params: Message): void;
  /** A request of the server. A rejection is answered with a JSON-RPC error. */
  request(method: string, params: Message): Promise<unknown>;
}

/** The line protocol of `codex app-server`: JSON-RPC without the version field. */
export class AppServer {
  private nextId = 1;
  private closed = false;
  private readonly waiting = new Map<
    number,
    { resolve(result: Message): void; reject(error: Error): void }
  >();

  constructor(
    private readonly input: NodeJS.WritableStream,
    output: NodeJS.ReadableStream,
    private readonly handlers: AppServerHandlers,
  ) {
    createInterface({ input: output }).on('line', (line) => this.read(line));
  }

  call(method: string, params: unknown): Promise<Message> {
    if (this.closed) return Promise.reject(new Error('codex is gone'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      this.write({ id, method, params });
    });
  }

  notify(method: string): void {
    this.write({ method });
  }

  close(): void {
    this.closed = true;
    for (const { reject } of this.waiting.values()) reject(new Error('codex is gone'));
    this.waiting.clear();
  }

  private write(message: Message): void {
    if (!this.closed) this.input.write(`${JSON.stringify(message)}\n`);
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
      const pending = this.waiting.get(id as number);
      if (pending === undefined) return;
      this.waiting.delete(id as number);
      if (message['error'] === undefined) pending.resolve(record(message['result']));
      else pending.reject(new Error(String(record(message['error'])['message'])));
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
