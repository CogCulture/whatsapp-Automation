const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const QRCode = require('qrcode');
const db = require('./db.cjs');

let baileys = null;
let sock = null;
let currentQR = null;
let currentQRDataUrl = null;
let connectionState = 'connecting'; // 'connecting', 'qr_ready', 'connected', 'disconnected'
const initialOwner = db.getOwnerInfo();
let connectedUser = initialOwner?.name || null;
let connectedPhone = initialOwner?.phone || null;
let sseClients = [];
let reconnectTimer = null;
let reconnectAttempts = 0;
let isInitializing = false;
let pairingInProgress = false;
let cachedWaVersion = null;
let cachedWaVersionAt = 0;
const WA_VERSION_TTL_MS = 60 * 60 * 1000;
const DEFAULT_WA_VERSION = [2, 3000, 1056665813];
let syncStatus = isAuthenticated()
  ? {
      state: 'completed', // 'idle', 'syncing', 'completed'
      chatsCount: 0,
      messagesCount: 0,
      lastSyncedAt: Date.now(),
      message: 'Sync complete'
    }
  : {
      state: 'idle',
      chatsCount: 0,
      messagesCount: 0,
      lastSyncedAt: null,
      message: 'Not synced'
    };

function isAuthenticated() {
  if (connectionState === 'connected' && sock?.user) return true;
  const owner = db.getOwnerInfo();
  return Boolean(owner && (owner.phone || owner.lid || owner.name));
}

function buildStatusPayload() {
  const authed = isAuthenticated();
  const activeAcc = authed ? db.getActiveAccount() : null;
  const currentOwner = authed ? db.getOwnerInfo() : null;
  const effectiveUser = authed ? (connectedUser || currentOwner?.name || activeAcc?.name || '') : null;
  const effectivePhone = authed ? (connectedPhone || currentOwner?.phone || activeAcc?.phone || '') : null;
  return {
    authenticated: authed,
    pairingInProgress: pairingInProgress && connectionState !== 'connected',
    state: connectionState,
    user: effectiveUser,
    phone: effectivePhone,
    owner: authed
      ? {
          userId: activeAcc?.userId || null,
          name: effectiveUser || '',
          phone: effectivePhone || '',
          lid: currentOwner?.lid || activeAcc?.lid || ''
        }
      : null,
    qr: currentQR,
    qrDataUrl: currentQRDataUrl,
    chatScope: db.getChatScope(),
    chatScopeConfigured: db.isChatScopeConfigured(),
    autoRepliesEnabled: db.getSetting('auto_replies_enabled', '1') !== '0',
    syncStatus
  };
}

function emptyStats() {
  return {
    messagesSynced: 0,
    messagesToday: 0,
    incomingToday: 0,
    outgoingToday: 0,
    incomingTotal: 0,
    outgoingTotal: 0,
    mediaCount: 0,
    activeRules: 0,
    totalRules: 0,
    autoRepliesToday: 0,
    ruleTriggersToday: 0,
    autoRepliesEnabled: true,
    deliveryRate: '100%',
    weeklyActivity: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map(day => ({
      day,
      count: 0,
      incoming: 0,
      outgoing: 0,
      heightPercent: 4
    }))
  };
}

function clearAccountSessionAndCache(nextState = 'connecting', { deleteData = false } = {}) {
  avatarQueue.length = 0;
  avatarInFlight.clear();

  const authDir = path.join(__dirname, '..', 'baileys_auth_info');
  try {
    fs.rmSync(authDir, { recursive: true, force: true });
    fs.mkdirSync(authDir, { recursive: true });
  } catch (e) {}

  db.deactivateTenant({ deleteData });
  pairingInProgress = false;
  connectionState = nextState;
  connectedUser = null;
  connectedPhone = null;
  currentQR = null;
  currentQRDataUrl = null;
  syncStatus = {
    state: 'idle',
    chatsCount: 0,
    messagesCount: 0,
    lastSyncedAt: null,
    message: 'Not synced'
  };

  broadcast('status', buildStatusPayload());
  broadcast('sync_status', syncStatus);
  broadcast('rules_updated', []);
  broadcast('watched_updated', []);
  broadcast('alert_updated', []);
  broadcast('audit_updated', { sync: true });
  broadcast('message', { sync: true });
}

function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  sseClients = sseClients.filter(res => {
    if (res.writableEnded || res.destroyed) return false;
    try {
      res.write(payload);
      return true;
    } catch (e) {
      return false;
    }
  });
}

async function resolveNewsletterNames() {
  if (!sock || connectionState !== 'connected' || !db.db || typeof sock.newsletterMetadata !== 'function') return 0;
  let updated = 0;
  try {
    const rows = db.db.prepare("SELECT jid, name FROM chats WHERE jid LIKE '%@newsletter'").all();
    for (const row of rows) {
      const current = (row.name || '').trim();
      if (current && current !== 'WhatsApp Channel' && !current.includes('@') && !/^\d+$/.test(current)) continue;
      try {
        const meta = await sock.newsletterMetadata('jid', row.jid);
        const name = meta?.name || meta?.thread_metadata?.name?.text;
        if (name && String(name).trim()) {
          db.updateGroupName(row.jid, String(name).trim());
          updated++;
        }
      } catch (e) {}
    }
  } catch (e) {}
  return updated;
}

// Re-fetch group messages whose sender was stored as the generic 'Group Member'
// placeholder (pre-resolution era). On-demand history returns them with the real
// participant, and INSERT OR REPLACE fills in name/phone via the normal path.
async function runSenderBackfill({ chatFilter = null, count = 200, anchorNewest = false, maxChats = 25, maxRounds = 8 } = {}) {
  let targets = db.db.prepare(`
    SELECT chat_jid as jid, COUNT(*) as generic
    FROM messages WHERE sender = 'Group Member' GROUP BY chat_jid ORDER BY generic DESC
  `).all();
  if (chatFilter) {
    targets = targets.filter(t => t.jid === chatFilter);
    if (targets.length === 0) targets = [{ jid: chatFilter, generic: 0 }];
  }
  targets = targets.slice(0, maxChats);

  const genericCount = (jid) => db.db.prepare(
    `SELECT COUNT(*) c FROM messages WHERE chat_jid = ? AND sender = 'Group Member'`
  ).get(jid).c;
  const totalCount = (jid) => db.db.prepare(
    `SELECT COUNT(*) c FROM messages WHERE chat_jid = ?`
  ).get(jid).c;

  const results = [];
  for (const t of targets) {
    const result = { jid: t.jid, generic: t.generic, rounds: [] };
    try {
      // Walk backwards: each round anchors at the oldest message we hold, so the
      // phone returns the next older chunk (possibly several chunks for big chats).
      for (let round = 0; round < maxRounds; round++) {
        const before = totalCount(t.jid);
        const order = anchorNewest ? 'DESC' : 'ASC';
        const anchor = db.db.prepare(
          `SELECT id, timestamp, from_me FROM messages WHERE chat_jid = ? ORDER BY timestamp ${order} LIMIT 1`
        ).get(t.jid);
        if (!anchor) break;

        const requestId = await sock.fetchMessageHistory(
          count,
          { remoteJid: t.jid, id: anchor.id, fromMe: !!anchor.from_me },
          anchor.timestamp
        );
        // Wait for the ON_DEMAND response to be processed by the history handler
        let added = 0;
        for (let waited = 0; waited < 15000; waited += 2000) {
          await new Promise(r => setTimeout(r, 2000));
          added = totalCount(t.jid) - before;
          if (added > 0) break;
        }
        result.rounds.push({ requestId, added });
        if (added === 0) break;
      }
      result.genericAfter = genericCount(t.jid);
    } catch (e) {
      result.error = e.message;
    }
    results.push(result);
  }
  return results;
}

// ---- Avatar (profile picture) cache (tenant-isolated) ----
function getAvatarDir() {
  const dir = db.getTenantAvatarDir();
  if (!dir) return null;
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const marker = path.join(dir, '.lid-variant-upgrade');
  if (!fs.existsSync(marker)) {
    try {
      for (const f of fs.readdirSync(dir)) if (f.endsWith('.none')) fs.unlinkSync(path.join(dir, f));
      fs.writeFileSync(marker, '');
    } catch (e) {}
  }
  return dir;
}
const AVATAR_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const AVATAR_NEGATIVE_TTL_MS = 3 * 60 * 60 * 1000;
const AVATAR_FETCH_TIMEOUT_MS = 15000;
const AVATAR_CONCURRENCY = 2;
const TRANSPARENT_PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64'
);
const avatarInFlight = new Map();
const avatarQueue = [];
let avatarActive = 0;

const avatarKey = (jid) => Buffer.from(String(jid), 'utf8').toString('hex');
const avatarFile = (jid) => {
  const dir = getAvatarDir();
  return dir ? path.join(dir, `${avatarKey(jid)}.jpg`) : null;
};
const avatarNegativeFile = (jid) => {
  const dir = getAvatarDir();
  return dir ? path.join(dir, `${avatarKey(jid)}.none`) : null;
};

function fileIsFresh(file, ttlMs) {
  try {
    return Date.now() - fs.statSync(file).mtimeMs < ttlMs;
  } catch (e) {
    return false;
  }
}

function sniffImageType(buf) {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg';
  if (buf.length > 8 && buf.toString('ascii', 1, 4) === 'PNG') return 'image/png';
  if (buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF') return 'image/webp';
  return 'image/jpeg';
}

function avatarJidVariants(jid) {
  const variants = new Set([jid]);
  try {
    const digits = String(jid).split('@')[0];
    const row = db.db
      .prepare('SELECT jid, phone, lid FROM contacts WHERE jid = ? OR phone = ? OR lid = ? LIMIT 1')
      .get(jid, digits, digits);
    if (row) {
      if (row.jid) variants.add(row.jid);
      if (row.phone) variants.add(`${row.phone}@s.whatsapp.net`);
      if (row.lid) variants.add(`${row.lid}@lid`);
    }
  } catch (e) {}
  return [...variants].filter(Boolean);
}

function invalidateAvatar(jid) {
  if (!jid) return;
  for (const v of avatarJidVariants(jid)) {
    const f = avatarFile(v);
    const nf = avatarNegativeFile(v);
    if (f) try { fs.unlinkSync(f); } catch (e) {}
    if (nf) try { fs.unlinkSync(nf); } catch (e) {}
  }
  db.setAvatarVersion(jid, Date.now());
}

async function fetchAndCacheAvatar(jid) {
  if (avatarInFlight.has(jid)) return avatarInFlight.get(jid);
  const task = (async () => {
    if (!sock || connectionState !== 'connected') return null;
    const file = avatarFile(jid);
    const negFile = avatarNegativeFile(jid);
    if (!file || !negFile) return null;

    let url = null;
    // LID chats often can't be queried directly; retry via the resolved PN variants
    for (const candidate of avatarJidVariants(jid)) {
      try {
        url = await sock.profilePictureUrl(candidate, 'image', AVATAR_FETCH_TIMEOUT_MS);
      } catch (e) {
        url = null;
      }
      if (url) break;
    }

    if (!url) {
      // Hidden/absent DP. Negative-cache so we don't hammer WhatsApp with IQ requests.
      try { fs.writeFileSync(negFile, ''); } catch (e) {}
      return null;
    }

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), AVATAR_FETCH_TIMEOUT_MS);
      const resp = await fetch(url, { signal: controller.signal });
      clearTimeout(timer);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const buf = Buffer.from(await resp.arrayBuffer());
      if (!buf.length) throw new Error('empty avatar');
      fs.writeFileSync(file, buf);
      try { fs.unlinkSync(negFile); } catch (e) {}
      db.setAvatarVersion(jid, Date.now());
      return buf;
    } catch (e) {
      try { fs.writeFileSync(negFile, ''); } catch (err) {}
      return null;
    }
  })();

  avatarInFlight.set(jid, task);
  try {
    return await task;
  } finally {
    avatarInFlight.delete(jid);
  }
}

