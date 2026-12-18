// Despesas ao vivo (18/12/2026): cada serviço lido da sua própria API, em vez de
// um valor digitado à mão.
//
// Cada leitor abaixo é uma função por serviço, em try/catch próprio: o que falha
// cai para o despesas.json (marcado "falhou") e nunca derruba os outros. Serviço
// sem API de cobrança (Apple Developer, Autentique, ElevenLabs) fica "fixo".
//
// Tudo só leitura. As chaves ficam no cofre D:\Claude\.secrets, lidas aqui na hora
// de usar; nada de chave no repositório, no log ou no que vai para a tela.
//
//   Cloudflare — /accounts/{id}/subscriptions: soma das assinaturas pagas.
//   PostHog    — /api/billing/: plano, valor do período, previsão e eventos.
//   Sentry     — /api/0/customers/{org}/: plano, valor e uso de erros.
//   Expo       — GraphQL, só a conta m91-tech: assinatura e fatura prevista.
//   Resend     — /usage: a API não dá cobrança, então o valor segue fixo, com o
//                uso de e-mails do mês ao lado.
//   OpenAI     — /v1/organization/costs, só se a chave for de administração.
//
// O Google Cloud (orçamentos por Pub/Sub) e o Supabase (API de gestão) continuam
// em areceber.js; a montagem da lista inteira passa por montaItens() aqui.

const fs = require('fs');
const path = require('path');

const SECRETS = path.join('D:', 'Claude', '.secrets');
const PRAZO_MS = 20000;

async function pega(url, opts) {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), PRAZO_MS);
  try { return await fetch(url, Object.assign({ signal: c.signal }, opts)); }
  finally { clearTimeout(t); }
}

