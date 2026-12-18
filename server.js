// Скидкомёт — маленький сервер: отдаёт сайт из public/, проксирует API с кэшем
// и (если указан токен) работает как Telegram-бот с уведомлениями.
// Запуск: node server.js  →  http://localhost:5173
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 5173;
const CONFIG_FILE = path.join(__dirname, 'config.json');
const DATA_FILE = path.join(__dirname, 'data.json');
let config = {};
try { config = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch {}

// CheapShark просит указывать понятный User-Agent своего приложения.
const USER_AGENT = process.env.APP_USER_AGENT || config.userAgent || 'Skidkomet/0.1 (prototype)';
const rawToken = process.env.TELEGRAM_BOT_TOKEN || config.telegramBotToken || '';
const TG_TOKEN = rawToken.startsWith('ВСТАВЬ') ? '' : rawToken; // в config.json ещё заглушка из примера
const CHECK_EVERY_MIN = +(config.checkEveryMinutes || 30);
const CHEAPSHARK = 'https://www.cheapshark.com/api/1.0';
const GAMERPOWER = 'https://www.gamerpower.com/api';
const MAIN_STORES = '1,7,25,11,15,3'; // Steam, GOG, Epic, Humble, Fanatical, GMG

const cache = new Map();
async function cachedJson(url, ttlMs) {
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < ttlMs) return hit.data;
  try {
    const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' }, signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`${res.status} от ${new URL(url).host}`);
    const data = await res.json();
    cache.set(url, { at: Date.now(), data });
    return data;
  } catch (e) {
    // Сервис данных завис или недоступен: лучше показать прошлые цены, чем ошибку
    if (hit) return hit.data;
    throw e;
  }
}

const MIN = 60 * 1000;
const getStores = () => cachedJson(`${CHEAPSHARK}/stores`, 24 * 60 * MIN);
const getRates = () => cachedJson('https://open.er-api.com/v6/latest/USD', 6 * 60 * MIN);
const getGiveaways = () => cachedJson(`${GAMERPOWER}/giveaways?platform=pc&type=game&sort-by=date`, 15 * MIN);
const getGames = (ids) => cachedJson(`${CHEAPSHARK}/games?ids=${encodeURIComponent(ids)}`, 10 * MIN);

// ---------- Хранилище подписчиков (обычный JSON-файл) ----------
// users: { [код с сайта]: { chatId, watch: [{id,title,target}], cur, prefs, notified: {gameID: цена} } }
let db = { users: {}, seen: { giveaways: [], deals: [] } };
try { db = { ...db, ...JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')) }; } catch {}
let saveTimer;
function saveDb() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => fs.writeFile(DATA_FILE, JSON.stringify(db, null, 2), () => {}), 300);
}
const userByChat = (chatId) => Object.entries(db.users).find(([, u]) => u.chatId === chatId);
const DEFAULT_PREFS = { giveaways: true, deals: true, watch: true };

