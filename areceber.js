// A receber: o dinheiro líquido do LigaFoot que ainda vai cair das lojas
// (Play e Apple), por data de pagamento, e a previsão até uma data alvo.
//
// Só leitura (03/12/2026). A consulta mora no LigaFootApp
// (scripts/promo/aReceber.sql) e é lida do disco a cada volta, sem cópia:
// mudança feita lá vale aqui na volta seguinte. Ela só devolve somas, nunca
// dado de jogador. O Pix fica de fora de propósito: cai na hora, não é "a
// receber". Os valores já vêm sem a parte da Play e da Apple, e as datas de
// pagamento são estimadas (Play no dia 15, Apple perto do dia 8).
//
// O segredo é o mesmo das Pendências (D:\Claude\.secrets), lido a cada volta.

const fs = require('fs');
const path = require('path');

const SUPA_JSON = path.join('D:', 'Claude', '.secrets', 'supabase-ligafoot.json');
const SQL = path.join('D:', 'Apps', 'mobile', 'LigaFootApp', 'scripts', 'promo', 'aReceber.sql');

// Até quando a previsão conta. Passou dela, a previsão some do card.
const ALVO = '2026-12-25';
// Fatores sobre o ritmo dos últimos 7 dias: abaixo de 1 porque a promoção da
// Indonésia acaba em 07/12 e o ritmo de agora não se sustenta.
const FATOR_SEGURA = 0.75;
const FATOR_MEDIA = 0.90;

const INTERVALO_MS = 15 * 60 * 1000;
const PRAZO_MS = 15000;

let deps = null;                          // { log, empurra }
let timer = null;
let buscando = false;
let estado = {
  dados: null,                            // última leitura boa, já com as contas
  erro: null,
  atualizadoEm: null                      // hora da última leitura boa
};

function log(msg) {
  if (deps && deps.log) deps.log('areceber: ' + msg);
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

// Dias inteiros entre duas datas 'AAAA-MM-DD', contando as duas pontas.
function diasEntre(de, ate) {
  const a = Date.parse(de + 'T00:00:00Z');
  const b = Date.parse(ate + 'T00:00:00Z');
  return Math.round((b - a) / 86400000) + 1;
}

function amanha(dia) {
  const d = new Date(Date.parse(dia + 'T00:00:00Z') + 86400000);
  return d.toISOString().slice(0, 10);
}

function monta(j) {
  const receber = (Array.isArray(j.receber) ? j.receber : []).map(x => ({
    paga: String(x.paga).slice(0, 10),
    loja: x.loja === 'apple' ? 'apple' : 'play',
    liq: Number(x.liq) || 0
  }));
  const total = receber.reduce((s, x) => s + x.liq, 0);
  const ritmo = (Number(j.ritmo7_play) || 0) + (Number(j.ritmo7_apple) || 0);
  // `agora` vem na hora de Brasília, sem fuso: a data é o começo do texto.
  const hoje = String(j.agora || new Date().toISOString()).slice(0, 10);
  const dias = diasEntre(amanha(hoje), ALVO);
  const previsao = dias > 0 ? {
    alvo: ALVO,
    dias,
    segura: ritmo * FATOR_SEGURA * dias,
    media: ritmo * FATOR_MEDIA * dias
  } : null;
  return {
    hoje,
    receber,
    total,
    proximo: receber[0] || null,
    ritmo,
    hojeLiq: Number(j.hoje_liq) || 0,
    previsao
  };
}

async function consulta() {
  const j = JSON.parse(fs.readFileSync(SUPA_JSON, 'utf8'));
  if (!j.ref || !j.accessToken) throw new Error('supabase-ligafoot.json sem ref/accessToken');
  const q = fs.readFileSync(SQL, 'utf8');
  const r = await pega('https://api.supabase.com/v1/projects/' + j.ref + '/database/query', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + j.accessToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: q })
  });
  if (!r.ok) throw new Error('Supabase HTTP ' + r.status);
  const rows = await r.json();
  const l = Array.isArray(rows) && rows[0];
  if (!l) throw new Error('Supabase sem linha');
  let obj = l.jsonb_build_object;
  if (typeof obj === 'string') obj = JSON.parse(obj);
  if (!obj || typeof obj !== 'object') throw new Error('resposta sem jsonb_build_object');
  return monta(obj);
}

// Falha não apaga o que já tínhamos: o card continua com a última leitura boa
// e marca o erro.
async function busca() {
  if (buscando) return;
  buscando = true;
  try {
    estado.dados = await consulta();
    estado.erro = null;
    estado.atualizadoEm = new Date().toISOString();
  } catch (e) {
    estado.erro = String(e && e.message || e);
    log('falhou — ' + estado.erro);
  } finally {
    buscando = false;
  }
  if (deps && deps.empurra) deps.empurra('areceber-update', atual());
}

function iniciar(d) {
  deps = d;
  busca();
  if (timer) clearInterval(timer);
  timer = setInterval(busca, INTERVALO_MS);
}

function atual() {
  return Object.assign({}, estado);
}

module.exports = { iniciar, atual, _consulta: consulta, _monta: monta };
