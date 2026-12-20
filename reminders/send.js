/* My Planner — reminder sender.
   Runs every ~10 minutes from .github/workflows/reminders.yml. For every
   user who turned reminders on (users/{uid}/data/push), it works out which
   reminders are due in THEIR time zone and sends them through Firebase
   Cloud Messaging. Each reminder is sent at most once per day (push.sent).

   Env:
     FIREBASE_SERVICE_ACCOUNT  service-account JSON (GitHub secret)
     DRY_RUN=1                 print instead of sending (local testing)
     FIRESTORE_EMULATOR_HOST   point at the emulator (local testing)
     NOW=ISO-date              pretend it's this moment (local testing) */
const admin = require('firebase-admin');

const DRY = process.env.DRY_RUN === '1';
const APP_URL = 'https://trxhq8.github.io/Schedule/';
const LATE_OK_MIN = 45; // the scheduler can run late; still send within this window

function init() {
  if (process.env.FIRESTORE_EMULATOR_HOST) { admin.initializeApp({ projectId: process.env.GCLOUD_PROJECT || 'demo-schedule' }); return true; }
  let sa = null;
  try { sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT || ''); } catch (e) {}
  if (!sa || !sa.project_id) { console.log('No FIREBASE_SERVICE_ACCOUNT secret yet — nothing to do.'); return false; }
  admin.initializeApp({ credential: admin.credential.cert(sa) });
  return true;
}

