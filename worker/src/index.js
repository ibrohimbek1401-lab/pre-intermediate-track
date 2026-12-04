/**
 * Pre-Intermediate Track — API + Telegram bot (Cloudflare Worker + D1)
 *
 * Secrets (wrangler secret put):  BOT_TOKEN, TEACHER_CODE, WEBHOOK_SECRET
 * Vars (wrangler.toml):           APP_URL
 *
 * API:
 *   GET  /api/student/:code   [U]    → oʻquvchi maʼlumoti (yoki null)
 *   PUT  /api/student/:code   [U]    → progressni saqlash (feedback maydonlari serverda qoladi)
 *   POST /api/unbind          [T]    → { code } — kodni Telegram akkauntdan ajratish
 *   [U] = "X-TG-Init" header (Telegram initData) — server imzoni tekshiradi;
 *         kod birinchi saqlagan Telegram akkauntga bogʻlanadi, boshqa akkaunt kira olmaydi
 *   GET  /api/students        [T]    → barcha oʻquvchilar
 *   POST /api/feedback        [T]    → { code, day, text }
 *   GET  /api/settings               → { teacherMessage, quote, materials, topics }
 *   PUT  /api/settings        [T]    → { teacherMessage?, quote?, materials?, topics? }   topics = { "7": "Yangi nom" }   materials = { "1": "matn/havolalar", ... }
 *   cron 15:00 UTC (20:00 Toshkent)  → bugun topshirmaganlarga eslatma
 *   POST /tg/:WEBHOOK_SECRET         → Telegram webhook
 *   [T] = "X-Teacher-Code" header talab qilinadi
 */