function drainAvatarQueue() {
  while (avatarActive < AVATAR_CONCURRENCY && avatarQueue.length > 0) {
    const item = avatarQueue.shift();
    avatarActive++;
    fetchAndCacheAvatar(item.jid)
      .then(item.resolve, () => item.resolve(null))
      .finally(() => {
        avatarActive--;
        drainAvatarQueue();
      });
  }
}

function queueAvatarFetch(jid) {
  if (!jid) return Promise.resolve(null);
  const file = avatarFile(jid);
  const negFile = avatarNegativeFile(jid);
  if (!file || !negFile) return Promise.resolve(null);
  if (fs.existsSync(file) && fileIsFresh(file, AVATAR_TTL_MS)) return Promise.resolve(fs.readFileSync(file));
  if (fileIsFresh(negFile, AVATAR_NEGATIVE_TTL_MS)) return Promise.resolve(null);
  if (avatarInFlight.has(jid)) return avatarInFlight.get(jid);

  const queued = avatarQueue.find(q => q.jid === jid);
  if (queued) return queued.promise;

  let resolve;
  const promise = new Promise(r => { resolve = r; });
  avatarQueue.push({ jid, promise, resolve });
  drainAvatarQueue();
  return promise;
}

async function getAvatarBuffer(jid, allowFetch) {
  const file = avatarFile(jid);
  if (!file) return null;
  if (fs.existsSync(file)) {
    if (fileIsFresh(file, AVATAR_TTL_MS)) return fs.readFileSync(file);
    // Stale copy: serve immediately, refresh in the background
    queueAvatarFetch(jid);
    return fs.readFileSync(file);
  }
  if (!allowFetch) return null;
  return queueAvatarFetch(jid);
}

let avatarSweepRunning = false;
let avatarBroadcastTimer = null;

function scheduleAvatarBroadcast() {
  if (avatarBroadcastTimer) return;
  avatarBroadcastTimer = setTimeout(() => {
    avatarBroadcastTimer = null;
    broadcast('message', { sync: true });
  }, 10000);
}

// Walk every chat once per connection so DPs eventually appear for the whole list,
// not just the first page. Concurrency stays capped at 2 by the queue.
async function sweepAvatars() {
  if (avatarSweepRunning || !sock || connectionState !== 'connected' || !db.db) return;
  avatarSweepRunning = true;
  try {
    const rows = db.db.prepare('SELECT jid FROM chats ORDER BY last_message_time DESC').all();
    for (const { jid } of rows) {
      if (!sock || connectionState !== 'connected' || !db.db) break;
      if (!jid || jid.endsWith('@broadcast')) continue;
      const f = avatarFile(jid);
      const nf = avatarNegativeFile(jid);
      if (!f || !nf) continue;
      if (fs.existsSync(f) || fileIsFresh(nf, AVATAR_NEGATIVE_TTL_MS)) continue;
      const buf = await queueAvatarFetch(jid);
      if (buf) scheduleAvatarBroadcast();
      await new Promise(r => setTimeout(r, 120));
    }
  } catch (e) {
    console.error('[Avatar] Sweep failed:', e.message);
  } finally {
    avatarSweepRunning = false;
  }
}

let lidBroadcastTimer = null;
function scheduleLidBroadcast() {
  if (lidBroadcastTimer) return;
  lidBroadcastTimer = setTimeout(() => {
    lidBroadcastTimer = null;
    broadcast('message', { sync: true });
  }, 2000);
}

