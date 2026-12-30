// Облачный сторож билетов GSPD (ticketscloud): проверяет наличие билетов на
// танцпол, шлёт уведомления в Telegram и обрабатывает команды бота.
// Запускается на GitHub Actions по cron */5 (UTC). Секрет: BOT_TOKEN.
const fs = require('fs');

const CHAT_ID = 1288350840;
const WIDGET_TOKEN = 'eyJhbGciOiJIUzI1NiIsImlzcyI6InRpY2tldHNjbG91ZC5ydSIsInR5cCI6IkpXVCJ9.eyJwIjoiNjlkN2I0Mjg1ZjVhM2IyZThmZmVjNGU0In0.u-tzsSeW454XvyrvTuk8YB86d1ewHL7wR2TdkcP3qUc';
const EVENT_ID = '6af4659f219fe545aebce0fb';
const API_URL = 'https://ticketscloud.com/v1/services/widget';
const WIDGET_URL = `https://ticketscloud.com/v1/widgets/common?token=${WIDGET_TOKEN}&lang=ru&event=${EVENT_ID}&s=1`;
// Тихие часы (МСК): 04–05 и 07–09. В остальных часах пингуем по часовой стрелке,
// проверки при этом идут каждые 5 минут (задаёт cron в workflow).
const QUIET_HOURS_MSK = [4, 5, 7, 8, 9];
const STATE_FILE = 'state.json';

const BOT_TOKEN = process.env.BOT_TOKEN;
if (!BOT_TOKEN) {
  console.error('BOT_TOKEN is not set');
  process.exit(1);
}

const STATE_DEFAULT = { offset: null, notify_enabled: true, last_free: 0, last_notify_at: 0 };

function loadState() {
  try {
    return { ...STATE_DEFAULT, ...JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) };
  } catch {
    return { ...STATE_DEFAULT };
  }
}

function saveState(state) {
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

async function tg(method, params) {
  const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params || {}),
  });
  const j = await res.json();
  if (!j.ok) throw new Error(`tg ${method}: ${j.description}`);
  return j.result;
}

async function fetchSets() {
  const res = await fetch(API_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Requested-With': 'XMLHttpRequest',
      Authorization: `token ${WIDGET_TOKEN}`,
    },
    body: JSON.stringify({ event: EVENT_ID }),
  });
  if (!res.ok) throw new Error(`ticketscloud HTTP ${res.status}`);
  return (await res.json()).sets;
}

const isDance = (s) => /танцпол/i.test(s.name || '');
const fmtPrice = (s) => {
  const p = s.prices && s.prices[0];
  return p ? `${Math.round(Number(p.full))} ₽` : 'цена неизвестна';
};

function fmtReport(sets, now) {
  const stamp = new Intl.DateTimeFormat('ru-RU', {
    timeZone: 'Europe/Moscow',
    day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit',
  }).format(now);
  const lines = [`🎟 GSPD — наличие билетов (проверено ${stamp} МСК)`];
  for (const s of Object.values(sets).sort((a, b) => (a.pos || 0) - (b.pos || 0))) {
    const v = s.amount_vacant || 0;
    lines.push(v > 0
      ? `✅ ${s.name}: ${v} шт — ${fmtPrice(s)} (из ${s.amount})`
      : `❌ ${s.name}: нет в продаже (0 из ${s.amount})`);
  }
  return lines.join('\n');
}

function fmtNotify(sets) {
  const free = danceVacant(sets);
  const others = Object.values(sets)
    .filter((s) => !isDance(s) && (s.amount_vacant || 0) > 0)
    .map((s) => `${s.name} — ${s.amount_vacant} шт (${fmtPrice(s)})`);
  const lines = [
    `🎟 Билеты на танцпол GSPD появились в продаже! Свободных мест: ${free}`,
    `Купить: ${WIDGET_URL}`,
  ];
  if (others.length) lines.push('', 'Также в наличии:', ...others);
  return lines.join('\n');
}

function danceVacant(sets) {
  return Object.values(sets).filter(isDance).reduce((n, s) => n + (s.amount_vacant || 0), 0);
}

const HELP = [
  'Команды:',
  '/check — проверить наличие билетов прямо сейчас',
  '/stop — остановить уведомления о танцполе',
  '/go — возобновить уведомления',
  '/help — эта справка',
].join('\n');

(async () => {
  const manual = process.env.GITHUB_EVENT_NAME === 'workflow_dispatch';
  const state = loadState();
  const now = new Date();
  const sets = await fetchSets();
  let dirty = false;
  let maxId = 0;

  // Команды бота
  const params = state.offset != null ? { offset: state.offset } : {};
  for (const u of await tg('getUpdates', params)) {
    if ((u.update_id || 0) > maxId) maxId = u.update_id;
    const m = u.message;
    if (!m || m.chat.id !== CHAT_ID || !m.text) continue;
    const cmd = m.text.trim().split(/\s+/)[0].toLowerCase();
    try {
      if (cmd === '/check') {
        await tg('sendMessage', { chat_id: CHAT_ID, text: fmtReport(sets, now) });
      } else if (cmd === '/stop') {
        state.notify_enabled = false;
        dirty = true;
        await tg('sendMessage', { chat_id: CHAT_ID, text: '⏸ Уведомления остановлены. Возобновить: /go' });
      } else if (cmd === '/go') {
        state.notify_enabled = true;
        state.last_free = 0;
        state.last_notify_at = 0;
        dirty = true;
        await tg('sendMessage', { chat_id: CHAT_ID, text: '▶️ Уведомления возобновлены: пинг сразу при появлении билетов на танцпол и раз в час, пока доступны. Тихие часы: 04–06 и 07–10 МСК.' });
      } else {
        await tg('sendMessage', { chat_id: CHAT_ID, text: HELP });
      }
    } catch (e) {
      console.error(`command ${cmd} failed:`, e.message);
    }
  }

  // Уведомления: сразу при появлении или изменении количества билетов,
  // дальше раз в час, пока доступны. В тихие часы факт просто фиксируем —
  // ближайший разрешённый час напомнит о доступных билетах.
  const mskHour = (now.getUTCHours() + 3) % 24;
  const free = danceVacant(sets);
  const lastFree = state.last_free || 0;
  const lastNotify = state.last_notify_at || 0;
  if (state.notify_enabled && free > 0 && !QUIET_HOURS_MSK.includes(mskHour) &&
      (free !== lastFree || now.getTime() - lastNotify >= 55 * 60 * 1000)) {
    await tg('sendMessage', { chat_id: CHAT_ID, text: fmtNotify(sets) });
    state.last_free = free;
    state.last_notify_at = now.getTime();
    dirty = true;
    console.log(`NOTIFIED: ${free} dance floor tickets`);
  } else if (free !== lastFree) {
    state.last_free = free;
    dirty = true;
    console.log(`dance floor: ${free} (без уведомления${QUIET_HOURS_MSK.includes(mskHour) ? ', тихий час' : ''})`);
  }

  // Ручной запуск из Actions — контрольный отчёт
  if (manual) {
    await tg('sendMessage', { chat_id: CHAT_ID, text: `✅ Облачная проверка работает.\n\n${fmtReport(sets, now)}` });
    console.log('manual dispatch: status sent');
  }

  if (maxId > 0) {
    state.offset = maxId + 1; // следующий запуск подтвердит обработанные апдейты
    dirty = true;
  }
  if (dirty) saveState(state);
})().catch((e) => {
  console.error('FATAL:', e.message);
  process.exit(1);
});
