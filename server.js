'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');

const PORT = Number(process.env.PORT || 3000);
const BOT_TOKEN = process.env.BOT_TOKEN || '';
const ADMIN_ID = String(process.env.ADMIN_ID || '');
const TELEBIRR_NUMBER = process.env.TELEBIRR_NUMBER || '0924484218';
const CBE_ACCOUNT = process.env.CBE_ACCOUNT || '1000368749487';

const LIMITS = {
  depositMin: 20,
  depositMax: 20000,
  stakeMin: 20,
  stakeMax: 10000,
  withdrawMin: 200,
  withdrawMax: 50000,
  winnerShare: 0.8,
  ownerShare: 0.2
};

const DATA_DIR = process.env.DATA_DIR || __dirname;
const DB_PATH = path.join(DATA_DIR, 'db.json');
const TMP_PATH = path.join(DATA_DIR, 'db.json.tmp');

const ALLOWED_GAMES = new Set([
  'monster-jump-online (6).html',
  'gate-rusher-online.html',
  'knife-master-online (2).html',
  'jet-bots-online.html',
  'air-hockey-online.html',
  'car-race-gif.html',
  'tic-tac-toe-online.html',
  'pool-12-online (2).html'
]);

function loadDb() {
  const fallback = {
    users: {},
    deposits: {},
    withdrawals: {},
    matches: {},
    ownerRevenue: 0
  };
  try {
    if (!fs.existsSync(DB_PATH)) return fallback;
    const parsed = JSON.parse(fs.readFileSync(DB_PATH, 'utf8'));
    return { ...fallback, ...parsed };
  } catch {
    return fallback;
  }
}

let db = loadDb();
let writeQueue = Promise.resolve();

function saveDb() {
  const snapshot = JSON.stringify(db, null, 2);
  writeQueue = writeQueue.then(async () => {
    await fs.promises.mkdir(path.dirname(DB_PATH), { recursive: true });
    await fs.promises.writeFile(TMP_PATH, snapshot, 'utf8');
    await fs.promises.rename(TMP_PATH, DB_PATH);
  });
  return writeQueue;
}

function getUser(userId, profile = {}) {
  const id = String(userId);
  if (!db.users[id]) {
    db.users[id] = {
      id,
      username: profile.username || '',
      firstName: profile.first_name || 'Player',
      balance: 0,
      locked: 0,
      createdAt: Date.now()
    };
  } else {
    if (profile.username) db.users[id].username = profile.username;
    if (profile.first_name) db.users[id].firstName = profile.first_name;
  }
  return db.users[id];
}

function verifyTelegramInitData(initData) {
  if (!initData || typeof initData !== 'string') return null;
  if (!BOT_TOKEN) {
    try {
      const params = new URLSearchParams(initData);
      const rawUser = params.get('user');
      if (!rawUser) return null;
      return JSON.parse(rawUser);
    } catch {
      return null;
    }
  }

  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) return null;

  const authDate = Number(params.get('auth_date') || 0);
  if (!authDate || Math.abs(Date.now() / 1000 - authDate) > 86400) return null;

  const entries = [];
  for (const [k, v] of params.entries()) {
    if (k !== 'hash') entries.push(`${k}=${v}`);
  }
  entries.sort();
  const dataCheckString = entries.join('\n');

  const secretKey = crypto
    .createHmac('sha256', 'WebAppData')
    .update(BOT_TOKEN)
    .digest();
  const computedHash = crypto
    .createHmac('sha256', secretKey)
    .update(dataCheckString)
    .digest('hex');

  const a = Buffer.from(computedHash, 'hex');
  const b = Buffer.from(hash, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  try {
    return JSON.parse(params.get('user') || 'null');
  } catch {
    return null;
  }
}

async function notifyTelegram(chatId, text) {
  if (!BOT_TOKEN || !chatId) return;
  try {
    await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text })
    });
  } catch (err) {
    console.error('Telegram notify failed:', err.message);
  }
}

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

