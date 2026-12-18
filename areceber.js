// A receber: o dinheiro que ainda vai cair das lojas, direto das lojas, e o
// que os projetos custam no mês (05/12/2026).
//
// Antes o card só somava o SQL do LigaFoot (preço × 78% Play, × 65% Apple). A
// conferência com as lojas mostrou que a conta envelhecia sozinha: a taxa do
// Google caiu de 30% para 15% em 26/11 e a Apple deixa 67,5% (não 65%) no
// Brasil. Agora quem diz o valor é a loja:
//
//   Play  — bucket pubsite_prod_<conta> (conta de serviço da Play, só leitura).
//           Mês fechado: earnings/earnings_AAAAMM_*.zip, valor final em reais.
//           Mês aberto: sales/salesreport_AAAAMM.zip (atualiza todo dia), cada
//           venda × câmbio do Google (o do último earnings) × 85%. Conferido
//           contra 27–30/11: errou 1,5%. Paga no dia 15 do mês seguinte, a
//           conta toda junta (LigaFoot e MeuEscolar).
//   Apple — App Store Connect, relatório diário de vendas (o líquido de cada
//           venda, na moeda da loja), somado por mês FISCAL da Apple (5-4-4
//           semanas, começa no domingo depois do último sábado de setembro).
//           Paga ~33 dias depois do fim do mês fiscal. Quando o relatório
//           financeiro do mês sai, ele substitui a soma (valor fechado).
//
// Conferência: o SQL do LigaFoot (scripts/promo/aReceber.sql) continua rodando
// e o card mostra a diferença entre banco e loja. Diferença grande = venda que
// não chegou ao banco, ou conta errada no SQL.
//
// Custos: Google Cloud pelos orçamentos "RicePanel · <projeto>" (um por
// projeto, sem alerta), que mandam o gasto do mês até agora para a fila
// custos-ricepanel; Supabase pelo plano e pelas máquinas da API de gestão
// (excedente de uso não aparece na API). O resto das despesas é lido ao vivo da
// API de cada serviço em despesas.js, a cada 10 min.
//
// Tudo só leitura. Relatório de dia que já saiu fica em disco e não é baixado
// de novo.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const despesasMod = require('./despesas');

const SECRETS = path.join('D:', 'Claude', '.secrets');
const SUPA_JSON = path.join(SECRETS, 'supabase-ligafoot.json');
const PLAY_JSON = path.join(SECRETS, 'playstore-service-account.json');
const APPLE_ENV = path.join(SECRETS, 'apple-financas.env');
const SQL = path.join('D:', 'Apps', 'mobile', 'LigaFootApp', 'scripts', 'promo', 'aReceber.sql');
const FIREBASE_TOOLS = path.join(process.env.USERPROFILE || 'C:/Users/Alexandre', '.config', 'configstore', 'firebase-tools.json');

const PLAY_BUCKET = 'pubsite_prod_6416658012821389887';
const PLAY_TAXA_ATUAL = 0.15;              // programa de 15% desde 26/11/2026
const APPLE_DIAS_ATE_PAGAR = 33;
const CLI_ID = '563584335869-fgrhgmd47bqnekij5i8b5pr03ho849e6.apps.googleusercontent.com';
const CLI_SEGREDO = 'j9iVZfS8kkCEFUPaAeJV0sAi';    // cliente público do firebase-tools
const FILA = 'projects/ligafoot-app/subscriptions/custos-ricepanel-painel';

// Lojas, Cloud e Supabase a cada 30 min: os relatórios delas saem uma vez por
// dia. O banco do LigaFoot (venda do dia pelo webhook, que completa a Apple) a
// cada 2 min (13/12/2026): é uma consulta só, e é o que mexe durante o dia.
const INTERVALO_MS = 30 * 60 * 1000;
const INTERVALO_BANCO_MS = 2 * 60 * 1000;
const PRAZO_MS = 30000;
const INTERVALO_DESPESAS_MS = 10 * 60 * 1000;
const DIA = 86400000;

let deps = null;                          // { log, empurra }
let timer = null;
let timerBanco = null;
let buscando = false;
let estado = { dados: null, erro: null, avisos: [], atualizadoEm: null };

function log(msg) { if (deps && deps.log) deps.log('areceber: ' + msg); }

