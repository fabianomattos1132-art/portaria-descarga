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
let db = { chegadas: [], subs: [], subsMot: {} };   // subs = aparelhos do faturamento; subsMot = celular de cada motorista (por chegada)
let vapid = null;
const dirty = new Set();                            // registros que ainda precisam ser gravados no banco
const ultimoKv = { subs: null, subsMot: null };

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
    if (Array.isArray(guardado.subs)) db.subs = guardado.subs;
    if (guardado.subsMot && typeof guardado.subsMot === 'object') db.subsMot = guardado.subsMot;
    ultimoKv.subs = JSON.stringify(db.subs);
    ultimoKv.subsMot = JSON.stringify(db.subsMot);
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
  prune();
  webpush.setVapidDetails(VAPID_SUBJECT, vapid.publicKey, vapid.privateKey);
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
  for (const k of ['subs', 'subsMot']) {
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
const ADMIN_TOKEN = crypto.createHmac('sha256', SECRET).update('admin').digest('hex');

function safeEq(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}
function getCookie(req, name) {
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return '';
}
function requireAdmin(req, res, next) {
  if (safeEq(getCookie(req, 'adm'), ADMIN_TOKEN)) return next();
  res.status(401).json({ erro: 'nao_autorizado' });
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
const clients = new Set();
function broadcast(evento, dados) {
  const msg = `event: ${evento}\ndata: ${JSON.stringify(dados)}\n\n`;
  for (const r of clients) r.write(msg);
}
setInterval(() => { for (const r of clients) r.write(': ping\n\n'); }, 25000);

async function notificar({ titulo, corpo, tag, prioridade }) {
  const payload = JSON.stringify({ title: titulo, body: corpo, tag, url: '/admin' });
  const mortas = [];
  await Promise.all(db.subs.map(async (s) => {
    // urgency "high" = entrega imediata (acorda o celular); TTL 24 h = se o aparelho estiver desligado/sem sinal, o aviso espera até 24 h
    try { await webpush.sendNotification(s, payload, { TTL: 86400, urgency: 'high' }); }
    catch (e) { if ([401, 403, 404, 410].includes(e.statusCode)) mortas.push(s.endpoint); }
  }));
  if (mortas.length) { db.subs = db.subs.filter(s => !mortas.includes(s.endpoint)); save(); }

  if (NTFY_TOPIC) {
    try {
      await fetch('https://ntfy.sh/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          topic: NTFY_TOPIC, title: titulo, message: corpo,
          priority: 5,                                   // urgente: som alto, vibração longa, pode furar o "Não perturbe"
          tags: ['rotating_light', 'truck'],
          click: (PUBLIC_URL || '') ? PUBLIC_URL + '/admin' : undefined
        })
      });
    } catch (e) { console.error('ntfy falhou:', e.message); }
  }
}

/* Aviso no celular do motorista (liberado para descarga / recebimento finalizado) */
async function notificarMotorista(id, { titulo, corpo }) {
  const s = db.subsMot[id];
  if (!s) return;
  try {
    await webpush.sendNotification(s, JSON.stringify({ title: titulo, body: corpo, tag: 'motorista-' + id, url: '/' }), { TTL: 86400, urgency: 'high' });
  } catch (e) {
    if ([401, 403, 404, 410].includes(e.statusCode)) { delete db.subsMot[id]; save(); }
  }
}

/* ---------- App ---------- */
const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '20kb' }));
/* Localiza as telas: aceita a pasta "public" ou os arquivos soltos na raiz */
const ARQUIVOS_PUBLICOS = ['index.html', 'admin.html', 'sw.js', 'manifest.json', 'manifest-admin.json', 'icon-192.png', 'icon-512.png'];
// ordem: arquivos soltos na raiz (mais atualizados no GitHub) > pasta public > portaria-descarga/public (cópia antiga)
const PUBLIC_DIR = [__dirname, path.join(__dirname, 'public'), path.join(__dirname, 'portaria-descarga', 'public')]
  .find(d => fs.existsSync(path.join(d, 'index.html')));
