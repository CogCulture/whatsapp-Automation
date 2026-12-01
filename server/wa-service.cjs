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
let syncStatus = {
  state: 'completed', // 'idle', 'syncing', 'completed'
  chatsCount: 0,
  messagesCount: 0,
  lastSyncedAt: Date.now(),
  message: 'Sync complete'
};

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

// ---- Avatar (profile picture) cache ----
const avatarDir = path.join(__dirname, '..', 'data', 'avatars');
if (!fs.existsSync(avatarDir)) fs.mkdirSync(avatarDir, { recursive: true });
// One-time reset so contacts negative-cached before LID->PN fallback existed get re-probed
const avatarUpgradeMarker = path.join(avatarDir, '.lid-variant-upgrade');
if (!fs.existsSync(avatarUpgradeMarker)) {
  try {
    for (const f of fs.readdirSync(avatarDir)) if (f.endsWith('.none')) fs.unlinkSync(path.join(avatarDir, f));
    fs.writeFileSync(avatarUpgradeMarker, '');
  } catch (e) {}
}
const AVATAR_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const AVATAR_NEGATIVE_TTL_MS = 3 * 60 * 60 * 1000;
const AVATAR_FETCH_TIMEOUT_MS = 15000;
const AVATAR_CONCURRENCY = 2;
const avatarInFlight = new Map();
const avatarQueue = [];
let avatarActive = 0;

const avatarKey = (jid) => Buffer.from(String(jid), 'utf8').toString('hex');
const avatarFile = (jid) => path.join(avatarDir, `${avatarKey(jid)}.jpg`);
const avatarNegativeFile = (jid) => path.join(avatarDir, `${avatarKey(jid)}.none`);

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
    try { fs.unlinkSync(avatarFile(v)); } catch (e) {}
    try { fs.unlinkSync(avatarNegativeFile(v)); } catch (e) {}
  }
  db.setAvatarVersion(jid, Date.now());
}