async function initBaileys() {
  if (isInitializing) return;
  isInitializing = true;

  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  if (sock) {
    try {
      sock.ev.removeAllListeners();
      sock.end(undefined);
    } catch (e) {}
    sock = null;
  }

  try {
    if (!baileys) {
      baileys = await import('../lib/index.js');
    }

    const {
      makeWASocket,
      useMultiFileAuthState,
      DisconnectReason,
      fetchLatestBaileysVersion,
      fetchLatestWaWebVersion,
      makeCacheableSignalKeyStore,
      Browsers,
      jidNormalizedUser
    } = baileys;

    const authDir = path.join(__dirname, '..', 'baileys_auth_info');
    if (!fs.existsSync(authDir)) {
      fs.mkdirSync(authDir, { recursive: true });
    }

    const { state, saveCreds } = await useMultiFileAuthState(authDir);
    let version = cachedWaVersion;
    let isLatestVersion = Boolean(version);
    if (!version || (Date.now() - cachedWaVersionAt > WA_VERSION_TTL_MS)) {
      const fetchOpts = typeof AbortSignal !== 'undefined' && AbortSignal.timeout
        ? { signal: AbortSignal.timeout(2500) }
        : {};
      let versionRes = await (fetchLatestWaWebVersion ? fetchLatestWaWebVersion(fetchOpts) : fetchLatestBaileysVersion(fetchOpts))
        .catch(() => null);
      if (!versionRes?.isLatest) {
        const fb = await fetchLatestBaileysVersion(fetchOpts).catch(() => null);
        if (fb?.version) versionRes = fb;
      }
      if (versionRes?.version) {
        version = versionRes.version;
        isLatestVersion = Boolean(versionRes.isLatest);
        cachedWaVersion = version;
        cachedWaVersionAt = Date.now();
      } else {
        version = DEFAULT_WA_VERSION;
        isLatestVersion = false;
      }
    }
    console.log(`[Baileys] Connecting with WA Web version ${version.join('.')} (latest=${isLatestVersion})`);

    // Logging
    const P = require('pino');
    const logger = P({ level: 'silent' });

    pairingInProgress = Boolean((state.creds?.registered || state.creds?.account) && state.creds?.me?.id);
    connectionState = 'connecting';
    broadcast('status', buildStatusPayload());

    sock = makeWASocket({
      version,
      logger,
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, logger),
      },
      // Chrome web client type is required by WhatsApp for Phone Pairing Code linking (Desktop/UWP is ignored)
      browser: Browsers.windows('Chrome'),
      printQRInTerminal: false,
      generateHighQualityLinkPreview: true,
      syncFullHistory: false,
      shouldSyncHistoryMessage: (msg) => msg.syncType !== 1, // Skip massive full archive for fast 2-second sync
      markOnlineOnConnect: true,
    });

    sock.ev.on('creds.update', async () => {
      await saveCreds();
      if ((state.creds?.registered || state.creds?.account) && state.creds?.me?.id && connectionState !== 'connected' && !pairingInProgress) {
        pairingInProgress = true;
        currentQR = null;
        currentQRDataUrl = null;
        connectionState = 'connecting';
        broadcast('status', buildStatusPayload());
      }
    });

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr, isNewLogin } = update;

      if (isNewLogin && connectionState !== 'connected') {
        pairingInProgress = true;
        currentQR = null;
        currentQRDataUrl = null;
        connectionState = 'connecting';
        broadcast('status', buildStatusPayload());
      }

      if (qr) {
        pairingInProgress = false;
        currentQR = qr;
        connectionState = 'qr_ready';
        try {
          currentQRDataUrl = await QRCode.toDataURL(qr, {
            margin: 2,
            width: 320,
            errorCorrectionLevel: 'M'
          });
        } catch (e) {
          currentQRDataUrl = null;
        }
        console.log('[Baileys] QR Code ready for scan');
        broadcast('qr', { qr, qrDataUrl: currentQRDataUrl });
        broadcast('status', buildStatusPayload());
      }

      if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const isLoggedOut = statusCode === DisconnectReason.loggedOut;
        const isRestartRequired = statusCode === DisconnectReason.restartRequired;

        if (isLoggedOut) {
          console.log('[Baileys] Session logged out (401). Resetting credentials and hiding account data...');
          clearAccountSessionAndCache('disconnected', { deleteData: false });
          reconnectTimer = setTimeout(initBaileys, 1000);
        } else if (isRestartRequired) {
          reconnectAttempts = 0;
          connectionState = 'connecting';
          broadcast('status', buildStatusPayload());
          console.log('[Baileys] Restart required (515). Reconnecting immediately...');
          reconnectTimer = setTimeout(initBaileys, 200);
        } else {
          if (statusCode === 405) {
            cachedWaVersion = null;
          }
          // Clear half-initialized creds.me from an expired/incomplete pairing code so reconnect doesn't 401
          if (!state.creds?.registered && !state.creds?.account && state.creds?.me?.id) {
            state.creds.me = undefined;
            state.creds.pairingCode = undefined;
            try { await saveCreds(); } catch (e) {}
          }
          pairingInProgress = false;
          connectionState = 'disconnected';
          currentQR = null;
          currentQRDataUrl = null;
          connectedUser = null;
          connectedPhone = null;
          broadcast('status', buildStatusPayload());
          // Back off up to 60s: tight retry loops against a 405 storm get throttled harder.
          const backoff = Math.min(60000, 3000 * Math.pow(2, reconnectAttempts));
          reconnectAttempts = Math.min(reconnectAttempts + 1, 5);
          const errMsg = lastDisconnect?.error?.message ? ` (${lastDisconnect.error.message})` : '';
          console.log(`[Baileys] Connection closed (code: ${statusCode || 'unknown'})${errMsg}. Reconnecting in ${Math.round(backoff / 1000)}s...`);
          reconnectTimer = setTimeout(initBaileys, backoff);
        }
      } else if (connection === 'open') {
        reconnectAttempts = 0;
        pairingInProgress = false;
        connectionState = 'connected';
        currentQR = null;
        currentQRDataUrl = null;
        const meJid = sock?.user ? jidNormalizedUser(sock.user.id) : null;
        const meLid = sock?.user?.lid ? jidNormalizedUser(sock.user.lid).split('@')[0] : '';
        connectedPhone = meJid ? meJid.split('@')[0] : null;
        const account = db.activateTenant({
          waKey: connectedPhone || meLid,
          phone: connectedPhone,
          lid: meLid,
          name: sock?.user?.name || ''
        });
        connectedUser = sock?.user?.name || (meJid ? db.getDisplayName(meJid, connectedPhone) : 'WhatsApp User');
        console.log(`[Baileys] 🎉 ACCOUNT CONNECTED SUCCESSFULLY! Logged in as: ${connectedUser} (Phone: ${connectedPhone}, JID: ${meJid}, Wapflow ID: ${account?.userId || 'none'})`);
        if (meJid) queueAvatarFetch(meJid);
        broadcast('status', buildStatusPayload());

        // Fetch all participating groups to get real subjects (e.g. CogCulture, Dev Team CC)
        setTimeout(async () => {
          try {
            if (sock && db.getChatScope() !== 'direct') {
              const groups = await sock.groupFetchAllParticipating();
              if (groups) {
                const groupList = Object.values(groups);
                console.log(`[Baileys] Fetched ${groupList.length} participating groups`);
                const allParticipants = [];
                for (const g of groupList) {
                  if (g.id && g.subject) {
                    db.updateGroupName(g.id, g.subject);
                  }
                  if (Array.isArray(g.participants)) {
                    for (const p of g.participants) {
                      if (p.id) {
                        allParticipants.push({
                          jid: p.id,
                          name: p.name || null,
                          notify: p.notify || null,
                          phone: p.phoneNumber || (p.id.endsWith('@s.whatsapp.net') ? p.id.split('@')[0] : null),
                          lid: p.lid || (p.id.endsWith('@lid') ? p.id.split('@')[0] : null)
                        });
                      }
                    }
                  }
                }
                if (allParticipants.length > 0) {
                  db.saveContactsBatch(allParticipants);
                }
                for (const g of groupList) {
                  if (g.id && Array.isArray(g.participants)) {
                    db.saveGroupAdmins(g.id, g.participants);
                  }
                }
                await resolveNewsletterNames();
                broadcast('message', { sync: true });
              } else {
                const resolvedChannels = await resolveNewsletterNames();
                if (resolvedChannels > 0) broadcast('message', { sync: true });
              }
            } else if (sock) {
              const resolvedChannels = await resolveNewsletterNames();
              if (resolvedChannels > 0) broadcast('message', { sync: true });
            }
          } catch (e) {
            console.error('[Baileys] Failed to fetch participating groups:', e.message);
          }
        }, 1500);

        // Best-effort recovery of legacy 'Group Member' sender rows once sync settles
        setTimeout(async () => {
          try {
            if (!sock || connectionState !== 'connected') return;
            const before = db.db.prepare("SELECT COUNT(*) c FROM messages WHERE sender = 'Group Member'").get().c;
            if (!before) return;
            console.log(`[Baileys] Auto backfill: recovering senders for ${before} 'Group Member' rows...`);
            await runSenderBackfill({ maxChats: 8, maxRounds: 3 });
            const after = db.db.prepare("SELECT COUNT(*) c FROM messages WHERE sender = 'Group Member'").get().c;
            console.log(`[Baileys] Auto backfill done: 'Group Member' rows ${before} -> ${after}`);
          } catch (e) {
            console.error('[Baileys] Auto backfill failed:', e.message);
          }
        }, 90000);

        // Fill in DPs for the rest of the chat list in the background
        setTimeout(() => { sweepAvatars(); }, 30000);

        // A collection with no version file never synced (usually the address book).
        // Force a snapshot so contact names resolve for group senders and chats, and
        // incrementally resync contact/LID collections to pick up newly saved phone contacts.
        setTimeout(async () => {
          try {
            const collections = ['critical_block', 'critical_unblock_low', 'regular_high', 'regular_low', 'regular'];
            const missing = collections.filter(name => !fs.existsSync(path.join(authDir, `app-state-sync-version-${name}.json`)));
            if (missing.length && sock) {
              console.log('[Baileys] App-state collections never synced, resyncing:', missing.join(','));
              await sock.resyncAppState(missing, true);
            }
            const contactCollections = ['critical_unblock_low', 'regular_low', 'regular'].filter(name => !missing.includes(name));
            if (contactCollections.length && sock && connectionState === 'connected') {
              await sock.resyncAppState(contactCollections, false);
            }
            db.syncLidMappings();
          } catch (e) {
            console.error('[Baileys] App-state heal failed:', e);
          }
        }, 12000);
      }
    });

    // History sync from WhatsApp on initial pairing (fast batch processing)
    sock.ev.on('messaging-history.set', ({ chats, contacts, messages, lidPnMappings, syncType }) => {
      try {
      const isOnDemand = syncType === 6;
      console.log(`[Baileys] Fast history sync: ${chats?.length || 0} chats, ${contacts?.length || 0} contacts, ${messages?.length || 0} messages`);
      if (isOnDemand) {
        const sample = (messages || []).slice(0, 5).map(m => ({
          id: m.key?.id,
          remoteJid: m.key?.remoteJid,
          participant: m.key?.participant,
          participantPn: m.key?.participantPn,
          fromMe: m.key?.fromMe,
          pushName: m.pushName,
          hasMessage: !!m.message
        }));
        const withBody = (messages || []).filter(m => m.message).length;
        const withParticipant = (messages || []).filter(m => m.key?.participant).length;
        console.log(`[Baileys] ON_DEMAND stats: total=${messages?.length || 0} withBody=${withBody} withParticipant=${withParticipant} sample=${JSON.stringify(sample)}`);
      }

      syncStatus = {
        state: 'syncing',
        chatsCount: 0,
        messagesCount: 0,
        lastSyncedAt: null,
        message: 'Syncing messages and contacts...'
      };
      if (!isOnDemand) broadcast('sync_status', syncStatus);

      // 1. Process LID to Phone mappings
      if (lidPnMappings) {
        for (const m of lidPnMappings) {
          if (m.lid && m.pn) {
            const lid = String(m.lid).split('@')[0];
            const pn = String(m.pn).split('@')[0];
            db.saveContact({ jid: `${pn}@s.whatsapp.net`, phone: pn, lid });
            db.saveContact({ jid: `${lid}@lid`, phone: pn, lid });
          }
        }
      }

      // 2. Process contacts list (address book names & push names)
      if (contacts) {
        for (const c of contacts) {
          if (c.id) {
            db.saveContact({
              jid: c.id,
              name: c.name || null,
              notify: c.notify || null,
              phone: c.phoneNumber || (String(c.id).endsWith('@s.whatsapp.net') ? c.id : null),
              lid: c.lid || (String(c.id).endsWith('@lid') ? c.id : null)
            });
          }
        }
      }
      db.syncLidMappings();

      // 3. Batch save chats in transaction
      if (chats) {
        db.saveChatsBatch(chats);
      }

      // 4. Batch save messages in transaction
      if (messages) {
        db.saveMessagesBatch(messages);
      }

      try {
        const totalChats = db.getChats().length;
        const totalMsgs = db.getStats().messagesSynced;
        syncStatus = {
          state: 'completed',
          chatsCount: totalChats,
          messagesCount: totalMsgs,
          lastSyncedAt: Date.now(),
          message: `Synced ${totalChats} chats · ${totalMsgs.toLocaleString()} messages`
        };
        if (!isOnDemand) {
          db.addSyncLog({
            scope: db.getChatScope(),
            chatsCount: totalChats,
            messagesCount: totalMsgs,
            message: syncStatus.message
          });
        }
      } catch (e) {
        syncStatus.state = 'completed';
      }
      if (isOnDemand) {
        broadcast('message', { sync: true });
        return;
      }

      broadcast('sync_status', syncStatus);
      broadcast('message', { sync: true });
      } catch (err) {
        console.error('[Baileys] Error processing history sync:', err);
      }
    });

    // Handle real-time contact upserts & updates
    sock.ev.on('contacts.upsert', (newContacts) => {
      try {
        for (const c of newContacts) {
          if (c.id) {
            db.saveContact({
              jid: c.id,
              name: c.name || null,
              notify: c.notify || null,
              phone: c.phoneNumber || (String(c.id).endsWith('@s.whatsapp.net') ? c.id : null),
              lid: c.lid || (String(c.id).endsWith('@lid') ? c.id : null)
            });
          }
        }
        broadcast('message', { sync: true });
      } catch (err) {
        console.error('[Baileys] Error in contacts.upsert:', err);
      }
    });

    sock.ev.on('contacts.update', (updates) => {
      try {
        for (const c of updates) {
          if (c.id) {
            db.saveContact({
              jid: c.id,
              name: c.name || null,
              notify: c.notify || null,
              phone: c.phoneNumber || (String(c.id).endsWith('@s.whatsapp.net') ? c.id : null),
              lid: c.lid || (String(c.id).endsWith('@lid') ? c.id : null)
            });
            // Profile picture changed / removed -> drop the cached avatar so it's refetched
            if (c.imgUrl !== undefined) {
              invalidateAvatar(c.id);
            }
          }
        }
        broadcast('message', { sync: true });
      } catch (err) {
        console.error('[Baileys] Error in contacts.update:', err);
      }
    });

    // Learn LID <-> phone mappings as Baileys discovers them and link the two contact rows
    sock.ev.on('lid-mapping.update', ({ lid, pn }) => {
      try {
        if (!lid || !pn) return;
        const lidDigits = String(lid).split(':')[0].split('@')[0].replace(/\D/g, '');
        const pnDigits = String(pn).split(':')[0].split('@')[0].replace(/\D/g, '');
        if (!lidDigits || !pnDigits) return;
        db.saveContact({ jid: `${pnDigits}@s.whatsapp.net`, phone: pnDigits, lid: lidDigits });
        db.saveContact({ jid: `${lidDigits}@lid`, phone: pnDigits, lid: lidDigits });
        scheduleLidBroadcast();
      } catch (err) {
        console.error('[Baileys] Error in lid-mapping.update:', err);
      }
    });

    // Handle incoming chat list updates
    sock.ev.on('chats.upsert', (newChats) => {
      try {
        db.saveChatsBatch(newChats);
        broadcast('message', { sync: true });
      } catch (err) {
        console.error('[Baileys] Error in chats.upsert:', err);
      }
    });

    sock.ev.on('chats.update', (updates) => {
      try {
        db.saveChatsBatch(updates);
        broadcast('message', { sync: true });
      } catch (err) {
        console.error('[Baileys] Error in chats.update:', err);
      }
    });

    sock.ev.on('group-participants.update', async ({ id, action }) => {
      try {
        if (!id || !sock) return;
        if (action === 'promote' || action === 'demote' || action === 'add' || action === 'remove') {
          const meta = await sock.groupMetadata(id).catch(() => null);
          if (meta && Array.isArray(meta.participants)) {
            db.saveGroupAdmins(id, meta.participants);
            broadcast('message', { sync: true });
          }
        }
      } catch (err) {}
    });

    // Handle incoming & outgoing messages
    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      try {
        const activeScope = db.getChatScope();
        for (const msg of messages) {
      if (!msg.message) continue;

      const chatJid = msg.key.remoteJid;
      if (!db.isJidAllowedByScope(chatJid, activeScope)) continue;
      const fromMe = Boolean(msg.key.fromMe);
      const editInfo = db.extractEditedMessageInfo(msg.message);
      const id = (editInfo && editInfo.targetMessageId) ? editInfo.targetMessageId : msg.key.id;
      const timestamp = (msg.messageTimestamp ? Number(msg.messageTimestamp) * 1000 : Date.now());
      const isDirectlyEdited = Boolean(editInfo?.targetMessageId || msg.message?.editedMessage);
      const editedAt = isDirectlyEdited ? (editInfo?.editedAt || timestamp) : null;

      if (editInfo && editInfo.targetMessageId) {
        const editExtracted = db.extractMessageMedia(editInfo.editedContent);
        const editedText = editExtracted.text || (editExtracted.media_filename ? `📎 ${editExtracted.media_filename}` : '');
        if (editedText || editExtracted.media_type) {
          const editRes = db.applyMessageEdit({
            chatJid,
            targetMessageId: editInfo.targetMessageId,
            editedText,
            editedAt: editedAt || Date.now(),
            media_type: editExtracted.media_type,
            media_filename: editExtracted.media_filename,
            media_mimetype: editExtracted.media_mimetype,
            media_size: editExtracted.media_size
          });
          if (editRes.messageUpdated) {
            broadcast('message', { sync: true });
          }
          if (editRes.updatedAlerts?.length) {
            broadcast('alert_updated', editRes.updatedAlerts);
          }
          if (editRes.existedInMessages) {
            continue;
          }
        } else {
          continue;
        }
      }

      const sourceMsgContent = (editInfo && editInfo.editedContent) ? editInfo.editedContent : msg.message;
      const { content, doc, img, vid, aud, stk, media_type, media_filename, media_mimetype, media_size, text, quoted_stanza_id, mentioned_jids } = db.extractMessageMedia(sourceMsgContent);
      if (!text && !media_type) {
        if (db.isContentlessMessage(content)) {
          try { db.db.prepare("DELETE FROM messages WHERE id = ? AND media_type IS NULL AND (text IS NULL OR text = '')").run(id); } catch (e) {}
          continue;
        }
        console.log('[Baileys] Skipping unhandled empty message:', id, Object.keys(content || {}));
        continue;
      }

      const isGroup = chatJid?.endsWith('@g.us');
      const participant = msg.key.participant || msg.participant;
      const participantAlt = msg.key.participantAlt || msg.key.participantPn || null;
      const remoteAlt = msg.key.remoteJidAlt || msg.key.senderPn || null;

      const linkLidPnPair = (a, b) => {
        if (!a || !b) return;
        const sa = String(a);
        const sb = String(b);
        let lidStr = null;
        let pnStr = null;
        if (sa.endsWith('@lid') && sb.endsWith('@s.whatsapp.net')) {
          lidStr = sa;
          pnStr = sb;
        } else if (sb.endsWith('@lid') && sa.endsWith('@s.whatsapp.net')) {
          lidStr = sb;
          pnStr = sa;
        }
        if (!lidStr || !pnStr) return;
        const lidDigits = lidStr.split(':')[0].split('@')[0].replace(/\D/g, '');
        const pnDigits = pnStr.split(':')[0].split('@')[0].replace(/\D/g, '');
        if (lidDigits && pnDigits) {
          db.saveContact({ jid: `${pnDigits}@s.whatsapp.net`, phone: pnDigits, lid: lidDigits });
          db.saveContact({ jid: `${lidDigits}@lid`, phone: pnDigits, lid: lidDigits });
        }
      };

      if (isGroup) {
        linkLidPnPair(participant, participantAlt);
      } else {
        linkLidPnPair(chatJid, remoteAlt);
      }

      let contactName = 'Me';
      if (!fromMe) {
        if (msg.pushName) {
          if (participant) {
            db.saveContact({ jid: participant, notify: msg.pushName });
          } else if (chatJid) {
            db.saveContact({ jid: chatJid, notify: msg.pushName });
          }
          contactName = db.getDisplayName(participant || chatJid, msg.pushName);
        } else if (isGroup && participant) {
          contactName = db.getDisplayName(participant, null);
        } else {
          contactName = db.getDisplayName(chatJid, null);
        }
      }

      // Save to SQLite
      db.saveMessage({
        id,
        chat_jid: chatJid,
        sender: contactName,
        text,
        timestamp,
        from_me: fromMe,
        status: db.mapWaStatus ? db.mapWaStatus(msg.status, fromMe) : (fromMe ? 'sent' : 'received'),
        participant: participant || null,
        media_type,
        media_filename,
        media_mimetype,
        media_size,
        raw_message: (doc || img || vid || aud || stk) ? JSON.stringify(msg) : null,
        quoted_stanza_id,
        is_edited: isDirectlyEdited ? 1 : 0,
        edited_at: editedAt
      });

      const isAlertEligibleChat = Boolean(
        chatJid &&
        chatJid !== 'status@broadcast' &&
        !chatJid.endsWith('@broadcast') &&
        !chatJid.endsWith('@newsletter') &&
        chatJid !== '0@s.whatsapp.net' &&
        chatJid !== '0@c.us'
      );

      if (isAlertEligibleChat) {
        const effectiveSenderJid = isGroup ? (participant || participantAlt || null) : chatJid;
        const repliedAlerts = db.markAlertsRepliedOnMessage({
          chatJid,
          replyMsgId: id,
          replySenderJid: fromMe ? 'Me' : effectiveSenderJid,
          replySenderName: fromMe ? (connectedUser || 'Me') : contactName,
          replyText: text || (media_filename ? `📎 ${media_filename}` : ''),
          replyTimestamp: timestamp,
          quotedStanzaId: quoted_stanza_id,
          mentionedJids: mentioned_jids,
          fromMe
        });
        if (repliedAlerts.length > 0) {
          broadcast('alert_updated', repliedAlerts);
        }

        if (!fromMe && db.getSetting('alert_watched_enabled', '1') !== '0') {
          const watchedMatch = db.findWatchedPersonMatch({
            participant: effectiveSenderJid,
            participantAlt: isGroup ? participantAlt : null,
            senderName: contactName
          });
          if (watchedMatch && timestamp >= (watchedMatch.created_at || 0)) {
            const newAlert = db.createWatchedPersonAlert({
              watchedPerson: watchedMatch,
              chatJid,
              messageId: id,
              senderJid: effectiveSenderJid,
              senderName: contactName,
              messageText: text || (media_filename ? `📎 ${media_filename}` : ''),
              messageTimestamp: timestamp,
              isEdited: isDirectlyEdited,
              editedAt
            });
            if (newAlert) {
              broadcast('alert', newAlert);
            }
          }
        }
      }

      broadcast('message', {
        id,
        chat_jid: chatJid,
        sender: fromMe ? 'Me' : contactName,
        text,
        timestamp,
        from_me: fromMe,
        participant: participant || null,
        media_type,
        media_filename,
        media_mimetype,
        media_size
      });

      // Background download for media attachments if connected
      if ((doc || img || vid || aud) && baileys && sock) {
        (async () => {
          try {
            const mediaDir = db.getTenantMediaDir();
            if (!mediaDir) return;
            if (!fs.existsSync(mediaDir)) fs.mkdirSync(mediaDir, { recursive: true });
            const buffer = await baileys.downloadMediaMessage(
              msg,
              'buffer',
              {},
              { logger: sock.logger, reuploadRequest: (m) => sock.updateMediaMessage(m) }
            );
            if (buffer) {
              const ext = media_filename ? path.extname(media_filename) : (media_type === 'document' ? '.pdf' : media_type === 'image' ? '.jpg' : '.bin');
              const savePath = path.join(mediaDir, `${id}${ext}`);
              fs.writeFileSync(savePath, buffer);
              db.updateMediaPath(id, savePath);
            }
          } catch (e) {
            // Background media download error is non-fatal
          }
        })();
      }

      // Execute Automation / Filter Rules if incoming message
      if (!fromMe && text) {
        const rules = db.getRules().filter(r => r.enabled === 1);
        const lowerText = text.toLowerCase();
        const isGroup = chatJid.endsWith('@g.us');
        const ownerInfo = db.getOwnerInfo();

        for (const rule of rules) {
          if (Array.isArray(rule.target_chats) && rule.target_chats.length > 0) {
            if (!rule.target_chats.includes(chatJid)) continue;
          } else {
            if (rule.condition && rule.condition.includes('not a group') && isGroup) {
              continue;
            }
            if (rule.condition && rule.condition.includes('group') && !rule.condition.includes('not a group') && !isGroup) {
              continue;
            }
          }

          const keywords = (rule.keyword || '').split(',').map(k => k.trim().toLowerCase()).filter(Boolean);
          const keywordMatched = keywords.length > 0 && keywords.some(kw => lowerText.includes(kw));

          let mentionMatched = false;
          const mentionType = rule.mention || 'none';
          if (mentionType === 'all') {
            mentionMatched = /@(?:all|everyone|here|channel)\b/i.test(text);
          } else if (mentionType === 'owner') {
            mentionMatched = db.messageMentionsOwner(text, ownerInfo);
          } else if (mentionType === 'anyone') {
            mentionMatched = /@(?:\+?[0-9\s]{8,20}|[A-Za-z0-9_.-]+)/.test(text);
          } else if (mentionType === 'group_admin') {
            if (isGroup) {
              if (db.getGroupAdmins(chatJid).length === 0 && sock) {
                try {
                  const meta = await sock.groupMetadata(chatJid);
                  if (meta && Array.isArray(meta.participants)) {
                    db.saveGroupAdmins(chatJid, meta.participants);
                  }
                } catch (e) {}
              }
              mentionMatched = db.messageMentionsGroupAdmin(chatJid, text, mentioned_jids);
            }
          } else if (mentionType === 'custom') {
            mentionMatched = db.messageMentionsTargets(text, rule.mention_targets, mentioned_jids);
          }

          const matched = (keywords.length > 0 && mentionType !== 'none')
            ? (keywordMatched && mentionMatched)
            : (keywordMatched || mentionMatched);

          if (matched) {
            const keywordUsed = keywordMatched ? (keywords.find(kw => lowerText.includes(kw)) || rule.keyword) : `@${mentionType}`;
            
            // Log trigger
            db.logTrigger({
              rule_id: rule.id,
              rule_name: rule.name,
              chat_jid: chatJid,
              contact_name: contactName,
              matched_keyword: keywordUsed,
              action_taken: rule.action || 'Matched filter'
            });

            broadcast('trigger', {
              rule_id: rule.id,
              rule_name: rule.name,
              chat_jid: chatJid,
              contact_name: contactName,
              action_taken: rule.action || 'Matched filter',
              created_at: Date.now()
            });

            // ONLY send auto-reply if global toggle is ON, rule action is Auto-reply, AND template has text
            const autoRepliesAllowed = db.getSetting('auto_replies_enabled', '1') !== '0';
            if (autoRepliesAllowed && rule.action === 'Auto-reply' && rule.template && rule.template.trim()) {
              const replyText = rule.template.replace(/\{name\}/gi, contactName);
              const delayMs = (rule.delay_sec || 0) * 1000;

              setTimeout(async () => {
                try {
                  if (sock && connectionState === 'connected') {
                    const sentMsg = await sock.sendMessage(chatJid, { text: replyText });
                    const sentId = sentMsg?.key?.id || `auto_${Date.now()}`;
                    const sentTs = Date.now();
                    db.saveMessage({
                      id: sentId,
                      chat_jid: chatJid,
                      sender: 'Me',
                      text: replyText,
                      timestamp: sentTs,
                      from_me: true,
                      status: 'sent'
                    });
                    db.addAuditLog({
                      eventType: 'auto_reply_sent',
                      chatJid,
                      chatName: db.getDisplayName(chatJid, null),
                      actor: 'Automation Rule',
                      targetPerson: contactName,
                      messageId: sentId,
                      summary: replyText,
                      details: `Rule: ${rule.name}`,
                      createdAt: sentTs
                    });

                    broadcast('message', {
                      id: sentId,
                      chat_jid: chatJid,
                      sender: 'Me',
                      text: replyText,
                      timestamp: Date.now(),
                      from_me: true,
                      is_auto: true
                    });
                  }
                } catch (err) {
                  console.error('Failed to send auto-reply:', err);
                }
              }, delayMs);
            }

            break; // Stop after first matched rule
          }
        }
      }
    }
  } catch (err) {
    console.error('[Baileys] Error processing incoming messages:', err);
  }
});

    sock.ev.on('messages.update', (updates) => {
      try {
        let changed = false;
        const updatedAlertsAll = [];
        for (const item of updates || []) {
          const msgId = item?.key?.id;
          if (!msgId) continue;

          const editedPayload = item?.update?.message?.editedMessage?.message || item?.update?.message?.editedMessage;
          if (editedPayload) {
            const editExtracted = db.extractMessageMedia(editedPayload);
            const editedText = editExtracted.text || (editExtracted.media_filename ? `📎 ${editExtracted.media_filename}` : '');
            const editTs = item.update.messageTimestamp ? Number(item.update.messageTimestamp) * 1000 : Date.now();
            if (editedText || editExtracted.media_type) {
              const editRes = db.applyMessageEdit({
                chatJid: item.key?.remoteJid || null,
                targetMessageId: msgId,
                editedText,
                editedAt: editTs,
                media_type: editExtracted.media_type,
                media_filename: editExtracted.media_filename,
                media_mimetype: editExtracted.media_mimetype,
                media_size: editExtracted.media_size
              });
              if (editRes.messageUpdated) changed = true;
              if (editRes.updatedAlerts?.length) updatedAlertsAll.push(...editRes.updatedAlerts);
            }
          }

          const rawStatus = item?.update?.status;
          if (rawStatus === undefined || rawStatus === null) continue;
          const mapped = db.mapWaStatus ? db.mapWaStatus(rawStatus, true) : null;
          if (mapped && db.updateMessageStatus && db.updateMessageStatus(msgId, mapped)) {
            changed = true;
          }
        }
        if (changed) {
          broadcast('message', { sync: true });
        }
        if (updatedAlertsAll.length > 0) {
          broadcast('alert_updated', updatedAlertsAll);
        }
      } catch (err) {
        console.error('[Baileys] Error processing messages.update:', err);
      }
    });
  } catch (err) {
    console.error('[Baileys] Initialization error:', err);
  } finally {
    isInitializing = false;
  }
}