const NOW = process.env.NOW ? new Date(process.env.NOW) : new Date();
function localParts(tz) {
  const f = new Intl.DateTimeFormat('en-GB', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const p = Object.fromEntries(f.formatToParts(NOW).map(x => [x.type, x.value]));
  return { y: +p.year, m: +p.month, d: +p.day, H: +p.hour, M: +p.minute };
}
function hijriMonth(tz) {
  try { return +new Intl.DateTimeFormat('en-u-ca-islamic-umalqura', { timeZone: tz, month: 'numeric' }).format(NOW); } catch (e) { return 0; }
}
const toMin = hm => { const [h, m] = String(hm || '').split(':').map(Number); return isNaN(h) ? null : h * 60 + (m || 0); };
const pad = n => String(n).padStart(2, '0');

const ptCache = {};
async function prayerTimes(cfg, lp) {
  const dd = `${pad(lp.d)}-${pad(lp.m)}-${lp.y}`;
  const key = `${cfg.city}|${cfg.country}|${cfg.method}|${dd}`;
  if (ptCache[key] !== undefined) return ptCache[key];
  try {
    const r = await fetch(`https://api.aladhan.com/v1/timingsByCity/${dd}?city=${encodeURIComponent(cfg.city)}&country=${encodeURIComponent(cfg.country)}&method=${cfg.method || 3}`);
    const j = await r.json();
    ptCache[key] = j.code === 200 ? j.data.timings : null;
  } catch (e) { ptCache[key] = null; }
  return ptCache[key];
}

const PRAYERS = [['Fajr', 'الفجر'], ['Dhuhr', 'الظهر'], ['Asr', 'العصر'], ['Maghrib', 'المغرب'], ['Isha', 'العشاء']];
function text(lang, kind, x) {
  const ar = lang !== 'en';
  switch (kind) {
    case 'morning': return ar ? ['☀️ صباح الخير', 'يومك جاهز بمخططي — افتح وشوف خطتك'] : ['☀️ Good morning', 'Your day is ready in My Planner — take a look.'];
    case 'prayer': return ar
      ? [`🕌 ${x.ar}`, x.lead ? `باقي ${x.lead} دقيقة على صلاة ${x.ar}` : `حان وقت صلاة ${x.ar}`]
      : [`🕌 ${x.en}`, x.lead ? `${x.en} in ${x.lead} minutes` : `It’s time for ${x.en}`];
    case 'evening': return ar ? [`🔥 سلسلتك ${x.risk} يوم بخطر`, 'باقي لك شوية — خلّص يومك قبل النوم'] : [`🔥 Your ${x.risk}-day streak is at risk`, 'A few things left — finish your day before bed.'];
    case 'suhoor': return ar ? ['🌙 السحور', 'باقي ٤٥ دقيقة على الفجر'] : ['🌙 Suhoor', '45 minutes until Fajr'];
    case 'iftar': return ar ? ['🌙 حان وقت الإفطار', 'تقبل الله صيامك'] : ['🌙 Time for iftar', 'May your fast be accepted'];
  }
  return ['My Planner', ''];
}

/* ---- "its time has come": one push per timed schedule row, from the row's own agent ----
   Reads the profile's commitments; skips rows already ticked or skipped today. prefs.items === false turns it off. */
const ITEM_EARLY_MIN = 5; // the PC triggers a run just before the row starts
const AGENT_AR = { mangsi: 'منقسي', knowledge: 'منقسي', hamour: 'هامور', hariri: 'هريري', saboor: 'الصبور', hoot: 'الحوت', yaryoor: 'يريور', zoori: 'زوري', zubaidi: 'زبيدي', shaari: 'شعري', faryala: 'فريالة', sbaiti: 'سبيطي', mazlaqana: 'مزلقانة', nuwaibi: 'نويبي', bayyah: 'بياح', bushalambo: 'بوشلمبو' };
// the label decides first (a name in it, then its subject), then the agent saved on the row
const AGENT_KW = [['mazlaqana', /المعالي|ma3ali/i], ['nuwaibi', /حيوانات|🐾/u], ['bayyah', /لغة جديدة|بلغاري/], ['hamour', /حلقة|قرآن|quran|📜|حفظ|ورد|الضحى|درس بعد المغرب/iu], ['hariri', /صيدلية|جلدية|مستشفى|تمرين|جيم|قياسات|التلفون يشحن/], ['saboor', /الفاينل|فيزياء|ماث|مذاكرة/], ['hoot', /الشويخ|سيارة|دفرنس|تواير|كراج/], ['faryala', /زرع|نبات|شجير/], ['zoori', /ريل|reels?/i]];
const ownerName = c => {
  const L = String(c.label), named = L.includes('جلسة تطوير') ? 'سبيطي' : Object.values(AGENT_AR).find(n => L.includes(n));
  const kw = AGENT_KW.find(([, re]) => re.test(L));
  return named || AGENT_AR[(kw && kw[0]) || c.agent] || 'منقسي';
};
const parseDoc = d => { if (!d.exists) return null; const v = d.data(); if (typeof v.value !== 'string') return v.value || v; try { return JSON.parse(v.value); } catch (e) { return null; } };
function itemsDue(profile, track, sent, lp) {
  const today = `${lp.y}-${pad(lp.m)}-${pad(lp.d)}`, nowMin = lp.H * 60 + lp.M;
  const idx = (new Date(today + 'T12:00:00Z').getUTCDay() + 1) % 7; // the app's week starts on Saturday
  const list = (profile && ((profile.todoSetup && profile.todoSetup.commitments) || profile._commitments)) || [];
  const t = track || {}, out = [];
  for (const c of list) {
    if (!c || !c.label || !Array.isArray(c.days) || !c.days.includes(idx)) continue;
    if ((c.fromDate && today < c.fromDate) || (c.toDate && today > c.toDate)) continue;
    if (!/^\d{1,2}:\d{2}$/.test(c.from || '')) continue; // a row with no time never notifies
    const at = toMin(c.from);
    const late = nowMin - at; if (late < -ITEM_EARLY_MIN || late > LATE_OK_MIN) continue;
    const k = `c:${c.label}|${c.from}`;
    if ((t.commitDone && t.commitDone[k]) || (t.commitSkip && t.commitSkip[k])) continue;
    let h = 0; for (const ch of String(c.label)) h = (h * 31 + ch.codePointAt(0)) >>> 0;
    const tag = `item-${String(c.from).replace(':', '')}-${h.toString(36)}`, key = `${tag}:${today}`;
    if ((sent && sent[key]) || out.some(o => o.key === key)) continue;
    out.push({ key, tag, title: `⏰ ${ownerName(c)}: الحين وقتك`, body: `${c.label} · ${c.from}${c.to ? '–' + c.to : ''}` });
  }
  return out;
}

/* every reminder that is due for this user right now */
async function dueFor(push) {
  const tz = push.tz || 'Asia/Kuwait';
  const lp = localParts(tz);
  const today = `${lp.y}-${pad(lp.m)}-${pad(lp.d)}`;
  const nowMin = lp.H * 60 + lp.M;
  const pf = push.prefs || {};
  const lang = push.lang || 'ar';
  const out = [];
  const add = (id, atMin, kind, x) => {
    if (atMin == null) return;
    const late = nowMin - atMin;
    if (late < 0 || late > LATE_OK_MIN) return;
    const key = `${id}:${today}`;
    if (push.sent && push.sent[key]) return;
    const [title, body] = text(lang, kind, x || {});
    out.push({ key, title, body, tag: id });
  };
  if (pf.morning) add('morning', toMin(pf.morning), 'morning');
  if (pf.evening && push.day && push.day.date === today && (push.day.risk || 0) >= 3 && (push.day.pct || 0) < 100) add('evening', 21 * 60, 'evening', { risk: push.day.risk });
  const wantPrayers = pf.prayers && push.hasPrayers;
  const ramadan = pf.ramadan && hijriMonth(tz) === 9;
  if ((wantPrayers || ramadan) && push.prayerCfg) {
    const tm = await prayerTimes(push.prayerCfg, lp);
    if (tm) {
      if (wantPrayers) for (const [en, ar] of PRAYERS) add('prayer-' + en, toMin(tm[en]) - (pf.prayerLead || 0), 'prayer', { en, ar, lead: pf.prayerLead || 0 });
      if (ramadan) { add('suhoor', toMin(tm.Fajr) - 45, 'suhoor'); add('iftar', toMin(tm.Maghrib), 'iftar'); }
    }
  }
  return { out, today };
}

async function sendTo(tokens, n) {
  if (DRY) { console.log('  [dry-run]', n.title, '—', n.body); return { bad: [] }; }
  const res = await admin.messaging().sendEachForMulticast({
    tokens,
    webpush: { headers: { Urgency: 'high', TTL: '3600' }, data: { title: n.title, body: n.body, url: APP_URL, tag: n.tag } }
  });
  const bad = [];
  res.responses.forEach((r, i) => {
    const code = r.error && r.error.code;
    if (code === 'messaging/registration-token-not-registered' || code === 'messaging/invalid-registration-token' || code === 'messaging/invalid-argument') bad.push(tokens[i]);
  });
  return { bad, ok: res.successCount };
}

if (require.main !== module) module.exports = { itemsDue }; else (async () => {
  if (!init()) return;
  const db = admin.firestore();
  const refs = await db.collection('users').listDocuments();
  let users = 0, sent = 0;
  for (const ref of refs) {
    const snap = await ref.collection('data').doc('push').get();
    if (!snap.exists) continue;
    const push = snap.data();
    if (!push.prefs || !push.prefs.enabled || !(push.tokens || []).length) continue;
    users++;
    const { out, today } = await dueFor(push);
    if (push.prefs.items !== false) {
      try {
        const [pf, tr] = await Promise.all([ref.collection('data').doc('profile').get(), ref.collection('data').doc('daily-track:' + today.split('-').map(Number).join('-')).get()]);
        out.push(...itemsDue(parseDoc(pf), parseDoc(tr), push.sent, localParts(push.tz || 'Asia/Kuwait')));
      } catch (e) { console.log('schedule rows skipped:', e.message); }
    }
    // "Send me a test" from the app's Reminders settings
    const testAt = push.testAt && push.testAt.toDate ? push.testAt.toDate() : null;
    const testSent = push.testSentAt && push.testSentAt.toDate ? push.testSentAt.toDate() : null;
    if (testAt && (!testSent || testSent < testAt)) {
      const ar = (push.lang || 'ar') !== 'en';
      out.push({ key: 'test:' + today + ':' + testAt.getTime(), title: ar ? '🔔 التذكيرات شغالة!' : '🔔 Reminders work!', body: ar ? 'هذا تذكير تجربة من مخططي' : 'This is a test reminder from My Planner', tag: 'test', test: true });
    }
    if (!out.length) continue;
    let tokens = push.tokens.slice();
    const sentMap = { ...(push.sent || {}) };
    for (const n of out) {
      const r = await sendTo(tokens, n);
      if (r.bad.length) tokens = tokens.filter(t => !r.bad.includes(t));
      sentMap[n.key] = true; sent++;
    }
    // keep a few days of "already sent" keys
    const cutoff = new Date(NOW.getTime() - 3 * 864e5).toISOString().slice(0, 10);
    Object.keys(sentMap).forEach(k => { const d = k.split(':')[1]; if (d && d < cutoff) delete sentMap[k]; });
    const upd = { sent: sentMap, tokens };
    if (out.some(n => n.test)) upd.testSentAt = admin.firestore.FieldValue.serverTimestamp();
    Object.keys(upd.sent).forEach(k => { if (k.startsWith('test:')) delete upd.sent[k]; });
    await ref.collection('data').doc('push').set(upd, { merge: true });
    console.log(`user ${ref.id.slice(0, 6)}…: ${out.map(n => n.tag).join(', ')} (${today})`);
  }
  console.log(`done: ${users} user(s) with reminders on, ${sent} reminder(s) sent`);
})().catch(e => { console.error(e); process.exit(1); });
