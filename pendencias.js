// Pendências: quantos erros estão abertos no Sentry (todos os projetos da org)
// e quantos reportes e sugestões do LigaFoot esperam resposta.
//
// Só leitura e só número (29/11/2026). A lista do Sentry saiu do painel em
// 14/11; o que voltou foi o contador, para o olho bater e saber se tem coisa
// esperando.
//
// - Sentry: issues `is:unresolved` de todos os projetos (`project=-1`) nos
//   últimos 90 dias, que é mais do que o plano guarda de evento. O total vem do
//   cabeçalho X-Hits (ou do tamanho da lista, quando ele não vem).
// - LigaFoot: a fila de triagem, a mesma que o `scripts/painel/buscar.js` do
//   LigaFootApp baixa para responder: `user_reports` com status 'novo' e sem
//   resposta da equipe. `kind` = 'sugestao' é sugestão; bug, dados e outro são
//   reportes.
//
// Os segredos ficam em D:\Claude\.secrets e são lidos a cada volta, sem cópia:
// token trocado lá vale aqui na volta seguinte.

const fs = require('fs');
const path = require('path');

const ORG = 'eualexandrerrr';
const SENTRY_ENV = path.join('D:', 'Claude', '.secrets', 'sentry.env');
const SUPA_JSON = path.join('D:', 'Claude', '.secrets', 'supabase-ligafoot.json');

// 1 min (13/12/2026; antes 5 min, lento para o olho). São duas chamadas leves
// por volta: uma lista do Sentry e um count numa tabela pequena. Falhou, a
// próxima espera dobra até 10 min, para não insistir em servidor que recusou.
const INTERVALO_MS = 60 * 1000;
const ESPERA_MAX_MS = 10 * 60 * 1000;
const PRAZO_MS = 15000;

let deps = null;                          // { log, empurra }
let timer = null;
let buscando = false;
let estado = {
  sentry: null,                           // número, ou null se ainda não leu
  reportes: null,
  sugestoes: null,
  erroSentry: null,
  erroLigafoot: null,
  atualizadoEm: null
};

function log(msg) {
  if (deps && deps.log) deps.log('pendencias: ' + msg);
}

async function pega(url, opts) {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), PRAZO_MS);
  try {
    return await fetch(url, Object.assign({ signal: c.signal }, opts));
  } finally {
    clearTimeout(t);
  }
}

function tokenSentry() {
  const raw = fs.readFileSync(SENTRY_ENV, 'utf8');
  const m = raw.match(/^\s*SENTRY_AUTH_TOKEN\s*=\s*"?([^"\r\n]+)"?\s*$/m);
  if (!m) throw new Error('SENTRY_AUTH_TOKEN ausente');
  return m[1].trim();
}

async function contaSentry() {
  const url = 'https://sentry.io/api/0/organizations/' + ORG +
    '/issues/?query=is%3Aunresolved&statsPeriod=90d&project=-1&limit=100';
  const r = await pega(url, { headers: { Authorization: 'Bearer ' + tokenSentry() } });
  if (!r.ok) throw new Error('Sentry HTTP ' + r.status);
  const lista = await r.json();
  const hits = parseInt(r.headers.get('x-hits'), 10);
  if (Number.isFinite(hits)) return hits;
  // Com zero issues o Sentry não manda X-Hits (visto em 29/11/2026). Sem
  // próxima página, o tamanho da lista é o total.
  const temMais = /rel="next"; results="true"/.test(r.headers.get('link') || '');
  if (Array.isArray(lista) && !temMais) return lista.length;
  throw new Error('Sentry sem X-Hits');
}

async function contaLigafoot() {
  const j = JSON.parse(fs.readFileSync(SUPA_JSON, 'utf8'));
  if (!j.ref || !j.accessToken) throw new Error('supabase-ligafoot.json sem ref/accessToken');
  const q = "select count(*) filter (where kind = 'sugestao')::int sugestoes, " +
    "count(*) filter (where kind <> 'sugestao')::int reportes " +
    "from user_reports where status = 'novo' and coalesce(admin_note, '') = ''";
  const r = await pega('https://api.supabase.com/v1/projects/' + j.ref + '/database/query', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + j.accessToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: q })
  });
  if (!r.ok) throw new Error('Supabase HTTP ' + r.status);
  const rows = await r.json();
  const l = Array.isArray(rows) && rows[0];
  if (!l) throw new Error('Supabase sem linha');
  return { reportes: Number(l.reportes) || 0, sugestoes: Number(l.sugestoes) || 0 };
}

// Falha de um lado não apaga o número que já tínhamos: o painel continua com a
// última leitura boa e marca o erro.
async function busca() {
  if (buscando) return;
  buscando = true;
  try {
    const [s, l] = await Promise.allSettled([contaSentry(), contaLigafoot()]);
    if (s.status === 'fulfilled') {
      estado.sentry = s.value;
      estado.erroSentry = null;
    } else {
      estado.erroSentry = String(s.reason && s.reason.message || s.reason);
      log('Sentry falhou — ' + estado.erroSentry);
    }
    if (l.status === 'fulfilled') {
      estado.reportes = l.value.reportes;
      estado.sugestoes = l.value.sugestoes;
      estado.erroLigafoot = null;
    } else {
      estado.erroLigafoot = String(l.reason && l.reason.message || l.reason);
      log('LigaFoot falhou — ' + estado.erroLigafoot);
    }
    estado.atualizadoEm = new Date().toISOString();
    if (deps && deps.empurra) deps.empurra('pendencias-update', atual());
  } finally {
    buscando = false;
  }
}

let espera = INTERVALO_MS;

async function volta() {
  await busca();
  const falhou = estado.erroSentry || estado.erroLigafoot;
  espera = falhou ? Math.min(espera * 2, ESPERA_MAX_MS) : INTERVALO_MS;
  timer = setTimeout(volta, espera);
}

function iniciar(d) {
  deps = d;
  if (timer) clearTimeout(timer);
  volta();
}

function atual() {
  return Object.assign({}, estado);
}

async function forcar() {
  await busca();
  return atual();
}

module.exports = { iniciar, atual, forcar, _contaSentry: contaSentry, _contaLigafoot: contaLigafoot };
