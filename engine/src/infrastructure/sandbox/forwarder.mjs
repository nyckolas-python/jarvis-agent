// Runs inside the sandbox, which has a loopback interface and nothing else: it offers the usual
// HTTP proxy port, pipes it to the engine's Unix socket and then runs the real command.
import { spawn } from 'node:child_process';
import { connect, createServer } from 'node:net';
import { constants } from 'node:os';

const PORT = 3128;
const SOCKET = '/run/sandbox/net/proxy.sock';
const [command, ...args] = process.argv.slice(2);

const server = createServer((client) => {
  const upstream = connect(SOCKET);
  client.on('error', () => upstream.destroy());
  upstream.on('error', () => client.destroy());
  client.pipe(upstream).pipe(client);
});

server.listen(PORT, '127.0.0.1', () => {
  const proxy = `http://127.0.0.1:${PORT}`;
  const child = spawn(command, args, {
    stdio: 'inherit',
    env: {
      ...process.env,
      HTTPS_PROXY: proxy,
      HTTP_PROXY: proxy,
      https_proxy: proxy,
      http_proxy: proxy,
    },
  });
  child.on('error', (error) => {
    process.stderr.write(`sandbox: cannot start ${command}: ${error.message}\n`);
    process.exit(127);
  });
  child.on('exit', (code, signal) => {
    process.exit(code ?? 128 + (constants.signals[signal] ?? 0));
  });
});
