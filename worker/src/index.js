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
 *   GET  /api/settings               → { teacherMessage, materials }
 *   PUT  /api/settings        [T]    → { teacherMessage?, materials? }   materials = { "1": "matn/havolalar", ... }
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
  const text =
    `✅ <b>${esc(st.name)}</b> (${esc(st.code)}) — <b>Day ${day}</b> topshirildi\n` +
    `📘 ${esc(TOPICS[day - 1] || '')}\n` +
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
      `📘 <b>Day ${cur}</b> · ${esc(TOPICS[cur - 1] || '')}\n` +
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

async function handleUpdate(env, upd) {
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
        text: '✅ Siz <b>oʻqituvchi</b> sifatida ulandingiz.\nOʻquvchilar uy vazifasini topshirganda xabar shu yerga keladi.',
        reply_markup: appButton(env, '👩‍🏫 Oʻqituvchi paneli', true) });
    } else {
      await tg(env, 'sendMessage', { chat_id, text: '❌ Kod notoʻgʻri (katta-kichik harf muhim).' });
      await tg(env, 'sendMessage', { chat_id, text: ASK_CODE, reply_markup: { force_reply: true, input_field_placeholder: 'Kod' } });
    }
    return;
  }
  if (text === '/stop_teacher') {
    await env.DB.prepare('DELETE FROM teachers WHERE chat_id = ?').bind(chat_id).run();
    await tg(env, 'sendMessage', { chat_id, text: 'Xabarnomalar oʻchirildi.' });
    return;
  }
  // /start va boshqa har qanday xabar
  await tg(env, 'sendMessage', { chat_id, parse_mode: 'HTML',
    text: `Salom, ${esc(msg.from?.first_name || '')}! 👋\n\n<b>Pre-Intermediate Track</b> — 36 kunlik ingliz tili yoʻli.\nHar kuni 6 ta vazifani bajaring va “Submit Homework” bosing.\n\nPastdagi tugma orqali ilovani oching 👇`,
    reply_markup: appButton(env) });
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
          return json({ teacherMessage: await getSetting(env, 'teacherMessage'), materials });
        }
        if (req.method === 'PUT') {
          if (!isTeacher(req, env)) return json({ error: 'unauthorized' }, 401);
          const body = await req.json();
          if ('teacherMessage' in body) await setSetting(env, 'teacherMessage', String(body.teacherMessage || '').slice(0, 2000));
          if (body.materials && typeof body.materials === 'object') {
            const m = {};
            for (const [d, t] of Object.entries(body.materials)) {
              const txt = String(t || '').trim().slice(0, 3000);
              if (+d >= 1 && +d <= 36 && txt) m[+d] = txt;
            }
            await setSetting(env, 'materials', JSON.stringify(m));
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
