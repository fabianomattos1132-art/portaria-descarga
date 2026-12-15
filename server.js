'use strict';
const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const webpush = require('web-push');
const { Pool } = require('pg');
const QRCode = require('qrcode');

const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const NTFY_TOPIC = process.env.NTFY_TOPIC || '';
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/$/, '');
const MASTER_PASSWORD = process.env.MASTER_PASSWORD || ADMIN_PASSWORD;   // senha do painel mestre (/master); se não definir, usa a ADMIN_PASSWORD
const NTFY_MASTER = process.env.NTFY_TOPIC_MASTER || NTFY_TOPIC;
const DIA = 86400000;
const COBRANCA = process.env.COBRANCA === '1';   // cobrança (teste de 30 dias + Pix) desligada por padrão; ligue com COBRANCA=1

/* Cerca de localização: o motorista só consegue avisar a chegada perto da loja */
const LOJA_LAT = Number(process.env.LOJA_LAT || -10.2219973);   // Mix Mateus - Nossa Senhora da Glória
const LOJA_LON = Number(process.env.LOJA_LON || -37.417597);
const RAIO_M = process.env.RAIO_METROS !== undefined ? Number(process.env.RAIO_METROS) : 250; // 0 = desliga a cerca
const PRECISAO_MAX_M = 300;
function distanciaMetros(lat1, lon1, lat2, lon2) {
  const R = 6371000, rad = x => x * Math.PI / 180;
  const a = Math.sin(rad(lat2 - lat1) / 2) ** 2 +
            Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(rad(lon2 - lon1) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

if (!ADMIN_PASSWORD) {
  console.error('ERRO: defina a variável ADMIN_PASSWORD (a senha do painel do faturamento).');
  process.exit(1);
}

fs.mkdirSync(DATA_DIR, { recursive: true });

/* ---------- Armazenamento ----------
   Com DATABASE_URL (Neon/Postgres) tudo fica num banco EXTERNO e não se perde quando o servidor do Render
   dorme, reinicia ou é atualizado. Sem DATABASE_URL usa um arquivo local (serve só para testar no computador). */
const DATABASE_URL = process.env.DATABASE_URL || '';
const USE_PG = !!DATABASE_URL;
const DB_FILE = path.join(DATA_DIR, 'db.json');
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || 'mailto:faturamento@example.com';
let pool = null;
let db = { chegadas: [], subs: [], subsMot: {}, lojas: [], config: {}, subsMaster: [] };
// subs = aparelhos do faturamento (cada um ligado a uma loja); subsMot = celular de cada motorista (por chegada);
// lojas = supermercados cadastrados; config = Pix e prazos; subsMaster = aparelhos do dono do sistema
let vapid = null;
const dirty = new Set();                            // registros que ainda precisam ser gravados no banco
const KV_KEYS = ['subs', 'subsMot', 'lojas', 'config', 'subsMaster'];
const ultimoKv = {};

/* O histórico NUNCA é apagado: todos os registros ficam guardados.
   Aqui só se limpa o cadastro de aviso de celulares cujo registro não existe mais. */
function prune() {
  const ids = new Set(db.chegadas.map(c => c.id));
  for (const id of Object.keys(db.subsMot)) if (!ids.has(id)) delete db.subsMot[id];
}

/* Chaves de aviso vindas das variáveis do Render; se estiverem erradas, são ignoradas (o servidor não cai) */
function lerVapidEnv() {
  const pub = (process.env.VAPID_PUBLIC || '').trim(), priv = (process.env.VAPID_PRIVATE || '').trim();
  if (!pub || !priv) return null;
  try { webpush.setVapidDetails(VAPID_SUBJECT, pub, priv); return { publicKey: pub, privateKey: priv }; }
  catch (e) {
    console.warn('AVISO: VAPID_PUBLIC / VAPID_PRIVATE do Render estão inválidas (' + e.message + '). Ignorando e usando chaves próprias. Apague essas duas variáveis ou cole as chaves corretas.');
    return null;
  }
}

async function carregarDados() {
  if (USE_PG) {
    pool = new Pool({ connectionString: DATABASE_URL, max: 3, idleTimeoutMillis: 10000, connectionTimeoutMillis: 20000 });
    pool.on('error', e => console.error('Banco (conexão ociosa encerrada):', e.message));
    await pool.query('create table if not exists chegadas (id text primary key, chegada_em timestamptz not null, dados jsonb not null)');
    await pool.query('create index if not exists chegadas_em_idx on chegadas (chegada_em)');
    await pool.query('create table if not exists kv (chave text primary key, valor jsonb not null)');
    db.chegadas = (await pool.query('select dados from chegadas order by chegada_em')).rows.map(r => r.dados);
    const guardado = {};
    (await pool.query('select chave, valor from kv')).rows.forEach(r => { guardado[r.chave] = r.valor; });
    for (const k of KV_KEYS) {
      const v = guardado[k];
      if (v !== undefined && v !== null && typeof v === typeof db[k] && Array.isArray(v) === Array.isArray(db[k])) db[k] = v;
      ultimoKv[k] = v === undefined ? null : JSON.stringify(v);
    }
    vapid = lerVapidEnv() || guardado.vapid || null;
    if (!vapid) {
      await pool.query("insert into kv (chave, valor) values ('vapid', $1::jsonb) on conflict (chave) do nothing", [JSON.stringify(webpush.generateVAPIDKeys())]);
      vapid = (await pool.query("select valor from kv where chave = 'vapid'")).rows[0].valor;
    }
    console.log(`Dados: banco PostgreSQL conectado (${db.chegadas.length} registros no histórico).`);
  } else {
    try { Object.assign(db, JSON.parse(fs.readFileSync(DB_FILE, 'utf8'))); } catch { /* primeiro uso */ }
    vapid = lerVapidEnv();
    if (!vapid) {
      const VF = path.join(DATA_DIR, 'vapid.json');
      try { vapid = JSON.parse(fs.readFileSync(VF, 'utf8')); } catch {
        vapid = webpush.generateVAPIDKeys();
        fs.writeFileSync(VF, JSON.stringify(vapid));
      }
    }
    console.log('Dados: arquivo local ' + DB_FILE + ' (ATENÇÃO: no Render gratuito este arquivo é apagado quando o servidor dorme; defina DATABASE_URL).');
  }
  migrar();
  prune();
  webpush.setVapidDetails(VAPID_SUBJECT, vapid.publicKey, vapid.privateKey);
}

/* Primeira vez com várias lojas: a loja que já usava o app vira a loja principal (gratuita, sem vencimento) e leva o histórico */
function migrar() {
  let mudou = false;
  if (!db.lojas.length) {
    db.lojas.push({
      id: 'gloria', slug: 'gloria', principal: true, senhaEnv: true,
      nome: 'Mix Mateus – Nossa Senhora da Glória', cnpj: '', cidade: 'Nossa Senhora da Glória',
      lat: isFinite(LOJA_LAT) ? LOJA_LAT : null, lon: isFinite(LOJA_LON) ? LOJA_LON : null, raio: RAIO_M,
      criadaEm: new Date().toISOString(), venceEm: null, bloqueada: false, pagamentos: [], pedido: null
    });
    mudou = true;
  }
  const principal = db.lojas.find(l => l.principal) || db.lojas[0];
  for (const c of db.chegadas) if (!c.lojaId) { c.lojaId = principal.id; dirty.add(c.id); mudou = true; }
  for (const s of db.subs) if (!s.lojaId) { s.lojaId = principal.id; mudou = true; }
  if (mudou) setTimeout(save, 0);
}
const lojaPorSlug = slug => slug ? db.lojas.find(l => l.slug === String(slug)) : (db.lojas.find(l => l.principal) || db.lojas[0]);
const lojaPorId = id => db.lojas.find(l => l.id === id);
const cfg = () => Object.assign({ testeDias: 30, tolerancia: 0, valor: '', pixCopiaCola: '', pixNome: '', contato: '' }, db.config);
const slugify = s => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
function cnpjValido(c) {
  c = String(c || '').replace(/\D/g, '');
  if (c.length !== 14 || /^(\d)\1+$/.test(c)) return false;
  const dig = n => { let soma = 0, p = n - 7; for (let i = 0; i < n; i++) { soma += Number(c[i]) * p--; if (p < 2) p = 9; } const r = soma % 11; return r < 2 ? 0 : 11 - r; };
  return dig(12) === Number(c[12]) && dig(13) === Number(c[13]);
}
const fmtData = iso => new Date(iso).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });

