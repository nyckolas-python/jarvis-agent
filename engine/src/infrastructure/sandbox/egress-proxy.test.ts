import { mkdtemp, rm } from 'node:fs/promises';
import { connect, createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isPublicAddress, startEgressProxy, type EgressProxy } from './egress-proxy.js';

describe('egress proxy', () => {
  let dir: string;
  let upstream: Server;
  let proxy: EgressProxy;
  const refused: string[] = [];
  const dialled: string[] = [];

  beforeEach(async () => {
    refused.length = 0;
    dialled.length = 0;
    dir = await mkdtemp(join(tmpdir(), 'sbx-test-'));
    upstream = createServer((socket) => socket.end('hello'));
    await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', done));
    const { port } = upstream.address() as { port: number };
    proxy = await startEgressProxy({
      socketPath: join(dir, 'proxy.sock'),
      allowHosts: ['api.example.com', 'internal.example.com'],
      onRefused: (target) => refused.push(target),
      resolve: async (host) => [
        { address: host === 'api.example.com' ? '93.184.216.34' : '10.0.0.5', family: 4 },
      ],
      dial: (address) => {
        dialled.push(address);
        return connect(port, '127.0.0.1');
      },
    });
  });

  afterEach(async () => {
    await proxy.close();
    upstream.close();
    await rm(dir, { recursive: true, force: true });
  });

  const send = (request: string) =>
    new Promise<string>((done) => {
      let said = '';
      const socket = connect(join(dir, 'proxy.sock'), () => socket.write(request));
      socket.on('data', (data) => (said += String(data)));
      socket.on('close', () => done(said));
    });

  it('tunnels to the checked address of an allowed host', async () => {
    const said = await send('CONNECT api.example.com:443 HTTP/1.1\r\n\r\n');
    expect(said).toContain('200');
    expect(said).toContain('hello');
    expect(dialled).toEqual(['93.184.216.34']);
  });

  it.each(Array.from({ length: 24 }, (_, i) => 296 + i * 16))(
    'delivers all %i KiB to a slow reader after the upstream closed',
    async (kib) => {
      const size = kib * 1024;
      upstream.removeAllListeners('connection');
      upstream.on('connection', (socket) => socket.end(Buffer.alloc(size, 'x')));
      const received = await new Promise<number>((done, fail) => {
        let bytes = 0;
        const socket = connect(join(dir, 'proxy.sock'), () =>
          socket.write('CONNECT api.example.com:443 HTTP/1.1\r\n\r\n'),
        );
        socket.once('data', (data) => {
          bytes += data.length;
          socket.pause();
          setTimeout(() => {
            socket.on('data', (more) => (bytes += more.length));
            socket.resume();
          }, 100);
        });
        socket.on('error', fail);
        socket.on('close', () => done(bytes));
      });
      expect(received).toBeGreaterThanOrEqual(size);
    },
  );

  it.each([
    'CONNECT other.example.com:443 HTTP/1.1',
    'CONNECT api.example.com:22 HTTP/1.1',
    'CONNECT internal.example.com:443 HTTP/1.1',
    'CONNECT 127.0.0.1:443 HTTP/1.1',
    'GET http://api.example.com/ HTTP/1.1\r\nHost: api.example.com\r\nConnection: close',
  ])('refuses %s', async (line) => {
    const said = await send(`${line}\r\n\r\n`);
    expect(said).toMatch(/^HTTP\/1\.1 (403|405)/);
    expect(refused).toHaveLength(1);
    expect(dialled).toEqual([]);
  });

  it.each(['127.0.0.1', '10.1.2.3', '169.254.169.254', '192.168.0.1', '100.100.0.1', '0.0.0.0'])(
    'treats %s as not public',
    (address) => expect(isPublicAddress({ address, family: 4 })).toBe(false),
  );

  it.each([
    '::1',
    '::',
    'fe80::1',
    'fd00::1',
    '::ffff:127.0.0.1',
    '2002:a00:1::',
    '64:ff9b::a00:1',
  ])('treats %s as not public', (address) =>
    expect(isPublicAddress({ address, family: 6 })).toBe(false),
  );

  it('accepts public addresses', () => {
    expect(isPublicAddress({ address: '8.8.8.8', family: 4 })).toBe(true);
    expect(isPublicAddress({ address: '2606:4700::1111', family: 6 })).toBe(true);
  });
});