function pasta() {
  const d = path.join(require('electron').app.getPath('userData'), 'lojas');
  fs.mkdirSync(d, { recursive: true });
  return d;
}
function leJson(nome, padrao) {
  try { return JSON.parse(fs.readFileSync(path.join(pasta(), nome), 'utf8')); } catch (e) { return padrao; }
}
function gravaJson(nome, v) {
  try { fs.writeFileSync(path.join(pasta(), nome), JSON.stringify(v)); } catch (e) {}
}

async function pega(url, opts) {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), PRAZO_MS);
  try { return await fetch(url, Object.assign({ signal: c.signal }, opts)); }
  finally { clearTimeout(t); }
}

const iso = (d) => d.toISOString().slice(0, 10);
const somaDias = (s, n) => iso(new Date(Date.parse(s + 'T00:00:00Z') + n * DIA));
function hojeSP() {
  return new Date(Date.now() - 3 * 3600000).toISOString().slice(0, 10);
}

// Hora de Brasília em HH:MM.
function horaSP() {
  return new Date(Date.now() - 3 * 3600000).toISOString().slice(11, 16);
}

// Pagamento da Play já saiu: a Play é pontual e paga na manhã do dia 16, então o
// valor some do "a receber" às 8h30 desse dia, não no dia seguinte (16/12/2026).
function jaPagou(paga, hoje) {
  return paga < hoje || (paga === hoje && horaSP() >= '08:30');
}

// ------------------------------------------------------------------ câmbio
// Quantos reais vale 1 unidade de cada moeda. open.er-api é grátis e sem
// chave; cache de 12 h em disco.
async function cambio() {
  let c = leJson('cambio.json', null);
  if (c && Date.now() - c.em < 12 * 3600000) return c.brl;
  const r = await pega('https://open.er-api.com/v6/latest/BRL');
  const j = await r.json();
  if (j.result !== 'success') throw new Error('câmbio indisponível');
  const brl = {};
  for (const [k, v] of Object.entries(j.rates)) if (v > 0) brl[k] = 1 / v;
  c = { em: Date.now(), brl };
  gravaJson('cambio.json', c);
  return brl;
}

// ------------------------------------------------------------------ zip
// Os relatórios da Play vêm num zip de um arquivo só. Lê pelo diretório
// central (o cabeçalho local pode não trazer o tamanho).
function abreZip(buf) {
  let eocd = buf.length - 22;
  while (eocd >= 0 && buf.readUInt32LE(eocd) !== 0x06054b50) eocd--;
  if (eocd < 0) throw new Error('zip sem diretório');
  const cd = buf.readUInt32LE(eocd + 16);
  const metodo = buf.readUInt16LE(cd + 10);
  const tam = buf.readUInt32LE(cd + 20);
  const local = buf.readUInt32LE(cd + 42);
  const ini = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
  const dado = buf.subarray(ini, ini + tam);
  const bruto = metodo === 8 ? zlib.inflateRawSync(dado) : dado;
  return bruto.toString('utf8').replace(/^\uFEFF/, '');
}

// CSV com aspas (o título do produto pode ter vírgula).
function csv(texto) {
  const linhas = [];
  let campo = '', linha = [], aspas = false;
  for (let i = 0; i < texto.length; i++) {
    const c = texto[i];
    if (aspas) {
      if (c === '"' && texto[i + 1] === '"') { campo += '"'; i++; }
      else if (c === '"') aspas = false;
      else campo += c;
    } else if (c === '"') aspas = true;
    else if (c === ',') { linha.push(campo); campo = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && texto[i + 1] === '\n') i++;
      linha.push(campo); campo = '';
      if (linha.length > 1 || linha[0]) linhas.push(linha);
      linha = [];
    } else campo += c;
  }
  if (campo || linha.length) { linha.push(campo); linhas.push(linha); }
  const cab = linhas.shift() || [];
  return linhas.map(l => Object.fromEntries(cab.map((k, i) => [k, l[i]])));
}
const num = (s) => Number(String(s || '0').replace(/,/g, '')) || 0;
const appDoPacote = (p) => /ligafoot/i.test(p) ? 'LigaFoot' : /meuescolar/i.test(p) ? 'MeuEscolar' : (p || 'Conta');