app.use((req, res, next) => {
  const initData = req.header('x-telegram-init-data') || req.body?.initData || '';
  const tgUser = verifyTelegramInitData(initData);
  if (tgUser?.id) {
    req.tgUser = tgUser;
    getUser(tgUser.id, tgUser);
  } else if (process.env.ALLOW_DEV_USER === 'true' && req.body?.userId) {
    req.tgUser = { id: String(req.body.userId), first_name: 'DevPlayer' };
    getUser(req.tgUser.id, req.tgUser);
  }
  next();
});

app.get('/api/config', (req, res) => {
  res.json({
    ok: true,
    limits: LIMITS,
    accounts: {
      telebirr: TELEBIRR_NUMBER,
      cbe: CBE_ACCOUNT
    },
    games: Array.from(ALLOWED_GAMES)
  });
});

app.get('/api/me', (req, res) => {
  if (!req.tgUser?.id) {
    return res.status(401).json({ ok: false, error: 'Unauthorized Telegram session' });
  }
  const user = getUser(req.tgUser.id, req.tgUser);
  res.json({
    ok: true,
    user,
    ownerRevenue: ADMIN_ID && String(req.tgUser.id) === ADMIN_ID ? db.ownerRevenue : undefined
  });
});

app.post('/api/wallet/deposit', async (req, res) => {
  if (!req.tgUser?.id) return res.status(401).json({ ok: false, error: 'Unauthorized' });
  const amount = Number(req.body?.amount);
  const method = String(req.body?.method || '').toUpperCase();
  const txId = String(req.body?.txId || '').trim();

  if (!['TELEBIRR', 'CBE'].includes(method)) {
    return res.status(400).json({ ok: false, error: 'Method must be TELEBIRR or CBE' });
  }
  if (!Number.isFinite(amount) || amount < LIMITS.depositMin || amount > LIMITS.depositMax) {
    return res.status(400).json({
      ok: false,
      error: `Deposit must be ${LIMITS.depositMin}–${LIMITS.depositMax} ETB`
    });
  }
  if (!txId || txId.length < 4) {
    return res.status(400).json({ ok: false, error: 'Valid transaction ID is required' });
  }
  if (db.deposits[txId]) {
    return res.status(409).json({ ok: false, error: 'Transaction ID already submitted' });
  }

  const userId = String(req.tgUser.id);
  db.deposits[txId] = {
    txId,
    userId,
    amount,
    method,
    status: 'pending',
    createdAt: Date.now()
  };
  await saveDb();

  if (ADMIN_ID) {
    await notifyTelegram(
      ADMIN_ID,
      `LIDON PVP Deposit Request\nUser: ${userId}\nMethod: ${method}\nAmount: ${amount} ETB\nTX: ${txId}\nApprove via POST /api/admin/deposit/approve`
    );
  }

  res.json({ ok: true, deposit: db.deposits[txId] });
});

app.post('/api/admin/deposit/approve', async (req, res) => {
  const adminKey = req.header('x-admin-key');
  const isAdminTg = req.tgUser?.id && ADMIN_ID && String(req.tgUser.id) === ADMIN_ID;
  const isAdminKey = process.env.ADMIN_API_KEY && adminKey === process.env.ADMIN_API_KEY;
  if (!isAdminTg && !isAdminKey) {
    return res.status(403).json({ ok: false, error: 'Admin access required' });
  }

  const txId = String(req.body?.txId || '').trim();
  const dep = db.deposits[txId];
  if (!dep) return res.status(404).json({ ok: false, error: 'Deposit not found' });
  if (dep.status !== 'pending') {
    return res.status(409).json({ ok: false, error: `Deposit already ${dep.status}` });
  }

  const user = getUser(dep.userId);
  user.balance = +(user.balance + dep.amount).toFixed(2);
  dep.status = 'approved';
  dep.approvedAt = Date.now();
  await saveDb();

  await notifyTelegram(
    dep.userId,
    `LIDON PVP: Deposit of ${dep.amount} ETB (TX: ${txId}) approved.`
  );
  res.json({ ok: true, deposit: dep, user });
});