// REST & SSE Server
const PORT = process.env.API_PORT || 3001;
const server = http.createServer(async (req, res) => {
  // CORS
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  // SSE Events Endpoint
  if (pathname === '/api/events') {
    req.setTimeout(0);
    res.setTimeout(0);
    req.socket?.setKeepAlive?.(true);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(`event: status\ndata: ${JSON.stringify(buildStatusPayload())}\n\n`);
    res.write(`event: sync_status\ndata: ${JSON.stringify(syncStatus)}\n\n`);
    sseClients.push(res);

    const keepAliveTimer = setInterval(() => {
      if (res.writableEnded || res.destroyed) {
        clearInterval(keepAliveTimer);
        return;
      }
      try {
        res.write(': keepalive\n\n');
      } catch (e) {
        clearInterval(keepAliveTimer);
      }
    }, 25000);

    req.on('close', () => {
      clearInterval(keepAliveTimer);
      sseClients = sseClients.filter(c => c !== res);
    });
    return;
  }

  // Parse JSON Body
  let body = {};
  if (req.method === 'POST' || req.method === 'PATCH' || req.method === 'PUT') {
    const buffers = [];
    for await (const chunk of req) {
      buffers.push(chunk);
    }
    const raw = Buffer.concat(buffers).toString('utf8');
    if (raw) {
      try { body = JSON.parse(raw); } catch (e) {}
    }
  }

  res.setHeader('Content-Type', 'application/json');

  try {
    if (pathname === '/api/status') {
      res.writeHead(200);
      res.end(JSON.stringify(buildStatusPayload()));
    } else if (pathname === '/api/reconnect') {
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (sock) {
        try {
          sock.ev.removeAllListeners();
          sock.end(undefined);
        } catch (e) {}
        sock = null;
      }
      // If not connected, clear auth files so a fresh QR is generated
      if (connectionState !== 'connected') {
        const authDir = path.join(__dirname, '..', 'baileys_auth_info');
        try {
          fs.rmSync(authDir, { recursive: true, force: true });
          fs.mkdirSync(authDir, { recursive: true });
        } catch (e) {}
      }
      currentQR = null;
      currentQRDataUrl = null;
      connectionState = 'connecting';
      broadcast('status', buildStatusPayload());
      setTimeout(initBaileys, 300);
      res.writeHead(200);
      res.end(JSON.stringify({ success: true, message: 'Reconnecting and generating fresh QR...' }));
    } else if (pathname === '/api/pair-code' && req.method === 'POST') {
      const { phoneNumber } = body;
      if (!phoneNumber) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: 'Phone number is required' }));
        return;
      }
      if (connectionState === 'connected' && sock?.user) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: 'Already connected' }));
        return;
      }
      const cleanNumber = String(phoneNumber).replace(/[^0-9]/g, '').replace(/^0+/, '');
      if (cleanNumber.length < 8 || cleanNumber.length > 15) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: 'Enter a valid phone number with country code (e.g. +91 8863943053)' }));
        return;
      }
      try {
        // Always ensure a clean unregistered socket in qr_ready state before requesting a pairing code
        const needsFreshSocket =
          !sock ||
          connectionState !== 'qr_ready' ||
          Boolean(sock.authState?.creds?.me?.id && !sock.authState?.creds?.registered && !sock.authState?.creds?.account);
        if (needsFreshSocket) {
          const authDir = path.join(__dirname, '..', 'baileys_auth_info');
          const credsFile = path.join(authDir, 'creds.json');
          if (fs.existsSync(credsFile)) {
            try {
              const rawCreds = JSON.parse(fs.readFileSync(credsFile, 'utf8'));
              if (rawCreds && !rawCreds.registered && !rawCreds.account && rawCreds.me) {
                delete rawCreds.me;
                delete rawCreds.pairingCode;
                fs.writeFileSync(credsFile, JSON.stringify(rawCreds, null, 2));
              }
            } catch (e) {}
          }
          if (reconnectTimer) {
            clearTimeout(reconnectTimer);
            reconnectTimer = null;
          }
          initBaileys();
          const deadline = Date.now() + 10000;
          while (Date.now() < deadline && connectionState !== 'qr_ready') {
            await new Promise(r => setTimeout(r, 150));
          }
        }
        if (!sock || connectionState !== 'qr_ready') {
          res.writeHead(503);
          res.end(JSON.stringify({ error: 'WhatsApp socket is still initializing, please try again in a moment' }));
          return;
        }
        const code = await sock.requestPairingCode(cleanNumber);
        console.log(`[Baileys] Generated pairing code for +${cleanNumber}: ${code}`);
        res.writeHead(200);
        res.end(JSON.stringify({ success: true, pairingCode: code, phoneNumber: cleanNumber }));
      } catch (err) {
        console.error('[Baileys] Error requesting pairing code:', err);
        res.writeHead(500);
        res.end(JSON.stringify({ error: err.message || 'Failed to request pairing code' }));
      }
    } else if (pathname === '/api/logout' && req.method === 'POST') {
      const deleteData = Boolean(body?.deleteData);
      console.log(`[Baileys] Logging out session (deleteData=${deleteData})...`);
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (sock) {
        try {
          await sock.logout('User logged out from web interface');
        } catch (e) {
          try { sock.end(undefined); } catch (err) {}
        }
        sock = null;
      }
      clearAccountSessionAndCache('connecting', { deleteData });
      setTimeout(initBaileys, 400);

      res.writeHead(200);
      res.end(JSON.stringify({ success: true, deleteData, message: 'Logged out successfully' }));
    } else if (pathname === '/api/settings/chat-scope' && req.method === 'GET') {
      res.writeHead(200);
      res.end(JSON.stringify({
        scope: db.getChatScope(),
        configured: db.isChatScopeConfigured()
      }));
    } else if (pathname === '/api/settings/chat-scope' && req.method === 'POST') {
      if (!isAuthenticated()) {
        res.writeHead(401);
        res.end(JSON.stringify({ error: 'Not authenticated' }));
        return;
      }
      const requestedScope = body?.scope;
      if (!['groups', 'direct', 'all'].includes(requestedScope)) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: 'Invalid scope. Use groups, direct, or all.' }));
        return;
      }
      const savedScope = db.setChatScope(requestedScope);
      broadcast('chat_scope', { scope: savedScope, configured: true });
      broadcast('alert_updated', db.getAlerts('all', 200, 'all'));
      broadcast('audit_updated', { sync: true });
      broadcast('message', { sync: true });
      res.writeHead(200);
      res.end(JSON.stringify({ success: true, scope: savedScope, configured: true }));
    } else if (pathname === '/api/settings/auto-replies' && req.method === 'GET') {
      res.writeHead(200);
      res.end(JSON.stringify({
        enabled: db.getSetting('auto_replies_enabled', '1') !== '0'
      }));
    } else if (pathname === '/api/settings/auto-replies' && req.method === 'POST') {
      if (!isAuthenticated()) {
        res.writeHead(401);
        res.end(JSON.stringify({ error: 'Not authenticated' }));
        return;
      }
      const enabled = Boolean(body?.enabled);
      db.setSetting('auto_replies_enabled', enabled ? '1' : '0');
      broadcast('settings_updated', { autoRepliesEnabled: enabled });
      res.writeHead(200);
      res.end(JSON.stringify({ success: true, enabled }));
    } else if (pathname === '/api/sync' && req.method === 'POST') {
      if (!isAuthenticated()) {
        res.writeHead(401);
        res.end(JSON.stringify({ error: 'Not authenticated' }));
        return;
      }
      const activeScope = db.getChatScope();
      const requestedChatJid = body?.chatJid ? String(body.chatJid) : null;
      syncStatus = {
        ...syncStatus,
        state: 'syncing',
        message: activeScope === 'groups'
          ? 'Syncing group chats and messages...'
          : activeScope === 'direct'
            ? 'Syncing 1-on-1 chats and messages...'
            : 'Syncing latest messages and groups...'
      };
      broadcast('sync_status', syncStatus);

      if (sock && connectionState === 'connected') {
        if (activeScope !== 'direct') {
          try {
            const groups = await sock.groupFetchAllParticipating();
            if (groups) {
              const allParticipants = [];
              for (const g of Object.values(groups)) {
                if (g.id && g.subject) {
                  db.updateGroupName(g.id, g.subject);
                }
                if (Array.isArray(g.participants)) {
                  for (const p of g.participants) {
                    if (p.id) {
                      allParticipants.push({
                        jid: p.id,
                        name: p.name || null,
                        notify: p.notify || null,
                        phone: p.phoneNumber || (p.id.endsWith('@s.whatsapp.net') ? p.id.split('@')[0] : null),
                        lid: p.lid || (p.id.endsWith('@lid') ? p.id.split('@')[0] : null)
                      });
                    }
                  }
                }
              }
              if (allParticipants.length > 0) {
                db.saveContactsBatch(allParticipants);
              }
              for (const g of Object.values(groups)) {
                if (g.id && Array.isArray(g.participants)) {
                  db.saveGroupAdmins(g.id, g.participants);
                }
              }
            }
          } catch (e) {
            console.error('[Baileys] Error fetching groups on sync:', e.message);
          }
        }
        await resolveNewsletterNames();

        const targetJids = (requestedChatJid && db.isJidAllowedByScope(requestedChatJid, activeScope))
          ? [requestedChatJid]
          : db.getChats().slice(0, 3).map(c => c.jid);
        let requestedHistory = false;
        for (const targetJid of targetJids) {
          try {
            const anchor = db.db.prepare(
              'SELECT id, timestamp, from_me FROM messages WHERE chat_jid = ? ORDER BY timestamp DESC LIMIT 1'
            ).get(targetJid);
            if (!anchor) continue;
            await sock.fetchMessageHistory(
              50,
              { remoteJid: targetJid, id: anchor.id, fromMe: !!anchor.from_me },
              anchor.timestamp
            );
            requestedHistory = true;
          } catch (e) {
            console.error('[Baileys] Error fetching history on sync for', targetJid, e.message);
          }
        }
        if (requestedHistory) {
          await new Promise(r => setTimeout(r, 1500));
        }
      }

      const scopedChats = db.getChats();
      const totalChats = scopedChats.length;
      const totalMsgs = db.getStats().messagesSynced;
      const scopeLabel = activeScope === 'groups' ? 'group chats' : activeScope === 'direct' ? 'direct chats' : 'chats';
      syncStatus = {
        state: 'completed',
        chatsCount: totalChats,
        messagesCount: totalMsgs,
        lastSyncedAt: Date.now(),
        message: `Synced ${totalChats} ${scopeLabel} · ${totalMsgs.toLocaleString()} messages`
      };
      db.addSyncLog({
        scope: activeScope,
        chatsCount: totalChats,
        messagesCount: totalMsgs,
        message: syncStatus.message
      });
      broadcast('sync_status', syncStatus);
      broadcast('message', { sync: true });

      res.writeHead(200);
      res.end(JSON.stringify({ success: true, scope: activeScope, chats: scopedChats, syncStatus, syncHistory: db.getSyncLogs(20) }));
    } else if (pathname === '/api/sync-history' && req.method === 'GET') {
      res.writeHead(200);
      res.end(JSON.stringify(isAuthenticated() ? db.getSyncLogs(25) : []));
    } else if (pathname === '/api/stats') {
      res.writeHead(200);
      res.end(JSON.stringify(isAuthenticated() ? db.getStats() : emptyStats()));
    } else if (pathname === '/api/group-debug') {
      const jid = url.searchParams.get('jid') || '919999803871-1605014333@g.us';
      if (sock && connectionState === 'connected') {
        try {
          const meta = await sock.groupMetadata(jid);
          res.writeHead(200);
          res.end(JSON.stringify({ success: true, metadata: meta }));
          return;
        } catch (e) {
          res.writeHead(500);
          res.end(JSON.stringify({ error: e.message }));
          return;
        }
      }
      res.writeHead(400);
      res.end(JSON.stringify({ error: 'Socket not connected' }));
    } else if (pathname === '/api/group-info' && req.method === 'GET') {
      if (!isAuthenticated()) {
        res.writeHead(401);
        res.end(JSON.stringify({ error: 'Not authenticated' }));
        return;
      }
      const jid = (url.searchParams.get('jid') || '').trim();
      if (!jid || !jid.endsWith('@g.us')) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: 'Valid group JID is required' }));
        return;
      }

      const normalizeParticipantJid = (raw) => (
        baileys?.jidNormalizedUser
          ? baileys.jidNormalizedUser(raw)
          : String(raw || '').replace(/:\d+(?=@)/, '')
      );
      const ownerInfo = db.getOwnerInfo();
      const myPhone = (connectedPhone || ownerInfo?.phone || '').replace(/\D/g, '');
      const myLid = (ownerInfo?.lid || (sock?.user?.lid ? normalizeParticipantJid(sock.user.lid).split('@')[0] : '')).replace(/\D/g, '');

      const hasCachedAvatar = (candidateJid) => {
        const f = candidateJid ? avatarFile(candidateJid) : null;
        return Boolean(f && fs.existsSync(f));
      };

      let meta = null;
      let cached = false;
      if (sock && connectionState === 'connected') {
        try {
          meta = await sock.groupMetadata(jid);
        } catch (e) {
          meta = null;
        }
      }

      if (meta && Array.isArray(meta.participants)) {
        if (meta.subject) db.updateGroupName(jid, meta.subject);
        const batch = meta.participants
          .filter(p => p && p.id)
          .map(p => ({
            jid: p.id,
            name: p.name || null,
            notify: p.notify || null,
            phone: p.phoneNumber || (p.id.endsWith('@s.whatsapp.net') ? p.id.split('@')[0] : null),
            lid: p.lid || (p.id.endsWith('@lid') ? p.id.split('@')[0] : null)
          }));
        if (batch.length > 0) db.saveContactsBatch(batch);
        db.saveGroupAdmins(jid, meta.participants);

        const roleRank = (role) => (role === 'superadmin' ? 0 : role === 'admin' ? 1 : 2);
        const participants = meta.participants
          .filter(p => p && p.id)
          .map(p => {
            const pJid = normalizeParticipantJid(p.id);
            let phone = p.phoneNumber ? String(p.phoneNumber).replace(/\D/g, '') : '';
            if (!phone && pJid.endsWith('@s.whatsapp.net')) {
              phone = pJid.split('@')[0].replace(/\D/g, '');
            }
            if (!phone) {
              const resolved = db.resolveLidToPhone(pJid);
              if (resolved && resolved.endsWith('@s.whatsapp.net')) {
                phone = resolved.split('@')[0].replace(/\D/g, '');
              }
            }
            const lid = p.lid
              ? String(p.lid).split('@')[0].replace(/\D/g, '')
              : (pJid.endsWith('@lid') ? pJid.split('@')[0].replace(/\D/g, '') : '');
            const avatarJid = phone ? `${phone}@s.whatsapp.net` : pJid;
            const isYou = Boolean((myPhone && phone === myPhone) || (myLid && lid === myLid));
            const rawFallback = p.name || p.notify || null;
            let name = db.getDisplayName(avatarJid, rawFallback);
            if ((!name || name === 'WhatsApp User' || name.startsWith('+')) && pJid !== avatarJid) {
              const altName = db.getDisplayName(pJid, rawFallback);
              if (altName && altName !== 'WhatsApp User') name = altName;
            }
            return {
              jid: pJid,
              avatarJid,
              avatar_ver: hasCachedAvatar(avatarJid) || hasCachedAvatar(pJid) ? 1 : 0,
              phone: phone || null,
              name: name || phone || 'WhatsApp User',
              role: p.admin === 'superadmin' || p.admin === 'admin' ? p.admin : null,
              isYou
            };
          })
          .sort((a, b) => {
            const r = roleRank(a.role) - roleRank(b.role);
            if (r !== 0) return r;
            if (a.isYou !== b.isYou) return a.isYou ? -1 : 1;
            return String(a.name || '').localeCompare(String(b.name || ''));
          });

        res.writeHead(200);
        res.end(JSON.stringify({
          jid,
          subject: meta.subject || '',
          desc: meta.desc || '',
          creation: meta.creation || null,
          owner: meta.owner ? normalizeParticipantJid(meta.owner) : null,
          size: typeof meta.size === 'number' ? meta.size : participants.length,
          participants,
          cached: false
        }));
        return;
      }

      // Fallback to cached admins when socket is offline or groupMetadata failed
      cached = true;
      const chatRow = db.db ? db.db.prepare('SELECT name FROM chats WHERE jid = ?').get(jid) : null;
      const cachedAdmins = db.getGroupAdmins(jid);
      const participants = cachedAdmins.map(a => {
        const pJid = a.participant_jid;
        const phone = a.phone ? String(a.phone).replace(/\D/g, '') : '';
        const avatarJid = phone ? `${phone}@s.whatsapp.net` : pJid;
        const isYou = Boolean((myPhone && phone === myPhone) || (myLid && a.lid === myLid));
        return {
          jid: pJid,
          avatarJid,
          avatar_ver: hasCachedAvatar(avatarJid) || hasCachedAvatar(pJid) ? 1 : 0,
          phone: phone || null,
          name: db.getDisplayName(avatarJid, null) || phone || 'WhatsApp User',
          role: a.role || 'admin',
          isYou
        };
      });

      res.writeHead(200);
      res.end(JSON.stringify({
        jid,
        subject: chatRow?.name || '',
        desc: '',
        creation: null,
        owner: null,
        size: participants.length,
        participants,
        cached
      }));
    } else if (pathname === '/api/chats') {
      if (!isAuthenticated()) {
        res.writeHead(200);
        res.end(JSON.stringify([]));
        return;
      }
      const chats = db.getChats();
      // Warm the cache for the most recent chats so the visible list has avatars ready
      for (const c of chats.slice(0, 30)) {
        queueAvatarFetch(c.jid);
      }
      res.writeHead(200);
      res.end(JSON.stringify(chats));
    } else if (pathname === '/api/chats/open-direct' && req.method === 'POST') {
      if (!isAuthenticated()) {
        res.writeHead(401);
        res.end(JSON.stringify({ error: 'Not authenticated' }));
        return;
      }
      const chat = db.resolveDirectChat({ jid: body?.jid, name: body?.name });
      if (!chat) {
        res.writeHead(404);
        res.end(JSON.stringify({ error: 'Could not resolve direct chat for tagged contact' }));
        return;
      }
      queueAvatarFetch(chat.jid);
      res.writeHead(200);
      res.end(JSON.stringify({ chat }));
    } else if (pathname.startsWith('/api/avatar/') && req.method === 'GET') {
      if (!isAuthenticated()) {
        res.writeHead(200, {
          'Content-Type': 'image/png',
          'Content-Length': TRANSPARENT_PNG_1X1.length,
          'Cache-Control': 'no-store'
        });
        res.end(TRANSPARENT_PNG_1X1);
        return;
      }
      let jid = '';
      try {
        jid = decodeURIComponent(pathname.slice('/api/avatar/'.length)).split('?')[0].trim();
      } catch (e) {
        jid = '';
      }
      const validJid = jid && /@(s\.whatsapp\.net|lid|g\.us|broadcast|hosted|hosted\.lid|newsletter)$/.test(jid);
      if (!validJid) {
        res.writeHead(200, {
          'Content-Type': 'image/png',
          'Content-Length': TRANSPARENT_PNG_1X1.length,
          'Cache-Control': 'no-store'
        });
        res.end(TRANSPARENT_PNG_1X1);
        return;
      }

      let buf = null;
      try {
        buf = await getAvatarBuffer(jid, true);
      } catch (e) {
        buf = null;
      }

      if (buf) {
        res.writeHead(200, {
          'Content-Type': sniffImageType(buf),
          'Content-Length': buf.length,
          'Cache-Control': 'public, max-age=86400'
        });
        res.end(buf);
      } else {
        res.writeHead(200, {
          'Content-Type': 'image/png',
          'Content-Length': TRANSPARENT_PNG_1X1.length,
          'Cache-Control': 'no-store'
        });
        res.end(TRANSPARENT_PNG_1X1);
      }
    } else if (pathname === '/api/messages') {
      if (!isAuthenticated()) {
        res.writeHead(200);
        res.end(JSON.stringify([]));
        return;
      }
      const chatJid = url.searchParams.get('chatJid');
      const limit = parseInt(url.searchParams.get('limit') || '100', 10);
      const before = url.searchParams.get('before') ? Number(url.searchParams.get('before')) : null;
      if (!chatJid || !chatJid.trim()) {
        res.writeHead(200);
        res.end(JSON.stringify([]));
        return;
      }
      res.writeHead(200);
      res.end(JSON.stringify(db.getMessages(chatJid, limit, before)));
    } else if (pathname.startsWith('/api/media/') && req.method === 'GET') {
      if (!isAuthenticated()) {
        res.writeHead(401);
        res.end(JSON.stringify({ error: 'Not authenticated' }));
        return;
      }
      let msgId = '';
      try {
        msgId = decodeURIComponent(pathname.slice('/api/media/'.length)).split('?')[0].trim();
      } catch (e) {
        msgId = pathname.replace('/api/media/', '').split('?')[0].trim();
      }
      const queryFilename = url.searchParams.get('filename');
      const forceDownload = url.searchParams.get('download') === '1';

      if (!msgId) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: 'Missing message ID' }));
        return;
      }

      const mediaDir = db.getTenantMediaDir();
      if (!mediaDir) {
        res.writeHead(401);
        res.end(JSON.stringify({ error: 'Not authenticated' }));
        return;
      }
      if (!fs.existsSync(mediaDir)) {
        fs.mkdirSync(mediaDir, { recursive: true });
      }

      const mimeTypes = {
        '.pdf': 'application/pdf',
        '.doc': 'application/msword',
        '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        '.xls': 'application/vnd.ms-excel',
        '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        '.ppt': 'application/vnd.ms-powerpoint',
        '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.webp': 'image/webp',
        '.mp4': 'video/mp4',
        '.mp3': 'audio/mp3',
        '.ogg': 'audio/ogg',
        '.zip': 'application/zip'
      };

      // 1. Check if media already downloaded and exists in data/media/
      try {
        const existingFiles = fs.readdirSync(mediaDir);
        const matchedFile = existingFiles.find(f => f.startsWith(msgId));

        if (matchedFile) {
          const filePath = path.join(mediaDir, matchedFile);
          const stat = fs.statSync(filePath);
          const ext = path.extname(matchedFile).toLowerCase();
          const contentType = mimeTypes[ext] || 'application/octet-stream';
          const finalFilename = queryFilename || matchedFile;

          res.writeHead(200, {
            'Content-Type': contentType,
            'Content-Length': stat.size,
            'Content-Disposition': `${forceDownload ? 'attachment' : 'inline'}; filename="${encodeURIComponent(finalFilename)}"`
          });
          fs.createReadStream(filePath).pipe(res);
          return;
        }
      } catch (readDirErr) {}

      // 2. Check if we have raw_message in DB to download via Baileys
      const msgRecord = db.getMessageWithRaw ? db.getMessageWithRaw(msgId) : null;
      if (msgRecord && msgRecord.raw_message && baileys && sock) {
        try {
          const parsedMsg = JSON.parse(msgRecord.raw_message);
          const buffer = await baileys.downloadMediaMessage(
            parsedMsg,
            'buffer',
            {},
            { logger: sock.logger, reuploadRequest: (m) => sock.updateMediaMessage(m) }
          );

          if (buffer) {
            const ext = msgRecord.media_filename ? path.extname(msgRecord.media_filename) : (msgRecord.media_type === 'document' ? '.pdf' : msgRecord.media_type === 'image' ? '.jpg' : '.bin');
            const saveName = `${msgId}${ext}`;
            const savePath = path.join(mediaDir, saveName);
            fs.writeFileSync(savePath, buffer);
            if (db.updateMediaPath) db.updateMediaPath(msgId, savePath);

            const contentType = msgRecord.media_mimetype || mimeTypes[ext.toLowerCase()] || 'application/octet-stream';
            const finalFilename = queryFilename || msgRecord.media_filename || saveName;

            res.writeHead(200, {
              'Content-Type': contentType,
              'Content-Length': buffer.length,
              'Content-Disposition': `${forceDownload ? 'attachment' : 'inline'}; filename="${encodeURIComponent(finalFilename)}"`
            });
            res.end(buffer);
            return;
          }
        } catch (downloadErr) {
          console.error('[Baileys] Error downloading media for message:', msgId, downloadErr.message);
        }
      }

      // 3. Fallback: file not found or expired
      res.writeHead(404);
      res.end(JSON.stringify({
        error: 'Media not found or expired',
        message: 'The media file is not cached locally. In WhatsApp, media links expire after a certain period if not downloaded.'
      }));
    } else if (pathname === '/api/send' && req.method === 'POST') {
      if (!isAuthenticated()) {
        res.writeHead(401);
        res.end(JSON.stringify({ error: 'Not authenticated' }));
        return;
      }
      if (!sock || connectionState !== 'connected') {
        res.writeHead(503);
        res.end(JSON.stringify({ error: 'WhatsApp is not connected. Connect your device before sending.' }));
        return;
      }
      const { chatJid, text, quotedMsgId, quotedParticipant, quotedText, quotedFromMe } = body || {};
      if (!chatJid || !String(text || '').trim()) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: 'Missing chatJid or text' }));
        return;
      }

      let msgId = `msg_${Date.now()}`;
      const sendOptions = {};
      if (quotedMsgId) {
        sendOptions.quoted = {
          key: {
            remoteJid: chatJid,
            id: quotedMsgId,
            fromMe: Boolean(quotedFromMe),
            ...(quotedParticipant ? { participant: quotedParticipant } : {})
          },
          message: { conversation: quotedText || '' }
        };
      }
      const sent = await sock.sendMessage(chatJid, { text: String(text) }, sendOptions);
      msgId = sent?.key?.id || msgId;

      const sentTs = Date.now();
      db.saveMessage({
        id: msgId,
        chat_jid: chatJid,
        sender: 'Me',
        text,
        timestamp: sentTs,
        from_me: true,
        status: 'sent',
        quoted_stanza_id: quotedMsgId || null
      });
      db.addAuditLog({
        eventType: 'manual_reply_sent',
        chatJid,
        chatName: db.getDisplayName(chatJid, null),
        actor: 'Admin (Dashboard)',
        targetPerson: quotedMsgId ? 'Quoted Reply' : null,
        messageId: msgId,
        summary: text,
        details: quotedMsgId ? `Quoted reply (${quotedMsgId})` : 'Sent manually from dashboard',
        createdAt: sentTs
      });
      broadcast('audit_updated', { msgId });

      if (chatJid.endsWith('@g.us')) {
        const updatedAlerts = db.markAlertsRepliedOnMessage({
          chatJid,
          replyMsgId: msgId,
          replySenderJid: 'Me',
          replySenderName: connectedUser || 'Me',
          replyText: text,
          replyTimestamp: sentTs,
          quotedStanzaId: quotedMsgId || null,
          mentionedJids: [],
          fromMe: true
        });
        if (updatedAlerts.length > 0) {
          broadcast('alert_updated', updatedAlerts);
        }
      }

      broadcast('message', {
        id: msgId,
        chat_jid: chatJid,
        sender: 'Me',
        text,
        timestamp: sentTs,
        from_me: true
      });

      res.writeHead(200);
      res.end(JSON.stringify({ success: true, id: msgId }));
    } else if (pathname === '/api/messages/delete' && req.method === 'POST') {
      if (!isAuthenticated()) {
        res.writeHead(401);
        res.end(JSON.stringify({ error: 'Not authenticated' }));
        return;
      }
      if (!sock || connectionState !== 'connected') {
        res.writeHead(503);
        res.end(JSON.stringify({ error: 'WhatsApp is not connected. Connect your device before deleting messages.' }));
        return;
      }
      const { messageId, chatJid, scope } = body || {};
      const deleteScope = scope === 'everyone' ? 'everyone' : 'me';
      if (!messageId) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: 'Missing messageId' }));
        return;
      }
      const msgRecord = db.getMessageWithRaw ? db.getMessageWithRaw(String(messageId)) : null;
      if (!msgRecord) {
        res.writeHead(404);
        res.end(JSON.stringify({ error: 'Message not found' }));
        return;
      }
      const targetChatJid = msgRecord.chat_jid || chatJid;
      if (!targetChatJid) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: 'Missing chatJid' }));
        return;
      }
      if (deleteScope === 'everyone' && !msgRecord.from_me) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: 'Only your own messages can be deleted for everyone.' }));
        return;
      }

      const key = {
        remoteJid: targetChatJid,
        id: msgRecord.id,
        fromMe: Boolean(msgRecord.from_me),
        ...(msgRecord.participant ? { participant: msgRecord.participant } : {})
      };

      try {
        if (deleteScope === 'everyone') {
          await sock.sendMessage(targetChatJid, { delete: key });
        } else {
          await sock.chatModify({
            deleteForMe: {
              deleteMedia: Boolean(msgRecord.media_type),
              key,
              timestamp: Math.floor(Number(msgRecord.timestamp || Date.now()) / 1000)
            }
          }, targetChatJid);
        }

        const deleted = db.deleteMessageById ? db.deleteMessageById(msgRecord.id) : null;
        if (deleted && deleted.media_path && fs.existsSync(deleted.media_path)) {
          try { fs.unlinkSync(deleted.media_path); } catch (e) {}
        }

        db.addAuditLog({
          eventType: 'message_deleted',
          chatJid: targetChatJid,
          chatName: db.getDisplayName(targetChatJid, null),
          actor: 'Admin (Dashboard)',
          targetPerson: deleteScope === 'everyone' ? 'Delete for everyone' : 'Delete for me',
          messageId: msgRecord.id,
          summary: msgRecord.text || msgRecord.media_filename || '(Media message)',
          details: deleteScope === 'everyone' ? 'Deleted for everyone' : 'Deleted for me',
          createdAt: Date.now()
        });
        broadcast('audit_updated', { msgId: msgRecord.id });
        broadcast('message_deleted', { id: msgRecord.id, chat_jid: targetChatJid, scope: deleteScope });
        broadcast('message', { sync: true });

        res.writeHead(200);
        res.end(JSON.stringify({ success: true, id: msgRecord.id, scope: deleteScope }));
      } catch (err) {
        console.error('[Baileys] Error deleting message:', msgRecord.id, err);
        res.writeHead(500);
        res.end(JSON.stringify({ error: err?.message || 'Failed to delete message' }));
      }
    } else if (pathname === '/api/watched-people' && req.method === 'GET') {
      if (!isAuthenticated()) {
        res.writeHead(200);
        res.end(JSON.stringify({ people: [], contacts: [] }));
        return;
      }
      res.writeHead(200);
      res.end(JSON.stringify({
        people: db.getWatchedPeople(),
        contacts: db.getContactSuggestions()
      }));
    } else if (pathname === '/api/watched-people' && req.method === 'POST') {
      if (!isAuthenticated()) {
        res.writeHead(401);
        res.end(JSON.stringify({ error: 'Not authenticated' }));
        return;
      }
      const { name, phone, jid, lid } = body;
      if (!name && !phone && !jid && !lid) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: 'Name or phone number is required' }));
        return;
      }
      const person = db.addWatchedPerson({ name, phone, jid, lid });
      const people = db.getWatchedPeople();
      broadcast('watched_updated', people);
      broadcast('alert_updated', db.getAlerts('all', 200, 'all'));
      broadcast('audit_updated', { sync: true });
      res.writeHead(201);
      res.end(JSON.stringify({ success: true, person, people }));
    } else if (pathname.startsWith('/api/watched-people/') && req.method === 'DELETE') {
      if (!isAuthenticated()) {
        res.writeHead(401);
        res.end(JSON.stringify({ error: 'Not authenticated' }));
        return;
      }
      const id = pathname.split('/').pop();
      db.removeWatchedPerson(Number(id));
      const people = db.getWatchedPeople();
      broadcast('watched_updated', people);
      broadcast('alert_updated', db.getAlerts('all', 200, 'all'));
      res.writeHead(200);
      res.end(JSON.stringify({ success: true, people }));
    } else if (pathname === '/api/alerts' && req.method === 'GET') {
      if (!isAuthenticated()) {
        res.writeHead(200);
        res.end(JSON.stringify({ alerts: [], counts: { total: 0, pending: 0, replied: 0 } }));
        return;
      }
      const statusFilter = url.searchParams.get('status') || 'all';
      const typeFilter = url.searchParams.get('type') || 'all';
      res.writeHead(200);
      res.end(JSON.stringify({
        alerts: db.getAlerts(statusFilter, 200, typeFilter),
        counts: db.getAlertCounts()
      }));
    } else if (pathname === '/api/alerts/config' && req.method === 'GET') {
      if (!isAuthenticated()) {
        res.writeHead(200);
        res.end(JSON.stringify({ unansweredEnabled: true, unansweredScope: 'watched', watchedEnabled: true, thresholdHours: 2, scanDays: 7 }));
        return;
      }
      res.writeHead(200);
      res.end(JSON.stringify({
        unansweredEnabled: db.getSetting('alert_unanswered_enabled', '1') !== '0',
        unansweredScope: db.getSetting('alert_unanswered_scope', 'watched') === 'all' ? 'all' : 'watched',
        watchedEnabled: db.getSetting('alert_watched_enabled', '1') !== '0',
        thresholdHours: Math.min(168, Math.max(1, parseInt(db.getSetting('alert_threshold_hours', '2'), 10) || 2)),
        scanDays: Math.min(90, Math.max(1, parseInt(db.getSetting('alert_scan_days', '7'), 10) || 7))
      }));
    } else if (pathname === '/api/alerts/config' && req.method === 'POST') {
      if (!isAuthenticated()) {
        res.writeHead(401);
        res.end(JSON.stringify({ error: 'Not authenticated' }));
        return;
      }
      const thresholdHours = Math.min(168, Math.max(1, parseInt(body?.thresholdHours, 10) || 2));
      const scanDays = Math.min(90, Math.max(1, parseInt(body?.scanDays, 10) || 7));
      const config = {
        unansweredEnabled: body?.unansweredEnabled !== false,
        unansweredScope: body?.unansweredScope === 'all' ? 'all' : 'watched',
        watchedEnabled: body?.watchedEnabled !== false,
        thresholdHours,
        scanDays
      };
      db.setSetting('alert_unanswered_enabled', config.unansweredEnabled ? '1' : '0');
      db.setSetting('alert_unanswered_scope', config.unansweredScope);
      db.setSetting('alert_watched_enabled', config.watchedEnabled ? '1' : '0');
      db.setSetting('alert_threshold_hours', String(thresholdHours));
      db.setSetting('alert_scan_days', String(scanDays));
      if (config.watchedEnabled) db.scanGroupHistoryForAlerts(scanDays);
      if (config.unansweredEnabled) db.scanUnansweredGroupThreads(scanDays, thresholdHours);
      broadcast('alert_updated', db.getAlerts('all', 200, 'all'));
      broadcast('audit_updated', { sync: true });
      res.writeHead(200);
      res.end(JSON.stringify({ success: true, config }));
    } else if (pathname === '/api/alerts/scan' && req.method === 'POST') {
      if (!isAuthenticated()) {
        res.writeHead(401);
        res.end(JSON.stringify({ error: 'Not authenticated' }));
        return;
      }
      const days = Math.min(90, Math.max(1, parseInt(body?.days, 10) || 7));
      const summary = db.scanGroupHistoryForAlerts(days);
      const unansweredEnabled = db.getSetting('alert_unanswered_enabled', '1') !== '0';
      const thresholdHours = Math.min(168, Math.max(1, parseInt(db.getSetting('alert_threshold_hours', '2'), 10) || 2));
      const unanswered = unansweredEnabled
        ? db.scanUnansweredGroupThreads(days, thresholdHours)
        : { created: 0 };
      const alerts = db.getAlerts('all', 200, 'all');
      const counts = db.getAlertCounts();
      broadcast('alert_updated', alerts);
      broadcast('audit_updated', { sync: true });
      res.writeHead(200);
      res.end(JSON.stringify({
        success: true,
        ...summary,
        created: (summary.created || 0) + (unanswered.created || 0),
        unansweredCreated: unanswered.created || 0,
        alerts,
        counts
      }));
    } else if (pathname === '/api/group-admins' && req.method === 'GET') {
      res.writeHead(200);
      res.end(JSON.stringify(isAuthenticated() ? db.getAllGroupAdminsMap() : {}));
    } else if (pathname === '/api/rules/summary' && req.method === 'GET') {
      res.writeHead(200);
      res.end(JSON.stringify(isAuthenticated() ? db.getRuleSummary() : []));
    } else if (pathname.startsWith('/api/rules/') && pathname.endsWith('/matches') && req.method === 'GET') {
      if (!isAuthenticated()) {
        res.writeHead(200);
        res.end(JSON.stringify([]));
        return;
      }
      const parts = pathname.split('/');
      const ruleId = parts[3];
      res.writeHead(200);
      res.end(JSON.stringify(db.getRuleMatches(Number(ruleId))));
    } else if (pathname === '/api/rules' && req.method === 'GET') {
      res.writeHead(200);
      res.end(JSON.stringify(isAuthenticated() ? db.getRules() : []));
    } else if (pathname === '/api/rules' && req.method === 'POST') {
      if (!isAuthenticated()) {
        res.writeHead(401);
        res.end(JSON.stringify({ error: 'Not authenticated' }));
        return;
      }
      const autoRepliesAllowed = db.getSetting('auto_replies_enabled', '1') !== '0';
      const ruleInput = !autoRepliesAllowed && body?.action === 'Auto-reply'
        ? { ...body, action: 'Filter & Highlight' }
        : body;
      const result = db.addRule(ruleInput);
      const allRules = db.getRules();
      broadcast('rules_updated', allRules);
      res.writeHead(201);
      res.end(JSON.stringify({ success: true, id: result.lastInsertRowid, rules: allRules }));
    } else if (pathname.startsWith('/api/rules/') && req.method === 'PATCH') {
      if (!isAuthenticated()) {
        res.writeHead(401);
        res.end(JSON.stringify({ error: 'Not authenticated' }));
        return;
      }
      const id = pathname.split('/').pop();
      if (body.enabled !== undefined && Object.keys(body).length === 1) {
        db.toggleRule(Number(id), body.enabled);
      } else {
        const autoRepliesAllowed = db.getSetting('auto_replies_enabled', '1') !== '0';
        const rulePatch = !autoRepliesAllowed && body?.action === 'Auto-reply'
          ? { ...body, action: 'Filter & Highlight' }
          : body;
        db.updateRule({ id: Number(id), ...rulePatch });
      }
      const allRules = db.getRules();
      broadcast('rules_updated', allRules);
      res.writeHead(200);
      res.end(JSON.stringify({ success: true, rules: allRules }));
    } else if (pathname.startsWith('/api/rules/') && req.method === 'DELETE') {
      if (!isAuthenticated()) {
        res.writeHead(401);
        res.end(JSON.stringify({ error: 'Not authenticated' }));
        return;
      }
      const id = pathname.split('/').pop();
      db.deleteRule(Number(id));
      const allRules = db.getRules();
      broadcast('rules_updated', allRules);
      res.writeHead(200);
      res.end(JSON.stringify({ success: true, rules: allRules }));
    } else if (pathname === '/api/contacts/rename' && req.method === 'POST') {
      if (!isAuthenticated()) {
        res.writeHead(401);
        res.end(JSON.stringify({ error: 'Not authenticated' }));
        return;
      }
      const { jid, name } = body;
      if (!jid || !name) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: 'Missing jid or name' }));
        return;
      }
      db.renameContact(jid, name);
      broadcast('message', { sync: true });
      res.writeHead(200);
      res.end(JSON.stringify({ success: true, name }));
    } else if (pathname === '/api/backfill-senders' && req.method === 'POST') {
      if (!sock || connectionState !== 'connected') {
        res.writeHead(503);
        res.end(JSON.stringify({ error: 'Not connected' }));
        return;
      }
      const results = await runSenderBackfill({
        chatFilter: body.chatJid ? String(body.chatJid) : null,
        count: Math.min(500, Math.max(50, parseInt(body.count, 10) || 200)),
        anchorNewest: Boolean(body.anchorNewest)
      });
      res.writeHead(200);
      res.end(JSON.stringify({ requested: results.length, results }));
    } else if (pathname === '/api/resync-appstate' && req.method === 'POST') {
      if (!sock || connectionState !== 'connected') {
        res.writeHead(503);
        res.end(JSON.stringify({ error: 'Not connected' }));
        return;
      }
      const collections = Array.isArray(body.collections) && body.collections.length
        ? body.collections
        : ['critical_block', 'critical_unblock_low', 'regular_high', 'regular_low', 'regular'];
      try {
        // Missing version files make the server return a full snapshot, which
        // re-emits the address book as contacts.upsert/update events.
        await sock.resyncAppState(collections, true);
        const named = db.db.prepare("SELECT COUNT(*) c FROM contacts WHERE name IS NOT NULL AND trim(name) != ''").get().c;
        res.writeHead(200);
        res.end(JSON.stringify({ success: true, collections, namedContacts: named }));
      } catch (e) {
        res.writeHead(500);
        res.end(JSON.stringify({ error: e.message }));
      }
    } else if (pathname === '/api/triggers') {
      res.writeHead(200);
      res.end(JSON.stringify(isAuthenticated() ? db.getTriggerLogs() : []));
    } else if (pathname === '/api/search') {
      if (!isAuthenticated()) {
        res.writeHead(200);
        res.end(JSON.stringify([]));
        return;
      }
      const q = url.searchParams.get('q') || '';
      const filter = url.searchParams.get('filter') || 'all';
      const type = url.searchParams.get('type') || 'all';
      const chatJid = url.searchParams.get('chatJid') || '';
      const sender = url.searchParams.get('sender') || '';
      const dateFrom = url.searchParams.get('dateFrom') || '';
      const dateTo = url.searchParams.get('dateTo') || '';
      const limit = parseInt(url.searchParams.get('limit') || '150', 10);
      res.writeHead(200);
      res.end(JSON.stringify(db.searchMessages({ query: q, filter, type, chatJid, sender, dateFrom, dateTo, limit })));
    } else if (pathname === '/api/audit-logs' && req.method === 'GET') {
      if (!isAuthenticated()) {
        res.writeHead(200);
        res.end(JSON.stringify({ logs: [], counts: { total: 0, manualReplies: 0, alertsCreated: 0, alertsReplied: 0 } }));
        return;
      }
      const eventType = url.searchParams.get('type') || 'all';
      const chatJid = url.searchParams.get('chatJid') || '';
      const limit = parseInt(url.searchParams.get('limit') || '250', 10);
      res.writeHead(200);
      res.end(JSON.stringify({
        logs: db.getAuditLogs({ eventType, chatJid, limit }),
        counts: db.getAuditCounts()
      }));
    } else if (pathname === '/api/test-rule' && req.method === 'POST') {
      if (!isAuthenticated()) {
        res.writeHead(401);
        res.end(JSON.stringify({ error: 'Not authenticated' }));
        return;
      }
      const { ruleId, chatJid, testText } = body;
      const rules = db.getRules();
      const rule = rules.find(r => r.id === Number(ruleId)) || rules[0];
      const chat = db.getChats().find(c => c.jid === chatJid) || { name: 'Aarav Mehta', jid: '919876543210@s.whatsapp.net' };
      
      const log = {
        rule_id: rule.id,
        rule_name: rule.name,
        chat_jid: chat.jid,
        contact_name: chat.name,
        matched_keyword: rule.keyword.split(',')[0].trim(),
        action_taken: `Test: ${rule.name}`
      };
      db.logTrigger(log);
      broadcast('trigger', { ...log, created_at: Date.now() });

      res.writeHead(200);
      res.end(JSON.stringify({ success: true, message: `Tested rule: ${rule.name}` }));
    } else {
      res.writeHead(404);
      res.end(JSON.stringify({ error: 'Endpoint not found' }));
    }
  } catch (error) {
    console.error('API Error:', error);
    res.writeHead(500);
    res.end(JSON.stringify({ error: error.message }));
  }
});