/* Situação da assinatura: teste de 30 dias, depois paga e o dono libera mais 30 dias */
function assinatura(l) {
  if (l.bloqueada) return { ativa: false, motivo: 'bloqueada' };
  if (!COBRANCA || !l.venceEm) return { ativa: true, gratuita: true };
  const venc = new Date(l.venceEm).getTime(), agora = Date.now();
  const emTeste = !(l.pagamentos && l.pagamentos.length);
  if (agora <= venc + cfg().tolerancia * DIA) {
    return { ativa: true, emTeste, venceEm: l.venceEm, diasRestantes: Math.max(0, Math.ceil((venc - agora) / DIA)), emTolerancia: agora > venc };
  }
  return { ativa: false, motivo: 'vencida', emTeste, venceEm: l.venceEm };
}
function liberar(l, dias, codigo) {
  const base = Math.max(Date.now(), l.venceEm ? new Date(l.venceEm).getTime() : 0);
  l.venceEm = new Date(base + dias * DIA).toISOString();
  if (!Array.isArray(l.pagamentos)) l.pagamentos = [];
  l.pagamentos.push({ em: new Date().toISOString(), dias, codigo: codigo || null, ate: l.venceEm });
  l.pedido = null;
}

function gravarArquivo() {
  fs.writeFileSync(DB_FILE + '.tmp', JSON.stringify(db));
  fs.renameSync(DB_FILE + '.tmp', DB_FILE);
}
async function gravarPg() {
  for (const id of Array.from(dirty)) {
    dirty.delete(id);
    const c = db.chegadas.find(x => x.id === id);
    if (!c) continue;
    try {
      await pool.query(
        'insert into chegadas (id, chegada_em, dados) values ($1, $2, $3::jsonb) on conflict (id) do update set dados = excluded.dados',
        [c.id, c.chegadaEm, JSON.stringify(c)]);
    } catch (e) { dirty.add(id); throw e; }
  }
  for (const k of KV_KEYS) {
    const v = JSON.stringify(db[k]);
    if (v !== ultimoKv[k]) {
      await pool.query('insert into kv (chave, valor) values ($1, $2::jsonb) on conflict (chave) do update set valor = excluded.valor', [k, v]);
      ultimoKv[k] = v;
    }
  }
}
let saveTimer = null, gravando = false;
function save() { clearTimeout(saveTimer); saveTimer = setTimeout(gravar, 200); }
async function gravar() {
  if (gravando) { saveTimer = setTimeout(gravar, 300); return; }
  gravando = true;
  try { if (USE_PG) await gravarPg(); else gravarArquivo(); }
  catch (e) { console.error('Falha ao salvar (nova tentativa em 5 s):', e.message); clearTimeout(saveTimer); saveTimer = setTimeout(gravar, 5000); }
  finally { gravando = false; }
}
// ao ser desligado/reiniciado pelo Render, grava o que estiver pendente antes de sair
for (const sinal of ['SIGTERM', 'SIGINT']) {
  process.on(sinal, async () => {
    clearTimeout(saveTimer);
    try { if (USE_PG) await gravarPg(); else gravarArquivo(); } catch (e) { console.error('Falha ao salvar na saída:', e.message); }
    process.exit(0);
  });
}