// Lê o .env do cofre na hora. Devolve só o objeto; quem chama não repassa valores.
function leEnv(nome) {
  const o = {};
  for (const l of fs.readFileSync(path.join(SECRETS, nome), 'utf8').split(/\r?\n/)) {
    const i = l.indexOf('=');
    if (i < 1 || l.trim().startsWith('#')) continue;
    o[l.slice(0, i).trim()] = l.slice(i + 1).trim().replace(/^["']|["']$/g, '');
  }
  return o;
}

async function json(url, opts, nome) {
  const r = await pega(url, opts);
  if (!r.ok) { const e = new Error(nome + ' HTTP ' + r.status); e.status = r.status; throw e; }
  return r.json();
}

const num = (x) => { const n = Number(x); return Number.isFinite(n) ? n : 0; };
const milhar = (n) => Math.round(num(n)).toLocaleString('pt-BR');

// ------------------------------------------------------------------ parse
// Cada parse recebe a resposta da API e devolve
//   { plano, valor, moeda, previsao, uso, soUso }
// valor e previsao são MENSAIS, na moeda original. soUso = a API só deu o uso,
// o valor continua vindo do despesas.json.

// Todas as assinaturas pagas da conta: Workers Paid, R2, Images etc. Plano grátis
// de zona (US$ 0) não entra no nome.
function parseCloudflare(j) {
  const subs = ((j && j.result) || []).filter(s => s.state === 'Paid' || s.state === 'Trial');
  const mensal = (s) => {
    const p = num(s.price);
    return s.frequency === 'yearly' ? p / 12 : s.frequency === 'quarterly' ? p / 3 : p;
  };
  const pagas = subs.filter(s => mensal(s) > 0);
  const valor = subs.reduce((t, s) => t + mensal(s), 0);
  const nomes = pagas.map(s => (s.rate_plan && s.rate_plan.public_name) || 'assinatura');
  const fim = pagas.map(s => s.current_period_end).filter(Boolean).sort()[0];
  return {
    plano: nomes.length ? nomes.join(' + ') : 'Free',
    valor, moeda: 'USD', previsao: null,
    uso: subs.length + ' assinaturas ativas' + (fim ? ' · renova ' + fim.slice(0, 10) : '')
  };
}

// Conta grátis devolve null nos valores: vira 0. Previsão só quando a API dá.
function parsePosthog(j) {
  const pago = !!(j && j.has_active_subscription);
  const ev = j && j.usage_summary && j.usage_summary.events;
  const prev = j && j.projected_total_amount_usd;
  return {
    plano: pago ? 'Pago' : 'Free',
    valor: num(j && j.current_total_amount_usd), moeda: 'USD',
    previsao: prev == null ? null : num(prev),
    uso: ev ? 'eventos ' + milhar(num(ev.usage) + num(ev.todays_usage)) + (ev.limit ? ' de ' + milhar(ev.limit) : '') : null
  };
}

// Preços do Sentry vêm em centavos de dólar. Valor = plano + gasto sob demanda.
function parseSentry(j) {
  const pd = (j && j.planDetails) || {};
  const erros = j && j.categories && j.categories.errors;
  const ondemand = num(j && j.onDemandSpendUsed);
  return {
    plano: pd.name || 'Sentry',
    valor: (num(pd.totalPrice) + ondemand) / 100, moeda: 'USD', previsao: null,
    uso: erros ? 'erros ' + milhar(erros.usage) + ' de ' + milhar(erros.reserved) : null
  };
}

// Expo: valores da assinatura em centavos. Excedente = uso do período acima do plano.
function parseExpo(j) {
  const a = j && j.data && j.data.account && j.data.account.byName;
  if (!a) throw new Error('conta m91-tech não veio na resposta');
  const s = a.subscription || {};
  const uso = a.billingPeriodUsage;
  const base = s.recurringCents != null ? num(s.recurringCents) : num(s.price);
  const excedente = uso ? num(uso.usageCostAfterCreditCents) : 0;
  const previsao = s.nextInvoiceAmountDueCents != null ? num(s.nextInvoiceAmountDueCents) / 100 : null;
  return {
    plano: s.name || 'Expo', valor: (base + excedente) / 100, moeda: 'USD', previsao,
    uso: uso ? 'uso do mês US$ ' + (num(uso.usageCostCents) / 100).toFixed(2) : null
  };
}

function parseResend(j) {
  const m = j && j.emails && j.emails.monthly;
  return {
    plano: null, valor: null, moeda: 'USD', previsao: null, soUso: true,
    uso: m ? 'e-mails ' + milhar(m.used) + ' de ' + milhar(m.limit) + ' no mês' + (m.limit && m.used > m.limit ? ' (acima do incluído)' : '') : null
  };
}

// Soma dos custos do mês corrente (buckets diários). Valor em dólar da API.
function parseOpenai(j) {
  let usd = 0;
  for (const b of (j && j.data) || []) for (const r of b.results || []) usd += num(r.amount && r.amount.value);
  return { plano: 'API por uso', valor: usd, moeda: 'USD', previsao: null, uso: null };
}

// ------------------------------------------------------------------ leitores
const inicioMes = () => { const d = new Date(); return Math.floor(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) / 1000); };

async function cloudflare() {
  const e = leEnv('cloudflare-total.env');
  const j = await json('https://api.cloudflare.com/client/v4/accounts/' + e.CLOUDFLARE_ACCOUNT_ID + '/subscriptions',
    { headers: { Authorization: 'Bearer ' + e.CLOUDFLARE_API_TOKEN } }, 'Cloudflare');
  return parseCloudflare(j);
}
async function posthog() {
  const e = leEnv('posthog.env');
  const j = await json('https://us.posthog.com/api/billing/',
    { headers: { Authorization: 'Bearer ' + e.POSTHOG_PERSONAL_API_KEY } }, 'PostHog');
  return parsePosthog(j);
}
async function sentry() {
  const e = leEnv('sentry-total.env');
  const j = await json('https://sentry.io/api/0/customers/' + e.SENTRY_ORG + '/',
    { headers: { Authorization: 'Bearer ' + e.SENTRY_AUTH_TOKEN } }, 'Sentry');
  return parseSentry(j);
}
// Só a conta m91-tech. O arquivo da conta antiga nunca é aberto.
async function expo() {
  const e = leEnv('expo-m91tech.env');
  const query = 'query($d:DateTime!){ account { byName(accountName:"m91-tech"){ subscription{ name price recurringCents nextInvoiceAmountDueCents } ' +
    'billingPeriodUsage(date:$d){ usageCostCents usageCostAfterCreditCents } } } }';
  const j = await json('https://api.expo.dev/graphql', {
    method: 'POST', headers: { Authorization: 'Bearer ' + e.EXPO_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables: { d: new Date().toISOString() } })
  }, 'Expo');
  if (j.errors) throw new Error('Expo GraphQL: ' + String(j.errors[0] && j.errors[0].message).slice(0, 80));
  return parseExpo(j);
}
async function resend() {
  const e = leEnv('resend.env');
  const j = await json('https://api.resend.com/usage', { headers: { Authorization: 'Bearer ' + e.RESEND_API_KEY } }, 'Resend');
  return parseResend(j);
}
// Chave que não é de administração dá 403: esperado, vira "omitido" sem alarde.
async function openai() {
  const e = leEnv('openai.env');
  try {
    const j = await json('https://api.openai.com/v1/organization/costs?start_time=' + inicioMes() + '&limit=31',
      { headers: { Authorization: 'Bearer ' + e.OPENAI_API_KEY } }, 'OpenAI');
    return parseOpenai(j);
  } catch (err) { if (err.status === 401 || err.status === 403) return null; throw err; }
}