// ------------------------------------------------------------------ Play
async function tokenPlay() {
  const sa = JSON.parse(fs.readFileSync(PLAY_JSON, 'utf8'));
  const agora = Math.floor(Date.now() / 1000);
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const ini = b64({ alg: 'RS256', typ: 'JWT' }) + '.' + b64({
    iss: sa.client_email, scope: 'https://www.googleapis.com/auth/devstorage.read_only',
    aud: 'https://oauth2.googleapis.com/token', iat: agora, exp: agora + 3600
  });
  const jwt = ini + '.' + crypto.createSign('RSA-SHA256').update(ini).sign(sa.private_key).toString('base64url');
  const r = await pega('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt })
  });
  const t = await r.json();
  if (!t.access_token) throw new Error('conta de serviço da Play recusada');
  return t.access_token;
}

// Baixa o arquivo só se mudou desde a última vez (o bucket diz quando mudou).
async function arquivoPlay(tk, obj) {
  const nome = 'play-' + obj.name.replace(/[\\/]/g, '_') + '.json';
  const cache = leJson(nome, null);
  if (cache && cache.updated === obj.updated) return cache.texto;
  const r = await pega('https://storage.googleapis.com/storage/v1/b/' + PLAY_BUCKET + '/o/' +
    encodeURIComponent(obj.name) + '?alt=media', { headers: { Authorization: 'Bearer ' + tk } });
  if (!r.ok) throw new Error('Play ' + obj.name + ' HTTP ' + r.status);
  const texto = abreZip(Buffer.from(await r.arrayBuffer()));
  gravaJson(nome, { updated: obj.updated, texto });
  return texto;
}

async function play(hoje, brl) {
  const tk = await tokenPlay();
  const lista = [];
  for (const pre of ['earnings/', 'sales/']) {
    const r = await pega('https://storage.googleapis.com/storage/v1/b/' + PLAY_BUCKET + '/o?prefix=' + pre +
      '&fields=items(name,updated)', { headers: { Authorization: 'Bearer ' + tk } });
    if (!r.ok) throw new Error('bucket da Play HTTP ' + r.status);
    lista.push(...((await r.json()).items || []));
  }
  const mesDe = (n) => (n.match(/_(\d{6})/) || [])[1];
  const pagaEm = (m) => iso(new Date(Date.UTC(+m.slice(0, 4), +m.slice(4, 6), 16)));   // dia 16 do mês seguinte
  const ganhos = {};                       // mês → arquivos de earnings
  const vendas = {};                       // mês → relatório de vendas
  for (const o of lista) {
    const m = mesDe(o.name);
    if (!m) continue;
    if (o.name.startsWith('earnings/')) (ganhos[m] = ganhos[m] || []).push(o);
    else if (o.name.startsWith('sales/')) vendas[m] = o;
  }

  const linhas = [];
  // Câmbio do próprio Google, do earnings mais recente.
  const taxaGoogle = {};
  const fechados = Object.keys(ganhos).sort();
  const ultimo = fechados[fechados.length - 1];
  for (const m of fechados) {
    if (jaPagou(pagaEm(m), hoje) && m !== ultimo) continue;
    const porApp = {};
    for (const o of ganhos[m]) {
      for (const x of csv(await arquivoPlay(tk, o))) {
        const app = appDoPacote(x['Package ID']);
        porApp[app] = (porApp[app] || 0) + num(x['Amount (Merchant Currency)']);
        if (x['Transaction Type'] === 'Charge') taxaGoogle[x['Buyer Currency']] = num(x['Currency Conversion Rate']);
      }
    }
    if (jaPagou(pagaEm(m), hoje)) continue;
    // Imposto e ajuste sem app vão para o LigaFoot, que é quem gera quase tudo.
    if (porApp.Conta) { porApp.LigaFoot = (porApp.LigaFoot || 0) + porApp.Conta; delete porApp.Conta; }
    for (const [app, liq] of Object.entries(porApp)) linhas.push({ loja: 'play', app, mes: m, paga: pagaEm(m), liq, fonte: 'fechado' });
  }
  // Meses abertos: o relatório de vendas, ainda sem earnings.
  for (const [m, o] of Object.entries(vendas)) {
    if (ganhos[m] || jaPagou(pagaEm(m), hoje)) continue;
    const porApp = {};
    let semCambio = 0;
    for (const x of csv(await arquivoPlay(tk, o))) {
      const cur = x['Currency of Sale'];
      const k = cur === 'BRL' ? 1 : (taxaGoogle[cur] || brl[cur]);
      if (!k) { semCambio++; continue; }
      const v = (num(x['Charged Amount']) - num(x['Taxes Collected'])) * k * (1 - PLAY_TAXA_ATUAL);
      const app = appDoPacote(x['Package ID']);
      porApp[app] = (porApp[app] || 0) + v;
    }
    if (semCambio) estado.avisos.push('Play: ' + semCambio + ' venda(s) sem câmbio');
    for (const [app, liq] of Object.entries(porApp)) linhas.push({ loja: 'play', app, mes: m, paga: pagaEm(m), liq, fonte: 'estimado' });
  }
  return linhas;
}

