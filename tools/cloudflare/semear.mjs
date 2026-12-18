/**
 * Carga histórica do Fezinha no Workers KV (binding DADOS de apps/worker/wrangler.jsonc).
 *
 *   node tools/cloudflare/semear.mjs                                   # lê tools/fixtures/*.json
 *   node tools/cloudflare/semear.mjs --de https://fezinha.<conta>.workers.dev   # compacta: relê o que está no ar
 *   node tools/cloudflare/semear.mjs --loteria lotofacil               # só uma loteria
 *
 * Grava `hist:<id>:base` (concursos em JSON separados por vírgula), zera `hist:<id>:recentes` e grava `estado:<id>`
 * vencido, para o Worker buscar na Caixa o que faltar logo em seguida (25 concursos por rodada, a cada 10 min).
 * Com `--de`, tudo que a sincronização acumulou em "recentes" passa para a base (rode de vez em quando, ex.: 1x por ano).
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const RAIZ = resolve(import.meta.dirname, '..', '..');
const CONFIG = join(RAIZ, 'apps', 'worker', 'wrangler.jsonc');
const LOTERIAS = ['megasena', 'lotomania', 'lotofacil'];

function argumento(nome) {
  const i = process.argv.indexOf(nome);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function wrangler(...args) {
  execFileSync(process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm', ['exec', 'wrangler', ...args], {
    cwd: RAIZ,
    stdio: 'inherit',
    shell: process.platform === 'win32',
    env: { ...process.env, WRANGLER_HIDE_BANNER: 'true' },
  });
}

function gravar(pasta, chave, conteudo) {
  const arquivo = join(pasta, chave.replace(/:/g, '_'));
  writeFileSync(arquivo, conteudo, 'utf8');
  wrangler('kv', 'key', 'put', chave, '--path', arquivo, '--binding', 'DADOS', '--remote', '-c', CONFIG);
}

async function concursosDe(id, origem) {
  if (origem) {
    const resposta = await fetch(`${origem.replace(/\/+$/, '')}/loterias/${id}/historico`);
    if (!resposta.ok) throw new Error(`${origem}: HTTP ${resposta.status}`);
    return (await resposta.json()).concursos;
  }
  const nome = readdirSync(join(RAIZ, 'tools', 'fixtures')).find((a) => a.startsWith(`${id}-`) && a.endsWith('.json'));
  if (!nome) throw new Error(`Sem fixture para '${id}' em tools/fixtures`);
  return JSON.parse(readFileSync(join(RAIZ, 'tools', 'fixtures', nome), 'utf8')).concursos;
}

const origem = argumento('--de');
const ids = argumento('--loteria') ? [argumento('--loteria')] : LOTERIAS;
const pasta = mkdtempSync(join(tmpdir(), 'fezinha-kv-'));

for (const id of ids) {
  const concursos = (await concursosDe(id, origem)).sort((a, b) => a.numero - b.numero);
  if (concursos.length === 0) throw new Error(`'${id}' sem concursos`);
  const ultimo = concursos[concursos.length - 1].numero;
  console.log(`${id}: ${concursos.length} concursos, último ${ultimo}`);

  gravar(pasta, `hist:${id}:base`, concursos.map((c) => JSON.stringify(c)).join(','));
  gravar(pasta, `hist:${id}:recentes`, '[]');
  gravar(
    pasta,
    `estado:${id}`,
    JSON.stringify({
      ultimaEm: null,
      ultimoConcurso: ultimo,
      totalBase: concursos.length,
      total: concursos.length,
      proximoSorteioEm: null,
      ultimoErro: null,
      erroEm: null,
    }),
  );
}
console.log('Carga concluída. O Worker completa o resto com a Caixa nas próximas rodadas do cron.');