app.post('/api/wallet/withdraw', async (req, res) => {
  if (!req.tgUser?.id) return res.status(401).json({ ok: false, error: 'Unauthorized' });
  const amount = Number(req.body?.amount);
  const method = String(req.body?.method || '').toUpperCase();
  const destination = String(req.body?.destination || '').trim();

  if (!['TELEBIRR', 'CBE'].includes(method)) {
    return res.status(400).json({ ok: false, error: 'Method must be TELEBIRR or CBE' });
  }
  if (!Number.isFinite(amount) || amount < LIMITS.withdrawMin || amount > LIMITS.withdrawMax) {
    return res.status(400).json({
      ok: false,
      error: `Withdrawal must be ${LIMITS.withdrawMin}–${LIMITS.withdrawMax} ETB`
    });
  }
  if (!destination || destination.length < 6) {
    return res.status(400).json({ ok: false, error: 'Valid account/phone is required' });
  }

  const user = getUser(req.tgUser.id, req.tgUser);
  if (user.balance < amount) {
    return res.status(400).json({ ok: false, error: 'Insufficient balance' });
  }

  const id = 'wd_' + crypto.randomBytes(6).toString('hex');
  user.balance = +(user.balance - amount).toFixed(2);
  user.locked = +(user.locked + amount).toFixed(2);
  db.withdrawals[id] = {
    id,
    userId: user.id,
    amount,
    method,
    destination,
    status: 'pending',
    createdAt: Date.now()
  };
  await saveDb();

  if (ADMIN_ID) {
    await notifyTelegram(
      ADMIN_ID,
      `LIDON PVP Withdrawal Request\nID: ${id}\nUser: ${user.id}\nMethod: ${method}\nTo: ${destination}\nAmount: ${amount} ETB`
    );
  }

  res.json({ ok: true, withdrawal: db.withdrawals[id], user });
});

function lockStake(userId, stake) {
  const user = getUser(userId);
  if (user.balance < stake) {
    return { ok: false, error: 'Insufficient balance for stake' };
  }
  user.balance = +(user.balance - stake).toFixed(2);
  user.locked = +(user.locked + stake).toFixed(2);
  return { ok: true, user };
}

function refundStake(userId, stake) {
  const user = getUser(userId);
  user.locked = Math.max(0, +(user.locked - stake).toFixed(2));
  user.balance = +(user.balance + stake).toFixed(2);
}

const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

