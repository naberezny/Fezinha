/**
 * Fezinha na Cloudflare (plano gratuito): este Worker substitui a API NestJS + PostgreSQL.
 *
 * - O app Angular é servido como "static assets" do próprio Worker (rotas do app caem no index.html).
 * - Só as três rotas que o app usa existem aqui: `GET /loterias`, `GET /loterias/:id/historico` e `GET /saude`.
 * - Os dados ficam no Workers KV (binding `DADOS`), por loteria:
 *     `hist:<id>:base`     concursos antigos, já em JSON, separados por vírgula (gravado pela carga, `semear.mjs`);
 *     `hist:<id>:recentes` array JSON dos concursos que a sincronização trouxe depois da carga;
 *     `estado:<id>`        estado da sincronização (`Estado`).
 *   O histórico é montado por streaming, sem `JSON.parse` dos megabytes da base: cabe nos 10 ms de CPU do plano grátis.
 * - A sincronização com a Caixa roda no Cron Trigger (a cada 10 min, só consulta quando está vencida) e, como reserva,
 *   depois de uma leitura que encontra o estado vencido (`waitUntil`, não atrasa a resposta).
 */
import type { Concurso, LoteriaDefinicao } from '@sorteios/core';
import { LOTOFACIL, mapearRespostaCaixaLotofacil } from '@sorteios/loterias/lotofacil';
import { LOTOMANIA, mapearRespostaCaixaLotomania } from '@sorteios/loterias/lotomania';
import { MEGA_SENA, mapearRespostaCaixa } from '@sorteios/loterias/mega-sena';
import { estaVencida, instanteDoSorteio } from '../../api/src/sincronizacao/vencimento';

export interface Env {
  DADOS: KVNamespace;
  ASSETS: Fetcher;
  /** Chave do `POST /loterias/:id/sincronizar` (secret: `wrangler secret put CHAVE_ADMIN`). */
  CHAVE_ADMIN?: string;
}

interface Suportada {
  def: LoteriaDefinicao;
  mapear: (json: unknown) => Concurso;
}

const LOTERIAS: readonly Suportada[] = [
  { def: MEGA_SENA, mapear: mapearRespostaCaixa },
  { def: LOTOMANIA, mapear: mapearRespostaCaixaLotomania },
  { def: LOTOFACIL, mapear: mapearRespostaCaixaLotofacil },
];

const VERSAO = 'cloudflare-1';
const CAIXA_API = 'https://servicebus3.caixa.gov.br/portaldeloterias/api';
/** O plano gratuito permite 50 subrequests por execução: o atraso maior é recuperado em várias rodadas. */
const MAXIMO_POR_EXECUCAO = 25;
/** Depois de uma falha, a leitura não volta a disparar a sincronização por este tempo. */
const ESPERA_APOS_ERRO_MS = 5 * 60 * 1000;

/** Estado da sincronização gravado em `estado:<id>`. */
export interface Estado {
  /** Última sincronização completa (null = nunca, ou ainda falta recuperar concursos). */
  ultimaEm: string | null;
  ultimoConcurso: number | null;
  /** Concursos em `hist:<id>:base` (gravado pela carga). */
  totalBase: number;
  /** Total de concursos (base + recentes); compõe a ETag. */
  total: number;
  proximoSorteioEm: string | null;
  ultimoErro: string | null;
  erroEm: string | null;
}

/** Concurso no formato da API (`ResultadoDto`): centavos como number. */
interface ConcursoJson {
  numero: number;
  [campo: string]: unknown;
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    const caminho = url.pathname.replace(/\/+$/, '') || '/';

    if (req.method === 'GET' || req.method === 'HEAD') {
      if (caminho === '/saude') return saude(env);
      if (caminho === '/loterias') return json(LOTERIAS.map((l) => paraLoteriaDto(l.def)));
      const hist = /^\/loterias\/([^/]+)\/historico$/.exec(caminho);
      if (hist) return historico(decodeURIComponent(hist[1]), req, env, ctx);
      const est = /^\/loterias\/([^/]+)\/sincronizacao$/.exec(caminho);
      if (est) {
        const l = suportada(decodeURIComponent(est[1]));
        if (!l) return erro(404, 'Loteria desconhecida');
        return json({ loteriaId: l.def.id, ...(await lerEstado(env, l.def.id)) });
      }
    }
    const sinc = /^\/loterias\/([^/]+)\/sincronizar$/.exec(caminho);
    if (sinc && req.method === 'POST') {
      if (!env.CHAVE_ADMIN) return erro(503, 'Chave de administrador não configurada');
      if (req.headers.get('X-Chave-Admin') !== env.CHAVE_ADMIN) return erro(401, 'Chave de administrador inválida');
      const l = suportada(decodeURIComponent(sinc[1]));
      if (!l) return erro(404, 'Loteria desconhecida');
      try {
        return json(await sincronizar(env, l, true));
      } catch (e) {
        return erro(502, `Falha ao sincronizar com a Caixa: ${mensagemDe(e)}`);
      }
    }
    if (caminho.startsWith('/loterias') || caminho === '/saude') return erro(404, 'Não encontrado');
    return env.ASSETS.fetch(req);
  },

  async scheduled(_evento: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(sincronizarTodas(env));
  },
} satisfies ExportedHandler<Env>;