server.requestTimeout = 0;

server.on('error', (err) => {
  console.error('[API Server] Error:', err);
});

process.on('unhandledRejection', (err) => {
  console.error('[Process] Unhandled rejection:', err);
});

process.on('uncaughtException', (err) => {
  console.error('[Process] Uncaught exception:', err);
});

server.listen(PORT, () => {
  console.log(`WhatsApp Automation Service running on http://localhost:${PORT}`);
  initBaileys().catch(err => console.error('Baileys init error:', err));

  const runUnansweredCheck = () => {
    if (!isAuthenticated() || !db.db) return;
    try {
      if (db.getSetting('alert_unanswered_enabled', '1') === '0') return;
      const days = Math.min(90, Math.max(1, parseInt(db.getSetting('alert_scan_days', '7'), 10) || 7));
      const thresholdHours = Math.min(168, Math.max(1, parseInt(db.getSetting('alert_threshold_hours', '2'), 10) || 2));
      const res = db.scanUnansweredGroupThreads(days, thresholdHours);
      if (res.created > 0) {
        console.log(`[Alerts] Detected ${res.created} group thread(s) unanswered > 2h`);
        broadcast('alert_updated', db.getAlerts('all', 200, 'all'));
        broadcast('audit_updated', { unansweredCreated: res.created });
      }
    } catch (err) {
      console.error('[Alerts] Unanswered thread check error:', err);
    }
  };
  setTimeout(runUnansweredCheck, 12000);
  setInterval(runUnansweredCheck, 120000);
  setInterval(() => {
    try {
      db.purgeExpiredTenants();
    } catch (err) {
      console.error('[DB] Tenant retention cleanup error:', err);
    }
  }, 60 * 60 * 1000).unref();
});