// ------------------------------------------------------------------ Apple
function appleEnv() {
  const t = fs.readFileSync(APPLE_ENV, 'utf8');
  const g = (k) => ((t.match(new RegExp('^' + k + '=(.+)$', 'm')) || [])[1] || '').trim();
  return { kid: g('ASC_FINANCE_KEY_ID'), iss: g('ASC_FINANCE_ISSUER_ID'), p8: fs.readFileSync(g('ASC_FINANCE_KEY_PATH'), 'utf8'), vendor: g('ASC_VENDOR_NUMBER') };
}
function jwtApple(e) {
  const agora = Math.floor(Date.now() / 1000);
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const ini = b64({ alg: 'ES256', kid: e.kid, typ: 'JWT' }) + '.' + b64({ iss: e.iss, iat: agora, exp: agora + 900, aud: 'appstoreconnect-v1' });
  return ini + '.' + crypto.createSign('SHA256').update(ini).sign({ key: e.p8, dsaEncoding: 'ieee-p1363' }).toString('base64url');
}
async function relApple(jwt, caminho) {
  const r = await pega('https://api.appstoreconnect.apple.com' + caminho, { headers: { Authorization: 'Bearer ' + jwt, Accept: 'application/a-gzip' } });
  if (r.status === 404) return null;                 // dia sem venda, ou ainda não saiu
  if (!r.ok) throw new Error('Apple HTTP ' + r.status);
  return zlib.gunzipSync(Buffer.from(await r.arrayBuffer())).toString('utf8');
}
const tsv = (t) => {
  const l = t.trim().split('\n').map(x => x.split('\t'));
  const cab = (l.shift() || []).map(k => k.trim());
  return l.map(c => Object.fromEntries(cab.map((k, i) => [k, (c[i] || '').trim()])));
};

// Calendário fiscal da Apple: ano fiscal Y começa no domingo depois do último
// sábado de setembro de Y-1; trimestres de 5-4-4 semanas.
function inicioAnoFiscal(y) {
  const d = new Date(Date.UTC(y - 1, 8, 30));
  while (d.getUTCDay() !== 6) d.setUTCDate(d.getUTCDate() - 1);
  return iso(new Date(d.getTime() + DIA));
}
function mesesFiscais(y) {
  const sem = [5, 4, 4, 5, 4, 4, 5, 4, 4, 5, 4, 4];
  const fim = somaDias(inicioAnoFiscal(y + 1), -1);
  let ini = inicioAnoFiscal(y);
  return sem.map((s, i) => {
    const f = i === 11 ? fim : somaDias(ini, s * 7 - 1);
    const cal = (9 + i) % 12;                 // outubro = primeiro mês
    const m = { mes: String(i < 3 ? y - 1 : y) + String(cal + 1).padStart(2, '0'), ini, fim: f };
    ini = somaDias(f, 1);
    return m;
  });
}
function mesFiscalDe(dia) {
  const y = +dia.slice(0, 4);
  for (const ano of [y, y + 1]) for (const m of mesesFiscais(ano)) if (dia >= m.ini && dia <= m.fim) return m;
  return null;
}