/* ---------- Login do painel ---------- */
const SECRET = crypto.createHash('sha256').update('portaria:' + ADMIN_PASSWORD).digest();
const MASTER_TOKEN = crypto.createHmac('sha256', SECRET).update('master:' + MASTER_PASSWORD).digest('hex');
const tokenLoja = l => crypto.createHmac('sha256', SECRET).update('loja:' + l.id + ':' + (l.senhaEnv ? 'env' : l.senhaHash || '')).digest('hex');

function safeEq(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}
function hashSenha(senha) {
  const salt = crypto.randomBytes(16).toString('hex');
  return salt + ':' + crypto.scryptSync(String(senha), salt, 32).toString('hex');
}
function confereSenha(l, senha) {
  if (l.senhaEnv) return safeEq(senha, ADMIN_PASSWORD);
  const [salt, h] = String(l.senhaHash || '').split(':');
  if (!salt || !h) return false;
  return safeEq(crypto.scryptSync(String(senha), salt, 32).toString('hex'), h);
}
function getCookie(req, name) {
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return '';
}
function lojaDoCookie(req) {
  const v = getCookie(req, 'adm'), i = v.indexOf('.');
  if (i < 1) return null;
  const l = lojaPorId(v.slice(0, i));
  return l && safeEq(v.slice(i + 1), tokenLoja(l)) ? l : null;
}
function requireAdmin(req, res, next) {
  const l = lojaDoCookie(req);
  if (!l) return res.status(401).json({ erro: 'nao_autorizado' });
  req.loja = l;
  next();
}
function requireAtiva(req, res, next) {
  const a = assinatura(req.loja);
  if (!a.ativa) return res.status(402).json({ erro: 'assinatura_vencida', motivo: a.motivo });
  next();
}
function requireMaster(req, res, next) {
  if (safeEq(getCookie(req, 'mst'), MASTER_TOKEN)) return next();
  res.status(401).json({ erro: 'nao_autorizado' });
}
function cookieLoja(req, res, l) {
  res.setHeader('Set-Cookie', `adm=${l.id}.${tokenLoja(l)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${60 * 60 * 24 * 90}${req.secure ? '; Secure' : ''}`);
}

/* limitador simples por IP */
function limiter(max, janelaMs) {
  const hits = new Map();
  return (req, res, next) => {
    const ip = req.ip;
    const agora = Date.now();
    const h = (hits.get(ip) || []).filter(t => agora - t < janelaMs);
    if (h.length >= max) return res.status(429).json({ erro: 'Muitas tentativas. Aguarde um pouco.' });
    h.push(agora);
    hits.set(ip, h);
    next();
  };
}

/* ---------- Tempo real (SSE) e notificações ---------- */
const clients = new Set();   // { res, lojaId }
function broadcast(lojaId, evento, dados) {
  const msg = `event: ${evento}\ndata: ${JSON.stringify(dados)}\n\n`;
  for (const c of clients) if (c.lojaId === lojaId) c.res.write(msg);
}
setInterval(() => { for (const c of clients) c.res.write(': ping\n\n'); }, 25000);

async function enviarPush(lista, payload) {
  const mortas = [];
  await Promise.all(lista.map(async (s) => {
    // urgency "high" = entrega imediata (acorda o celular); TTL 24 h = se o aparelho estiver desligado/sem sinal, o aviso espera até 24 h
    try { await webpush.sendNotification({ endpoint: s.endpoint, keys: s.keys }, payload, { TTL: 86400, urgency: 'high' }); }
    catch (e) { if ([401, 403, 404, 410].includes(e.statusCode)) mortas.push(s.endpoint); }
  }));
  return mortas;
}
async function ntfy(topic, { titulo, corpo }, click) {
  if (!topic) return;
  try {
    await fetch('https://ntfy.sh/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        topic, title: titulo, message: corpo,
        priority: 5,                                   // urgente: som alto, vibração longa, pode furar o "Não perturbe"
        tags: ['rotating_light', 'truck'],
        click: click || undefined
      })
    });
  } catch (e) { console.error('ntfy falhou:', e.message); }
}

/* Aviso para o faturamento DA LOJA (celular e PC) */
async function notificar(loja, { titulo, corpo, tag }) {
  const payload = JSON.stringify({ title: titulo, body: corpo, tag, url: '/admin/' + loja.slug });
  const mortas = await enviarPush(db.subs.filter(s => s.lojaId === loja.id), payload);
  if (mortas.length) { db.subs = db.subs.filter(s => !mortas.includes(s.endpoint)); save(); }
  if (loja.principal) await ntfy(NTFY_TOPIC, { titulo, corpo }, PUBLIC_URL ? PUBLIC_URL + '/admin/' + loja.slug : undefined);
}

/* Aviso para o dono do sistema (novo cadastro, pedido de liberação) */
async function notificarMaster({ titulo, corpo, tag }) {
  const mortas = await enviarPush(db.subsMaster, JSON.stringify({ title: titulo, body: corpo, tag, url: '/master' }));
  if (mortas.length) { db.subsMaster = db.subsMaster.filter(s => !mortas.includes(s.endpoint)); save(); }
  await ntfy(NTFY_MASTER, { titulo, corpo }, PUBLIC_URL ? PUBLIC_URL + '/master' : undefined);
}

/* Aviso no celular do motorista (liberado para descarga / recebimento finalizado) */
async function notificarMotorista(c, { titulo, corpo }) {
  const s = db.subsMot[c.id];
  if (!s) return;
  const l = lojaPorId(c.lojaId);
  try {
    await webpush.sendNotification(s, JSON.stringify({ title: titulo, body: corpo, tag: 'motorista-' + c.id, url: l ? '/l/' + l.slug : '/' }), { TTL: 86400, urgency: 'high' });
  } catch (e) {
    if ([401, 403, 404, 410].includes(e.statusCode)) { delete db.subsMot[c.id]; save(); }
  }
}