// ---------- Telegram ----------
let botName = '';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const esc = (s) => String(s ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const dealUrl = (id) => 'https://www.cheapshark.com/redirect?dealID=' + encodeURIComponent(decodeURIComponent(id));

async function tg(method, body = {}) {
  const r = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const j = await r.json();
  if (!j.ok) throw new Error(j.description || 'ошибка Telegram');
  return j.result;
}
const send = (chatId, text, extra = {}) =>
  tg('sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true, ...extra })
    .catch((e) => console.error('Telegram: не отправилось', chatId, e.message));

async function money(usd, cur = 'RUB') {
  let rate = 1;
  try { rate = (await getRates()).rates[cur] || 1; } catch { cur = 'USD'; }
  if (+usd === 0) return 'бесплатно';
  const digits = ['USD', 'EUR', 'BYN'].includes(cur) ? 2 : 0;
  return new Intl.NumberFormat('ru-RU', { style: 'currency', currency: cur, currencyDisplay: 'narrowSymbol', minimumFractionDigits: digits, maximumFractionDigits: digits }).format(usd * rate);
}

const PREF_NAMES = { giveaways: '🎁 Раздачи', deals: '🔥 Крупные скидки', watch: '👀 Мой список' };
const prefsKeyboard = (prefs) => ({
  inline_keyboard: Object.keys(PREF_NAMES).map((k) => [{ text: `${prefs[k] ? '✅' : '⬜'} ${PREF_NAMES[k]}`, callback_data: 'toggle:' + k }]),
});

async function handleUpdate(u) {
  if (u.callback_query) {
    const q = u.callback_query;
    const found = userByChat(q.message.chat.id);
    if (found && q.data.startsWith('toggle:')) {
      const user = found[1], key = q.data.slice(7);
      user.prefs = { ...DEFAULT_PREFS, ...user.prefs, [key]: !(user.prefs || DEFAULT_PREFS)[key] };
      saveDb();
      await tg('editMessageReplyMarkup', { chat_id: q.message.chat.id, message_id: q.message.message_id, reply_markup: prefsKeyboard(user.prefs) }).catch(() => {});
    }
    return tg('answerCallbackQuery', { callback_query_id: q.id }).catch(() => {});
  }
  const msg = u.message;
  if (!msg?.text) return;
  const chatId = msg.chat.id;
  const [cmd, arg] = msg.text.trim().split(/\s+/);

  if (cmd === '/start' && arg) {
    const old = userByChat(chatId);
    if (old && old[0] !== arg) delete db.users[old[0]];
    const user = (db.users[arg] ||= { watch: [], cur: 'RUB', notified: {} });
    user.chatId = chatId;
    user.prefs = { ...DEFAULT_PREFS, ...user.prefs };
    saveDb();
    await send(chatId, '✅ <b>Скидкомёт подключён!</b>\n\nБуду присылать сюда уведомления. Выбери, о чём сообщать:', { reply_markup: prefsKeyboard(user.prefs) });
    // Сразу показываем, что раздают прямо сейчас
    try {
      const list = (await getGiveaways()).slice(0, 5);
      if (list.length) await send(chatId, '🎁 <b>Сейчас раздают бесплатно:</b>\n\n' + list.map((g) => `• <a href="${g.open_giveaway_url}">${esc(g.title.replace(/ Giveaway$/i, ''))}</a> — ${esc(g.platforms)}`).join('\n'));
    } catch {}
    return;
  }
  if (cmd === '/start') return send(chatId, 'Привет! Чтобы получать уведомления, открой сайт Скидкомёта и нажми «Подключить Telegram».');

  const found = userByChat(chatId);
  if (!found) return send(chatId, 'Сначала подключись через сайт: кнопка «Подключить Telegram».');
  const [code, user] = found;

  if (cmd === '/settings') return send(chatId, 'О чём сообщать:', { reply_markup: prefsKeyboard({ ...DEFAULT_PREFS, ...user.prefs }) });
  if (cmd === '/list') {
    if (!user.watch.length) return send(chatId, 'В твоём списке пока пусто. Добавь игры на сайте: открой игру и нажми «Следить за ценой».');
    let data = {};
    try { data = await getGames(user.watch.map((w) => w.id).join(',')); } catch {}
    const lines = await Promise.all(user.watch.map(async (w) => {
      const best = bestDeal(data[w.id]);
      return `• <b>${esc(w.title)}</b>: сейчас ${best ? await money(best.price, user.cur) : '—'}, жду ≤ ${await money(w.target, user.cur)}`;
    }));
    return send(chatId, '👀 <b>Мой список</b>\n\n' + lines.join('\n'));
  }
  if (cmd === '/stop') {
    delete db.users[code];
    saveDb();
    return send(chatId, 'Готово, уведомлений больше не будет. Подключиться снова можно на сайте.');
  }
  return send(chatId, 'Команды:\n/list — мой список и текущие цены\n/settings — какие уведомления присылать\n/stop — отключить уведомления');
}

async function pollTelegram() {
  let offset = 0;
  for (;;) {
    try {
      const updates = await tg('getUpdates', { offset, timeout: 30 });
      for (const u of updates) {
        offset = u.update_id + 1;
        await handleUpdate(u).catch((e) => console.error('Telegram:', e.message));
      }
    } catch (e) {
      console.error('Telegram:', e.message);
      await sleep(5000);
    }
  }
}

// ---------- Проверка скидок и раздач ----------
const bestDeal = (g) => g?.deals?.reduce((a, d) => (+d.price < +a.price ? d : a), g.deals[0]);
const subscribers = (pref) => Object.values(db.users).filter((u) => u.chatId && { ...DEFAULT_PREFS, ...u.prefs }[pref]);

async function checkGiveaways() {
  const list = await getGiveaways();
  const firstRun = !db.seen.giveaways.length;
  const fresh = list.filter((g) => !db.seen.giveaways.includes(g.id));
  db.seen.giveaways = list.map((g) => g.id);
  if (firstRun || !fresh.length) return;
  for (const user of subscribers('giveaways')) {
    for (const g of fresh.slice(0, 5)) {
      const worth = parseFloat(String(g.worth).replace('$', ''));
      await send(user.chatId, `🎁 <b>Новая раздача!</b>\n\n<b>${esc(g.title.replace(/ Giveaway$/i, ''))}</b>\n${esc(g.platforms)}${worth > 0 ? `\nОбычно стоит ${await money(worth, user.cur)}` : ''}${g.end_date && g.end_date !== 'N/A' ? `\nДо ${new Date(g.end_date.replace(' ', 'T')).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' })}` : ''}\n\n<a href="${g.open_giveaway_url}">Забрать бесплатно →</a>`);
    }
  }
}

async function checkDeals() {
  // Только по-настоящему крупные скидки на хорошие игры, чтобы не спамить
  const deals = await cachedJson(`${CHEAPSHARK}/deals?storeID=${MAIN_STORES}&sortBy=Recent&pageSize=60&onSale=1`, 10 * MIN);
  const good = deals.filter((d) => +d.savings >= 75 && +d.steamRatingPercent >= 80 && +d.steamRatingCount >= 1000);
  const firstRun = !db.seen.deals.length;
  const fresh = good.filter((d) => !db.seen.deals.includes(d.gameID));
  db.seen.deals = [...new Set([...good.map((d) => d.gameID), ...db.seen.deals])].slice(0, 500);
  if (firstRun || !fresh.length) return;
  const stores = Object.fromEntries((await getStores().catch(() => [])).map((s) => [s.storeID, s.storeName]));
  for (const user of subscribers('deals')) {
    const lines = await Promise.all(fresh.slice(0, 8).map(async (d) =>
      `• <b>${esc(d.title)}</b> −${Math.round(d.savings)}%: ${await money(d.salePrice, user.cur)} <s>${await money(d.normalPrice, user.cur)}</s> в ${esc(stores[d.storeID] || 'магазине')} · <a href="${dealUrl(d.dealID)}">купить</a>`));
    await send(user.chatId, '🔥 <b>Новые крупные скидки</b>\n\n' + lines.join('\n'));
  }
}

async function checkWatchlists() {
  const users = subscribers('watch').filter((u) => u.watch?.length);
  const ids = [...new Set(users.flatMap((u) => u.watch.map((w) => w.id)))];
  if (!ids.length) return;
  const data = {};
  for (let i = 0; i < ids.length; i += 25) Object.assign(data, await getGames(ids.slice(i, i + 25).join(',')));
  const stores = Object.fromEntries((await getStores().catch(() => [])).map((s) => [s.storeID, s.storeName]));
  for (const user of users) {
    user.notified ||= {};
    for (const w of user.watch) {
      const best = bestDeal(data[w.id]);
      if (!best) continue;
      if (+best.price <= +w.target && user.notified[w.id] !== best.price) {
        user.notified[w.id] = best.price;
        await send(user.chatId, `🎯 <b>Цена дошла!</b>\n\n<b>${esc(w.title)}</b> ${+best.price === 0 ? 'сейчас бесплатно' : 'сейчас стоит ' + await money(best.price, user.cur)} в ${esc(stores[best.storeID] || 'магазине')}.\nТы ждал ≤ ${await money(w.target, user.cur)}.\n\n<a href="${dealUrl(best.dealID)}">Купить →</a>`);
      } else if (+best.price > +w.target) {
        delete user.notified[w.id]; // цена снова выросла — в следующий раз сообщим заново
      }
    }
  }
}

async function runChecks() {
  for (const [name, fn] of [['раздачи', checkGiveaways], ['скидки', checkDeals], ['мой список', checkWatchlists]]) {
    try { await fn(); } catch (e) { console.error(`Проверка (${name}):`, e.message); }
  }
  saveDb();
}

// ---------- HTTP ----------
const routes = {
  '/api/stores': getStores,
  '/api/deals': (q) => {
    const p = new URLSearchParams({
      pageSize: '36',
      sortBy: q.get('sort') || 'Deal Rating',
      storeID: q.get('stores') || MAIN_STORES,
      onSale: '1',
    });
    if (q.get('max')) p.set('upperPrice', q.get('max'));
    return cachedJson(`${CHEAPSHARK}/deals?${p}`, 10 * MIN);
  },
  '/api/search': (q) => cachedJson(`${CHEAPSHARK}/games?${new URLSearchParams({ title: q.get('q') || '', limit: '20' })}`, 10 * MIN),
  '/api/game': (q) => cachedJson(`${CHEAPSHARK}/games?id=${encodeURIComponent(q.get('id') || '')}`, 10 * MIN),
  '/api/games': (q) => getGames(q.get('ids') || ''),
  '/api/giveaways': getGiveaways,
  '/api/rates': getRates,
  '/api/tg/status': async (q) => ({ enabled: !!botName, bot: botName, linked: !!db.users[q.get('code')]?.chatId }),
  // Сайт присылает свой список отслеживания и валюту, чтобы бот знал, за чем следить
  '/api/tg/sync': async (q, body) => {
    const code = String(body.code || '');
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(code)) throw new Error('Неверный код');
    const user = (db.users[code] ||= { watch: [], notified: {} });
    user.cur = String(body.cur || 'RUB').slice(0, 3);
    user.watch = (Array.isArray(body.watch) ? body.watch : []).slice(0, 100)
      .map((w) => ({ id: String(w.id), title: String(w.title).slice(0, 200), target: +w.target || 0 }));
    saveDb();
    return { ok: true, linked: !!user.chatId };
  },
};

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => { raw += c; if (raw.length > 100000) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(raw || '{}')); } catch { resolve({}); } });
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const route = routes[url.pathname];
  if (route) {
    try {
      const body = req.method === 'POST' ? await readBody(req) : {};
      const data = await route(url.searchParams, body);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(data));
    } catch (e) {
      res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }
  const file = path.join(__dirname, 'public', url.pathname === '/' ? 'index.html' : path.normalize(url.pathname));
  if (!file.startsWith(path.join(__dirname, 'public'))) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
    res.end(buf);
  });
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') console.log(`Скидкомёт уже запущен: http://localhost:${PORT}`);
  else console.error(e);
  process.exit(e.code === 'EADDRINUSE' ? 0 : 1);
});

server.listen(PORT, async () => {
  console.log(`Скидкомёт: http://localhost:${PORT}`);
  console.log('Не закрывай это окно: без него сайт и бот перестанут работать.\n');
  if (!TG_TOKEN) return console.log('Telegram-бот выключен: вставь токен от @BotFather в config.json и запусти ярлык заново (см. README.md).');
  try {
    botName = (await tg('getMe')).username;
    await tg('setMyCommands', { commands: [
      { command: 'list', description: 'Мой список и текущие цены' },
      { command: 'settings', description: 'Какие уведомления присылать' },
      { command: 'stop', description: 'Отключить уведомления' },
    ] }).catch(() => {});
    console.log(`Telegram-бот @${botName} работает. Проверка скидок каждые ${CHECK_EVERY_MIN} мин.`);
    pollTelegram();
    setTimeout(runChecks, 15 * 1000);
    setInterval(runChecks, CHECK_EVERY_MIN * MIN);
  } catch (e) {
    console.error('Telegram-бот не запустился:', e.message, '— проверь токен в config.json');
  }
});
