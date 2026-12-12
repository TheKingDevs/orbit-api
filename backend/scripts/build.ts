import { readFileSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';

interface BuildConfig {
  entrypoints: string[];
  outfile: string;
  target: 'bun';
  compile: boolean;
  bytecode: boolean;
  minify: boolean;
}

const root = join(import.meta.dir, '..');
const config = JSON.parse(
  readFileSync(join(root, 'build.config.json'), 'utf8'),
) as BuildConfig;
const outfile = join(root, config.outfile);

await rm(join(root, 'dist'), { recursive: true, force: true });
await mkdir(dirname(outfile), { recursive: true });

const args = [process.execPath, 'build'];

if (config.compile) args.push('--compile');
if (config.bytecode) args.push('--bytecode');
if (config.minify) args.push('--minify');

args.push(`--target=${config.target}`, `--outfile=${outfile}`, ...config.entrypoints);

// O bundler substitui process.env.NODE_ENV pelo valor do ambiente de
// build ("development" por padrão) e o binário compilado ignora o
// NODE_ENV de execução. Sem forçar production aqui, o artefato de
// produção se comporta como desenvolvimento: gera chaves efêmeras de
// desenvolvimento, semeia contas sem chave estável e não exige as
// configurações obrigatórias de produção.
const result = Bun.spawnSync({
  cmd: args,
  cwd: root,
  env: { ...process.env, NODE_ENV: 'production' },
  stdout: 'inherit',
  stderr: 'inherit',
});

if (result.exitCode !== 0) {
  process.exit(result.exitCode ?? 1);
}