async function diaApple(jwt, e, d, hoje) {
  const chave = 'apple-dia-' + d + '.json';
  const cache = leJson(chave, null);
  if (cache) return cache;
  const t = await relApple(jwt, '/v1/salesReports?filter[frequency]=DAILY&filter[reportType]=SALES&filter[reportSubType]=SUMMARY&filter[vendorNumber]=' +
    e.vendor + '&filter[reportDate]=' + d + '&filter[version]=1_1');
  const dia = {};
  if (t) for (const x of tsv(t)) {
    const v = num(x['Developer Proceeds']) * num(x['Units']);
    if (!v) continue;
    const app = appDoPacote(x['Parent Identifier'] || x['SKU']);
    const cur = x['Currency of Proceeds'];
    dia[app] = dia[app] || {};
    dia[app][cur] = (dia[app][cur] || 0) + v;
  }
  // Dia sem relatório só vira "sem venda" depois de 3 dias; antes pode ser só
  // atraso da Apple.
  if (t || d < somaDias(hoje, -3)) gravaJson(chave, dia);
  return dia;
}

async function finApple(jwt, e, m) {
  const chave = 'apple-fin-' + m.mes + '.json';
  const cache = leJson(chave, null);
  if (cache) return cache;
  const t = await relApple(jwt, '/v1/financeReports?filter[regionCode]=ZZ&filter[reportType]=FINANCIAL&filter[vendorNumber]=' +
    e.vendor + '&filter[reportDate]=' + m.mes.slice(0, 4) + '-' + m.mes.slice(4));
  if (!t) return null;
  const fin = {};
  for (const x of tsv(t)) {
    const cur = x['Partner Share Currency'], v = num(x['Extended Partner Share']);
    if (cur && v) fin[cur] = (fin[cur] || 0) + v;
  }
  gravaJson(chave, fin);
  return fin;
}

async function apple(hoje, brl, pagoAte) {
  const e = appleEnv();
  const jwt = jwtApple(e);
  const emReais = (moedas) => Object.entries(moedas).reduce((s, [c, v]) => {
    const k = c === 'BRL' ? 1 : brl[c];
    if (!k) { estado.avisos.push('Apple: sem câmbio de ' + c); return s; }
    return s + v * k;
  }, 0);
  // Meses fiscais que ainda podem estar por pagar.
  const meses = [];
  for (let m = mesFiscalDe(somaDias(hoje, -75)); m && m.ini <= hoje; m = mesFiscalDe(somaDias(m.fim, 1))) meses.push(m);
  const linhas = [];
  for (const m of meses) {
    const paga = somaDias(m.fim, APPLE_DIAS_ATE_PAGAR);
    const fin = m.fim < hoje ? await finApple(jwt, e, m) : null;
    // A Apple só sai da lista quando o mês fiscal é marcado como pago em
    // app_config.store_payouts (igual ao aviso de venda): a data vencida sozinha
    // não quer dizer que o dinheiro caiu. Ela está atrasada desde outubro (16/12/2026).
    if (fin && m.mes <= String(pagoAte || '2026-09').replace('-', '')) continue;
    const porApp = {};
    // Dias do LigaFoot que a Apple ainda não publicou (hoje sempre; ontem até sair o
    // relatório): o busca() completa com o banco (11/12/2026).
    const semRel = [];
    if (fin) porApp.LigaFoot = emReais(fin);
    else {
      for (let d = m.ini; d <= m.fim && d < hoje; d = somaDias(d, 1)) {
        const dia = await diaApple(jwt, e, d, hoje);
        if (!dia.LigaFoot && d >= somaDias(hoje, -3)) semRel.push(d);
        for (const [app, moedas] of Object.entries(dia)) {
          porApp[app] = (porApp[app] || 0) + emReais(moedas);
        }
      }
      if (hoje <= m.fim) { semRel.push(hoje); porApp.LigaFoot = porApp.LigaFoot || 0; }
    }
    for (const [app, liq] of Object.entries(porApp)) if (liq > 0 || (app === 'LigaFoot' && semRel.length)) {
      linhas.push({ loja: 'apple', app, mes: m.mes, paga, liq, fonte: fin ? 'fechado' : (m.fim < hoje ? 'somado' : 'estimado'),
        semRel: app === 'LigaFoot' ? semRel : [] });
    }
  }
  return linhas;
}

// ------------------------------------------------------------------ banco
// O SQL do LigaFoot, para conferir contra a loja.
async function banco() {
  const j = JSON.parse(fs.readFileSync(SUPA_JSON, 'utf8'));
  const r = await pega('https://api.supabase.com/v1/projects/' + j.ref + '/database/query', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + j.accessToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: fs.readFileSync(SQL, 'utf8') })
  });
  if (!r.ok) throw new Error('Supabase HTTP ' + r.status);
  const l = (await r.json())[0];
  let obj = l && l.jsonb_build_object;
  if (typeof obj === 'string') obj = JSON.parse(obj);
  return {
    total: ((obj && obj.receber) || []).reduce((s, x) => s + (Number(x.liq) || 0), 0),
    appleDias: (obj && obj.apple_dias) || {}
  };
}

