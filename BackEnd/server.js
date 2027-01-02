require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const http = require('http');
const { Server } = require('socket.io');
const { Pool } = require('pg');
const { hasSwear, hasLink, isRussian } = require('./slova'); // лайка й посилання в чаті та бронюваннях
const TelegramBot = require('./tg'); // свій легкий клієнт Telegram без вразливих залежностей
const cron = require('node-cron');
const webpush = require('web-push');
const axios = require('axios');
const crypto = require('crypto');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });

/* ================= ENV ================= */
const PORT = process.env.PORT || 10000;
const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const DATABASE_URL = process.env.DATABASE_URL;
const OWNER_CHAT_ID = process.env.OWNER_CHAT_ID;
const ADMIN_CHAT_ID = process.env.ADMIN_CHAT_ID;
const SITE_URL = process.env.SITE_URL;
const GOOGLE_CLIENT_ID = (process.env.GOOGLE_CLIENT_ID || '').trim(); // для входу через Google (необовʼязково)

/* ================= ROLES ================= */
const isOwner = (id) => id.toString() === OWNER_CHAT_ID;
const isAdmin = (id) =>
  id.toString() === OWNER_CHAT_ID || id.toString() === ADMIN_CHAT_ID;


/* ================= SECURITY ================= */
// Жодна несподівана помилка в async-коді не має валити сервер
process.on('unhandledRejection', (err) => {
  console.error('Необроблена помилка (сервер продовжує працювати):', err);
});

app.disable('x-powered-by');
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

// Сайти, яким дозволено звертатись до API. Додати ще: ALLOWED_ORIGINS=https://a.com,https://b.com
const normOrigin = (o) => { try { return new URL(o).origin; } catch { return ''; } };
const ALLOWED_ORIGINS = new Set(
  [
    'https://level-vr-club.vn.ua',
    'https://www.level-vr-club.vn.ua',
    'https://level-vr-club.onrender.com',
    SITE_URL,
    ...(process.env.ALLOWED_ORIGINS || '').split(',')
  ].map((o) => normOrigin((o || '').trim())).filter(Boolean)
);
const isAllowedOrigin = (origin) =>
  !origin || ALLOWED_ORIGINS.has(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);

// Android-застосунок у Google Play (TWA): Google перевіряє, що сайт довіряє застосунку.
// На Render: TWA_PACKAGE=ua.vn.levelvrclub.app і TWA_SHA256=AA:BB:… (відбиток ключа з Play Console → «Цілісність застосунку»; кілька — через кому)
app.get('/.well-known/assetlinks.json', (req, res) => {
  const pkg = (process.env.TWA_PACKAGE || 'ua.vn.levelvrclub.app').trim();
  const fps = (process.env.TWA_SHA256 || '').split(',').map((x) => x.trim().toUpperCase()).filter((x) => /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(x));
  res.set('Cache-Control', 'public, max-age=300');
  res.json(fps.length ? [{ relation: ['delegate_permission/common.handle_all_urls'], target: { namespace: 'android_app', package_name: pkg, sha256_cert_fingerprints: fps } }] : []);
});
app.use(cors({ origin: (origin, cb) => cb(null, isAllowedOrigin(origin)) }));
app.use(express.json({ limit: '20kb' }));
// Маніфест застосунку з новорічними іконками: у грудні на нього перемикає bg.js. Решта полів — зі звичайного
app.get('/manifest-ny.webmanifest', async (req, res) => {
  const m = JSON.parse(await require('fs').promises.readFile(path.join(__dirname, '../FrondEnd/manifest.webmanifest'), 'utf8'));
  m.icons.forEach((i) => { i.src = i.src.replace('/icons/', '/icons/ny/'); });
  res.type('application/manifest+json').send(JSON.stringify(m));
});
// Картинки й шрифти браузер тримає тиждень; HTML, CSS і JS щоразу звіряє з сервером (ETag)
app.use(express.static(path.join(__dirname, '../FrondEnd'), {
  setHeaders(res, filePath) {
    if (/\.(?:png|jpe?g|webp|avif|gif|svg|ico|woff2?)$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'public, max-age=604800');
    }
  }
}));

/* ================= IGDB (TWITCH) API SETUP ================= */
const TWITCH_CLIENT_ID = process.env.TWITCH_CLIENT_ID;
const TWITCH_CLIENT_SECRET = process.env.TWITCH_CLIENT_SECRET;
let igdbAccessToken = null;

async function getIgdbToken() {
    if (igdbAccessToken) return igdbAccessToken;
    try {
        const res = await axios.post(`https://id.twitch.tv/oauth2/token?client_id=${TWITCH_CLIENT_ID}&client_secret=${TWITCH_CLIENT_SECRET}&grant_type=client_credentials`);
        igdbAccessToken = res.data.access_token;
        return igdbAccessToken;
    } catch (err) {
        console.error("Помилка отримання токена Twitch:", err.message);
        return null;
    }
}

/* ================= BOT ================= */
const bot = new TelegramBot(TOKEN, { polling: true });

/* ================= DB ================= */
const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  connectionTimeoutMillis: 15000 // усі з'єднання зайняті — помилка, а не вічне очікування
});

(async () => {
  const client = await pool.connect();
  
  // Таблиця замовлень (вже є)
  await client.query(`
    CREATE TABLE IF NOT EXISTS bookings (
      id SERIAL PRIMARY KEY,
      name TEXT,
      phone TEXT,
      booking_date TEXT,
      booking_time TEXT,
      total_price NUMERIC,
      cart_details JSONB,
      comment TEXT,
      client_chat_id TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);

  await client.query(`CREATE INDEX IF NOT EXISTS idx_bookings_date ON bookings (booking_date)`);

  // Секретний токен для привʼязки клієнта до замовлення через Telegram-бота
  await client.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS claim_token TEXT`);

  // Акаунти клієнтів (вхід через Telegram або Google) та їхні сесії
  await client.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      telegram_id TEXT UNIQUE,
      google_sub TEXT UNIQUE,
      email TEXT,
      name TEXT,
      username TEXT,
      phone TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      last_login_at TIMESTAMP
    );
  `);
  await client.query(`
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      expires_at TIMESTAMP NOT NULL
    );
  `);
  await client.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS user_id INTEGER`);
  await client.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS confirmed BOOLEAN DEFAULT FALSE`);
  await client.query(`CREATE INDEX IF NOT EXISTS idx_bookings_user ON bookings (user_id)`);
  // Сповіщення застосунку на телефоні (Web Push)
  await client.query(`
    CREATE TABLE IF NOT EXISTS push_subs (
      id SERIAL PRIMARY KEY,
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      endpoint TEXT UNIQUE NOT NULL,
      sub JSONB NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await client.query(`CREATE INDEX IF NOT EXISTS idx_push_user ON push_subs (user_id)`);
  await client.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS is_test BOOLEAN DEFAULT FALSE`);
  // Зашифровані копії даних програми PS Клуб (на випадок, якщо комп'ютер у клубі зламається)
  await client.query(`CREATE TABLE IF NOT EXISTS club_backups (id SERIAL PRIMARY KEY, created_at TIMESTAMP DEFAULT NOW(), size INTEGER, meta TEXT, data TEXT NOT NULL)`);
  // Турніри й події
  await client.query(`CREATE TABLE IF NOT EXISTS events (id SERIAL PRIMARY KEY, kind TEXT NOT NULL DEFAULT 'tournament', title TEXT NOT NULL, ev_date TEXT NOT NULL, ev_time TEXT NOT NULL, end_time TEXT,
    fee INTEGER NOT NULL DEFAULT 0, prize TEXT, slots INTEGER NOT NULL DEFAULT 0, info TEXT, active BOOLEAN NOT NULL DEFAULT TRUE, created_at TIMESTAMP DEFAULT NOW())`);
  // Скільки приставок подія займає на свій час (бронь існує лише разом із подією)
  await client.query(`ALTER TABLE events ADD COLUMN IF NOT EXISTS hold_ps5 INTEGER NOT NULL DEFAULT 0`);
  await client.query(`ALTER TABLE events ADD COLUMN IF NOT EXISTS hold_vip INTEGER NOT NULL DEFAULT 0`);
  // «Провести» натиснули для цієї дати й часу: програма в клубі сама вмикає приставки
  await client.query(`ALTER TABLE events ADD COLUMN IF NOT EXISTS started TEXT`);
  await client.query(`CREATE TABLE IF NOT EXISTS event_regs (event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT, phone TEXT, created_at TIMESTAMP DEFAULT NOW(), PRIMARY KEY (event_id, user_id))`);
  // Сітка турніру: один стан на всіх (програма в клубі, телефон адміна, застосунок гравців)
  await client.query(`CREATE TABLE IF NOT EXISTS event_tours (event_id INTEGER PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE, state TEXT NOT NULL, updated_at TIMESTAMP DEFAULT NOW())`);
  // Бонуси і запрошення друзів
  await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS ref_code TEXT UNIQUE`);
  await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS referred_by INTEGER`);
  await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS referral_state TEXT`);
  await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS bonus_warned_at TIMESTAMP`);
  await client.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS bonus_used INTEGER DEFAULT 0`);
  await client.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS deposit INTEGER DEFAULT 0`);
  await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS off_until TIMESTAMPTZ`);
  await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS phone_verified BOOLEAN DEFAULT FALSE`); // номер підтверджено кнопкою «Поділитися номером» у Telegram
  // Запит відгуку після гри в клубі (Telegram): оцінка 1–5, коментар
  await client.query(`
    CREATE TABLE IF NOT EXISTS reviews (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL,
      chat_id TEXT NOT NULL,
      note TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      send_at TIMESTAMPTZ NOT NULL,
      sent_at TIMESTAMPTZ,
      rating INTEGER,
      rated_at TIMESTAMPTZ,
      comment TEXT,
      awaiting BOOLEAN DEFAULT FALSE
    );
  `);
  await client.query(`CREATE INDEX IF NOT EXISTS idx_reviews_user ON reviews (user_id)`);
  // Старі бронювання лишаються з NULL: бали за візити до запуску бонусів не нараховуються
  await client.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS bonus_state TEXT`);
  await client.query(`ALTER TABLE bookings ALTER COLUMN bonus_state SET DEFAULT 'new'`);
  await client.query(`
    CREATE TABLE IF NOT EXISTS bonus_tx (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL,
      amount INTEGER NOT NULL,
      kind TEXT NOT NULL,
      booking_id INTEGER,
      note TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await client.query(`CREATE INDEX IF NOT EXISTS idx_bonus_tx_user ON bonus_tx (user_id)`);
  // Обміняні на бали години гри: код показують адміну, програма списує при оплаті
  await client.query(`
    CREATE TABLE IF NOT EXISTS bonus_vouchers (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL,
      kind TEXT NOT NULL,
      points INTEGER NOT NULL,
      code TEXT NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      expires_at TIMESTAMP NOT NULL,
      used_at TIMESTAMP,
      used_ref TEXT,
      used_note TEXT,
      refunded BOOLEAN DEFAULT FALSE
    );
  `);
  await client.query(`CREATE INDEX IF NOT EXISTS idx_bonus_vouchers_user ON bonus_vouchers (user_id)`);
  await client.query(`ALTER TABLE bonus_vouchers ADD COLUMN IF NOT EXISTS hours INTEGER DEFAULT 1`);
  // Нагороди за турніри: кожна призова година — окремий рядок у bonus_vouchers (kind = 'prize'), щоб грати по одній
  await client.query(`ALTER TABLE bonus_vouchers ADD COLUMN IF NOT EXISTS award_id INTEGER`);
  await client.query(`CREATE TABLE IF NOT EXISTS event_awards (id SERIAL PRIMARY KEY, event_id INTEGER NOT NULL, place SMALLINT NOT NULL, user_id INTEGER NOT NULL, title TEXT NOT NULL,
    hours INTEGER NOT NULL DEFAULT 0, points INTEGER NOT NULL DEFAULT 0, given_by TEXT, created_at TIMESTAMP DEFAULT NOW(), expires_at TIMESTAMP NOT NULL, UNIQUE (event_id, place), UNIQUE (event_id, user_id))`);
  await client.query(`CREATE INDEX IF NOT EXISTS idx_users_referred_by ON users (referred_by)`);
  // День народження (лише день і місяць, 'MM-DD'), участь у рейтингу, скільки разів клієнт сам переносив бронь
  await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS birthday TEXT`);
  await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS birthday_set_at TIMESTAMP`);
  await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS in_rating BOOLEAN NOT NULL DEFAULT FALSE`);
  await client.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS moves INTEGER NOT NULL DEFAULT 0`);
  // Налаштування, які власник міняє з адмін-панелі (ціни, акції)
  await client.query(`CREATE TABLE IF NOT EXISTS site_settings (key TEXT PRIMARY KEY, value JSONB NOT NULL, updated_at TIMESTAMPTZ DEFAULT NOW())`);
  await loadSettings(client);
  // Хто не прийшов: окремо від бронювань, бо програма клубу таку бронь видаляє
  await client.query(`CREATE TABLE IF NOT EXISTS noshows (id SERIAL PRIMARY KEY, tail TEXT NOT NULL, booking_id INTEGER, game_date TEXT, created_at TIMESTAMPTZ DEFAULT NOW(), UNIQUE (booking_id, game_date, tail))`);
  await client.query(`CREATE INDEX IF NOT EXISTS idx_noshows_tail ON noshows (tail)`);
  const nsSeed = await client.query(`INSERT INTO site_settings (key, value) VALUES ('noshows_seeded', 'true') ON CONFLICT (key) DO NOTHING RETURNING key`);
  if (nsSeed.rows.length) {
    await client.query(`INSERT INTO noshows (tail, booking_id, game_date) SELECT ${PHONE_TAIL_SQL}, id, booking_date FROM bookings
      WHERE bonus_state = 'noshow' AND LENGTH(${PHONE_TAIL_SQL}) = 9 ON CONFLICT DO NOTHING`);
  }
  // Що й коли просили в листі очікування (без імен): видно, де бракує місць
  await client.query(`CREATE TABLE IF NOT EXISTS wait_log (id SERIAL PRIMARY KEY, wait_date TEXT NOT NULL, wait_time TEXT NOT NULL, what TEXT NOT NULL, created_at TIMESTAMPTZ DEFAULT NOW())`);
  // Подарункові сертифікати: value — годин або гривень, left_value — скільки лишилося
  await client.query(`CREATE TABLE IF NOT EXISTS gift_certs (id SERIAL PRIMARY KEY, code TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, value INTEGER NOT NULL, left_value INTEGER NOT NULL,
    note TEXT, created_by TEXT, created_at TIMESTAMPTZ DEFAULT NOW(), expires_at TIMESTAMPTZ NOT NULL, voided BOOLEAN NOT NULL DEFAULT FALSE)`);
  await client.query(`CREATE TABLE IF NOT EXISTS cert_uses (id SERIAL PRIMARY KEY, cert_id INTEGER NOT NULL REFERENCES gift_certs(id) ON DELETE CASCADE, value INTEGER NOT NULL, by_name TEXT, used_at TIMESTAMPTZ DEFAULT NOW())`);
  for (const t of ['gift_certs', 'cert_uses']) {
    await client.query(`ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS ref TEXT`);
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS ${t}_ref ON ${t} (ref)`);
  }
  // Новини й акції в Telegram — лише тим, хто сам погодився
  await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS news_ok BOOLEAN NOT NULL DEFAULT FALSE`);
  await client.query(`CREATE TABLE IF NOT EXISTS broadcasts (id SERIAL PRIMARY KEY, body TEXT NOT NULL, by_name TEXT, total INTEGER NOT NULL DEFAULT 0, sent INTEGER NOT NULL DEFAULT 0, done BOOLEAN NOT NULL DEFAULT FALSE, created_at TIMESTAMPTZ DEFAULT NOW())`);
  // Переможці рейтингу: один рядок на місяць, щоб приз не видати двічі
  await client.query(`CREATE TABLE IF NOT EXISTS rating_prizes (month TEXT PRIMARY KEY, user_id INTEGER, points INTEGER NOT NULL DEFAULT 0, created_at TIMESTAMP DEFAULT NOW())`);
  // Лист очікування: клієнт просить написати, коли на цей час звільниться місце
  await client.query(`CREATE TABLE IF NOT EXISTS waitlist (id SERIAL PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    wait_date TEXT NOT NULL, wait_time TEXT NOT NULL, cart JSONB NOT NULL, created_at TIMESTAMP DEFAULT NOW(), notified_at TIMESTAMP, UNIQUE (user_id, wait_date, wait_time))`);
  // Чат з адміністратором: гість має ключ у браузері, у базі лежить лише його відбиток
  await client.query(`CREATE TABLE IF NOT EXISTS chats (id SERIAL PRIMARY KEY, user_id INTEGER UNIQUE REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT UNIQUE, name TEXT NOT NULL DEFAULT '', created_at TIMESTAMPTZ DEFAULT NOW(), last_at TIMESTAMPTZ DEFAULT NOW())`);
  await client.query(`CREATE TABLE IF NOT EXISTS chat_msgs (id SERIAL PRIMARY KEY, chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE, staff BOOLEAN NOT NULL,
    author TEXT, text TEXT NOT NULL, seen BOOLEAN NOT NULL DEFAULT FALSE, ckey TEXT, created_at TIMESTAMPTZ DEFAULT NOW(), UNIQUE (chat_id, ckey))`);
  // Клієнт закрив чат: усе до closed_to він більше не бачить, а в адміна переписка лишається з позначкою (sys)
  await client.query('ALTER TABLE chats ADD COLUMN IF NOT EXISTS closed_to INTEGER NOT NULL DEFAULT 0');
  await client.query('ALTER TABLE chat_msgs ADD COLUMN IF NOT EXISTS sys BOOLEAN NOT NULL DEFAULT FALSE');
  // Заблокований чат: клієнт більше не може писати. Заблокований номер: не може бронювати онлайн
  await client.query('ALTER TABLE chats ADD COLUMN IF NOT EXISTS blocked BOOLEAN NOT NULL DEFAULT FALSE');
  await client.query(`CREATE TABLE IF NOT EXISTS phone_blocks (tail TEXT PRIMARY KEY, phone TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', author TEXT NOT NULL DEFAULT '', created_at TIMESTAMPTZ DEFAULT NOW())`);
  // Відвідувачі сайту: лише кількість за годину, без жодних даних про людину
  await client.query(`CREATE TABLE IF NOT EXISTS site_visits (day TEXT NOT NULL, hour SMALLINT NOT NULL, page TEXT NOT NULL, src TEXT NOT NULL, phone BOOLEAN NOT NULL,
    views INTEGER NOT NULL DEFAULT 0, people INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, hour, page, src, phone))`);
  // Нотатки адміна про клієнта (клієнт = останні 9 цифр телефону)
  await client.query(`
    CREATE TABLE IF NOT EXISTS client_notes (
      phone_tail TEXT PRIMARY KEY,
      note TEXT NOT NULL DEFAULT '',
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // НОВА ТАБЛИЦЯ ДЛЯ ІГОР
  await client.query(`
    CREATE TABLE IF NOT EXISTS games (
      id SERIAL PRIMARY KEY,
      title TEXT,
      platform TEXT,
      description TEXT,
      image_url TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);
  
  // Скільки разів переклад опису гри не вдався (щоб не пробувати безкінечно)
  await client.query(`ALTER TABLE games ADD COLUMN IF NOT EXISTS translate_tries INTEGER DEFAULT 0`);

  client.release();
})();


/* ================= GAMES HELPERS ================= */
async function gameExistsByTitle(title) {
  if (!title) return false;
  const result = await pool.query(
    'SELECT id FROM games WHERE LOWER(TRIM(title)) = LOWER(TRIM($1)) LIMIT 1',
    [String(title)]
  );
  return result.rows.length > 0;
}

// Лапки й зворотні слеші в назві не мають ламати запит до IGDB
function escapeIgdbQuery(str) {
  return String(str).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

// Наскільки назва гри з IGDB відповідає введеному запиту. Менше значення = кращий збіг.
function scoreGameMatch(name, query) {
  const n = (name || '').toLowerCase().trim();
  const q = (query || '').toLowerCase().trim();
  if (!n || !q) return 99;
  if (n === q) return 0;
  if (n.startsWith(q)) return 1;
  if (n.includes(q)) return 2;

  const qTokens = q.split(/\s+/).filter(Boolean);
  const overlap = qTokens.filter(t => n.includes(t)).length;
  return 10 - overlap;
}

function sortGamesByRelevance(list, query, nameField = 'name') {
  return [...list].sort(
    (a, b) => scoreGameMatch(a[nameField], query) - scoreGameMatch(b[nameField], query)
  );
}

// Пошук у IGDB: повертає ігри, відсортовані за схожістю назви. Кидає помилку 'IGDB_AUTH', якщо немає токена.
async function searchIgdb(query, limit) {
  const token = await getIgdbToken();
  if (!token) throw new Error('IGDB_AUTH');

  try {
    const response = await axios({
      url: 'https://api.igdb.com/v4/games',
      method: 'POST',
      headers: {
        'Accept': 'application/json',
        'Client-ID': TWITCH_CLIENT_ID,
        'Authorization': `Bearer ${token}`
      },
      data: `search "${escapeIgdbQuery(query)}"; fields name, summary, platforms.name, cover.url; limit ${limit};`
    });
    return sortGamesByRelevance(Array.isArray(response.data) ? response.data : [], query, 'name');
  } catch (err) {
    if (err.response && err.response.status === 401) igdbAccessToken = null; // токен прострочився: наступного разу візьмемо новий
    throw err;
  }
}

// Запис IGDB -> гра для нашого каталогу. image_url порожній, якщо обкладинки немає (сайт покаже заглушку).
function igdbToGame(game) {
  const platformsFull = game.platforms ? game.platforms.map(p => p.name).join(', ') : 'Невідомо';
  let platform = 'Console';
  if (platformsFull.includes('PlayStation 5')) platform = 'PS5';
  else if (platformsFull.includes('PlayStation 4')) platform = 'PS4';
  else if (platformsFull.includes('PC')) platform = 'PC';
  else if (platformsFull.includes('VR')) platform = 'VR';

  const summary = String(game.summary || 'Опис відсутній.');
  return {
    title: String(game.name || '').trim(),
    platform,
    platformsFull,
    description: summary.length > 500 ? summary.substring(0, 500) + '...' : summary,
    image_url: game.cover && game.cover.url ? 'https:' + game.cover.url.replace('t_thumb', 't_1080p') : ''
  };
}

/* ================= ПЕРЕКЛАД ОПИСІВ ІГОР УКРАЇНСЬКОЮ ================= */
// IGDB віддає описи англійською. Перекладаємо їх безкоштовним сервісом MyMemory:
// без реєстрації до 5000 символів на добу, з поштою в TRANSLATE_EMAIL до 50000.
// Якщо переклад недоступний, опис лишається англійською, а фонова задача спробує пізніше.
const TRANSLATE_EMAIL = (process.env.TRANSLATE_EMAIL || '').trim();
const TRANSLATE_MAX_TRIES = 3;
const hasCyrillic = (t) => /[А-Яа-яІіЇїЄєҐґ]/.test(String(t || ''));

const decodeEntities = (t) => String(t)
  .replace(/&#(\d+);/g, (m, n) => String.fromCodePoint(Number(n)))
  .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

// Сервіс приймає до 500 байт за запит: ріжемо текст по реченнях, а надто довгі речення по словах
function splitForTranslate(text, maxBytes = 450) {
  const bytes = (v) => Buffer.byteLength(v, 'utf8');
  const parts = [];
  let cur = '';
  const push = (piece) => {
    if (!piece) return;
    const next = cur ? `${cur} ${piece}` : piece;
    if (bytes(next) <= maxBytes) { cur = next; return; }
    if (cur) { parts.push(cur); cur = ''; }
    if (bytes(piece) <= maxBytes) { cur = piece; return; }
    for (const word of piece.split(/\s+/)) {
      const w = bytes(word) > maxBytes ? Buffer.from(word, 'utf8').subarray(0, maxBytes).toString('utf8').replace(/�+$/, '') : word;
      const n = cur ? `${cur} ${w}` : w;
      if (bytes(n) <= maxBytes) cur = n; else { parts.push(cur); cur = w; }
    }
  };
  String(text).split(/(?<=[.!?])\s+/).forEach(push);
  if (cur) parts.push(cur);
  return parts;
}

// Повертає { text } або { error: 'skip' | 'unavailable' | 'bad' }
//  skip        — перекладати нічого (порожньо або вже українською)
//  unavailable — сервіс не відповів або вичерпано добовий ліміт: варто спробувати пізніше
//  bad         — сервіс відповів, але українського тексту не дав
async function translateToUk(text) {
  const src = String(text || '').trim();
  if (!src || hasCyrillic(src)) return { error: 'skip' };

  const out = [];
  for (const part of splitForTranslate(src)) {
    let data;
    try {
      const r = await axios.get('https://api.mymemory.translated.net/get', {
        params: { q: part, langpair: 'en|uk', ...(TRANSLATE_EMAIL ? { de: TRANSLATE_EMAIL } : {}) },
        timeout: 8000
      });
      data = r.data || {};
    } catch (e) {
      return { error: 'unavailable' };
    }
    const t = data.responseData && data.responseData.translatedText;
    if (Number(data.responseStatus) !== 200 || typeof t !== 'string' || /MYMEMORY WARNING|QUERY LENGTH LIMIT/i.test(t)) {
      return { error: 'unavailable' };
    }
    out.push(decodeEntities(t).trim());
  }

  const joined = out.join(' ').replace(/\s+/g, ' ').trim();
  if (!joined || !hasCyrillic(joined)) return { error: 'bad' };
  return { text: joined.slice(0, 800) };
}

// Фонова задача: потроху перекладає описи ігор, які досі англійською (старі ігри або день без ліміту)
let translatingGames = false;
async function translatePendingGames(limit = 5) {
  if (translatingGames) return { translated: 0, left: null };
  translatingGames = true;
  let translated = 0;
  try {
    const rows = await pool.query(
      `SELECT id, description FROM games
        WHERE COALESCE(description, '') <> '' AND description !~ '[А-Яа-яІіЇїЄєҐґ]' AND COALESCE(translate_tries, 0) < $1
        ORDER BY id DESC LIMIT $2`,
      [TRANSLATE_MAX_TRIES, limit]
    );
    for (const g of rows.rows) {
      const r = await translateToUk(g.description);
      if (r.text) {
        // опис міг змінитися, поки ми перекладали: оновлюємо лише якщо він той самий
        const u = await pool.query('UPDATE games SET description = $1 WHERE id = $2 AND description = $3', [r.text, g.id, g.description]);
        translated += u.rowCount;
      } else if (r.error === 'unavailable') {
        break; // ліміт або збій сервісу: наступна спроба за годину
      } else {
        await pool.query('UPDATE games SET translate_tries = COALESCE(translate_tries, 0) + 1 WHERE id = $1', [g.id]);
      }
    }
  } catch (e) {
    console.error('Помилка перекладу описів ігор:', e.message);
  } finally {
    translatingGames = false;
  }
  return { translated };
}
cron.schedule('17 * * * *', () => { translatePendingGames(); });
setTimeout(() => { translatePendingGames(); }, 60 * 1000).unref(); // і одразу після запуску сервера

/* ================= ONLINE ================= */
let onlineUsers = 0;
io.on('connection', (socket) => {
  onlineUsers++;
  socket.on('disconnect', () => onlineUsers--);
});

/* ================= ROUTE ================= */
app.get('/', (req, res) => res.send('Server OK'));

/* ================= START ================= */
bot.onText(/\/start(?: (.*))?/, async (msg, match) => {
  const chatId = msg.chat.id;
  const payload = match[1];

  try {
    if (payload && payload.startsWith('login_')) {
      return await handleLoginStart(msg, payload.slice(6));
    }

    if (payload && payload.startsWith('order_')) {
      // Формат: order_<id>_<секретний токен із відповіді сервера>
      const [, idStr, token] = payload.split('_');

      if (!/^\d{1,9}$/.test(idStr || '') || !/^[0-9a-f]{16}$/.test(token || '')) {
        return bot.sendMessage(chatId, '⚠️ Посилання недійсне або застаріло. Якщо ви щойно створили бронювання, зверніться до адміністратора.');
      }

      const found = await pool.query('SELECT claim_token FROM bookings WHERE id=$1', [Number(idStr)]);
      const saved = found.rows[0] && found.rows[0].claim_token;
      const ok = saved && saved.length === token.length &&
        crypto.timingSafeEqual(Buffer.from(saved), Buffer.from(token));

      if (!ok) {
        return bot.sendMessage(chatId, '⚠️ Посилання недійсне або застаріло. Якщо ви щойно створили бронювання, зверніться до адміністратора.');
      }

      await pool.query('UPDATE bookings SET client_chat_id=$1 WHERE id=$2', [chatId, Number(idStr)]);
      bot.sendMessage(chatId, `✅ Ви підключені до замовлення #${idStr}`);
    } else if (!isAdmin(chatId)) {
      bot.sendMessage(chatId, "🎮 Вітаємо у LEVEL VR CLUB!");
    }
  } catch (e) {
    console.error('Помилка /start:', e.message);
  }
});

/* ================= ADMIN COMMANDS ================= */
// Стирає ВСІ бронювання, тож лише власник і лише з підтвердженням «/clear ТАК»
bot.onText(/^\/clear(?:@\w+)?(?:\s+(\S+))?\s*$/i, async (msg, match) => {
  if (!isAdmin(msg.chat.id)) return;
  if (!msg.from || !isOwner(msg.from.id)) return bot.sendMessage(msg.chat.id, '⛔ Очистити базу може лише власник.');
  if (String((match && match[1]) || '').toUpperCase() !== 'ТАК') {
    const n = await pool.query('SELECT COUNT(*)::int AS n FROM bookings');
    return bot.sendMessage(msg.chat.id, `⚠️ Це зітре всі бронювання (${n.rows[0].n}), минулі й майбутні, без відновлення.\n\nЯкщо справді треба, надішліть: /clear ТАК`);
  }
  // Бали, списані на ігри, які ще не відбулися, повертаємо клієнтам
  const withBonus = await pool.query(`SELECT * FROM bookings WHERE bonus_used > 0 AND bonus_state = 'new'`);
  for (const b of withBonus.rows) await refundBookingBonus(b);
  // номери броней не починаємо з 1: програма в клубі пам'ятає завдатки й «Прийшов» за номером
  await pool.query('TRUNCATE bookings');
  bot.sendMessage(msg.chat.id, '🧹 Базу очищено');
});

bot.onText(/^\/today(?:@\w+)?\s*$/i, async (msg) => {
  if (!isAdmin(msg.chat.id)) return;

  // Дата за київським часом: сервер працює в UTC, і після півночі показував би вчорашній день
  const today = kyivToday().date;
  const res = await pool.query('SELECT * FROM bookings WHERE booking_date=$1 ORDER BY booking_time', [today]);

  const holds = await eventHolds(pool, today);
  if (!res.rows.length && !holds.length) return bot.sendMessage(msg.chat.id, 'Немає замовлень');

  let text = '📅 СЬОГОДНІ:\n\n';
  res.rows.forEach(b => text += `${b.booking_time} - ${b.name} (#${b.id})\n`);
  holds.forEach(e => text += `${e.ev_time}–${e.end_time} - ${e.title} (зайнято: ${[e.hold_ps5 ? e.hold_ps5 + ' PS5' : '', e.hold_vip ? 'VIP' : ''].filter(Boolean).join(', ')})\n`);
  bot.sendMessage(msg.chat.id, text);
});

/* ================= ANTI-SPAM ================= */
// IP клієнта (за проксі Render/Cloudflare)
const clientIp = (req) =>
  req.headers['cf-connecting-ip'] ||
  String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() ||
  req.socket.remoteAddress ||
  'unknown';

// Простий ліміт запитів у памʼяті (без додаткових бібліотек)
function createLimiter({ windowMs, max, message }) {
  const hits = new Map();
  setInterval(() => {
    const now = Date.now();
    for (const [k, arr] of hits) {
      const fresh = arr.filter((t) => now - t < windowMs);
      if (fresh.length) hits.set(k, fresh); else hits.delete(k);
    }
  }, 60 * 1000).unref();

  return (req, res, next) => {
    const key = clientIp(req);
    const now = Date.now();
    const arr = (hits.get(key) || []).filter((t) => now - t < windowMs);
    if (arr.length >= max) {
      res.set('Retry-After', String(Math.ceil((arr[0] + windowMs - now) / 1000)));
      return res.status(429).json({ success: false, code: 'RATE', message });
    }
    arr.push(now);
    hits.set(key, arr);
    next();
  };
}

const CALL_US = 'Зателефонуйте нам: 098 589 73 88.';
const TOO_MANY = `Забагато запитів. Спробуйте трохи пізніше. ${CALL_US}`;
const apiLimit = createLimiter({ windowMs: 60 * 1000, max: 120, message: TOO_MANY });
// Телефон і комп'ютер у клубі мають одну адресу. Сканер має свою межу, щоб швидке сканування не заважало програмі
const OWN_LIMIT = new Set(['/admin/scan', '/club/scan/wait', '/club/scan/done']);
app.use('/api', (req, res, next) => (OWN_LIMIT.has(req.path) ? next() : apiLimit(req, res, next)));
const bookBurstLimit = createLimiter({ windowMs: 10 * 60 * 1000, max: 8, message: TOO_MANY });
const bookDailyLimit = createLimiter({ windowMs: 24 * 60 * 60 * 1000, max: 25, message: TOO_MANY });

// Загальна стеля прийнятих бронювань на годину: захищає чат адміна від потопу
const GLOBAL_MAX_PER_HOUR = 40;
const acceptedAt = [];
function globalCapReached() {
  const now = Date.now();
  while (acceptedAt.length && now - acceptedAt[0] > 60 * 60 * 1000) acceptedAt.shift();
  return acceptedAt.length >= GLOBAL_MAX_PER_HOUR;
}

/* ----- захист від фальшивих броней ----- */
const BLOCKED_MSG = `Онлайн-запис для цього номера недоступний. ${CALL_US}`;
// Заблоковані адміном номери. Помилка бази не має зупиняти бронювання
async function phoneBlocked(...phones) {
  const tails = phones.map((x) => String(x || '').replace(/\D/g, '').slice(-9)).filter((t) => t.length === 9);
  if (!tails.length) return false;
  try { return (await pool.query('SELECT 1 FROM phone_blocks WHERE tail = ANY($1::text[]) LIMIT 1', [tails])).rows.length > 0; } catch (e) { console.error('phone_blocks:', e.message); return false; }
}
// Українські коди: мобільні й міські. Іноземні номери не перевіряємо
const UA_CODES = /^(?:39|50|63|66|67|68|73|75|77|89|9\d|3[1-8]|4[1-9]|5[1-7]|6[1259])/;
function fakePhone(digits) {
  const ua = digits.length === 10 && digits[0] === '0' ? digits.slice(1) : digits.length === 12 && digits.startsWith('380') ? digits.slice(3) : digits.length === 11 && digits.startsWith('80') ? digits.slice(2) : digits.length === 13 && digits.startsWith('3800') ? digits.slice(4) : '';
  if (!ua) return /^(\d)\1+$/.test(digits) || /^0(?!0)|^380/.test(digits);
  const n = ua.slice(2);
  return !UA_CODES.test(ua) || /^(\d)\1+$/.test(n) || '01234567890'.includes(n) || '9876543210'.includes(n);
}
function fakeBooking(name, digits, comment) {
  if (!/\p{L}{2}/u.test(name) || hasLink(name)) return 'Вкажіть, будь ласка, справжнє ім’я.';
  if (hasSwear(name) || hasSwear(comment)) return 'Приберіть, будь ласка, лайку з форми.';
  if (hasLink(comment)) return 'Посилання в коментарі додавати не можна.';
  if (fakePhone(digits)) return 'Перевірте номер телефону: схоже, у ньому помилка.';
  return '';
}
// Без входу з однієї адреси — не більше 4 різних номерів за добу. Поріг не менший: мобільний інтернет дає одну адресу багатьом людям
const GUEST_PHONES_MAX = 4, bookPhones = new Map(); // адреса -> Map(номер -> коли)
function guestPhones(ip) {
  const m = bookPhones.get(ip) || new Map();
  for (const [t, at] of m) if (Date.now() - at > 864e5) m.delete(t);
  return m;
}
setInterval(() => { for (const ip of bookPhones.keys()) if (!guestPhones(ip).size) bookPhones.delete(ip); }, 60 * 60 * 1000).unref();

// Токен форми: сайт отримує його при відкритті сторінки, а сервер приймає
// лише якщо з того часу минуло 3+ секунди, не більше 2 годин, і лише один раз.
const FORM_SECRET = process.env.FORM_SECRET || TOKEN || 'level-vr-club';
const FORM_TOKEN_MIN_AGE = 3 * 1000;
const FORM_TOKEN_MAX_AGE = 2 * 60 * 60 * 1000;
const usedFormTokens = new Map(); // nonce -> коли можна забути
setInterval(() => {
  const now = Date.now();
  for (const [nonce, expires] of usedFormTokens) if (expires < now) usedFormTokens.delete(nonce);
}, 10 * 60 * 1000).unref();

const signFormToken = (ts, nonce) =>
  crypto.createHmac('sha256', FORM_SECRET).update(`${ts}.${nonce}`).digest('hex').slice(0, 32);

app.get('/api/form-token', (req, res) => {
  const ts = Date.now();
  const nonce = crypto.randomBytes(8).toString('hex');
  res.set('Cache-Control', 'no-store');
  res.json({ token: `${ts}.${nonce}.${signFormToken(ts, nonce)}` });
});

function checkFormToken(token) {
  const refresh = 'Оновіть сторінку та спробуйте ще раз.';
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return { error: refresh };

  const [tsStr, nonce, sig] = parts;
  const ts = Number(tsStr);
  if (!Number.isFinite(ts) || !/^[0-9a-f]{16}$/.test(nonce)) return { error: refresh };

  const expected = signFormToken(ts, nonce);
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) {
    return { error: refresh };
  }

  const age = Date.now() - ts;
  if (age > FORM_TOKEN_MAX_AGE) return { error: `Сторінка відкрита надто довго. ${refresh}` };
  if (age < FORM_TOKEN_MIN_AGE) return { error: 'Зачекайте кілька секунд і натисніть ще раз.' };
  if (usedFormTokens.has(nonce)) return { error: `Це бронювання вже відправлене. ${refresh}` };
  return { nonce };
}

// Перевірка й очищення даних бронювання (клієнтським перевіркам довіряти не можна)
// Ціни рахує сервер, а не браузер. Початкові — CLUB_PRICES у FrondEnd/script.js; власник міняє їх в адмін-панелі (site_settings).
let CLUB_PRICES = (() => {
  try {
    const src = require('fs').readFileSync(path.join(__dirname, '../FrondEnd/script.js'), 'utf8');
    const m = /const CLUB_PRICES = (\{[\s\S]*?\n\});/.exec(src);
    const p = require('vm').runInNewContext(`(${m[1]})`, {}, { timeout: 200 });
    if (![p.ps5.one, p.ps5.two, p.vip, p.psvr2, p.oculus, p.vr].every((x) => Number.isFinite(x) && x > 0)) throw new Error('некоректні ціни');
    return p;
  } catch (e) {
    console.error('⚠️ Не вдалося прочитати CLUB_PRICES зі script.js, ціни не перевіряються:', e.message);
    return null;
  }
})();
let PROMOS = []; // акції на тихі години: { id, name, percent, days: [1..7], from, to, until, what: 'all'|'ps5'|'vr'|'vip', on }
// Зміни в розкладі: { id, from, to, note, open, close }. Обидві дати включно.
// Без open/close — вихідний, з ними — скорочений день (у межах звичайних 10:00–22:00)
let CLOSED = [];
const MON_GEN = ['січня', 'лютого', 'березня', 'квітня', 'травня', 'червня', 'липня', 'серпня', 'вересня', 'жовтня', 'листопада', 'грудня'];
const dayWords = (d) => `${Number(d.slice(8))} ${MON_GEN[Number(d.slice(5, 7)) - 1]}`;
const planOn = (date) => CLOSED.find((c) => c.from <= date && date <= c.to) || null;
const closedOn = (date) => { const c = planOn(date); return c && !c.open ? c : null; };
const shortOn = (date) => { const c = planOn(date); return c && c.open ? c : null; };
// «Вибачте, завтра вихідний. Причина: …» — словами для клієнта; plain — для групи адмінів, без «сьогодні»
function closedText(c, plain) {
  const today = kyivToday().date, one = c.from === c.to, now = !plain && c.from <= today, tomorrow = !plain && one && c.from === shiftDate(today, 1);
  const days = now && (one || c.to === today) ? 'сьогодні' : tomorrow ? 'завтра' : now ? `до ${dayWords(c.to)} включно` : one ? dayWords(c.from)
    : c.from.slice(0, 7) === c.to.slice(0, 7) ? `з ${Number(c.from.slice(8))} до ${dayWords(c.to)}` : `з ${dayWords(c.from)} до ${dayWords(c.to)}`;
  const what = c.open ? `${days} працюємо з ${c.open} до ${c.close}` : tomorrow ? 'завтра вихідний' : `${days} клуб не працює`;
  const text = plain ? what[0].toUpperCase() + what.slice(1) : `Вибачте, ${what}`;
  return `${text}.${c.note ? ` Причина: ${c.note.replace(/[.\s]+$/, '')}.` : ''}`;
}
// Перший робочий день після вихідних (вихідні можуть іти впритул)
function openAfter(date) { let d = date; for (let c = closedOn(d), i = 0; c && i < 40; c = closedOn(d), i++) d = shiftDate(c.to, 1); return d; }
const closedOut = (c) => ({ id: c.id, from: c.from, to: c.to, note: c.note, open: c.open || '', close: c.close || '', text: closedText(c) });
async function loadSettings(q) {
  try {
    const rows = (await q.query(`SELECT key, value FROM site_settings WHERE key IN ('prices', 'promos', 'closed')`)).rows;
    const pr = rows.find((x) => x.key === 'prices'), pm = rows.find((x) => x.key === 'promos'), cl = rows.find((x) => x.key === 'closed');
    if (pr) CLUB_PRICES = pr.value;
    if (pm && Array.isArray(pm.value)) PROMOS = pm.value;
    if (cl && Array.isArray(cl.value)) CLOSED = cl.value;
  } catch (e) { console.error('Налаштування не прочитано:', e.message); }
}
const saveSetting = (key, value) => pool.query(`INSERT INTO site_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [key, JSON.stringify(value)]);
const promoLive = (p, today) => p.on && (!p.until || p.until >= today);
// Знижка для однієї позиції: діє лише на той час гри, що потрапляє в години акції. Кілька акцій не додаються — беремо вигіднішу
function promoOff(device, date, time, duration, perHour) {
  const kind = /^VIP/i.test(device) ? 'vip' : /^(Oculus|PS\s*VR)/i.test(device) ? 'vr' : /^PlayStation 5/i.test(device) ? 'ps5' : null;
  const start = toMin(time);
  let best = { off: 0, name: '' };
  if (!kind || start === null) return best;
  const [y, m, d] = String(date).split('-').map(Number), wd = new Date(Date.UTC(y, m - 1, d)).getUTCDay() || 7, end = start + duration * 60;
  for (const p of PROMOS) {
    if (!promoLive(p, date) || !p.days.includes(wd) || (p.what !== 'all' && p.what !== kind)) continue;
    const mins = Math.min(end, toMin(p.to)) - Math.max(start, toMin(p.from));
    const off = mins > 0 ? Math.round(perHour * (mins / 60) * (p.percent / 100)) : 0;
    if (off > best.off) best = { off, name: p.name };
  }
  return best;
}
// Ціна за годину для позиції з сайту; null — такої послуги немає
function sitePricePerHour(device, persons) {
  const P = CLUB_PRICES;
  if (/^День народження/i.test(device)) {
    let m = /VR \((\d+) ос/i.exec(device);
    if (m) return Number(m[1]) > 0 ? Number(m[1]) * P.vr : null;
    m = /PS5 по двоє \((\d+) станц/i.exec(device);
    if (m) return Number(m[1]) > 0 ? Number(m[1]) * P.ps5.two : null;
    if (/PS5 \(1 гравець\)/i.test(device)) return P.ps5.one;
    return /VIP/i.test(device) ? P.vip : null;
  }
  if (/^VIP/i.test(device)) return P.vip;
  if (/^Oculus/i.test(device)) return P.oculus;
  if (/^PS\s*VR/i.test(device)) return P.psvr2;
  if (/^PlayStation 5/i.test(device)) return persons === 1 ? P.ps5.one : P.ps5.two;
  return null;
}

// publicForm — замовлення з сайту: послуги лише відомі, ціну рахуємо самі.
// Адмін у програмі клубу може ставити свою ціну.
function validateBooking(b, publicForm = false) {
  const clean = (v, max) =>
    String(v ?? '').replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
  const fail = (message) => ({ error: message });

  const name = clean(b.name, 60);
  if (name.length < 2) return fail('Вкажіть, будь ласка, ім’я.');

  const phone = clean(b.phone, 25);
  const digits = phone.replace(/\D/g, '');
  if (!/^[+\d\s()\-.]+$/.test(phone) || digits.length < 10 || digits.length > 13) {
    return fail('Вкажіть коректний номер телефону.');
  }

  const date = String(b.date ?? '');
  const time = String(b.time ?? '');
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  const tm = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time);
  if (!dm || !tm) return fail('Вкажіть коректні дату та час.');

  const [y, mo, d] = [dm[1], dm[2], dm[3]].map(Number);
  const [hh, mm] = [tm[1], tm[2]].map(Number);
  const when = new Date(y, mo - 1, d, hh, mm);
  if (when.getFullYear() !== y || when.getMonth() !== mo - 1 || when.getDate() !== d) {
    return fail('Такої дати не існує.');
  }

  const now = kyivNow();
  if (when < now) return fail('Цей час уже минув. Оберіть пізніший.');
  if (when - now > 365 * 24 * 60 * 60 * 1000) return fail('Бронювання можливе не більш ніж на рік уперед.');

  const startMin = hh * 60 + mm;
  if (startMin < OPEN_MIN || startMin > LAST_START_MIN) {
    return fail('Клуб працює щодня з 10:00 до 22:00, останній запис на гру — о 21:00. Оберіть час з 10:00 до 21:00.');
  }

  if (!Array.isArray(b.cart) || b.cart.length < 1 || b.cart.length > 10) {
    return fail('Кошик порожній або занадто великий.');
  }

  const cart = [];
  let total = 0;
  for (const it of b.cart) {
    if (!it || typeof it !== 'object') return fail('Некоректні дані замовлення.');
    const device = clean(it.device || it.name || it.title, 120);
    const duration = Number(it.duration);
    let price = Number(it.price), discount;
    const persons = Number(it.persons);
    if (!device || !(duration > 0 && duration <= 12) || !(price >= 0 && price <= 50000)) {
      return fail('Некоректні дані замовлення.');
    }
    if (publicForm && CLUB_PRICES) {
      const perHour = Number.isInteger(duration) ? sitePricePerHour(device, persons) : null;
      if (perHour === null) return fail('Некоректні дані замовлення. Оновіть сторінку й спробуйте ще раз.');
      const promo = promoOff(device, date, time, duration, perHour);
      price = perHour * duration - promo.off;
      if (promo.off) discount = promo.off;
    }
    cart.push({ device, duration, persons: Number.isFinite(persons) ? persons : undefined, price, discount, place: placeOf({ device, place: it.place }) });
    total += price;
  }
  if (lateStartFail(startMin, cart)) return fail(lateStartFail(startMin, cart));

  if (closingFail(startMin, cart)) return fail(closingFail(startMin, cart));

  const comment = clean(b.comment, 500) || 'Немає';
  return { data: { name, phone, digits, date, time, cart, total, comment } };
}

const PHONE_TAIL_SQL = "RIGHT(regexp_replace(phone, '\\D', '', 'g'), 9)";

/* ================= AVAILABILITY (ВІЛЬНІ МІСЦЯ) ================= */
// Обладнання клубу:
//  • 3 звичайні PS5 (на кожній можна грати вдвох, але це одна приставка);
//  • 2 окремі Oculus;
//  • 1 PS VR2, підʼєднаний до 3-ї PS5: поки на ньому грають, ця приставка зайнята;
//  • VIP-кімната: своя PS5 і свій VR, бронюється цілою кімнатою.
const CAPACITY = { ps5: 3, oculus: 2, vr2: 1, vip: 1 };
const OPEN_MIN = 10 * 60;
const CLOSE_MIN = 22 * 60;
const LAST_START_MIN = 21 * 60; // найпізніший початок гри; закінчитись можна й після 22:00
// Почати о 21:00 можна лише на 1 годину
function lateStartFail(startMin, cart) {
  const longest = Math.max(0, ...(cart || []).map((i) => Number(i.duration) || 1));
  return startMin >= LAST_START_MIN && longest > 1 ? 'О 21:00 можна взяти лише 1 годину. Щоб грати довше, оберіть раніший час.' : null;
}

// Гра має закінчитись до закриття
function closingFail(startMin, cart) {
  const longest = Math.max(0, ...(cart || []).map((i) => Number(i.duration) || 1));
  return startMin + longest * 60 > CLOSE_MIN ? `Клуб працює до 22:00. Для ${longest} год найпізніший початок — ${hhmm(CLOSE_MIN - longest * 60)}.` : null;
}

const hhmm = (min) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
const toMin = (t) => {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(t || ''));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};

// Яке обладнання займає позиція замовлення (за назвою, яку надсилає сайт)
// Місце, яке обрав клієнт: лише для PS5 (їх три, №3 — та, до якої підʼєднано PS VR2). VIP і PS VR2 одні, Oculus однакові
const placeOf = (i) => { const n = Number(i && i.place); return /^PlayStation 5/i.test(String((i && i.device) || '')) && Number.isInteger(n) && n >= 1 && n <= 3 ? n : undefined; };
const devName = (i) => String((i && i.device) || '') + (placeOf(i) ? ` №${placeOf(i)}` : '');
const anyPlace = (cart) => cart.map(({ place, ...i }) => i);
function classifyItem(item) {
  const name = String((item && (item.device || item.name || item.title)) || '');
  const u = { ps5: 0, oculus: 0, vr2: 0, vrAny: 0, vip: 0 };

  if (/VIP/i.test(name)) { u.vip = 1; return u; }

  if (/^День народження/i.test(name)) {
    const vr = /VR \((\d+) ос/i.exec(name);
    if (vr) { u.vrAny = Number(vr[1]); return u; }          // будь-який вільний VR
    const duo = /PS5 по двоє \((\d+) станц/i.exec(name);
    if (duo) { u.ps5 = Number(duo[1]); return u; }
    if (/PS5/i.test(name)) { u.ps5 = 1; return u; }
    return u;
  }

  if (/oculus/i.test(name)) { u.oculus = 1; return u; }
  if (/VR\s*2|PS\s*VR/i.test(name)) { u.vr2 = 1; return u; }
  if (/PS\s*5|PlayStation/i.test(name)) { u.ps5 = 1; return u; }
  return u; // невідома послуга: не блокуємо
}

function itemIntervals(startMin, cart) {
  const out = [];
  for (const it of cart || []) {
    const units = classifyItem(it);
    if (!(units.ps5 || units.oculus || units.vr2 || units.vrAny || units.vip)) continue;
    const dur = Number(it && it.duration) > 0 ? Number(it.duration) * 60 : 60;
    out.push({ start: startMin, end: startMin + dur, ...units, pin: placeOf(it) });
  }
  return out;
}

// Скільки хвилин перед святом тримати місця вільними, щоб усе підготувати (0 — вимкнути)
const BDAY_PREP_MIN = (() => { const n = Number(process.env.BDAY_PREP_MIN); return process.env.BDAY_PREP_MIN !== undefined && n >= 0 && n <= 120 ? n : 30; })();

// Рядки бронювань одного дня -> інтервали зайнятості обладнання
function dayIntervals(rows) {
  const out = [];
  for (const r of rows || []) {
    const start = toMin(r.booking_time);
    if (start === null) continue;
    let cart = r.cart_details;
    if (typeof cart === 'string') { try { cart = JSON.parse(cart); } catch { cart = []; } }
    cart = Array.isArray(cart) ? cart : [];
    const prep = cart.some((it) => /день народження/i.test(String((it && it.device) || ''))) ? BDAY_PREP_MIN : 0;
    out.push(...itemIntervals(start, cart).map((i) => (prep ? { ...i, start: Math.max(0, i.start - prep) } : i)));
  }
  return out;
}

function usageAt(intervals, t) {
  const u = { ps5: 0, oculus: 0, vr2: 0, vrAny: 0, vip: 0 };
  for (const i of intervals) {
    if (i.start <= t && t < i.end) {
      u.ps5 += i.ps5; u.oculus += i.oculus; u.vr2 += i.vr2; u.vrAny += i.vrAny; u.vip += i.vip;
    }
  }
  return u;
}

// Скільки обладнання вільно (і чи не перевищено ліміти) при такому завантаженні
function freeFromUsage(u) {
  const x = Math.min(u.vrAny, Math.max(0, CAPACITY.oculus - u.oculus)); // «будь-який VR» спершу на Oculus
  const y = u.vrAny - x;                                                // решта на PS VR2
  const oculusUsed = u.oculus + x;
  const vr2Used = u.vr2 + y;
  const ps5Used = u.ps5 + vr2Used;                                      // PS VR2 займає 3-тю PS5
  return {
    ok: oculusUsed <= CAPACITY.oculus && vr2Used <= CAPACITY.vr2 && ps5Used <= CAPACITY.ps5 && u.vip <= CAPACITY.vip,
    free: {
      ps5: CAPACITY.ps5 - ps5Used,
      oculus: CAPACITY.oculus - oculusUsed,
      vr2: Math.min(CAPACITY.vr2 - vr2Used, CAPACITY.ps5 - ps5Used),
      vip: CAPACITY.vip - u.vip
    }
  };
}

// Моменти, у які змінюється завантаження: початок вікна і старти бронювань усередині нього
function checkpoints(intervals, from, to) {
  const pts = new Set([from]);
  for (const i of intervals) if (i.start > from && i.start < to) pts.add(i.start);
  return [...pts];
}

// Скільки гарантовано вільно протягом усього вікна [from, to)
function windowFree(existing, from, to) {
  const min = { ps5: CAPACITY.ps5, oculus: CAPACITY.oculus, vr2: CAPACITY.vr2, vip: CAPACITY.vip };
  for (const t of checkpoints(existing, from, to)) {
    const f = freeFromUsage(usageAt(existing, t)).free;
    for (const k of Object.keys(min)) min[k] = Math.min(min[k], Math.max(0, f[k]));
  }
  return min;
}

// Розсадка по місцях: кожен сидить на одному місці весь свій час. 0–2 — PS5 №1–3, 3–4 — Oculus, 5 — VIP.
// Повертає номери місць у тому ж порядку або null, якщо так не розсадити
const seatParts = (intervals, extra = {}) => intervals.flatMap((i) => ['vr2', 'oculus', 'vip', 'ps5', 'vrAny'].flatMap((kind) => Array.from({ length: i[kind] || 0 }, () => ({ kind, start: i.start, end: i.end, pin: kind === 'ps5' ? i.pin : undefined, ...extra }))));
const seatLanes = (p) => (p.kind === 'vr2' ? [2] : p.kind === 'oculus' ? [3, 4] : p.kind === 'vip' ? [5] : p.kind === 'vrAny' ? [3, 4, 2] : p.pin ? [p.pin - 1] : [0, 1, 2]);
function seat(parts) {
  const idx = parts.map((_, i) => i).sort((a, b) => seatLanes(parts[a]).length - seatLanes(parts[b]).length || parts[a].start - parts[b].start);
  const busy = [[], [], [], [], [], []], out = Array(parts.length).fill(-1);
  let steps = 0;
  const go = (k) => {
    if (k === idx.length) return true;
    if (++steps > 20000) return false;
    const p = parts[idx[k]];
    for (const l of seatLanes(p)) {
      if (busy[l].some((q) => q.start < p.end && q.end > p.start)) continue;
      busy[l].push(p); out[idx[k]] = l;
      if (go(k + 1)) return true;
      busy[l].pop();
    }
    return false;
  };
  return go(0) ? out : null;
}
// Коли хтось обрав конкретну PS5, мало порахувати вільні: інших теж треба розсадити так, щоб не пересідали посеред гри
function seatable(existing, requested) {
  const all = existing.concat(requested);
  if (!all.some((i) => i.pin) || seat(seatParts(all))) return true;
  return !requested.some((i) => i.pin) && !seat(seatParts(existing)); // уже було не розсадити (адмін записав понад місця) — нових через це не відмовляємо
}

function fits(existing, requested) {
  if (!requested.length) return true;
  const from = Math.min(...requested.map((r) => r.start));
  const to = Math.max(...requested.map((r) => r.end));
  const all = existing.concat(requested);
  return checkpoints(all, from, to).every((t) => freeFromUsage(usageAt(all, t)).ok) && seatable(existing, requested);
}

function kyivToday() {
  const n = kyivNow();
  return { date: `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}-${String(n.getDate()).padStart(2, '0')}`, min: n.getHours() * 60 + n.getMinutes() };
}

// Найближчі вільні старти (крок 30 хв) для того самого набору обладнання
function suggestStarts(existing, cart, date, requestedStart) {
  const maxDur = Math.max(60, ...cart.map((i) => (Number(i.duration) || 1) * 60));
  const today = kyivToday(), short = shortOn(date);
  const out = [];
  for (let s = OPEN_MIN; s <= LAST_START_MIN; s += 30) {
    if (s === requestedStart || s + maxDur > CLOSE_MIN || (short && (s < toMin(short.open) || s + maxDur > toMin(short.close)))) continue;
    if (date === today.date && s < today.min) continue;
    if (fits(existing, itemIntervals(s, cart))) out.push(s);
  }
  out.sort((a, b) => Math.abs(a - requestedStart) - Math.abs(b - requestedStart));
  return out.slice(0, 4).sort((a, b) => a - b).map(hhmm);
}

function shortageMessage(startMin, endMin, need, free, suggestions) {
  const line = (label, total, f, asked) => `${label}: вільно ${f} з ${total} (зайнято ${total - f}), а ви обрали ${asked}`;
  const parts = [];
  if (need.ps5 > free.ps5) parts.push(line('PlayStation 5', CAPACITY.ps5, free.ps5, need.ps5));
  if (need.oculus > free.oculus) parts.push(line('Oculus 2', CAPACITY.oculus, free.oculus, need.oculus));
  if (need.vr2 > free.vr2) parts.push('PS VR2: зайнятий на цей час (він підʼєднаний до 3-ї PS5, тому потрібна й вона)');
  if (need.vrAny > free.oculus + free.vr2) {
    parts.push(line('VR-окуляри', CAPACITY.oculus + CAPACITY.vr2, free.oculus + free.vr2, need.vrAny));
  }
  if (need.vip > free.vip) parts.push('VIP-кімната: зайнята на цей час');
  if (!parts.length) parts.push(`разом з обраним обладнанням місць не вистачає (PS5 вільно ${free.ps5} з ${CAPACITY.ps5}, Oculus ${free.oculus} з ${CAPACITY.oculus}, PS VR2 ${free.vr2 ? 'вільний' : 'зайнятий'})`);

  const tail = suggestions.length
    ? ` Найближчий вільний час: ${suggestions.join(', ')}.`
    : ' На цей день вільного часу для такого набору немає.';
  return `На ${hhmm(startMin)}–${hhmm(endMin)} не вистачає вільних місць. ${parts.join('; ')}.${tail}`;
}

// Чи можна поставити це замовлення поверх уже наявних бронювань дня
function evaluateRequest(existing, date, time, cart) {
  const shut = closedOn(date);
  if (shut) return { ok: false, closed: true, free: { ps5: 0, oculus: 0, vr2: 0, vip: 0 }, suggestions: [], message: `${closedText(shut)} Чекаємо на вас з ${dayWords(openAfter(date))}.` };
  const short = shortOn(date);
  if (short) {
    const long = Math.max(60, ...cart.map((i) => (Number(i.duration) || 1) * 60)), from = toMin(time), last = toMin(short.close) - long;
    if (from < toMin(short.open) || from > last) {
      return { ok: false, free: windowFree(existing, from, from + long), suggestions: suggestStarts(existing, cart, date, from),
        message: `${closedText(short)} ${last >= toMin(short.open) ? `Для ${long / 60} год найпізніший початок — ${hhmm(last)}.` : 'На стільки годин цього дня не вийде.'}` };
    }
  }
  const start = toMin(time);
  const requested = itemIntervals(start, cart);
  if (fits(existing, requested) && !requested.some((r) => r.pin && hallBusy(date, r.pin, r.start, r.end))) return { ok: true };
  const end = Math.max(...requested.map((r) => r.end));
  // Місця є, але не саме те, яке обрав клієнт
  if (requested.some((r) => r.pin) && fits(existing, itemIntervals(start, anyPlace(cart)))) {
    const pins = [...new Set(requested.filter((r) => r.pin).map((r) => r.pin))], free = freePlaces(existing, date, start, end);
    const list = pins.map((n) => '№' + n).join(', ');
    return { ok: false, place: true, suggestions: [], message: `PS5 ${list} на ${hhmm(start)}–${hhmm(end)} ${pins.length > 1 ? 'разом не вийде' : 'вже зайнята'}.${free.length ? ` Можна обрати: ${free.map((n) => '№' + n).join(', ')} або будь-яке місце.` : ' Оберіть будь-яке місце.'}` };
  }
  const free = windowFree(existing, start, end);
  const need = requested.reduce(
    (n, r) => ({ ps5: n.ps5 + r.ps5, oculus: n.oculus + r.oculus, vr2: n.vr2 + r.vr2, vrAny: n.vrAny + r.vrAny, vip: n.vip + r.vip }),
    { ps5: 0, oculus: 0, vr2: 0, vrAny: 0, vip: 0 }
  );
  const suggestions = suggestStarts(existing, cart, date, start);
  const off = clubPower.mode === 'block' ? powerConflict(date, start, end) : null;
  if (off) {
    const alt = suggestions && suggestions.length ? ` Вільний час: ${suggestions.slice(0, 3).join(', ')}.` : '';
    return { ok: false, free, suggestions, power: true, message: `З ${hhmm(off[0])} до ${hhmm(Math.min(off[1], 1439))} за графіком немає світла, тому цей час недоступний.${alt}` };
  }
  const split = checkpoints(existing.concat(requested), start, end).every((t) => freeFromUsage(usageAt(existing.concat(requested), t)).ok);
  if (split) return { ok: false, free, suggestions, message: `На весь цей час немає однієї вільної приставки: довелося б пересідати посеред гри.${suggestions.length ? ` Найближчий вільний час: ${suggestions.join(', ')}.` : ''}` };
  return { ok: false, free, suggestions, message: shortageMessage(start, end, need, free, suggestions) };
}

// Перенесення адміном: якщо обране клієнтом місце зайняте, а інше є — переносимо без місця
function evaluateMove(existing, date, time, cart) {
  const v = evaluateRequest(existing, date, time, cart);
  return v.place ? { ok: true, cart: anyPlace(cart), lost: true } : { ...v, cart };
}
// Які PS5 можна обрати на весь цей час
function freePlaces(existing, date, start, end) {
  return [1, 2, 3].filter((n) => !hallBusy(date, n, start, end) && fits(existing, [{ start, end, ps5: 1, oculus: 0, vr2: 0, vrAny: 0, vip: 0, pin: n }]));
}
// Чи грають зараз саме на цій PS5 (номер — назва місця в програмі клубу: «1», «PS5 №2»)
function hallBusy(date, n, start, end) {
  const now = kyivToday();
  if (date !== now.date || !clubHall.data || Date.now() - clubHall.at > CLUB_LIVE_TTL) return false;
  return clubHall.data.places.some((p) => {
    const m = /(\d+)\s*$/.exec(p.name);
    if (!p.busy || !m || Number(m[1]) !== n || !/ps\s*5/i.test(p.group + ' ' + p.name) || /vip/i.test(p.group + p.name)) return false;
    const till = now.min + (p.end > Date.now() ? Math.ceil((p.end - Date.now()) / 60000) : 60);
    return start < till && end > now.min;
  });
}

// Хто зараз грає в клубі без бронювання (присилає програма клубу кожну хвилину).
// Тримаємо в пам'яті: якщо програма замовкла на 5 хвилин, ці дані більше не враховуємо.
const CLUB_LIVE_TTL = 5 * 60 * 1000;
let clubLive = { at: 0, date: '', rows: [] };
const CLUB_DEVICE = { ps5: 'PlayStation 5', vr2: 'PS VR2', vip: 'VIP кімната', oculus: 'Oculus 2' };
function clubLiveRows(date) {
  if (Date.now() - clubLive.at > CLUB_LIVE_TTL || clubLive.date !== date) return [];
  return clubLive.rows;
}
// Графік відключень світла (присилає програма клубу). У ці години сайт не приймає бронювань.
// days: { 'YYYY-MM-DD': [[fromMin, toMin], ...] } — київський час.
let clubPower = { at: 0, days: {}, mode: 'warn', gen: { on: true, people: 2, hours: 2 } }; // mode: warn — лише попереджати, block — закривати бронювання
function powerWindows(date) { return (clubPower.days && clubPower.days[date]) || []; }
function powerRows(date) {
  const rows = [];
  if (clubPower.mode !== 'block') return rows;
  for (const [from, to] of powerWindows(date)) {
    const duration = (to - from) / 60;
    const cart = [];
    for (let i = 0; i < CAPACITY.ps5; i++) cart.push({ device: 'PlayStation 5', duration });
    for (let i = 0; i < CAPACITY.oculus; i++) cart.push({ device: 'Oculus 2', duration });
    for (let i = 0; i < CAPACITY.vr2; i++) cart.push({ device: 'PS VR2', duration });
    for (let i = 0; i < CAPACITY.vip; i++) cart.push({ device: 'VIP кімната', duration });
    rows.push({ booking_time: hhmm(from), cart_details: cart });
  }
  return rows;
}
function powerConflict(date, start, end) {
  return powerWindows(date).find(([f, t]) => start < t && end > f) || null;
}
// Генератор у години можливого відключення вмикаємо лише для 2+ гравців
// або коли одна людина бере багато часу. Повертає текст відмови або null.
function genRuleFail(date, time, cart) {
  const g = clubPower.gen || {};
  if (!g.on || clubPower.mode === 'block' || !Array.isArray(cart) || !cart.length) return null;
  const start = toMin(time);
  if (start === null) return null;
  const end = start + Math.max(...cart.map((i) => (Number(i.duration) > 0 ? Number(i.duration) : 1))) * 60;
  const w = powerConflict(date, start, end);
  if (!w) return null;
  const people = cart.reduce((a, i) => a + (Number(i.persons) > 0 ? Number(i.persons) : 1), 0);
  const maxHours = Math.max(...cart.map((i) => Number(i.duration) || 1));
  if (people >= (g.people || 2) || maxHours >= (g.hours || 2)) return null;
  return `З ${hhmm(w[0])} до ${hhmm(Math.min(w[1], 1439)).replace('23:59', '24:00')} за графіком можливе відключення світла, і тоді ми працюємо від генератора — він вмикається, коли грають від ${g.people || 2} людей. Додайте ще одного гравця або візьміть від ${g.hours || 2} год, або оберіть інший час.`;
}
// Попередження для клієнта: «за графіком можливе відключення»
function powerNote(date, start, end) {
  const w = powerConflict(date, start, end);
  return w ? { from: hhmm(w[0]), to: hhmm(Math.min(w[1], 1439)).replace('23:59', '24:00'), block: clubPower.mode === 'block' } : null;
}
const loadDayRows = async (db, date, excludeId = 0) => {
  const r = await db.query('SELECT booking_time, cart_details FROM bookings WHERE booking_date = $1 AND NOT COALESCE(is_test, FALSE) AND id <> $2', [date, excludeId || 0]);
  return { rows: r.rows.concat(await eventHolds(db, date), clubLiveRows(date), powerRows(date)) };
};
/* ---- приставки, зайняті турнірами й подіями ---- */
// Окремих рядків у bookings немає: бронь рахується з самої події, тож переїжджає і зникає разом із нею,
// а в статистику, бали й нагадування клієнтам не потрапляє.
async function eventHolds(db, from, to = null, excludeEvent = 0, withEnded = false) {
  const r = await db.query(`SELECT e.*, (SELECT t.state FROM event_tours t WHERE t.event_id = e.id) AS tour_state, (SELECT COUNT(*)::int FROM event_regs g WHERE g.event_id = e.id) AS cnt FROM events e
      WHERE e.ev_date >= $1 AND e.ev_date < $2 AND (e.hold_ps5 > 0 OR e.hold_vip > 0) AND e.id <> $3 ORDER BY e.ev_date, e.ev_time, e.id`, [from, to || shiftDate(from, 1), excludeEvent || 0]);
  return r.rows.map((e) => ({ ...e, booking_date: e.ev_date, booking_time: e.ev_time, cart_details: holdCart(e), ended: eventEnded(e) }))
    .filter((e) => e.cart_details.length && (withEnded || !e.ended)); // турнір завершили раніше — приставки одразу вільні
}
function eventEnded(e) {
  if (!e.tour_state) return false;
  try { const end = Number(JSON.parse(e.tour_state).end) || 0; return end > 0 && new Date(end).toLocaleDateString('sv-SE', { timeZone: 'Europe/Kyiv' }) === e.ev_date; } catch (_) { return false; }
}
const eventStarted = (e) => !!e.started && e.started === `${e.ev_date} ${e.ev_time}`;
function holdCart(e) {
  const a = toMin(e.ev_time), z = toMin(e.end_time);
  if (a === null || z === null || z <= a) return [];
  const duration = Number(((z - a) / 60).toFixed(2));
  return [...Array(Number(e.hold_ps5) || 0).fill({ device: CLUB_DEVICE.ps5, duration, persons: 2, price: 0 }), ...Array(Number(e.hold_vip) || 0).fill({ device: CLUB_DEVICE.vip, duration, price: 0 })];
}
// Вигляд броні для списків адміна; id від'ємний, щоб не сплутати з бронюванням клієнта
const holdOut = (e) => ({ id: -e.id, event: e.id, kind: e.kind, started: eventStarted(e), ended: !!e.ended, name: e.title, phone: '', tail: '', date: e.ev_date, time: e.ev_time, end: e.end_time || '', total: 0, confirmed: true, comment: 'Зайнято клубом',
  items: e.ended ? [] : parseCart(e.cart_details), botLinked: false, username: '', source: '', bonusUsed: 0, deposit: 0, bonusState: '', hasAccount: false, isTest: false, count: Number(e.cnt) || 0, slots: Number(e.slots) || 0 });
const HOLD_EDIT = 'Це турнір або подія клубу. Змінити час чи звільнити приставки можна в застосунку: Адмін → «Події».';
// Чи вільні приставки на час події і хто їх уже зайняв
async function holdCheck(db, { date, start, end, ps5, vip, eventId }) {
  const b = await db.query('SELECT name, booking_time, cart_details FROM bookings WHERE booking_date = $1 AND NOT COALESCE(is_test, FALSE) ORDER BY booking_time, id', [date]);
  const rows = [...b.rows, ...(await eventHolds(db, date, null, eventId)).map((e) => ({ name: e.title, booking_time: e.booking_time, cart_details: e.cart_details })),
    ...clubLiveRows(date).map((x) => ({ ...x, name: 'Зараз грають у клубі' }))];
  const all = dayIntervals(rows), free = windowFree(all, start, end), busy = [];
  for (const x of rows) {
    const L = dayIntervals([x]).filter((i) => i.start < end && i.end > start);
    if (!L.some((i) => i.ps5 || i.vr2 || i.vrAny || i.vip)) continue;
    const n = (k) => L.reduce((a, i) => a + i[k], 0), P = [[n('ps5'), 'PS5'], [n('vr2'), 'PS VR2'], [n('oculus') + n('vrAny'), 'VR'], [n('vip'), 'VIP']];
    busy.push({ time: String(x.booking_time).slice(0, 5), name: x.name || 'Клієнт', what: P.filter((p) => p[0]).map((p) => `${p[0]} ${p[1]}`).join(', ') });
  }
  const want = [...Array(ps5).fill({ ps5: 1, vip: 0 }), ...Array(vip).fill({ ps5: 0, vip: 1 })].map((u) => ({ start, end, oculus: 0, vr2: 0, vrAny: 0, ...u }));
  return { ok: fits(all, want), free: { ps5: free.ps5, vip: free.vip }, busy };
}

// Для сайту: скільки вільно на обраний час і чи пройде обраний набір (без створення бронювання)
// Ціни й чинні акції для сайту
const promoOut = (p) => ({ name: p.name, percent: p.percent, days: p.days, from: p.from, to: p.to, until: p.until || '', what: p.what });
app.get('/api/prices', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const today = kyivToday().date;
  res.json({ success: !!CLUB_PRICES, prices: CLUB_PRICES, promos: PROMOS.filter((p) => promoLive(p, today)).map(promoOut),
    closed: CLOSED.filter((c) => c.to >= today && c.from <= shiftDate(today, 14)).sort((a, b) => (a.from < b.from ? -1 : 1)).map(closedOut), today });
});
app.post('/api/availability', async (req, res) => {
  try {
    if (!isAllowedOrigin(req.headers.origin)) return res.status(403).json({ success: false, message: 'Заборонено.' });
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const date = String(b.date || '');
    const time = String(b.time || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
      return res.status(400).json({ success: false, message: 'Вкажіть дату й час.' });
    }

    const cart = (Array.isArray(b.cart) ? b.cart : []).slice(0, 10).map((it) => ({
      device: String((it && it.device) || '').slice(0, 120),
      duration: Number(it && it.duration) > 0 && Number(it.duration) <= 12 ? Number(it.duration) : 1,
      persons: Number(it && it.persons) || undefined,
      place: placeOf(it)
    }));
    const hours = cart.length ? Math.max(...cart.map((i) => i.duration)) : (Number(b.hours) > 0 && Number(b.hours) <= 12 ? Number(b.hours) : 1);

    const start = toMin(time);
    const rows = await loadDayRows(pool, date);
    const existing = dayIntervals(rows.rows);
    const free = windowFree(existing, start, start + hours * 60);

    const out = {
      success: true, date, time, hours,
      open: start >= OPEN_MIN && start <= LAST_START_MIN,
      resources: {
        ps5: { total: CAPACITY.ps5, free: free.ps5, busy: CAPACITY.ps5 - free.ps5 },
        oculus: { total: CAPACITY.oculus, free: free.oculus, busy: CAPACITY.oculus - free.oculus },
        vr2: { total: CAPACITY.vr2, free: free.vr2, busy: CAPACITY.vr2 - free.vr2 },
        vip: { total: CAPACITY.vip, free: free.vip, busy: CAPACITY.vip - free.vip }
      }
    };

    const shut = closedOn(date), short = shortOn(date);
    if (short) out.note = closedText(short);
    if (shut) { out.closed = true; for (const k in out.resources) { out.resources[k].free = 0; } }
    let verdict = cart.length || shut ? evaluateRequest(existing, date, time, cart) : { ok: true };
    if (verdict.place) { out.placeNote = verdict.message; verdict = { ok: true }; } // місце є, лише не те: сторінка попросить обрати інше
    out.ok = verdict.ok;
    // Для кожної PS5 у кошику — які номери вільні
    if (verdict.ok) {
      out.places = cart.map((it, i) => ({ i, n: classifyItem(it).ps5, dur: it.duration, bday: /^День народження/i.test(it.device) })).filter((x) => x.n === 1 && !x.bday)
        .map((x) => ({ i: x.i, free: freePlaces(existing, date, start, start + x.dur * 60) }));
    }
    if (!verdict.ok) {
      out.message = verdict.message; out.suggestions = verdict.suggestions;
      out.wait = canWait(date, time, cart); // чи є сенс чекати, доки звільниться
    }
    else {
      const hoursFail = lateStartFail(start, cart) || closingFail(start, cart);
      const gf = hoursFail || genRuleFail(date, time, cart);
      if (gf) { out.ok = false; out.gen = !hoursFail; out.message = gf; out.suggestions = []; }
    }
    const pn = powerNote(date, start, start + hours * 60);
    if (pn) out.power = pn;
    if (cart.length && CLUB_PRICES && !isBirthdayCart(cart)) {
      const items = cart.map((i) => { const h = Number.isInteger(i.duration) ? sitePricePerHour(i.device, i.persons) : null; return h === null ? null : { full: h * i.duration, ...promoOff(i.device, date, time, i.duration, h) }; });
      if (items.every(Boolean)) {
        const sum = (k) => items.reduce((a, i) => a + i[k], 0);
        out.price = { full: sum('full'), off: sum('off'), total: sum('full') - sum('off'), promo: (items.find((i) => i.off) || {}).name || '' };
      }
    }

    res.set('Cache-Control', 'no-store');
    res.json(out);
  } catch (err) {
    console.error('availability:', err.message);
    res.status(500).json({ success: false, message: 'Не вдалося перевірити вільні місця.' });
  }
});

/* ================= AUTH (ВХІД: TELEGRAM + ЗАПАСНИЙ GOOGLE) ================= */
const SESSION_DAYS = 30;
const sha256 = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');
const authOrigin = (req, res) => {
  if (isAllowedOrigin(req.headers.origin)) return true;
  res.status(403).json({ success: false, message: 'Заборонено.' });
  return false;
};

// Що про акаунт можна віддавати на сайт
const publicUser = (u) => ({
  id: u.id,
  name: u.name || '',
  phone: u.phone || '',
  email: u.email || '',
  username: u.username || '',
  hasTelegram: !!u.telegram_id,
  hasGoogle: !!u.google_sub,
  isAdmin: isSiteAdmin(u),
  birthday: u.birthday || '',
  inRating: !!u.in_rating,
  newsOk: !!u.news_ok,
  offUntil: isSiteAdmin(u) && u.off_until && new Date(u.off_until) > new Date() ? u.off_until : null
});

// Хто бачить адмін-панель на сайті: власник (OWNER_CHAT_ID — особистий Telegram) і,
// за бажанням, інші люди зі списків SITE_ADMIN_TELEGRAM_IDS / SITE_ADMIN_EMAILS (через кому).
// ADMIN_CHAT_ID — це група, тому вона сюди не входить.
const listEnv = (v) => String(v || '').split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean);
const SITE_ADMIN_TG = new Set([OWNER_CHAT_ID, ...listEnv(process.env.SITE_ADMIN_TELEGRAM_IDS)]
  .map((x) => String(x || '').trim()).filter((x) => /^\d+$/.test(x)));
const SITE_ADMIN_EMAILS = new Set(listEnv(process.env.SITE_ADMIN_EMAILS).map((x) => x.toLowerCase()));
function isSiteAdmin(u) {
  if (!u) return false;
  if (u.telegram_id && SITE_ADMIN_TG.has(String(u.telegram_id))) return true;
  return !!(u.google_sub && u.email && SITE_ADMIN_EMAILS.has(String(u.email).toLowerCase()));
}

// Сесія: випадковий токен у клієнта, у базі лише його хеш
async function createSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  await pool.query('DELETE FROM sessions WHERE expires_at < NOW()');
  await pool.query(
    `INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, NOW() + ($3 || ' days')::interval)`,
    [sha256(token), userId, String(SESSION_DAYS)]
  );
  await pool.query('UPDATE users SET last_login_at = NOW() WHERE id = $1', [userId]);
  return token;
}

// Хто робить запит (за заголовком Authorization: Bearer <токен>), або null
async function accountFromRequest(req) {
  const m = /^Bearer ([0-9a-f]{64})$/.exec(String(req.headers.authorization || ''));
  if (!m) return null;
  const tokenHash = sha256(m[1]);
  const r = await pool.query(
    `SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = $1 AND s.expires_at > NOW()`,
    [tokenHash]
  );
  return r.rows[0] ? { user: r.rows[0], tokenHash } : null;
}

async function requireAccount(req, res) {
  const account = await accountFromRequest(req);
  if (!account) res.status(401).json({ success: false, code: 'AUTH', message: 'Увійдіть в акаунт.' });
  return account;
}

let botUsernameCache = (process.env.BOT_USERNAME || '').replace(/^@/, '').trim();
async function getBotUsername() {
  if (botUsernameCache) return botUsernameCache;
  try {
    const me = await bot.getMe();
    if (me && me.username) botUsernameCache = me.username;
  } catch (e) {
    console.error('Не вдалося отримати імʼя бота:', e.message);
  }
  return botUsernameCache || 'priwetabot';
}

const authStartLimit = createLimiter({ windowMs: 10 * 60 * 1000, max: 30, message: TOO_MANY });
const authLoginLimit = createLimiter({ windowMs: 10 * 60 * 1000, max: 20, message: TOO_MANY });

app.get('/api/auth/config', async (req, res) => {
  res.json({ success: true, botUsername: await getBotUsername(), googleClientId: GOOGLE_CLIENT_ID || null });
});

/* ---------- Telegram: сайт видає код, клієнт підтверджує вхід у боті ---------- */
const LOGIN_TTL = 10 * 60 * 1000;
const LOGIN_MAX_PENDING = 5000;
const loginRequests = new Map(); // code -> { secretHash, status, tg, userId, expires }
setInterval(() => {
  const now = Date.now();
  for (const [code, r] of loginRequests) if (r.expires < now) loginRequests.delete(code);
}, 60 * 1000).unref();

const LOGIN_STALE = '⌛ Посилання для входу застаріло. Поверніться на сайт і натисніть «Увійти через Telegram» ще раз.';

app.post('/api/auth/telegram/start', authStartLimit, async (req, res) => {
  if (!authOrigin(req, res)) return;
  const code = crypto.randomBytes(10).toString('hex');   // іде в посилання на бота
  const secret = crypto.randomBytes(24).toString('hex'); // лишається в браузері, яким почали вхід
  if (loginRequests.size >= LOGIN_MAX_PENDING) loginRequests.delete(loginRequests.keys().next().value);
  loginRequests.set(code, { secretHash: sha256(secret), status: 'pending', expires: Date.now() + LOGIN_TTL });
  res.set('Cache-Control', 'no-store');
  res.json({
    success: true, code, secret,
    link: `https://t.me/${await getBotUsername()}?start=login_${code}`,
    expiresIn: LOGIN_TTL / 1000
  });
});

app.post('/api/auth/telegram/poll', async (req, res) => {
  try {
    if (!authOrigin(req, res)) return;
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const code = String(b.code || '');
    const r = /^[0-9a-f]{20}$/.test(code) ? loginRequests.get(code) : null;
    const secretHash = sha256(b.secret || '');
    res.set('Cache-Control', 'no-store');

    if (!r || r.expires < Date.now() ||
        !crypto.timingSafeEqual(Buffer.from(r.secretHash), Buffer.from(secretHash))) {
      return res.json({ success: true, status: 'expired' });
    }
    if (r.status === 'denied') {
      loginRequests.delete(code);
      return res.json({ success: true, status: 'denied' });
    }
    if (r.status !== 'confirmed') {
      return res.json({ success: true, status: 'pending', opened: r.status === 'awaiting' });
    }

    loginRequests.delete(code); // код одноразовий: видаляємо до будь-яких await
    const token = await createSession(r.userId);
    const u = await pool.query('SELECT * FROM users WHERE id = $1', [r.userId]);
    res.json({ success: true, status: 'ok', token, user: publicUser(u.rows[0]) });
  } catch (e) {
    console.error('auth poll:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});

// Клієнт відкрив у Telegram посилання ...?start=login_<code>
async function handleLoginStart(msg, code) {
  const chatId = msg.chat.id;
  if (msg.chat.type !== 'private' || !msg.from || msg.from.is_bot) return;

  const r = /^[0-9a-f]{20}$/.test(code) ? loginRequests.get(code) : null;
  const takenByOther = r && r.tg && r.tg.id !== msg.from.id;
  if (!r || r.expires < Date.now() || takenByOther || (r.status !== 'pending' && r.status !== 'awaiting')) {
    return bot.sendMessage(chatId, LOGIN_STALE);
  }

  r.status = 'awaiting';
  r.tg = {
    id: msg.from.id,
    name: [msg.from.first_name, msg.from.last_name].filter(Boolean).join(' ').slice(0, 60),
    username: msg.from.username || ''
  };

  // Питаємо явно: якщо посилання людині підсунув хтось інший, вона натисне «Це не я»
  return bot.sendMessage(
    chatId,
    '🔐 Вхід на сайт LEVEL VR CLUB\n\nВи щойно натиснули «Увійти через Telegram» на нашому сайті?\n\n' +
    'Якщо ні, натисніть «Це не я»: можливо, хтось намагається увійти у ваш акаунт.',
    { reply_markup: { inline_keyboard: [[
      { text: '✅ Так, увійти', callback_data: `login_ok_${code}` },
      { text: '❌ Це не я', callback_data: `login_no_${code}` }
    ]] } }
  );
}

async function handleLoginCallback(query) {
  const m = /^login_(ok|no)_([0-9a-f]{20})$/.exec(query.data);
  if (!m || !query.message) return;
  const where = { chat_id: query.message.chat.id, message_id: query.message.message_id };
  const r = loginRequests.get(m[2]);

  if (!r || r.expires < Date.now() || r.status !== 'awaiting' || !r.tg || r.tg.id !== query.from.id) {
    return bot.editMessageText(LOGIN_STALE, where);
  }

  if (m[1] === 'no') {
    r.status = 'denied';
    return bot.editMessageText('❌ Вхід скасовано. У ваш акаунт ніхто не увійшов.', where);
  }

  const u = await pool.query(
    `INSERT INTO users (telegram_id, name, username) VALUES ($1, $2, $3)
     ON CONFLICT (telegram_id) DO UPDATE
       SET username = EXCLUDED.username, name = COALESCE(NULLIF(users.name, ''), EXCLUDED.name)
     RETURNING *`,
    [String(r.tg.id), r.tg.name, r.tg.username]
  );
  r.userId = u.rows[0].id;
  r.status = 'confirmed';
  await bot.editMessageText('✅ Вхід підтверджено. Поверніться на сайт: кабінет відкриється сам.', where);

  if (!u.rows[0].phone) {
    await bot.sendMessage(
      where.chat_id,
      'Щоб ми могли звʼязатися з вами щодо бронювань, поділіться номером телефону (це потрібно лише один раз).',
      { reply_markup: {
        keyboard: [[{ text: '📱 Поділитися номером', request_contact: true }]],
        resize_keyboard: true, one_time_keyboard: true
      } }
    );
  }
}

// Клієнт натиснув «Поділитися номером»
bot.on('message', async (msg) => {
  if (!msg.contact || !msg.from || msg.chat.type !== 'private') return;
  try {
    if (msg.contact.user_id !== msg.from.id) {
      return bot.sendMessage(msg.chat.id, 'Надішліть, будь ласка, саме свій номер кнопкою «Поділитися номером».');
    }
    const digits = String(msg.contact.phone_number || '').replace(/\D/g, '');
    if (digits.length < 10 || digits.length > 15) return;
    const r = await pool.query('UPDATE users SET phone = $1, phone_verified = TRUE WHERE telegram_id = $2', [`+${digits}`, String(msg.from.id)]);
    if (r.rowCount) {
      await bot.sendMessage(msg.chat.id, '✅ Дякуємо! Номер збережено.', { reply_markup: { remove_keyboard: true } });
    }
  } catch (e) {
    console.error('Помилка збереження номера:', e.message);
  }
});

/* ---------- Google: сайт надсилає ID-токен, сервер перевіряє підпис Google ---------- */
let googleKeys = { byKid: new Map(), expires: 0, fetchedAt: 0 };

async function loadGoogleKeys(force) {
  const now = Date.now();
  if (!force && googleKeys.byKid.size && googleKeys.expires > now) return googleKeys.byKid;
  if (force && now - googleKeys.fetchedAt < 60 * 1000) return googleKeys.byKid; // не частіше ніж раз на хвилину

  const r = await axios.get('https://www.googleapis.com/oauth2/v3/certs', { timeout: 8000 });
  const byKid = new Map();
  for (const jwk of (r.data && r.data.keys) || []) {
    if (jwk.kty === 'RSA' && jwk.kid) byKid.set(jwk.kid, crypto.createPublicKey({ key: jwk, format: 'jwk' }));
  }
  if (!byKid.size) throw new Error('Google не віддав ключі');
  const maxAge = Number((/max-age=(\d+)/.exec((r.headers && r.headers['cache-control']) || '') || [])[1]) || 3600;
  googleKeys = { byKid, expires: now + Math.min(maxAge, 24 * 3600) * 1000, fetchedAt: now };
  return byKid;
}

// Повертає вміст токена або кидає помилку. Перевіряє: підпис, для кого виданий, ким і чи не прострочений.
async function verifyGoogleIdToken(idToken) {
  const raw = String(idToken || '');
  const parts = raw.split('.');
  if (raw.length > 8192 || parts.length !== 3) throw new Error('формат');

  const decode = (p) => JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
  const header = decode(parts[0]);
  const payload = decode(parts[1]);
  if (header.alg !== 'RS256' || typeof header.kid !== 'string') throw new Error('алгоритм');

  let key = (await loadGoogleKeys(false)).get(header.kid);
  if (!key) key = (await loadGoogleKeys(true)).get(header.kid); // Google періодично змінює ключі
  if (!key) throw new Error('невідомий ключ');

  const signed = Buffer.from(`${parts[0]}.${parts[1]}`);
  if (!crypto.verify('RSA-SHA256', signed, key, Buffer.from(parts[2], 'base64url'))) throw new Error('підпис');

  const now = Date.now() / 1000;
  if (payload.aud !== GOOGLE_CLIENT_ID) throw new Error('aud');
  if (payload.iss !== 'accounts.google.com' && payload.iss !== 'https://accounts.google.com') throw new Error('iss');
  if (!(Number(payload.exp) > now)) throw new Error('прострочений');
  if (payload.nbf && Number(payload.nbf) > now + 60) throw new Error('nbf');
  if (typeof payload.sub !== 'string' || !payload.sub) throw new Error('sub');
  return payload;
}

app.post('/api/auth/google', authLoginLimit, async (req, res) => {
  try {
    if (!authOrigin(req, res)) return;
    if (!GOOGLE_CLIENT_ID) {
      return res.status(503).json({ success: false, message: 'Вхід через Google не налаштовано.' });
    }

    let payload;
    try {
      payload = await verifyGoogleIdToken(req.body && req.body.credential);
    } catch (e) {
      console.warn('Google-вхід відхилено:', e.message);
      return res.status(401).json({ success: false, message: 'Не вдалося підтвердити вхід через Google. Спробуйте ще раз.' });
    }

    // Акаунт шукаємо лише за sub (незмінний ідентифікатор Google), а не за email
    const u = await pool.query(
      `INSERT INTO users (google_sub, email, name) VALUES ($1, $2, $3)
       ON CONFLICT (google_sub) DO UPDATE
         SET email = EXCLUDED.email, name = COALESCE(NULLIF(users.name, ''), EXCLUDED.name)
       RETURNING *`,
      [payload.sub, (payload.email_verified === true || payload.email_verified === 'true') ? String(payload.email || '').slice(0, 200) : '', String(payload.name || payload.given_name || '').slice(0, 60)]
    );
    const token = await createSession(u.rows[0].id);
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, token, user: publicUser(u.rows[0]) });
  } catch (e) {
    console.error('auth google:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});

/* ---------- Кабінет ---------- */
app.get('/api/me', async (req, res) => {
  try {
    const account = await requireAccount(req, res);
    if (!account) return;
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, user: publicUser(account.user) });
  } catch (e) {
    console.error('me:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});

app.get('/api/me/bookings', async (req, res) => {
  try {
    const account = await requireAccount(req, res);
    if (!account) return;

    const r = await pool.query(
      `SELECT id, booking_date, booking_time, total_price, cart_details, confirmed, bonus_used
         FROM bookings WHERE user_id = $1
        ORDER BY booking_date DESC, booking_time DESC LIMIT 100`,
      [account.user.id]
    );

    const today = kyivToday();
    const upcoming = [];
    const past = [];
    for (const b of r.rows) {
      let cart = b.cart_details;
      if (typeof cart === 'string') { try { cart = JSON.parse(cart); } catch { cart = []; } }
      const items = (Array.isArray(cart) ? cart : []).map((i) => ({
        device: String(i.device || ''), duration: Number(i.duration) || 0, price: Number(i.price) || 0, persons: Number(i.persons) || undefined, place: placeOf(i)
      }));
      const longest = Math.max(1, ...items.map((i) => i.duration));
      const endMin = (toMin(b.booking_time) || 0) + longest * 60;
      const isPast = b.booking_date < today.date || (b.booking_date === today.date && endMin <= today.min);
      (isPast ? past : upcoming).push({
        id: b.id, date: b.booking_date, time: b.booking_time,
        total: Number(b.total_price) || 0, confirmed: !!b.confirmed, items, bonusUsed: Number(b.bonus_used) || 0
      });
    }
    upcoming.reverse(); // найближчі зверху

    res.set('Cache-Control', 'no-store');
    res.json({ success: true, upcoming, past });
  } catch (e) {
    console.error('me/bookings:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});

// Клієнт сам скасовує свою бронь (не пізніше ніж за 2 години до початку)
app.post('/api/me/booking/cancel', async (req, res) => {
  try {
    if (!authOrigin(req, res)) return;
    const account = await requireAccount(req, res);
    if (!account) return;
    const id = bookingIdFrom(req.body);
    if (!id) return res.status(400).json({ success: false, message: 'Некоректне бронювання.' });
    const f = await pool.query('SELECT * FROM bookings WHERE id = $1 AND user_id = $2', [id, account.user.id]);
    const b = f.rows[0];
    if (!b) return res.status(404).json({ success: false, message: 'Бронювання не знайдено.' });
    const now = kyivToday(), start = toMin(b.booking_time);
    const minsLeft = b.booking_date > now.date ? 1e9 : (b.booking_date < now.date ? -1 : start - now.min);
    if (minsLeft < 120) {
      return res.status(400).json({ success: false, message: 'Скасувати онлайн можна не пізніше ніж за 2 години до гри. Зателефонуйте в клуб: 098 589 73 88.' });
    }
    const r = await pool.query('DELETE FROM bookings WHERE id = $1 AND user_id = $2 RETURNING *', [id, account.user.id]);
    if (!r.rows[0]) return res.status(404).json({ success: false, message: 'Бронювання вже скасоване.' });
    await refundBookingBonus(r.rows[0]);
    tellGroup(`🚫 Клієнт сам скасував #${id} (${b.name}, ${b.phone}, ${fmtDate(b.booking_date)} ${b.booking_time}) у застосунку`);
    pushToAdmins(`🚫 ${b.name} скасував бронь на ${fmtDate(b.booking_date).slice(0, 5)} ${b.booking_time}`);
    res.json({ success: true });
  } catch (e) {
    console.error('me/cancel:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});

// Клієнт сам переносить бронь: ті самі правила, що й для нової, не пізніше ніж за 2 години і не більше 3 разів
const MOVE_MAX = 3;
app.post('/api/me/booking/move', async (req, res) => {
  try {
    if (!authOrigin(req, res)) return;
    const account = await requireAccount(req, res);
    if (!account) return;
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const bad = (code, message, more) => res.status(code).json({ success: false, message, ...more });
    const id = bookingIdFrom(body);
    if (!id) return bad(400, 'Некоректне бронювання.');
    const b = (await pool.query('SELECT * FROM bookings WHERE id = $1 AND user_id = $2', [id, account.user.id])).rows[0];
    if (!b) return bad(404, 'Бронювання не знайдено.');
    if (isBirthdayCart(b.cart_details)) return bad(400, `День народження переносимо лише за телефоном. ${CALL_US}`);
    const now = kyivToday();
    const minsLeft = b.booking_date > now.date ? 1e9 : (b.booking_date < now.date ? -1 : toMin(b.booking_time) - now.min);
    if (minsLeft < 120) return bad(400, `Перенести онлайн можна не пізніше ніж за 2 години до гри. ${CALL_US}`);
    if ((Number(b.moves) || 0) >= MOVE_MAX) return bad(400, `Цю бронь уже переносили ${MOVE_MAX} рази. ${CALL_US}`);

    const cart = parseCart(b.cart_details);
    // Ціну не чіпаємо, перевіряємо лише дату, час і тривалість
    const v = validateBooking({ name: 'Клієнт', phone: '+380000000000', date: body.date, time: body.time, cart });
    if (v.error) return bad(400, v.error);
    const { date, time } = v.data;
    if (b.booking_date === date && b.booking_time === time) return bad(400, 'Це вже поточні дата й час.');
    // Знижка за акцією залежить від часу гри: перераховуємо її для нового часу, базова ціна та сама
    let newCart = cart.map((i) => {
      const full = i.price + (i.discount || 0), off = i.duration > 0 ? promoOff(i.device, date, time, i.duration, full / i.duration).off : 0;
      return { ...i, price: full - off, discount: off || undefined };
    });
    const sumOf = (c) => c.reduce((a, i) => a + i.price, 0);
    const oldTotal = Number(b.total_price) || 0, newTotal = Math.max(0, oldTotal - sumOf(cart) + sumOf(newCart));
    if (newTotal > oldTotal && body.agree !== true) {
      return bad(409, `На цей час акція не діє, тому гра коштуватиме ${newTotal} грн замість ${oldTotal} грн. Перенести?`, { code: 'PRICE', total: newTotal });
    }

    const db = await pool.connect();
    let moved;
    try {
      await db.query('BEGIN');
      await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`bookings:${date}`]);
      const day = await loadDayRows(db, date, id);
      const gf = genRuleFail(date, time, cart);
      const verdict = gf ? { ok: false, message: gf, suggestions: [] } : evaluateRequest(dayIntervals(day.rows), date, time, cart);
      if (verdict.place && body.agree !== true) {
        await db.query('ROLLBACK');
        return bad(409, `${verdict.message.split('.')[0]}. Інша приставка вільна. Перенести без вибору місця?`, { code: 'PLACE' });
      }
      if (verdict.place) newCart = anyPlace(newCart);
      else if (!verdict.ok) {
        await db.query('ROLLBACK');
        return bad(409, verdict.message, { code: 'UNAVAILABLE', suggestions: verdict.suggestions || [] });
      }
      // Новий час адмін підтверджує заново; стара дата в умові — щоб два запити одночасно не перенесли двічі
      moved = (await db.query(
        `UPDATE bookings SET booking_date = $1, booking_time = $2, confirmed = FALSE, moves = moves + 1, cart_details = $7, total_price = $8
          WHERE id = $3 AND user_id = $4 AND booking_date = $5 AND booking_time = $6 RETURNING *`,
        [date, time, id, account.user.id, b.booking_date, b.booking_time, JSON.stringify(newCart), newTotal])).rows[0];
      await db.query(moved ? 'COMMIT' : 'ROLLBACK');
    } catch (e) {
      try { await db.query('ROLLBACK'); } catch (_) { /* вже відкочено */ }
      throw e;
    } finally {
      db.release();
    }
    if (!moved) return bad(409, 'Бронювання щойно змінилося. Оновіть сторінку.');

    const oldStr = `${fmtDate(b.booking_date)} ${b.booking_time}`, newStr = `${fmtDate(date)} ${time}`;
    bot.sendMessage(ADMIN_CHAT_ID,
      `🔄 Клієнт сам переніс бронь #${id}\n\n👤 ${b.name}\n📞 ${b.phone}\n🛒 ${newCart.map((i) => `${devName(i)}, ${i.duration} год`).join(' + ')}\n\n❌ Було: ${oldStr}\n✅ Тепер: ${newStr}${newTotal !== oldTotal ? `\n💰 ${oldTotal} → ${newTotal} грн (акція)` : ''}\n\n⏳ СТАТУС: ОЧІКУЄ ПІДТВЕРДЖЕННЯ`,
      { reply_markup: bookingKeyboard(id, false) }).catch((e) => console.error('me/move group:', e.message));
    pushToAdmins(`🔄 ${b.name} переніс бронь: ${oldStr.slice(0, 5)} ${b.booking_time} → ${newStr.slice(0, 5)} ${time}`);
    res.json({ success: true, date, time, total: newTotal });
  } catch (e) {
    console.error('me/move:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});

/* ---------- Лист очікування ---------- */
const WAIT_MAX = 5;
// Чекати є сенс, лише якщо в порожньому залі замовлення вмістилося б, а гра ще попереду і в робочі години
function canWait(date, time, cart) {
  const now = kyivToday(), start = toMin(time);
  return !isBirthdayCart(cart) && date <= shiftDate(now.date, 365) && (date > now.date || (date === now.date && start - now.min >= 30))
    && start >= OPEN_MIN && start <= LAST_START_MIN && !lateStartFail(start, cart) && !closingFail(start, cart)
    && evaluateRequest([], date, time, cart).ok;
}
const waitOut = (w) => ({ id: w.id, date: w.wait_date, time: w.wait_time, items: parseCart(w.cart), notified: !!w.notified_at });

app.get('/api/me/waitlist', async (req, res) => {
  try {
    const account = await requireAccount(req, res);
    if (!account) return;
    const r = await pool.query('SELECT * FROM waitlist WHERE user_id = $1 AND wait_date >= $2 ORDER BY wait_date, wait_time', [account.user.id, kyivToday().date]);
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, list: r.rows.map(waitOut) });
  } catch (e) {
    console.error('waitlist:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});

app.post('/api/me/waitlist', async (req, res) => {
  try {
    if (!authOrigin(req, res)) return;
    const account = await requireAccount(req, res);
    if (!account) return;
    const u = account.user;
    if (await phoneBlocked(u.phone)) return res.status(403).json({ success: false, message: BLOCKED_MSG });
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const items = (Array.isArray(body.cart) ? body.cart : []).slice(0, 11).map((i) => ({ ...(i && typeof i === 'object' ? i : {}), price: 0 }));
    const v = validateBooking({ name: 'Клієнт', phone: '+380000000000', date: body.date, time: body.time, cart: items }, true);
    if (v.error) return res.status(400).json({ success: false, message: v.error });
    const { date, time } = v.data, cart = anyPlace(v.data.cart);
    if (isBirthdayCart(cart)) return res.status(400).json({ success: false, message: `Про день народження домовмося телефоном. ${CALL_US}` });
    if (!canWait(date, time, cart)) return res.status(400).json({ success: false, message: `На цей час чекати не вийде. ${CALL_US}` });
    // Є куди написати? Telegram або сповіщення застосунку
    if (!u.telegram_id && !(await pool.query('SELECT 1 FROM push_subs WHERE user_id = $1 LIMIT 1', [u.id])).rows.length) {
      return res.status(400).json({ success: false, code: 'NO_CHANNEL', message: 'Нам нікуди вам написати. Увійдіть через Telegram або увімкніть сповіщення в застосунку.' });
    }
    const day = await loadDayRows(pool, date);
    if (!genRuleFail(date, time, cart) && evaluateRequest(dayIntervals(day.rows), date, time, cart).ok) {
      return res.json({ success: true, free: true, message: 'Місце вже вільне, можна бронювати.' });
    }
    const n = await pool.query('SELECT COUNT(*)::int AS n FROM waitlist WHERE user_id = $1 AND wait_date >= $2 AND notified_at IS NULL AND NOT (wait_date = $3 AND wait_time = $4)',
      [u.id, kyivToday().date, date, time]);
    if (n.rows[0].n >= WAIT_MAX) return res.status(400).json({ success: false, message: `Можна чекати не більше ${WAIT_MAX} місць одночасно.` });
    const added = await pool.query(`INSERT INTO waitlist (user_id, wait_date, wait_time, cart) VALUES ($1, $2, $3, $4)
      ON CONFLICT (user_id, wait_date, wait_time) DO UPDATE SET cart = EXCLUDED.cart, notified_at = NULL, created_at = NOW() RETURNING (xmax = 0) AS fresh`, [u.id, date, time, JSON.stringify(cart)]);
    if (added.rows[0] && added.rows[0].fresh) pool.query('INSERT INTO wait_log (wait_date, wait_time, what) VALUES ($1, $2, $3)', [date, time, cart.map((i) => i.device).join(', ').slice(0, 200)]).catch(() => {});
    res.json({ success: true, message: `Напишемо${u.telegram_id ? ' у Telegram' : ''}, щойно звільниться місце на ${fmtDate(date).slice(0, 5)} о ${time}.` });
  } catch (e) {
    console.error('waitlist add:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});

app.post('/api/me/waitlist/remove', async (req, res) => {
  try {
    if (!authOrigin(req, res)) return;
    const account = await requireAccount(req, res);
    if (!account) return;
    const id = bookingIdFrom(req.body);
    if (id) await pool.query('DELETE FROM waitlist WHERE id = $1 AND user_id = $2', [id, account.user.id]);
    res.json({ success: true });
  } catch (e) {
    console.error('waitlist remove:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});

// Щохвилини дивимось, чи не звільнилося місце. Пишемо всім, хто чекає: хто перший забронює, того й місце
let waitJobRunning = false;
async function waitJob() {
  if (waitJobRunning) return;
  waitJobRunning = true;
  try {
    const now = kyivToday();
    await pool.query('DELETE FROM waitlist WHERE wait_date < $1', [now.date]);
    // клієнт уже має бронь на цей час — чекати нічого
    await pool.query('DELETE FROM waitlist w USING bookings b WHERE b.user_id = w.user_id AND b.booking_date = w.wait_date AND b.booking_time = w.wait_time');
    const r = await pool.query(`SELECT w.*, u.telegram_id FROM waitlist w JOIN users u ON u.id = w.user_id WHERE w.notified_at IS NULL ORDER BY w.wait_date, w.created_at LIMIT 300`);
    const days = new Map();
    for (const w of r.rows) {
      const date = w.wait_date, time = w.wait_time, cart = parseCart(w.cart);
      if (date === now.date) {
        if (toMin(time) - now.min < 30) continue; // вже не встигне
        if (process.uptime() < 180) continue;     // після перезапуску чекаємо, доки програма клубу скаже, хто грає
      }
      if (!days.has(date)) days.set(date, dayIntervals((await loadDayRows(pool, date)).rows));
      if (genRuleFail(date, time, cart) || !evaluateRequest(days.get(date), date, time, cart).ok) continue;
      const upd = await pool.query('UPDATE waitlist SET notified_at = NOW() WHERE id = $1 AND notified_at IS NULL RETURNING id', [w.id]);
      if (!upd.rows[0]) continue;
      const text = `🔔 Звільнилося місце в LEVEL VR CLUB: ${fmtDate(date).slice(0, 5)} о ${time}, ${cart.map((i) => i.device).join(', ')}. Забронюйте, поки вільно.`;
      const url = `/index.html?wait=${w.id}`;
      pushToUser(w.user_id, 'Звільнилося місце', text.replace(/^🔔 /, ''), url);
      if (w.telegram_id) {
        bot.sendMessage(w.telegram_id, text, { reply_markup: { inline_keyboard: [[{ text: 'Забронювати', url: `${String(SITE_URL || 'https://level-vr-club.vn.ua').replace(/\/+$/, '')}${url}` }]] } })
          .catch((e) => console.error('waitlist tg:', e.message));
      }
    }
  } catch (e) {
    console.error('waitlist job:', e.message);
  } finally {
    waitJobRunning = false;
  }
}
cron.schedule('* * * * *', waitJob);

/* ---------- День народження і участь у рейтингу ---------- */
app.post('/api/me/birthday', async (req, res) => {
  try {
    if (!authOrigin(req, res)) return;
    const account = await requireAccount(req, res);
    if (!account) return;
    const d = Number(req.body && req.body.day), m = Number(req.body && req.body.month);
    const clear = !d && !m;
    // 2024 — високосний: 29 лютого теж дозволяємо
    const t = new Date(Date.UTC(2024, m - 1, d));
    if (!clear && !(Number.isInteger(d) && Number.isInteger(m) && m >= 1 && m <= 12 && t.getUTCMonth() === m - 1 && t.getUTCDate() === d)) {
      return res.status(400).json({ success: false, message: 'Вкажіть день і місяць народження.' });
    }
    const val = clear ? null : t.toISOString().slice(5, 10);
    const u = await pool.query(
      `UPDATE users SET birthday_set_at = CASE WHEN birthday IS DISTINCT FROM $2 THEN NOW() ELSE birthday_set_at END, birthday = $2 WHERE id = $1 RETURNING *`, [account.user.id, val]);
    res.json({ success: true, user: publicUser(u.rows[0]) });
  } catch (e) {
    console.error('me/birthday:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});

app.post('/api/me/rating', async (req, res) => {
  try {
    if (!authOrigin(req, res)) return;
    const account = await requireAccount(req, res);
    if (!account) return;
    await pool.query('UPDATE users SET in_rating = $2 WHERE id = $1', [account.user.id, !!(req.body && req.body.on)]);
    res.json({ success: true, inRating: !!(req.body && req.body.on) });
  } catch (e) {
    console.error('me/rating:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});

app.post('/api/me/news', async (req, res) => {
  try {
    if (!authOrigin(req, res)) return;
    const account = await requireAccount(req, res);
    if (!account) return;
    const on = !!(req.body && req.body.on);
    await pool.query('UPDATE users SET news_ok = $2 WHERE id = $1', [account.user.id, on]);
    res.json({ success: true, newsOk: on });
  } catch (e) {
    console.error('me/news:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});

app.get('/api/rating', async (req, res) => {
  try {
    const account = await requireAccount(req, res);
    if (!account) return;
    const month = kyivToday().date.slice(0, 7);
    const all = await ratingRows(month);
    const mine = all.find((x) => x.id === account.user.id);
    const list = all.filter((x) => x.in_rating && !isSiteAdmin(x));
    const place = list.findIndex((x) => x.id === account.user.id) + 1;
    const last = (await pool.query(`SELECT r.month, u.name FROM rating_prizes r JOIN users u ON u.id = r.user_id AND u.in_rating ORDER BY r.month DESC LIMIT 1`)).rows[0];
    res.set('Cache-Control', 'no-store');
    res.json({
      success: true, month, joined: !!account.user.in_rating, prizeHours: RATING.hours, minPlayers: RATING.min,
      top: list.slice(0, 10).map((x, i) => ({ place: i + 1, name: firstName(x.name), points: x.points, me: x.id === account.user.id })),
      me: { points: mine ? mine.points : 0, place: place || null },
      winner: last ? { month: last.month, name: firstName(last.name) } : null
    });
  } catch (e) {
    console.error('rating:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});

app.post('/api/me/profile', async (req, res) => {
  try {
    if (!authOrigin(req, res)) return;
    const account = await requireAccount(req, res);
    if (!account) return;

    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const clean = (v, max) => String(v ?? '').replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
    const name = clean(b.name, 60);
    const phone = clean(b.phone, 25);
    const digits = phone.replace(/\D/g, '');

    if (name.length < 2) return res.status(400).json({ success: false, message: 'Вкажіть, будь ласка, ім’я.' });
    if (!/^[+\d\s()\-.]+$/.test(phone) || digits.length < 10 || digits.length > 13) {
      return res.status(400).json({ success: false, message: 'Вкажіть коректний номер телефону.' });
    }

    // Чужий номер відкривав би чужі бронювання й бали: зайнятий номер не приймаємо
    const changed = phoneTail(phone) !== phoneTail(account.user.phone);
    if (changed && await phoneTaken(phone, account.user.id)) {
      return res.status(409).json({ success: false, message: `Цей номер уже є в іншому акаунті. Увійдіть у той акаунт. Якщо це ваш номер, зверніться до нас. ${CALL_US}` });
    }
    const u = await pool.query('UPDATE users SET name = $1, phone = $2, phone_verified = CASE WHEN $4::boolean THEN FALSE ELSE phone_verified END WHERE id = $3 RETURNING *', [name, phone, account.user.id, changed]);
    res.json({ success: true, user: publicUser(u.rows[0]) });
  } catch (e) {
    console.error('me/profile:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});

// Видалення акаунта (вимога Google Play): прибираємо профіль, бали, сесії й сповіщення.
// Бронювання лишаються в історії клубу, але вже не привʼязані до людини.
app.post('/api/me/delete', async (req, res) => {
  // З'єднання беремо лише після перевірки входу: інакше запити без входу
  // займали б увесь пул і чекали одне на одного
  let client;
  try {
    if (!authOrigin(req, res)) return;
    const account = await requireAccount(req, res);
    if (!account) return;
    const uid = account.user.id;
    client = await pool.connect();
    await client.query('BEGIN');
    // минулі бронювання знеособлюємо повністю; майбутні лишаємо з контактом, щоб клуб міг звʼязатись щодо вже заброньованої гри
    await client.query('DELETE FROM noshows WHERE tail = $1', [phoneTail(account.user.phone)]);
    await client.query(`UPDATE bookings SET name = 'Видалений акаунт', phone = '—' WHERE user_id = $1 AND booking_date < $2`, [uid, kyivToday().date]);
    await client.query('UPDATE bookings SET user_id = NULL, client_chat_id = NULL WHERE user_id = $1', [uid]);
    await client.query('DELETE FROM bonus_tx WHERE user_id = $1', [uid]);
    await client.query('DELETE FROM bonus_vouchers WHERE user_id = $1', [uid]);
    await client.query('DELETE FROM event_awards WHERE user_id = $1', [uid]);
    await client.query('UPDATE rating_prizes SET user_id = NULL WHERE user_id = $1', [uid]);
    await client.query('UPDATE users SET referred_by = NULL WHERE referred_by = $1', [uid]);
    await client.query('DELETE FROM push_subs WHERE user_id = $1', [uid]);
    await client.query('DELETE FROM chats WHERE user_id = $1', [uid]);
    await client.query('DELETE FROM sessions WHERE user_id = $1', [uid]);
    await client.query('DELETE FROM users WHERE id = $1', [uid]);
    await client.query('COMMIT');
    tellGroup(`🗑 Клієнт видалив свій акаунт (${account.user.name || 'без імені'}${account.user.phone ? ', ' + account.user.phone : ''})`);
    res.json({ success: true });
  } catch (e) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    console.error('me/delete:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  } finally { if (client) client.release(); }
});

app.post('/api/auth/logout', async (req, res) => {
  try {
    const account = await accountFromRequest(req);
    if (account) await pool.query('DELETE FROM sessions WHERE token_hash = $1', [account.tokenHash]);
    res.json({ success: true });
  } catch (e) {
    console.error('logout:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});

/* ================= BOOK ================= */
// Екранування для parse_mode HTML: імена/коментарі з сайту можуть містити < > &
const escapeHtml = (v) => String(v ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;');

app.post('/api/book', bookBurstLimit, bookDailyLimit, async (req, res) => {
  try {
    if (!isAllowedOrigin(req.headers.origin)) {
      return res.status(403).json({ success: false, message: 'Заборонено.' });
    }

    const body = req.body && typeof req.body === 'object' ? req.body : {};

    // 1. Приманка для ботів: людина цього прихованого поля не бачить і не заповнює
    if (body.website) {
      console.warn('Спам-бот: заповнене приховане поле, IP', clientIp(req));
      return res.json({ success: true, orderId: 0, claimToken: '' });
    }

    // 2. Токен форми (час, підпис, одноразовість)
    const tokenCheck = checkFormToken(body.formToken);
    if (tokenCheck.error) {
      return res.status(400).json({ success: false, code: 'TOKEN', message: tokenCheck.error });
    }

    // 3. Валідація й очищення даних
    const v = validateBooking(body, true);
    if (v.error) return res.status(400).json({ success: false, code: 'INVALID', message: v.error });
    const { name, phone, digits, date, time, cart, total, comment } = v.data;
    const fake = fakeBooking(name, digits, comment);
    if (fake) return res.status(400).json({ success: false, code: 'INVALID', message: fake });

    // Токен «спалюємо» лише після успішної валідації, щоб помилка в полі не вимагала оновлювати сторінку
    usedFormTokens.set(tokenCheck.nonce, Date.now() + FORM_TOKEN_MAX_AGE);

    // 4. Загальна стеля та ліміти на один номер
    if (globalCapReached()) {
      return res.status(429).json({ success: false, code: 'RATE', message: `Зараз дуже багато заявок. ${CALL_US}` });
    }

    const tail = digits.slice(-9);
    const account = await accountFromRequest(req).catch(() => null);
    if (await phoneBlocked(phone, account && account.user.phone)) return res.status(403).json({ success: false, code: 'BLOCKED', message: BLOCKED_MSG });
    const ip = clientIp(req), used = guestPhones(ip);
    if (!account && !used.has(tail) && used.size >= GUEST_PHONES_MAX) {
      return res.status(429).json({ success: false, code: 'RATE', message: `Звідси вже бронювали на кілька різних номерів. Увійдіть у кабінет і спробуйте ще раз. ${CALL_US}` });
    }
    const recent = await pool.query(
      `SELECT COUNT(*)::int AS n FROM bookings WHERE ${PHONE_TAIL_SQL} = $1 AND created_at > NOW() - INTERVAL '24 hours'`,
      [tail]
    );
    if (recent.rows[0].n >= 4) {
      return res.status(429).json({ success: false, code: 'RATE', message: `З цього номера вже створено кілька бронювань. ${CALL_US}` });
    }

    const dup = await pool.query(
      `SELECT id FROM bookings WHERE ${PHONE_TAIL_SQL} = $1 AND booking_date = $2 AND booking_time = $3 LIMIT 1`,
      [tail, date, time]
    );
    // Не підтверджених на один номер — не більше трьох: решту місць не займаємо, доки адмін не подзвонить
    const pend = await pool.query(`SELECT COUNT(*)::int AS n FROM bookings WHERE ${PHONE_TAIL_SQL} = $1 AND NOT COALESCE(confirmed, FALSE) AND NOT COALESCE(is_test, FALSE) AND booking_date >= $2`, [tail, kyivToday().date]);
    if (!dup.rows.length && pend.rows[0].n >= 3) {
      return res.status(429).json({ success: false, code: 'RATE', message: `Три ваші бронювання ще чекають підтвердження. ${CALL_US}` });
    }
    if (dup.rows.length) {
      return res.status(409).json({ success: false, code: 'DUPLICATE', message: `Бронювання на цей час для вашого номера вже існує. ${CALL_US}` });
    }

    // 5. Перевірка вільних місць і запис в одній транзакції: блокування по даті не дає
    //    двом клієнтам одночасно зайняти останню приставку.
    //    client_chat_id з запиту НЕ приймаємо: його ставить лише бот за секретним посиланням.
    //    Якщо клієнт увійшов в акаунт, бронювання привʼязується до нього, а Telegram для
    //    нагадувань береться з акаунта (перевірений входом), тож посилання на бота вже не потрібне.
    const accountChatId = account && account.user.telegram_id ? account.user.telegram_id : null;
    // Оплата балами: лише з акаунтом і не для дня народження (там своя ціна, бонусів немає)
    // Часткову оплату балами прибрано: бали тепер обмінюються лише на цілі години (/api/bonus/redeem)
    const wantsBonus = false;
    let bonusUsed = 0;

    const claimToken = crypto.randomBytes(8).toString('hex');
    const db = await pool.connect();
    let newId;
    try {
      await db.query('BEGIN');
      await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`bookings:${date}`]);

      const dayRows = await loadDayRows(db, date);
      const gf = genRuleFail(date, time, cart);
      const verdict = gf ? { ok: false, message: gf, suggestions: [] } : evaluateRequest(dayIntervals(dayRows.rows), date, time, cart);
      if (!verdict.ok) {
        await db.query('ROLLBACK');
        return res.status(409).json({
          success: false, code: 'UNAVAILABLE', message: verdict.message, suggestions: verdict.suggestions
        });
      }

      if (wantsBonus) {
        // Блокуємо рядок клієнта: два одночасні бронювання не спишуть ті самі бали двічі
        await db.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [account.user.id]);
        const balance = await bonusBalance(db, account.user.id);
        bonusUsed = Math.max(0, Math.min(balance, Math.floor(total * BONUS.maxShare / 100)));
      }

      const dbRes = await db.query(
        `INSERT INTO bookings (name, phone, booking_date, booking_time, total_price, cart_details, comment, claim_token, user_id, client_chat_id, bonus_used)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
        [name, phone, date, time, total, JSON.stringify(cart), comment, claimToken, account ? account.user.id : null, accountChatId, bonusUsed]
      );
      newId = dbRes.rows[0].id;
      if (bonusUsed > 0) {
        await addBonusTx(db, account.user.id, -bonusUsed, 'spend', newId, `Оплата бронювання на ${fmtDate(date).slice(0, 5)}`);
      }
      await db.query('COMMIT');
    } catch (e) {
      try { await db.query('ROLLBACK'); } catch (_) { /* вже відкочено */ }
      throw e;
    } finally {
      db.release();
    }
    acceptedAt.push(Date.now());
    if (!account) { used.set(tail, Date.now()); bookPhones.set(ip, used); }

    // Перше бронювання з акаунта без телефону: запамʼятовуємо номер, щоб наступного разу підставити
    if (account && !account.user.phone) {
      phoneTaken(phone, account.user.id).then((t) => t || pool.query('UPDATE users SET phone = $1 WHERE id = $2', [phone, account.user.id])).catch(() => {});
    }

    let tgMsg = `<b>👾 НОВЕ ЗАМОВЛЕННЯ #${newId}!</b>\n\n`;
    tgMsg += `👤 <b>Ім'я:</b> ${escapeHtml(name)}\n`;
    tgMsg += `📞 <b>Телефон:</b> <code>${escapeHtml(phone)}</code>\n`;
    tgMsg += `📅 <b>Дата:</b> ${escapeHtml(date)}\n`;
    tgMsg += `⏰ <b>Час:</b> ${escapeHtml(time)}\n\n`;
    tgMsg += `🛒 <b>ЗАМОВЛЕННЯ:</b>\n`;

    cart.forEach((item, idx) => {
      tgMsg += `${idx + 1}. ${escapeHtml(devName(item))} (${escapeHtml(item.duration)} год + 5 хв 🎁) — ${escapeHtml(item.price)} грн\n`;
    });

    tgMsg += `\n💰 <b>ЗАГАЛОМ: ${escapeHtml(total)} грн</b>${promoNote(cart)}`;
    const missed = await noshowCount(phone);
    if (missed) tgMsg += `\n⚠️ <b>Раніше не прийшов: ${timesWord(missed)}</b>`;
    if (bonusUsed > 0) tgMsg += `\n🎁 <b>Оплачено балами:</b> ${bonusUsed} грн\n💵 <b>До сплати в клубі: ${total - bonusUsed} грн</b>`;
    if (comment !== 'Немає') tgMsg += `\n\n💬 <b>Коментар:</b> <i>${escapeHtml(comment)}</i>`;
    tgMsg += `\n\n⏳ <b>СТАТУС: ОЧІКУЄ ПІДТВЕРДЖЕННЯ</b>`;

    // Бронювання вже збережене: якщо Telegram тимчасово не відповів, клієнту не показуємо помилку
    // (інакше він відправить форму ще раз і створить дубль)
    try {
      await bot.sendMessage(ADMIN_CHAT_ID, tgMsg, {
        parse_mode: 'HTML',
        reply_markup: bookingKeyboard(newId, false)
      });
    } catch (e) {
      console.error(`Не вдалося сповістити адміна про замовлення #${newId}:`, e.message);
    }

    pushToAdmins(`🆕 Нова бронь #${newId}: ${name}, ${fmtDate(date).slice(0, 5)} о ${time} · ${cart.map(devName).join(', ').slice(0, 60)}`);
    res.json({ success: true, orderId: newId, claimToken, botLinked: !!accountChatId, bonusUsed, toPay: total - bonusUsed, total });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, message: `Помилка сервера. Спробуйте пізніше. ${CALL_US}` });
  }
});

/* ================= CANCEL FLOW ================= */
const cancelReasons = {};
// chatId адміна -> гра, знайдена командою «+додати», яка чекає на «Так/Ні»
const pendingGameAdds = {};

/* ================= CALLBACK ================= */
bot.on('callback_query', async (query) => {
  // Кнопки підтвердження входу на сайт (натискає сам клієнт у своєму чаті з ботом)
  if (typeof query.data === 'string' && query.data.startsWith('login_')) {
    try {
      await handleLoginCallback(query);
    } catch (e) {
      console.error('Помилка підтвердження входу:', e.message);
    }
    return bot.answerCallbackQuery(query.id).catch(() => {});
  }

  // «Більше не надсилати» під новиною
  if (query.data === 'news:off') {
    const chat = String((query.from && query.from.id) || '');
    await pool.query('UPDATE users SET news_ok = FALSE WHERE telegram_id::text = $1', [chat]).catch((e) => console.error('news off:', e.message));
    return bot.answerCallbackQuery(query.id, { text: 'Готово. Новин більше не буде, нагадування про бронювання лишаться.', show_alert: true }).catch(() => {});
  }
  if (typeof query.data === 'string' && query.data.startsWith('rv:')) {
    try { await handleReviewCallback(query); } catch (e) { console.error('review cb:', e.message); }
    return bot.answerCallbackQuery(query.id).catch(() => {});
  }
  const action = String(query.data || '');
  const ack = (text) => bot.answerCallbackQuery(query.id, text ? { text } : undefined).catch(() => {});

  // Дуже старі повідомлення Telegram надсилає без query.message
  if (!query.message) return ack('Повідомлення застаріло');

  const chatId = query.message.chat.id;
  const messageId = query.message.message_id;
  if (!isAdmin(chatId)) return ack();

  try {
    /* ---- підтвердження гри, знайденої командою «+додати» ---- */
    if (action === 'gameadd_yes' || action === 'gameadd_no') {
      // Повідомлення з обкладинкою редагується як підпис, без обкладинки як текст
      const edit = (text) => (query.message.photo
        ? bot.editMessageCaption(text, { chat_id: chatId, message_id: messageId })
        : bot.editMessageText(text, { chat_id: chatId, message_id: messageId }));

      const pending = pendingGameAdds[chatId];
      // Кнопка під старим повідомленням не має додати гру, знайдену пізнішим пошуком
      if (!pending || pending.messageId !== messageId) {
        return ack('Немає активної гри для додавання');
      }
      delete pendingGameAdds[chatId];

      if (action === 'gameadd_no') {
        await edit('❌ Додавання гри скасовано. Спробуйте ввести точнішу назву.');
      } else if (await gameExistsByTitle(pending.title)) {
        await edit(`⚠️ Гра "${pending.title}" вже є в каталозі. Пропущено.`);
      } else {
        const tr = await translateToUk(pending.description);
        await pool.query(
          'INSERT INTO games (title, platform, description, image_url) VALUES ($1, $2, $3, $4)',
          [pending.title, pending.platform, tr.text || pending.description, pending.image_url]
        );
        await edit(`✅ Гру "${pending.title}" додано на сайт!` +
          (tr.text || tr.error === 'skip' ? '' : '\n\nОпис поки англійською: переклад зараз недоступний, сервер спробує ще раз пізніше.'));
      }
      return ack();
    }

    const orderId = action.split('_')[1];

    if (action.startsWith('confirm_')) {
      const res = await pool.query(
        'UPDATE bookings SET confirmed = TRUE WHERE id = $1 RETURNING client_chat_id, booking_time, booking_date, user_id', [orderId]
      );
      if (res.rows[0]) pushBooking(res.rows[0], `✅ Бронь підтверджено: ${fmtDate(res.rows[0].booking_date)} о ${res.rows[0].booking_time}`);

      if (res.rows[0]?.client_chat_id) {
        // Клієнт міг заблокувати бота: це не має заважати підтвердженню
        await bot.sendMessage(res.rows[0].client_chat_id, `✅ Замовлення #${orderId} підтверджено на ${res.rows[0].booking_time}!`)
          .catch((e) => console.error(`Не вдалося написати клієнту про #${orderId}:`, e.message));
      }

      const updatedText = String(query.message.text || '').replace('⏳ СТАТУС: ОЧІКУЄ ПІДТВЕРДЖЕННЯ', '✅ СТАТУС: ПІДТВЕРДЖЕНО');
      await bot.editMessageText(updatedText, {
        chat_id: chatId,
        message_id: messageId,
        parse_mode: 'HTML',
        // після підтвердження лишаємо кнопки "Перенести" і "Скасувати"
        reply_markup: bookingKeyboard(orderId, true)
      });
    }
    else if (action.startsWith('cancel_')) {
      delete moveState[chatId];
      cancelReasons[chatId] = orderId;
      await bot.sendMessage(chatId, `❌ Введіть причину скасування для #${orderId}:\n\n/stop — не скасовувати`);
    }
    else if (action.startsWith('move_')) {
      await startMove(chatId, orderId, {
        chatId,
        messageId,
        text: query.message.text
      });
    }
  } catch (e) {
    console.error("Помилка кнопок:", e);
  }
  ack();
});


/* ================= REASON ================= */
bot.on('message', async (msg) => {
  const adminId = msg.chat.id;

  if (!cancelReasons[adminId]) return;
  if (!isAdmin(adminId)) return;

  const id = cancelReasons[adminId];

  // Команда замість причини = адмін передумав скасовувати
  if (typeof msg.text === 'string' && msg.text.startsWith('/')) {
    delete cancelReasons[adminId];
    if (/^\/(stop|cancel)/i.test(msg.text)) {
      bot.sendMessage(adminId, `↩️ Замовлення #${id} не скасовано.`).catch(() => {});
    }
    return;
  }
  // Фото, стікер тощо: причини немає, чекаємо текст
  if (typeof msg.text !== 'string' || !msg.text.trim()) {
    bot.sendMessage(adminId, `Напишіть причину скасування для #${id} текстом або /stop, щоб не скасовувати.`).catch(() => {});
    return;
  }

  const reason = msg.text.trim();
  delete cancelReasons[adminId];

  try {
    const res = await pool.query('DELETE FROM bookings WHERE id=$1 RETURNING *', [id]);
    if (!res.rows.length) {
      await bot.sendMessage(adminId, `ℹ️ Замовлення #${id} вже видалено раніше.`);
      return;
    }
    await refundBookingBonus(res.rows[0]);
    pushBooking(res.rows[0], `❌ Бронь на ${fmtDate(res.rows[0].booking_date)} ${res.rows[0].booking_time} скасовано. ${reason}`);

    if (res.rows[0].client_chat_id) {
      await bot.sendMessage(res.rows[0].client_chat_id, `❌ Замовлення #${id} скасовано\nПричина: ${reason}`)
        .catch((e) => console.error(`Не вдалося написати клієнту про скасування #${id}:`, e.message));
    }

    await bot.sendMessage(adminId, `❌ Скасовано #${id}`);
  } catch (e) {
    console.error('Помилка скасування:', e);
    bot.sendMessage(adminId, `❌ Не вдалося скасувати #${id}. Спробуйте ще раз.`).catch(() => {});
  }
});

/* ================= MOVE (ПЕРЕНЕСЕННЯ БРОНЮВАННЯ) ================= */
// chatId адміна -> { id, source }, поки бот чекає нову дату/час
const moveState = {};

const pad2 = (n) => String(n).padStart(2, '0');

// Поточний час у Києві (сервер може жити в UTC)
function kyivNow() {
  return new Date(new Date().toLocaleString('en-US', { timeZone: 'Europe/Kyiv' }));
}

// 2026-11-05 -> 05.11.2026 (для людей); інші формати лишаємо як є
function fmtDate(d) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d || '');
  return m ? `${m[3]}.${m[2]}.${m[1]}` : (d || '—');
}

// Кнопки під повідомленням про замовлення
function bookingKeyboard(id, confirmed) {
  const move = { text: '🔄 Перенести', callback_data: `move_${id}` };
  const cancel = { text: '❌ Скасувати', callback_data: `cancel_${id}` };
  const confirm = { text: '✅ Підтвердити', callback_data: `confirm_${id}` };

  return {
    inline_keyboard: confirmed ? [[move, cancel]] : [[confirm, cancel], [move]]
  };
}

// Розбирає "07.11.2026 16:00", "2026-11-07", "16:00", "07.11" ...
// Повертає { date, time } (кожне може бути null) або { error }
function parseMoveInput(input, now) {
  let date = null;
  let time = null;

  for (const token of String(input).trim().split(/\s+/)) {
    if (token.includes(':')) {
      const tm = /^(\d{1,2}):(\d{2})$/.exec(token);
      if (!tm) return { error: `Не розумію час "${token}". Формат: 16:00` };
      const hh = Number(tm[1]);
      const mm = Number(tm[2]);
      if (hh > 23 || mm > 59) return { error: `Некоректний час "${token}"` };
      time = `${pad2(hh)}:${pad2(mm)}`;
      continue;
    }

    let y, mo, d;
    let dm;
    if ((dm = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(token))) {
      y = Number(dm[1]); mo = Number(dm[2]); d = Number(dm[3]);
    } else if ((dm = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(token))) {
      d = Number(dm[1]); mo = Number(dm[2]); y = Number(dm[3]);
    } else if ((dm = /^(\d{1,2})\.(\d{1,2})$/.exec(token))) {
      d = Number(dm[1]); mo = Number(dm[2]); y = now.getFullYear();
      // у грудні «05.01» — це вже наступний рік
      if (now - new Date(y, mo - 1, d) > 182 * 24 * 60 * 60 * 1000) y += 1;
    } else {
      return { error: `Не розумію "${token}". Приклади: 07.11.2026 або 16:00` };
    }

    const check = new Date(y, mo - 1, d);
    if (check.getFullYear() !== y || check.getMonth() !== mo - 1 || check.getDate() !== d) {
      return { error: `Такої дати не існує: "${token}"` };
    }
    date = `${y}-${pad2(mo)}-${pad2(d)}`;
  }

  if (!date && !time) return { error: 'Вкажіть нову дату та/або час.' };
  return { date, time };
}

// Переносить бронювання. true = готово (або безнадійно), false = чекаємо виправлений ввід
async function applyMove(adminChatId, id, rawInput, source) {
  // «!» у кінці = перенести попри нестачу місць
  const force = /(^|\s)!(?=\s|$)/.test(rawInput);
  const input = String(rawInput).replace(/(^|\s)!(?=\s|$)/g, ' ').trim();
  const found = await pool.query('SELECT * FROM bookings WHERE id=$1', [id]);
  const b = found.rows[0];
  if (!b) {
    await bot.sendMessage(adminChatId, `❌ Замовлення #${id} не знайдено.`);
    return true;
  }

  const now = kyivNow();
  const parsed = parseMoveInput(input, now);
  if (parsed.error) {
    await bot.sendMessage(adminChatId, `❌ ${parsed.error}`);
    return false;
  }

  const newDate = parsed.date || b.booking_date;
  const newTime = parsed.time || b.booking_time;

  if (newDate === b.booking_date && newTime === b.booking_time) {
    await bot.sendMessage(adminChatId, 'ℹ️ Це вже поточні дата й час. Надішліть інші.');
    return false;
  }

  const [y, mo, d] = String(newDate).split('-').map(Number);
  const [hh, mm] = String(newTime || '00:00').split(':').map(Number);
  if (new Date(y, mo - 1, d, hh, mm) < now) {
    await bot.sendMessage(adminChatId, '❌ Цей час уже минув. Вкажіть дату й час у майбутньому.');
    return false;
  }

  // Години роботи й вільні місця (саме це бронювання з розрахунку виключаємо).
  // Блокування дня — те саме, що й при записі на сайті: двоє не займуть останнє місце.
  let cart = parseCart(b.cart_details), lost = false;
  const startMin = toMin(newTime);
  const db = await pool.connect();
  let problem = null;
  try {
    await db.query('BEGIN');
    await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`bookings:${newDate}`]);
    if (!force) {
      if (startMin < OPEN_MIN || startMin > LAST_START_MIN) problem = 'Клуб працює з 10:00 до 22:00, останній початок — о 21:00.';
      else problem = closingFail(startMin, cart);
      if (!problem) {
        const verdict = evaluateMove(dayIntervals((await loadDayRows(db, newDate, id)).rows), newDate, newTime, cart);
        if (!verdict.ok) problem = verdict.message;
        else if (verdict.lost) { cart = verdict.cart; lost = true; }
      }
    }
    if (!problem) await db.query('UPDATE bookings SET booking_date=$1, booking_time=$2, cart_details=COALESCE($4::jsonb, cart_details) WHERE id=$3', [newDate, newTime, id, lost ? JSON.stringify(cart) : null]);
    await db.query(problem ? 'ROLLBACK' : 'COMMIT');
  } catch (e) {
    await db.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    db.release();
  }
  if (problem) {
    await bot.sendMessage(adminChatId, `⚠️ ${problem}\n\nЩоб перенести все одно, надішліть ту саму дату/час із «!» в кінці, наприклад: ${fmtDate(newDate)} ${newTime} !`);
    return false;
  }

  const oldStr = `${fmtDate(b.booking_date)} ${b.booking_time}`;
  const newStr = `${fmtDate(newDate)} ${newTime}`;

  // Повідомляємо клієнта (якщо він підключений до бота)
  let clientNote;
  if (b.client_chat_id) {
    try {
      await bot.sendMessage(
        b.client_chat_id,
        `🔄 Ваше замовлення #${id} у LEVEL VR CLUB перенесено.\n\n❌ Було: ${oldStr}\n✅ Тепер: ${newStr}`
      );
      clientNote = '📨 Клієнту надіслано повідомлення.';
    } catch (e) {
      clientNote = `⚠️ Не вдалося написати клієнту. Повідомте вручну: ${b.name}, ${b.phone}`;
    }
  } else {
    clientNote = `ℹ️ Клієнт не підключений до бота. Повідомте вручну: ${b.name}, ${b.phone}`;
  }

  await bot.sendMessage(adminChatId, `✅ Замовлення #${id} перенесено\n${oldStr} → ${newStr}\n\n${clientNote}`);

  // Якщо перенесення почали з кнопки — оновлюємо оригінальне повідомлення
  if (source && source.text) {
    try {
      const confirmed = source.text.includes('ПІДТВЕРДЖЕНО');
      const newText = source.text
        .replace(/📅 Дата:.*/, `📅 Дата: ${newDate}`)
        .replace(/⏰ Час:.*/, `⏰ Час: ${newTime}`);
      await bot.editMessageText(newText, {
        chat_id: source.chatId,
        message_id: source.messageId,
        reply_markup: bookingKeyboard(id, confirmed)
      });
    } catch (e) {
      console.error('Не вдалося оновити повідомлення замовлення:', e.message);
    }
  }

  return true;
}

// Починає діалог: бот просить нову дату/час
async function startMove(chatId, id, source) {
  const res = await pool.query('SELECT name, booking_date, booking_time FROM bookings WHERE id=$1', [id]);
  const b = res.rows[0];
  if (!b) return bot.sendMessage(chatId, `❌ Замовлення #${id} не знайдено.`);

  delete cancelReasons[chatId];
  moveState[chatId] = { id, source };

  return bot.sendMessage(
    chatId,
    `🔄 Перенесення замовлення #${id} (${b.name})\n` +
    `Зараз: ${fmtDate(b.booking_date)} ${b.booking_time}\n\n` +
    `Надішліть нову дату і/або час, наприклад:\n` +
    `• 07.11.2026 16:00\n` +
    `• 16:00 (тільки час)\n` +
    `• 07.11 (тільки дата)\n\n` +
    `/stop — скасувати перенесення`
  );
}

// /move            — підказка
// /move 12         — бот запитає нову дату/час
// /move 12 07.11 16:00 — перенести одразу
bot.onText(/^\/move(?:@\w+)?(?:\s+(\d+))?(?:\s+([\s\S]+))?$/i, async (msg, match) => {
  const chatId = msg.chat.id;
  if (!isAdmin(chatId)) return;

  const id = match[1];
  const input = match[2];

  if (!id) {
    return bot.sendMessage(
      chatId,
      '🔄 Перенесення бронювання:\n\n' +
      '/move 12 — бот запитає нову дату і час\n' +
      '/move 12 07.11.2026 16:00 — перенести одразу\n' +
      '/move 12 16:00 — змінити лише час\n' +
      '/move 12 07.11 — змінити лише дату\n\n' +
      'Номери замовлень видно в /today та в повідомленнях про замовлення. ' +
      'Також можна натиснути кнопку «🔄 Перенести» під замовленням.'
    );
  }

  try {
    if (input) {
      delete moveState[chatId];
      delete cancelReasons[chatId];
      await applyMove(chatId, id, input, null);
    } else {
      await startMove(chatId, id, null);
    }
  } catch (e) {
    console.error('Помилка /move:', e);
    bot.sendMessage(chatId, '❌ Помилка під час перенесення.');
  }
});

// Відповідь адміна з новою датою/часом (після кнопки або /move <id>)
bot.on('message', async (msg) => {
  const chatId = msg.chat.id;
  const state = moveState[chatId];
  if (!state || !isAdmin(chatId) || !msg.text) return;

  if (msg.text.startsWith('/')) {
    if (/^\/move/i.test(msg.text)) return; // новий /move сам розбереться зі станом
    delete moveState[chatId];
    if (/^\/(stop|cancel)/i.test(msg.text)) {
      bot.sendMessage(chatId, '↩️ Перенесення скасовано.');
    }
    return;
  }

  try {
    const done = await applyMove(chatId, state.id, msg.text, state.source);
    if (done) delete moveState[chatId];
  } catch (e) {
    console.error('Помилка перенесення:', e);
    bot.sendMessage(chatId, '❌ Помилка під час перенесення.');
    delete moveState[chatId];
  }
});

/* ================= ЗАСТОСУНОК: WEB PUSH ================= */
// Ключі VAPID задаються на Render: VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY (без них сповіщення просто вимкнені)
const VAPID_PUBLIC = (process.env.VAPID_PUBLIC_KEY || '').trim();
const VAPID_PRIVATE = (process.env.VAPID_PRIVATE_KEY || '').trim();
let pushOn = false;
if (VAPID_PUBLIC && VAPID_PRIVATE) {
  try {
    webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:levelvrclub1@gmail.com', VAPID_PUBLIC, VAPID_PRIVATE);
    pushOn = true;
  } catch (e) { console.error('VAPID:', e.message); }
}
// Надіслати сповіщення на всі телефони клієнта
async function pushToUser(userId, title, body, url) {
  if (!pushOn || !userId) return 0;
  let sent = 0;
  try {
    const r = await pool.query('SELECT id, sub FROM push_subs WHERE user_id = $1', [userId]);
    const payload = JSON.stringify({ title: title || 'Level VR Club', body: String(body || ''), url: url || '/app.html' });
    await Promise.all(r.rows.map(async (row) => {
      try { await webpush.sendNotification(row.sub, payload, { TTL: 3600 }); sent++; }
      catch (e) {
        if (e && (e.statusCode === 404 || e.statusCode === 410)) await pool.query('DELETE FROM push_subs WHERE id = $1', [row.id]).catch(() => {});
        else console.error('push:', e && (e.statusCode || e.message));
      }
    }));
  } catch (e) { console.error('pushToUser:', e.message); }
  return sent;
}
const pushBooking = (b, text) => (b && b.user_id ? pushToUser(b.user_id, 'Level VR Club', text, '/app.html') : Promise.resolve(0));

app.get('/api/push/key', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ success: true, key: pushOn ? VAPID_PUBLIC : null });
});
app.post('/api/push/subscribe', async (req, res) => {
  try {
    if (!pushOn) return res.json({ success: false, message: 'Сповіщення ще не налаштовані.' });
    const account = await requireAccount(req, res);
    if (!account) return;
    const sub = req.body && req.body.sub;
    const endpoint = sub && String(sub.endpoint || '');
    if (!/^https:\/\//.test(endpoint) || endpoint.length > 1000 || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) {
      return res.status(400).json({ success: false, message: 'Некоректна підписка.' });
    }
    const clean = { endpoint, keys: { p256dh: String(sub.keys.p256dh).slice(0, 200), auth: String(sub.keys.auth).slice(0, 100) } };
    await pool.query(
      `INSERT INTO push_subs (user_id, endpoint, sub) VALUES ($1, $2, $3)
       ON CONFLICT (endpoint) DO UPDATE SET user_id = EXCLUDED.user_id, sub = EXCLUDED.sub`,
      [account.user.id, endpoint, clean]
    );
    if (req.body.test) pushToUser(account.user.id, 'Level VR Club', '🔔 Сповіщення увімкнено! Нагадаємо за годину до гри.', '/app.html');
    res.json({ success: true });
  } catch (e) {
    console.error('push/subscribe:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});
app.post('/api/push/unsubscribe', async (req, res) => {
  try {
    const endpoint = String((req.body && req.body.endpoint) || '');
    if (endpoint) await pool.query('DELETE FROM push_subs WHERE endpoint = $1', [endpoint]);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});

// Що зараз вільно в клубі (на найближчу годину) — для головного екрана застосунку
app.get('/api/free-now', async (req, res) => {
  try {
    const now = kyivToday();
    res.set('Cache-Control', 'no-store');
    if (closedOn(now.date)) return res.json({ success: true, open: false, closed: closedText(closedOn(now.date)) });
    const short = shortOn(now.date), openAt = short ? toMin(short.open) : OPEN_MIN, closeAt = short ? toMin(short.close) : CLOSE_MIN;
    if (now.min < openAt || now.min >= closeAt) return res.json({ success: true, open: false, hours: `${hhmm(openAt)}–${hhmm(closeAt)}` });
    const { rows } = await loadDayRows(pool, now.date);
    const free = windowFree(dayIntervals(rows), now.min, Math.min(now.min + 60, closeAt));
    const pn = powerNote(now.date, now.min, now.min + 60);
    res.json({ success: true, open: true, free, power: pn });
  } catch (e) {
    console.error('free-now:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});

/* ================= ЗАСТОСУНОК: ВКЛАДКА «АДМІН» ================= */
// Сповіщення всім адмінам сайту, які ввімкнули сповіщення в застосунку
async function pushToAdmins(text, url) {
  if (!pushOn) return;
  try {
    const tg = [...SITE_ADMIN_TG], em = [...SITE_ADMIN_EMAILS];
    const r = await pool.query(
      `SELECT DISTINCT u.id FROM users u JOIN push_subs p ON p.user_id = u.id
        WHERE (u.telegram_id = ANY($1::text[]) OR (u.google_sub IS NOT NULL AND LOWER(u.email) = ANY($2::text[])))
          AND (u.off_until IS NULL OR u.off_until < NOW())`, [tg, em]); // «вихідний» — сповіщень не шлемо
    for (const row of r.rows) pushToUser(row.id, 'Level VR Club · адмін', text, url || '/app.html#adm');
  } catch (e) { console.error('pushToAdmins:', e.message); }
}

// Стан залу з програми PS Клуб (лише для адмінів) і команда «немає світла» назад у програму
let clubHall = { at: 0, data: null };
let clubCmd = null; // { id, action: 'off' | 'on', at, by }
// Сповіщення адмінам на телефон: «залишилось N хв» і «час вийшов» — по одному разу на сеанс
const hallAlerted = new Map(); // ключ → коли надіслали
function hallAlerts(places) {
  const now = Date.now();
  for (const [k, t] of hallAlerted) if (now - t > 12 * 3600000) hallAlerted.delete(k);
  for (const p of places) {
    if (!p.busy || !p.end || p.paused || p.free) continue;
    const key = `${p.name}|${p.start}`;
    if (p.end <= now) {
      // після перезапуску сервера не шлемо про сеанси, що закінчились давно
      if (!hallAlerted.has(key + '|x') && now - p.end < 5 * 60000) { hallAlerted.set(key + '|x', now); pushToAdmins(`⏰ ${p.name}: час вийшов`); }
    } else if (p.warn && !hallAlerted.has(key + '|w') && !hallAlerted.has(key + '|x')) {
      hallAlerted.set(key + '|w', now); pushToAdmins(`⏳ ${p.name}: залишилось ${Math.max(1, Math.ceil((p.end - now) / 60000))} хв`);
    }
  }
}
app.post('/api/club/hall', async (req, res) => {
  try {
    if (!clubKeyOk(req, res)) return;
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const clip = (v, n) => String(v ?? '').slice(0, n);
    const places = (Array.isArray(b.places) ? b.places : []).slice(0, 30).map((p) => ({
      name: clip(p.name, 30), group: clip(p.group, 30), busy: !!p.busy, start: Number(p.start) || 0, end: Number(p.end) || 0,
      tariff: clip(p.tariff, 40), joy: Number(p.joy) || 0, amount: Number(p.amount) || 0, warn: !!p.warn, paused: !!p.paused, free: !!p.free
    }));
    const t = b.totals && typeof b.totals === 'object' ? b.totals : {};
    clubHall = { at: Date.now(), data: { places, totals: { cash: Number(t.cash) || 0, card: Number(t.card) || 0 },
      power: b.power && typeof b.power === 'object' ? { text: clip(b.power.text, 80), state: clip(b.power.state, 10) } : null,
      paused: !!b.paused, admin: clip(b.admin, 40) } };
    if (clubCmd && b.ack && b.ack === clubCmd.id) clubCmd = null;
    hallAlerts(places);
    res.json({ success: true, cmd: clubCmd && Date.now() - clubCmd.at < 10 * 60000 ? clubCmd : null });
  } catch (e) {
    console.error('club/hall:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});
app.get('/api/admin/hall', async (req, res) => {
  try {
    if (!(await requireSiteAdmin(req, res))) return;
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, at: clubHall.at, now: Date.now(), hall: clubHall.data, cmd: clubCmd, power: { at: clubPower.at, days: clubPower.days || {} } });
  } catch (e) {
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});
// Адмін з телефона: «немає світла» (пауза всіх сеансів у програмі) або «світло дали»
app.post('/api/admin/hall/power', async (req, res) => {
  try {
    if (!authOrigin(req, res)) return;
    const account = await requireSiteAdmin(req, res);
    if (!account) return;
    const action = req.body && req.body.action === 'on' ? 'on' : 'off';
    clubCmd = { id: crypto.randomBytes(6).toString('hex'), action, at: Date.now(), by: adminWho(account) };
    tellGroup(action === 'off' ? `⚡ ${adminWho(account)}: світла немає — сеанси в клубі на паузі (з телефона)` : `💡 ${adminWho(account)}: світло дали — сеанси продовжено (з телефона)`);
    res.json({ success: true, cmd: clubCmd });
  } catch (e) {
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});
// Сканер у телефоні: адмін наводить камеру на штрихкод, програма клубу одразу отримує номер і відповідає, що це за товар.
// Програма тримає відкритий запит scan/wait. Кожен код віддаємо один раз: краще просканувати ще, ніж додати двічі.
const SCAN_HOLD = 14000, SCAN_REPLY = 9000;
const scanQueue = []; // ще не забрала програма
const scanAsk = new Map(); // id → телефон чекає відповіді
let scanWaiter = null;
let scanSeen = 0;
const scanLimit = createLimiter({ windowMs: 60 * 1000, max: 90, message: 'Забагато сканувань. Зачекайте хвилину.' });
app.post('/api/admin/scan', scanLimit, async (req, res) => {
  try {
    if (!authOrigin(req, res)) return;
    const account = await requireSiteAdmin(req, res);
    if (!account) return;
    const code = String((req.body && req.body.code) || '');
    if (!/^\d{6,14}$/.test(code)) return res.status(400).json({ success: false, message: 'Це не схоже на штрихкод товару.' });
    if (!scanWaiter && Date.now() - scanSeen > 20000) return res.json({ success: false, code: 'OFF', message: 'Програма на комп\'ютері не на зв\'язку. Вона має бути відкрита й оновлена.' });
    if (scanAsk.size >= 20) return res.status(429).json({ success: false, message: 'Зачекайте кілька секунд.' });
    const x = { id: crypto.randomBytes(8).toString('hex'), code, by: adminWho(account).slice(0, 40) };
    const done = (body) => { if (!scanAsk.has(x.id)) return; scanAsk.delete(x.id); clearTimeout(timer); if (!res.headersSent) res.json(body); };
    const timer = setTimeout(() => {
      const i = scanQueue.indexOf(x);
      if (i >= 0) scanQueue.splice(i, 1);
      done({ success: false, message: i >= 0 ? 'Не дійшло до програми. Скануйте ще раз.' : 'Програма не підтвердила. Гляньте на екран комп\'ютера, чи додалось.' });
    }, SCAN_REPLY);
    scanAsk.set(x.id, done);
    scanQueue.push(x);
    if (scanWaiter) scanWaiter();
  } catch (e) {
    console.error('admin/scan:', e.message);
    if (!res.headersSent) res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});
app.post('/api/club/scan/wait', (req, res) => {
  if (!clubKeyOk(req, res)) return;
  scanSeen = Date.now();
  res.set('Cache-Control', 'no-store');
  if (scanWaiter) scanWaiter(true); // попередній запит програми вже не потрібен
  const give = (empty) => {
    clearTimeout(timer);
    if (scanWaiter === give) scanWaiter = null;
    scanSeen = Date.now();
    if (!res.headersSent && !res.destroyed) res.json({ success: true, scans: empty === true ? [] : scanQueue.splice(0) });
  };
  const timer = setTimeout(give, SCAN_HOLD);
  res.on('close', () => { clearTimeout(timer); if (scanWaiter === give) scanWaiter = null; });
  scanWaiter = give;
  if (scanQueue.length) give();
});
app.post('/api/club/scan/done', (req, res) => {
  if (!clubKeyOk(req, res)) return;
  const b = req.body && typeof req.body === 'object' ? req.body : {};
  const done = scanAsk.get(String(b.id || ''));
  if (done) done({ success: true, result: { kind: ['ok', 'new', 'bad'].includes(b.kind) ? b.kind : 'bad', title: String(b.title || '').slice(0, 80), text: String(b.text || '').slice(0, 160) } });
  res.json({ success: true });
});
// Тестова бронь: проходить увесь шлях (Telegram-група, програма клубу, сповіщення), місць не займає, сама зникає за 30 хв
app.post('/api/admin/test-booking', async (req, res) => {
  try {
    if (!authOrigin(req, res)) return;
    const account = await requireSiteAdmin(req, res);
    if (!account) return;
    const now = kyivToday();
    let date = now.date, start = Math.ceil((now.min + 30) / 30) * 30;
    if (start < OPEN_MIN) start = OPEN_MIN;
    if (start > LAST_START_MIN) { date = shiftDate(now.date, 1); start = OPEN_MIN; }
    const time = `${String(Math.floor(start / 60)).padStart(2, '0')}:${String(start % 60).padStart(2, '0')}`;
    const cart = [{ device: 'PlayStation 5', duration: 1, persons: 2, price: 0 }];
    const who = adminWho(account);
    const r = await pool.query(
      `INSERT INTO bookings (name, phone, booking_date, booking_time, total_price, cart_details, comment, claim_token, user_id, client_chat_id, bonus_used, is_test)
       VALUES ($1, $2, $3, $4, 0, $5, $6, $7, $8, NULL, 0, TRUE) RETURNING *`,
      [`🧪 ТЕСТ (${who})`.slice(0, 80), account.user.phone || '+380000000000', date, time, JSON.stringify(cart),
       'Тестова бронь — видалиться сама через 30 хв', crypto.randomBytes(8).toString('hex'), account.user.id]);
    const b = r.rows[0];
    let msg = `<b>🧪 ТЕСТОВЕ ЗАМОВЛЕННЯ #${b.id}</b>\n\n👤 <b>Хто:</b> ${escapeHtml(who)}\n📅 <b>Дата:</b> ${escapeHtml(date)}\n⏰ <b>Час:</b> ${escapeHtml(time)}\n\n`;
    msg += `Перевірка бронювання з застосунку. Місць не займає і видалиться сама через 30 хв. Кнопки нижче можна натискати — це теж перевірка.`;
    let tgOk = true;
    try { await bot.sendMessage(ADMIN_CHAT_ID, msg, { parse_mode: 'HTML', reply_markup: bookingKeyboard(b.id, false) }); } catch (e) { tgOk = false; }
    const pushed = await pushToUser(account.user.id, 'Level VR Club', `🧪 Тестова бронь #${b.id} створена: ${fmtDate(date)} о ${time}`, '/app.html#adm');
    res.json({ success: true, id: b.id, date, time, telegram: tgOk, push: pushed > 0, pushOn });
  } catch (e) {
    console.error('admin/test-booking:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});

/* ================= КОПІЯ ДАНИХ ПРОГРАМИ ================= */
// Програма шле зашифровану копію (сервер її не може прочитати — пароль знає лише власник).
// Тримаємо 48 останніх + по одній на кожен день за 2 місяці. Власник може взяти копію в Telegram командою /backup.
app.post('/api/club/backup', express.text({ type: 'text/plain', limit: '8mb' }), async (req, res) => {
  try {
    if (!clubKeyOk(req, res)) return;
    const txt = typeof req.body === 'string' ? req.body : '';
    let env;
    try { env = JSON.parse(txt); } catch (e) { env = null; }
    if (!env || env.v !== 1 || !env.ct || !env.iv || !env.salt) return res.status(400).json({ success: false, message: 'Невірний формат копії.' });
    const meta = JSON.stringify(env.meta && typeof env.meta === 'object' ? env.meta : {}).slice(0, 2000);
    const r = await pool.query('INSERT INTO club_backups (size, meta, data) VALUES ($1, $2, $3) RETURNING id, created_at', [txt.length, meta, txt]);
    await pool.query(`DELETE FROM club_backups WHERE created_at < NOW() - INTERVAL '62 days'
      OR (id NOT IN (SELECT id FROM club_backups ORDER BY id DESC LIMIT 48)
          AND id NOT IN (SELECT DISTINCT ON (created_at::date) id FROM club_backups ORDER BY created_at::date, id DESC))`);
    const tg = false; // у Telegram копія йде лише на запит: /backup
    res.json({ success: true, id: r.rows[0].id, at: r.rows[0].created_at, telegram: tg });
  } catch (e) {
    console.error('club/backup:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});
app.get('/api/club/backups', async (req, res) => {
  try {
    if (!clubKeyOk(req, res)) return;
    const r = await pool.query('SELECT id, created_at, size, meta FROM club_backups ORDER BY id DESC LIMIT 100');
    res.json({ success: true, backups: r.rows.map((b) => ({ id: b.id, at: b.created_at, size: b.size, meta: (() => { try { return JSON.parse(b.meta || '{}'); } catch (e) { return {}; } })() })) });
  } catch (e) {
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});
app.get('/api/club/backup/:id', async (req, res) => {
  try {
    if (!clubKeyOk(req, res)) return;
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id < 1) return res.status(400).json({ success: false, message: 'Невірний номер.' });
    const r = await pool.query('SELECT data FROM club_backups WHERE id = $1', [id]);
    if (!r.rows[0]) return res.status(404).json({ success: false, message: 'Копію не знайдено.' });
    res.type('text/plain').send(r.rows[0].data);
  } catch (e) {
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});

/* ================= ТУРНІРИ Й ПОДІЇ ================= */
const EV_KINDS = { tournament: 'Турнір', event: 'Подія' };
function evOut(r, mine) {
  return { id: r.id, kind: r.kind, kindName: EV_KINDS[r.kind] || 'Подія', title: r.title, date: r.ev_date, time: r.ev_time, end: r.end_time || '',
    fee: Number(r.fee) || 0, prize: r.prize || '', slots: Number(r.slots) || 0, info: r.info || '', active: !!r.active, count: Number(r.cnt) || 0, mine: !!mine };
}
app.get('/api/events', async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    const today = kyivToday().date;
    const r = await pool.query(`SELECT e.*, (SELECT COUNT(*) FROM event_regs g WHERE g.event_id = e.id) AS cnt, EXISTS (SELECT 1 FROM event_tours t WHERE t.event_id = e.id AND t.state NOT LIKE '%"slots":null%') AS tour FROM events e
      WHERE e.active AND e.ev_date >= $1 ORDER BY e.ev_date, e.ev_time LIMIT 30`, [today]);
    let mine = new Set();
    const account = await accountFromRequest(req).catch(() => null);
    if (account && r.rows.length) {
      const m = await pool.query('SELECT event_id FROM event_regs WHERE user_id = $1 AND event_id = ANY($2::int[])', [account.user.id, r.rows.map((x) => x.id)]);
      mine = new Set(m.rows.map((x) => x.event_id));
    }
    res.json({ success: true, events: r.rows.map((x) => ({ ...evOut(x, mine.has(x.id)), tour: !!x.tour })) });
  } catch (e) {
    console.error('events:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});
app.post('/api/events/join', async (req, res) => {
  try {
    if (!authOrigin(req, res)) return;
    const account = await requireAccount(req, res);
    if (!account) return;
    const id = Number(req.body && req.body.id);
    const u = account.user;
    if (!u.phone) return res.status(400).json({ success: false, message: 'Додайте номер телефону в профілі («Мої дані»), щоб записатись.' });
    if (await phoneBlocked(u.phone)) return res.status(403).json({ success: false, message: BLOCKED_MSG });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const e = (await client.query('SELECT * FROM events WHERE id = $1 AND active FOR UPDATE', [id])).rows[0];
      if (!e || e.ev_date < kyivToday().date) { await client.query('ROLLBACK'); return res.status(404).json({ success: false, message: 'Подію не знайдено.' }); }
      const cnt = Number((await client.query('SELECT COUNT(*) AS c FROM event_regs WHERE event_id = $1', [id])).rows[0].c);
      if (e.slots > 0 && cnt >= e.slots) { await client.query('ROLLBACK'); return res.status(409).json({ success: false, message: 'Усі місця вже зайняті.' }); }
      const ins = await client.query('INSERT INTO event_regs (event_id, user_id, name, phone) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING RETURNING event_id', [id, u.id, u.name || '', u.phone]);
      await client.query('COMMIT');
      if (ins.rows[0]) {
        tellGroup(`🏆 Запис на «${e.title}» (${fmtDate(e.ev_date)} ${e.ev_time}): ${u.name || ''}, ${u.phone} — ${cnt + 1}${e.slots ? '/' + e.slots : ''}`);
        pushToAdmins(`🏆 ${u.name || 'Клієнт'} записався на «${e.title}» · ${cnt + 1}${e.slots ? '/' + e.slots : ''}`);
      }
      res.json({ success: true });
    } catch (err) { await client.query('ROLLBACK').catch(() => {}); throw err; } finally { client.release(); }
  } catch (e) {
    console.error('events/join:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});
app.post('/api/events/leave', async (req, res) => {
  try {
    if (!authOrigin(req, res)) return;
    const account = await requireAccount(req, res);
    if (!account) return;
    const id = Number(req.body && req.body.id);
    const r = await pool.query('DELETE FROM event_regs WHERE event_id = $1 AND user_id = $2 RETURNING event_id', [id, account.user.id]);
    if (r.rows[0]) {
      const e = (await pool.query('SELECT title FROM events WHERE id = $1', [id])).rows[0];
      tellGroup(`↩️ ${account.user.name || 'Клієнт'} (${account.user.phone || ''}) відписався від «${e ? e.title : id}»`);
    }
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});
/* ---- сітка турніру ---- */
const TOUR = require('../FrondEnd/tour.js');
const TOUR_CACHE = new Map(); // подія -> {t, st}: гравці оновлюють сітку часто, базу не чіпаємо
async function tourState(eid) {
  const c = TOUR_CACHE.get(eid); if (c && Date.now() - c.t < 3000) return c.st;
  const r = (await pool.query('SELECT state FROM event_tours WHERE event_id = $1', [eid])).rows[0];
  const st = r ? JSON.parse(r.state) : null; TOUR_CACHE.set(eid, { t: Date.now(), st }); if (TOUR_CACHE.size > 50) TOUR_CACHE.delete(TOUR_CACHE.keys().next().value);
  return st;
}
// Зливає стан із пристрою адміна зі збереженим; до жеребу список учасників завжди береться із записів на сайті
async function tourSync(eid, incoming) {
  const db = await pool.connect(); let out = null, calls = [];
  try {
    await db.query('BEGIN');
    const e = (await db.query('SELECT id, title, ev_date, ev_time, prize FROM events WHERE id = $1 FOR UPDATE', [eid])).rows[0];
    if (!e) { await db.query('ROLLBACK'); return null; }
    const row = (await db.query('SELECT state FROM event_tours WHERE event_id = $1', [eid])).rows[0];
    const old = row ? JSON.parse(row.state) : TOUR.empty(), st = incoming ? TOUR.merge(old, TOUR.clean(incoming)) : TOUR.pick(old);
    const regs = (await db.query('SELECT user_id, name, phone FROM event_regs WHERE event_id = $1 ORDER BY created_at, user_id', [eid])).rows, ids = new Set(regs.map((g) => 'u' + g.user_id));
    if (!st.slots) {
      st.players = st.players.filter((p) => !/^u\d+$/.test(p.id) || ids.has(p.id));
      for (const g of regs) if (!st.players.some((p) => p.id === 'u' + g.user_id)) st.players.push({ id: 'u' + g.user_id, name: TOUR.uname(st, g.name || 'Гравець ' + phoneTail(g.phone).slice(-4)), off: false, del: false, t: 0 });
      st.on = [];
    } else {
      if (old.at === st.at) st.on = old.on; else st.on = [];
      const C = TOUR.calc(st), was = old.at === st.at ? old.on || [] : [], on = TOUR.now(st, C), nm = (id) => (st.players.find((p) => p.id === id) || {}).name || '';
      if (e.ev_date === kyivToday().date && !st.end) on.forEach((m, i) => { if (m && !was.includes(m.id)) for (const p of [m.pa, m.pb]) if (/^u\d+$/.test(p)) calls.push([Number(p.slice(1)), `🎮 Ваш матч! Приставка ${i + 1}: ${nm(m.pa)} — ${nm(m.pb)}`]); });
    }
    const json = JSON.stringify(st);
    if (!row || json !== row.state) await db.query('INSERT INTO event_tours (event_id, state, updated_at) VALUES ($1, $2, NOW()) ON CONFLICT (event_id) DO UPDATE SET state = EXCLUDED.state, updated_at = NOW()', [eid, json]);
    await db.query('COMMIT'); TOUR_CACHE.set(eid, { t: Date.now(), st });
    const tails = {}; regs.forEach((g) => { tails['u' + g.user_id] = phoneTail(g.phone).slice(-4); });
    const awards = (await db.query('SELECT a.place, a.hours, a.points, u.name FROM event_awards a LEFT JOIN users u ON u.id = a.user_id WHERE a.event_id = $1 ORDER BY a.place', [eid])).rows.map((a) => ({ place: Number(a.place), hours: a.hours, points: a.points, name: a.name || 'Гравець' }));
    out = { success: true, id: e.id, title: e.title, date: e.ev_date, time: e.ev_time, prize: e.prize || '', prizes: awardPrizes(e.prize), awards, state: st, tails, late: st.slots ? regs.filter((g) => !st.players.some((p) => p.id === 'u' + g.user_id)).map((g) => g.name || 'Гравець') : [] };
  } catch (err) { await db.query('ROLLBACK').catch(() => {}); throw err; } finally { db.release(); }
  if (calls.length) pool.query('SELECT id, telegram_id FROM users WHERE id = ANY($1::int[])', [calls.map((c) => c[0])]).then((r) => calls.forEach(([id, text]) => { const u = r.rows.find((x) => x.id === id); if (u) tellUser(u, text); })).catch(() => {});
  return out;
}
async function tourSend(res, id, state) {
  const j = Number.isInteger(id) && id > 0 ? await tourSync(id, state) : null;
  if (!j) return res.status(404).json({ success: false, gone: true, message: 'Турнір не знайдено на сайті.' });
  res.json(j);
}
/* ---- нагороди за турнір ---- */
// «1 місце: 3 год PS5 + 300 балів, 2 місце: …» → години й бали для кожного місця (адмін може змінити перед видачею)
function awardPrizes(text) {
  const s = String(text || ''), out = [1, 2, 3].map(() => ({ hours: 0, points: 0 })), M = [...s.matchAll(/(?<!\d)([123])\s*(?:-?\s?(?:ше|ге|тє|е|є))?\s*місце/gi)];
  M.forEach((m, i) => {
    const part = s.slice(m.index + m[0].length, i + 1 < M.length ? M[i + 1].index : s.length), n = (re, max) => Math.min(max, Number((part.match(re) || [])[1]) || 0);
    out[m[1] - 1] = { hours: n(/(\d{1,3})\s*год/i, AWARD_MAX_H), points: n(/(\d{1,6})\s*бал/i, AWARD_MAX_P) };
  });
  return out;
}
const AWARD_MAX_H = 10, AWARD_MAX_P = 5000;
const uaDate = (d) => new Date(d).toLocaleDateString('uk-UA', { timeZone: 'Europe/Kyiv', day: '2-digit', month: '2-digit', year: 'numeric' });
async function awardGive(eid, state, places, who) {
  const T = await tourSync(eid, state);
  if (!T) return { code: 404, success: false, message: 'Турнір не знайдено на сайті.' };
  const C = TOUR.calc(T.state), win = [C.first, C.second, C.third], errors = {}, given = [];
  if (!C.done) return { code: 409, success: false, message: 'Турнір ще не дограли — переможців поки немає.' };
  for (const x of (Array.isArray(places) ? places : []).slice(0, 3)) {
    const place = Number(x && x.place), hours = Number(x && x.hours), points = Number(x && x.points), pid = win[place - 1];
    if (![1, 2, 3].includes(place) || !pid) continue;
    if (x.pid !== pid) { errors[place] = 'Результат змінився, відкрийте вікно ще раз'; continue; }
    if (!Number.isInteger(hours) || hours < 0 || hours > AWARD_MAX_H) { errors[place] = `Годин може бути від 0 до ${AWARD_MAX_H}`; continue; }
    if (!Number.isInteger(points) || points < 0 || points > AWARD_MAX_P) { errors[place] = `Балів може бути від 0 до ${AWARD_MAX_P}`; continue; }
    if (!hours && !points) { errors[place] = 'Вкажіть години або бали'; continue; }
    const db = await pool.connect(); let u = null, exp = null;
    try {
      await db.query('BEGIN');
      u = /^u\d+$/.test(pid) ? (await db.query('SELECT * FROM users WHERE id = $1', [Number(pid.slice(1))])).rows[0] : await clubFindUser(db, x.phone);
      if (!u) { errors[place] = /^u\d+$/.test(pid) ? 'Гравець видалив свій акаунт' : phoneTail(x.phone).length < 9 ? 'Вкажіть телефон гравця' : 'Акаунта з таким телефоном на сайті немає'; await db.query('ROLLBACK'); continue; }
      await db.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [u.id]);
      const a = (await db.query(`INSERT INTO event_awards (event_id, place, user_id, title, hours, points, given_by, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7, NOW() + ($8 || ' days')::interval) ON CONFLICT DO NOTHING RETURNING *`,
        [eid, place, u.id, T.title, hours, points, who, String(VOUCHER_DAYS)])).rows[0];
      if (!a) { if (!T.awards.some((w) => w.place === place)) errors[place] = 'За цей турнір гравець уже має нагороду'; await db.query('ROLLBACK'); continue; }
      if (hours) {
        const code = await freeVoucherCode(db);
        await db.query(`INSERT INTO bonus_vouchers (user_id, kind, points, code, expires_at, hours, award_id) SELECT $1, 'prize', 0, $2, $3, 1, $4 FROM generate_series(1, $5::int)`, [u.id, code, a.expires_at, a.id, hours]);
      }
      // запис із 0 балів теж потрібен: гравець бачить нагороду в історії
      await addBonusTx(db, u.id, points, 'award', null, `Нагорода: ${place} місце, ${T.title}${hours ? ` (${hoursWord(hours)} PS5)` : ''}`);
      await db.query('COMMIT'); exp = a.expires_at;
    } catch (e) { await db.query('ROLLBACK').catch(() => {}); throw e; } finally { db.release(); }
    given.push(`${place} місце — ${u.name || 'Гравець'}: ${[hours ? hoursWord(hours) + ' PS5' : '', points ? points + ' балів' : ''].filter(Boolean).join(' + ')}`);
    tellUser(u, `${firstName(u.name)}, вітаємо! Ви посіли ${place} місце\n${T.title}\n\nВаша нагорода:${hours ? `\n• ${hoursWord(hours)} PS5` : ''}${points ? `\n• ${points} балів` : ''}${hours ? `\n\nГрати можна самому або вдвох, усе одразу чи по годині в різні дні. Діє до ${uaDate(exp)}. Коли прийдете, назвіть адміністратору свій телефон.` : ''}`);
  }
  if (given.length) tellGroup(`🏆 Нагороди видано: ${T.title}\n${given.join('\n')}\nВидав: ${who}`);
  return { ...(await tourSync(eid, null)), errors, given: given.length };
}
async function awardCancel(eid, place, who) {
  const db = await pool.connect(); let a, u, took = 0;
  try {
    await db.query('BEGIN');
    a = (await db.query('SELECT * FROM event_awards WHERE event_id = $1 AND place = $2', [eid, place])).rows[0];
    if (!a) { await db.query('ROLLBACK'); return { code: 404, success: false, message: 'Цю нагороду вже скасовано.' }; }
    u = (await db.query('SELECT * FROM users WHERE id = $1 FOR UPDATE', [a.user_id])).rows[0];
    const used = (await db.query('SELECT COUNT(*)::int AS n FROM bonus_vouchers WHERE award_id = $1 AND used_at IS NOT NULL', [a.id])).rows[0].n;
    if (used) { await db.query('ROLLBACK'); return { code: 409, success: false, message: `Скасувати не можна: гравець уже зіграв ${hoursWord(used)} з нагороди.` }; }
    if (!(await db.query('DELETE FROM event_awards WHERE id = $1 RETURNING id', [a.id])).rows[0]) { await db.query('ROLLBACK'); return { code: 404, success: false, message: 'Цю нагороду вже скасовано.' }; }
    await db.query('DELETE FROM bonus_vouchers WHERE award_id = $1', [a.id]);
    took = Math.min(a.points, Math.max(0, await bonusBalance(db, a.user_id)));
    await addBonusTx(db, a.user_id, -took, 'admin', null, `Нагороду скасовано: ${a.place} місце, ${a.title}`);
    await db.query('COMMIT');
  } catch (e) { await db.query('ROLLBACK').catch(() => {}); throw e; } finally { db.release(); }
  if (u) tellUser(u, `Нагороду «${a.place} місце, ${a.title}» скасовано адміністратором клубу.`);
  tellGroup(`↩️ Нагороду скасовано: ${a.title}, ${a.place} місце — ${(u && u.name) || 'Гравець'}. Скасував: ${who}`);
  return { ...(await tourSync(eid, null)), took };
}
async function awardRoute(res, b, who) {
  const id = Number(b && b.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ success: false, message: 'Некоректний турнір.' });
  const { code, ...j } = [1, 2, 3].includes(Number(b.cancel)) ? await awardCancel(id, Number(b.cancel), who) : await awardGive(id, b.state, b.places, who);
  res.status(code || 200).json(j);
}
app.post('/api/admin/award', async (req, res) => {
  try {
    if (!authOrigin(req, res)) return;
    const account = await requireSiteAdmin(req, res);
    if (!account) return;
    await awardRoute(res, req.body, adminWho(account));
  } catch (e) {
    console.error('admin/award:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});
app.post('/api/club/award', async (req, res) => {
  try {
    if (!clubKeyOk(req, res)) return;
    await awardRoute(res, req.body, String((req.body && req.body.by) || 'програма в клубі').replace(/[\u0000-\u001F\u007F]/g, ' ').slice(0, 60));
  } catch (e) {
    console.error('club/award:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});
app.post('/api/admin/tour', async (req, res) => {
  try {
    if (!authOrigin(req, res)) return;
    if (!(await requireSiteAdmin(req, res))) return;
    await tourSend(res, Number(req.body && req.body.id), req.body && req.body.state);
  } catch (e) {
    console.error('admin/tour:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});
app.post('/api/club/tour', async (req, res) => {
  try {
    if (!clubKeyOk(req, res)) return;
    await tourSend(res, Number(req.body && req.body.id), req.body && req.body.state);
  } catch (e) {
    console.error('club/tour:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});
// Сітка для гравців: лише після жеребу, імена без прізвищ, без телефонів
const tourName = (n) => { const w = String(n || '').trim().split(/\s+/); return w.length < 2 ? w[0] : /^\d+$/.test(w[1]) ? `${w[0]} ${w[1]}` : `${w[0]} ${[...w[1]][0]}.${/^\d+$/.test(w[w.length - 1]) ? ' ' + w[w.length - 1] : ''}`; };
app.get('/api/events/tour', async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    const id = Number(req.query.id), st = Number.isInteger(id) && id > 0 ? await tourState(id) : null;
    if (!st || !st.slots) return res.json({ success: true, state: null });
    if (!(await pool.query('SELECT 1 FROM events WHERE id = $1 AND active', [id])).rows[0]) return res.json({ success: true, state: null });
    const account = await accountFromRequest(req).catch(() => null), me = account ? 'u' + account.user.id : '';
    // справжні номери акаунтів назовні не віддаємо: гравці — p1, p2…
    const map = {}; st.slots.filter((x) => x !== '-').forEach((x, i) => { map[x] = 'p' + (i + 1); });
    const f = (x) => (x === '-' || !x ? x : map[x] || null), out = { ...TOUR.empty(), at: st.at, de: st.de, cons: st.cons, on: st.on, end: st.end, slots: st.slots.map(f), players: st.players.filter((p) => map[p.id]).map((p) => ({ id: map[p.id], name: tourName(p.name) })) };
    for (const k in st.res) { const r = st.res[k]; if (map[r.a] && map[r.b]) out.res[k] = { a: f(r.a), b: f(r.b), w: f(r.w), t: 0 }; }
    res.json({ success: true, state: out, me: map[me] || '' });
  } catch (e) {
    console.error('events/tour:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});

app.get('/api/admin/events', async (req, res) => {
  try {
    if (!(await requireSiteAdmin(req, res))) return;
    const since = shiftDate(kyivToday().date, -30);
    const r = await pool.query(`SELECT e.*, (SELECT COUNT(*) FROM event_regs g WHERE g.event_id = e.id) AS cnt FROM events e WHERE e.ev_date >= $1 ORDER BY e.ev_date DESC, e.ev_time DESC LIMIT 60`, [since]);
    const regs = r.rows.length ? (await pool.query('SELECT event_id, name, phone, created_at FROM event_regs WHERE event_id = ANY($1::int[]) ORDER BY created_at', [r.rows.map((x) => x.id)])).rows : [];
    res.json({ success: true, events: r.rows.map((x) => Object.assign(evOut(x), { ps5: Number(x.hold_ps5) || 0, vip: Number(x.hold_vip) || 0, started: eventStarted(x), regs: regs.filter((g) => g.event_id === x.id).map((g) => ({ name: g.name, phone: g.phone })) })) });
  } catch (e) {
    console.error('admin/events:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});
app.post('/api/admin/events/save', async (req, res) => {
  try {
    if (!authOrigin(req, res)) return;
    if (!(await requireSiteAdmin(req, res))) return;
    const b = req.body || {}, clip = (v, n) => String(v ?? '').trim().slice(0, n);
    const title = clip(b.title, 120), date = clip(b.date, 10), time = clip(b.time, 5), end = clip(b.end, 5);
    if (!title || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time) || (end && !/^\d{2}:\d{2}$/.test(end))) return res.status(400).json({ success: false, message: 'Вкажіть назву, дату й час.' });
    const v = [EV_KINDS[b.kind] ? b.kind : 'tournament', title, date, time, end || null, Math.max(0, Math.round(+b.fee || 0)), clip(b.prize, 200), Math.max(0, Math.round(+b.slots || 0)), clip(b.info, 1000), b.active !== false];
    const id = Number(b.id) || 0, start = toMin(time), fin = end ? toMin(end) : null;
    const db = await pool.connect();
    let r;
    try {
      await db.query('BEGIN');
      await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`bookings:${date}`]);
      const old = id ? (await db.query('SELECT * FROM events WHERE id = $1 FOR UPDATE', [id])).rows[0] : null;
      if (id && !old) { await db.query('ROLLBACK'); return res.status(404).json({ success: false, message: 'Подію не знайдено.' }); }
      // стара версія застосунку цих полів не надсилає — тоді лишаємо, як було
      const n = (x, was, max) => (x === undefined ? Number(was) || 0 : Math.max(0, Math.min(max, Math.round(Number(x)) || 0)));
      const ps5 = n(b.ps5, old && old.hold_ps5, CAPACITY.ps5), vip = n(b.vip, old && old.hold_vip, CAPACITY.vip);
      if ((ps5 || vip) && (fin === null || fin <= start)) {
        await db.query('ROLLBACK');
        return res.status(400).json({ success: false, message: 'Щоб зайняти приставки, вкажіть час закінчення — пізніший за початок.' });
      }
      const same = old && old.ev_date === date && old.ev_time === time && (old.end_time || '') === end && Number(old.hold_ps5) === ps5 && Number(old.hold_vip) === vip;
      const now = kyivToday(), over = date < now.date || (date === now.date && fin !== null && fin <= now.min);
      if ((ps5 || vip) && !same && !over && b.force !== true) {
        const c = await holdCheck(db, { date, start, end: fin, ps5, vip, eventId: id });
        if (!c.ok) {
          await db.query('ROLLBACK');
          return res.status(409).json({ success: false, code: 'BUSY', free: c.free, busy: c.busy,
            message: `На ${time}–${end} вільно: ${c.free.ps5} PS5${vip ? `, VIP ${c.free.vip ? 'вільна' : 'зайнята'}` : ''}.${c.busy.length ? ' Уже зайнято: ' + c.busy.map((x) => `${x.time} ${x.name} (${x.what})`).join('; ') + '.' : ''}` });
        }
      }
      v.push(ps5, vip);
      r = id ? await db.query('UPDATE events SET kind=$1,title=$2,ev_date=$3,ev_time=$4,end_time=$5,fee=$6,prize=$7,slots=$8,info=$9,active=$10,hold_ps5=$11,hold_vip=$12 WHERE id=$13 RETURNING id', [...v, id])
        : await db.query('INSERT INTO events (kind,title,ev_date,ev_time,end_time,fee,prize,slots,info,active,hold_ps5,hold_vip) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id', v);
      await db.query('COMMIT');
    } catch (e) { await db.query('ROLLBACK').catch(() => {}); throw e; } finally { db.release(); }
    res.json({ success: true, id: r.rows[0].id });
  } catch (e) {
    console.error('admin/events/save:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});
// Підказка у формі: скільки приставок вільно на час події
app.post('/api/admin/events/hold', async (req, res) => {
  try {
    if (!authOrigin(req, res)) return;
    if (!(await requireSiteAdmin(req, res))) return;
    const b = req.body || {}, date = String(b.date || ''), start = toMin(b.time), end = toMin(b.end), n = (x, m) => Math.max(0, Math.min(m, Math.round(Number(x)) || 0));
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || start === null || end === null || end <= start) return res.status(400).json({ success: false, message: 'Вкажіть дату, початок і кінець.' });
    res.json({ success: true, ...(await holdCheck(pool, { date, start, end, ps5: n(b.ps5, CAPACITY.ps5), vip: n(b.vip, CAPACITY.vip), eventId: Number(b.id) || 0 })) });
  } catch (e) {
    console.error('admin/events/hold:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});
// «Провести турнір»: приставки в клубі ввімкнуться самі (за 15 хв до початку або одразу)
async function eventStart(res, id) {
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ success: false, message: 'Некоректна подія.' });
  const e = (await pool.query(`UPDATE events SET started = ev_date || ' ' || ev_time WHERE id = $1 AND ev_date = $2 AND (hold_ps5 > 0 OR hold_vip > 0) RETURNING *`, [id, kyivToday().date])).rows[0];
  if (!e) return res.json({ success: true, on: false });
  const at = Math.max(0, toMin(e.ev_time) - 15);
  res.json({ success: true, on: true, now: kyivToday().min >= at, at: hhmm(at), ps5: e.hold_ps5, vip: e.hold_vip });
}
app.post('/api/admin/events/start', async (req, res) => {
  try {
    if (!authOrigin(req, res)) return;
    if (!(await requireSiteAdmin(req, res))) return;
    await eventStart(res, Number(req.body && req.body.id));
  } catch (e) {
    console.error('admin/events/start:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});
app.post('/api/club/events/start', async (req, res) => {
  try {
    if (!clubKeyOk(req, res)) return;
    await eventStart(res, Number(req.body && req.body.id));
  } catch (e) {
    console.error('club/events/start:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});
app.post('/api/admin/events/delete', async (req, res) => {
  try {
    if (!authOrigin(req, res)) return;
    if (!(await requireSiteAdmin(req, res))) return;
    await pool.query('DELETE FROM events WHERE id = $1', [Number(req.body && req.body.id)]);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});

/* ================= REMINDER ================= */
cron.schedule('* * * * *', async () => {
  // тестові брoні з застосунку прибираємо через 30 хв
  pool.query(`DELETE FROM bookings WHERE COALESCE(is_test, FALSE) AND created_at < NOW() - INTERVAL '30 minutes'`).catch(() => {});
  try {
    // Київський час (сервер працює в UTC)
    const now = kyivToday();

    // Замовлення ТІЛЬКИ на сьогодні й лише ті, де є кому писати
    const res = await pool.query(
      'SELECT booking_time, client_chat_id, user_id, cart_details FROM bookings WHERE booking_date=$1 AND (client_chat_id IS NOT NULL OR user_id IS NOT NULL)',
      [now.date]
    );

    for (const b of res.rows) {
      const bookingMinutes = toMin(b.booking_time);
      if (bookingMinutes === null) continue;

      // До гри рівно 60 хвилин
      if (bookingMinutes - now.min === 60) {
        if (b.client_chat_id) {
          bot.sendMessage(b.client_chat_id, `🔔 Нагадування: ваша гра в LEVEL VR CLUB почнеться о ${b.booking_time}!`)
            .catch((e) => console.error('Не вдалося надіслати нагадування:', e.message));
        }
        if (b.user_id) {
          let cart = b.cart_details;
          if (typeof cart === 'string') { try { cart = JSON.parse(cart); } catch { cart = []; } }
          const what = (Array.isArray(cart) ? cart : []).map(devName).filter(Boolean).slice(0, 2).join(', ');
          pushToUser(b.user_id, 'Через годину гра 🎮', `Ваша гра о ${b.booking_time}${what ? ' · ' + what : ''}. Чекаємо в LEVEL VR CLUB!`, '/app.html');
        }
      }
    }
  } catch (e) {
    console.error('Помилка нагадувань:', e.message);
  }
});

/* ================= MONITOR ================= */
let isDown = false;

cron.schedule('*/5 * * * *', async () => {
  try {
    await axios.get(SITE_URL);
    isDown = false;
  } catch {
    if (!isDown) {
      isDown = true;
      bot.sendMessage(OWNER_CHAT_ID, '❌ Сайт впав').catch(() => {});
    }
  }
});

/* ================= OWNER ================= */
bot.onText(/\/status/, async (msg) => {
  if (!isOwner(msg.chat.id)) return;

  try {
    await pool.query('SELECT 1');
    bot.sendMessage(msg.chat.id, '✅ Все працює');
  } catch {
    bot.sendMessage(msg.chat.id, '❌ БД проблема');
  }
});

// /backup — остання копія; /backup 2026-12-10 — копія за цей день (остання того дня)
bot.onText(/^\/backup(?:@\w+)?(?:\s+(\d{4}-\d{2}-\d{2}))?\s*$/i, async (msg, match) => {
  if (!isOwner(msg.chat.id)) return;
  try {
    const day = match && match[1];
    const r = day
      ? await pool.query("SELECT data, created_at FROM club_backups WHERE (created_at AT TIME ZONE 'UTC' AT TIME ZONE 'Europe/Kyiv')::date = $1::date ORDER BY id DESC LIMIT 1", [day])
      : await pool.query('SELECT data, created_at FROM club_backups ORDER BY id DESC LIMIT 1');
    const b = r.rows[0];
    if (!b) {
      const l = await pool.query("SELECT DISTINCT (created_at AT TIME ZONE 'UTC' AT TIME ZONE 'Europe/Kyiv')::date::text AS d FROM club_backups ORDER BY d DESC LIMIT 10");
      return bot.sendMessage(msg.chat.id, '❌ Копії ' + (day ? 'за ' + day + ' ' : '') + 'немає.' + (l.rows.length ? '\nЄ дні: ' + l.rows.map((x) => x.d).join(', ') : ''));
    }
    const at = new Date(b.created_at).toLocaleString('uk-UA', { timeZone: 'Europe/Kyiv' });
    const d = new Date(b.created_at).toLocaleDateString('sv-SE', { timeZone: 'Europe/Kyiv' });
    await bot.sendDocument(msg.chat.id, Buffer.from(b.data, 'utf8'), { caption: `💾 Копія даних PS Клуб від ${at}. Відкривається лише в програмі (Налаштування → Копії → Відновити з файлу) з паролем копій.` },
      { filename: `ps-club-${d}.psbak`, contentType: 'application/octet-stream' });
  } catch (e) {
    console.error('backup cmd:', e.message);
    bot.sendMessage(msg.chat.id, '❌ Не вдалося дістати копію.').catch(() => {});
  }
});

bot.onText(/\/online/, (msg) => {
  if (!isOwner(msg.chat.id)) return;
  bot.sendMessage(msg.chat.id, `👥 Онлайн: ${onlineUsers}`);
});

/* ================= ERRORS ================= */
// .catch обовʼязковий: якщо саме це повідомлення не дійде (Telegram недоступний, невірний
// OWNER_CHAT_ID), помилка відправки знову потрапила б сюди, і так по колу
process.on('uncaughtException', (err) => {
  console.error('Критична помилка:', err);
  bot.sendMessage(OWNER_CHAT_ID, `💥 ${err.message}`).catch(() => {});
});

process.on('unhandledRejection', (err) => {
  bot.sendMessage(OWNER_CHAT_ID, `⚠️ ${err}`).catch(() => {});
});

/* ================= START ================= */
server.listen(PORT, () => {
  console.log(`🚀 Server ${PORT}`);
  bot.sendMessage(OWNER_CHAT_ID, `🚀 Сервер запущено`).catch(() => {});
  // Меню бота у власника: звичайні команди + службові (/backup, /status, /online)
  (async () => {
    const base = await bot.getMyCommands().catch(() => []);
    const own = [
      { command: 'backup', description: 'Копія даних програми (можна з датою: /backup 2026-12-10)' },
      { command: 'status', description: 'Чи все працює' },
      { command: 'online', description: 'Скільки зараз на сайті' }
    ];
    const list = [...(Array.isArray(base) ? base : []).filter((c) => !own.some((o) => o.command === c.command)), ...own];
    await bot.setMyCommands(list, { scope: { type: 'chat', chat_id: Number(OWNER_CHAT_ID) } });
  })().catch((e) => console.error('menu:', e.message));
});

/* ================= ADMIN GAMES MANAGEMENT ================= */
// Інструкція для адміна
bot.onText(/^\/addgame(?:@\w+)?\s*$/i, async (msg) => {
  if (!isAdmin(msg.chat.id)) return;

  const text = '🎮 <b>Додавання нової гри</b>\n\n' +
               'Надішліть назву гри (краще англійською) у такому форматі:\n\n' +
               '<code>+додати UFC 5</code>\n\n' +
               'Бот знайде гру, покаже обкладинку і запитає, чи це вона. ' +
               'Додати або видалити гру можна і на сайті, на сторінці каталогу ігор.';

  bot.sendMessage(msg.chat.id, text, { parse_mode: 'HTML' }).catch(() => {});
});

// «+додати Назва»: шукаємо гру в IGDB і питаємо підтвердження, перш ніж додати на сайт
bot.on('message', async (msg) => {
  const chatId = msg.chat.id;
  const text = msg.text;

  if (!isAdmin(chatId) || !text) return;

  const m = /^\+додати\s+(.+)$/i.exec(text.trim());
  if (!m) return;
  const gameName = m[1].trim();

  try {
    await bot.sendMessage(chatId, `🔍 Шукаю <b>${escapeHtml(gameName)}</b> у базі IGDB...`, { parse_mode: 'HTML' });

    let found;
    try {
      found = await searchIgdb(gameName, 10);
    } catch (e) {
      if (e.message === 'IGDB_AUTH') {
        return bot.sendMessage(chatId, '❌ Помилка авторизації IGDB. Перевірте ключі в Render.');
      }
      throw e;
    }

    if (found.length === 0) {
      return bot.sendMessage(chatId, '❌ Гру не знайдено. Спробуйте точнішу назву англійською.');
    }

    // Найсхожіша за назвою, а не випадковий перший варіант з IGDB
    const game = igdbToGame(found[0]);

    // ЗАХИСТ ВІД ДУБЛІКАТІВ
    if (await gameExistsByTitle(game.title)) {
      return bot.sendMessage(chatId, `⚠️ Гра <b>${escapeHtml(game.title)}</b> вже є в каталозі. Пропущено, щоб не дублювати.`, { parse_mode: 'HTML' });
    }

    const caption = `❓ <b>Це та гра?</b>\n\n🎮 <b>Назва:</b> ${escapeHtml(game.title)}\n🕹 <b>Платформи:</b> ${escapeHtml(game.platformsFull)}\n\n` +
      '<i>Перевірте назву. Якщо це не та гра, натисніть «Ні» і спробуйте ввести точнішу назву (бажано англійською).</i>';
    const options = {
      parse_mode: 'HTML',
      reply_markup: {
        inline_keyboard: [[
          { text: '✅ Так, додати', callback_data: 'gameadd_yes' },
          { text: '❌ Ні, скасувати', callback_data: 'gameadd_no' }
        ]]
      }
    };

    // Гру НЕ вставляємо в базу одразу: вона чекає на кнопку «Так»
    const sent = game.image_url
      ? await bot.sendPhoto(chatId, game.image_url, { caption, ...options })
      : await bot.sendMessage(chatId, caption, options);

    pendingGameAdds[chatId] = {
      title: game.title,
      platform: game.platform,
      description: game.description,
      image_url: game.image_url,
      messageId: sent && sent.message_id
    };
  } catch (err) {
    console.error('Помилка IGDB:', err.response ? err.response.data : err.message);
    bot.sendMessage(chatId, '❌ Сталася помилка при зверненні до бази ігор.').catch(() => {});
  }
});

/* ================= GAMES ROUTE ================= */
app.get('/api/games', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM games ORDER BY id DESC');
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: 'Помилка завантаження ігор' });
  }
});

/* ================= КЕРУВАННЯ ІГРАМИ ЧЕРЕЗ САЙТ (без Telegram) ================= */
const SITE_ADMIN_KEY = process.env.SITE_ADMIN_KEY;

// Захист від підбору ключа: 10 невдалих спроб з однієї адреси за 15 хвилин
const KEY_FAIL_WINDOW = 15 * 60 * 1000;
const KEY_FAIL_MAX = 10;
const keyFails = new Map(); // ip -> [час невдалих спроб]
setInterval(() => {
  const now = Date.now();
  for (const [ip, arr] of keyFails) {
    const fresh = arr.filter((t) => now - t < KEY_FAIL_WINDOW);
    if (fresh.length) keyFails.set(ip, fresh); else keyFails.delete(ip);
  }
}, 60 * 1000).unref();

// Повертає тіло запиту, якщо це адмін (увійшов на сайті) або ключ вірний;
// інакше сам відповідає помилкою і повертає null
async function siteAdminBody(req, res) {
  if (!isAllowedOrigin(req.headers.origin)) {
    res.status(403).json({ error: 'Заборонено' });
    return null;
  }

  // Адмін, що увійшов через Telegram/Google, ключа не вводить
  if (req.headers.authorization) {
    try {
      const account = await accountFromRequest(req);
      if (account && isSiteAdmin(account.user)) {
        req.siteAdmin = account.user;
        return req.body && typeof req.body === 'object' ? req.body : {};
      }
    } catch (e) {
      console.error('Перевірка адміна (ігри):', e.message);
      res.status(500).json({ error: 'Помилка сервера' });
      return null;
    }
  }

  const ip = clientIp(req);
  const now = Date.now();
  const fails = (keyFails.get(ip) || []).filter((t) => now - t < KEY_FAIL_WINDOW);
  if (fails.length >= KEY_FAIL_MAX) {
    res.status(429).json({ error: 'Забагато невдалих спроб. Спробуйте за 15 хвилин.' });
    return null;
  }

  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const given = typeof body.key === 'string' ? body.key : '';
  const ok = !!SITE_ADMIN_KEY && !!given &&
    crypto.timingSafeEqual(Buffer.from(sha256(given)), Buffer.from(sha256(SITE_ADMIN_KEY)));

  if (!ok) {
    fails.push(now);
    keyFails.set(ip, fails);
    res.status(403).json({ error: 'Невірний ключ доступу' });
    return null;
  }
  return body;
}

// Пошук ігор у IGDB прямо з сайту (повертає кілька варіантів на вибір)
app.post('/api/games/search-site', async (req, res) => {
  const body = await siteAdminBody(req, res);
  if (!body) return;

  const query = String(body.query || '').trim().slice(0, 100);
  if (!query) {
    return res.status(400).json({ error: 'Введіть назву гри' });
  }

  try {
    const found = await searchIgdb(query, 8);
    const results = await Promise.all(found.map(async (raw) => {
      const game = igdbToGame(raw);
      return { ...game, exists: await gameExistsByTitle(game.title) };
    }));
    res.json(results);
  } catch (err) {
    if (err.message === 'IGDB_AUTH') return res.status(500).json({ error: 'Помилка авторизації IGDB' });
    console.error('Помилка пошуку IGDB (сайт):', err.response ? err.response.data : err.message);
    res.status(500).json({ error: 'Помилка пошуку гри' });
  }
});

// Додавання обраної гри з сайту (з повторною перевіркою дублікатів)
app.post('/api/games/add-site', async (req, res) => {
  const body = await siteAdminBody(req, res);
  if (!body) return;

  const game = body.game && typeof body.game === 'object' ? body.game : {};
  const clean = (v, max) => String(v ?? '').replace(/[\u0000-\u001F\u007F]/g, ' ').trim().slice(0, max);
  const title = clean(game.title, 200);
  if (!title) {
    return res.status(400).json({ error: 'Немає даних гри' });
  }
  // Картинка лише за https-посиланням: інакше в каталог можна було б підкласти шкідливу адресу
  const imageUrl = clean(game.image_url, 500);
  if (imageUrl && !/^https:\/\/[^\s"'<>]+$/i.test(imageUrl)) {
    return res.status(400).json({ error: 'Некоректне посилання на обкладинку' });
  }

  try {
    if (await gameExistsByTitle(title)) {
      return res.status(409).json({ error: 'Ця гра вже є в каталозі' });
    }

    const description = clean(game.description, 800);
    const tr = await translateToUk(description);

    const result = await pool.query(
      'INSERT INTO games (title, platform, description, image_url) VALUES ($1, $2, $3, $4) RETURNING *',
      [title, clean(game.platform, 40) || 'Console', tr.text || description, imageUrl]
    );

    if (ADMIN_CHAT_ID) {
      bot.sendMessage(ADMIN_CHAT_ID, `🎮 Гру "${title}" додано через сайт${req.siteAdmin ? ' — ' + adminWho({ user: req.siteAdmin }) : ''}.`).catch(() => {});
    }

    // translated: false = опис лишився англійською (сервер спробує перекласти пізніше)
    res.json({ success: true, game: result.rows[0], translated: !!tr.text || tr.error === 'skip' });
  } catch (err) {
    console.error('Помилка додавання гри (сайт):', err.message);
    res.status(500).json({ error: 'Помилка додавання гри' });
  }
});

// Зміна опису гри вручну (наприклад, щоб поправити автоматичний переклад)
app.post('/api/games/update-site', async (req, res) => {
  const body = await siteAdminBody(req, res);
  if (!body) return;

  const id = Number(body.id);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'Немає id гри' });
  }
  const description = String(body.description ?? '').replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 800);
  if (!description) {
    return res.status(400).json({ error: 'Опис не може бути порожнім' });
  }

  try {
    // translate_tries на максимум: текст, який написав адмін, автоматичний переклад більше не чіпає
    const result = await pool.query(
      'UPDATE games SET description = $1, translate_tries = $2 WHERE id = $3 RETURNING *',
      [description, TRANSLATE_MAX_TRIES, id]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Гру не знайдено' });
    }
    res.json({ success: true, game: result.rows[0] });
  } catch (err) {
    console.error('Помилка зміни опису (сайт):', err.message);
    res.status(500).json({ error: 'Помилка збереження опису' });
  }
});

// Видалення гри з каталогу через сайт
app.post('/api/games/delete-site', async (req, res) => {
  const body = await siteAdminBody(req, res);
  if (!body) return;

  const id = Number(body.id);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'Немає id гри' });
  }

  try {
    const result = await pool.query('DELETE FROM games WHERE id = $1 RETURNING *', [id]);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Гру не знайдено' });
    }

    if (ADMIN_CHAT_ID) {
      bot.sendMessage(ADMIN_CHAT_ID, `🗑 Гру "${result.rows[0].title}" видалено через сайт${req.siteAdmin ? ' — ' + adminWho({ user: req.siteAdmin }) : ''}.`).catch(() => {});
    }

    res.json({ success: true, game: result.rows[0] });
  } catch (err) {
    console.error('Помилка видалення гри (сайт):', err.message);
    res.status(500).json({ error: 'Помилка видалення гри' });
  }
});

/* ================= ERRORS ================= */
// Завжди JSON і без технічних подробиць для відвідувача

/* ================= АДМІН-ПАНЕЛЬ НА САЙТІ ================= */
// Адмін позначає «я вихідний»: до завтра 06:00 за Києвом сповіщення на телефон йому не приходять
app.post('/api/admin/offduty', async (req, res) => {
  try {
    if (!authOrigin(req, res)) return;
    const account = await requireSiteAdmin(req, res);
    if (!account) return;
    let until = null;
    if (req.body && req.body.on) {
      const k = kyivNow(), t = new Date(k.getFullYear(), k.getMonth(), k.getDate() + (k.getHours() < 6 ? 0 : 1), 6, 0, 0);
      until = new Date(Date.now() + (t - k)); // перерахунок київського «завтра о 06:00» у справжній час
    }
    await pool.query('UPDATE users SET off_until = $1 WHERE id = $2', [until, account.user.id]);
    res.json({ success: true, offUntil: until });
  } catch (e) {
    console.error('admin/offduty:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});
async function requireSiteAdmin(req, res) {
  const account = await requireAccount(req, res);
  if (!account) return null;
  if (!isSiteAdmin(account.user)) {
    res.status(403).json({ success: false, code: 'NOT_ADMIN', message: 'Немає доступу.' });
    return null;
  }
  res.set('Cache-Control', 'no-store');
  return account;
}

const parseCart = (cart) => {
  if (typeof cart === 'string') { try { cart = JSON.parse(cart); } catch { cart = []; } }
  return (Array.isArray(cart) ? cart : []).map((i) => ({
    device: String(i.device || ''), duration: Number(i.duration) || 0, price: Number(i.price) || 0,
    persons: Number(i.persons) || undefined, discount: Number(i.discount) || undefined, place: placeOf(i)
  }));
};
// Каса в клубі рахує за своїми тарифами, тож про знижку з сайту адміну треба сказати
const promoNote = (cart) => { const off = cart.reduce((a, i) => a + (Number(i.discount) || 0), 0); return off ? `\n🏷 Акція: знижку −${off} грн уже враховано, у касі зробіть її вручну` : ''; };
const timesWord = (n) => `${n} ${n % 10 > 1 && n % 10 < 5 && (n % 100 < 12 || n % 100 > 14) ? 'рази' : n % 10 === 1 && n % 100 !== 11 ? 'раз' : 'разів'}`;
const addNoshow = (b) => { const t = phoneTail(b.phone); return t.length === 9 && !b.is_test ? pool.query('INSERT INTO noshows (tail, booking_id, game_date) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [t, b.id, b.booking_date]).catch((e) => console.error('noshow:', e.message)) : null; };
const noshowCount = async (phone) => { try { return (await pool.query('SELECT COUNT(*)::int AS n FROM noshows WHERE tail = $1', [phoneTail(phone)])).rows[0].n; } catch (e) { return 0; } };
const NS_SQL = () => `(SELECT COUNT(*) FROM noshows z WHERE z.tail = ${PHONE_TAIL_SQL.replace('phone', 'b.phone')})::int AS ns`;
const phoneTail = (phone) => String(phone || '').replace(/\D/g, '').slice(-9);
const adminWho = (account) => account.user.name || (account.user.username ? '@' + account.user.username : 'адмін');

// Тихо повідомляємо групу адмінів, щоб там бачили дії, зроблені на сайті
const tellGroup = (text) => (ADMIN_CHAT_ID
  ? bot.sendMessage(ADMIN_CHAT_ID, text).catch((e) => console.error('Не вдалося написати в групу:', e.message))
  : Promise.resolve());
const tellClient = async (chatId, text) => {
  if (!chatId) return false;
  try { await bot.sendMessage(chatId, text); return true; } catch (e) { return false; }
};

function adminBooking(b) {
  return {
    id: b.id, name: b.name || '', phone: b.phone || '', tail: phoneTail(b.phone),
    date: b.booking_date, time: b.booking_time, total: Number(b.total_price) || 0,
    confirmed: !!b.confirmed, comment: b.comment && b.comment !== 'Немає' ? b.comment : '',
    items: parseCart(b.cart_details), botLinked: !!b.client_chat_id,
    username: b.username || '', source: b.telegram_id ? 'tg' : (b.google_sub ? 'google' : ''),
    bonusUsed: Number(b.bonus_used) || 0, deposit: Number(b.deposit) || 0, bonusState: b.bonus_state || '', hasAccount: !!b.user_id,
    isTest: !!b.is_test, noshows: Number(b.ns) || 0
  };
}

app.get('/api/admin/overview', async (req, res) => {
  try {
    if (!(await requireSiteAdmin(req, res))) return;
    const today = kyivToday().date;
    const month = today.slice(0, 7);
    const [list, stats] = await Promise.all([
      // + підтверджені ігри за три дні, за які ще не нараховано бали: можна натиснути «Зіграли» або «Не прийшов»
      pool.query(
        `SELECT b.*, u.username, u.telegram_id, u.google_sub, ${NS_SQL()}
           FROM bookings b LEFT JOIN users u ON u.id = b.user_id
          WHERE b.booking_date >= $1
             OR (b.booking_date >= $2 AND b.bonus_state IN ('new', 'guest') AND COALESCE(b.confirmed, FALSE) AND NOT COALESCE(b.is_test, FALSE))
          ORDER BY b.booking_date, b.booking_time, b.id LIMIT 300`, [today, shiftDate(today, -3)]),
      pool.query(
        `SELECT
           COUNT(*) FILTER (WHERE booking_date = $1)::int AS today,
           COUNT(*) FILTER (WHERE booking_date >= $1 AND NOT COALESCE(confirmed, FALSE))::int AS pending,
           COALESCE(SUM(total_price) FILTER (WHERE booking_date LIKE $2 || '-%'), 0)::float AS month_sum,
           COUNT(DISTINCT ${PHONE_TAIL_SQL})::int AS clients
         FROM bookings WHERE NOT COALESCE(is_test, FALSE)`, [today, month])
    ]);
    const st = stats.rows[0];
    res.json({
      success: true, today, percent: BONUS.percent,
      stats: { today: st.today, pending: st.pending, clients: st.clients, monthSum: Math.round(st.month_sum), month },
      bookings: list.rows.map(adminBooking),
      holds: (await eventHolds(pool, today, shiftDate(today, 60))).map(holdOut)
    });
  } catch (e) {
    console.error('admin/overview:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});

/* ================= ПРОГРАМА КЛУБУ (PS Клуб на комп'ютері адміністратора) ================= */
// Програма в клубі забирає бронювання на день. Доступ лише з ключем CLUB_API_KEY
// (змінна середовища на Render), який передається в заголовку X-Club-Key.
const CLUB_API_KEY = (process.env.CLUB_API_KEY || '').trim();

function clubKeyOk(req, res) {
  const ip = clientIp(req);
  const now = Date.now();
  const fails = (keyFails.get(ip) || []).filter((t) => now - t < KEY_FAIL_WINDOW);
  if (fails.length >= KEY_FAIL_MAX) {
    res.status(429).json({ success: false, message: 'Забагато невдалих спроб. Спробуйте за 15 хвилин.' });
    return false;
  }
  const given = String(req.headers['x-club-key'] || '');
  const ok = CLUB_API_KEY.length >= 12 && !!given &&
    crypto.timingSafeEqual(Buffer.from(sha256(given)), Buffer.from(sha256(CLUB_API_KEY)));
  if (!ok) {
    fails.push(now);
    keyFails.set(ip, fails);
    res.status(403).json({ success: false, message: CLUB_API_KEY ? 'Невірний ключ програми клубу.' : 'На сервері не задано CLUB_API_KEY.' });
    return false;
  }
  res.set('Cache-Control', 'no-store');
  return true;
}

// Які пристрої займає позиція кошика: ps5 / vr2 / oculus / vip
function clubItemKinds(item) {
  const u = classifyItem(item);
  const kinds = [];
  if (u.vip) kinds.push('vip');
  if (u.vr2) kinds.push('vr2');
  if (u.oculus || (u.vrAny && !u.vr2)) kinds.push('oculus');
  if (u.ps5 && !u.vr2 && !u.vip) kinds.push('ps5');
  return kinds;
}

app.get('/api/club/bookings', async (req, res) => {
  try {
    if (!clubKeyOk(req, res)) return;
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date || '')) ? String(req.query.date) : kyivToday().date;
    const days = Math.max(1, Math.min(14, Number(req.query.days) || 1)); // для тижневої шахівниці в програмі
    const to = shiftDate(date, days);
    const r = await pool.query(
      `SELECT b.*, u.username, u.telegram_id, u.google_sub
         FROM bookings b LEFT JOIN users u ON u.id = b.user_id
        WHERE b.booking_date >= $1 AND b.booking_date < $2
        ORDER BY b.booking_date, b.booking_time, b.id LIMIT 600`, [date, to]);
    // isTest: програма не чіпає такі броні автоскасуванням «не прийшов»
    const holds = (await eventHolds(pool, date, to, 0, true)).map((e) => ({ ...holdOut(e), isTest: true }));
    res.json({
      success: true, date, percent: BONUS.percent,
      bookings: [...r.rows.map(adminBooking), ...holds].sort((x, y) => (x.date + x.time < y.date + y.time ? -1 : x.date + x.time > y.date + y.time ? 1 : 0))
        .map((b) => ({ ...b, items: b.items.map((i) => ({ ...i, device: devName(i), kinds: clubItemKinds(i), units: classifyItem(i) })) }))
    });
  } catch (e) {
    console.error('club/bookings:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});

// Програма клубу повідомляє, які місця зараз зайняті без бронювання з сайту.
// sessions: [{ kind: 'ps5'|'vr2'|'vip'|'oculus', start: 'HH:MM', end: 'HH:MM' }] — за київським часом, на сьогодні.
app.post('/api/club/live', async (req, res) => {
  try {
    if (!clubKeyOk(req, res)) return;
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const hm = /^([01]\d|2[0-3]):[0-5]\d$/;
    const rows = [];
    for (const x of (Array.isArray(b.sessions) ? b.sessions : []).slice(0, 30)) {
      const kind = String((x && x.kind) || '');
      if (!CLUB_DEVICE[kind] || !hm.test(String(x.start)) || !hm.test(String(x.end))) continue;
      const start = toMin(x.start);
      const end = Math.max(toMin(x.end), start + 15);
      rows.push({ booking_time: x.start, cart_details: [{ device: CLUB_DEVICE[kind], duration: (end - start) / 60 }] });
    }
    clubLive = { at: Date.now(), date: kyivToday().date, rows };
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, busy: rows.length });
  } catch (e) {
    console.error('club/live:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});

// Програма клубу надсилає графік відключень світла на сьогодні/завтра.
// body: { days: { 'YYYY-MM-DD': [['10:00','12:00'], ...] } }; порожній список для дати — світло буде весь день.
app.post('/api/club/power', async (req, res) => {
  try {
    if (!clubKeyOk(req, res)) return;
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const today = kyivToday().date;
    const days = {};
    for (const [date, list] of Object.entries(b.days && typeof b.days === 'object' ? b.days : {}).slice(0, 4)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < today) continue;
      const w = [];
      for (const x of (Array.isArray(list) ? list : []).slice(0, 12)) {
        const f = toMin(x && x[0]), t = x && x[1] === '24:00' ? 1440 : toMin(x && x[1]);
        if (f === null || t === null || t <= f || f < 0 || t > 1440) continue;
        w.push([f, t]);
      }
      days[date] = w;
    }
    // старі дати відкидаємо, нові замінюють попередні
    const keep = {};
    for (const [d, w] of Object.entries(clubPower.days || {})) if (d >= today) keep[d] = w;
    const g = b.gen && typeof b.gen === 'object' ? b.gen : {};
    const clampN = (v, d, lo, hi) => (Number.isFinite(Number(v)) ? Math.min(hi, Math.max(lo, Math.round(Number(v)))) : d);
    clubPower = { at: Date.now(), days: { ...keep, ...days }, mode: b.mode === 'block' ? 'block' : 'warn',
      gen: { on: g.on !== false, people: clampN(g.people, 2, 1, 10), hours: clampN(g.hours, 2, 1, 12) } };
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, days: Object.keys(clubPower.days).length });
  } catch (e) {
    console.error('club/power:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});

// Чи записаний цей номер в іншому акаунті
async function phoneTaken(phone, userId) {
  const tail = phoneTail(phone);
  if (tail.length < 9) return false;
  const r = await pool.query(`SELECT 1 FROM users WHERE id <> $2 AND RIGHT(regexp_replace(COALESCE(phone, ''), '\\D', '', 'g'), 9) = $1 LIMIT 1`, [tail, userId]);
  return r.rows.length > 0;
}

// Бали клієнта для програми клубу (той самий рахунок, що й на сайті). Клієнт = акаунт сайту з цим телефоном.
async function clubFindUser(q, phone) {
  const tail = phoneTail(phone);
  if (tail.length < 9) return null;
  const r = await q.query(
    `SELECT * FROM users WHERE RIGHT(regexp_replace(COALESCE(phone, ''), '\\D', '', 'g'), 9) = $1
      ORDER BY COALESCE(phone_verified, FALSE) DESC, last_login_at DESC NULLS LAST, id DESC LIMIT 1`, [tail]);
  return r.rows[0] || null;
}

app.get('/api/club/client', async (req, res) => {
  try {
    if (!clubKeyOk(req, res)) return;
    const u = await clubFindUser(pool, req.query.phone);
    const nt = phoneTail(req.query.phone);
    const note = nt.length === 9 ? (((await pool.query('SELECT note FROM client_notes WHERE phone_tail = $1', [nt])).rows[0] || {}).note || '') : '';
    if (!u) return res.json({ success: true, found: false, note, rules: { percent: BONUS.percent, maxShare: 0 } });
    res.json({
      success: true, found: true, userId: u.id, name: u.name || '', balance: await bonusBalance(pool, u.id), since: u.created_at, note,
      vouchers: await activeVouchers(pool, u.id),
      rules: { percent: BONUS.percent, maxShare: 0, welcome: BONUS.welcome }
    });
  } catch (e) {
    console.error('club/client:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});

// Турніри з сайту і хто записався — програма сама підтягує учасників і робить жеребкування
app.get('/api/club/events', async (req, res) => {
  try {
    if (!clubKeyOk(req, res)) return;
    const r = await pool.query(`SELECT id, title, ev_date, ev_time, slots, prize FROM events WHERE kind = 'tournament' AND ev_date >= $1 ORDER BY ev_date, ev_time LIMIT 20`,
      [new Date(Date.now() - 2 * 864e5).toLocaleDateString('sv-SE', { timeZone: 'Europe/Kyiv' })]);
    const regs = r.rows.length ? (await pool.query('SELECT event_id, user_id, name, phone FROM event_regs WHERE event_id = ANY($1::int[]) ORDER BY created_at, user_id', [r.rows.map((x) => x.id)])).rows : [];
    res.json({ success: true, events: r.rows.map((e) => ({
      id: e.id, title: e.title, date: e.ev_date, time: e.ev_time, slots: e.slots, prize: e.prize || '',
      players: regs.filter((g) => g.event_id === e.id).map((g) => ({ uid: g.user_id, name: g.name || '', phone: g.phone || '' }))
    })) });
  } catch (e) {
    console.error('club/events:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});

// Нотатка про клієнта з програми клубу (та сама, що в адмінці)
app.post('/api/club/client/note', async (req, res) => {
  try {
    if (!clubKeyOk(req, res)) return;
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const tail = phoneTail(b.phone);
    if (tail.length !== 9) return res.status(400).json({ success: false, message: 'Некоректний телефон.' });
    const note = String(b.note ?? '').replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '').trim().slice(0, 1000);
    await pool.query(
      `INSERT INTO client_notes (phone_tail, note, updated_at) VALUES ($1, $2, NOW())
       ON CONFLICT (phone_tail) DO UPDATE SET note = EXCLUDED.note, updated_at = NOW()`, [tail, note]);
    res.json({ success: true, note });
  } catch (e) {
    console.error('club/client/note:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});

// Вільний час на день для «Швидкої броні» в програмі: кожні 30 хв — можна чи ні
// Усі години дня для обраного: де є місце, а де ні
const slotCart = (b) => (Array.isArray(b.cart) ? b.cart : []).slice(0, 10).map((it) => ({
  device: String((it && it.device) || '').slice(0, 120),
  duration: Number(it && it.duration) > 0 && Number(it.duration) <= 12 ? Number(it.duration) : 1,
  persons: Number(it && it.persons) || undefined
}));
async function daySlots(date, cart, forSite) {
  const existing = dayIntervals((await loadDayRows(pool, date)).rows);
  const today = kyivToday(), longest = Math.max(...cart.map((c) => c.duration)), slots = [];
  for (let m = OPEN_MIN; m <= LAST_START_MIN; m += 30) {
    const time = hhmm(m);
    const past = date < today.date || (date === today.date && m <= today.min);
    slots.push({ time, ok: !past && m + longest * 60 <= CLOSE_MIN && !lateStartFail(m, cart) && !(forSite && genRuleFail(date, time, cart)) && evaluateRequest(existing, date, time, cart).ok, ...(past ? { past } : {}) });
  }
  return slots;
}
const slotsRoute = (allowed, forSite) => async (req, res) => {
  try {
    if (!allowed(req, res)) return;
    const b = req.body && typeof req.body === 'object' ? req.body : {}, date = String(b.date || ''), cart = slotCart(b);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ success: false, message: 'Вкажіть дату.' });
    if (!cart.length) return res.status(400).json({ success: false, message: 'Вкажіть, що бронюють.' });
    res.set('Cache-Control', 'no-store');
    const shut = closedOn(date), short = shortOn(date);
    res.json({ success: true, slots: await daySlots(date, cart, forSite), ...(shut ? { closed: closedText(shut), next: openAfter(date) } : short ? { note: closedText(short) } : {}) });
  } catch (e) {
    console.error('slots:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
};
app.post('/api/club/slots', slotsRoute((q, r) => clubKeyOk(q, r), false));
app.post('/api/slots', slotsRoute((q, r) => authOrigin(q, r), true)); // помічник бронювання на сайті

// Адмін скасував помилкову оплату або повернув гроші: знімаємо нараховані за цей сеанс бали (один раз) і повертаємо використану годину
app.post('/api/club/bonus/undo', async (req, res) => {
  try {
    if (!clubKeyOk(req, res)) return;
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const ref = String(b.ref || '').replace(/[^\w-]/g, '').slice(0, 40);
    const part = Math.max(0, Math.min(1, Number(b.part) || 0));
    if (ref.length < 4 || !part) return res.status(400).json({ success: false, message: 'Некоректні дані.' });
    const db = await pool.connect();
    let took = 0, voucher = false, balance = null, found = false;
    try {
      await db.query('BEGIN');
      const u = await clubFindUser(db, b.phone);
      if (u) {
        found = true;
        await db.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [u.id]);
        const like = (t) => '%' + t.replace(/[\\%_]/g, '\\$&');
        const done = await db.query('SELECT 1 FROM bonus_tx WHERE user_id = $1 AND note LIKE $2 LIMIT 1', [u.id, like(`[undo:${ref}]`)]);
        if (!done.rows.length) {
          const sum = Number((await db.query(`SELECT COALESCE(SUM(amount), 0) AS s FROM bonus_tx WHERE user_id = $1 AND kind = 'earn' AND amount > 0 AND note LIKE $2`, [u.id, like(`[club:${ref}]`)])).rows[0].s);
          took = Math.min(Math.round(sum * part), Math.max(0, await bonusBalance(db, u.id)));
          if (part === 1) voucher = (await db.query('UPDATE bonus_vouchers SET used_at = NULL, used_ref = NULL, used_note = NULL WHERE user_id = $1 AND used_ref = $2 AND NOT refunded RETURNING id', [u.id, ref])).rows.length > 0;
          if (took > 0 || voucher) await addBonusTx(db, u.id, -took, 'admin', null, `${part === 1 ? 'Оплату скасовано' : 'Повернення грошей'} [undo:${ref}]`);
        }
      }
      await db.query('COMMIT');
      if (u) balance = await bonusBalance(pool, u.id);
    } catch (e) {
      try { await db.query('ROLLBACK'); } catch (_) { /* вже відкочено */ }
      throw e;
    } finally {
      db.release();
    }
    res.json({ success: true, found, took, voucher, balance });
  } catch (e) {
    console.error('club/bonus/undo:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});

// Бронювання, яке адмін створює в програмі клубу (наприклад, день народження для гостя на місці).
// Ті самі перевірки дати, часу й вільних місць, що й на сайті; одразу підтверджене.
app.post('/api/club/booking', (req, res) => {
  if (!clubKeyOk(req, res)) return;
  return staffBooking(req, res, String((req.body && req.body.admin) || ''), false);
});
// Те саме з адмін-панелі на сайті: ціну рахує сервер за тарифами
app.post('/api/admin/booking/create', async (req, res) => {
  try {
    if (!authOrigin(req, res)) return;
    const account = await requireSiteAdmin(req, res);
    if (!account) return;
    await staffBooking(req, res, adminWho(account), true);
  } catch (e) {
    console.error('admin/booking/create:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});
async function staffBooking(req, res, who, onSite) {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const v = validateBooking({ ...body, totalPrice: undefined }, onSite);
    if (v.error) return res.status(400).json({ success: false, message: v.error });
    const { name, phone, date, time, cart, total } = v.data;
    const admin = who.replace(/[\u0000-\u001F\u007F]/g, ' ').trim().slice(0, 40);
    const comment = String(v.data.comment === 'Немає' ? '' : v.data.comment) + (admin ? `${v.data.comment === 'Немає' ? '' : ' · '}${onSite ? 'Записав(ла) адмін' : 'Записав(ла) в клубі'}: ${admin}` : '');
    const deposit = Math.max(0, Math.min(total || 50000, Math.floor(Number(body.deposit) || 0)));
    const u = await clubFindUser(pool, phone).catch(() => null);
    const claimToken = crypto.randomBytes(8).toString('hex');
    const db = await pool.connect();
    let newId;
    try {
      await db.query('BEGIN');
      await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`bookings:${date}`]);
      const dayRows = await loadDayRows(db, date);
      const verdict = evaluateRequest(dayIntervals(dayRows.rows), date, time, cart);
      if (!verdict.ok) { await db.query('ROLLBACK'); return res.status(409).json({ success: false, message: verdict.message, suggestions: verdict.suggestions }); }
      const r = await db.query(
        `INSERT INTO bookings (name, phone, booking_date, booking_time, total_price, cart_details, comment, claim_token, user_id, client_chat_id, confirmed, deposit)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, TRUE, $11) RETURNING id`,
        [name, phone, date, time, total, JSON.stringify(cart), comment || 'Немає', claimToken, u ? u.id : null, u && u.telegram_id ? u.telegram_id : null, deposit]);
      newId = r.rows[0].id;
      await db.query('COMMIT');
    } catch (e) {
      try { await db.query('ROLLBACK'); } catch (_) { /* вже відкочено */ }
      throw e;
    } finally {
      db.release();
    }
    const bday = cart.some((it) => /день народження/i.test(it.device)), em = bday ? '🎂' : '📞';
    let msg = `<b>${em} БРОНЮВАННЯ ${onSite ? 'ВІД АДМІНА' : 'З КЛУБУ'} #${newId}</b>${admin ? ` (${escapeHtml(admin)})` : ''}\n\n👤 ${escapeHtml(name)}\n📞 <code>${escapeHtml(phone)}</code>\n📅 ${escapeHtml(fmtDate(date))} о ${escapeHtml(time)}\n\n`;
    cart.forEach((it, i) => { msg += `${i + 1}. ${escapeHtml(devName(it))} — ${escapeHtml(it.duration)} год — ${escapeHtml(it.price)} грн\n`; });
    msg += `\n💰 <b>${escapeHtml(total)} грн</b>${promoNote(cart)}${deposit ? `\n💵 Завдаток: <b>${deposit} грн</b> · залишок ${total - deposit} грн` : ''}${comment ? `\n💬 <i>${escapeHtml(comment)}</i>` : ''}\n\n✅ <b>ПІДТВЕРДЖЕНО</b>`;
    bot.sendMessage(ADMIN_CHAT_ID, msg, { parse_mode: 'HTML', reply_markup: bookingKeyboard(newId, true) }).catch((e) => console.error('club booking tg:', e.message));
    pushToAdmins(`${em} Бронь ${onSite ? 'від адміна' : 'з клубу'} #${newId}: ${name}, ${fmtDate(date).slice(0, 5)} о ${time}`);
    if (u && u.telegram_id) bot.sendMessage(u.telegram_id, `🎮 LEVEL VR CLUB: ваше бронювання #${newId} на ${fmtDate(date)} о ${time} підтверджено. Чекаємо на вас!`).catch(() => {});
    res.json({ success: true, orderId: newId, total, linked: !!u });
  } catch (e) {
    console.error('club/booking:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
}

// Перенести бронювання на інший день/час (перетягування в програмі) — з перевіркою вільних місць
app.post('/api/club/booking/move', async (req, res) => {
  try {
    if (!clubKeyOk(req, res)) return;
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const id = Number(b.id), date = String(b.date || ''), time = String(b.time || '');
    if (id < 0) return res.status(409).json({ success: false, message: HOLD_EDIT });
    if (!Number.isInteger(id) || id <= 0 || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return res.status(400).json({ success: false, message: 'Некоректні дані.' });
    const today = kyivToday();
    if (date < today.date || (date === today.date && Number(time.slice(0, 2)) * 60 + Number(time.slice(3)) < today.min - 15)) return res.status(400).json({ success: false, message: 'Цей час уже минув.' });
    const db = await pool.connect();
    let old;
    try {
      await db.query('BEGIN');
      const cur = await db.query('SELECT * FROM bookings WHERE id = $1 FOR UPDATE', [id]);
      old = cur.rows[0];
      if (!old) { await db.query('ROLLBACK'); return res.status(404).json({ success: false, message: 'Бронювання не знайдено.' }); }
      await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`bookings:${date}`]);
      const cart = parseCart(old.cart_details);
      const verdict = evaluateMove(dayIntervals((await loadDayRows(db, date, id)).rows), date, time, cart);
      if (!verdict.ok) { await db.query('ROLLBACK'); return res.status(409).json({ success: false, message: verdict.message, suggestions: verdict.suggestions }); }
      await db.query('UPDATE bookings SET booking_date = $2, booking_time = $3, cart_details = COALESCE($4::jsonb, cart_details) WHERE id = $1', [id, date, time, verdict.lost ? JSON.stringify(verdict.cart) : null]);
      await db.query('COMMIT');
    } catch (e) {
      try { await db.query('ROLLBACK'); } catch (_) { /* вже відкочено */ }
      throw e;
    } finally {
      db.release();
    }
    const admin = String(b.admin || '').slice(0, 40), was = `${fmtDate(old.booking_date)} ${String(old.booking_time).slice(0, 5)}`, now = `${fmtDate(date)} ${time}`;
    bot.sendMessage(ADMIN_CHAT_ID, `↔️ Бронь #${id} (${old.name}) перенесено: ${was} → <b>${now}</b>${admin ? ' — ' + escapeHtml(admin) : ''}`, { parse_mode: 'HTML' }).catch(() => {});
    if (old.client_chat_id) bot.sendMessage(old.client_chat_id, `🎮 LEVEL VR CLUB: ваше бронювання #${id} перенесено на ${now}. Якщо цей час не підходить — напишіть нам.`).catch(() => {});
    res.json({ success: true, date, time });
  } catch (e) {
    console.error('club/booking/move:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});

// Клієнт не прийшов: програма клубу скасовує бронь (сама через N хв або кнопкою адміна), клієнту йде повідомлення.
// auto — без людини: лише сьогоднішня бронь, без завдатку і не раніше ніж через 10 хв після початку.
app.post('/api/club/booking/noshow', async (req, res) => {
  try {
    if (!clubKeyOk(req, res)) return;
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const id = Number(body.id), admin = String(body.admin || '').replace(/[\u0000-\u001F\u007F]/g, ' ').trim().slice(0, 40);
    if (id < 0) return res.status(409).json({ success: false, message: HOLD_EDIT });
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ success: false, message: 'Некоректне бронювання.' });
    const now = kyivToday();
    const db = await pool.connect();
    let b;
    try {
      await db.query('BEGIN');
      b = (await db.query('SELECT * FROM bookings WHERE id = $1 FOR UPDATE', [id])).rows[0];
      const no = async (code, message, extra) => { await db.query('ROLLBACK'); res.status(code).json({ success: false, message, ...extra }); };
      if (!b) return await no(404, 'Бронювання вже немає.', { gone: true });
      const start = toMin(b.booking_time);
      if (b.booking_date !== now.date || (body.time && toMin(body.time) !== start)) return await no(409, 'Бронювання перенесли на інший час.', { stale: true });
      if (now.min < start + (body.auto ? 10 : 0)) return await no(409, 'Час бронювання ще не настав.', { stale: true });
      if (Number(b.deposit) > 0 && !body.force) return await no(409, 'За цю бронь внесено завдаток — скасуйте її вручну.', { deposit: Number(b.deposit) });
      await db.query('DELETE FROM bookings WHERE id = $1', [id]);
      await db.query('COMMIT');
    } catch (e) {
      try { await db.query('ROLLBACK'); } catch (_) { /* вже відкочено */ }
      throw e;
    } finally {
      db.release();
    }
    await addNoshow(b);
    await refundBookingBonus(b);
    const when = `${fmtDate(b.booking_date).slice(0, 5)} о ${String(b.booking_time).slice(0, 5)}`;
    const text = `Ви не прийшли на гру ${when}, тому ваше бронювання #${id} скасовано.`;
    const [told, pushed] = await Promise.all([
      tellClient(b.client_chat_id, `😔 LEVEL VR CLUB: ${text}\nХочете зіграти іншим разом? Забронюйте новий час: https://level-vr-club.vn.ua`),
      Promise.resolve(pushBooking(b, `😔 ${text}`)).catch(() => 0)
    ]);
    const clientNotified = !!told || Number(pushed) > 0;
    tellGroup(`🚫 #${id} (${b.name}, ${b.phone}, ${when}) — не прийшов, бронь скасовано ${body.auto ? 'автоматично' : `— ${admin || 'адмін'}`}` +
      (Number(b.deposit) > 0 ? `\n💵 Завдаток ${b.deposit} грн лишився в касі` : '') +
      (clientNotified ? '' : '\nℹ️ Клієнт не підключений до бота, повідомлення не дійшло.'));
    res.json({ success: true, clientNotified });
  } catch (e) {
    console.error('club/booking/noshow:', e.message);
    if (!res.headersSent) res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});

// Завдаток до будь-якого бронювання (додається до вже внесеного)
app.post('/api/club/booking/deposit', async (req, res) => {
  try {
    if (!clubKeyOk(req, res)) return;
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const id = Number(b.id), add = Math.floor(Number(b.amount) || 0);
    if (id < 0) return res.status(409).json({ success: false, message: 'Це турнір або подія клубу, завдатку тут немає.' });
    if (!Number.isInteger(id) || id <= 0 || !(add > 0 && add <= 50000)) return res.status(400).json({ success: false, message: 'Некоректні дані.' });
    const r = await pool.query('UPDATE bookings SET deposit = COALESCE(deposit, 0) + $2 WHERE id = $1 RETURNING id, name, deposit, total_price, booking_date, booking_time', [id, add]);
    if (!r.rows[0]) return res.status(404).json({ success: false, message: 'Бронювання не знайдено.' });
    const x = r.rows[0], admin = String(b.admin || '').slice(0, 40);
    bot.sendMessage(ADMIN_CHAT_ID, `💵 Завдаток ${add} грн до броні #${x.id} (${x.name}, ${fmtDate(x.booking_date)} о ${String(x.booking_time).slice(0, 5)})${admin ? ' — ' + admin : ''}. Усього внесено: ${x.deposit} грн.`).catch(() => {});
    res.json({ success: true, deposit: Number(x.deposit) || 0 });
  } catch (e) {
    console.error('club/booking/deposit:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});

// Оплата в клубі: списати бали (spend) і нарахувати за сплачене грошима (paid).
// ref — унікальний номер сеансу в програмі, щоб повтор запиту не нарахував двічі.
// game — сума за гру (від неї рахується ліміт оплати балами), earn:false — не нараховувати (гра вже з сайту).
app.post('/api/club/bonus', async (req, res) => {
  try {
    if (!clubKeyOk(req, res)) return;
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const ref = String(b.ref || '').replace(/[^\w-]/g, '').slice(0, 40);
    const paid = Math.max(0, Math.floor(Number(b.paid) || 0));
    const game = Math.max(0, Math.floor(Number(b.game) || 0));
    // Оплата балами вимкнена (старі версії програми ще можуть надіслати spend — ігноруємо)
    const vIds = [...new Set((Array.isArray(b.vouchers) && b.vouchers.length ? b.vouchers : [b.voucher]).map(Number).filter((x) => Number.isInteger(x) && x > 0))].slice(0, 10);
    const note = String(b.note ?? '').replace(/[\u0000-\u001F\u007F]/g, ' ').trim().slice(0, 120);
    const siteId = Number.isInteger(Number(b.siteId)) && Number(b.siteId) > 0 ? Number(b.siteId) : 0;
    if (ref.length < 4) return res.status(400).json({ success: false, message: 'Немає номера сеансу.' });

    const db = await pool.connect();
    let u; let balance; let spent = 0; let got = 0; let repeated = false; let voucherUsed = null; const notes = [];
    try {
      await db.query('BEGIN');
      u = await clubFindUser(db, b.phone);
      if (!u) { await db.query('ROLLBACK'); return res.json({ success: true, found: false }); }
      u = (await db.query('SELECT * FROM users WHERE id = $1 FOR UPDATE', [u.id])).rows[0] || u;
      const tag = `[club:${ref}]`;
      const done = await db.query(`SELECT 1 FROM bonus_tx WHERE user_id = $1 AND note LIKE $2 LIMIT 1`, [u.id, '%' + tag]);
      if (done.rows.length) {
        repeated = true;
      } else {
        const bal = await bonusBalance(db, u.id);
        void bal;
        if (vIds.length) {
          const v = await db.query(`UPDATE bonus_vouchers SET used_at = NOW(), used_ref = $3, used_note = $4
              WHERE id = ANY($1::int[]) AND user_id = $2 AND used_at IS NULL AND NOT refunded AND expires_at > NOW() RETURNING *`, [vIds, u.id, ref, note || null]);
          // годину вже списали деінде: нічого не записуємо, програма попросить оновити дані клієнта
          if (v.rows.length !== vIds.length || (vIds.length > 1 && v.rows.some((x) => x.kind !== 'prize'))) {
            await db.query('ROLLBACK');
            return res.json({ success: true, found: true, name: u.name || '', spent: 0, got: 0, balance: await bonusBalance(pool, u.id), repeated: false, voucherUsed: null });
          }
          voucherUsed = voucherOut(v.rows[0]);
          if (v.rows[0].kind === 'prize') voucherUsed = { ...voucherUsed, hours: v.rows.length, minutes: 60 * v.rows.length, label: `${hoursWord(v.rows.length)} PS5 · нагорода` };
          // нульовий запис в історії, щоб клієнт бачив, коли використав годину (і щоб повтор запиту не списав удруге)
          await addBonusTx(db, u.id, 0, 'voucher', null, `Використано: ${voucherUsed.label}${note ? ' · ' + note : ''} ${tag}`);
        }
        // Гра з бронювання на сайті: клієнт прийшов і заплатив — нараховуємо одразу тут (за фактично сплачене),
        // а бронювання позначаємо підтвердженим і вже нарахованим, щоб сайт не нарахував удруге.
        let earnHere = b.earn !== false;
        if (!earnHere && siteId) {
          const bk = await db.query(
            `UPDATE bookings SET confirmed = TRUE, user_id = COALESCE(user_id, $2),
                bonus_state = CASE WHEN cart_details::text ~* '"День народження' THEN 'birthday' ELSE 'done' END
              WHERE id = $1 AND COALESCE(bonus_state, '') IN ('new', 'guest', 'skipped') AND (user_id IS NULL OR user_id = $2)
              RETURNING bonus_state`, [siteId, u.id]);
          earnHere = !!bk.rows[0] && bk.rows[0].bonus_state === 'done';
          if (!bk.rows[0]) {
            // друге місце тієї самої броні: перше вже нарахували тут, у клубі, — за це платять окремо, тож і бали окремо
            const again = await db.query(`SELECT 1 FROM bookings k JOIN bonus_tx t ON t.booking_id = k.id AND t.user_id = $2 AND t.kind = 'earn' AND t.note LIKE '%[club:%' AND t.created_at >= k.created_at
              WHERE k.id = $1 AND k.bonus_state = 'done' LIMIT 1`, [siteId, u.id]);
            earnHere = again.rows.length > 0;
          }
        }
        if (earnHere) {
          const earn = Math.floor(paid * BONUS.percent / 100);
          if (earn > 0) { await addBonusTx(db, u.id, earn, 'earn', siteId || null, `Гра в клубі${note ? ' · ' + note : ''} (${paid} грн) ${tag}`); got += earn; }
          const welcomed = await db.query(`SELECT 1 FROM bonus_tx WHERE user_id = $1 AND kind = 'welcome' LIMIT 1`, [u.id]);
          if (!welcomed.rows.length && BONUS.welcome > 0 && paid > 0) {
            await addBonusTx(db, u.id, BONUS.welcome, 'welcome', null, `Вітальні — за першу гру в клубі ${tag}`);
            got += BONUS.welcome;
          }
          if (paid > 0) got += await creditReferral(db, u, b.phone, siteId, notes, tag);
        }
      }
      await db.query('COMMIT');
      balance = await bonusBalance(pool, u.id);
    } catch (e) {
      try { await db.query('ROLLBACK'); } catch (_) { /* вже відкочено */ }
      throw e;
    } finally {
      db.release();
    }
    for (const [user, text] of notes) tellUser(user, text).catch((e) => console.error('ref notify:', e.message));
    if (!repeated && b.paid > 0) scheduleReview(u, note).catch((e) => console.error('review schedule:', e.message));
    if (!repeated && (got > 0 || voucherUsed)) {
      tellUser(u, `🎮 LEVEL VR CLUB: ${voucherUsed ? `використано «${voucherUsed.label}»` : ''}${voucherUsed && got ? ', ' : ''}${got ? `нараховано +${got} балів` : ''}. На рахунку: ${balance} балів.`);
    }
    res.json({ success: true, found: true, name: u.name || '', spent, got, balance, repeated, voucherUsed });
  } catch (e) {
    console.error('club/bonus:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});

/* ================= АДМІН-ПАНЕЛЬ: ШАХІВНИЦЯ, ЦІНИ, АКЦІЇ, СТАТИСТИКА, СЕРТИФІКАТИ, НОВИНИ ================= */
// Обгортка: вхід адміна, перевірка джерела і спільна обробка помилок
const adminRoute = (method, url, fn) => app[method](url, async (req, res) => {
  try {
    if (method === 'post' && !authOrigin(req, res)) return;
    const account = await requireSiteAdmin(req, res);
    if (!account) return;
    await fn(req, res, account, req.body && typeof req.body === 'object' ? req.body : {});
  } catch (e) {
    console.error(url + ':', e.message);
    if (!res.headersSent) res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});
const cleanText = (v, n) => String(v ?? '').replace(/[\u0000-\u001F\u007F]/g, ' ').trim().slice(0, n);
const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d + 'T00:00:00Z')) && new Date(d + 'T00:00:00Z').toISOString().slice(0, 10) === d;

// Шахівниця дня: місця × час. Номер приставки умовний — у броні його немає, розкладаємо по вільних рядах
const LANES = [['ps5', 'PS5 №1'], ['ps5', 'PS5 №2'], ['ps5', 'PS5 №3 / PS VR2'], ['oculus', 'Oculus №1'], ['oculus', 'Oculus №2'], ['vip', 'VIP кімната']];
adminRoute('get', '/api/admin/day', async (req, res) => {
  const date = isDate(String(req.query.date || '')) ? String(req.query.date) : kyivToday().date;
  const list = (await pool.query(`SELECT b.*, u.username, u.telegram_id, u.google_sub, ${NS_SQL()} FROM bookings b LEFT JOIN users u ON u.id = b.user_id
     WHERE b.booking_date = $1 AND NOT COALESCE(b.is_test, FALSE) ORDER BY b.booking_time, b.id`, [date])).rows;
  const holds = await eventHolds(pool, date);
  const src = [...list.filter((b) => b.bonus_state !== 'noshow').map((b) => ({ row: b, type: 'booking', id: b.id, name: b.name || 'Без імені', confirmed: !!b.confirmed })),
    ...holds.map((h) => ({ row: h, type: 'event', id: h.id, name: h.title, confirmed: true })),
    ...clubLiveRows(date).map((l) => ({ row: l, type: 'live', id: 0, name: 'Грають зараз', confirmed: true }))];
  const parts = [];
  for (const x of src) {
    parts.push(...seatParts(dayIntervals([x.row]), { type: x.type, id: x.id, name: x.name, confirmed: x.confirmed }));
  }
  // Якщо всіх розсадити не вдається (записали понад місця), ставимо спершу тих, у кого місце задане
  const plan = seat(parts);
  if (plan) parts.forEach((p, i) => { p.fixed = plan[i]; });
  const order = { vr2: 0, oculus: 1, vip: 1, ps5: 2, vrAny: 3 }, busy = LANES.map(() => []), blocks = [], extra = [];
  parts.sort((a, b) => order[a.kind] - order[b.kind] || !!b.pin - !!a.pin || a.start - b.start);
  for (const p of parts) {
    const can = plan ? [p.fixed] : seatLanes(p);
    const lane = can.find((l) => busy[l].every((q) => q.end <= p.start || q.start >= p.end));
    if (lane === undefined) { extra.push(p); continue; }
    busy[lane].push(p);
    blocks.push({ ...p, lane });
  }
  res.json({ success: true, date, today: kyivToday().date, now: kyivToday().min, open: OPEN_MIN, close: CLOSE_MIN, lanes: LANES.map(([kind, name]) => ({ kind, name })), blocks, extra,
    bookings: list.map(adminBooking), power: powerWindows(date).map(([a, b]) => [hhmm(a), b >= 1440 ? '24:00' : hhmm(b)]) });
});

// Зняти позначки «не приходив»: клієнт насправді був або пояснив
adminRoute('post', '/api/admin/noshow/clear', async (req, res, account, b) => {
  const tail = String(b.tail || '');
  if (!/^\d{9}$/.test(tail)) return res.status(400).json({ success: false, message: 'Некоректний клієнт.' });
  await pool.query('DELETE FROM noshows WHERE tail = $1', [tail]);
  res.json({ success: true });
});

// Заблоковані номери: фальшиві броні. Клієнт не може записатися онлайн, адмін записати його може
const blockList = async () => (await pool.query('SELECT tail, phone, name, author, created_at AS at FROM phone_blocks ORDER BY created_at DESC LIMIT 300')).rows;
adminRoute('get', '/api/admin/blocks', async (req, res) => { res.set('Cache-Control', 'no-store'); res.json({ success: true, blocks: await blockList() }); });
adminRoute('post', '/api/admin/block', async (req, res, account, b) => {
  const phone = cleanText(b.phone, 25), tail = phoneTail(phone);
  if (!/^\d{9}$/.test(tail)) return res.status(400).json({ success: false, message: 'Некоректний номер телефону.' });
  if (b.on === false) await pool.query('DELETE FROM phone_blocks WHERE tail = $1', [tail]);
  else {
    const own = (await pool.query(`SELECT * FROM users WHERE ${PHONE_TAIL_SQL} = $1`, [tail])).rows;
    if (own.some((u) => isSiteAdmin(u))) return res.status(400).json({ success: false, message: 'Це номер адміністратора.' });
    await pool.query('INSERT INTO phone_blocks (tail, phone, name, author) VALUES ($1, $2, $3, $4) ON CONFLICT (tail) DO NOTHING', [tail, phone, cleanText(b.name, 60), adminWho(account)]);
    await pool.query('DELETE FROM waitlist WHERE user_id = ANY($1::int[])', [own.map((u) => u.id)]);
  }
  res.json({ success: true, blocks: await blockList() });
});

// «Зіграли»: адмін підтверджує гру, і бали приходять одразу. id — гра за бронею, phone — гра без броні
async function gamePlayed(res, who, b) {
  const id = Number(b.id) || 0, paidIn = Number(b.paid);
  if (!Number.isInteger(id) || id < 0) return res.status(400).json({ success: false, message: 'Некоректне бронювання.' });
  if (!Number.isInteger(paidIn) || paidIn < 1 || paidIn > 50000) return res.status(400).json({ success: false, message: 'Вкажіть, скільки гривень заплатили.' });
  const now = kyivToday(), notes = [], db = await pool.connect();
  let u, bk = null, got = 0;
  try {
    await db.query('BEGIN');
    const no = async (code, message, extra) => { await db.query('ROLLBACK'); res.status(code).json({ success: false, message, ...extra }); };
    if (id) {
      bk = (await db.query('SELECT * FROM bookings WHERE id = $1 FOR UPDATE', [id])).rows[0];
      if (!bk || bk.is_test) return await no(404, 'Бронювання вже немає.');
      if (isBirthdayCart(bk.cart_details)) return await no(400, 'За день народження бали не нараховуються.');
      if (bk.booking_date > now.date || (bk.booking_date === now.date && toMin(bk.booking_time) > now.min)) return await no(400, 'Гра ще не почалася.');
      if (bk.booking_date < shiftDate(now.date, -30)) return await no(400, 'Цій грі понад 30 днів. Бали можна додати вручну в картці клієнта.');
      if (!['new', 'guest', 'skipped', 'noshow'].includes(bk.bonus_state || '')) return await no(409, 'За цю гру бали вже нараховано.', { done: true });
    } else if (phoneTail(b.phone).length !== 9) return await no(400, 'Вкажіть номер телефону повністю.');
    u = bk && bk.user_id ? { id: bk.user_id } : await clubFindUser(db, bk ? bk.phone : b.phone);
    u = u && (await db.query('SELECT * FROM users WHERE id = $1 FOR UPDATE', [u.id])).rows[0];
    if (!u) return await no(409, 'Клієнта з цим номером на сайті немає. Нехай увійде на сайт або в застосунок і вкаже цей телефон, тоді натисніть ще раз.', { code: 'NO_ACCOUNT' });
    // Програма клубу або інший адмін могли щойно нарахувати за цю ж гру
    const recent = (await db.query(`SELECT amount, created_at FROM bonus_tx WHERE user_id = $1 AND kind = 'earn' AND amount > 0 AND created_at > NOW() - INTERVAL '3 hours' ORDER BY id DESC LIMIT 1`, [u.id])).rows[0];
    if (recent && b.agree !== true) return await no(409, `${u.name || 'Клієнт'}: за останні 3 години вже нараховано ${recent.amount} балів за гру. Нарахувати ще?`, { code: 'RECENT' });
    if (bk) {
      await db.query(`UPDATE bookings SET bonus_state = 'done', confirmed = TRUE, user_id = $2 WHERE id = $1`, [id, u.id]);
      await db.query('DELETE FROM noshows WHERE booking_id = $1 AND game_date = $2 AND tail = $3', [id, bk.booking_date, phoneTail(bk.phone)]);
    }
    const what = bk ? `Гра ${fmtDate(bk.booking_date).slice(0, 5)} · ${parseCart(bk.cart_details).map((i) => `${devName(i)}, ${i.duration} год`).join(' + ')}` : `Гра в клубі ${fmtDate(now.date).slice(0, 5)}`;
    got = await creditGame(db, u, { paid: paidIn, id: bk ? id : null, phone: bk ? bk.phone : u.phone, note: `${what} (${paidIn} грн)`, notes });
    await db.query('COMMIT');
  } catch (e) { await db.query('ROLLBACK').catch(() => {}); throw e; } finally { db.release(); }
  const balance = await bonusBalance(pool, u.id);
  res.json({ success: true, got, balance, name: u.name || '' });
  tellGroup(`🎮 ${bk ? `#${id} ` : ''}${u.name || 'Клієнт'} — зіграли, ${paidIn} грн, +${got} балів. Підтвердив ${who}`);
  if (got > 0) notes.push([u, `🎁 +${got} балів за гру в LEVEL VR CLUB. На рахунку: ${balance} балів.`]);
  for (const [user, text] of notes) await tellUser(user, text);
}
adminRoute('post', '/api/admin/game/played', (req, res, account, b) => gamePlayed(res, adminWho(account), b));
// Те саме з програми клубу
app.post('/api/club/game/played', async (req, res) => {
  try {
    if (!clubKeyOk(req, res)) return;
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    await gamePlayed(res, `${cleanText(b.admin, 40) || 'адмін'} (програма клубу)`, b);
  } catch (e) {
    console.error('club/game/played:', e.message);
    if (!res.headersSent) res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});

/* --- ціни й акції --- */
adminRoute('get', '/api/admin/prices', async (req, res) => { res.json({ success: true, prices: CLUB_PRICES, promos: PROMOS, today: kyivToday().date }); });
adminRoute('post', '/api/admin/prices', async (req, res, account, b) => {
  const n = (v) => { const x = Number(v); return Number.isInteger(x) && x >= 10 && x <= 5000 ? x : null; };
  const p = { ps5: { one: n(b.ps5_1), two: n(b.ps5_2) }, vip: n(b.vip), psvr2: n(b.psvr2), oculus: n(b.oculus), vr: n(b.vr) };
  if ([p.ps5.one, p.ps5.two, p.vip, p.psvr2, p.oculus, p.vr].some((x) => x === null)) return res.status(400).json({ success: false, message: 'Кожна ціна — ціле число від 10 до 5000 грн.' });
  const old = CLUB_PRICES;
  await saveSetting('prices', p);
  CLUB_PRICES = p;
  const L = [['PS5, 1 гравець', (x) => x.ps5.one], ['PS5, 2 гравці', (x) => x.ps5.two], ['VIP', (x) => x.vip], ['PS VR2', (x) => x.psvr2], ['Oculus', (x) => x.oculus], ['VR на день народження', (x) => x.vr]];
  const diff = L.filter(([, f]) => !old || f(old) !== f(p)).map(([t, f]) => `${t}: ${old ? f(old) + ' → ' : ''}${f(p)} грн`);
  if (diff.length) tellGroup(`💰 ${adminWho(account)} змінив(ла) ціни на сайті:\n${diff.join('\n')}\n\nУ програмі клубу тарифи міняються окремо.`);
  res.json({ success: true, prices: CLUB_PRICES });
});
adminRoute('post', '/api/admin/promo/save', async (req, res, account, b) => {
  const bad = (m) => res.status(400).json({ success: false, message: m });
  const percent = Number(b.percent), days = [...new Set((Array.isArray(b.days) ? b.days : []).map(Number))].filter((d) => d >= 1 && d <= 7 && Number.isInteger(d)).sort();
  const from = String(b.from || ''), to = String(b.to || ''), until = String(b.until || ''), tm = /^([01]\d|2[0-3]):[0-5]\d$/;
  if (!Number.isInteger(percent) || percent < 1 || percent > 90) return bad('Знижка — від 1 до 90 відсотків.');
  if (!days.length) return bad('Оберіть хоча б один день.');
  if (!tm.test(from) || !tm.test(to) || toMin(to) <= toMin(from)) return bad('Час закінчення має бути пізніше за початок.');
  if (until && (!isDate(until) || until < kyivToday().date)) return bad('Дата закінчення вже минула.');
  const p = { id: Number(b.id) || Date.now(), name: cleanText(b.name, 40) || 'Тихі години', percent, days, from, to, until, what: ['all', 'ps5', 'vr', 'vip'].includes(b.what) ? b.what : 'all', on: b.on !== false };
  const list = PROMOS.some((x) => x.id === p.id) ? PROMOS.map((x) => (x.id === p.id ? p : x)) : [...PROMOS, p];
  if (list.length > 10) return bad('Не більше 10 акцій. Видаліть старі.');
  await saveSetting('promos', list);
  PROMOS = list;
  if (p.on) tellGroup(`🏷 ${adminWho(account)}: акція «${p.name}» −${p.percent}%, ${p.from}–${p.to}. Діє на сайті; у касі клубу знижку роблять вручну.`);
  res.json({ success: true, promos: PROMOS });
});
adminRoute('post', '/api/admin/promo/delete', async (req, res, account, b) => {
  const list = PROMOS.filter((x) => x.id !== Number(b.id));
  await saveSetting('promos', list);
  PROMOS = list;
  res.json({ success: true, promos: PROMOS });
});

/* --- статистика: лише бронювання, скасованих у базі немає --- */
/* --- дні, коли клуб не працює --- */
const closedList = () => ({ success: true, today: kyivToday().date, closed: CLOSED.filter((c) => c.to >= kyivToday().date).sort((a, b) => (a.from < b.from ? -1 : 1)).map(closedOut) });
// Хто вже записаний на ці дні: броні й турніри
async function bookedOn(from, to, open, close) {
  const b = await pool.query(`SELECT id, name, phone, booking_date AS date, booking_time AS time, cart_details FROM bookings WHERE booking_date BETWEEN $1 AND $2 AND NOT COALESCE(is_test, FALSE) ORDER BY booking_date, booking_time, id`, [from, to]);
  const e = await pool.query('SELECT title AS name, ev_date AS date, ev_time AS time, end_time FROM events WHERE ev_date BETWEEN $1 AND $2 ORDER BY ev_date, ev_time', [from, to]);
  const now = kyivToday();
  const end = (x) => (x.event ? toMin(x.end_time) || toMin(x.time) + 60 : toMin(x.time) + 60 * Math.max(1, ...parseCart(x.cart_details).map((i) => Number(i.duration) || 1)));
  return [...b.rows, ...e.rows.map((x) => ({ ...x, event: true, phone: '' }))]
    .filter((x) => (x.date > now.date || (x.date === now.date && toMin(x.time) > now.min)) && (!open || toMin(x.time) < toMin(open) || end(x) > toMin(close)))
    .map((x) => ({ id: x.id, name: x.name, phone: x.phone, date: x.date, time: x.time, event: !!x.event }));
}
adminRoute('get', '/api/admin/closed', async (req, res) => { res.json(closedList()); });
adminRoute('post', '/api/admin/closed/save', async (req, res, account, b) => {
  const bad = (m) => res.status(400).json({ success: false, message: m });
  const from = String(b.from || ''), to = String(b.to || '') || from, today = kyivToday().date, id = Number(b.id) || 0, open = String(b.open || ''), close = String(b.close || '');
  if (!isDate(from)) return bad('Вкажіть, з якого числа.');
  if ((open || close) && !(/^\d{2}:[03]0$/.test(open) && /^\d{2}:[03]0$/.test(close) && toMin(open) >= OPEN_MIN && toMin(close) <= CLOSE_MIN && toMin(close) - toMin(open) >= 60)) return bad('Години мають бути в межах 10:00–22:00, щонайменше одна година.');
  if (!isDate(to) || to < from) return bad('Дата «до» має бути не раніше за дату «з».');
  if (to < today) return bad('Ці дні вже минули.');
  if (to > shiftDate(from, 365)) return bad('Не більше ніж на рік.');
  if (id && !CLOSED.some((c) => c.id === id)) return bad('Цей запис уже видалили. Оновіть сторінку.');
  const rest = CLOSED.filter((c) => c.id !== id && c.to >= today), cross = rest.find((c) => c.from <= to && from <= c.to);
  if (cross) return bad(`На ці дні вже є запис. ${closedText(cross, true)}`);
  if (rest.length >= 20) return bad('Забагато записів. Видаліть зайві.');
  const busy = await bookedOn(from, to, open, close);
  if (busy.length && b.agree !== true) {
    return res.status(409).json({ success: false, code: 'BOOKED', message: `${open ? 'Поза цими годинами' : 'На ці дні'} вже є записи. Вони залишаться, поки ви їх не перенесете або не скасуєте.`, bookings: busy.slice(0, 50), count: busy.length });
  }
  const c = { id: id || Date.now(), from, to, note: cleanText(b.note, 80), ...(open ? { open, close } : {}) }, list = [...rest, c];
  await saveSetting('closed', list);
  CLOSED = list;
  tellGroup(`📅 ${closedText(c, true)} ${open ? 'Поза цими годинами забронювати не можна' : 'Бронювання на ці дні закрито'}. Вказав ${adminWho(account)}${busy.length ? `. Уже є записів: ${busy.length}, їх треба перенести або скасувати` : ''}`);
  res.json(closedList());
});
adminRoute('post', '/api/admin/closed/delete', async (req, res, account, b) => {
  const c = CLOSED.find((x) => x.id === Number(b.id));
  if (c) {
    const list = CLOSED.filter((x) => x !== c);
    await saveSetting('closed', list);
    CLOSED = list;
    tellGroup(`📅 Знову працюємо як звичайно: ${c.from === c.to ? dayWords(c.from) : `${dayWords(c.from)} – ${dayWords(c.to)}`}. Прибрав ${adminWho(account)}`);
  }
  res.json(closedList());
});

adminRoute('get', '/api/admin/stats', async (req, res) => {
  const today = kyivToday().date, month = today.slice(0, 7), months = [month];
  while (months.length < 6) months.unshift(shiftDate(months[0] + '-01', -1).slice(0, 7));
  const prev = months[4], from90 = shiftDate(today, -89), dayNo = today.slice(8);
  const [bk, first, ns] = await Promise.all([
    pool.query(`SELECT booking_date AS date, booking_time AS time, total_price AS total, cart_details AS cart, ${PHONE_TAIL_SQL} AS tail FROM bookings
       WHERE booking_date >= $1 AND booking_date <= $2 AND NOT COALESCE(is_test, FALSE) AND COALESCE(bonus_state, '') <> 'noshow'`, [months[0] + '-01' < from90 ? months[0] + '-01' : from90, today]),
    pool.query(`SELECT LEFT(d, 7) AS m, RIGHT(d, 2) AS day, COUNT(*)::int AS n FROM (SELECT MIN(booking_date) AS d FROM bookings WHERE NOT COALESCE(is_test, FALSE) AND COALESCE(bonus_state, '') <> 'noshow' AND LENGTH(${PHONE_TAIL_SQL}) = 9 GROUP BY ${PHONE_TAIL_SQL}) x WHERE d >= $1 AND d <= $2 GROUP BY 1, 2`, [prev + '-01', today]),
    pool.query(`SELECT COUNT(*)::int AS n FROM noshows WHERE created_at > NOW() - INTERVAL '90 days'`)
  ]);
  const sum = (m, lastDay) => {
    const L = bk.rows.filter((b) => b.date.startsWith(m) && b.date.slice(8) <= lastDay);
    const money = L.reduce((a, b) => a + (Number(b.total) || 0), 0);
    return { n: L.length, money: Math.round(money), avg: L.length ? Math.round(money / L.length) : 0, clients: new Set(L.map((b) => b.tail).filter((t) => t.length === 9)).size,
      fresh: first.rows.filter((f) => f.m === m && f.day <= lastDay).reduce((a, f) => a + f.n, 0) };
  };
  // Скільки місць було зайнято: день тижня × година
  const heat = Array.from({ length: 7 }, () => Array(12).fill(0)), hours = { ps5: 0, vr: 0, vip: 0, bday: 0 };
  for (const b of bk.rows) {
    if (b.date < from90) continue;
    const [y, m, d] = b.date.split('-').map(Number), wd = (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7, st = toMin(b.time), cart = parseCart(b.cart);
    if (st === null) continue;
    for (const i of itemIntervals(st, cart)) {
      const n = i.ps5 + i.oculus + i.vr2 + i.vrAny + i.vip;
      for (let h = 0; h < 12; h++) { const a = 600 + h * 60, o = Math.min(i.end, a + 60) - Math.max(i.start, a); if (o > 0) heat[wd][h] += n * o / 60; }
    }
    for (const i of cart) { const u = classifyItem(i), dur = i.duration || 1; const n = u.ps5 + u.oculus + u.vr2 + u.vrAny + u.vip; hours[/^День народження/i.test(i.device) ? 'bday' : u.vip ? 'vip' : u.ps5 ? 'ps5' : 'vr'] += n * dur; }
  }
  res.json({ success: true, today, month, prev, cur: sum(month, dayNo), prevSame: sum(prev, dayNo), prevFull: sum(prev, '31'),
    months: months.map((m) => ({ m, n: sum(m, '31').n, money: sum(m, '31').money })), heat: heat.map((r) => r.map((x) => Math.round(x * 10) / 10)), hours, noshows: ns.rows[0].n, count90: bk.rows.filter((b) => b.date >= from90).length });
});

/* --- відвідувачі сайту --- */
const VISIT_PAGES = new Set(['index', 'games', 'birthday', 'account', 'app', 'privacy', 'delete-account']), VISIT_DAYS = 400;
const VISIT_BOT = /bot|crawl|spider|slurp|headless|lighthouse|preview|facebookexternalhit|python|curl|monitor/i;
const visitNow = new Map(); // відкрита сторінка -> коли востаннє озивалась; лише в пам'яті
const visitLimit = createLimiter({ windowMs: 10 * 60 * 1000, max: 400, message: TOO_MANY });
function visitSource(from, mark, ua) {
  const s = `${mark} ${from}`.toLowerCase(), hit = [['instagram', /instagram|\big\b/], ['facebook', /facebook|\bfb\b|fb\.|messenger/], ['tiktok', /tiktok/], ['telegram', /telegram|\bt\.me\b/], ['youtube', /youtu/], ['viber', /viber/], ['google', /google/]].find(([, re]) => re.test(s));
  if (hit) return hit[0];
  // Вбудовані браузери соцмереж часто не кажуть, звідки прийшла людина
  if (/Instagram/i.test(ua)) return 'instagram';
  if (/FBAN|FBAV|FB_IAB/i.test(ua)) return 'facebook';
  if (/musical_ly|BytedanceWebview|TikTok/i.test(ua)) return 'tiktok';
  return s.trim() ? 'other' : 'direct';
}
const visitsOnline = () => { const old = Date.now() - 100 * 1000; for (const [k, t] of visitNow) if (t < old) visitNow.delete(k); return visitNow.size; };
app.post('/api/visit', visitLimit, async (req, res) => {
  try {
    if (!authOrigin(req, res)) return;
    res.set('Cache-Control', 'no-store');
    const b = req.body && typeof req.body === 'object' ? req.body : {}, ua = String(req.headers['user-agent'] || '');
    if (!ua || VISIT_BOT.test(ua) || !VISIT_PAGES.has(b.page) || !/^[0-9a-f]{24}$/.test(String(b.id || ''))) return res.json({ success: false });
    const account = await accountFromRequest(req);
    if (account && isSiteAdmin(account.user)) return res.json({ success: true, skip: true });
    if (visitNow.size < 5000 || visitNow.has(b.id)) visitNow.set(b.id, Date.now());
    if (!b.ping || b.first === true) {
      const t = kyivToday(), first = b.first === true;
      await pool.query(`INSERT INTO site_visits (day, hour, page, src, phone, views, people) VALUES ($1, $2, $3, $4, $5, $6, $7)
        ON CONFLICT (day, hour, page, src, phone) DO UPDATE SET views = site_visits.views + EXCLUDED.views, people = site_visits.people + EXCLUDED.people`,
      [t.date, Math.floor(t.min / 60), b.page, first ? visitSource(String(b.from || '').slice(0, 120), String(b.mark || '').slice(0, 40), ua) : '', /Mobi|Android|iPhone|iPad/i.test(ua), b.ping ? 0 : 1, first ? 1 : 0]);
    }
    res.json({ success: true });
  } catch (e) {
    console.error('visit:', e.message);
    if (!res.headersSent) res.status(500).json({ success: false });
  }
});
adminRoute('get', '/api/admin/visits', async (req, res) => {
  const today = kyivToday().date, from = shiftDate(today, -29);
  const [days, src, pages, phones, since] = await Promise.all([
    pool.query('SELECT day, SUM(people)::int AS n FROM site_visits WHERE day >= $1 GROUP BY day', [from]),
    pool.query('SELECT src AS k, SUM(people)::int AS n FROM site_visits WHERE day >= $1 AND people > 0 GROUP BY src ORDER BY n DESC, k', [from]),
    pool.query('SELECT page AS k, SUM(views)::int AS n FROM site_visits WHERE day >= $1 GROUP BY page HAVING SUM(views) > 0 ORDER BY n DESC, k', [from]),
    pool.query('SELECT COALESCE(SUM(people), 0)::int AS n, COALESCE(SUM(people) FILTER (WHERE phone), 0)::int AS p FROM site_visits WHERE day >= $1', [from]),
    pool.query('SELECT MIN(day) AS d FROM site_visits')
  ]);
  const by = new Map(days.rows.map((r) => [r.day, r.n])), start = since.rows[0].d || today;
  // null — тоді ще не рахували, це не те саме, що нуль людей
  const list = Array.from({ length: 30 }, (_, i) => { const d = shiftDate(today, i - 29); return { d, n: d < start ? null : by.get(d) || 0 }; });
  res.set('Cache-Control', 'no-store');
  res.json({ success: true, now: visitsOnline(), today: list[29].n || 0, days: list, sources: src.rows, pages: pages.rows, people30: phones.rows[0].n, phones30: phones.rows[0].p, since: start });
});
// Віджет на головному екрані телефону: без входу, тому лише загальна кількість людей
app.get('/api/visits/widget', async (req, res) => {
  try {
    const today = kyivToday().date, from = shiftDate(today, -29);
    const [days, since] = await Promise.all([
      pool.query('SELECT day, SUM(people)::int AS n FROM site_visits WHERE day >= $1 GROUP BY day', [from]),
      pool.query('SELECT MIN(day) AS d FROM site_visits')
    ]);
    const by = new Map(days.rows.map((r) => [r.day, r.n])), start = since.rows[0].d || today;
    res.set('Cache-Control', 'no-store');
    res.json({ now: visitsOnline(), since: start, days: Array.from({ length: 30 }, (_, i) => { const d = shiftDate(today, i - 29); return { d, n: d < start ? null : by.get(d) || 0 }; }) });
  } catch (e) {
    console.error('visits/widget:', e.message);
    res.status(500).json({ success: false });
  }
});
cron.schedule('37 4 * * *', () => {
  pool.query('DELETE FROM site_visits WHERE day < $1', [shiftDate(kyivToday().date, -VISIT_DAYS)]).catch((e) => console.error('visits clean:', e.message));
});

/* --- хто чекає на місце --- */
adminRoute('get', '/api/admin/waitlist', async (req, res) => {
  const [list, log] = await Promise.all([
    pool.query(`SELECT w.*, u.name, u.phone, u.username FROM waitlist w JOIN users u ON u.id = w.user_id WHERE w.wait_date >= $1 ORDER BY w.wait_date, w.wait_time, w.created_at LIMIT 200`, [kyivToday().date]),
    pool.query(`SELECT (EXTRACT(ISODOW FROM wait_date::date))::int AS wd, LEFT(wait_time, 2) AS h, COUNT(*)::int AS n FROM wait_log WHERE created_at > NOW() - INTERVAL '90 days' GROUP BY 1, 2 ORDER BY n DESC, wd, h LIMIT 6`)
  ]);
  res.json({ success: true, list: list.rows.map((w) => ({ ...waitOut(w), name: w.name || '', phone: w.phone || '', username: w.username || '' })), often: log.rows.map((x) => ({ day: x.wd, time: x.h + ':00', n: x.n })) });
});
adminRoute('get', '/api/admin/reviews', async (req, res) => { res.json(await reviewsData()); });

/* --- подарункові сертифікати --- */
const CERT_KINDS = { ps5_1: 'PS5, 1 гравець', ps5_2: 'PS5, 2 гравці', vr: 'VR-окуляри', vip: 'VIP кімната', sum: 'На суму' };
const certOut = (c) => ({ id: c.id, code: c.code, kind: c.kind, kindName: CERT_KINDS[c.kind] || c.kind, value: c.value, left: c.left_value, note: c.note || '', by: c.created_by || '', at: c.created_at, expiresAt: c.expires_at,
  state: c.voided ? 'void' : c.left_value <= 0 ? 'used' : new Date(c.expires_at) < new Date() ? 'expired' : 'ok', lastUse: c.last_use || null });
const CERT_SQL = `SELECT c.*, (SELECT json_build_object('value', u.value, 'by', u.by_name, 'at', u.used_at) FROM cert_uses u WHERE u.cert_id = c.id ORDER BY u.id DESC LIMIT 1) AS last_use FROM gift_certs c`;
const certText = (c, n) => (c.kind === 'sum' ? `${n} грн` : `${hoursWord(n)}, ${CERT_KINDS[c.kind]}`);
const certFail = (status, message) => Object.assign(new Error(message), { cert: status });
const certById = async (id) => certOut((await pool.query(`${CERT_SQL} WHERE c.id = $1`, [id])).rows[0]);
const certByCode = async (raw) => {
  const code = String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return code ? (await pool.query(`${CERT_SQL} WHERE REPLACE(c.code, '-', '') = $1`, [code])).rows.map(certOut) : [];
};
const certRef = (v) => (/^[\w-]{6,60}$/.test(String(v || '')) ? String(v) : null);
// ref — мітка продажу чи списання з програми клубу: повтор після обриву зв'язку не створить і не спише вдруге
async function certCreate(who, b, sold) {
  const kind = Object.hasOwn(CERT_KINDS, String(b.kind)) ? String(b.kind) : '', value = Number(b.value), months = Number(b.months), max = kind === 'sum' ? 20000 : 20, ref = certRef(b.ref);
  if (!kind || !Number.isInteger(value) || value < 1 || value > max) throw certFail(400, kind === 'sum' ? 'Сума — ціле число від 1 до 20000 грн.' : 'Годин — від 1 до 20.');
  if (![1, 3, 6, 12].includes(months)) throw certFail(400, 'Оберіть термін дії.');
  let c = null;
  for (let k = 0; k < 10 && !c; k++) {
    const old = ref && (await pool.query('SELECT id FROM gift_certs WHERE ref = $1', [ref])).rows[0];
    if (old) return certById(old.id);
    const raw = Array.from(crypto.randomBytes(8), (x) => REF_ALPHABET[x % REF_ALPHABET.length]).join('');
    c = (await pool.query(`INSERT INTO gift_certs (code, kind, value, left_value, note, created_by, expires_at, ref) VALUES ($1, $2, $3, $3, $4, $5, NOW() + make_interval(months => $6), $7) ON CONFLICT DO NOTHING RETURNING *`,
      [`${raw.slice(0, 4)}-${raw.slice(4)}`, kind, value, cleanText(b.note, 120) || null, who, months, ref])).rows[0];
  }
  if (!c) throw new Error('no free cert code');
  tellGroup(`🎁 ${who} ${sold ? 'продав(ла)' : 'створив(ла)'} сертифікат №${c.id}: ${certText(c, value)}${sold}`);
  return certById(c.id);
}
async function certUse(who, b, where) {
  const id = Number(b.id), n = Number(b.value), ref = certRef(b.ref);
  if (!Number.isInteger(id) || !Number.isInteger(n) || n < 1 || n > 20000) throw certFail(400, 'Вкажіть, скільки списати.');
  const db = await pool.connect();
  let c, again;
  try {
    await db.query('BEGIN');
    c = (await db.query('SELECT * FROM gift_certs WHERE id = $1 FOR UPDATE', [id])).rows[0];
    again = c && ref ? (await db.query('SELECT 1 FROM cert_uses WHERE ref = $1', [ref])).rows[0] : null;
    if (c && !again) {
      c = (await db.query('UPDATE gift_certs SET left_value = left_value - $2 WHERE id = $1 AND left_value >= $2 AND NOT voided AND expires_at > NOW() RETURNING *', [id, n])).rows[0];
      if (c) await db.query('INSERT INTO cert_uses (cert_id, value, by_name, ref) VALUES ($1, $2, $3, $4)', [id, n, who, ref]);
    }
    await db.query('COMMIT');
  } catch (e) { await db.query('ROLLBACK').catch(() => {}); throw e; } finally { db.release(); }
  if (!c) throw certFail(409, 'Не вдалося списати: на сертифікаті стільки не лишилося або він уже не діє.');
  if (!again) tellGroup(`🎁 Сертифікат №${c.id}: списано ${certText(c, n)}${c.left_value ? `, лишилось ${c.kind === 'sum' ? c.left_value + ' грн' : hoursWord(c.left_value)}` : ', використано повністю'}. ${who}${where}`);
  return certById(id);
}
// Повертаємо списання: останнє (id) або те, що зробила програма за один сеанс (ref)
async function certBack(who, field, v) {
  const u = (await pool.query(`WITH d AS (DELETE FROM cert_uses WHERE id = (SELECT MAX(id) FROM cert_uses WHERE ${field === 'ref' ? 'ref' : 'cert_id'} = $1) RETURNING cert_id, value)
     UPDATE gift_certs c SET left_value = left_value + d.value FROM d WHERE c.id = d.cert_id RETURNING c.*, d.value AS back`, [v])).rows[0];
  if (u) tellGroup(`↩️ Сертифікат №${u.id}: повернуто ${certText(u, u.back)}. ${who}`);
  return u || null;
}
const certTell = (c, who) => tellGroup(`🚫 Сертифікат №${c.id} (${certText(c, c.value)}) скасовано. ${who}`);
const certRoute = (fn) => async (req, res, account, b) => {
  try { await fn(req, res, account, b); } catch (e) {
    if (!e.cert) throw e;
    res.status(e.cert).json({ success: false, code: 'CERT', message: e.message });
  }
};
adminRoute('get', '/api/admin/certs', async (req, res) => {
  res.json({ success: true, certs: req.query.code ? await certByCode(req.query.code) : (await pool.query(`${CERT_SQL} ORDER BY c.id DESC LIMIT 100`)).rows.map(certOut) });
});
adminRoute('post', '/api/admin/cert/create', certRoute(async (req, res, account, b) => { res.json({ success: true, cert: await certCreate(adminWho(account), { ...b, ref: null }, '') }); }));
adminRoute('post', '/api/admin/cert/use', certRoute(async (req, res, account, b) => { res.json({ success: true, cert: await certUse(adminWho(account), { ...b, ref: null }, '') }); }));
// Помилково списали: повертаємо останнє списання
adminRoute('post', '/api/admin/cert/undo', async (req, res, account, b) => {
  const id = Number(b.id);
  if (!Number.isInteger(id)) return res.status(400).json({ success: false, message: 'Некоректний сертифікат.' });
  const u = await certBack(adminWho(account), 'id', id);
  if (!u) return res.status(409).json({ success: false, message: 'Списань ще не було.' });
  res.json({ success: true, cert: await certById(id) });
});
adminRoute('post', '/api/admin/cert/void', async (req, res, account, b) => {
  const c = (await pool.query('UPDATE gift_certs SET voided = TRUE WHERE id = $1 AND NOT voided RETURNING *', [Number(b.id) || 0])).rows[0];
  if (!c) return res.status(404).json({ success: false, message: 'Сертифікат не знайдено.' });
  certTell(c, adminWho(account));
  res.json({ success: true });
});

/* --- сертифікати у програмі клубу: продаж за касою і списання за гру --- */
const clubCert = (method, url, fn) => app[method](url, async (req, res) => {
  try {
    if (!clubKeyOk(req, res)) return;
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    await certRoute(fn)(req, res, `${cleanText(b.admin, 60) || 'Адмін'} (програма клубу)`, b);
  } catch (e) {
    console.error(url, e.message);
    if (!res.headersSent) res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});
clubCert('get', '/api/club/certs', async (req, res) => {
  res.json({ success: true, certs: req.query.code !== undefined ? await certByCode(req.query.code) : (await pool.query(`${CERT_SQL} ORDER BY c.id DESC LIMIT 30`)).rows.map(certOut) });
});
clubCert('post', '/api/club/cert/create', async (req, res, who, b) => {
  const price = Number(b.price);
  if (!(price >= 0 && price <= 100000) || !certRef(b.ref)) throw certFail(400, 'Вкажіть ціну.');
  res.json({ success: true, cert: await certCreate(who, b, ` за ${Math.round(price * 100) / 100} грн${b.pay === 'card' ? ', картка' : ', готівка'}`) });
});
clubCert('post', '/api/club/cert/use', async (req, res, who, b) => {
  if (!certRef(b.ref)) throw certFail(400, 'Немає номера сеансу.');
  const place = cleanText(b.note, 80);
  res.json({ success: true, cert: await certUse(who, b, place ? ` · ${place}` : '') });
});
// Оплату скасували або відповідь на списання не дійшла. Якщо повертати нічого — це теж успіх
clubCert('post', '/api/club/cert/undo', async (req, res, who, b) => {
  const ref = certRef(b.ref);
  if (!ref) throw certFail(400, 'Немає номера сеансу.');
  res.json({ success: true, back: !!(await certBack(who, 'ref', ref)) });
});
// Продаж скасовано чи гроші повернуто. fresh — лише якщо сертифікатом ще не користувались
clubCert('post', '/api/club/cert/void', async (req, res, who, b) => {
  const ref = certRef(b.ref);
  if (!ref) throw certFail(400, 'Немає номера продажу.');
  const c = (await pool.query(`UPDATE gift_certs SET voided = TRUE WHERE ref = $1 AND NOT voided AND ($2 = FALSE OR left_value = value) RETURNING *`, [ref, !!b.fresh])).rows[0];
  if (!c && b.fresh && (await pool.query('SELECT 1 FROM gift_certs WHERE ref = $1 AND NOT voided', [ref])).rows.length) throw certFail(409, 'Цим сертифікатом уже скористалися. Можна лише повернути гроші.');
  if (c) certTell(c, who);
  res.json({ success: true });
});

/* --- новини клієнтам: лише тим, хто сам погодився --- */
const newsBtn = { reply_markup: { inline_keyboard: [[{ text: 'Більше не надсилати', callback_data: 'news:off' }]] } };
const NEWS_SQL = `FROM users u WHERE u.news_ok AND (u.telegram_id IS NOT NULL OR EXISTS (SELECT 1 FROM push_subs p WHERE p.user_id = u.id))`;
adminRoute('get', '/api/admin/news', async (req, res) => {
  const [n, list] = await Promise.all([pool.query(`SELECT COUNT(*)::int AS n ${NEWS_SQL}`), pool.query('SELECT body, by_name, total, sent, done, created_at FROM broadcasts ORDER BY id DESC LIMIT 10')]);
  res.json({ success: true, audience: n.rows[0].n, list: list.rows.map((x) => ({ text: x.body, by: x.by_name || '', total: x.total, sent: x.sent, done: x.done, at: x.created_at })) });
});
adminRoute('post', '/api/admin/news', async (req, res, account, b) => {
  const text = String(b.text ?? '').replace(/[\u0000-\u0009\u000B-\u001F\u007F]/g, ' ').trim();
  if (text.length < 5 || text.length > 1500) return res.status(400).json({ success: false, message: 'Текст — від 5 до 1500 символів.' });
  if (b.test) {
    if (!account.user.telegram_id) return res.status(400).json({ success: false, message: 'Ваш акаунт не звʼязаний з Telegram, тож показати нікуди.' });
    try { await bot.sendMessage(account.user.telegram_id, text, newsBtn); } catch (e) { return res.status(502).json({ success: false, message: 'Telegram не прийняв повідомлення. Напишіть боту /start і спробуйте ще раз.' }); }
    return res.json({ success: true, test: true });
  }
  const h = kyivNow().getHours();
  if (h < 10 || h >= 21) return res.status(400).json({ success: false, message: 'Новини надсилаємо з 10:00 до 21:00, щоб нікого не будити.' });
  const people = (await pool.query(`SELECT u.id, u.telegram_id ${NEWS_SQL} ORDER BY u.id`)).rows;
  if (!people.length) return res.status(400).json({ success: false, message: 'Поки ніхто не погодився отримувати новини.' });
  const db = await pool.connect();
  let row;
  try { // двічі натиснута кнопка не надішле двічі
    await db.query('BEGIN');
    await db.query(`SELECT pg_advisory_xact_lock(hashtext('news'))`);
    row = (await db.query(`INSERT INTO broadcasts (body, by_name, total) SELECT $1, $2, $3 WHERE NOT EXISTS (SELECT 1 FROM broadcasts WHERE created_at > NOW() - INTERVAL '1 hour') RETURNING id`, [text, adminWho(account), people.length])).rows[0];
    await db.query('COMMIT');
  } catch (e) { await db.query('ROLLBACK').catch(() => {}); throw e; } finally { db.release(); }
  if (!row) return res.status(409).json({ success: false, message: 'Новину вже надсилали менше години тому.' });
  res.json({ success: true, total: people.length });
  let sent = 0;
  for (const u of people) {
    try {
      if (u.telegram_id) { await bot.sendMessage(u.telegram_id, text, newsBtn); sent++; }
      else if (await pushToUser(u.id, 'Level VR Club', text.slice(0, 300), '/app.html')) sent++;
    } catch (e) { /* клієнт заблокував бота */ }
    await new Promise((r) => setTimeout(r, 50)); // Telegram дозволяє ~30 повідомлень на секунду
  }
  await pool.query('UPDATE broadcasts SET sent = $2, done = TRUE WHERE id = $1', [row.id, sent]);
});

app.get('/api/admin/clients', async (req, res) => {
  try {
    if (!(await requireSiteAdmin(req, res))) return;
    const today = kyivToday().date;
    const r = await pool.query(
      `WITH c AS (
         SELECT ${PHONE_TAIL_SQL} AS tail,
                (array_agg(name ORDER BY created_at DESC))[1] AS name,
                (array_agg(phone ORDER BY created_at DESC))[1] AS phone,
                COUNT(*) FILTER (WHERE booking_date <= $1)::int AS visits,
                COUNT(*) FILTER (WHERE booking_date > $1)::int AS upcoming,
                COALESCE(SUM(total_price) FILTER (WHERE booking_date <= $1), 0)::float AS spent,
                MIN(booking_date) AS first_date,
                MAX(booking_date) FILTER (WHERE booking_date <= $1) AS last_date,
                MAX(user_id) AS user_id
           FROM bookings WHERE NOT COALESCE(is_test, FALSE) GROUP BY 1
       )
       SELECT c.*, u.username, u.telegram_id, u.google_sub, n.note,
              (SELECT COUNT(*) FROM noshows z WHERE z.tail = c.tail)::int AS ns,
              (SELECT COALESCE(SUM(amount), 0) FROM bonus_tx t WHERE t.user_id = c.user_id)::int AS bonus
         FROM c LEFT JOIN users u ON u.id = c.user_id
                LEFT JOIN client_notes n ON n.phone_tail = c.tail
        WHERE c.tail <> ''
        ORDER BY c.last_date DESC NULLS LAST, c.first_date DESC LIMIT 3000`, [today]);
    res.json({
      success: true, today, percent: BONUS.percent,
      clients: r.rows.map((c) => ({
        tail: c.tail, name: c.name || '', phone: c.phone || '', visits: c.visits, upcoming: c.upcoming,
        spent: Math.round(c.spent), first: c.first_date, last: c.last_date || '',
        username: c.username || '', source: c.telegram_id ? 'tg' : (c.google_sub ? 'google' : ''),
        noshows: c.ns, note: c.note || '', bonus: c.user_id ? c.bonus : null, userId: c.user_id || null
      }))
    });
  } catch (e) {
    console.error('admin/clients:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});

app.get('/api/admin/client', async (req, res) => {
  try {
    if (!(await requireSiteAdmin(req, res))) return;
    const tail = String(req.query.tail || '');
    if (!/^\d{9}$/.test(tail)) return res.status(400).json({ success: false, message: 'Некоректний клієнт.' });
    const [list, note] = await Promise.all([
      pool.query(
        `SELECT b.*, u.username, u.telegram_id, u.google_sub
           FROM bookings b LEFT JOIN users u ON u.id = b.user_id
          WHERE ${PHONE_TAIL_SQL.replace('phone', 'b.phone')} = $1
          ORDER BY b.booking_date DESC, b.booking_time DESC LIMIT 200`, [tail]),
      pool.query('SELECT note FROM client_notes WHERE phone_tail = $1', [tail])
    ]);
    const userId = (list.rows.find((b) => b.user_id) || {}).user_id || null;
    let bonus = null;
    if (userId) {
      const [bal, tx] = await Promise.all([
        bonusBalance(pool, userId),
        pool.query('SELECT amount, kind, note, created_at FROM bonus_tx WHERE user_id = $1 ORDER BY id DESC LIMIT 20', [userId])
      ]);
      bonus = { userId, balance: bal, history: tx.rows.map(txOut) };
    }
    res.json({ success: true, bookings: list.rows.map(adminBooking), note: note.rows[0] ? note.rows[0].note : '', bonus, noshows: await noshowCount(tail), blocked: await phoneBlocked(tail) });
  } catch (e) {
    console.error('admin/client:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});

app.post('/api/admin/client/note', async (req, res) => {
  try {
    if (!authOrigin(req, res)) return;
    if (!(await requireSiteAdmin(req, res))) return;
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const tail = String(b.tail || '');
    if (!/^\d{9}$/.test(tail)) return res.status(400).json({ success: false, message: 'Некоректний клієнт.' });
    const note = String(b.note ?? '').replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '').trim().slice(0, 1000);
    await pool.query(
      `INSERT INTO client_notes (phone_tail, note, updated_at) VALUES ($1, $2, NOW())
       ON CONFLICT (phone_tail) DO UPDATE SET note = EXCLUDED.note, updated_at = NOW()`, [tail, note]);
    res.json({ success: true, note });
  } catch (e) {
    console.error('admin/note:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});

const bookingIdFrom = (b) => (/^\d{1,9}$/.test(String(b && b.id)) ? Number(b.id) : null);

app.post('/api/admin/booking/confirm', async (req, res) => {
  try {
    if (!authOrigin(req, res)) return;
    const account = await requireSiteAdmin(req, res);
    if (!account) return;
    const id = bookingIdFrom(req.body);
    if (!id) return res.status(400).json({ success: false, message: 'Некоректне бронювання.' });
    const r = await pool.query('UPDATE bookings SET confirmed = TRUE WHERE id = $1 RETURNING *', [id]);
    const b = r.rows[0];
    if (!b) return res.status(404).json({ success: false, message: 'Бронювання вже немає (його могли скасувати).' });
    const told = await tellClient(b.client_chat_id, `✅ Замовлення #${id} підтверджено на ${b.booking_time}!`);
    pushBooking(b, `✅ Бронь підтверджено: ${fmtDate(b.booking_date)} о ${b.booking_time}`);
    tellGroup(`✅ #${id} (${b.name}, ${fmtDate(b.booking_date)} ${b.booking_time}) підтверджено на сайті — ${adminWho(account)}`);
    res.json({ success: true, clientNotified: told });
  } catch (e) {
    console.error('admin/confirm:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});

app.post('/api/admin/booking/cancel', async (req, res) => {
  try {
    if (!authOrigin(req, res)) return;
    const account = await requireSiteAdmin(req, res);
    if (!account) return;
    const id = bookingIdFrom(req.body);
    const reason = String((req.body && req.body.reason) ?? '').replace(/[\u0000-\u001F\u007F]/g, ' ').trim().slice(0, 300);
    if (!id) return res.status(400).json({ success: false, message: 'Некоректне бронювання.' });
    if (reason.length < 2) return res.status(400).json({ success: false, message: 'Вкажіть причину скасування.' });
    const r = await pool.query('DELETE FROM bookings WHERE id = $1 RETURNING *', [id]);
    const b = r.rows[0];
    if (!b) return res.status(404).json({ success: false, message: 'Бронювання вже скасоване.' });
    await refundBookingBonus(b);
    const told = await tellClient(b.client_chat_id, `❌ Замовлення #${id} скасовано\nПричина: ${reason}`);
    pushBooking(b, `❌ Бронь на ${fmtDate(b.booking_date)} ${b.booking_time} скасовано. ${reason}`);
    tellGroup(`❌ #${id} (${b.name}, ${b.phone}, ${fmtDate(b.booking_date)} ${b.booking_time}) скасовано на сайті — ${adminWho(account)}\nПричина: ${reason}` +
      (told ? '' : '\nℹ️ Клієнт не підключений до бота: повідомте його вручну.'));
    res.json({ success: true, clientNotified: told });
  } catch (e) {
    console.error('admin/cancel:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});

app.post('/api/admin/booking/move', async (req, res) => {
  try {
    if (!authOrigin(req, res)) return;
    const account = await requireSiteAdmin(req, res);
    if (!account) return;
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const id = bookingIdFrom(body);
    if (!id) return res.status(400).json({ success: false, message: 'Некоректне бронювання.' });
    const date = String(body.date || '');
    const time = String(body.time || '');
    const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
    const tm = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time);
    if (!dm || !tm) return res.status(400).json({ success: false, message: 'Вкажіть дату й час.' });
    const [y, mo, d] = [dm[1], dm[2], dm[3]].map(Number);
    const when = new Date(y, mo - 1, d, Number(tm[1]), Number(tm[2]));
    if (when.getMonth() !== mo - 1 || when.getDate() !== d) return res.status(400).json({ success: false, message: 'Такої дати не існує.' });
    if (when < kyivNow()) return res.status(400).json({ success: false, message: 'Цей час уже минув.' });

    const found = await pool.query('SELECT * FROM bookings WHERE id = $1', [id]);
    const b = found.rows[0];
    if (!b) return res.status(404).json({ success: false, message: 'Бронювання вже немає.' });
    if (b.booking_date === date && b.booking_time === time) {
      return res.status(400).json({ success: false, message: 'Це вже поточні дата й час.' });
    }

    const cart = parseCart(b.cart_details);
    const startMin = toMin(time);
    const longest = Math.max(1, ...cart.map((i) => i.duration));
    if (startMin < OPEN_MIN || startMin + longest * 60 > CLOSE_MIN) {
      return res.status(400).json({ success: false, message: `Клуб працює з 10:00 до 22:00. Для ${longest} год найпізніший початок — ${22 - longest}:00.` });
    }

    let kept = null;
    const db = await pool.connect();
    try {
      await db.query('BEGIN');
      await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`bookings:${date}`]);
      if (!body.force) {
        const day = await db.query('SELECT booking_time, cart_details FROM bookings WHERE booking_date = $1 AND id <> $2', [date, id]);
        const verdict = evaluateMove(dayIntervals(day.rows.concat(await eventHolds(db, date))), date, time, cart);
        if (verdict.lost) kept = JSON.stringify(verdict.cart);
        if (!verdict.ok) {
          await db.query('ROLLBACK');
          return res.status(409).json({ success: false, code: 'UNAVAILABLE', message: verdict.message, suggestions: verdict.suggestions || [] });
        }
      }
      await db.query('UPDATE bookings SET booking_date = $1, booking_time = $2, cart_details = COALESCE($4::jsonb, cart_details) WHERE id = $3', [date, time, id, kept]);
      await db.query('COMMIT');
    } catch (e) {
      try { await db.query('ROLLBACK'); } catch (_) { /* вже відкочено */ }
      throw e;
    } finally {
      db.release();
    }

    const oldStr = `${fmtDate(b.booking_date)} ${b.booking_time}`;
    const newStr = `${fmtDate(date)} ${time}`;
    const told = await tellClient(b.client_chat_id,
      `🔄 Ваше замовлення #${id} у LEVEL VR CLUB перенесено.\n\n❌ Було: ${oldStr}\n✅ Тепер: ${newStr}`);
    pushBooking(b, `🔄 Бронь перенесено: ${oldStr} → ${newStr}`);
    tellGroup(`🔄 #${id} (${b.name}, ${b.phone}) перенесено на сайті — ${adminWho(account)}\n${oldStr} → ${newStr}` +
      (told ? '' : '\nℹ️ Клієнт не підключений до бота: повідомте його вручну.'));
    res.json({ success: true, clientNotified: told });
  } catch (e) {
    console.error('admin/move:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});


/* ================= БОНУСИ І ЗАПРОШЕННЯ ДРУЗІВ ================= */
// Правила можна змінити змінними на Render, не чіпаючи код
const envInt = (name, def, min, max) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= min && n <= max ? Math.floor(n) : def;
};
const BONUS = {
  percent: envInt('BONUS_PERCENT', 15, 0, 50),        // % від суми, сплаченої грошима
  maxShare: envInt('BONUS_MAX_SHARE', 50, 0, 100),     // скільки % гри можна оплатити балами
  referral: envInt('BONUS_REFERRAL', 50, 0, 10000),   // за друга — і другу, і тому, хто запросив
  welcome: envInt('BONUS_WELCOME', 50, 0, 10000),     // за першу гру
  expireDays: envInt('BONUS_EXPIRE_DAYS', 365, 30, 3650), // згорають, якщо стільки днів не було візитів
  streak: envInt('BONUS_STREAK', 100, 0, 10000),      // за 4 тижні з грою поспіль
  streakWeeks: 4,
  birthday: envInt('BONUS_BIRTHDAY', 100, 0, 10000),  // подарунок на день народження
  birthdayDays: 7,                                     // скільки днів діє подарунок
  warnDays: 30,                                        // за скільки днів попередити
  refMonthly: 10                                       // скільки друзів на місяць винагороджуємо
};
// Рейтинг місяця: приз (годин PS5) за перше місце; якщо учасників з іграми менше ніж min, приз не видаємо
const RATING = { hours: envInt('RATING_PRIZE_HOURS', 1, 0, 3), min: 3 };
const REF_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
// Що можна отримати за бали: лише цілі години гри (часткової оплати балами більше немає)
const REWARDS = [
  { kind: 'ps5_1', label: '1 година PS5 · 1 гравець', short: 'PS5', device: 'PS5', joy: 1, minutes: 60, points: envInt('REWARD_PS5_1', 500, 1, 100000) },
  { kind: 'ps5_2', label: '1 година PS5 · 2 гравці', short: 'PS5', device: 'PS5', joy: 2, minutes: 60, points: envInt('REWARD_PS5_2', 600, 1, 100000) },
  { kind: 'vr', label: '1 година VR', short: 'VR', device: 'VR', joy: 2, minutes: 60, points: envInt('REWARD_VR', 650, 1, 100000) },
  { kind: 'vip', label: '1 година VIP', short: 'VIP', device: 'VIP', joy: 4, minutes: 60, points: envInt('REWARD_VIP', 1000, 1, 100000) }
];
const VOUCHER_DAYS = 90;
const VOUCHER_MAX_HOURS = 3; // за раз можна взяти 1–3 години, бали множаться
const hoursWord = (h) => (h === 1 ? '1 година' : h >= 2 && h <= 4 ? h + ' години' : h + ' годин');
const rewardLabel = (r, h) => String(r.label || '').replace(/^1 година/, hoursWord(h));
const rewardOf = (kind) => REWARDS.find((r) => r.kind === kind) || null;
const voucherOut = (v) => {
  if (v.kind === 'prize') return { id: v.id, kind: 'prize', label: `1 година PS5 · нагорода${v.place ? ` за ${v.place} місце` : ''}`, short: 'PS5', device: 'PS5', joy: 2, hours: 1, minutes: 60,
    points: 0, code: v.code, createdAt: v.created_at, expiresAt: v.expires_at, usedAt: v.used_at || null, refunded: !!v.refunded, prize: v.place ? { id: v.award_id, place: Number(v.place), title: v.title, total: v.total } : null };
  const r = rewardOf(v.kind) || {};
  const h = Math.max(1, Number(v.hours) || 1);
  return { id: v.id, kind: v.kind, label: r.label ? rewardLabel(r, h) : v.kind, short: r.short || '', device: r.device || '', joy: r.joy || 1, hours: h, minutes: (r.minutes || 60) * h,
    points: v.points, code: v.code, createdAt: v.created_at, expiresAt: v.expires_at, usedAt: v.used_at || null, refunded: !!v.refunded };
};
async function activeVouchers(q, userId) {
  const r = await q.query('SELECT v.*, a.place, a.title, a.hours AS total FROM bonus_vouchers v LEFT JOIN event_awards a ON a.id = v.award_id WHERE v.user_id = $1 AND v.used_at IS NULL AND NOT v.refunded AND v.expires_at > NOW() ORDER BY v.id', [userId]);
  return r.rows.map(voucherOut);
}
async function userAwards(userId) {
  const r = await pool.query(`SELECT a.*, (SELECT COUNT(*)::int FROM bonus_vouchers v WHERE v.award_id = a.id AND v.used_at IS NOT NULL) AS used FROM event_awards a WHERE a.user_id = $1 ORDER BY a.id DESC LIMIT 10`, [userId]);
  return r.rows.map((a) => { const dead = new Date(a.expires_at) <= new Date(); return { id: a.id, place: Number(a.place), title: a.title, hours: a.hours, points: a.points, used: a.used, left: dead ? 0 : Math.max(0, a.hours - a.used), expired: dead, at: a.created_at, expiresAt: a.expires_at }; });
}
async function freeVoucherCode(db) {
  for (let k = 0; k < 20; k++) {
    const c = Array.from(crypto.randomBytes(4), (x) => REF_ALPHABET[x % REF_ALPHABET.length]).join('');
    const busy = await db.query('SELECT 1 FROM bonus_vouchers WHERE code = $1 AND used_at IS NULL AND NOT refunded AND expires_at > NOW()', [c]);
    if (!busy.rows.length) return c;
  }
  throw new Error('no free code');
}

function isBirthdayCart(cart) {
  return parseCart(cart).some((i) => /^День народження/i.test(i.device));
}
function shiftDate(date, days) {
  const [y, m, d] = String(date).split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return t.toISOString().slice(0, 10);
}
async function bonusBalance(q, userId) {
  const r = await q.query('SELECT COALESCE(SUM(amount), 0)::int AS b FROM bonus_tx WHERE user_id = $1', [userId]);
  return r.rows[0].b;
}
function addBonusTx(q, userId, amount, kind, bookingId, note) {
  return q.query('INSERT INTO bonus_tx (user_id, amount, kind, booking_id, note) VALUES ($1, $2, $3, $4, $5)',
    [userId, Math.trunc(amount), kind, bookingId || null, String(note || '').slice(0, 200)]);
}
const txOut = (t) => ({ amount: t.amount, kind: t.kind, note: String(t.note || '').replace(/\s*\[(?:club|undo|week):[\w-]+\]/g, ''), at: t.created_at });
const tellUser = (user, text) => {
  if (user && user.id) pushToUser(user.id, 'Level VR Club', String(text).replace(/^🎮 LEVEL VR CLUB:\s*/, ''), '/app.html#bonus');
  return user && user.telegram_id ? bot.sendMessage(user.telegram_id, text).catch(() => {}) : Promise.resolve();
};
const firstName = (name) => {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return 'Друг';
  return parts[0] + (parts[1] ? ' ' + parts[1][0] + '.' : '');
};

// Бронювання скасували або клієнт не прийшов: повертаємо списані бали (один раз)
async function refundBookingBonus(b) {
  try {
    if (!b || !b.user_id || !(Number(b.bonus_used) > 0)) return;
    // created_at: після /clear номери бронювань починаються спочатку, тож дивимось лише записи цього бронювання
    const q = (kind) => pool.query(
      `SELECT 1 FROM bonus_tx WHERE booking_id = $1 AND kind = $2 AND user_id = $3 AND created_at >= $4 LIMIT 1`,
      [b.id, kind, b.user_id, b.created_at]);
    const already = await q('refund');
    const spent = await q('spend');
    if (already.rows.length || !spent.rows.length) return;
    await addBonusTx(pool, b.user_id, Number(b.bonus_used), 'refund', b.id, `Повернення: бронювання на ${fmtDate(b.booking_date).slice(0, 5)} скасовано`);
  } catch (e) {
    console.error('Повернення балів:', e.message);
  }
}

// Запрошений друг прийшов уперше: бали і йому, і тому, хто запросив. Викликати в транзакції, із заблокованим рядком друга.
// Стан 'pending' змінюється лише раз, тож неважливо, хто порахував гру — сайт чи програма клубу: двічі не нарахується.
// Повертає, скільки балів отримав друг; повідомлення тому, хто запросив, додає в notes.
async function creditReferral(db, u, phone, bookingId, notes, tag = '') {
  if (!u.referred_by || u.referral_state !== 'pending') return 0;
  // Другом вважаємо лише новий номер: якщо з нього бронювали ще до реєстрації, винагороди немає
  const before = await db.query(
    `SELECT 1 FROM bookings WHERE ${PHONE_TAIL_SQL} = $1 AND created_at < $2 AND id <> $3 LIMIT 1`, [phoneTail(phone), u.created_at, bookingId || 0]);
  const inviter = (await db.query('SELECT * FROM users WHERE id = $1', [u.referred_by])).rows[0];
  const ok = !before.rows.length && !!inviter;
  await db.query('UPDATE users SET referral_state = $2 WHERE id = $1', [u.id, ok ? 'rewarded' : 'rejected']);
  if (!ok || !(BONUS.referral > 0)) return 0;
  await addBonusTx(db, u.id, BONUS.referral, 'ref_friend', bookingId || null, `Бонус за запрошення від ${firstName(inviter.name)}${tag ? ' ' + tag : ''}`);
  const month = await db.query(
    `SELECT COUNT(*)::int AS n FROM bonus_tx WHERE user_id = $1 AND kind = 'ref_inviter' AND created_at > NOW() - INTERVAL '30 days'`, [inviter.id]);
  if (month.rows[0].n < BONUS.refMonthly) {
    await addBonusTx(db, inviter.id, BONUS.referral, 'ref_inviter', bookingId || null, `Друг ${firstName(u.name)} прийшов на першу гру`);
    notes.push([inviter, `🎉 Ваш друг ${firstName(u.name)} прийшов у LEVEL VR CLUB! Вам нараховано ${BONUS.referral} балів.`]);
  }
  return BONUS.referral;
}

// Нарахування за ігри, які відбулися. Адмін може до обіду наступного дня позначити «Не прийшов».
// Бали за одну гру: відсоток від сплаченого, вітальні за першу гру і бонус за запрошення
async function creditGame(db, u, { paid, id, phone, note, notes }) {
  const earn = Math.floor(paid * BONUS.percent / 100);
  let got = 0;
  if (earn > 0) { await addBonusTx(db, u.id, earn, 'earn', id, note); got += earn; }
  const welcomed = await db.query(`SELECT 1 FROM bonus_tx WHERE user_id = $1 AND kind = 'welcome' LIMIT 1`, [u.id]);
  if (!welcomed.rows.length && BONUS.welcome > 0) {
    await addBonusTx(db, u.id, BONUS.welcome, 'welcome', id, 'Вітальні — за першу гру в клубі');
    got += BONUS.welcome;
  }
  return got + await creditReferral(db, u, phone, id, notes);
}
async function creditVisits() {
  const now = kyivToday();
  const yesterday = shiftDate(now.date, -1);
  const lastDay = kyivNow().getHours() >= 12 ? yesterday : shiftDate(now.date, -2);

  // Непідтверджені ігри без руху два тижні: закриваємо, щоб не перевіряти щоразу
  await pool.query(`UPDATE bookings SET bonus_state = 'skipped' WHERE bonus_state = 'new' AND booking_date < $1 AND NOT COALESCE(confirmed, FALSE)`, [shiftDate(now.date, -14)]);
  // Бронювали без входу в акаунт, але акаунт з цим телефоном є — гра його
  const guests = await pool.query(`SELECT id, phone FROM bookings WHERE bonus_state = 'new' AND user_id IS NULL AND COALESCE(confirmed, FALSE)
      AND booking_date <= $1 LIMIT 200`, [lastDay]);
  for (const g of guests.rows) {
    const gu = await clubFindUser(pool, g.phone);
    if (gu) await pool.query('UPDATE bookings SET user_id = $1 WHERE id = $2 AND user_id IS NULL', [gu.id, g.id]);
  }
  await pool.query(`UPDATE bookings SET bonus_state = 'guest' WHERE bonus_state = 'new' AND user_id IS NULL AND booking_date <= $1`, [lastDay]);

  const due = await pool.query(
    `SELECT id FROM bookings WHERE bonus_state = 'new' AND user_id IS NOT NULL AND COALESCE(confirmed, FALSE)
        AND booking_date <= $1 ORDER BY booking_date, id LIMIT 500`, [lastDay]);
  for (const { id } of due.rows) {
    const notes = [];
    const db = await pool.connect();
    try {
      await db.query('BEGIN');
      const r = await db.query(`UPDATE bookings SET bonus_state = 'done' WHERE id = $1 AND bonus_state = 'new' RETURNING *`, [id]);
      const b = r.rows[0];
      if (!b) { await db.query('ROLLBACK'); continue; }
      const u = (await db.query('SELECT * FROM users WHERE id = $1 FOR UPDATE', [b.user_id])).rows[0];
      if (!u) { await db.query('COMMIT'); continue; }
      if (isBirthdayCart(b.cart_details)) {
        await db.query(`UPDATE bookings SET bonus_state = 'birthday' WHERE id = $1`, [id]);
        await db.query('COMMIT');
        continue;
      }
      const day = fmtDate(b.booking_date).slice(0, 5);
      const items = parseCart(b.cart_details).map((i) => `${devName(i)}, ${i.duration} год`).join(' + ');
      const paid = Math.max(0, (Number(b.total_price) || 0) - (Number(b.bonus_used) || 0));
      const got = await creditGame(db, u, { paid, id, phone: b.phone, note: `Гра ${day} · ${items} (${paid} грн)`, notes });
      await db.query('COMMIT');
      if (got > 0) {
        const bal = await bonusBalance(pool, u.id);
        notes.push([u, `🎁 +${got} балів за гру ${day} у LEVEL VR CLUB. На рахунку: ${bal} балів.`]);
      }
    } catch (e) {
      try { await db.query('ROLLBACK'); } catch (_) { /* вже відкочено */ }
      console.error(`Нарахування балів #${id}:`, e.message);
      continue;
    } finally {
      db.release();
    }
    for (const [user, text] of notes) await tellUser(user, text);
  }
}

// Бали згорають, якщо довго не було візитів; за місяць попереджаємо
// Обміняна година не використана вчасно — бали повертаються на рахунок
async function refundExpiredVouchers() {
  const r = await pool.query(`UPDATE bonus_vouchers SET refunded = TRUE WHERE used_at IS NULL AND NOT refunded AND expires_at <= NOW() RETURNING *`);
  for (const v of r.rows) {
    if (v.kind === 'prize' || !(v.points > 0)) continue; // призова година згоріла: балів за неї не списували, тож і повертати нічого
    const rr = rewardOf(v.kind);
    const lbl = rr ? rewardLabel(rr, Math.max(1, Number(v.hours) || 1)) : v.kind;
    await addBonusTx(pool, v.user_id, v.points, 'refund', null, `Повернення: «${lbl}» не використали за ${VOUCHER_DAYS} днів`);
  }
}
async function expireBonuses() {
  const r = await pool.query(
    `WITH s AS (
       SELECT user_id, SUM(amount)::int AS bal,
              MAX(created_at) FILTER (WHERE amount > 0 AND kind NOT IN ('refund', 'bday')) AS last_act
         FROM bonus_tx GROUP BY user_id
     )
     SELECT s.*, u.telegram_id, u.bonus_warned_at FROM s JOIN users u ON u.id = s.user_id
      WHERE s.bal > 0 AND s.last_act < NOW() - make_interval(days => $1)`,
    [BONUS.expireDays - BONUS.warnDays]);
  for (const x of r.rows) {
    const expiresAt = new Date(new Date(x.last_act).getTime() + BONUS.expireDays * 86400000);
    if (expiresAt <= new Date()) {
      await addBonusTx(pool, x.user_id, -x.bal, 'expire', null, `Згоріли: ${BONUS.expireDays} днів без візитів`);
    } else if (!x.bonus_warned_at || new Date(x.bonus_warned_at) < new Date(x.last_act)) {
      await pool.query('UPDATE users SET bonus_warned_at = NOW() WHERE id = $1', [x.user_id]);
      const d = expiresAt.toLocaleDateString('uk-UA', { timeZone: 'Europe/Kyiv', day: '2-digit', month: '2-digit', year: 'numeric' });
      await tellUser(x, `⏳ У вас ${x.bal} балів у LEVEL VR CLUB. Вони згорять ${d}, якщо до того часу не прийти на гру. Чекаємо вас!`);
    }
  }
}

/* ---------- Серія тижнів, день народження, рейтинг місяця ---------- */
// Оплачені ігри: день гри (для броні із сайту — її дата, бо бали приходять наступного дня) і бали за неї.
// Скасована в клубі оплата ([undo:...]) віднімається.
const PLAYS_SQL = `
  SELECT t.user_id, t.amount + COALESCE(x.amount, 0) AS points,
         COALESCE(b.booking_date, to_char(t.created_at::timestamptz AT TIME ZONE 'Europe/Kyiv', 'YYYY-MM-DD')) AS day
    FROM bonus_tx t
    LEFT JOIN bookings b ON b.id = t.booking_id AND b.created_at <= t.created_at
    LEFT JOIN bonus_tx x ON x.user_id = t.user_id AND x.amount < 0 AND t.note LIKE '%[club:%'
         AND x.note LIKE '%[undo:' || substring(t.note from '\\[club:([A-Za-z0-9_-]+)\\]') || ']%'
   WHERE t.kind = 'earn' AND t.amount > 0 AND t.created_at > NOW() - INTERVAL '100 days'`;
const mondayOf = (date) => {
  const [y, m, d] = date.split('-').map(Number);
  return shiftDate(date, -((new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7));
};
// Скільки тижнів поспіль людина грає. Тижні, за які бонус уже дали, вдруге не рахуються
async function streakOf(q, userId) {
  const p = await q.query(`SELECT DISTINCT day FROM (${PLAYS_SQL}) p WHERE user_id = $1 AND points > 0`, [userId]);
  const weeks = new Set(p.rows.map((x) => mondayOf(x.day)));
  const last = (await q.query(`SELECT substring(note from '\\[week:([0-9-]+)\\]') AS w FROM bonus_tx WHERE user_id = $1 AND kind = 'streak' ORDER BY id DESC LIMIT 1`, [userId])).rows[0];
  const now = mondayOf(kyivToday().date);
  const end = weeks.has(now) ? now : shiftDate(now, -7);
  let n = 0;
  for (let w = end; weeks.has(w) && (!last || !last.w || w > last.w); w = shiftDate(w, -7)) n++;
  return { weeks: n, end, thisWeek: weeks.has(now) };
}
// Кожному — окрема транзакція із заблокованим рядком клієнта; fn повертає текст повідомлення або нічого
async function withUser(id, fn) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const u = (await db.query('SELECT * FROM users WHERE id = $1 FOR UPDATE', [id])).rows[0];
    const text = u ? await fn(db, u) : null;
    await db.query('COMMIT');
    if (text) await tellUser(u, text);
  } catch (e) {
    try { await db.query('ROLLBACK'); } catch (_) { /* вже відкочено */ }
    throw e;
  } finally {
    db.release();
  }
}
async function creditStreaks() {
  if (!(BONUS.streak > 0)) return;
  const r = await pool.query(`SELECT DISTINCT user_id FROM bonus_tx WHERE kind = 'earn' AND created_at > NOW() - INTERVAL '15 days'`);
  for (const { user_id } of r.rows) {
    if ((await streakOf(pool, user_id)).weeks < BONUS.streakWeeks) continue;
    await withUser(user_id, async (db) => {
      const s = await streakOf(db, user_id);
      if (s.weeks < BONUS.streakWeeks) return null;
      await addBonusTx(db, user_id, BONUS.streak, 'streak', null, `Серія: ${BONUS.streakWeeks} тижні поспіль [week:${s.end}]`);
      return `🔥 ${BONUS.streakWeeks} тижні поспіль у LEVEL VR CLUB! Вам нараховано ${BONUS.streak} балів. На рахунку: ${await bonusBalance(db, user_id)}.`;
    });
  }
}
async function birthdayGifts() {
  // Невикористаний подарунок через тиждень зникає; витрачене після нього вважаємо витраченим спершу з подарунка
  const old = await pool.query(`SELECT t.* FROM bonus_tx t WHERE t.kind = 'bday' AND t.created_at < NOW() - make_interval(days => $1)
      AND NOT EXISTS (SELECT 1 FROM bonus_tx e WHERE e.user_id = t.user_id AND e.kind = 'bday_end' AND e.id > t.id)`, [BONUS.birthdayDays]);
  for (const t of old.rows) {
    await withUser(t.user_id, async (db) => {
      const done = await db.query(`SELECT 1 FROM bonus_tx WHERE user_id = $1 AND kind = 'bday_end' AND id > $2`, [t.user_id, t.id]);
      if (done.rows.length) return null;
      const spent = Number((await db.query(`SELECT COALESCE(-SUM(amount), 0) AS s FROM bonus_tx WHERE user_id = $1 AND kind = 'redeem' AND id > $2`, [t.user_id, t.id])).rows[0].s);
      const left = Math.max(0, Math.min(t.amount - spent, await bonusBalance(db, t.user_id)));
      await addBonusTx(db, t.user_id, -left, 'bday_end', null, left ? 'Подарунок на день народження закінчився' : 'Подарунок на день народження використано');
      return null;
    });
  }

  if (!(BONUS.birthday > 0) || kyivNow().getHours() < 10) return;
  // Два попередні дні — на випадок, якщо сервер не працював. 29 лютого у звичайний рік вітаємо 28-го
  const today = kyivToday().date, days = new Set();
  for (let k = 0; k <= 2; k++) {
    const d = shiftDate(today, -k);
    days.add(d.slice(5));
    if (d.endsWith('-02-28') && shiftDate(d, 1).endsWith('-03-01')) days.add('02-29');
  }
  // Дату треба вказати хоча б за тиждень і вже мати оплачену гру, інакше бали можна було б набирати новими акаунтами
  const r = await pool.query(`SELECT id FROM users u WHERE birthday = ANY($1::text[]) AND birthday_set_at < NOW() - INTERVAL '7 days'
      AND EXISTS (SELECT 1 FROM bonus_tx t WHERE t.user_id = u.id AND t.kind = 'earn')`, [[...days]]);
  for (const { id } of r.rows) {
    await withUser(id, async (db, u) => {
      const had = await db.query(`SELECT 1 FROM bonus_tx WHERE user_id = $1 AND kind = 'bday' AND created_at > NOW() - INTERVAL '330 days' LIMIT 1`, [id]);
      if (had.rows.length) return null;
      const till = fmtDate(shiftDate(today, BONUS.birthdayDays)).slice(0, 5);
      await addBonusTx(db, id, BONUS.birthday, 'bday', null, `Подарунок на день народження, діє до ${till}`);
      return `🎂 ${u.name ? firstName(u.name).split(' ')[0] + ', в' : 'В'}ітаємо з днем народження! Даруємо ${BONUS.birthday} балів у LEVEL VR CLUB, вони діють до ${till}. На рахунку: ${await bonusBalance(db, id)}.`;
    });
  }
}
// Рейтинг місяця 'YYYY-MM': усі, хто грав, від найбільшого
async function ratingRows(month) {
  const r = await pool.query(`SELECT u.id, u.name, u.in_rating, u.telegram_id, u.google_sub, u.email, SUM(p.points)::int AS points
      FROM (${PLAYS_SQL}) p JOIN users u ON u.id = p.user_id WHERE p.day LIKE $1 || '-%' GROUP BY u.id HAVING SUM(p.points) > 0 ORDER BY points DESC, u.id`, [month]);
  return r.rows;
}
// Приз за минулий місяць: 1-го числа після 14:00, коли вже нараховано бали за ігри останнього дня
async function ratingPrize() {
  const now = kyivNow();
  if (now.getDate() > 7 || (now.getDate() === 1 && now.getHours() < 14)) return;
  const month = shiftDate(kyivToday().date.slice(0, 7) + '-01', -1).slice(0, 7);
  if ((await pool.query('SELECT 1 FROM rating_prizes WHERE month = $1', [month])).rows.length) return;
  const list = (await ratingRows(month)).filter((x) => x.in_rating && !isSiteAdmin(x));
  const win = RATING.hours > 0 && list.length >= RATING.min ? list[0] : null;
  const mark = (db) => db.query('INSERT INTO rating_prizes (month, user_id, points) VALUES ($1, $2, $3) ON CONFLICT (month) DO NOTHING RETURNING month', [month, win ? win.id : null, win ? win.points : 0]);
  if (!win) { await mark(pool); return; }
  let given = false;
  await withUser(win.id, async (db) => {
    if (!(await mark(db)).rows.length) return null;
    const code = await freeVoucherCode(db);
    await db.query(`INSERT INTO bonus_vouchers (user_id, kind, points, code, expires_at, hours) VALUES ($1, 'ps5_1', 0, $2, NOW() + ($3 || ' days')::interval, $4)`, [win.id, code, String(VOUCHER_DAYS), RATING.hours]);
    given = true;
    return `🏆 Ви перші в рейтингу LEVEL VR CLUB за минулий місяць! Приз: ${hoursWord(RATING.hours)} PS5. Код ${code}, діє ${VOUCHER_DAYS} днів. Покажіть його або назвіть телефон адміністратору.`;
  });
  if (given) tellGroup(`🏆 Рейтинг за ${month.split('-').reverse().join('.')}: перше місце — ${win.name || 'клієнт'}, ${win.points} балів за ігри. Приз (${hoursWord(RATING.hours)} PS5) вже в його акаунті.`);
}

let bonusJobRunning = false;
async function bonusJob() {
  if (bonusJobRunning) return;
  bonusJobRunning = true;
  try {
    await creditVisits();
    await refundExpiredVouchers().catch((e) => console.error('vouchers refund:', e.message));
    await expireBonuses();
    for (const [name, job] of [['streak', creditStreaks], ['birthday', birthdayGifts], ['rating', ratingPrize]]) {
      await job().catch((e) => console.error(`${name}:`, e.message));
    }
  } catch (e) {
    console.error('Бонуси (щогодини):', e.message);
  } finally {
    bonusJobRunning = false;
  }
}
cron.schedule('41 * * * *', bonusJob);

/* ===== Чат з адміністратором =====
   Клієнт пише із сайту або застосунку. Відповідає адмін лише з програми PS Клуб.
   В адмінці сайту й застосунку переписку можна тільки читати. */
const CHAT_DAYS = 90, CHAT_WAIT_MAX = 15, CHAT_GUEST_MAX = 8; // повідомлень поспіль без відповіді: з акаунта і без
const chatBurst = createLimiter({ windowMs: 10 * 60 * 1000, max: 30, message: TOO_MANY });
const chatDaily = createLimiter({ windowMs: 24 * 60 * 60 * 1000, max: 200, message: TOO_MANY });
const chatNewLimit = createLimiter({ windowMs: 24 * 60 * 60 * 1000, max: 8, message: TOO_MANY });
const chatNewAt = []; // загальна стеля нових гостьових чатів на годину
let chatProgAt = 0; // коли програма клубу востаннє питала про чат
const chatOpenAt = new Map(); // чат -> коли клієнт востаннє мав його відкритим
const chatTold = new Set(); // клієнту вже нагадали про відповідь, а він ще не заходив
const chatAway = new Set(); // групі вже сказали про питання, поки програма закрита
const chatText = (v) => String(v ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000B-\u001F\u007F]/g, ' ').replace(/\n{3,}/g, '\n\n').trim().slice(0, 1000);
const chatKey = (v) => (/^[A-Za-z0-9-]{8,40}$/.test(String(v || '')) ? String(v) : crypto.randomUUID());
const CHAT_BLOCKED = 'Адміністратор закрив для вас цей чат.';
const chatNetBlock = new Map(); // заблокований гість пробує ще раз -> з його адреси добу не відкриваємо нових гостьових чатів
setInterval(() => { for (const [ip, till] of chatNetBlock) if (till < Date.now()) chatNetBlock.delete(ip); }, 10 * 60 * 1000).unref();
const chatOnline = () => Date.now() - chatProgAt < 60 * 1000;

function chatStatus() {
  if (chatOnline()) return "Адміністратор на зв'язку";
  const t = kyivToday(), c = planOn(t.date);
  const open = c && !c.open ? false : t.min >= toMin(c ? c.open : '10:00') && t.min < toMin(c ? c.close : '22:00');
  return open ? 'Адміністратор зараз зайнятий. Напишіть, і ми відповімо трохи згодом.' : 'Клуб зараз зачинений. Напишіть, і ми відповімо, коли відкриємося.';
}

// Чат цього клієнта: за акаунтом або за ключем із браузера гостя.
// Гість увійшов в акаунт — його переписка переходить туди
async function chatOf(req) {
  const account = await accountFromRequest(req);
  const raw = String((req.body && req.body.token) || '');
  const hash = /^[0-9a-f]{48}$/.test(raw) ? sha256(raw) : null;
  const guest = hash ? (await pool.query('SELECT * FROM chats WHERE token_hash = $1', [hash])).rows[0] : null;
  if (!account) return { account: null, hash, chat: guest || null };
  const uid = account.user.id;
  let mine = (await pool.query('SELECT * FROM chats WHERE user_id = $1', [uid])).rows[0] || null;
  if (guest && mine) {
    // Закрите лишається закритим, але жодне ще відкрите повідомлення не ховаємо
    mine = (await pool.query(`UPDATE chats SET closed_to = LEAST(GREATEST(closed_to, $3), COALESCE((SELECT MIN(m.id) - 1 FROM chat_msgs m WHERE NOT m.sys
        AND ((m.chat_id = $1 AND m.id > chats.closed_to) OR (m.chat_id = $2 AND m.id > $3))), 2147483647)) WHERE id = $1 RETURNING *`, [mine.id, guest.id, guest.closed_to])).rows[0];
    if (guest.blocked && !mine.blocked) mine = (await pool.query('UPDATE chats SET blocked = TRUE WHERE id = $1 RETURNING *', [mine.id])).rows[0];
    await pool.query('UPDATE chat_msgs SET chat_id = $1 WHERE chat_id = $2', [mine.id, guest.id]);
    await pool.query('UPDATE chats SET last_at = GREATEST(last_at, $2) WHERE id = $1', [mine.id, guest.last_at]);
    await pool.query('DELETE FROM chats WHERE id = $1', [guest.id]);
  } else if (guest) {
    mine = (await pool.query('UPDATE chats SET user_id = $1, token_hash = NULL WHERE id = $2 RETURNING *', [uid, guest.id])).rows[0];
  }
  return { account, hash, chat: mine };
}

const chatMsgs = async (id, after) => (await pool.query(
  `SELECT * FROM (SELECT id, staff, author, text, seen, sys, created_at AS at FROM chat_msgs WHERE chat_id = $1 AND id > $2 ORDER BY id DESC LIMIT 200) t ORDER BY id`,
  [id, Number.isSafeInteger(Number(after)) ? Math.max(0, Math.min(2147483647, Number(after))) : 0])).rows;

app.post('/api/chat', async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const { account, chat } = await chatOf(req);
    const out = { success: true, exists: !!chat, account: !!account, admin: !!account && isSiteAdmin(account.user), blocked: !!(chat && chat.blocked), closedTo: chat ? chat.closed_to : 0, online: chatOnline(), status: chat && chat.blocked ? CHAT_BLOCKED : chatStatus(), unread: 0, readTo: 0, messages: [] };
    if (chat) {
      if (b.open) {
        chatOpenAt.set(chat.id, Date.now()); chatTold.delete(chat.id);
        out.messages = (await chatMsgs(chat.id, Math.max(Number(b.after) || 0, chat.closed_to))).filter((m) => !m.sys).map((m) => ({ id: m.id, me: !m.staff, text: m.text, at: m.at }));
        await pool.query('UPDATE chat_msgs SET seen = TRUE WHERE chat_id = $1 AND staff AND NOT seen', [chat.id]);
      }
      const n = (await pool.query(`SELECT COUNT(*) FILTER (WHERE staff AND NOT seen)::int AS unread, COALESCE(MAX(id) FILTER (WHERE NOT staff AND seen), 0) AS read_to
                                     FROM chat_msgs WHERE chat_id = $1`, [chat.id])).rows[0];
      out.unread = n.unread; out.readTo = n.read_to;
      // Чат згорнутий, а відповідь уже є: показуємо її початок біля кнопки
      if (n.unread) out.last = (await pool.query('SELECT LEFT(text, 120) AS t FROM chat_msgs WHERE chat_id = $1 AND staff AND NOT seen ORDER BY id DESC LIMIT 1', [chat.id])).rows[0]?.t || '';
    }
    // Адмін бачить на сайті не свій чат, а скільки клієнтів ще не прочитано
    if (out.admin) out.waiting = (await pool.query('SELECT COUNT(DISTINCT chat_id)::int AS n FROM chat_msgs WHERE NOT staff AND NOT seen')).rows[0].n;
    res.json(out);
  } catch (e) {
    console.error('chat:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});

app.post('/api/chat/send', chatBurst, chatDaily, async (req, res) => {
  try {
    if (!authOrigin(req, res)) return;
    res.set('Cache-Control', 'no-store');
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const bad = (message, code = 400) => res.status(code).json({ success: false, message });
    if (b.website) return bad('Не вдалося надіслати.');
    const text = chatText(b.text);
    if (!text) return bad('Напишіть повідомлення.');
    const { account, hash, chat: found } = await chatOf(req);
    let chat = found;
    const ip = clientIp(req);
    if (chat && chat.blocked) { chatNetBlock.set(ip, Date.now() + 864e5); return bad(CHAT_BLOCKED, 403); }
    // Той самий ключ — повтор після обриву зв'язку: повідомлення вже є
    if (chat && b.key && (await pool.query('SELECT 1 FROM chat_msgs WHERE chat_id = $1 AND ckey = $2', [chat.id, chatKey(b.key)])).rows.length) return res.json({ success: true });
    if (hasSwear(text)) return bad('Напишіть, будь ласка, без лайки. Повідомлення не надіслано.');
    if (isRussian(text)) return bad('Напишіть, будь ласка, українською. Повідомлення не надіслано.');
    if (!account && hasLink(text)) return bad('Посилання може надіслати лише той, хто увійшов у кабінет.');
    if (!chat && account) {
      chat = (await pool.query(`INSERT INTO chats (user_id, name) VALUES ($1, $2) ON CONFLICT (user_id) DO UPDATE SET last_at = NOW() RETURNING *`,
        [account.user.id, String(account.user.name || '').slice(0, 60)])).rows[0];
    } else if (!chat) {
      const name = String(b.name ?? '').replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40);
      if (name.length < 2) return bad("Напишіть, як вас звати.");
      if (hasSwear(name) || hasLink(name)) return bad('Напишіть, будь ласка, справжнє ім’я.');
      if (chatNetBlock.get(ip) > Date.now()) return bad('Щоб написати в чат, увійдіть у кабінет.', 403);
      if (!hash) return bad('Оновіть сторінку і спробуйте ще раз.');
      let pass = false;
      chatNewLimit(req, res, () => { pass = true; });
      if (!pass) return;
      while (chatNewAt.length && Date.now() - chatNewAt[0] > 36e5) chatNewAt.shift();
      if (chatNewAt.length >= 40) return bad(TOO_MANY, 429);
      chatNewAt.push(Date.now());
      chat = (await pool.query(`INSERT INTO chats (token_hash, name) VALUES ($1, $2) ON CONFLICT (token_hash) DO UPDATE SET last_at = NOW() RETURNING *`, [hash, name])).rows[0];
    }
    const w = (await pool.query(`SELECT COUNT(*)::int AS n, COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '20 seconds')::int AS fast, COUNT(*) FILTER (WHERE LOWER(text) = LOWER($2))::int AS same
                                     FROM chat_msgs WHERE chat_id = $1 AND NOT staff
                                      AND id > COALESCE((SELECT MAX(id) FROM chat_msgs WHERE chat_id = $1 AND staff AND NOT sys), 0)`, [chat.id, text])).rows[0];
    if (w.same >= 2) return bad('Ви вже надіслали це повідомлення. Адміністратор його побачить.', 429);
    if (w.fast >= 5) return bad('Не так швидко, будь ласка. Зачекайте кілька секунд.', 429);
    if (w.n >= (account ? CHAT_WAIT_MAX : CHAT_GUEST_MAX)) return bad(`Дочекайтеся, будь ласка, відповіді. Якщо терміново: 098 589 73 88.`, 429);
    // key: повтор після обриву зв'язку не створить друге таке саме повідомлення
    const m = (await pool.query(`INSERT INTO chat_msgs (chat_id, staff, text, ckey) VALUES ($1, FALSE, $2, $3) ON CONFLICT (chat_id, ckey) DO NOTHING RETURNING id`, [chat.id, text, chatKey(b.key)])).rows[0];
    await pool.query('UPDATE chats SET last_at = NOW() WHERE id = $1', [chat.id]);
    if (m && !chatOnline() && !chatAway.has(chat.id)) {
      chatAway.add(chat.id);
      tellGroup('💬 Клієнт написав у чат на сайті, а програма PS Клуб зараз закрита. Відповісти можна лише з програми на комп\'ютері, прочитати — в адмінці.');
    }
    res.json({ success: true });
  } catch (e) {
    console.error('chat/send:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});

// Клієнт про все дізнався і закриває чат. last — останнє повідомлення, яке він бачив: якщо щойно прийшла відповідь, не ховаємо її
app.post('/api/chat/close', chatBurst, async (req, res) => {
  try {
    if (!authOrigin(req, res)) return;
    res.set('Cache-Control', 'no-store');
    const { chat } = await chatOf(req), last = Number(req.body && req.body.last) || 0;
    if (!chat) return res.json({ success: true, closedTo: 0 });
    const db = await pool.connect();
    let out;
    try {
      await db.query('BEGIN');
      const c = (await db.query('SELECT closed_to FROM chats WHERE id = $1 FOR UPDATE', [chat.id])).rows[0];
      const m = c && (await db.query(`SELECT COALESCE(MAX(id), 0) AS top, COALESCE(MAX(id) FILTER (WHERE staff), 0) AS staff FROM chat_msgs WHERE chat_id = $1 AND NOT sys AND id > $2`, [chat.id, c.closed_to])).rows[0];
      if (!c || !m.top) out = { success: true, closedTo: c ? c.closed_to : 0 };
      else if (m.staff > last) out = { success: false, code: 'FRESH', message: 'Щойно прийшла відповідь. Прочитайте її, а тоді закрийте чат.' };
      else {
        const s = (await db.query(`INSERT INTO chat_msgs (chat_id, staff, text, seen, sys) VALUES ($1, TRUE, 'Клієнт закрив чат: питань більше немає', TRUE, TRUE) RETURNING id`, [chat.id])).rows[0];
        await db.query('UPDATE chat_msgs SET seen = TRUE WHERE chat_id = $1 AND NOT seen', [chat.id]);
        await db.query('UPDATE chats SET closed_to = $2, last_at = NOW() WHERE id = $1', [chat.id, s.id]);
        out = { success: true, closedTo: s.id };
      }
      await db.query('COMMIT');
    } catch (e) { await db.query('ROLLBACK').catch(() => {}); throw e; } finally { db.release(); }
    if (out.success) { chatTold.delete(chat.id); chatOpenAt.delete(chat.id); }
    res.json(out);
  } catch (e) {
    console.error('chat/close:', e.message);
    if (!res.headersSent) res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});

const chatList = async () => (await pool.query(
  `SELECT c.id, COALESCE(NULLIF(u.name, ''), NULLIF(c.name, ''), 'Клієнт') AS name, COALESCE(u.phone, '') AS phone, c.user_id IS NOT NULL AS account, c.blocked, c.last_at AS at,
          m.text AS last, COALESCE(m.staff, FALSE) AS staff, COALESCE(m.sys, FALSE) AS sys,
          (SELECT COUNT(*) FROM chat_msgs x WHERE x.chat_id = c.id AND NOT x.staff AND NOT x.seen)::int AS unread
     FROM chats c LEFT JOIN users u ON u.id = c.user_id
     JOIN LATERAL (SELECT LEFT(text, 140) AS text, staff, sys FROM chat_msgs WHERE chat_id = c.id ORDER BY id DESC LIMIT 1) m ON TRUE
    ORDER BY c.last_at DESC LIMIT 100`)).rows;
const chatId = (v) => (Number.isSafeInteger(Number(v)) && Number(v) > 0 && Number(v) <= 2147483647 ? Number(v) : 0);
const chatFail = (res, where) => (e) => { console.error(where, e.message); if (!res.headersSent) res.status(500).json({ success: false, message: 'Помилка сервера.' }); };

// Програма клубу: список і, якщо чат відкритий на екрані, нові повідомлення в ньому
app.post('/api/club/chats', (req, res) => (async () => {
  if (!clubKeyOk(req, res)) return;
  chatProgAt = Date.now(); chatAway.clear();
  const b = req.body && typeof req.body === 'object' ? req.body : {}, id = chatId(b.id);
  let messages = [];
  if (id) {
    messages = await chatMsgs(id, b.after);
    const top = messages.length ? messages[messages.length - 1].id : Number(b.after) || 0;
    await pool.query('UPDATE chat_msgs SET seen = TRUE WHERE chat_id = $1 AND NOT staff AND NOT seen AND id <= $2', [id, chatId(top)]);
  }
  res.json({ success: true, chats: await chatList(), id, messages });
})().catch(chatFail(res, 'club/chats:')));

app.post('/api/club/chat/send', (req, res) => (async () => {
  if (!clubKeyOk(req, res)) return;
  const b = req.body && typeof req.body === 'object' ? req.body : {}, text = chatText(b.text);
  if (!text) return res.status(400).json({ success: false, message: 'Напишіть повідомлення.' });
  const chat = (await pool.query('SELECT c.*, u.telegram_id FROM chats c LEFT JOIN users u ON u.id = c.user_id WHERE c.id = $1', [chatId(b.id)])).rows[0];
  if (!chat) return res.status(404).json({ success: false, message: 'Цього чату вже немає.' });
  const m = (await pool.query(`INSERT INTO chat_msgs (chat_id, staff, author, text, ckey) VALUES ($1, TRUE, $2, $3, $4) ON CONFLICT (chat_id, ckey) DO NOTHING RETURNING id`,
    [chat.id, String(b.admin || '').slice(0, 60), text, chatKey(b.key)])).rows[0];
  await pool.query('UPDATE chats SET last_at = NOW() WHERE id = $1', [chat.id]);
  res.json({ success: true });
  // Клієнт закрив чат — раз нагадуємо, що є відповідь
  if (m && chat.user_id && !chatTold.has(chat.id) && Date.now() - (chatOpenAt.get(chat.id) || 0) > 30 * 1000) {
    chatTold.add(chat.id);
    const sent = await pushToUser(chat.user_id, 'Відповідь адміністратора', text.slice(0, 120), '/app.html?chat=1');
    if (!sent && chat.telegram_id) {
      bot.sendMessage(chat.telegram_id, '💬 Адміністратор відповів вам у чаті.', { reply_markup: { inline_keyboard: [[{ text: 'Відкрити чат', url: `${(SITE_URL || 'https://level-vr-club.vn.ua').replace(/\/+$/, '')}/index.html?chat=1` }]] } })
        .catch((e) => console.error('chat tg:', e.message));
    }
  }
})().catch(chatFail(res, 'club/chat/send:')));

app.post('/api/club/chat/delete', (req, res) => (async () => {
  if (!clubKeyOk(req, res)) return;
  const id = chatId(req.body && req.body.id);
  // Заблокований чат лишається порожнім у списку: інакше блокування зникло б разом із ним
  const kept = (await pool.query('SELECT 1 FROM chats WHERE id = $1 AND blocked', [id])).rows.length;
  if (kept) {
    await pool.query('DELETE FROM chat_msgs WHERE chat_id = $1', [id]);
    await chatNote(id, 'Переписку видалено, клієнт заблокований');
  } else await pool.query('DELETE FROM chats WHERE id = $1', [id]);
  res.json({ success: true });
})().catch(chatFail(res, 'club/chat/delete:')));

// Заблокувати клієнта в чаті або розблокувати: з програми й з адмінки
const chatNote = (id, text) => pool.query('INSERT INTO chat_msgs (chat_id, staff, text, seen, sys) VALUES ($1, TRUE, $2, TRUE, TRUE)', [id, text]);
async function chatBlock(res, b, who) {
  const id = chatId(b.id), on = b.on !== false;
  const c = (await pool.query('SELECT c.blocked, u.id AS uid, u.telegram_id, u.google_sub, u.email FROM chats c LEFT JOIN users u ON u.id = c.user_id WHERE c.id = $1', [id])).rows[0];
  if (!c) return res.status(404).json({ success: false, message: 'Цього чату вже немає.' });
  if (on && c.uid && isSiteAdmin(c)) return res.status(400).json({ success: false, message: 'Це чат адміністратора.' });
  const done = await pool.query('UPDATE chats SET blocked = $2 WHERE id = $1 AND blocked <> $2 RETURNING id', [id, on]);
  if (done.rows.length) {
    if (on) await pool.query('UPDATE chat_msgs SET seen = TRUE WHERE chat_id = $1 AND NOT staff AND NOT seen', [id]);
    else chatNetBlock.clear();
    await chatNote(id, `${who || 'Адміністратор'}: ${on ? 'клієнта заблоковано' : 'клієнта розблоковано'}`);
  }
  res.json({ success: true, blocked: on });
}
app.post('/api/club/chat/block', (req, res) => (async () => {
  if (!clubKeyOk(req, res)) return;
  const b = req.body && typeof req.body === 'object' ? req.body : {};
  await chatBlock(res, b, cleanText(b.admin, 60));
})().catch(chatFail(res, 'club/chat/block:')));
adminRoute('post', '/api/admin/chat/block', async (req, res, account, b) => chatBlock(res, b, adminWho(account)));

// Адмінка сайту й застосунку: лише читати. «Прочитано» не ставимо, щоб питання не загубилось у програмі
app.get('/api/admin/chats', (req, res) => (async () => {
  if (!(await requireSiteAdmin(req, res))) return;
  const id = chatId(req.query.id);
  res.json({ success: true, chats: await chatList(), id, messages: id ? await chatMsgs(id, 0) : [] });
})().catch(chatFail(res, 'admin/chats:')));

cron.schedule('23 4 * * *', () => {
  pool.query(`DELETE FROM chats WHERE last_at < NOW() - INTERVAL '${CHAT_DAYS} days'`).catch((e) => console.error('chat clean:', e.message));
});

/* ===== Відгуки після гри: через ~1 год після оплати в клубі, не частіше разу на 14 днів ===== */
const REVIEW_URL = /^https:\/\//.test(process.env.GOOGLE_REVIEW_URL || '') ? process.env.GOOGLE_REVIEW_URL
  : 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent('Level VR Club Калинівка');
async function scheduleReview(u, note) {
  if (!u || !u.telegram_id) return;
  const recent = await pool.query(`SELECT 1 FROM reviews WHERE user_id = $1 AND created_at > NOW() - INTERVAL '14 days' LIMIT 1`, [u.id]);
  if (recent.rows.length) return;
  await pool.query(`INSERT INTO reviews (user_id, chat_id, note, send_at) VALUES ($1, $2, $3, NOW() + INTERVAL '60 minutes')`, [u.id, String(u.telegram_id), note || null]);
}
async function sendDueReviews() {
  const h = kyivNow().getHours();
  if (h < 10 || h >= 22) return; // уночі не турбуємо — надішлемо зранку
  const r = await pool.query(`UPDATE reviews SET sent_at = NOW() WHERE id IN (SELECT id FROM reviews WHERE sent_at IS NULL AND send_at <= NOW() ORDER BY id LIMIT 20) RETURNING *`);
  for (const v of r.rows) {
    await bot.sendMessage(v.chat_id, '🎮 Дякуємо, що були в LEVEL VR CLUB!\nЯк вам сьогоднішня гра?', {
      reply_markup: { inline_keyboard: [[1, 2, 3, 4, 5].map((n) => ({ text: n === 5 ? '5 ⭐' : String(n), callback_data: `rv:${v.id}:${n}` }))] }
    }).catch((e) => console.error('review send:', e.message));
  }
}
cron.schedule('*/5 * * * *', () => { sendDueReviews().catch((e) => console.error('reviews:', e.message)); });
async function handleReviewCallback(q) {
  const [, idS, nS] = String(q.data).split(':');
  const id = Number(idS), n = Number(nS), chat = String(q.message && q.message.chat && q.message.chat.id || '');
  if (!(id > 0) || !(n >= 1 && n <= 5) || !chat) return;
  const r = await pool.query(`UPDATE reviews SET rating = $2, rated_at = NOW(), awaiting = $4 WHERE id = $1 AND chat_id = $3 AND rating IS NULL RETURNING *`, [id, n, chat, n <= 3]);
  if (!r.rows[0]) return;
  const stars = '⭐'.repeat(n);
  try { await bot.editMessageText(`🎮 Як вам гра в LEVEL VR CLUB? Ваша оцінка: ${stars}`, { chat_id: chat, message_id: q.message.message_id }); } catch (_) { /* не критично */ }
  const gBtn = (t) => ({ reply_markup: { inline_keyboard: [[{ text: t, url: REVIEW_URL }]] } });
  if (n >= 4) await bot.sendMessage(chat, `${stars} Дуже раді! Якщо не складно — залиште, будь ласка, відгук на Google Maps, це нам дуже допомагає 🙏`, gBtn('📍 Відгук на Google'));
  else {
    await bot.sendMessage(chat, `${stars} Шкода 😔 Напишіть одним повідомленням, що було не так, — передамо власнику і виправимо.`, gBtn('📍 Або залиште відгук на Google'));
    const u = await pool.query('SELECT name, phone FROM users WHERE id = $1', [r.rows[0].user_id]);
    if (OWNER_CHAT_ID) bot.sendMessage(OWNER_CHAT_ID, `😔 Низька оцінка ${stars} від ${u.rows[0] ? (u.rows[0].name || '') + ' ' + (u.rows[0].phone || '') : 'клієнта'}${r.rows[0].note ? ' · ' + r.rows[0].note : ''}. Чекаю на коментар.`).catch(() => {});
  }
}
// Коментар до низької оцінки: перше текстове повідомлення клієнта після неї (протягом доби)
bot.on('message', async (msg) => {
  try {
    if (!msg || !msg.text || msg.text.startsWith('/') || !msg.chat || msg.chat.type !== 'private') return;
    const r = await pool.query(`UPDATE reviews SET comment = $2, awaiting = FALSE WHERE id = (SELECT id FROM reviews WHERE chat_id = $1 AND awaiting AND rated_at > NOW() - INTERVAL '1 day' ORDER BY id DESC LIMIT 1) RETURNING *`,
      [String(msg.chat.id), msg.text.slice(0, 1000)]);
    if (!r.rows[0]) return;
    await bot.sendMessage(msg.chat.id, 'Дякуємо, що написали! Передали власнику 🙏').catch(() => {});
    if (OWNER_CHAT_ID) bot.sendMessage(OWNER_CHAT_ID, `💬 Коментар до оцінки ${'⭐'.repeat(r.rows[0].rating)}: ${msg.text.slice(0, 1000)}`).catch(() => {});
  } catch (e) { console.error('review comment:', e.message); }
});
async function reviewsData() {
  const st = await pool.query(`SELECT COUNT(*) FILTER (WHERE sent_at IS NOT NULL)::int AS sent, COUNT(rating)::int AS rated, ROUND(AVG(rating)::numeric, 2) AS avg,
      COUNT(*) FILTER (WHERE rating >= 4)::int AS good, COUNT(*) FILTER (WHERE rating <= 3)::int AS bad FROM reviews WHERE created_at > NOW() - INTERVAL '90 days'`);
  const list = await pool.query(`SELECT r.rating, r.comment, r.rated_at, r.note, u.name, u.phone FROM reviews r LEFT JOIN users u ON u.id = r.user_id
      WHERE r.rating IS NOT NULL ORDER BY r.rated_at DESC LIMIT 100`);
  return ({ success: true, stats: { ...st.rows[0], avg: st.rows[0].avg == null ? null : Number(st.rows[0].avg) }, reviews: list.rows.map((x) => ({ rating: x.rating, comment: x.comment || '', at: x.rated_at, note: x.note || '', name: x.name || '', tail: phoneTail(x.phone) })) });
}
// Для програми клубу: середня оцінка і останні відгуки
app.get('/api/club/reviews', async (req, res) => {
  try {
    if (!clubKeyOk(req, res)) return;
    res.json(await reviewsData());
  } catch (e) {
    console.error('club/reviews:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});

async function ensureRefCode(user) {
  if (user.ref_code) return user.ref_code;
  for (let i = 0; i < 8; i++) {
    const code = Array.from(crypto.randomBytes(6), (x) => REF_ALPHABET[x % REF_ALPHABET.length]).join('');
    try {
      const r = await pool.query('UPDATE users SET ref_code = $1 WHERE id = $2 AND ref_code IS NULL RETURNING ref_code', [code, user.id]);
      if (r.rows[0]) return r.rows[0].ref_code;
      const again = await pool.query('SELECT ref_code FROM users WHERE id = $1', [user.id]);
      if (again.rows[0] && again.rows[0].ref_code) return again.rows[0].ref_code;
    } catch (e) {
      if (e.code !== '23505') throw e; // такий код уже є: пробуємо інший
    }
  }
  throw new Error('ref_code');
}

app.get('/api/bonus', async (req, res) => {
  try {
    const account = await requireAccount(req, res);
    if (!account) return;
    const u = account.user;
    const [code, bal, tx, friends, last] = await Promise.all([
      ensureRefCode(u),
      bonusBalance(pool, u.id),
      pool.query('SELECT amount, kind, note, created_at FROM bonus_tx WHERE user_id = $1 ORDER BY id DESC LIMIT 50', [u.id]),
      pool.query('SELECT name, referral_state, created_at FROM users WHERE referred_by = $1 ORDER BY id DESC LIMIT 50', [u.id]),
      pool.query(`SELECT MAX(created_at) AS t FROM bonus_tx WHERE user_id = $1 AND amount > 0 AND kind NOT IN ('refund', 'bday')`, [u.id])
    ]);
    const lastAct = last.rows[0].t;
    res.set('Cache-Control', 'no-store');
    res.json({
      success: true,
      balance: bal,
      rules: { percent: BONUS.percent, maxShare: 0, referral: BONUS.referral, welcome: BONUS.welcome, expireDays: BONUS.expireDays, voucherDays: VOUCHER_DAYS, maxHours: VOUCHER_MAX_HOURS },
      rewards: REWARDS.map(({ kind, label, short, points }) => ({ kind, label, short, points })),
      vouchers: (await activeVouchers(pool, u.id)).filter((v) => v.kind !== 'prize'),
      awards: await userAwards(u.id),
      streak: { ...(await streakOf(pool, u.id)), need: BONUS.streakWeeks, points: BONUS.streak },
      birthday: { date: u.birthday || '', points: BONUS.birthday, days: BONUS.birthdayDays },
      expiresAt: bal > 0 && lastAct ? new Date(new Date(lastAct).getTime() + BONUS.expireDays * 86400000) : null,
      history: tx.rows.map(txOut),
      refCode: code,
      refLink: `${String(SITE_URL || 'https://level-vr-club.vn.ua').replace(/\/+$/, '')}/?ref=${code}`,
      friends: friends.rows.map((f) => ({ name: firstName(f.name), state: f.referral_state || 'pending', at: f.created_at })),
      referredBy: !!u.referred_by
    });
  } catch (e) {
    console.error('bonus:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});

// Обміняти бали на годину гри
app.post('/api/bonus/redeem', async (req, res) => {
  try {
    if (!authOrigin(req, res)) return;
    const account = await requireAccount(req, res);
    if (!account) return;
    const r = rewardOf(String((req.body && req.body.kind) || ''));
    if (!r) return res.status(400).json({ success: false, message: 'Невідома нагорода.' });
    const hours = Number((req.body && req.body.hours) || 1);
    if (!Number.isInteger(hours) || hours < 1 || hours > VOUCHER_MAX_HOURS) return res.status(400).json({ success: false, message: `Можна обміняти від 1 до ${VOUCHER_MAX_HOURS} годин.` });
    const cost = r.points * hours, lbl = rewardLabel(r, hours);
    const db = await pool.connect();
    let v;
    try {
      await db.query('BEGIN');
      await db.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [account.user.id]);
      const bal = await bonusBalance(db, account.user.id);
      if (bal < cost) { await db.query('ROLLBACK'); return res.status(409).json({ success: false, message: `Не вистачає ${cost - bal} балів.`, balance: bal }); }
      const active = await db.query('SELECT COUNT(*)::int AS n FROM bonus_vouchers WHERE user_id = $1 AND kind <> \'prize\' AND used_at IS NULL AND NOT refunded AND expires_at > NOW()', [account.user.id]);
      if (active.rows[0].n >= 10) { await db.query('ROLLBACK'); return res.status(409).json({ success: false, message: 'У вас уже 10 невикористаних годин — спершу зіграйте їх.' }); }
      const code = await freeVoucherCode(db);
      const ins = await db.query(`INSERT INTO bonus_vouchers (user_id, kind, points, code, expires_at, hours) VALUES ($1, $2, $3, $4, NOW() + ($5 || ' days')::interval, $6) RETURNING *`,
        [account.user.id, r.kind, cost, code, String(VOUCHER_DAYS), hours]);
      v = voucherOut(ins.rows[0]);
      await addBonusTx(db, account.user.id, -cost, 'redeem', null, `Обмін на «${lbl}» · код ${code}`);
      await db.query('COMMIT');
    } catch (e) {
      try { await db.query('ROLLBACK'); } catch (_) { /* вже відкочено */ }
      throw e;
    } finally {
      db.release();
    }
    res.json({ success: true, voucher: v, balance: await bonusBalance(pool, account.user.id) });
  } catch (e) {
    console.error('bonus/redeem:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});

// Новий клієнт прийшов за посиланням друга: запамʼятовуємо, хто запросив
app.post('/api/bonus/referral', async (req, res) => {
  try {
    if (!authOrigin(req, res)) return;
    const account = await requireAccount(req, res);
    if (!account) return;
    const u = account.user;
    const code = String((req.body && req.body.code) || '').trim().toUpperCase();
    if (!/^[A-Z0-9]{4,12}$/.test(code)) return res.status(400).json({ success: false, message: 'Некоректний код.' });
    if (u.referred_by) return res.json({ success: true, applied: false, reason: 'already' });

    const inviter = (await pool.query('SELECT * FROM users WHERE ref_code = $1', [code])).rows[0];
    if (!inviter) return res.json({ success: true, applied: false, reason: 'unknown' });
    if (inviter.id === u.id) return res.json({ success: true, applied: false, reason: 'self' });
    const tail = phoneTail(u.phone);
    if (tail && tail === phoneTail(inviter.phone)) return res.json({ success: true, applied: false, reason: 'self' });

    // Лише для нових акаунтів, які ще не бронювали
    const fresh = (Date.now() - new Date(u.created_at).getTime()) < 3 * 86400000;
    const booked = await pool.query('SELECT 1 FROM bookings WHERE user_id = $1 LIMIT 1', [u.id]);
    if (!fresh || booked.rows.length) return res.json({ success: true, applied: false, reason: 'old' });

    const r = await pool.query(
      `UPDATE users SET referred_by = $1, referral_state = 'pending' WHERE id = $2 AND referred_by IS NULL RETURNING id`, [inviter.id, u.id]);
    res.json({ success: true, applied: !!r.rows[0], inviter: firstName(inviter.name), bonus: BONUS.referral });
  } catch (e) {
    console.error('bonus/referral:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});

// Адмін: клієнт не прийшов — балів за гру не буде, списані бали повертаються
app.post('/api/admin/booking/noshow', async (req, res) => {
  try {
    if (!authOrigin(req, res)) return;
    const account = await requireSiteAdmin(req, res);
    if (!account) return;
    const id = bookingIdFrom(req.body);
    if (!id) return res.status(400).json({ success: false, message: 'Некоректне бронювання.' });
    const r = await pool.query(`UPDATE bookings SET bonus_state = 'noshow' WHERE id = $1 AND COALESCE(bonus_state, 'new') IN ('new', 'guest') RETURNING *`, [id]);
    const b = r.rows[0];
    if (!b) return res.status(409).json({ success: false, message: 'Бали за цю гру вже нараховані або гру вже позначено.' });
    await addNoshow(b);
    await refundBookingBonus(b);
    tellGroup(`🚫 #${id} (${b.name}, ${fmtDate(b.booking_date)} ${b.booking_time}) — не прийшов. Позначив ${adminWho(account)}`);
    res.json({ success: true });
  } catch (e) {
    console.error('admin/noshow:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});

// Адмін: нарахувати або списати бали вручну (подарунок, виправлення)
app.post('/api/admin/bonus/adjust', async (req, res) => {
  try {
    if (!authOrigin(req, res)) return;
    const account = await requireSiteAdmin(req, res);
    if (!account) return;
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const userId = /^\d{1,9}$/.test(String(b.userId)) ? Number(b.userId) : null;
    const amount = Number(b.amount);
    const reason = String(b.reason ?? '').replace(/[\u0000-\u001F\u007F]/g, ' ').trim().slice(0, 150);
    if (!userId) return res.status(400).json({ success: false, message: 'Некоректний клієнт.' });
    if (!Number.isInteger(amount) || amount === 0 || Math.abs(amount) > 100000) {
      return res.status(400).json({ success: false, message: 'Вкажіть ціле число балів (наприклад 50 або -50).' });
    }
    if (reason.length < 2) return res.status(400).json({ success: false, message: 'Вкажіть причину.' });

    const db = await pool.connect();
    let balance;
    let user;
    try {
      await db.query('BEGIN');
      user = (await db.query('SELECT * FROM users WHERE id = $1 FOR UPDATE', [userId])).rows[0];
      if (!user) { await db.query('ROLLBACK'); return res.status(404).json({ success: false, message: 'Клієнта не знайдено.' }); }
      const bal = await bonusBalance(db, userId);
      if (bal + amount < 0) {
        await db.query('ROLLBACK');
        return res.status(400).json({ success: false, message: `На рахунку лише ${bal} балів.` });
      }
      await addBonusTx(db, userId, amount, 'admin', null, `${reason} (${adminWho(account)})`);
      await db.query('COMMIT');
      balance = bal + amount;
    } catch (e) {
      try { await db.query('ROLLBACK'); } catch (_) { /* вже відкочено */ }
      throw e;
    } finally {
      db.release();
    }
    if (amount > 0) tellUser(user, `🎁 Вам нараховано ${amount} балів у LEVEL VR CLUB: ${reason}. На рахунку: ${balance}.`);
    res.json({ success: true, balance });
  } catch (e) {
    console.error('admin/bonus:', e.message);
    res.status(500).json({ success: false, message: 'Помилка сервера.' });
  }
});

app.use((err, req, res, next) => {
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ success: false, message: 'Запит занадто великий.' });
  }
  if (err instanceof SyntaxError && 'body' in err) {
    return res.status(400).json({ success: false, message: 'Некоректний запит.' });
  }
  console.error(err);
  res.status(500).json({ success: false, message: 'Помилка сервера.' });
});