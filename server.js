const express = require('express');
const cors = require('cors');
const Datastore = require('nedb-promises');
const path = require('path');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const DB_DIR = process.env.DB_DIR || path.join(__dirname, 'db');
const rooms = Datastore.create({ filename: path.join(DB_DIR, 'rooms.db'), autoload: true });
const days  = Datastore.create({ filename: path.join(DB_DIR, 'days.db'),  autoload: true });

function makeCode() {
  return Math.random().toString(36).substring(2, 8).toUpperCase();
}
function today() {
  return new Date().toISOString().split('T')[0];
}

// ── CREATE ROOM ──────────────────────────────────────────────
app.post('/api/rooms/create', async (req, res) => {
  const { playerName, avatar } = req.body;
  if (!playerName) return res.status(400).json({ error: 'Name required' });
  const code = makeCode();
  await rooms.insert({
    code,
    p1: { name: playerName, avatar: avatar || '🍥', score: 0, streak: 0, wins: 0, totalDays: 0 },
    p2: null,
    createdAt: Date.now()
  });
  res.json({ code, player: 1 });
});

// ── JOIN ROOM ────────────────────────────────────────────────
app.post('/api/rooms/join', async (req, res) => {
  const { code, playerName, avatar } = req.body;
  if (!code || !playerName) return res.status(400).json({ error: 'Code and name required' });
  const room = await rooms.findOne({ code: code.toUpperCase() });
  if (!room) return res.status(404).json({ error: 'Room not found. Check the code!' });
  if (room.p2) return res.status(400).json({ error: 'Room is full!' });
  if (room.p1.name.toLowerCase() === playerName.toLowerCase())
    return res.status(400).json({ error: 'That name is taken by Player 1!' });
  await rooms.update({ code: room.code }, {
    $set: { p2: { name: playerName, avatar: avatar || '🕷️', score: 0, streak: 0, wins: 0, totalDays: 0 } }
  });
  res.json({ code: room.code, player: 2 });
});

// ── GET ROOM STATE (poll endpoint) ──────────────────────────
app.get('/api/rooms/:code', async (req, res) => {
  const room = await rooms.findOne({ code: req.params.code.toUpperCase() });
  if (!room) return res.status(404).json({ error: 'Room not found' });
  const todayEntry = await days.findOne({ code: room.code, date: today() });
  res.json({ room, today: todayEntry || null });
});

// ── SAVE TASKS ───────────────────────────────────────────────
app.post('/api/tasks/save', async (req, res) => {
  const { code, player, target, minTask } = req.body;
  if (!code || !player || !target || !minTask)
    return res.status(400).json({ error: 'Missing fields' });

  const room = await rooms.findOne({ code: code.toUpperCase() });
  if (!room) return res.status(404).json({ error: 'Room not found' });

  const d = today();
  const existing = await days.findOne({ code: room.code, date: d });
  const field = player === 1 ? 'p1' : 'p2';

  if (existing) {
    if (existing.submitted) return res.status(400).json({ error: 'Day already submitted!' });
    await days.update({ code: room.code, date: d }, {
      $set: { [`${field}.target`]: target, [`${field}.minTask`]: minTask, [`${field}.outcome`]: null, [`${field}.pts`]: null }
    });
  } else {
    const blank = { target: null, minTask: null, outcome: null, pts: null, bonus: false };
    const doc = { code: room.code, date: d, submitted: false, p1: { ...blank }, p2: { ...blank } };
    doc[field] = { target, minTask, outcome: null, pts: null, bonus: false };
    await days.insert(doc);
  }
  res.json({ ok: true });
});

// ── SUBMIT OUTCOME ───────────────────────────────────────────
app.post('/api/tasks/outcome', async (req, res) => {
  const { code, player, outcome } = req.body;
  if (!code || !player || !outcome) return res.status(400).json({ error: 'Missing fields' });

  const room = await rooms.findOne({ code: code.toUpperCase() });
  if (!room) return res.status(404).json({ error: 'Room not found' });

  const d = today();
  const entry = await days.findOne({ code: room.code, date: d });
  if (!entry) return res.status(400).json({ error: 'No tasks saved yet!' });
  if (entry.submitted) return res.status(400).json({ error: 'Day already submitted!' });

  const myKey  = player === 1 ? 'p1' : 'p2';
  const oppKey = player === 1 ? 'p2' : 'p1';
  if (!entry[myKey].target) return res.status(400).json({ error: 'Save your tasks first!' });

  await days.update({ code: room.code, date: d }, { $set: { [`${myKey}.outcome`]: outcome } });

  // If both outcomes are set → finalize the day
  const updated = await days.findOne({ code: room.code, date: d });
  if (updated.p1.outcome && updated.p2.outcome) {
    const calc = o => o === 'full' ? 1 : o === 'min' ? 0 : -2;
    let p1 = { ...room.p1 }, p2 = { ...room.p2 };
    let p1pts = calc(updated.p1.outcome), p2pts = calc(updated.p2.outcome);
    let p1bonus = false, p2bonus = false;

    if (updated.p1.outcome === 'full') { p1.streak++; p1.wins++; } else p1.streak = 0;
    if (p1.streak > 0 && p1.streak % 4 === 0) { p1pts += 2; p1bonus = true; }
    p1.score += p1pts; p1.totalDays++;

    if (updated.p2.outcome === 'full') { p2.streak++; p2.wins++; } else p2.streak = 0;
    if (p2.streak > 0 && p2.streak % 4 === 0) { p2pts += 2; p2bonus = true; }
    p2.score += p2pts; p2.totalDays++;

    await days.update({ code: room.code, date: d }, {
      $set: { submitted: true, 'p1.pts': p1pts, 'p1.bonus': p1bonus, 'p2.pts': p2pts, 'p2.bonus': p2bonus }
    });
    await rooms.update({ code: room.code }, { $set: { p1, p2 } });

    return res.json({ ok: true, submitted: true, p1bonus, p2bonus });
  }

  res.json({ ok: true, submitted: false });
});

// ── HISTORY ──────────────────────────────────────────────────
app.get('/api/history/:code', async (req, res) => {
  const code = req.params.code.toUpperCase();
  const room = await rooms.findOne({ code });
  if (!room) return res.status(404).json({ error: 'Not found' });
  const history = await days.find({ code, submitted: true });
  history.sort((a, b) => b.date.localeCompare(a.date));
  res.json({ history });
});

// ── START ─────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`🔥 Consistency Wars on port ${PORT}`));