async function fetchAndCacheAvatar(jid) {
  if (avatarInFlight.has(jid)) return avatarInFlight.get(jid);
  const task = (async () => {
    if (!sock || connectionState !== 'connected') return null;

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
      try { fs.writeFileSync(avatarNegativeFile(jid), ''); } catch (e) {}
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
      fs.writeFileSync(avatarFile(jid), buf);
      try { fs.unlinkSync(avatarNegativeFile(jid)); } catch (e) {}
      db.setAvatarVersion(jid, Date.now());
      return buf;
    } catch (e) {
      try { fs.writeFileSync(avatarNegativeFile(jid), ''); } catch (err) {}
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
  if (fs.existsSync(file) && fileIsFresh(file, AVATAR_TTL_MS)) return Promise.resolve(fs.readFileSync(file));
  if (fileIsFresh(avatarNegativeFile(jid), AVATAR_NEGATIVE_TTL_MS)) return Promise.resolve(null);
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
  if (avatarSweepRunning || !sock || connectionState !== 'connected') return;
  avatarSweepRunning = true;
  try {
    const rows = db.db.prepare('SELECT jid FROM chats ORDER BY last_message_time DESC').all();
    for (const { jid } of rows) {
      if (!sock || connectionState !== 'connected') break;
      if (!jid || jid.endsWith('@broadcast')) continue;
      if (fs.existsSync(avatarFile(jid)) || fileIsFresh(avatarNegativeFile(jid), AVATAR_NEGATIVE_TTL_MS)) continue;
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
    let versionRes = await (fetchLatestWaWebVersion ? fetchLatestWaWebVersion() : fetchLatestBaileysVersion())
      .catch(() => ({ version: [2, 3000, 1056665813], isLatest: false }));
    if (!versionRes?.isLatest) {
      const fb = await fetchLatestBaileysVersion().catch(() => null);
      if (fb?.version) versionRes = fb;
    }
    const version = versionRes?.version || [2, 3000, 1056665813];
    console.log(`[Baileys] Connecting with WA Web version ${version.join('.')} (latest=${Boolean(versionRes?.isLatest)})`);

    // Logging
    const P = require('pino');
    const logger = P({ level: 'silent' });

    connectionState = 'connecting';
    broadcast('status', { state: connectionState });

    sock = makeWASocket({
      version,
      logger,
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, logger),
      },
      browser: Browsers.windows('Desktop'),
      printQRInTerminal: false,
      generateHighQualityLinkPreview: true,
      syncFullHistory: false,
      shouldSyncHistoryMessage: (msg) => msg.syncType !== 1, // Skip massive full archive for fast 2-second sync
      markOnlineOnConnect: true,
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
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
        broadcast('status', { state: connectionState, user: connectedUser, qrDataUrl: currentQRDataUrl });
      }

      if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const isLoggedOut = statusCode === DisconnectReason.loggedOut;
        connectionState = 'disconnected';
        currentQR = null;
        currentQRDataUrl = null;
        connectedUser = null;
        connectedPhone = null;
        broadcast('status', { state: connectionState, user: null, phone: null });

        if (isLoggedOut) {
          console.log('[Baileys] Session logged out (401). Resetting credentials...');
          try {
            fs.rmSync(authDir, { recursive: true, force: true });
            fs.mkdirSync(authDir, { recursive: true });
          } catch (e) {}
          reconnectTimer = setTimeout(initBaileys, 1000);
        } else {
          // Back off up to 60s: tight retry loops against a 405 storm get throttled harder.
          const backoff = Math.min(60000, 3000 * Math.pow(2, reconnectAttempts));
          reconnectAttempts = Math.min(reconnectAttempts + 1, 5);
          const errMsg = lastDisconnect?.error?.message ? ` (${lastDisconnect.error.message})` : '';
          console.log(`[Baileys] Connection closed (code: ${statusCode || 'unknown'})${errMsg}. Reconnecting in ${Math.round(backoff / 1000)}s...`);
          reconnectTimer = setTimeout(initBaileys, backoff);
        }
      } else if (connection === 'open') {
        reconnectAttempts = 0;
        connectionState = 'connected';
        currentQR = null;
        currentQRDataUrl = null;
        const meJid = sock?.user ? jidNormalizedUser(sock.user.id) : null;
        connectedPhone = meJid ? meJid.split('@')[0] : null;
        connectedUser = sock?.user?.name || (meJid ? db.getDisplayName(meJid, connectedPhone) : 'WhatsApp User');
        console.log(`[Baileys] 🎉 ACCOUNT CONNECTED SUCCESSFULLY! Logged in as: ${connectedUser} (Phone: ${connectedPhone}, JID: ${meJid})`);
        broadcast('status', {
          state: connectionState,
          user: connectedUser,
          phone: connectedPhone,
          chatScope: db.getChatScope(),
          chatScopeConfigured: db.isChatScopeConfigured(),
          syncStatus
        });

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
                broadcast('message', { sync: true });
              }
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
        // Force a snapshot so contact names resolve for group senders and chats.
        setTimeout(async () => {
          try {
            const collections = ['critical_block', 'critical_unblock_low', 'regular_high', 'regular_low', 'regular'];
            const missing = collections.filter(name => !fs.existsSync(path.join(authDir, `app-state-sync-version-${name}.json`)));
            if (missing.length && sock) {
              console.log('[Baileys] App-state collections never synced, resyncing:', missing.join(','));
              await sock.resyncAppState(missing, true);
            }
          } catch (e) {
            console.error('[Baileys] App-state heal failed:', e.message);
          }
        }, 25000);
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
              phone: c.phoneNumber || null,
              lid: c.lid || null
            });
          }
        }
      }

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
          message: `Synced ${totalChats} chats & ${totalMsgs.toLocaleString()} messages`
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
              phone: c.phoneNumber || null,
              lid: c.lid || null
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
              phone: c.phoneNumber || null,
              lid: c.lid || null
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
        const lidDigits = String(lid).split('@')[0];
        const pnDigits = String(pn).split('@')[0];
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

    // Handle incoming & outgoing messages
    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      try {
        const activeScope = db.getChatScope();
        for (const msg of messages) {
      if (!msg.message) continue;

      const chatJid = msg.key.remoteJid;
      if (!db.isJidAllowedByScope(chatJid, activeScope)) continue;
      const fromMe = Boolean(msg.key.fromMe);
      const id = msg.key.id;
      const timestamp = (msg.messageTimestamp ? Number(msg.messageTimestamp) * 1000 : Date.now());

      const { content, doc, img, vid, aud, stk, media_type, media_filename, media_mimetype, media_size, text, quoted_stanza_id, mentioned_jids } = db.extractMessageMedia(msg.message);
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

      if (isGroup && participant && participantAlt && String(participant).endsWith('@lid') && String(participantAlt).endsWith('@s.whatsapp.net')) {
        const lidDigits = String(participant).split(':')[0].split('@')[0];
        const pnDigits = String(participantAlt).split(':')[0].split('@')[0];
        if (lidDigits && pnDigits) {
          db.saveContact({ jid: `${pnDigits}@s.whatsapp.net`, phone: pnDigits, lid: lidDigits });
          db.saveContact({ jid: `${lidDigits}@lid`, phone: pnDigits, lid: lidDigits });
        }
      }

      let contactName = 'Me';
      if (!fromMe) {
        if (msg.pushName) {
          contactName = msg.pushName;
          if (participant) {
            db.saveContact({ jid: participant, name: msg.pushName, notify: msg.pushName });
          } else if (chatJid) {
            db.saveContact({ jid: chatJid, name: msg.pushName, notify: msg.pushName });
          }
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
        status: fromMe ? 'sent' : 'received',
        participant: participant || null,
        media_type,
        media_filename,
        media_mimetype,
        media_size,
        raw_message: (doc || img || vid || aud || stk) ? JSON.stringify(msg) : null,
        quoted_stanza_id
      });

      if (isGroup) {
        const repliedAlerts = db.markAlertsRepliedOnMessage({
          chatJid,
          replyMsgId: id,
          replySenderJid: fromMe ? 'Me' : (participant || null),
          replySenderName: fromMe ? 'Me (Admin)' : contactName,
          replyText: text || (media_filename ? `📎 ${media_filename}` : ''),
          replyTimestamp: timestamp,
          quotedStanzaId: quoted_stanza_id,
          mentionedJids: mentioned_jids,
          fromMe
        });
        if (repliedAlerts.length > 0) {
          broadcast('alert_updated', repliedAlerts);
        }

        if (!fromMe) {
          const watchedMatch = db.findWatchedPersonMatch({
            participant,
            participantAlt,
            senderName: contactName
          });
          if (watchedMatch) {
            const newAlert = db.createWatchedPersonAlert({
              watchedPerson: watchedMatch,
              chatJid,
              messageId: id,
              senderJid: participant || participantAlt || null,
              senderName: contactName,
              messageText: text || (media_filename ? `📎 ${media_filename}` : ''),
              messageTimestamp: timestamp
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
            const mediaDir = path.join(__dirname, '..', 'data', 'media');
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
          if (rule.condition && rule.condition.includes('not a group') && isGroup) {
            continue;
          }
          if (rule.condition && rule.condition.includes('group') && !rule.condition.includes('not a group') && !isGroup) {
            continue;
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

            // ONLY send auto-reply if rule action is explicitly set to Auto-reply AND template has text
            if (rule.action === 'Auto-reply' && rule.template && rule.template.trim()) {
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
    const currentOwner = db.getOwnerInfo();
    const effectiveUser = connectedUser || currentOwner?.name || 'Account Owner';
    const effectivePhone = connectedPhone || currentOwner?.phone || '';
    res.write(`event: status\ndata: ${JSON.stringify({
      state: connectionState,
      user: effectiveUser,
      phone: effectivePhone,
      owner: { name: effectiveUser, phone: effectivePhone, lid: currentOwner?.lid },
      qrDataUrl: currentQRDataUrl,
      chatScope: db.getChatScope(),
      chatScopeConfigured: db.isChatScopeConfigured(),
      syncStatus
    })}\n\n`);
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
      const currentOwner = db.getOwnerInfo();
      const effectiveUser = connectedUser || currentOwner?.name || 'Account Owner';
      const effectivePhone = connectedPhone || currentOwner?.phone || '';
      res.writeHead(200);
      res.end(JSON.stringify({
        state: connectionState,
        user: effectiveUser,
        phone: effectivePhone,
        owner: { name: effectiveUser, phone: effectivePhone, lid: currentOwner?.lid },
        qr: currentQR,
        qrDataUrl: currentQRDataUrl,
        chatScope: db.getChatScope(),
        chatScopeConfigured: db.isChatScopeConfigured(),
        syncStatus
      }));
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
      broadcast('status', { state: connectionState, user: connectedUser, qrDataUrl: null });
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
      if (!sock || connectionState === 'connected') {
        res.writeHead(400);
        res.end(JSON.stringify({ error: sock ? 'Already connected' : 'Socket not ready' }));
        return;
      }
      try {
        const cleanNumber = phoneNumber.replace(/[^0-9]/g, '');
        const code = await sock.requestPairingCode(cleanNumber);
        console.log(`[Baileys] Generated pairing code for +${cleanNumber}: ${code}`);
        res.writeHead(200);
        res.end(JSON.stringify({ success: true, pairingCode: code }));
      } catch (err) {
        console.error('[Baileys] Error requesting pairing code:', err);
        res.writeHead(500);
        res.end(JSON.stringify({ error: err.message || 'Failed to request pairing code' }));
      }
    } else if (pathname === '/api/logout' && req.method === 'POST') {
      console.log('[Baileys] Logging out session...');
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
      const authDir = path.join(__dirname, '..', 'baileys_auth_info');
      try {
        fs.rmSync(authDir, { recursive: true, force: true });
        fs.mkdirSync(authDir, { recursive: true });
      } catch (e) {}

      db.clearChatScope();
      connectionState = 'connecting';
      connectedUser = null;
      connectedPhone = null;
      currentQR = null;
      currentQRDataUrl = null;
      broadcast('status', { state: connectionState, user: null, phone: null, qrDataUrl: null, chatScope: 'all', chatScopeConfigured: false });
      setTimeout(initBaileys, 400);

      res.writeHead(200);
      res.end(JSON.stringify({ success: true, message: 'Logged out successfully' }));
    } else if (pathname === '/api/settings/chat-scope' && req.method === 'GET') {
      res.writeHead(200);
      res.end(JSON.stringify({
        scope: db.getChatScope(),
        configured: db.isChatScopeConfigured()
      }));
    } else if (pathname === '/api/settings/chat-scope' && req.method === 'POST') {
      const requestedScope = body?.scope;
      if (!['groups', 'direct', 'all'].includes(requestedScope)) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: 'Invalid scope. Use groups, direct, or all.' }));
        return;
      }
      const savedScope = db.setChatScope(requestedScope);
      broadcast('chat_scope', { scope: savedScope, configured: true });
      broadcast('message', { sync: true });
      res.writeHead(200);
      res.end(JSON.stringify({ success: true, scope: savedScope, configured: true }));
    } else if (pathname === '/api/sync' && req.method === 'POST') {
      const activeScope = db.getChatScope();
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

      if (sock && connectionState === 'connected' && activeScope !== 'direct') {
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
          }
        } catch (e) {
          console.error('[Baileys] Error fetching groups on sync:', e.message);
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
      res.end(JSON.stringify(db.getSyncLogs(25)));
    } else if (pathname === '/api/stats') {
      res.writeHead(200);
      res.end(JSON.stringify(db.getStats()));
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
    } else if (pathname === '/api/chats') {
      const chats = db.getChats();
      // Warm the cache for the most recent chats so the visible list has avatars ready
      for (const c of chats.slice(0, 30)) {
        queueAvatarFetch(c.jid);
      }
      res.writeHead(200);
      res.end(JSON.stringify(chats));
    } else if (pathname === '/api/chats/open-direct' && req.method === 'POST') {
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
      const jid = decodeURIComponent(pathname.slice('/api/avatar/'.length)).split('?')[0];
      const validJid = jid && /@(s\.whatsapp\.net|lid|g\.us|broadcast)$/.test(jid);
      if (!validJid) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: 'Invalid jid' }));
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
        res.writeHead(404, { 'Cache-Control': 'no-store' });
        res.end();
      }
    } else if (pathname === '/api/messages') {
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
      const msgId = pathname.replace('/api/media/', '').split('?')[0];
      const queryFilename = url.searchParams.get('filename');
      const forceDownload = url.searchParams.get('download') === '1';

      if (!msgId) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: 'Missing message ID' }));
        return;
      }

      const mediaDir = path.join(__dirname, '..', 'data', 'media');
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
      const { chatJid, text, quotedMsgId, quotedParticipant, quotedText } = body;
      if (!chatJid || !text) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: 'Missing chatJid or text' }));
        return;
      }

      let msgId = `msg_${Date.now()}`;
      if (sock && connectionState === 'connected') {
        const sendOptions = {};
        if (quotedMsgId) {
          sendOptions.quoted = {
            key: {
              remoteJid: chatJid,
              id: quotedMsgId,
              fromMe: false,
              ...(quotedParticipant ? { participant: quotedParticipant } : {})
            },
            message: { conversation: quotedText || '' }
          };
        }
        const sent = await sock.sendMessage(chatJid, { text }, sendOptions);
        msgId = sent?.key?.id || msgId;
      }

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
          replySenderName: 'Me (Admin)',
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
    } else if (pathname === '/api/watched-people' && req.method === 'GET') {
      res.writeHead(200);
      res.end(JSON.stringify({
        people: db.getWatchedPeople(),
        contacts: db.getContactSuggestions()
      }));
    } else if (pathname === '/api/watched-people' && req.method === 'POST') {
      const { name, phone, jid, lid } = body;
      if (!name && !phone && !jid && !lid) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: 'Name or phone number is required' }));
        return;
      }
      const person = db.addWatchedPerson({ name, phone, jid, lid });
      const people = db.getWatchedPeople();
      broadcast('watched_updated', people);
      res.writeHead(201);
      res.end(JSON.stringify({ success: true, person, people }));
    } else if (pathname.startsWith('/api/watched-people/') && req.method === 'DELETE') {
      const id = pathname.split('/').pop();
      db.removeWatchedPerson(Number(id));
      const people = db.getWatchedPeople();
      broadcast('watched_updated', people);
      broadcast('alert_updated', db.getAlerts('all', 200, 'all'));
      res.writeHead(200);
      res.end(JSON.stringify({ success: true, people }));
    } else if (pathname === '/api/alerts' && req.method === 'GET') {
      const statusFilter = url.searchParams.get('status') || 'all';
      const typeFilter = url.searchParams.get('type') || 'all';
      res.writeHead(200);
      res.end(JSON.stringify({
        alerts: db.getAlerts(statusFilter, 200, typeFilter),
        counts: db.getAlertCounts()
      }));
    } else if (pathname === '/api/alerts/scan' && req.method === 'POST') {
      const days = Math.min(90, Math.max(1, parseInt(body?.days, 10) || 7));
      const summary = db.scanGroupHistoryForAlerts(days);
      const unanswered = db.scanUnansweredGroupThreads(days, 2);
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
    } else if (pathname === '/api/rules/summary' && req.method === 'GET') {
      res.writeHead(200);
      res.end(JSON.stringify(db.getRuleSummary()));
    } else if (pathname.startsWith('/api/rules/') && pathname.endsWith('/matches') && req.method === 'GET') {
      const parts = pathname.split('/');
      const ruleId = parts[3];
      res.writeHead(200);
      res.end(JSON.stringify(db.getRuleMatches(Number(ruleId))));
    } else if (pathname === '/api/rules' && req.method === 'GET') {
      res.writeHead(200);
      res.end(JSON.stringify(db.getRules()));
    } else if (pathname === '/api/rules' && req.method === 'POST') {
      const result = db.addRule(body);
      const allRules = db.getRules();
      broadcast('rules_updated', allRules);
      res.writeHead(201);
      res.end(JSON.stringify({ success: true, id: result.lastInsertRowid, rules: allRules }));
    } else if (pathname.startsWith('/api/rules/') && req.method === 'PATCH') {
      const id = pathname.split('/').pop();
      if (body.enabled !== undefined && Object.keys(body).length === 1) {
        db.toggleRule(Number(id), body.enabled);
      } else {
        db.updateRule({ id: Number(id), ...body });
      }
      const allRules = db.getRules();
      broadcast('rules_updated', allRules);
      res.writeHead(200);
      res.end(JSON.stringify({ success: true, rules: allRules }));
    } else if (pathname.startsWith('/api/rules/') && req.method === 'DELETE') {
      const id = pathname.split('/').pop();
      db.deleteRule(Number(id));
      const allRules = db.getRules();
      broadcast('rules_updated', allRules);
      res.writeHead(200);
      res.end(JSON.stringify({ success: true, rules: allRules }));
    } else if (pathname === '/api/contacts/rename' && req.method === 'POST') {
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
      res.end(JSON.stringify(db.getTriggerLogs()));
    } else if (pathname === '/api/search') {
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
      const eventType = url.searchParams.get('type') || 'all';
      const chatJid = url.searchParams.get('chatJid') || '';
      const limit = parseInt(url.searchParams.get('limit') || '250', 10);
      res.writeHead(200);
      res.end(JSON.stringify({
        logs: db.getAuditLogs({ eventType, chatJid, limit }),
        counts: db.getAuditCounts()
      }));
    } else if (pathname === '/api/test-rule' && req.method === 'POST') {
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
    try {
      const res = db.scanUnansweredGroupThreads(7, 2);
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
});
