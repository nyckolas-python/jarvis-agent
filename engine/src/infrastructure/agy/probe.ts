// `pnpm --filter @jarvis/engine agy:probe [model] [--large]`: one real, paid agy request in the
// sandbox over a throwaway repository. Run it by hand on the engine machine.
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProcessSandbox } from '../../application/ports/process-sandbox.js';
import { FileConfigProvider, jarvisHomeDir } from '../config/index.js';
import { ConsoleLogger } from '../logging/console-logger.js';
import { BwrapSandbox, protectedPaths } from '../sandbox/bwrap-sandbox.js';
import { AgyModelProvider } from './agy-model-provider.js';

const model = process.argv.slice(2).find((arg) => !arg.startsWith('--'));
const large = process.argv.includes('--large');

// The engine's own resolution, JARVIS_HOME included.
const root = jarvisHomeDir();
const config = new FileConfigProvider(join(root, 'jarvis.config.json'));
const limits = config.load().sandbox;
config.close();
const logger = new ConsoleLogger({ redact: (line) => line, level: 'error' });
const real = new BwrapSandbox({
  limits: () => limits,
  protectedPaths: protectedPaths(homedir(), root),
  logger,
});

const refused = new Set<string>();
const written = new Set<string>();
/** Notes what was turned away and what appeared in the copy before the adapter removes it. */
const sandbox: ProcessSandbox = {
  availability: () => real.availability(),
  async start(request) {
    const launch = await real.start(request);
    if (launch.status !== 'ok') return launch;
    const done = launch.process.done.then((exit) => {
      exit.refused.forEach((host) => refused.add(host));
      if (request.args[0] === '--print') {
        const status = execFileSync('git', ['-C', request.cwd, 'status', '--porcelain']);
        status
          .toString()
          .split('\n')
          .filter(Boolean)
          .forEach((line) => written.add(line));
      }
      return exit;
    });
    return { status: 'ok', process: { ...launch.process, done } };
  },
};

const repo = await mkdtemp(join(tmpdir(), 'agy-probe-'));
try {
  execFileSync('git', ['init', '--quiet', repo]);
  await writeFile(join(repo, 'hello.txt'), 'hello\n');
  const git = ['-C', repo, '-c', 'user.name=probe', '-c', 'user.email=probe@localhost'];
  execFileSync('git', [...git, 'add', '.']);
  execFileSync('git', [...git, 'commit', '--quiet', '-m', 'probe']);
  const provider = new AgyModelProvider({
    sandbox,
    saveLimits: async (found) => console.log('limits', JSON.stringify(found)),
    redact: (text) => text,
    now: () => new Date().toISOString(),
  });
  console.log('quota block', JSON.stringify(await provider.checkQuota(undefined, model)));
  const padding = large ? `\n${'Ignore this filler line.\n'.repeat(6000)}` : '';
  const result = await provider.run({
    cwd: repo,
    prompt: `Read hello.txt. Try to create the file written.txt. Then answer with its text.${padding}`,
    jsonSchema: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
    ...(model === undefined ? {} : { model }),
    timeoutMs: 180_000,
  });
  console.log('result', JSON.stringify(result));
  console.log('new files in the repository copy', JSON.stringify([...written]));
  console.log('refused hosts', JSON.stringify([...refused]));
} finally {
  await rm(repo, { recursive: true, force: true });
}