io.on('connection', (socket) => {
  const initData = socket.handshake.auth?.initData || '';
  const tgUser = verifyTelegramInitData(initData);
  const authUserId = tgUser?.id
    ? String(tgUser.id)
    : process.env.ALLOW_DEV_USER === 'true' && socket.handshake.auth?.userId
      ? String(socket.handshake.auth.userId)
      : null;

  if (!authUserId) {
    socket.emit('lidon:error', { error: 'Unauthorized socket connection' });
    socket.disconnect(true);
    return;
  }

  getUser(authUserId, tgUser || {});
  socket.data.userId = authUserId;

  socket.on('lidon:create_match', async ({ gameFile, stake }, cb) => {
    const amt = Number(stake);
    if (!ALLOWED_GAMES.has(gameFile)) {
      return cb?.({ ok: false, error: 'Invalid game selected' });
    }
    if (!Number.isFinite(amt) || amt < LIMITS.stakeMin || amt > LIMITS.stakeMax) {
      return cb?.({
        ok: false,
        error: `Stake must be ${LIMITS.stakeMin}–${LIMITS.stakeMax} ETB`
      });
    }

    const lock = lockStake(authUserId, amt);
    if (!lock.ok) return cb?.(lock);

    const matchId = 'm_' + crypto.randomBytes(6).toString('hex');
    db.matches[matchId] = {
      matchId,
      gameFile,
      stake: amt,
      players: [authUserId],
      reports: {},
      status: 'waiting',
      createdAt: Date.now()
    };
    await saveDb();

    socket.join(matchId);
    cb?.({ ok: true, matchId, stake: amt, gameFile });
  });

  socket.on('lidon:join_match', async ({ matchId }, cb) => {
    const match = db.matches[matchId];
    if (!match || match.status !== 'waiting') {
      return cb?.({ ok: false, error: 'Match not available' });
    }
    if (match.players.includes(authUserId)) {
      socket.join(matchId);
      return cb?.({ ok: true, matchId, stake: match.stake, gameFile: match.gameFile });
    }
    if (match.players.length >= 2) {
      return cb?.({ ok: false, error: 'Match is already full' });
    }

    const lock = lockStake(authUserId, match.stake);
    if (!lock.ok) return cb?.(lock);

    match.players.push(authUserId);
    match.status = 'active';
    await saveDb();

    socket.join(matchId);
    io.to(matchId).emit('lidon:match_ready', {
      matchId,
      gameFile: match.gameFile,
      stake: match.stake,
      players: match.players
    });
    cb?.({ ok: true, matchId, stake: match.stake, gameFile: match.gameFile });
  });

  socket.on('lidon:report_result', async ({ matchId, winnerId, isDraw }, cb) => {
    const match = db.matches[matchId];
    if (!match) return cb?.({ ok: false, error: 'Match not found' });
    if (!match.players.includes(authUserId)) {
      return cb?.({ ok: false, error: 'Not a match participant' });
    }
    if (match.status === 'settled') {
      return cb?.({ ok: true, alreadySettled: true, settlement: match.settlement });
    }

    match.reports[authUserId] = {
      winnerId: isDraw ? null : String(winnerId || ''),
      isDraw: Boolean(isDraw)
    };

    const [p1, p2] = match.players;
    const r1 = match.reports[p1];
    const r2 = match.reports[p2];

    if (p2 && (!r1 || !r2)) {
      await saveDb();
      return cb?.({ ok: true, pendingConsensus: true });
    }

    if (p2 && (r1.isDraw !== r2.isDraw || r1.winnerId !== r2.winnerId)) {
      match.status = 'disputed';
      await saveDb();
      if (ADMIN_ID) {
        await notifyTelegram(
          ADMIN_ID,
          `LIDON PVP Dispute on match ${matchId}: ${p1} reported ${JSON.stringify(r1)}, ${p2} reported ${JSON.stringify(r2)}`
        );
      }
      return cb?.({ ok: false, disputed: true, error: 'Result mismatch; sent to review' });
    }

    const pot = +(match.stake * match.players.length).toFixed(2);
    for (const uid of match.players) {
      const u = getUser(uid);
      u.locked = Math.max(0, +(u.locked - match.stake).toFixed(2));
    }

    let settlement;
    if (r1.isDraw) {
      for (const uid of match.players) {
        refundStake(uid, match.stake);
      }
      settlement = { draw: true, refundedPerPlayer: match.stake };
    } else {
      const winner = getUser(r1.winnerId);
      const winnerPayout = +(pot * LIMITS.winnerShare).toFixed(2);
      const ownerFee = +(pot * LIMITS.ownerShare).toFixed(2);
      winner.balance = +(winner.balance + winnerPayout).toFixed(2);
      db.ownerRevenue = +(db.ownerRevenue + ownerFee).toFixed(2);
      settlement = {
        draw: false,
        winnerId: winner.id,
        winnerPayout,
        ownerFee,
        pot
      };
    }

    match.status = 'settled';
    match.settlement = settlement;
    match.settledAt = Date.now();
    await saveDb();

    io.to(matchId).emit('lidon:settled', { matchId, settlement });
    cb?.({ ok: true, settlement });
  });
});

server.listen(PORT, () => {
  console.log(`LIDON PVP server listening on :${PORT}`);
});