function suportada(id: string): Suportada | undefined {
  return LOTERIAS.find((l) => l.def.id === id);
}

function json(corpo: unknown, status = 200, extras: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(corpo), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache', ...extras },
  });
}

function erro(status: number, mensagem: string): Response {
  return json({ statusCode: status, message: mensagem }, status);
}

function mensagemDe(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function etagDe(estado: Estado): string {
  return `"${estado.ultimoConcurso ?? 0}-${estado.total}"`;
}

function etagCoincide(cabecalho: string | null, etag: string): boolean {
  if (!cabecalho) return false;
  return cabecalho
    .split(',')
    .map((v) => v.trim().replace(/^W\//, ''))
    .some((v) => v === '*' || v === etag);
}

async function saude(env: Env): Promise<Response> {
  let ultimo: number | null = null;
  for (const { def } of LOTERIAS) {
    const n = (await lerEstado(env, def.id)).ultimoConcurso;
    if (n !== null && (ultimo === null || n > ultimo)) ultimo = n;
  }
  return json({ ok: true, versao: VERSAO, ultimoConcurso: ultimo });
}

/** `GET /loterias/:id/historico`: `{ loteria, concursos }` em ordem crescente, com ETag `"<último>-<total>"`. */
async function historico(id: string, req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const l = suportada(id);
  if (!l) return erro(404, 'Loteria desconhecida');

  const estado = await lerEstado(env, id);
  if (precisaSincronizar(estado)) ctx.waitUntil(sincronizar(env, l, false).catch(() => undefined));

  const etag = etagDe(estado);
  const cabecalhos = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache', ETag: etag };
  if (etagCoincide(req.headers.get('If-None-Match'), etag)) return new Response(null, { status: 304, headers: cabecalhos });

  const [base, recentes] = await Promise.all([
    env.DADOS.get(`hist:${id}:base`, 'stream'),
    env.DADOS.get(`hist:${id}:recentes`, 'text'),
  ]);
  if (!base && !recentes) return erro(503, 'Histórico ainda não carregado (rode tools/cloudflare/semear.mjs)');

  // Corpo: {"loteria":…,"concursos":[<base>,<recentes sem os colchetes>]} — a base é repassada sem parse.
  const meioRecentes = recentes ? recentes.trim().slice(1, -1).trim() : '';
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const codificador = new TextEncoder();
  ctx.waitUntil(
    (async () => {
      const escritor = writable.getWriter();
      await escritor.write(codificador.encode(`{"loteria":${JSON.stringify(paraLoteriaDto(l.def))},"concursos":[`));
      escritor.releaseLock();
      if (base) await base.pipeTo(writable, { preventClose: true });
      const fim = writable.getWriter();
      await fim.write(codificador.encode(`${base && meioRecentes ? ',' : ''}${meioRecentes}]}`));
      await fim.close();
    })().catch((e) => writable.abort(e).catch(() => undefined)),
  );
  return new Response(req.method === 'HEAD' ? null : readable, { headers: cabecalhos });
}

function paraLoteriaDto(def: LoteriaDefinicao) {
  return {
    id: def.id,
    nome: def.nome,
    cor: def.cor,
    universo: def.universo,
    primeiraDezena: def.primeiraDezena,
    sorteadas: def.sorteadas,
    aposta: { min: def.aposta.min, max: def.aposta.max },
    volante: { colunas: def.volante.colunas, linhas: def.volante.linhas },
    quadrantes: def.quadrantes,
    faixas: def.faixas.map((f) => ({ faixa: f.faixa, acertos: f.acertos, nome: f.nome })),
    diasSorteio: [...def.diasSorteio],
    regrasDisponiveis: [...def.regrasDisponiveis],
  };
}

/** Mesmo formato de `paraResultadoDto` da API NestJS. */
function paraConcursoJson(c: Concurso): ConcursoJson {
  return {
    numero: c.numero,
    data: c.data,
    dezenas: [...c.dezenas],
    acumulou: c.acumulou,
    premiacoes: c.premiacoes.map((p) => ({
      faixa: p.faixa,
      ganhadores: p.ganhadores,
      rateioCentavos: Number(p.rateioCentavos),
    })),
    valorAcumuladoCentavos: Number(c.valorAcumuladoCentavos),
    estimativaProximoCentavos: Number(c.estimativaProximoCentavos),
    arrecadacaoCentavos: Number(c.arrecadacaoCentavos),
    acumuladoEspecialCentavos: Number(c.acumuladoEspecialCentavos),
    ...(c.proximoNumero !== undefined && { proximoNumero: c.proximoNumero }),
    ...(c.dataProximoSorteio !== undefined && { dataProximoSorteio: c.dataProximoSorteio }),
    ...(c.observacao !== undefined && { observacao: c.observacao }),
    locaisGanhadores: c.locaisGanhadores.map((g) => ({
      ...(g.cidade !== undefined && { cidade: g.cidade }),
      ...(g.uf !== undefined && { uf: g.uf }),
      descricao: g.descricao,
      quantidade: g.quantidade,
    })),
  };
}

// ---------------------------------------------------------------------------
// Sincronização com a Caixa
// ---------------------------------------------------------------------------

const ESTADO_VAZIO: Estado = {
  ultimaEm: null,
  ultimoConcurso: null,
  totalBase: 0,
  total: 0,
  proximoSorteioEm: null,
  ultimoErro: null,
  erroEm: null,
};

async function lerEstado(env: Env, id: string): Promise<Estado> {
  const salvo = await env.DADOS.get<Partial<Estado>>(`estado:${id}`, 'json');
  return { ...ESTADO_VAZIO, ...(salvo ?? {}) };
}

function precisaSincronizar(estado: Estado, agora = Date.now()): boolean {
  if (estado.erroEm && agora - Date.parse(estado.erroEm) < ESPERA_APOS_ERRO_MS) return false;
  return estaVencida(estado, new Date(agora));
}

async function sincronizarTodas(env: Env): Promise<void> {
  for (const l of LOTERIAS) {
    try {
      await sincronizar(env, l, false);
    } catch (e) {
      console.warn(`Sincronização de '${l.def.id}' falhou: ${mensagemDe(e)}`);
    }
  }
}

async function buscarCaixa(caminho: string): Promise<unknown> {
  let falha = '';
  for (let tentativa = 1; tentativa <= 2; tentativa++) {
    try {
      const resposta = await fetch(`${CAIXA_API}/${caminho}`, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Sorteios)', Accept: 'application/json' },
        signal: AbortSignal.timeout(10_000),
      });
      if (!resposta.ok) throw new Error(`HTTP ${resposta.status}`);
      return await resposta.json();
    } catch (e) {
      falha = mensagemDe(e);
    }
  }
  throw new Error(`Falha ao consultar a Caixa (${caminho}): ${falha}`);
}

export interface ResultadoSincronizacao {
  novos: number;
  ultimoConcurso: number | null;
  pendentes: number;
}

/**
 * Busca o último concurso na Caixa e os que faltam (até `MAXIMO_POR_EXECUCAO` por vez), acrescenta em
 * `hist:<id>:recentes` e atualiza o estado. Sem `forcar`, só age se o estado estiver vencido.
 */
export async function sincronizar(env: Env, l: Suportada, forcar: boolean): Promise<ResultadoSincronizacao> {
  const id = l.def.id;
  const estado = await lerEstado(env, id);
  if (!forcar && !estaVencida(estado, new Date())) {
    return { novos: 0, ultimoConcurso: estado.ultimoConcurso, pendentes: 0 };
  }

  try {
    const ultimo = l.mapear(await buscarCaixa(`${id}/`));
    const recentes = (await env.DADOS.get<ConcursoJson[]>(`hist:${id}:recentes`, 'json')) ?? [];
    const gravado = estado.ultimoConcurso;
    const novos: ConcursoJson[] = [];

    // Sem carga histórica: grava só o último (o histórico vem do semear.mjs, não de milhares de chamadas).
    const primeiro = (gravado ?? ultimo.numero - 1) + 1;
    const ate = Math.min(ultimo.numero, primeiro + MAXIMO_POR_EXECUCAO - 1);
    for (let numero = primeiro; numero <= ate; numero++) {
      const c = numero === ultimo.numero ? ultimo : l.mapear(await buscarCaixa(`${id}/${numero}`));
      if (c.numero !== numero) throw new Error(`A Caixa devolveu o concurso ${c.numero} ao pedir o ${numero}`);
      novos.push(paraConcursoJson(c));
    }

    const completo = ate >= ultimo.numero;
    const numeros = new Set(novos.map((c) => c.numero));
    const juntos = [...recentes.filter((c) => !numeros.has(c.numero)), ...novos].sort((a, b) => a.numero - b.numero);
    if (novos.length > 0) await env.DADOS.put(`hist:${id}:recentes`, JSON.stringify(juntos));
    // Total recalculado (base + recentes), e não somado: duas sincronizações simultâneas não o desencontram.
    const novoEstado: Estado = {
      ultimaEm: completo ? new Date().toISOString() : null,
      ultimoConcurso: Math.max(gravado ?? 0, juntos[juntos.length - 1]?.numero ?? 0) || null,
      totalBase: estado.totalBase,
      total: estado.totalBase + juntos.length,
      proximoSorteioEm: ultimo.dataProximoSorteio ? instanteDoSorteio(ultimo.dataProximoSorteio) : null,
      ultimoErro: null,
      erroEm: null,
    };
    await env.DADOS.put(`estado:${id}`, JSON.stringify(novoEstado));
    return { novos: novos.length, ultimoConcurso: novoEstado.ultimoConcurso, pendentes: ultimo.numero - ate };
  } catch (e) {
    await env.DADOS.put(
      `estado:${id}`,
      JSON.stringify({ ...estado, ultimoErro: mensagemDe(e).slice(0, 500), erroEm: new Date().toISOString() }),
    );
    throw e;
  }
}
