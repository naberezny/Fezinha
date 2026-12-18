# Fezinha na Cloudflare (plano gratuito)

No ar em **https://fezinha.joao-paulo-n.workers.dev** desde 18/12/2026. Tudo roda na conta da Cloudflare, sem VPS,
sem banco e sem proxy:

| Peça | Recurso da Cloudflare | Limite grátis (uso do Fezinha) |
|---|---|---|
| App Angular (PWA) | Workers static assets | Ilimitado e gratuito |
| API (`/loterias`, `/loterias/:id/historico`, `/saude`) | Worker `fezinha` (`src/index.ts`) | 100 mil requisições/dia, 10 ms de CPU cada |
| Dados | Workers KV `fezinha-dados` (binding `DADOS`) | 100 mil leituras e 1 mil gravações/dia, 1 GB |
| Concursos novos da Caixa | Cron Trigger `*/10 * * * *` | Sem custo; só consulta a Caixa quando o estado está vencido |

A Caixa responde normalmente à Cloudflare (testado do datacenter do Rio, `GIG`), ao contrário da VPS na França.

## Como os dados ficam no KV

- `hist:<id>:base`: concursos da carga histórica, em JSON separados por vírgula. O Worker repassa esse texto sem
  fazer parse, para caber nos 10 ms de CPU.
- `hist:<id>:recentes`: array JSON dos concursos que a sincronização trouxe depois da carga.
- `estado:<id>`: última sincronização, último concurso, totais (ETag `"<último>-<total>"`) e último erro.

A sincronização segue as regras da API NestJS (`apps/api/src/sincronizacao/vencimento.ts`, reaproveitado): vence em
24 h ou depois das 20h de Brasília no dia do sorteio, e então reconsulta a cada 10 min até a Caixa publicar. Ela busca
no máximo 25 concursos por rodada (o plano grátis permite 50 subrequests por execução). Uma leitura que encontra o
estado vencido também dispara a sincronização em segundo plano.

## Comandos (na raiz do repositório)

```bash
pnpm cf:build      # build de produção do app (dist/apps/app/browser)
pnpm cf:deploy     # publica Worker + app + cron
pnpm cf:semear     # carga histórica no KV a partir de tools/fixtures (apaga os "recentes")
pnpm cf:semear -- --de https://fezinha.joao-paulo-n.workers.dev   # compacta: os recentes passam para a base
pnpm cf:tipos      # checagem de tipos do Worker
pnpm exec wrangler tail -c apps/worker/wrangler.jsonc               # logs ao vivo
```

Rode a compactação (`--de`) de vez em quando, por exemplo uma vez por ano: os "recentes" crescem com cada sorteio
e são relidos a cada sincronização.

Opcional: `POST /loterias/:id/sincronizar` (header `X-Chave-Admin`) força a busca na Caixa. Para ativar:
`pnpm exec wrangler secret put CHAVE_ADMIN -c apps/worker/wrangler.jsonc`. Sem a chave, a rota responde 503.
`GET /loterias/:id/sincronizacao` mostra o estado.

## Domínio próprio

Se o domínio estiver na Cloudflare: em **Workers & Pages → fezinha → Settings → Domains & Routes → Add → Custom
domain**. O HTTPS é automático e gratuito.