/* ---------- App ---------- */
const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '20kb' }));
/* Localiza as telas: aceita a pasta "public" ou os arquivos soltos na raiz */
const ARQUIVOS_PUBLICOS = ['index.html', 'admin.html', 'cadastro.html', 'master.html', 'sw.js', 'icon-192.png', 'icon-512.png'];
// ordem: arquivos soltos na raiz (mais atualizados no GitHub) > pasta public > portaria-descarga/public (cópia antiga)
const PUBLIC_DIR = [__dirname, path.join(__dirname, 'public'), path.join(__dirname, 'portaria-descarga', 'public')]
  .find(d => fs.existsSync(path.join(d, 'index.html')));
if (!PUBLIC_DIR) {
  console.error('ERRO: não encontrei os arquivos das telas (index.html, admin.html...).');
  process.exit(1);
}
console.log('Telas servidas de:', PUBLIC_DIR);

/* Instalação no celular (PWA): o ícone abre direto a loja certa */
const ICONES = [{ src: '/icon-192.png', sizes: '192x192', type: 'image/png' }, { src: '/icon-512.png', sizes: '512x512', type: 'image/png' }];
app.get('/manifest.json', (req, res) => {
  const s = slugify(req.query.loja);
  res.type('application/manifest+json').json({ name: 'Chegada de Motorista', short_name: 'Chegada', start_url: s ? '/l/' + s : '/', scope: '/', display: 'standalone', background_color: '#f3f4f6', theme_color: '#14532d', icons: ICONES });
});
app.get('/manifest-admin.json', (req, res) => {
  const s = slugify(req.query.loja);
  res.type('application/manifest+json').json({ name: 'Portaria — Faturamento', short_name: 'Portaria', start_url: s ? '/admin/' + s : '/admin', scope: '/', display: 'standalone', background_color: '#f3f4f6', theme_color: '#14532d', icons: ICONES });
});

if (PUBLIC_DIR === __dirname) {
  // arquivos soltos na raiz: libera só a lista acima (nunca server.js, package.json ou dados)
  ARQUIVOS_PUBLICOS.forEach(n => app.get('/' + n, (req, res) => res.sendFile(path.join(__dirname, n))));
} else {
  app.use(express.static(PUBLIC_DIR, { index: false }));
}
function enviarPagina(res, arquivo, manifest, slug) {
  let html = fs.readFileSync(path.join(PUBLIC_DIR, arquivo), 'utf8');
  if (slug) html = html.replace(manifest, manifest + '?loja=' + slug);
  res.type('html').send(html);
}
app.get('/', (req, res) => enviarPagina(res, 'index.html', '/manifest.json', ''));
app.get('/l/:slug', (req, res) => enviarPagina(res, 'index.html', '/manifest.json', slugify(req.params.slug)));
app.get('/admin', (req, res) => enviarPagina(res, 'admin.html', '/manifest-admin.json', ''));
app.get('/admin/:slug', (req, res) => enviarPagina(res, 'admin.html', '/manifest-admin.json', slugify(req.params.slug)));
app.get('/cadastro', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'cadastro.html')));
app.get('/master', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'master.html')));

const limpar = (v, max) => String(v || '').replace(/\s+/g, ' ').trim().slice(0, max);
const visaoPublica = c => ({
  id: c.id, status: c.status, chegadaEm: c.chegadaEm, motorista: c.motorista, placa: c.placa,
  tipoCarga: c.tipoCarga, quantidade: c.quantidade,
  recado: c.recado, recadoEm: c.recadoEm        // recado do faturamento (só leitura para o motorista)
});
function textoCarga(c) {
  if (c.tipoCarga !== 'palete' && c.tipoCarga !== 'volumes') return '';
  const q = Number(c.quantidade) || 0;
  const nome = c.tipoCarga === 'palete' ? (q === 1 ? 'palete' : 'paletes') : (q === 1 ? 'volume' : 'volumes');
  return q ? `${q} ${nome}` : (c.tipoCarga === 'palete' ? 'palete' : 'volumes');
}
const ATIVOS = ['aguardando', 'tratativa', 'descarregando'];

/* ---------- Cadastro de supermercado (teste grátis) ---------- */
app.post('/api/cadastro', limiter(6, 60 * 60 * 1000), (req, res) => {
  const b = req.body || {};
  const nome = limpar(b.nome, 80), cidade = limpar(b.cidade, 60), responsavel = limpar(b.responsavel, 80);
  const cnpj = String(b.cnpj || '').replace(/\D/g, '');
  const telefone = String(b.telefone || '').replace(/\D/g, '');
  const email = limpar(b.email, 100).toLowerCase();
  const senha = String(b.senha || '');
  if (nome.length < 3) return res.status(400).json({ erro: 'Informe o nome do supermercado.' });
  if (!cnpjValido(cnpj)) return res.status(400).json({ erro: 'CNPJ inválido. Confira os números.' });
  if (cidade.length < 2) return res.status(400).json({ erro: 'Informe a cidade.' });
  if (responsavel.length < 3) return res.status(400).json({ erro: 'Informe o nome do responsável.' });
  if (telefone.length < 10 || telefone.length > 11) return res.status(400).json({ erro: 'Telefone inválido. Use DDD + número.' });
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ erro: 'E-mail inválido.' });
  if (senha.length < 6 || senha.length > 64) return res.status(400).json({ erro: 'A senha precisa ter de 6 a 64 caracteres.' });
  if (db.lojas.some(l => l.cnpj === cnpj)) return res.status(409).json({ erro: 'Este CNPJ já está cadastrado. Entre no painel da loja ou fale com o suporte.' });

  let lat = null, lon = null;
  if (b.lat != null && b.lon != null && isFinite(Number(b.lat)) && isFinite(Number(b.lon)) && Math.abs(b.lat) <= 90 && Math.abs(b.lon) <= 180) { lat = Number(b.lat); lon = Number(b.lon); }

  const base = slugify(nome + ' ' + cidade) || 'loja';
  let slug = base, n = 2;
  while (db.lojas.some(l => l.slug === slug)) slug = base.slice(0, 36) + '-' + n++;

  const l = {
    id: crypto.randomBytes(6).toString('hex'), slug, nome, cnpj, cidade, responsavel, telefone, email,
    senhaHash: hashSenha(senha), lat, lon, raio: 250,
    criadaEm: new Date().toISOString(), venceEm: COBRANCA ? new Date(Date.now() + cfg().testeDias * DIA).toISOString() : null,
    bloqueada: false, pagamentos: [], pedido: null
  };
  db.lojas.push(l);
  save();
  cookieLoja(req, res, l);
  notificarMaster({ titulo: '🏪 Novo supermercado cadastrado', corpo: `${nome} — ${cidade}\nResponsável: ${responsavel} · ${telefone}`, tag: 'cadastro-' + l.id });
  res.json({ ok: true, slug });
});