// Até que mês fiscal a Apple já pagou, marcado à mão em app_config.store_payouts
// quando o dinheiro cai. Falha devolve o padrão, e o mês fica no "a receber".
async function applePagoAte() {
  const j = JSON.parse(fs.readFileSync(SUPA_JSON, 'utf8'));
  const r = await pega('https://api.supabase.com/v1/projects/' + j.ref + '/database/query', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + j.accessToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: "select value->>'apple_pago_ate' as ate from public.app_config where key = 'store_payouts'" })
  });
  if (!r.ok) throw new Error('Supabase HTTP ' + r.status);
  const l = (await r.json())[0];
  return (l && l.ate) || '2026-09';
}

// Mês atrasado não fica em linha própria: entra somado no próximo pagamento da
// mesma loja e do mesmo app, que mostra os meses que carrega (16/12/2026, pedido
// dele). Só fica sozinho quando não há nenhum pagamento em dia naquela loja.
function juntaAtrasados(linhas, hoje) {
  const grupos = {}, fora = [];
  for (const x of linhas) (grupos[x.loja + '|' + x.app] = grupos[x.loja + '|' + x.app] || []).push(x);
  for (const g of Object.values(grupos)) {
    const ordem = g.slice().sort((a, b) => a.paga.localeCompare(b.paga));
    const velhas = ordem.filter(x => x.paga < hoje), novas = ordem.filter(x => x.paga >= hoje);
    if (!velhas.length) { fora.push(...ordem); continue; }
    const liq = velhas.reduce((s, x) => s + x.liq, 0), meses = velhas.map(x => x.mes);
    if (!novas.length) fora.push(Object.assign({}, velhas[0], { liq, atrasados: meses.slice(1) }));
    else {
      fora.push(Object.assign({}, novas[0], { liq: novas[0].liq + liq, atrasados: meses }));
      fora.push(...novas.slice(1));
    }
  }
  return fora.sort((x, y) => x.paga.localeCompare(y.paga) || x.loja.localeCompare(y.loja) || x.app.localeCompare(y.app));
}

// ------------------------------------------------------------------ custos
let tokenCloud = { valor: '', vence: 0 };
async function tokenGoogle() {
  if (tokenCloud.valor && Date.now() < tokenCloud.vence) return tokenCloud.valor;
  const j = JSON.parse(fs.readFileSync(FIREBASE_TOOLS, 'utf8'));
  const r = await pega('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: CLI_ID, client_secret: CLI_SEGREDO,
      refresh_token: j.tokens && j.tokens.refresh_token, grant_type: 'refresh_token' })
  });
  const t = await r.json();
  if (!t.access_token) throw new Error('login do firebase-tools vencido (' + (t.error || r.status) + ')');
  tokenCloud = { valor: t.access_token, vence: Date.now() + ((t.expires_in || 3600) - 120) * 1000 };
  return t.access_token;
}

// Tira da fila os avisos dos orçamentos "RicePanel · <projeto>" e guarda o mais
// novo de cada projeto. O mês vem do início do período, não de hoje: o aviso
// do dia 1º ainda fala do mês anterior.
async function cloud() {
  const custos = leJson('custo-cloud.json', {});
  const tk = await tokenGoogle();
  const h = { Authorization: 'Bearer ' + tk, 'x-goog-user-project': 'ligafoot-app', 'Content-Type': 'application/json' };
  for (let volta = 0; volta < 10; volta++) {
    const r = await pega('https://pubsub.googleapis.com/v1/' + FILA + ':pull', { method: 'POST', headers: h, body: JSON.stringify({ maxMessages: 200 }) });
    if (!r.ok) throw new Error('Pub/Sub HTTP ' + r.status);
    const msgs = (await r.json()).receivedMessages || [];
    if (!msgs.length) break;
    for (const m of msgs) {
      let d = null;
      try { d = JSON.parse(Buffer.from(m.message.data || '', 'base64').toString('utf8')); } catch (e) {}
      const nome = d && String(d.budgetDisplayName || '');
      if (!d || d.costAmount == null || !d.costIntervalStart || !nome.startsWith('RicePanel · ')) continue;
      const proj = nome.slice('RicePanel · '.length);
      const mes = String(d.costIntervalStart).slice(0, 7).replace('-', '');
      const chave = proj + '|' + mes;
      const em = m.message.publishTime;
      if (custos[chave] && custos[chave].em >= em) continue;
      custos[chave] = { proj, mes, custo: Number(d.costAmount) || 0, moeda: d.currencyCode || 'BRL', em };
    }
    await pega('https://pubsub.googleapis.com/v1/' + FILA + ':acknowledge', {
      method: 'POST', headers: h, body: JSON.stringify({ ackIds: msgs.map(m => m.ackId) })
    }).catch(() => {});
  }
  gravaJson('custo-cloud.json', custos);
  return custos;
}

