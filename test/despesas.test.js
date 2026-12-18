// node --test test/  — parse das respostas das APIs e montagem da lista (sem rede).
const test = require('node:test');
const assert = require('node:assert');
const d = require('../despesas');

const BRL = { USD: 5 };

test('Cloudflare soma só as assinaturas pagas e nomeia o plano', () => {
  const r = d._parseCloudflare({ result: [
    { state: 'Paid', price: 0, frequency: 'not-applicable', rate_plan: { public_name: 'Cloudflare Free Plan' } },
    { state: 'Paid', price: 5, frequency: 'monthly', current_period_end: '2027-01-15T00:00:00Z', rate_plan: { public_name: 'Workers Paid' } },
    { state: 'Paid', price: 120, frequency: 'yearly', rate_plan: { public_name: 'Domínio' } },
    { state: 'Cancelled', price: 50, frequency: 'monthly', rate_plan: { public_name: 'Velho' } }
  ] });
  assert.strictEqual(r.valor, 15);
  assert.strictEqual(r.plano, 'Workers Paid + Domínio');
  assert.match(r.uso, /3 assinaturas/);
});

test('Cloudflare sem nada pago vira Free com valor 0', () => {
  const r = d._parseCloudflare({ result: [{ state: 'Paid', price: 0, rate_plan: { public_name: 'Free' } }] });
  assert.strictEqual(r.valor, 0);
  assert.strictEqual(r.plano, 'Free');
});

test('PostHog grátis tem valores nulos e vira 0, sem previsão', () => {
  const r = d._parsePosthog({ has_active_subscription: false, current_total_amount_usd: null, projected_total_amount_usd: null,
    usage_summary: { events: { usage: 100, todays_usage: 50, limit: 1000000 } } });
  assert.strictEqual(r.plano, 'Free');
  assert.strictEqual(r.valor, 0);
  assert.strictEqual(r.previsao, null);
  assert.match(r.uso, /eventos 150 de 1\.000\.000/);
});

test('PostHog pago traz o valor do período e a previsão', () => {
  const r = d._parsePosthog({ has_active_subscription: true, current_total_amount_usd: '12.5', projected_total_amount_usd: '30' });
  assert.strictEqual(r.valor, 12.5);
  assert.strictEqual(r.previsao, 30);
});

test('Sentry: centavos viram dólar e o gasto sob demanda entra', () => {
  const r = d._parseSentry({ planDetails: { name: 'Team', totalPrice: 2600 }, onDemandSpendUsed: 400,
    categories: { errors: { usage: 1876, reserved: 5000 } } });
  assert.strictEqual(r.plano, 'Team');
  assert.strictEqual(r.valor, 30);
  assert.match(r.uso, /erros 1\.876 de 5\.000/);
});

test('Expo: plano grátis, fatura prevista e excedente', () => {
  const livre = d._parseExpo({ data: { account: { byName: { subscription: { name: 'Free', price: 0, recurringCents: null }, billingPeriodUsage: null } } } });
  assert.strictEqual(livre.plano, 'Free');
  assert.strictEqual(livre.valor, 0);
  const pago = d._parseExpo({ data: { account: { byName: {
    subscription: { name: 'Starter', recurringCents: 1900, nextInvoiceAmountDueCents: 2500 },
    billingPeriodUsage: { usageCostCents: 800, usageCostAfterCreditCents: 600 } } } } });
  assert.strictEqual(pago.valor, 25);
  assert.strictEqual(pago.previsao, 25);
});

test('Expo sem a conta na resposta falha em vez de inventar zero', () => {
  assert.throws(() => d._parseExpo({ data: { account: { byName: null } } }));
});

test('Resend só dá uso; valor segue do arquivo e avisa excesso', () => {
  const r = d._parseResend({ emails: { monthly: { used: 393044, limit: 50000 } } });
  assert.strictEqual(r.soUso, true);
  assert.match(r.uso, /393\.044 de 50\.000.*acima/);
});

test('OpenAI soma os custos do mês', () => {
  const r = d._parseOpenai({ data: [{ results: [{ amount: { value: 1.25 } }, { amount: { value: 0.75 } }] }, { results: [] }] });
  assert.strictEqual(r.valor, 2);
});

const FIXOS = [
  { id: 'cloudflare', nome: 'Cloudflare', plano: 'Workers Paid', valor: 5, moeda: 'USD', periodo: 'mes' },
  { id: 'resend', nome: 'Resend', plano: 'Pro', valor: 20, moeda: 'USD', periodo: 'mes' },
  { id: 'apple', nome: 'Apple', plano: 'Anual', valor: 120, moeda: 'USD', periodo: 'ano' },
  { id: 'sentry', nome: 'Sentry', plano: 'Developer', valor: 0, moeda: 'USD', periodo: 'mes' }
];

test('montaItens: vivo vence o arquivo, fixo fica fixo, falha cai para o arquivo', () => {
  const leitura = { em: '2026-12-18T12:00:00Z',
    vivos: { cloudflare: { plano: 'Workers Paid + R2', valor: 7, moeda: 'USD', previsao: 9, uso: 'x' },
             resend: { soUso: true, uso: '10 de 50' } },
    falhas: { sentry: 'Sentry HTTP 500' } };
  const it = d.montaItens(FIXOS, leitura, BRL);
  const por = Object.fromEntries(it.map(x => [x.id, x]));
  assert.strictEqual(por.cloudflare.fonte, 'vivo');
  assert.strictEqual(por.cloudflare.brl, 35);
  assert.strictEqual(por.cloudflare.previsaoBrl, 45);
  assert.strictEqual(por.cloudflare.plano, 'Workers Paid + R2');
  assert.strictEqual(por.resend.fonte, 'fixo');
  assert.strictEqual(por.resend.brl, 100);
  assert.strictEqual(por.resend.uso, '10 de 50');
  assert.strictEqual(por.apple.fonte, 'fixo');
  assert.strictEqual(por.apple.brl, 50);          // US$ 120/ano = US$ 10/mês × 5
  assert.strictEqual(por.sentry.fonte, 'falhou');
  assert.strictEqual(por.sentry.erro, 'Sentry HTTP 500');
});

test('montaItens: sem leitura nenhuma tudo cai para o arquivo', () => {
  const it = d.montaItens(FIXOS, null, BRL);
  assert.ok(it.every(x => x.fonte === 'fixo'));
});

test('itemCloud e itemSupabase no mesmo formato', () => {
  assert.strictEqual(d.itemCloud({ cloud: null }), null);
  const c = d.itemCloud({ cloud: 12.5, cloudProjetos: [{ proj: 'ligafoot-app', custo: 12.5 }] }, '2026-12-18T10:00:00Z');
  assert.strictEqual(c.brl, 12.5);
  assert.strictEqual(c.fonte, 'vivo');
  const s = d.itemSupabase({ usd: 25, brl: 125, projetos: ['a'], em: '2026-12-18T10:00:00Z' }, BRL, false);
  assert.strictEqual(s.brl, 125);
  assert.strictEqual(d.itemSupabase({ usd: 1, brl: 5, projetos: [] }, BRL, true).fonte, 'falhou');
});