if (!PUBLIC_DIR) {
  console.error('ERRO: não encontrei os arquivos das telas (index.html, admin.html...).');
  process.exit(1);
}
console.log('Telas servidas de:', PUBLIC_DIR);
if (PUBLIC_DIR === __dirname) {
  // arquivos soltos na raiz: libera só a lista acima (nunca server.js, package.json ou dados)
  ARQUIVOS_PUBLICOS.forEach(n => app.get('/' + n, (req, res) => res.sendFile(path.join(__dirname, n))));
} else {
  app.use(express.static(PUBLIC_DIR));
}
app.get('/', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'index.html')));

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

/* Motorista: cadastra a chegada */
app.post('/api/chegadas', limiter(10, 10 * 60 * 1000), (req, res) => {
  const b = req.body || {};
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

  // confirma que o aparelho está nos arredores da loja
  let distanciaM = null;
  if (RAIO_M > 0) {
    const lat = Number(b.lat), lon = Number(b.lon), prec = Number(b.precisao);
    if (b.lat == null || b.lon == null || !isFinite(lat) || !isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
      return res.status(400).json({ erro: 'Não foi possível confirmar sua localização. Ative a localização do celular e permita o acesso ao site.' });
    }
    if (isFinite(prec) && prec > PRECISAO_MAX_M) {
      return res.status(400).json({ erro: 'Sinal de GPS fraco. Ative a localização precisa, vá para um local aberto e tente de novo.' });
    }
    distanciaM = Math.round(distanciaMetros(lat, lon, LOJA_LAT, LOJA_LON));
    if (distanciaM > RAIO_M) {
      const dist = distanciaM >= 1000 ? (distanciaM / 1000).toFixed(1).replace('.', ',') + ' km' : distanciaM + ' m';
      return res.status(403).json({ erro: `Você precisa estar na guarita da loja para avisar a chegada. Você está a cerca de ${dist} da loja.` });
    }
  }

  // evita cadastro duplicado da mesma placa enquanto ainda está na fila
  const existente = db.chegadas.find(c => c.placa === placa && ATIVOS.includes(c.status)
    && Date.now() - new Date(c.chegadaEm).getTime() < 12 * 3600 * 1000);
  if (existente) return res.json(visaoPublica(existente));

  const c = {
    id: crypto.randomBytes(12).toString('hex'),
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
  broadcast('chegada', c);
  notificar({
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
    broadcast('atualizacao', c);
    notificar({
      titulo: '⚠️ Motorista foi embora',
      corpo: `${c.motorista} (${c.fornecedor}, placa ${c.placa}) não esperou descarregar e saiu do supermercado.`,
      tag: 'saida-' + c.id,
      prioridade: 5
    });
  }
  res.json(visaoPublica(c));
});

/* Faturamento */
app.post('/api/login', limiter(10, 15 * 60 * 1000), (req, res) => {
  const senha = (req.body && req.body.senha) || '';
  if (!safeEq(senha, ADMIN_PASSWORD)) return res.status(401).json({ erro: 'Senha incorreta.' });
  const seguro = req.secure ? '; Secure' : '';
  res.setHeader('Set-Cookie', `adm=${ADMIN_TOKEN}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${60 * 60 * 24 * 90}${seguro}`);
  res.json({ ok: true });
});

app.post('/api/logout', (req, res) => {
  res.setHeader('Set-Cookie', 'adm=; HttpOnly; Path=/; Max-Age=0');
  res.json({ ok: true });
});

app.get('/api/chegadas', requireAdmin, (req, res) => {
  // histórico completo, sem limite de dias (mais recentes primeiro)
  res.json(db.chegadas.slice().sort((a, b) => b.chegadaEm.localeCompare(a.chegadaEm)));
});

app.post('/api/chegadas/:id/status', requireAdmin, (req, res) => {
  const c = db.chegadas.find(x => x.id === req.params.id);
  if (!c) return res.status(404).json({ erro: 'nao_encontrado' });
  const novo = req.body && req.body.status;
  if (!['tratativa', 'descarregando', 'finalizado'].includes(novo)) return res.status(400).json({ erro: 'status_invalido' });
  if (c.status === 'desistiu') return res.status(409).json({ erro: 'O motorista já foi embora.' });
  if (c.status === 'finalizado') return res.status(409).json({ erro: 'Este recebimento já foi finalizado.' });
  if (novo === 'tratativa' && c.status !== 'aguardando') return res.status(409).json({ erro: 'Só dá para marcar "nota em tratativa" de quem está aguardando.' });
  c.status = novo;
  c[{ tratativa: 'tratativaEm', descarregando: 'liberadoEm', finalizado: 'finalizadoEm' }[novo]] = new Date().toISOString();
  dirty.add(c.id);
  save();
  broadcast('atualizacao', c);
  if (novo === 'tratativa') {
    notificarMotorista(c.id, { titulo: '📋 Notas em tratativa', corpo: 'Estamos trabalhando nas suas notas fiscais para seguir com o recebimento. Continue aguardando.' });
  } else if (novo === 'descarregando') {
    notificarMotorista(c.id, { titulo: '✅ Liberado para descarga', corpo: 'Siga as orientações da equipe de recebimento.' });
  } else {
    notificarMotorista(c.id, { titulo: '🏁 Recebimento finalizado', corpo: 'Obrigado! Boa viagem.' }).then(() => { delete db.subsMot[c.id]; save(); });
  }
  res.json(c);
});

/* Faturamento: recado de uma via para o motorista (ele só lê; não existe resposta nem conversa) */
app.post('/api/chegadas/:id/recado', requireAdmin, (req, res) => {
  const c = db.chegadas.find(x => x.id === req.params.id);
  if (!c) return res.status(404).json({ erro: 'nao_encontrado' });
  if (!ATIVOS.includes(c.status)) return res.status(409).json({ erro: 'O motorista já saiu ou o recebimento terminou.' });
  const texto = String((req.body && req.body.texto) || '').replace(/\r/g, '').trim().slice(0, 500);
  if (texto) { c.recado = texto; c.recadoEm = new Date().toISOString(); }
  else { delete c.recado; delete c.recadoEm; }
  dirty.add(c.id);
  save();
  broadcast('atualizacao', c);
  if (texto) notificarMotorista(c.id, { titulo: '📢 Recado do faturamento', corpo: texto.slice(0, 140) });
  res.json(c);
});

app.get('/api/events', requireAdmin, (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  res.write('retry: 3000\n\n');
  clients.add(res);
  req.on('close', () => clients.delete(res));
});

app.get('/api/push/key', requireAdmin, (req, res) => res.json({ key: vapid.publicKey }));

app.post('/api/push/subscribe', requireAdmin, (req, res) => {
  const s = req.body;
  if (!s || !s.endpoint || !s.keys) return res.status(400).json({ erro: 'inscricao_invalida' });
  db.subs = db.subs.filter(x => x.endpoint !== s.endpoint);
  db.subs.push(s);
  save();
  res.json({ ok: true, aparelhos: db.subs.length });
});

app.post('/api/push/teste', requireAdmin, async (req, res) => {
  await notificar({ titulo: '✅ Teste de notificação', corpo: 'Está funcionando neste aparelho.', tag: 'teste' });
  res.json({ ok: true });
});

/* QR Code que o motorista escaneia */
app.get('/api/qr', requireAdmin, async (req, res) => {
  const url = PUBLIC_URL || `${req.protocol}://${req.get('host')}`;
  const svg = await QRCode.toString(url + '/', { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
  res.json({ url: url + '/', svg });
});

app.get('/admin', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'admin.html')));

carregarDados()
  .then(() => app.listen(PORT, () => console.log(`Portaria rodando na porta ${PORT}`)))
  .catch(e => { console.error('ERRO ao iniciar (dados):', e.message); process.exit(1); });