const TOPICS = [
  'Present Simple & daily routines','Present Continuous','Present Simple vs Continuous','Past Simple (regular verbs)',
  'Past Simple (irregular verbs)','Past Continuous','Used to','Countable & Uncountable nouns',
  'Some / Any / Much / Many','Comparatives','Superlatives','Future: will',
  'Future: be going to','Present Continuous for plans','Present Perfect: experiences','Present Perfect: just / already / yet',
  'Present Perfect vs Past Simple','For & Since','Can / Could / Be able to','Must / Have to',
  'Should — giving advice','Zero Conditional','First Conditional','Second Conditional',
  'Passive Voice (present)','Passive Voice (past)','Gerunds & Infinitives','Relative clauses',
  'Reported speech','Question tags','Everyday phrasal verbs','Adverbs of frequency & manner',
  'Articles: a / an / the','Prepositions of time & place','Review: all tenses','Final review & progress check'
];
const CODE_RE = /^PI\d{3,4}$/;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,PUT,POST,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type,X-Teacher-Code,X-TG-Init'
};
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS } });
const esc = s => String(s ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const isTeacher = (req, env) => !!env.TEACHER_CODE && req.headers.get('X-Teacher-Code') === env.TEACHER_CODE;

/* ---------- Telegram initData imzosini tekshirish ---------- */
const enc = new TextEncoder();
const hmac = async (key, data) => {
  const k = await crypto.subtle.importKey('raw', typeof key === 'string' ? enc.encode(key) : key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return crypto.subtle.sign('HMAC', k, enc.encode(data));
};
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
/** Toʻgʻri boʻlsa Telegram user obyektini, aks holda null qaytaradi */
async function tgUserFrom(req, env) {
  const init = req.headers.get('X-TG-Init');
  if (!init || !env.BOT_TOKEN) return null;
  const p = new URLSearchParams(init);
  const hash = p.get('hash'); if (!hash) return null;
  p.delete('hash');
  const dcs = [...p.entries()].map(([k, v]) => `${k}=${v}`).sort().join('\n');
  const secret = await hmac('WebAppData', env.BOT_TOKEN);
  if (hex(await hmac(secret, dcs)) !== hash) return null;
  if (Date.now() / 1000 - Number(p.get('auth_date') || 0) > 30 * 86400) return null; // 30 kundan eski
  try { const u = JSON.parse(p.get('user') || 'null'); return u && u.id ? u : null; } catch (e) { return null; }
}
const NOT_TG = () => json({ error: 'telegram_required' }, 401);
const BOUND = () => json({ error: 'bound_to_other' }, 403);

/* ---------- D1 ---------- */
async function getStudent(env, code) {
  const r = await env.DB.prepare('SELECT data FROM students WHERE code = ?').bind(code).first();
  return r ? JSON.parse(r.data) : null;
}
async function putStudent(env, st) {
  await env.DB.prepare('INSERT INTO students (code, data, updated) VALUES (?1, ?2, ?3) ON CONFLICT(code) DO UPDATE SET data = ?2, updated = ?3')
    .bind(st.code, JSON.stringify(st), Date.now()).run();
}
async function getSetting(env, k, def = '') {
  const r = await env.DB.prepare('SELECT v FROM settings WHERE k = ?').bind(k).first();
  return r ? r.v : def;
}
async function setSetting(env, k, v) {
  await env.DB.prepare('INSERT INTO settings (k, v) VALUES (?1, ?2) ON CONFLICT(k) DO UPDATE SET v = ?2').bind(k, v).run();
}
/** Oʻqituvchi oʻzgartirgan mavzu nomlari (boʻlmasa standart TOPICS) */
async function topicsOf(env) {
  let t = {}; try { t = JSON.parse(await getSetting(env, 'topics', '{}')); } catch (e) {}
  return d => t[d] || TOPICS[d - 1] || '';
}
async function teacherChats(env) {
  const { results } = await env.DB.prepare('SELECT chat_id FROM teachers').all();
  return results.map(r => r.chat_id);
}

/* ---------- Telegram ---------- */
async function tg(env, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  return r.json().catch(() => ({}));
}
/** Har 10 daqiqada oʻzgaradigan ?v= — Telegram (ayniqsa Mac) eski sahifani keshdan olmasin */
const appUrl = (env, teacher = false) =>
  env.APP_URL + '?' + (teacher ? 'mode=teacher&' : '') + 'v=' + Math.floor(Date.now() / 600000);
const appButton = (env, text = '📚 Ilovani ochish', teacher = false) =>
  ({ inline_keyboard: [[{ text, web_app: { url: appUrl(env, teacher) } }]] });

async function notifyTeachers(env, st, day) {
  const l = st.lessons[day];
  const note = (l.note || '').trim();
  const topic = await topicsOf(env);
  const text =
    `✅ <b>${esc(st.name)}</b> (${esc(st.code)}) — <b>Day ${day}</b> topshirildi\n` +
    `📘 ${esc(topic(day))}\n` +
    `📈 Progress: ${Object.values(st.lessons).filter(x => x.submittedAt).length}/36\n\n` +
    (note ? `✍️ ${esc(note.slice(0, 1500))}${note.length > 1500 ? '…' : ''}` : '<i>Izoh/havola qoldirilmagan</i>');
  for (const chat_id of await teacherChats(env)) {
    await tg(env, 'sendMessage', { chat_id, text, parse_mode: 'HTML', disable_web_page_preview: true,
      reply_markup: appButton(env, '💬 Izoh yozish', true) });
  }
}

/* ---------- Kunlik eslatma ---------- */
const TZ_MS = 5 * 3600e3; // Toshkent UTC+5
const tzDay = ts => new Date(ts + TZ_MS).toISOString().slice(0, 10);
function streakOf(st, now) {
  const days = new Set(Object.values(st.lessons || {}).filter(l => l.submittedAt).map(l => tzDay(l.submittedAt)));
  let t = now; if (!days.has(tzDay(t))) t -= 864e5;
  let n = 0; while (days.has(tzDay(t))) { n++; t -= 864e5; }
  return n;
}
async function sendReminders(env) {
  const now = Date.now(), today = tzDay(now);
  const { results } = await env.DB.prepare('SELECT data FROM students').all();
  let sent = 0;
  const topic = await topicsOf(env);
  for (const r of results) {
    const st = JSON.parse(r.data);
    if (!st.tgId) continue;
    const ls = st.lessons || {};
    const done = Object.values(ls).filter(l => l.submittedAt);
    if (done.length >= 36) continue;                                       // kursni tugatgan
    if (done.some(l => tzDay(l.submittedAt) === today)) continue;          // bugun topshirgan
    if (st.lastActive && now - st.lastActive > 14 * 864e5) continue;       // 2 haftadan beri kirmagan — bezovta qilmaymiz
    let cur = 1; while (cur < 36 && ls[cur]?.submittedAt) cur++;
    const streak = streakOf(st, now);
    const text =
      `⏰ <b>${esc((st.name || '').split(' ')[0])}</b>, bugungi uy vazifasi hali topshirilmadi!\n\n` +
      `📘 <b>Day ${cur}</b> · ${esc(topic(cur))}\n` +
      (streak ? `🔥 Streak: <b>${streak}</b> kun — uzib qoʻymang!` : `💪 Bugun boshlang — 6 ta vazifa, bir necha daqiqa.`) +
      `\n\n<i>Submit your homework to unlock the next day.</i>`;
    const res = await tg(env, 'sendMessage', { chat_id: st.tgId, text, parse_mode: 'HTML', reply_markup: appButton(env, '📖 Darsni ochish') });
    if (res.ok) sent++;
  }
  return sent;
}

/* Mijozdan kelgan oʻquvchi maʼlumotini serverdagisi bilan birlashtirish */
function mergeStudent(server, client) {
  const out = { ...(server || {}), ...client, lessons: {} };
  if (server && server.createdAt) out.createdAt = Math.min(server.createdAt, client.createdAt || Infinity);
  const days = new Set([...Object.keys(server?.lessons || {}), ...Object.keys(client.lessons || {})]);
  const newlySubmitted = [];
  for (const d of days) {
    const s = server?.lessons?.[d], c = client.lessons?.[d];
    if (s?.submittedAt) {                         // topshirilgan dars oʻzgarmaydi
      out.lessons[d] = { ...s };
    } else if (c) {
      out.lessons[d] = { ...c, feedback: s?.feedback || '', feedbackAt: s?.feedbackAt || null };
      if (c.submittedAt) newlySubmitted.push(+d);
    } else out.lessons[d] = { ...s };
  }
  return { st: out, newlySubmitted };
}

/* ---------- Kirish soʻrovlari ---------- */
const isTeacherChat = async (env, id) =>
  !!(await env.DB.prepare('SELECT 1 FROM teachers WHERE chat_id = ?').bind(id).first());
async function studentByTg(env, tgId) {
  const r = await env.DB.prepare("SELECT data FROM students WHERE json_extract(data, '$.tgId') = ?").bind(tgId).first();
  return r ? JSON.parse(r.data) : null;
}
async function newCode(env) {
  for (let i = 0; i < 50; i++) {
    const code = 'PI' + (1000 + Math.floor(Math.random() * 9000));
    if (!(await getStudent(env, code))) return code;
  }
  throw new Error('no free code');
}
const joinButton = { inline_keyboard: [[{ text: '🙋 Kirish soʻrovi yuborish', callback_data: 'join' }]] };

async function handleCallback(env, cq) {
  const from = cq.from, data = cq.data || '';
  const answer = (text, alert = false) => tg(env, 'answerCallbackQuery', { callback_query_id: cq.id, text, show_alert: alert });

  if (data === 'join') {
    if (await studentByTg(env, from.id)) return answer('Siz allaqachon qabul qilingansiz — ilovani oching ✅', true);
    const prev = await env.DB.prepare('SELECT status, created FROM requests WHERE tg_id = ?').bind(from.id).first();
    if (prev && prev.status === 'pending') return answer('Soʻrovingiz yuborilgan — oʻqituvchi javobini kuting ⏳', true);
    if (prev && prev.status === 'rejected' && Date.now() - prev.created < 864e5)
      return answer('Soʻrovingiz rad etilgan. Ertaga qayta urinib koʻring.', true);
    const name = [from.first_name, from.last_name].filter(Boolean).join(' ').slice(0, 60) || 'Oʻquvchi';
    await env.DB.prepare('INSERT OR REPLACE INTO requests (tg_id, name, username, status, code, created) VALUES (?, ?, ?, ?, NULL, ?)')
      .bind(from.id, name, from.username || '', 'pending', Date.now()).run();
    const chats = await teacherChats(env);
    for (const chat_id of chats) {
      await tg(env, 'sendMessage', { chat_id, parse_mode: 'HTML',
        text: `🙋 <b>Yangi kirish soʻrovi</b>\n\n👤 ${esc(name)}${from.username ? ` (@${esc(from.username)})` : ''}\n🆔 ${from.id}\n\nKursga qabul qilasizmi?`,
        reply_markup: { inline_keyboard: [[
          { text: '✅ Qabul qilish', callback_data: 'acc:' + from.id },
          { text: '❌ Rad etish', callback_data: 'rej:' + from.id }
        ]] } });
    }
    await answer(chats.length ? 'Soʻrov yuborildi ✅' : 'Hozircha oʻqituvchi ulanmagan.', !chats.length);
    if (chats.length) await tg(env, 'sendMessage', { chat_id: from.id, text: '⏳ Soʻrovingiz oʻqituvchiga yuborildi. Qabul qilinganda shu yerga kodingiz keladi.' });
    return;
  }

  const m = data.match(/^(acc|rej):(\d+)$/);
  if (!m) return answer('');
  if (!(await isTeacherChat(env, from.id))) return answer('Faqat oʻqituvchi uchun', true);
  const tgId = +m[2];
  const req = await env.DB.prepare('SELECT * FROM requests WHERE tg_id = ?').bind(tgId).first();
  const done = text => tg(env, 'editMessageText', { chat_id: cq.message.chat.id, message_id: cq.message.message_id, parse_mode: 'HTML', text });
  if (!req) return answer('Soʻrov topilmadi', true);
  if (req.status !== 'pending') {
    await done(`${req.status === 'accepted' ? '✅' : '❌'} <b>${esc(req.name)}</b> — allaqachon ${req.status === 'accepted' ? `qabul qilingan (${esc(req.code || '')})` : 'rad etilgan'}`);
    return answer('Bu soʻrov allaqachon koʻrib chiqilgan');
  }
  const by = esc(from.first_name || 'Oʻqituvchi');
  if (m[1] === 'acc') {
    let st = await studentByTg(env, tgId);
    if (!st) {
      st = { code: await newCode(env), name: req.name, tgId, boundAt: Date.now(), createdAt: Date.now(), lastActive: null, lessons: {} };
      await putStudent(env, st);
    }
    await env.DB.prepare("UPDATE requests SET status = 'accepted', code = ? WHERE tg_id = ?").bind(st.code, tgId).run();
    await tg(env, 'sendMessage', { chat_id: tgId, parse_mode: 'HTML',
      text: `🎉 Siz kursga <b>qabul qilindingiz!</b>\n\n🔑 Kirish kodingiz: <code>${st.code}</code>\n\nIlovani oching, ismingizni va shu kodni yozing. Kod faqat sizning Telegram akkauntingizda ishlaydi.`,
      reply_markup: appButton(env) });
    await done(`✅ <b>${esc(req.name)}</b> qabul qilindi — kod <code>${st.code}</code> (${by})`);
    return answer('Qabul qilindi ✅');
  }
  await env.DB.prepare("UPDATE requests SET status = 'rejected', created = ? WHERE tg_id = ?").bind(Date.now(), tgId).run();
  await tg(env, 'sendMessage', { chat_id: tgId, text: 'Afsuski, soʻrovingiz hozircha qabul qilinmadi. Savollar boʻlsa, oʻqituvchingizga yozing.' });
  await done(`❌ <b>${esc(req.name)}</b> — rad etildi (${by})`);
  return answer('Rad etildi');
}

async function handleUpdate(env, upd) {
  if (upd.callback_query) return handleCallback(env, upd.callback_query);
  const msg = upd.message;
  if (!msg || !msg.text) return;
  const chat_id = msg.chat.id, text = msg.text.trim();
  // Pastdagi "Ochish" menyu tugmasini ham yangi manzilga yangilab qoʻyamiz
  await tg(env, 'setChatMenuButton', { chat_id, menu_button: { type: 'web_app', text: 'Ochish', web_app: { url: appUrl(env) } } });

  const ASK_CODE = '🔑 Oʻqituvchi kodini yuboring:';
  const isTeacherCmd = /^\/teacher(@\w+)?(\s|$)/.test(text);
  const replyingToAsk = msg.reply_to_message?.text === ASK_CODE;
  const plainCode = text === env.TEACHER_CODE;           // kodni oʻzini yuborsa ham boʻladi
  if (isTeacherCmd || replyingToAsk || plainCode) {
    const code = isTeacherCmd ? (text.split(/\s+/)[1] || '') : text;
    if (isTeacherCmd && !code) {                          // faqat /teacher bosildi — kodni soʻraymiz
      await tg(env, 'sendMessage', { chat_id, text: ASK_CODE, reply_markup: { force_reply: true, input_field_placeholder: 'Kod' } });
      return;
    }
    await tg(env, 'deleteMessage', { chat_id, message_id: msg.message_id }); // kodni chatda qoldirmaslik
    if (code === env.TEACHER_CODE) {
      await env.DB.prepare('INSERT OR IGNORE INTO teachers (chat_id, name, created) VALUES (?, ?, ?)')
        .bind(chat_id, msg.from?.first_name || '', Date.now()).run();
      await tg(env, 'sendMessage', { chat_id, parse_mode: 'HTML',
        text: '✅ Siz <b>oʻqituvchi</b> sifatida ulandingiz.\nOʻquvchilar uy vazifasini topshirganda xabar shu yerga keladi.\n\nRoʻyxatdan chiqish: /stop_teacher',
        reply_markup: appButton(env, '👩‍🏫 Oʻqituvchi paneli', true) });
    } else {
      await tg(env, 'sendMessage', { chat_id, text: '❌ Kod notoʻgʻri (katta-kichik harf muhim).' });
      await tg(env, 'sendMessage', { chat_id, text: ASK_CODE, reply_markup: { force_reply: true, input_field_placeholder: 'Kod' } });
    }
    return;
  }
  if (/^\/stop_teacher(@\w+)?$/.test(text)) {
    const r = await env.DB.prepare('DELETE FROM teachers WHERE chat_id = ?').bind(chat_id).run();
    await tg(env, 'sendMessage', { chat_id, text: r.meta?.changes
      ? '👋 Siz oʻqituvchilar roʻyxatidan chiqdingiz. Endi topshiriq va kirish soʻrovlari xabarlari sizga kelmaydi.'
      : 'Siz oʻqituvchi sifatida roʻyxatda yoʻqsiz.' });
    return;
  }
  // /start va boshqa har qanday xabar
  const isT = await isTeacherChat(env, chat_id);
  const known = isT || (await studentByTg(env, msg.from.id));
  const kb = appButton(env);
  if (!known) kb.inline_keyboard.push(joinButton.inline_keyboard[0]);
  await tg(env, 'sendMessage', { chat_id, parse_mode: 'HTML',
    text: `Salom, ${esc(msg.from?.first_name || '')}! 👋\n\n<b>Pre-Intermediate Track</b> — 36 kunlik ingliz tili yoʻli.\nHar kuni 6 ta vazifani bajaring va “Submit Homework” bosing.\n\n` +
      (known ? 'Pastdagi tugma orqali ilovani oching 👇' + (isT ? '\n\n👩‍🏫 Siz oʻqituvchisiz. Roʻyxatdan chiqish: /stop_teacher' : '')
             : '🔑 Kirish kodingiz boʻlmasa, <b>“Kirish soʻrovi yuborish”</b> tugmasini bosing — oʻqituvchi qabul qilgach, kodingiz shu yerga keladi.'),
    reply_markup: kb });
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(sendReminders(env));
  },
  async fetch(req, env) {
    const url = new URL(req.url);
    const p = url.pathname.replace(/\/+$/, '');
    if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });

    try {
      /* Telegram webhook */
      if (p === `/tg/${env.WEBHOOK_SECRET}` && req.method === 'POST') {
        if (req.headers.get('X-Telegram-Bot-Api-Secret-Token') !== env.WEBHOOK_SECRET) return new Response('forbidden', { status: 403 });
        await handleUpdate(env, await req.json());
        return new Response('ok');
      }

      if (p === '/api/setup-webhook' && req.method === 'POST') {
        if (!isTeacher(req, env)) return json({ error: 'unauthorized' }, 401);
        const r = await tg(env, 'setWebhook', { url: `${url.origin}/tg/${env.WEBHOOK_SECRET}`, secret_token: env.WEBHOOK_SECRET,
          allowed_updates: ['message', 'callback_query'] });
        const info = await tg(env, 'getWebhookInfo', {});
        return json({ set: r.ok, allowed_updates: info.result?.allowed_updates || 'all', pending: info.result?.pending_update_count, last_error: info.result?.last_error_message || null });
      }

      let m;
      if ((m = p.match(/^\/api\/student\/([A-Za-z0-9]+)$/))) {
        const code = m[1].toUpperCase();
        if (!CODE_RE.test(code)) return json({ error: 'bad code' }, 400);
        if (isTeacher(req, env)) {
          // Oʻqituvchi kod yaratadi / koʻradi — hech qachon oʻz Telegramiga bogʻlamaymiz
          const server = await getStudent(env, code);
          if (req.method === 'GET') return json(server);
          if (req.method === 'PUT') {
            const body = await req.json().catch(() => ({}));
            const st = server || { code, tgId: null, createdAt: Date.now(), lastActive: null, lessons: {} };
            if (body && body.name) st.name = String(body.name).slice(0, 60);
            await putStudent(env, st);
            return json(st);
          }
        }
        const user = await tgUserFrom(req, env);
        if (!user) return NOT_TG();
        const server = await getStudent(env, code);
        if (!server) return json({ error: 'unknown_code' }, 404);   // faqat oʻqituvchi yaratgan kodlar
        if (server.tgId && String(server.tgId) !== String(user.id)) return BOUND();
        if (req.method === 'GET') return json(server);
        if (req.method === 'PUT') {
          const body = await req.json();
          if (!body || typeof body !== 'object' || typeof body.lessons !== 'object') return json({ error: 'bad body' }, 400);
          const client = {
            code, name: String(body.name || '').slice(0, 60), tgId: user.id,   // faqat tekshirilgan ID
            createdAt: +body.createdAt || Date.now(), lastActive: +body.lastActive || null, lessons: {}
          };
          for (const [d, l] of Object.entries(body.lessons)) {
            const day = +d;
            if (!(day >= 1 && day <= 36) || !l) continue;
            client.lessons[day] = {
              tasks: Array.isArray(l.tasks) ? l.tasks.slice(0, 6).map(Boolean) : [false, false, false, false, false, false],
              note: String(l.note || '').slice(0, 5000),
              submittedAt: l.submittedAt ? +l.submittedAt : null,
              updatedAt: l.updatedAt ? +l.updatedAt : null
            };
          }
          const { st, newlySubmitted } = mergeStudent(server, client);
          st.tgId = user.id;
          if (!server?.tgId) st.boundAt = Date.now();
          await putStudent(env, st);
          for (const d of newlySubmitted) await notifyTeachers(env, st, d);
          return json(st);
        }
      }

      if (p === '/api/students' && req.method === 'GET') {
        if (!isTeacher(req, env)) return json({ error: 'unauthorized' }, 401);
        const { results } = await env.DB.prepare('SELECT data FROM students').all();
        return json(results.map(r => JSON.parse(r.data)));
      }

      if (p === '/api/remove-student' && req.method === 'POST') {
        if (!isTeacher(req, env)) return json({ error: 'unauthorized' }, 401);
        const { code } = await req.json();
        const st = await getStudent(env, String(code || '').toUpperCase());
        if (!st) return json({ error: 'not found' }, 404);
        await env.DB.prepare('DELETE FROM students WHERE code = ?').bind(st.code).run();
        if (st.tgId) await env.DB.prepare('DELETE FROM requests WHERE tg_id = ?').bind(st.tgId).run();
        return json({ ok: true, removed: st.code });
      }

      if (p === '/api/unbind' && req.method === 'POST') {
        if (!isTeacher(req, env)) return json({ error: 'unauthorized' }, 401);
        const { code } = await req.json();
        const st = await getStudent(env, String(code || '').toUpperCase());
        if (!st) return json({ error: 'not found' }, 404);
        st.tgId = null; st.boundAt = null;
        await putStudent(env, st);
        return json(st);
      }

      if (p === '/api/feedback' && req.method === 'POST') {
        if (!isTeacher(req, env)) return json({ error: 'unauthorized' }, 401);
        const { code, day, text } = await req.json();
        const st = await getStudent(env, String(code || '').toUpperCase());
        const l = st?.lessons?.[day];
        if (!l) return json({ error: 'not found' }, 404);
        const t = String(text || '').trim().slice(0, 2000);
        l.feedback = t; l.feedbackAt = t ? Date.now() : null;
        await putStudent(env, st);
        if (t && st.tgId) {
          await tg(env, 'sendMessage', { chat_id: st.tgId, parse_mode: 'HTML',
            text: `💬 Oʻqituvchingiz <b>Day ${day}</b> boʻyicha izoh qoldirdi:\n\n<i>${esc(t)}</i>`,
            reply_markup: appButton(env, '📖 Darsni ochish') });
        }
        return json(st);
      }

      if (p === '/api/settings') {
        if (req.method === 'GET') {
          let materials = {};
          try { materials = JSON.parse(await getSetting(env, 'materials', '{}')); } catch (e) {}
          let topics = {};
          try { topics = JSON.parse(await getSetting(env, 'topics', '{}')); } catch (e) {}
          return json({ teacherMessage: await getSetting(env, 'teacherMessage'), quote: await getSetting(env, 'quote'), materials, topics });
        }
        if (req.method === 'PUT') {
          if (!isTeacher(req, env)) return json({ error: 'unauthorized' }, 401);
          const body = await req.json();
          if ('teacherMessage' in body) await setSetting(env, 'teacherMessage', String(body.teacherMessage || '').slice(0, 2000));
          if ('quote' in body) await setSetting(env, 'quote', String(body.quote || '').trim().slice(0, 600));
          if (body.materials && typeof body.materials === 'object') {
            const m = {};
            for (const [d, t] of Object.entries(body.materials)) {
              const txt = String(t || '').trim().slice(0, 3000);
              if (+d >= 1 && +d <= 36 && txt) m[+d] = txt;
            }
            await setSetting(env, 'materials', JSON.stringify(m));
          }
          if (body.topics && typeof body.topics === 'object') {
            const t = {};
            for (const [d, v] of Object.entries(body.topics)) {
              const txt = String(v || '').trim().slice(0, 80);
              if (+d >= 1 && +d <= 36 && txt) t[+d] = txt;
            }
            await setSetting(env, 'topics', JSON.stringify(t));
          }
          return json({ ok: true });
        }
      }

      if (p === '' || p === '/') return json({ ok: true, service: 'pre-intermediate-track' });
      return json({ error: 'not found' }, 404);
    } catch (e) {
      return json({ error: String(e && e.message || e) }, 500);
    }
  }
};