// Supabase: plano da organização + máquina de cada projeto ativo − crédito de
// US$ 10 do plano pago. A API não dá excedente de uso.
async function supabase(brl) {
  const j = JSON.parse(fs.readFileSync(SUPA_JSON, 'utf8'));
  const g = async (u) => {
    const r = await pega('https://api.supabase.com' + u, { headers: { Authorization: 'Bearer ' + j.accessToken } });
    if (!r.ok) throw new Error('Supabase ' + u + ' HTTP ' + r.status);
    return r.json();
  };
  const PLANO = { free: 0, pro: 25, team: 599 };
  const projetos = (await g('/v1/projects')).filter(p => p.status === 'ACTIVE_HEALTHY');
  let usd = 0;
  for (const o of [...new Set(projetos.map(p => p.organization_id))]) {
    const plano = (await g('/v1/organizations/' + o)).plan;
    usd += PLANO[plano] || 0;
    if (plano && plano !== 'free') usd -= 10;
  }
  for (const p of projetos) {
    const a = await g('/v1/projects/' + p.ref + '/billing/addons');
    const maq = (a.selected_addons || []).find(x => x.type === 'compute_instance');
    const preco = maq && maq.variant && maq.variant.price;
    usd += preco ? (preco.interval === 'hourly' ? preco.amount * 730 : preco.amount) : 10;   // sem escolha = Micro
  }
  usd = Math.max(0, usd);
  return { usd, brl: usd * (brl.USD || 0), projetos: projetos.map(p => p.name), em: new Date().toISOString() };
}

// Lista de despesas do arquivo (despesas.json, ao lado deste arquivo): valor de
// reserva dos serviços lidos ao vivo e valor dos que não têm API. Valor do ano
// vira mensal (/12) em despesasMod.montaItens.
function fixosDoArquivo() {
  return JSON.parse(fs.readFileSync(path.join(__dirname, 'despesas.json'), 'utf8')).itens || [];
}

// Leitura ao vivo das despesas, no máximo a cada 10 min (a volta curta do banco
// roda de 2 em 2). Falha de um serviço fica dentro da leitura, não aqui.
let leituraDespesas = null;
async function despesasVivas() {
  if (leituraDespesas && Date.now() - Date.parse(leituraDespesas.em) < INTERVALO_DESPESAS_MS) return leituraDespesas;
  const l = await tenta('despesas', () => despesasMod.ler());
  if (l) leituraDespesas = l;
  return leituraDespesas;
}

// ------------------------------------------------------------------ volta
async function tenta(nome, f) {
  try { return await f(); }
  catch (e) { estado.avisos.push(nome + ': ' + String(e && e.message || e)); return null; }
}

// Última leitura das lojas, para a volta curta (só banco) remontar o card sem
// baixar nada delas. Vale só no mesmo dia: virou o dia, a volta é inteira.
let lojas = null;