const LEITORES = { cloudflare, posthog, sentry, expo, resend, openai };

// Lê todos de uma vez. Cada um falha sozinho: { vivos: {id: leitura}, falhas: {id: motivo} }.
async function ler() {
  const vivos = {}, falhas = {};
  await Promise.all(Object.entries(LEITORES).map(async ([id, f]) => {
    try { const r = await f(); if (r) vivos[id] = r; }
    catch (e) { falhas[id] = String(e && e.message || e).slice(0, 120); }
  }));
  return { em: new Date().toISOString(), vivos, falhas };
}

// ------------------------------------------------------------------ monta
// despesas.json (fixos) + leitura ao vivo -> uma linha por serviço, em reais.
// fonte: 'vivo' (valor veio da API), 'fixo' (do arquivo), 'falhou' (a API falhou,
// vale o arquivo). `id` do arquivo casa com o leitor.
function montaItens(fixos, leitura, brl) {
  const vivos = (leitura && leitura.vivos) || {}, falhas = (leitura && leitura.falhas) || {};
  const em = leitura && leitura.em || null;
  const taxa = (moeda) => moeda === 'BRL' ? 1 : (brl[moeda] || 0);
  const mensalDe = (valor, periodo) => num(valor) / (periodo === 'ano' ? 12 : 1);
  const itens = [];
  const feitos = new Set();

  for (const f of fixos || []) {
    const v = f.id && vivos[f.id];
    feitos.add(f.id);
    let mensal = mensalDe(f.valor, f.periodo), moeda = f.moeda, valor = f.valor, periodo = f.periodo || 'mes';
    let plano = f.plano || null, fonte = 'fixo', previsao = null, uso = null, lidoEm = null;
    if (v) {
      uso = v.uso; lidoEm = em;
      if (!v.soUso) {
        fonte = 'vivo'; mensal = num(v.valor); valor = mensal; periodo = 'mes'; moeda = v.moeda;
        plano = v.plano || plano; previsao = v.previsao;
      }
    } else if (f.id && falhas[f.id]) fonte = 'falhou';
    itens.push({
      id: f.id || null, nome: f.nome, projeto: f.projeto || '', plano, valor, moeda, periodo, mensal,
      brl: mensal * taxa(moeda), previsaoBrl: previsao == null ? null : previsao * taxa(moeda),
      fonte, lidoEm, uso, erro: fonte === 'falhou' ? falhas[f.id] : null
    });
  }
  // Serviço lido ao vivo que não está no arquivo (ex.: OpenAI com chave de admin).
  for (const [id, v] of Object.entries(vivos)) {
    if (feitos.has(id) || v.soUso) continue;
    itens.push({
      id, nome: id, projeto: '', plano: v.plano, valor: num(v.valor), moeda: v.moeda, periodo: 'mes', mensal: num(v.valor),
      brl: num(v.valor) * taxa(v.moeda), previsaoBrl: v.previsao == null ? null : v.previsao * taxa(v.moeda),
      fonte: 'vivo', lidoEm: em, uso: v.uso, erro: null
    });
  }
  return itens;
}

// Linhas do Google Cloud (reais) e do Supabase (dólar) no mesmo formato.
function itemCloud(custos, em) {
  if (custos == null || custos.cloud == null) return null;
  const top = (custos.cloudProjetos || [])[0];
  return {
    id: 'googlecloud', nome: 'Google Cloud', projeto: 'Todos os apps', plano: 'Orçamentos por projeto',
    valor: custos.cloud, moeda: 'BRL', periodo: 'mes', mensal: custos.cloud, brl: custos.cloud, previsaoBrl: null,
    fonte: 'vivo', lidoEm: em || null, erro: null,
    uso: (custos.cloudProjetos || []).length + ' projetos' + (top ? ' · maior ' + top.proj : '')
  };
}
function itemSupabase(s, brl, falhou) {
  if (!s) return null;
  return {
    id: 'supabase', nome: 'Supabase', projeto: 'LigaFoot, MeuEscolar', plano: 'Pro + máquinas',
    valor: s.usd, moeda: 'USD', periodo: 'mes', mensal: s.usd, brl: s.brl, previsaoBrl: null,
    fonte: falhou ? 'falhou' : 'vivo', lidoEm: s.em || null, erro: null,
    uso: (s.projetos || []).length + ' projeto(s) ativo(s)'
  };
}

module.exports = { ler, montaItens, itemCloud, itemSupabase,
  _parseCloudflare: parseCloudflare, _parsePosthog: parsePosthog, _parseSentry: parseSentry,
  _parseExpo: parseExpo, _parseResend: parseResend, _parseOpenai: parseOpenai, _leitores: LEITORES };
