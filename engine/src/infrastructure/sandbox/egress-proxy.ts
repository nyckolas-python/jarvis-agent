import { lookup } from 'node:dns/promises';
import { createServer } from 'node:http';
import { BlockList, connect, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';

const privateV4 = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  privateV4.addSubnet(net, prefix, 'ipv4');
}
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
const specialV6 = new BlockList();
specialV6.addSubnet('2001:db8::', 32, 'ipv6');
// 6to4 carries an IPv4 address, possibly a private one.
specialV6.addSubnet('2002::', 16, 'ipv6');

export interface Address {
  readonly address: string;
  readonly family: number;
}

export function isPublicAddress({ address, family }: Address): boolean {
  if (family === 4) return !privateV4.check(address, 'ipv4');
  return globalV6.check(address, 'ipv6') && !specialV6.check(address, 'ipv6');
}

export interface ProxyOptions {
  readonly socketPath: string;
  readonly allowHosts: readonly string[];
  readonly onRefused: (target: string, reason: string) => void;
  readonly resolve?: (host: string) => Promise<readonly Address[]>;
  readonly dial?: (address: string, port: number) => Socket;
  /** How long a client may stay idle after its upstream closed. */
  readonly drainTimeoutMs?: number;
}

export interface EgressProxy {
  close(): Promise<void>;
}

/**
 * HTTP `CONNECT` on a Unix socket: port 443 of an allowed host, nothing else. It resolves the name
 * itself and dials the address it checked, so a DNS answer cannot point the tunnel inward.
 */
export async function startEgressProxy(options: ProxyOptions): Promise<EgressProxy> {
  const resolve = options.resolve ?? ((host) => lookup(host, { all: true }));
  const dial = options.dial ?? ((address, port) => connect({ host: address, port }));
  const drainTimeoutMs = options.drainTimeoutMs ?? 60_000;
  const allowed = new Set(options.allowHosts.map((host) => host.toLowerCase()));
  const open = new Set<Duplex>();
  const track = (socket: Duplex) => {
    open.add(socket);
    socket.on('close', () => open.delete(socket));
    socket.on('error', () => socket.destroy());
  };

  const refuse = (client: Duplex, target: string, status: string, reason: string) => {
    options.onRefused(target, reason);
    client.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  };

  const tunnel = async (target: string, client: Duplex, head: Buffer) => {
    const match = /^([a-z0-9.-]+):(\d{1,5})$/i.exec(target);
    const host = match?.[1]?.toLowerCase();
    if (host === undefined || match?.[2] !== '443' || !allowed.has(host)) {
      return refuse(client, target, '403 Forbidden', 'not on the allowlist');
    }
    let addresses: readonly Address[];
    try {
      addresses = await resolve(host);
    } catch {
      return refuse(client, target, '502 Bad Gateway', 'the name does not resolve');
    }
    const first = addresses[0];
    if (first === undefined || !addresses.every(isPublicAddress)) {
      return refuse(client, target, '403 Forbidden', 'the name resolves to a non-public address');
    }
    if (client.destroyed) return;
    const upstream = dial(first.address, 443);
    track(upstream);
    upstream.once('connect', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) upstream.write(head);
      client.pipe(upstream).pipe(client);
    });
    // A clean upstream close leaves `pipe` to end the client once everything is written: destroying
    // it here would drop what a slow reader has not taken yet. The idle timeout covers a client
    // that stopped reading or never closes its side.
    upstream.on('close', (hadError: boolean) => {
      if (hadError || !upstream.readableEnded) return client.destroy();
      (client as Socket).setTimeout(drainTimeoutMs, () => client.destroy());
    });
    client.on('close', () => upstream.destroy());
  };

  const server = createServer((request, response) => {
    options.onRefused(request.url ?? '', `${request.method} is not allowed`);
    response.writeHead(405, { connection: 'close' }).end();
  });
  // The proxy lives in the engine process, outside the sandbox's own limits.
  server.maxConnections = 64;
  server.on('connection', track);
  server.on('connect', (request, client, head) => {
    track(client);
    void tunnel(request.url ?? '', client, head);
  });
  await new Promise<void>((done, fail) => {
    server.once('error', fail);
    server.listen(options.socketPath, done);
  });

  return {
    close: () =>
      new Promise<void>((done) => {
        server.close(() => done());
        for (const socket of open) socket.destroy();
      }),
  };
}