async function busca(soBanco) {
  if (buscando) return;
  buscando = true;
  const anterior = estado.dados;
  estado.avisos = [];
  try {
    const hoje = hojeSP();
    const brl = await cambio();
    const rapida = soBanco === true && lojas && lojas.hoje === hoje;
    const pagoAte = (await tenta('marcador da Apple', applePagoAte)) || '2026-09';
    let p, a, b, c, s;
    if (rapida) {
      ({ p, a, c, s } = lojas);
      b = await tenta('banco', banco);
      estado.avisos.push(...lojas.avisos);
    } else {
      [p, a, b, c, s] = await Promise.all([
        tenta('Play', () => play(hoje, brl)),
        tenta('Apple', () => apple(hoje, brl, pagoAte)),
        tenta('banco', banco),
        tenta('Google Cloud', cloud),
        tenta('Supabase', () => supabase(brl))
      ]);
      lojas = { hoje, p, a, c, s, avisos: estado.avisos.filter(x => !x.startsWith('banco:')) };
    }
    // Dias que a Apple ainda não publicou entram pelo banco, senão o total fica
    // atrás das vendas do dia (11/12/2026: R$ 4 mil abaixo do webhook). Cópia,
    // não soma em cima: as linhas da Apple são reaproveitadas na volta curta.
    if (a && b) a = a.map(x => {
      const extra = (x.semRel || []).reduce((t, d) => t + (Number(b.appleDias[d]) || 0), 0);
      return extra ? Object.assign({}, x, { liq: x.liq + extra, doBanco: extra }) : x;
    });
    // Loja que falhou fica com as linhas da última leitura boa.
    const velhas = (loja) => anterior ? anterior.receber.filter(x => x.loja === loja) : [];
    const receber = juntaAtrasados([...(p || velhas('play')), ...(a || velhas('apple'))], hoje);
    const total = receber.reduce((t, x) => t + x.liq, 0);
    const ligafoot = receber.filter(x => x.app === 'LigaFoot').reduce((t, x) => t + x.liq, 0);

    const mes = hoje.slice(0, 7).replace('-', '');
    const brutoCloud = c || (anterior && anterior.custos.brutoCloud) || {};
    const cloudMes = Object.values(brutoCloud).filter(x => x.mes === mes).sort((x, y) => y.custo - x.custo);
    estado.dados = {
      // Próximo é o primeiro que ainda não chegou na data; o que passou da data
      // sem relatório da loja continua na lista como "aguardando".
      receber, total, hoje, proximo: receber.find(x => x.paga >= hoje) || receber[0] || null,
      conferencia: b == null ? null : { banco: b.total, lojas: ligafoot, dif: ligafoot ? (b.total - ligafoot) / ligafoot : 0 },
      custos: {
        mes,
        cloud: cloudMes.length ? cloudMes.reduce((t, x) => t + x.custo, 0) : null,
        cloudProjetos: cloudMes.map(x => ({ proj: x.proj, custo: x.custo })),
        brutoCloud,
        supabase: s || (anterior && anterior.custos.supabase) || null
      }
    };
    // Todas as despesas do mês numa lista só (card e visão Despesas) e o total.
    const cu = estado.dados.custos;
    const fixos = (await tenta('despesas.json', async () => fixosDoArquivo())) || [];
    const emCloud = cloudMes.map(x => x.em).sort().pop();
    cu.itens = [
      despesasMod.itemCloud(cu, emCloud),
      despesasMod.itemSupabase(cu.supabase, brl, !s),
      ...despesasMod.montaItens(fixos, await despesasVivas(), brl)
    ].filter(Boolean);
    cu.total = cu.itens.reduce((t, x) => t + x.brl, 0);
    cu.previsto = cu.itens.reduce((t, x) => t + (x.previsaoBrl != null ? x.previsaoBrl : x.brl), 0);
    estado.erro = estado.avisos.length ? estado.avisos.join(' · ') : null;
    estado.atualizadoEm = new Date().toISOString();
    if (!rapida) log('lojas R$ ' + total.toFixed(2) + ' em ' + receber.length + ' pagamentos' +
      (b != null ? ' · banco R$ ' + b.total.toFixed(2) : '') + (estado.erro ? ' · ' + estado.erro : ''));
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
  if (timerBanco) clearInterval(timerBanco);
  timer = setInterval(busca, INTERVALO_MS);
  timerBanco = setInterval(() => busca(true), INTERVALO_BANCO_MS);
}

function atual() {
  return Object.assign({}, estado);
}

module.exports = { iniciar, atual, _busca: busca, _mesesFiscais: mesesFiscais, _mesFiscalDe: mesFiscalDe, _abreZip: abreZip, _csv: csv,
  _play: play, _apple: apple, _cambio: cambio, _supabase: supabase, _banco: banco, _despesas: despesasMod.montaItens };