/* Dados públicos da loja (tela do motorista) */
app.get('/api/loja/:slug', (req, res) => {
  const l = lojaPorSlug(req.params.slug === '_principal' ? '' : slugify(req.params.slug));
  if (!l) return res.status(404).json({ erro: 'Loja não encontrada.' });
  res.json({ nome: l.nome, cidade: l.cidade, slug: l.slug, ativa: assinatura(l).ativa, configurada: l.raio === 0 || (l.lat != null && l.lon != null) });
});

/* Motorista: cadastra a chegada */
app.post('/api/chegadas', limiter(10, 10 * 60 * 1000), (req, res) => {
  const b = req.body || {};
  const loja = lojaPorSlug(b.loja ? slugify(b.loja) : '');
  if (!loja) return res.status(404).json({ erro: 'Loja não encontrada. Escaneie o QR Code da portaria novamente.' });
  if (!assinatura(loja).ativa) return res.status(503).json({ erro: 'O aviso de chegada desta loja está indisponível no momento. Avise a equipe de recebimento diretamente.' });
  if (loja.raio > 0 && (loja.lat == null || loja.lon == null)) return res.status(503).json({ erro: 'A guarita desta loja ainda não foi configurada. Avise a equipe de recebimento diretamente.' });
  const fornecedor = limpar(b.fornecedor, 80);
  const motorista = limpar(b.motorista, 80);
  const telefone = String(b.telefone || '').replace(/\D/g, '');
  const placa = String(b.placa || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

  if (fornecedor.length < 2) return res.status(400).json({ erro: 'Informe o fornecedor.' });
  if (motorista.length < 3) return res.status(400).json({ erro: 'Informe o nome do motorista.' });
  if (telefone.length < 10 || telefone.length > 11) return res.status(400).json({ erro: 'Telefone inválido. Use DDD + número.' });
  if (!/^[A-Z]{3}[0-9][A-Z0-9][0-9]{2}$/.test(placa)) return res.status(400).json({ erro: 'Placa inválida. Exemplo: ABC1D23 ou ABC1234.' });

  // tipo de carga: palete ou volumes, com a quantidade
  const tipoCarga = String(b.tipoCarga || '');
  const quantidade = Number.parseInt(b.quantidade, 10);
  if (tipoCarga !== 'palete' && tipoCarga !== 'volumes') return res.status(400).json({ erro: 'Informe se a carga é palete ou volumes.' });
  if (!Number.isInteger(quantidade) || quantidade < 1 || quantidade > 999) {
    return res.status(400).json({ erro: `Informe a quantidade de ${tipoCarga === 'palete' ? 'paletes' : 'volumes'} (de 1 a 999).` });
  }

  // confirma que o aparelho está nos arredores DESTA loja
  let distanciaM = null;
  if (loja.raio > 0 && loja.lat != null && loja.lon != null) {
    const lat = Number(b.lat), lon = Number(b.lon), prec = Number(b.precisao);
    if (b.lat == null || b.lon == null || !isFinite(lat) || !isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
      return res.status(400).json({ erro: 'Não foi possível confirmar sua localização. Ative a localização do celular e permita o acesso ao site.' });
    }
    if (isFinite(prec) && prec > PRECISAO_MAX_M) {
      return res.status(400).json({ erro: 'Sinal de GPS fraco. Ative a localização precisa, vá para um local aberto e tente de novo.' });
    }
    distanciaM = Math.round(distanciaMetros(lat, lon, loja.lat, loja.lon));
    if (distanciaM > loja.raio) {
      const dist = distanciaM >= 1000 ? (distanciaM / 1000).toFixed(1).replace('.', ',') + ' km' : distanciaM + ' m';
      return res.status(403).json({ erro: `Você precisa estar na guarita da loja para avisar a chegada. Você está a cerca de ${dist} da loja.` });
    }
  }

  // evita cadastro duplicado da mesma placa enquanto ainda está na fila (na mesma loja)
  const existente = db.chegadas.find(c => c.lojaId === loja.id && c.placa === placa && ATIVOS.includes(c.status)
    && Date.now() - new Date(c.chegadaEm).getTime() < 12 * 3600 * 1000);
  if (existente) return res.json(visaoPublica(existente));

  const c = {
    id: crypto.randomBytes(12).toString('hex'),
    lojaId: loja.id,
    fornecedor, motorista, telefone, placa,
    tipoCarga, quantidade,                 // palete ou volumes + quantidade
    chegadaEm: new Date().toISOString(),   // data e hora automáticas, definidas pelo servidor
    distanciaM,                            // distância da loja no momento do aviso (m)
    status: 'aguardando'
  };
  db.chegadas.push(c);
  dirty.add(c.id);
  prune();
  save();
  broadcast(loja.id, 'chegada', c);
  notificar(loja, {
    titulo: '🚚 Motorista na guarita',
    corpo: `${motorista} — ${fornecedor}\nPlaca ${placa} · ${textoCarga(c)}`,
    tag: 'chegada-' + c.id
  });
  res.json(visaoPublica(c));
});

/* Motorista: consulta o próprio status */
app.get('/api/chegadas/:id', (req, res) => {
  const c = db.chegadas.find(x => x.id === req.params.id);
  if (!c) return res.status(404).json({ erro: 'nao_encontrado' });
  res.json(visaoPublica(c));
});

/* Motorista: chave pública e cadastro do celular para receber avisos */
app.get('/api/push/chave', (req, res) => res.json({ key: vapid.publicKey }));

app.post('/api/chegadas/:id/push', limiter(20, 10 * 60 * 1000), (req, res) => {
  const c = db.chegadas.find(x => x.id === req.params.id);
  if (!c) return res.status(404).json({ erro: 'nao_encontrado' });
  if (c.status === 'finalizado' || c.status === 'desistiu') return res.status(409).json({ erro: 'encerrado' });
  const s = req.body;
  if (!s || typeof s.endpoint !== 'string' || !s.endpoint.startsWith('https://') || !s.keys || !s.keys.p256dh || !s.keys.auth) {
    return res.status(400).json({ erro: 'inscricao_invalida' });
  }
  db.subsMot[c.id] = { endpoint: s.endpoint, keys: { p256dh: String(s.keys.p256dh), auth: String(s.keys.auth) } };
  save();
  res.json({ ok: true });
});

/* Motorista: desistiu de esperar */
app.post('/api/chegadas/:id/desistir', limiter(20, 10 * 60 * 1000), (req, res) => {
  const c = db.chegadas.find(x => x.id === req.params.id);
  if (!c) return res.status(404).json({ erro: 'nao_encontrado' });
  if (c.status === 'aguardando' || c.status === 'tratativa') {
    c.status = 'desistiu';
    c.desistiuEm = new Date().toISOString();
    delete db.subsMot[c.id];
    dirty.add(c.id);
    save();
    broadcast(c.lojaId, 'atualizacao', c);
    const loja = lojaPorId(c.lojaId);
    if (loja) notificar(loja, {
      titulo: '⚠️ Motorista foi embora',
      corpo: `${c.motorista} (${c.fornecedor}, placa ${c.placa}) não esperou descarregar e saiu do supermercado.`,
      tag: 'saida-' + c.id
    });
  }
  res.json(visaoPublica(c));
});

/* Faturamento (cada loja entra com a sua senha) */
app.post('/api/login', limiter(10, 15 * 60 * 1000), (req, res) => {
  const b = req.body || {};
  // a loja pode entrar pelo CNPJ (campo do /admin) ou pelo código do endereço (/admin/codigo)
  const doc = String(b.slug || '').replace(/\D/g, '');
  const l = doc.length === 14 ? db.lojas.find(x => x.cnpj === doc) : lojaPorSlug(b.slug ? slugify(b.slug) : '');
  if (!l) return res.status(404).json({ erro: 'Loja não encontrada. Confira o CNPJ.' });
  if (!confereSenha(l, b.senha || '')) return res.status(401).json({ erro: 'Senha incorreta.' });
  cookieLoja(req, res, l);
  res.json({ ok: true, slug: l.slug });
});

app.post('/api/logout', (req, res) => {
  res.setHeader('Set-Cookie', 'adm=; HttpOnly; Path=/; Max-Age=0');
  res.json({ ok: true });
});

/* Assinatura da loja: situação, Pix e pedido de liberação (funciona mesmo com a assinatura vencida) */
app.get('/api/assinatura', requireAdmin, async (req, res) => {
  const l = req.loja, a = assinatura(l), c = cfg();
  let pixQr = null;
  if (c.pixCopiaCola) { try { pixQr = await QRCode.toString(c.pixCopiaCola, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' }); } catch { /* ignora */ } }
  res.json(Object.assign({
    nome: l.nome, slug: l.slug, valor: c.valor, pixCopiaCola: c.pixCopiaCola, pixNome: c.pixNome, contato: c.contato, pixQr,
    pedido: l.pedido ? { codigo: l.pedido.codigo, em: l.pedido.em } : null,
    localDefinido: l.lat != null && l.lon != null, raio: l.raio
  }, a));
});

app.post('/api/assinatura/paguei', requireAdmin, limiter(20, 60 * 60 * 1000), (req, res) => {
  const l = req.loja;
  if (!l.venceEm) return res.status(409).json({ erro: 'Esta loja não tem cobrança.' });
  const agora = Date.now();
  let novo = false;
  if (!l.pedido) {
    const pref = (l.slug.replace(/[^a-z]/g, '').slice(0, 3) || 'loj').toUpperCase();
    let codigo;
    do { codigo = pref + '-' + String(crypto.randomInt(1000, 10000)); } while (db.lojas.some(x => x.pedido && x.pedido.codigo === codigo));
    l.pedido = { codigo, em: new Date(agora).toISOString(), avisadoEm: 0 };
    novo = true;
  }
  if (novo || agora - l.pedido.avisadoEm > 30 * 60 * 1000) {
    l.pedido.avisadoEm = agora;
    notificarMaster({ titulo: '💰 Pedido de liberação', corpo: `${l.nome} (${l.cidade}) diz que pagou.\nCódigo: ${l.pedido.codigo}\nConfira o Pix e libere no painel mestre.`, tag: 'pedido-' + l.id });
  }
  save();
  res.json({ ok: true, codigo: l.pedido.codigo, em: l.pedido.em });
});

/* Localização da portaria (a cerca de GPS usa este ponto) */
app.post('/api/loja/local', requireAdmin, (req, res) => {
  const b = req.body || {}, lat = Number(b.lat), lon = Number(b.lon);
  if (b.lat == null || b.lon == null || !isFinite(lat) || !isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return res.status(400).json({ erro: 'Localização inválida.' });
  const prec = Number(b.precisao);
  if (isFinite(prec) && prec > 100) return res.status(400).json({ erro: 'Sinal de GPS fraco (' + Math.round(prec) + ' m). Vá para um local aberto, na portaria, e tente de novo.' });
  req.loja.lat = lat; req.loja.lon = lon;
  const raio = Number.parseInt(b.raio, 10);
  if (Number.isInteger(raio) && raio >= 50 && raio <= 2000) req.loja.raio = raio;
  save();
  res.json({ ok: true });
});

app.get('/api/chegadas', requireAdmin, requireAtiva, (req, res) => {
  // histórico completo da loja, sem limite de dias (mais recentes primeiro)
  res.json(db.chegadas.filter(c => c.lojaId === req.loja.id).sort((a, b) => b.chegadaEm.localeCompare(a.chegadaEm)));
});

function chegadaDaLoja(req, res) {
  const c = db.chegadas.find(x => x.id === req.params.id && x.lojaId === req.loja.id);
  if (!c) res.status(404).json({ erro: 'nao_encontrado' });
  return c;
}

app.post('/api/chegadas/:id/status', requireAdmin, requireAtiva, (req, res) => {
  const c = chegadaDaLoja(req, res); if (!c) return;
  const novo = req.body && req.body.status;
  if (!['tratativa', 'descarregando', 'finalizado'].includes(novo)) return res.status(400).json({ erro: 'status_invalido' });
  if (c.status === 'desistiu') return res.status(409).json({ erro: 'O motorista já foi embora.' });
  if (c.status === 'finalizado') return res.status(409).json({ erro: 'Este recebimento já foi finalizado.' });
  if (novo === 'tratativa' && c.status !== 'aguardando') return res.status(409).json({ erro: 'Só dá para marcar "nota em tratativa" de quem está aguardando.' });
  c.status = novo;
  c[{ tratativa: 'tratativaEm', descarregando: 'liberadoEm', finalizado: 'finalizadoEm' }[novo]] = new Date().toISOString();
  dirty.add(c.id);
  save();
  broadcast(c.lojaId, 'atualizacao', c);
  if (novo === 'tratativa') {
    notificarMotorista(c, { titulo: '📋 Notas em tratativa', corpo: 'Estamos trabalhando nas suas notas fiscais para seguir com o recebimento. Continue aguardando.' });
  } else if (novo === 'descarregando') {
    notificarMotorista(c, { titulo: '✅ Liberado para descarga', corpo: 'Siga as orientações da equipe de recebimento.' });
  } else {
    notificarMotorista(c, { titulo: '🏁 Recebimento finalizado', corpo: 'Obrigado! Boa viagem.' }).then(() => { delete db.subsMot[c.id]; save(); });
  }
  res.json(c);
});

/* Faturamento: recado de uma via para o motorista (ele só lê; não existe resposta nem conversa) */
app.post('/api/chegadas/:id/recado', requireAdmin, requireAtiva, (req, res) => {
  const c = chegadaDaLoja(req, res); if (!c) return;
  if (!ATIVOS.includes(c.status)) return res.status(409).json({ erro: 'O motorista já saiu ou o recebimento terminou.' });
  const texto = String((req.body && req.body.texto) || '').replace(/\r/g, '').trim().slice(0, 500);
  if (texto) { c.recado = texto; c.recadoEm = new Date().toISOString(); }
  else { delete c.recado; delete c.recadoEm; }
  dirty.add(c.id);
  save();
  broadcast(c.lojaId, 'atualizacao', c);
  if (texto) notificarMotorista(c, { titulo: '📢 Recado do faturamento', corpo: texto.slice(0, 140) });
  res.json(c);
});

app.get('/api/events', requireAdmin, requireAtiva, (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  res.write('retry: 3000\n\n');
  const cli = { res, lojaId: req.loja.id };
  clients.add(cli);
  req.on('close', () => clients.delete(cli));
});

function inscricaoValida(s) {
  return s && typeof s.endpoint === 'string' && s.endpoint.startsWith('https://') && s.keys && s.keys.p256dh && s.keys.auth;
}
app.get('/api/push/key', requireAdmin, (req, res) => res.json({ key: vapid.publicKey }));

app.post('/api/push/subscribe', requireAdmin, (req, res) => {
  const s = req.body;
  if (!inscricaoValida(s)) return res.status(400).json({ erro: 'inscricao_invalida' });
  db.subs = db.subs.filter(x => x.endpoint !== s.endpoint);
  db.subs.push({ endpoint: s.endpoint, keys: { p256dh: String(s.keys.p256dh), auth: String(s.keys.auth) }, lojaId: req.loja.id });
  save();
  res.json({ ok: true, aparelhos: db.subs.filter(x => x.lojaId === req.loja.id).length });
});

app.post('/api/push/teste', requireAdmin, async (req, res) => {
  await notificar(req.loja, { titulo: '✅ Teste de notificação', corpo: 'Está funcionando neste aparelho.', tag: 'teste' });
  res.json({ ok: true });
});

/* QR Code que o motorista escaneia (leva direto à loja certa) */
app.get('/api/qr', requireAdmin, requireAtiva, async (req, res) => {
  const base = PUBLIC_URL || `${req.protocol}://${req.get('host')}`;
  const url = base + '/l/' + req.loja.slug;
  const svg = await QRCode.toString(url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
  res.json({ url, svg, nome: req.loja.nome, cidade: req.loja.cidade });
});

/* ---------- Painel mestre (só o dono do sistema) ---------- */
app.post('/api/master/login', limiter(10, 15 * 60 * 1000), (req, res) => {
  if (!safeEq((req.body && req.body.senha) || '', MASTER_PASSWORD)) return res.status(401).json({ erro: 'Senha incorreta.' });
  res.setHeader('Set-Cookie', `mst=${MASTER_TOKEN}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${60 * 60 * 24 * 90}${req.secure ? '; Secure' : ''}`);
  res.json({ ok: true });
});
app.post('/api/master/logout', (req, res) => {
  res.setHeader('Set-Cookie', 'mst=; HttpOnly; Path=/; Max-Age=0');
  res.json({ ok: true });
});

const visaoMaster = l => {
  const ch = db.chegadas.filter(c => c.lojaId === l.id);
  return Object.assign({
    id: l.id, slug: l.slug, nome: l.nome, cnpj: l.cnpj, cidade: l.cidade, responsavel: l.responsavel, telefone: l.telefone, email: l.email,
    criadaEm: l.criadaEm, venceEm: l.venceEm, bloqueada: !!l.bloqueada, principal: !!l.principal,
    pedido: l.pedido ? { codigo: l.pedido.codigo, em: l.pedido.em } : null,
    pagamentos: (l.pagamentos || []).slice(-12).reverse(),
    totalChegadas: ch.length, ultimaChegada: ch.length ? ch[ch.length - 1].chegadaEm : null,
    localDefinido: l.lat != null && l.lon != null
  }, assinatura(l));
};
app.get('/api/master/lojas', requireMaster, (req, res) => {
  res.json({ lojas: db.lojas.map(visaoMaster), config: cfg() });
});
app.post('/api/master/lojas/:id/liberar', requireMaster, (req, res) => {
  const l = lojaPorId(req.params.id);
  if (!l) return res.status(404).json({ erro: 'Loja não encontrada.' });
  if (!l.venceEm) return res.status(409).json({ erro: 'Esta loja é gratuita (sem vencimento).' });
  const dias = Number.parseInt(req.body && req.body.dias, 10) || 30;
  if (dias < 1 || dias > 366) return res.status(400).json({ erro: 'Dias inválidos.' });
  const codigo = l.pedido ? l.pedido.codigo : null;
  liberar(l, dias, codigo);
  save();
  notificar(l, { titulo: '✅ Painel liberado', corpo: `Obrigado! Seu acesso foi liberado até ${fmtData(l.venceEm)}.`, tag: 'liberado' });
  res.json(visaoMaster(l));
});
app.post('/api/master/liberar-codigo', requireMaster, (req, res) => {
  const codigo = String((req.body && req.body.codigo) || '').toUpperCase().replace(/\s+/g, '');
  const l = db.lojas.find(x => x.pedido && x.pedido.codigo === codigo);
  if (!l) return res.status(404).json({ erro: 'Código não encontrado (ou já liberado).' });
  liberar(l, 30, codigo);
  save();
  notificar(l, { titulo: '✅ Painel liberado', corpo: `Obrigado! Seu acesso foi liberado até ${fmtData(l.venceEm)}.`, tag: 'liberado' });
  res.json(visaoMaster(l));
});
app.post('/api/master/lojas/:id/bloquear', requireMaster, (req, res) => {
  const l = lojaPorId(req.params.id);
  if (!l) return res.status(404).json({ erro: 'Loja não encontrada.' });
  l.bloqueada = !!(req.body && req.body.bloquear);
  save();
  res.json(visaoMaster(l));
});
app.post('/api/master/lojas/:id/gratuita', requireMaster, (req, res) => {
  const l = lojaPorId(req.params.id);
  if (!l) return res.status(404).json({ erro: 'Loja não encontrada.' });
  if (req.body && req.body.gratuita) { l.venceEm = null; l.pedido = null; }
  else l.venceEm = new Date(Date.now() + cfg().testeDias * DIA).toISOString();
  save();
  res.json(visaoMaster(l));
});
app.post('/api/master/lojas/:id/senha', requireMaster, (req, res) => {
  const l = lojaPorId(req.params.id);
  if (!l) return res.status(404).json({ erro: 'Loja não encontrada.' });
  const senha = String((req.body && req.body.senha) || '');
  if (senha.length < 6 || senha.length > 64) return res.status(400).json({ erro: 'A senha precisa ter de 6 a 64 caracteres.' });
  l.senhaHash = hashSenha(senha); l.senhaEnv = false;
  save();
  res.json({ ok: true });
});
app.post('/api/master/config', requireMaster, (req, res) => {
  const b = req.body || {};
  const c = cfg();
  const novo = {
    valor: limpar(b.valor, 40), pixNome: limpar(b.pixNome, 60), contato: limpar(b.contato, 60),
    pixCopiaCola: String(b.pixCopiaCola || '').replace(/\s+/g, '').slice(0, 800),
    testeDias: Number.parseInt(b.testeDias, 10), tolerancia: Number.parseInt(b.tolerancia, 10)
  };
  if (!(novo.testeDias >= 1 && novo.testeDias <= 365)) novo.testeDias = c.testeDias;
  if (!(novo.tolerancia >= 0 && novo.tolerancia <= 30)) novo.tolerancia = c.tolerancia;
  db.config = novo;
  save();
  res.json(cfg());
});
app.get('/api/master/push/key', requireMaster, (req, res) => res.json({ key: vapid.publicKey }));
app.post('/api/master/push/subscribe', requireMaster, (req, res) => {
  const s = req.body;
  if (!inscricaoValida(s)) return res.status(400).json({ erro: 'inscricao_invalida' });
  db.subsMaster = db.subsMaster.filter(x => x.endpoint !== s.endpoint);
  db.subsMaster.push({ endpoint: s.endpoint, keys: { p256dh: String(s.keys.p256dh), auth: String(s.keys.auth) } });
  save();
  res.json({ ok: true, aparelhos: db.subsMaster.length });
});
app.post('/api/master/push/teste', requireMaster, async (req, res) => {
  await notificarMaster({ titulo: '✅ Teste do painel mestre', corpo: 'Você receberá aqui os cadastros e pedidos de liberação.', tag: 'teste-master' });
  res.json({ ok: true });
});

carregarDados()
  .then(() => app.listen(PORT, () => console.log(`Portaria rodando na porta ${PORT}`)))
  .catch(e => { console.error('ERRO ao iniciar (dados):', e.message); process.exit(1); });
