const { DatabaseSync } = require('node:sqlite');
const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');

const dataDir = path.join(__dirname, '..', 'data');
if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

const tenantsRoot = path.join(dataDir, 'tenants');
if (!fs.existsSync(tenantsRoot)) {
  fs.mkdirSync(tenantsRoot, { recursive: true });
}

const accountsFile = path.join(dataDir, 'accounts.json');
const TENANT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

let db = null;
let activeAccount = null;
let activeTenantDir = null;

function readAccountsRegistry() {
  try {
    if (!fs.existsSync(accountsFile)) return [];
    const parsed = JSON.parse(fs.readFileSync(accountsFile, 'utf8'));
    return Array.isArray(parsed?.accounts) ? parsed.accounts : [];
  } catch (e) {
    return [];
  }
}

function writeAccountsRegistry(accounts) {
  try {
    fs.writeFileSync(accountsFile, JSON.stringify({ accounts }, null, 2));
  } catch (e) {
    console.error('[DB] Failed to write accounts registry:', e);
  }
}

function purgeExpiredTenants() {
  const accounts = readAccountsRegistry();
  if (!accounts.length) return 0;
  const now = Date.now();
  const kept = [];
  let purged = 0;

  for (const acc of accounts) {
    const isExpired =
      acc &&
      acc.userId &&
      acc.userId !== activeAccount?.userId &&
      typeof acc.loggedOutAt === 'number' &&
      now - acc.loggedOutAt >= TENANT_RETENTION_MS;

    if (isExpired) {
      try {
        fs.rmSync(path.join(tenantsRoot, acc.userId), { recursive: true, force: true });
      } catch (e) {}
      purged++;
      console.log(`[DB] Auto-deleted expired tenant data for ${acc.userId} (logged out > 7 days)`);
    } else if (acc && acc.userId) {
      kept.push(acc);
    }
  }

  if (purged > 0) {
    writeAccountsRegistry(kept);
  }
  return purged;
}

function initTenantDatabase(database) {
  // Enable WAL mode & 5s busy timeout to prevent database locked errors
  try {
    database.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
    `);
  } catch (e) {}

  // Initialize Tables
  database.exec(`
    CREATE TABLE IF NOT EXISTS chats (
      jid TEXT PRIMARY KEY,
      name TEXT,
      unread_count INTEGER DEFAULT 0,
      last_message TEXT,
      last_message_time INTEGER,
      updated_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      chat_jid TEXT,
      sender TEXT,
      text TEXT,
      timestamp INTEGER,
      from_me INTEGER DEFAULT 0,
      status TEXT DEFAULT 'received',
      participant TEXT,
      FOREIGN KEY(chat_jid) REFERENCES chats(jid)
    );

    CREATE TABLE IF NOT EXISTS rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      keyword TEXT NOT NULL,
      condition TEXT DEFAULT 'Chat is not a group',
      action TEXT DEFAULT 'Auto-reply',
      template TEXT NOT NULL,
      delay_sec INTEGER DEFAULT 2,
      enabled INTEGER DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS trigger_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      rule_id INTEGER,
      rule_name TEXT,
      chat_jid TEXT,
      contact_name TEXT,
      matched_keyword TEXT,
      action_taken TEXT,
      created_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT
    );

    CREATE TABLE IF NOT EXISTS contacts (
      jid TEXT PRIMARY KEY,
      name TEXT,
      notify TEXT,
      phone TEXT,
      lid TEXT
    );

    CREATE TABLE IF NOT EXISTS watched_people (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      phone TEXT,
      jid TEXT,
      lid TEXT,
      created_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS alerts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      alert_type TEXT NOT NULL DEFAULT 'watched_person',
      watched_person_id INTEGER,
      watched_person_name TEXT,
      chat_jid TEXT NOT NULL,
      chat_name TEXT,
      message_id TEXT NOT NULL UNIQUE,
      sender_jid TEXT,
      sender_name TEXT,
      message_text TEXT,
      message_timestamp INTEGER,
      status TEXT NOT NULL DEFAULT 'pending',
      reply_type TEXT,
      reply_msg_id TEXT,
      reply_sender TEXT,
      reply_text TEXT,
      replied_at INTEGER,
      llm_verified INTEGER DEFAULT 0,
      llm_notes TEXT,
      created_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS sync_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scope TEXT NOT NULL DEFAULT 'all',
      chats_count INTEGER DEFAULT 0,
      messages_count INTEGER DEFAULT 0,
      message TEXT,
      created_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_type TEXT NOT NULL,
      chat_jid TEXT,
      chat_name TEXT,
      actor TEXT,
      target_person TEXT,
      message_id TEXT,
      summary TEXT,
      details TEXT,
      created_at INTEGER
    );
  `);

  try { database.exec('ALTER TABLE messages ADD COLUMN quoted_stanza_id TEXT;'); } catch (e) {}
  try { database.exec('ALTER TABLE messages ADD COLUMN is_edited INTEGER DEFAULT 0;'); } catch (e) {}
  try { database.exec('ALTER TABLE messages ADD COLUMN edited_at INTEGER;'); } catch (e) {}
  try { database.exec('ALTER TABLE messages ADD COLUMN previous_text TEXT;'); } catch (e) {}
  try { database.exec('ALTER TABLE alerts ADD COLUMN reply_sender_jid TEXT;'); } catch (e) {}
  try { database.exec('ALTER TABLE alerts ADD COLUMN is_edited INTEGER DEFAULT 0;'); } catch (e) {}
  try { database.exec('ALTER TABLE alerts ADD COLUMN edited_at INTEGER;'); } catch (e) {}
  try { database.exec('ALTER TABLE alerts ADD COLUMN previous_message_text TEXT;'); } catch (e) {}
  try { database.exec('ALTER TABLE alerts ADD COLUMN reply_is_edited INTEGER DEFAULT 0;'); } catch (e) {}
  try { database.exec('ALTER TABLE alerts ADD COLUMN reply_edited_at INTEGER;'); } catch (e) {}
  try { database.exec('ALTER TABLE alerts ADD COLUMN previous_reply_text TEXT;'); } catch (e) {}
  try {
    database.exec(`
      DELETE FROM alerts
      WHERE alert_type = 'watched_person'
        AND watched_person_id IN (
          SELECT id FROM watched_people WHERE alerts.message_timestamp < watched_people.created_at
        )
    `);
    database.exec(`
      DELETE FROM audit_logs
      WHERE event_type IN ('alert_created', 'alert_replied')
        AND target_person IN (SELECT name FROM watched_people)
        AND created_at < (
          SELECT MIN(w.created_at) FROM watched_people w WHERE w.name = audit_logs.target_person
        )
    `);
  } catch (e) {}
  try { database.exec('CREATE INDEX IF NOT EXISTS idx_alerts_chat_status ON alerts(chat_jid, status);'); } catch (e) {}
  try { database.exec('CREATE INDEX IF NOT EXISTS idx_alerts_ts ON alerts(message_timestamp DESC);'); } catch (e) {}
  try { database.exec('CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs(created_at DESC);'); } catch (e) {}
  try { database.exec('CREATE INDEX IF NOT EXISTS idx_audit_logs_type_msg ON audit_logs(event_type, message_id);'); } catch (e) {}

  // Remove predefined rules that are no longer part of the app
  const rulesSeeded = database.prepare("SELECT value FROM settings WHERE key = 'rules_seeded'").get();
  const rulesCount = database.prepare('SELECT COUNT(*) as count FROM rules').get().count;
  if (rulesCount > 0) {
    database.prepare(`
      DELETE FROM rules
      WHERE name IN ('Send rate card', 'Order tracking link', 'Book a demo', 'After-hours reply')
    `).run();
  }
  if (!rulesSeeded) {
    database.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('rules_seeded', '1')").run();
  }

  // Add participant column to messages if missing
  try { database.exec('ALTER TABLE messages ADD COLUMN participant TEXT;'); } catch (e) {}

  // Add mention & target columns to rules if missing
  try { database.exec("ALTER TABLE rules ADD COLUMN mention TEXT DEFAULT 'none';"); } catch (e) {}
  try { database.exec('ALTER TABLE rules ADD COLUMN mention_targets TEXT;'); } catch (e) {}
  try { database.exec('ALTER TABLE rules ADD COLUMN target_chats TEXT;'); } catch (e) {}

  try {
    database.exec(`
      CREATE TABLE IF NOT EXISTS group_admins (
        group_jid TEXT NOT NULL,
        participant_jid TEXT NOT NULL,
        phone TEXT,
        lid TEXT,
        role TEXT DEFAULT 'admin',
        updated_at INTEGER,
        PRIMARY KEY (group_jid, participant_jid)
      );
      CREATE INDEX IF NOT EXISTS idx_group_admins_group ON group_admins(group_jid);
    `);
  } catch (e) {}

  // Add media columns to messages if missing
  try { database.exec('ALTER TABLE messages ADD COLUMN media_type TEXT;'); } catch (e) {}
  try { database.exec('ALTER TABLE messages ADD COLUMN media_filename TEXT;'); } catch (e) {}
  try { database.exec('ALTER TABLE messages ADD COLUMN media_mimetype TEXT;'); } catch (e) {}
  try { database.exec('ALTER TABLE messages ADD COLUMN media_size INTEGER;'); } catch (e) {}
  try { database.exec('ALTER TABLE messages ADD COLUMN media_path TEXT;'); } catch (e) {}
  try { database.exec('ALTER TABLE messages ADD COLUMN raw_message TEXT;'); } catch (e) {}

  // High performance indexes to ensure instant <10ms queries across 40k+ messages
  try {
    database.exec(`
      CREATE INDEX IF NOT EXISTS idx_messages_chat_jid ON messages(chat_jid);
      CREATE INDEX IF NOT EXISTS idx_messages_timestamp ON messages(timestamp);
      CREATE INDEX IF NOT EXISTS idx_messages_chat_ts ON messages(chat_jid, timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_chats_last_message_time ON chats(last_message_time);
      CREATE INDEX IF NOT EXISTS idx_contacts_phone ON contacts(phone);
      CREATE INDEX IF NOT EXISTS idx_contacts_lid ON contacts(lid);
    `);
  } catch (e) {}

  // Avatar cache version (bumped whenever the cached DP for a chat changes)
  try { database.exec('ALTER TABLE chats ADD COLUMN avatar_ver INTEGER DEFAULT 0;'); } catch (e) {}

  // Repair rows written before JIDs were normalized (e.g. "91XXX@s.whatsapp.net@s.whatsapp.net")
  try {
    database.exec(`
      UPDATE contacts SET phone = REPLACE(phone, '@s.whatsapp.net', '') WHERE phone LIKE '%@%';
      UPDATE contacts SET lid = REPLACE(lid, '@lid', '') WHERE lid LIKE '%@lid';
      UPDATE OR IGNORE chats SET jid = REPLACE(jid, '@s.whatsapp.net@s.whatsapp.net', '@s.whatsapp.net') WHERE jid LIKE '%@s.whatsapp.net@s.whatsapp.net';
      UPDATE OR IGNORE contacts SET jid = REPLACE(jid, '@s.whatsapp.net@s.whatsapp.net', '@s.whatsapp.net') WHERE jid LIKE '%@s.whatsapp.net@s.whatsapp.net';
      DELETE FROM contacts WHERE jid LIKE '%@s.whatsapp.net@s.whatsapp.net';
    `);
  } catch (e) {
    console.error('[DB] contact row cleanup error:', e);
  }
}

// Contact & Name Resolution Helpers
function normalizeJid(jid) {
  if (!jid) return jid;
  return String(jid)
    .trim()
    .replace(/:\d+(@(?:s\.whatsapp\.net|lid))/, '$1')
    .replace(/(@s\.whatsapp\.net)+$/, '@s.whatsapp.net')
    .replace(/(@lid)+$/, '@lid')
    .replace(/(@g\.us)+$/, '@g.us');
}

function normalizePhone(value) {
  if (!value) return null;
  const local = String(value).trim().split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
  return local || null;
}

function normalizeLid(value) {
  return normalizePhone(value);
}

const lidToPhoneCache = new Map();

function resolveLidToPhone(jid) {
  if (!jid) return jid;
  const normJid = normalizeJid(jid);
  if (!normJid.endsWith('@lid')) return normJid;
  const lid = normalizeLid(normJid);
  if (!lid) return normJid;
  const cached = lidToPhoneCache.get(lid);
  if (cached) {
    return `${cached}@s.whatsapp.net`;
  }

  const authDir = path.join(__dirname, '..', 'baileys_auth_info');
  const reverseFile = path.join(authDir, `lid-mapping-${lid}_reverse.json`);
  if (fs.existsSync(reverseFile)) {
    try {
      const phone = normalizePhone(JSON.parse(fs.readFileSync(reverseFile, 'utf8')));
      if (phone) {
        lidToPhoneCache.set(lid, phone);
        return `${phone}@s.whatsapp.net`;
      }
    } catch (e) {}
  }

  try {
    const row = db
      .prepare("SELECT phone FROM contacts WHERE (lid = ? OR jid = ?) AND phone IS NOT NULL AND trim(phone) != '' LIMIT 1")
      .get(lid, `${lid}@lid`);
    const cleanPhone = normalizePhone(row?.phone);
    if (cleanPhone) {
      lidToPhoneCache.set(lid, cleanPhone);
      return `${cleanPhone}@s.whatsapp.net`;
    }
  } catch (e) {}

  return normJid;
}

function formatPhoneNumber(num) {
  if (!num) return '';
  const cleaned = num.replace(/[^0-9]/g, '');
  if (cleaned.startsWith('91') && cleaned.length === 12) {
    return `+91 ${cleaned.slice(2, 7)} ${cleaned.slice(7)}`;
  } else if (cleaned.startsWith('1') && cleaned.length === 11) {
    return `+1 (${cleaned.slice(1, 4)}) ${cleaned.slice(4, 7)}-${cleaned.slice(7)}`;
  } else if (cleaned.length >= 10 && cleaned.length <= 15) {
    return `+${cleaned.slice(0, cleaned.length - 10)} ${cleaned.slice(-10, -5)} ${cleaned.slice(-5)}`;
  }
  return num;
}

function getOwnerInfo() {
  const authDir = path.join(__dirname, '..', 'baileys_auth_info');
  const credsFile = path.join(authDir, 'creds.json');
  if (fs.existsSync(credsFile)) {
    try {
      const creds = JSON.parse(fs.readFileSync(credsFile, 'utf8'));
      if (creds && creds.me && (creds.registered || creds.account)) {
        return {
          name: creds.me.name || '',
          phone: creds.me.id ? creds.me.id.split(':')[0].split('@')[0] : '',
          lid: creds.me.lid ? creds.me.lid.split(':')[0].split('@')[0] : ''
        };
      }
    } catch (e) {}
  }
  return { name: '', phone: '', lid: '' };
}

function messageMentionsOwner(text, owner) {
  if (!text || !owner) return false;
  const lower = text.toLowerCase();

  // 1. Check direct name match in @mention (e.g. @Naveen Kumar or @Naveen)
  if (owner.name && owner.name.trim()) {
    const ownerLower = owner.name.trim().toLowerCase();
    if (lower.includes(`@${ownerLower}`)) return true;
    const firstWord = ownerLower.split(/\s+/)[0];
    if (firstWord && firstWord.length >= 3 && lower.includes(`@${firstWord}`)) return true;
  }

  // 2. Check phone number (e.g. @918863943053, @+91 88639 43053, @8863943053)
  if (owner.phone) {
    const cleanPhone = owner.phone.replace(/\D/g, '');
    if (cleanPhone && lower.includes(cleanPhone)) return true;
    const last10 = cleanPhone.slice(-10);
    if (last10 && lower.includes(last10)) return true;
  }

  // 3. Check LID (e.g. @24193718611969)
  if (owner.lid && lower.includes(owner.lid.toLowerCase())) {
    return true;
  }

  // 4. Check @me or @you
  if (/\b@me\b/i.test(lower) || /\b@you\b/i.test(lower)) return true;

  return false;
}

// Sync all reverse LID mapping files into contacts table
function syncLidMappings() {
  if (!db) return;
  const authDir = path.join(__dirname, '..', 'baileys_auth_info');
  if (fs.existsSync(authDir)) {
    try {
      const files = fs.readdirSync(authDir).filter(f => f.startsWith('lid-mapping-') && f.endsWith('_reverse.json'));
      if (files.length > 0) {
        db.exec('BEGIN TRANSACTION;');
        const stmt = db.prepare(`
          INSERT INTO contacts (jid, name, notify, phone, lid)
          VALUES (?, NULL, NULL, ?, ?)
          ON CONFLICT(jid) DO UPDATE SET
            phone = COALESCE(contacts.phone, excluded.phone),
            lid = COALESCE(contacts.lid, excluded.lid)
        `);
        for (const f of files) {
          try {
            const lid = f.replace('lid-mapping-', '').replace('_reverse.json', '');
            const phone = JSON.parse(fs.readFileSync(path.join(authDir, f), 'utf8'));
            if (lid && phone) {
              lidToPhoneCache.set(normalizeLid(lid), normalizePhone(phone));
              stmt.run(`${phone}@s.whatsapp.net`, phone, lid);
              stmt.run(`${lid}@lid`, phone, lid);
            }
          } catch (e) {}
        }
        db.exec('COMMIT;');
      }
    } catch (e) {
      try { db.exec('ROLLBACK;'); } catch (err) {}
    }
  }
}

function activateTenant({ waKey, phone, lid, name } = {}) {
  purgeExpiredTenants();
  const canonicalKey = String(waKey || phone || lid || '').replace(/\D/g, '') || String(waKey || '').trim();
  if (!canonicalKey) return null;

  const accounts = readAccountsRegistry();
  let account = accounts.find(a => a.waKey === canonicalKey || (phone && a.phone === String(phone).replace(/\D/g, '')));
  const now = Date.now();
  const cleanPhone = String(phone || canonicalKey).replace(/\D/g, '');
  const cleanLid = String(lid || '').replace(/\D/g, '');

  if (account) {
    account.waKey = canonicalKey;
    if (cleanPhone) account.phone = cleanPhone;
    if (cleanLid) account.lid = cleanLid;
    if (name && name.trim()) account.name = name.trim();
    account.lastActiveAt = now;
    account.loggedOutAt = null;
  } else {
    account = {
      userId: `wpf_${crypto.randomBytes(4).toString('hex')}`,
      waKey: canonicalKey,
      phone: cleanPhone,
      lid: cleanLid,
      name: (name && name.trim()) || '',
      createdAt: now,
      lastActiveAt: now,
      loggedOutAt: null
    };
    accounts.push(account);
  }
  writeAccountsRegistry(accounts);

  if (activeAccount?.userId === account.userId && db) {
    activeAccount = account;
    return account;
  }

  if (db) {
    try { db.close(); } catch (e) {}
    db = null;
  }
  lidToPhoneCache.clear();

  const tenantDir = path.join(tenantsRoot, account.userId);
  fs.mkdirSync(tenantDir, { recursive: true });
  fs.mkdirSync(path.join(tenantDir, 'media'), { recursive: true });
  fs.mkdirSync(path.join(tenantDir, 'avatars'), { recursive: true });

  const database = new DatabaseSync(path.join(tenantDir, 'whatsapp.db'));
  initTenantDatabase(database);
  db = database;
  activeAccount = account;
  activeTenantDir = tenantDir;
  syncLidMappings();
  console.log(`[DB] Activated isolated tenant ${account.userId} for WhatsApp ${canonicalKey}`);
  return account;
}

function deactivateTenant({ deleteData = false } = {}) {
  if (db) {
    try { db.close(); } catch (e) {}
    db = null;
  }
  lidToPhoneCache.clear();

  const prev = activeAccount;
  const prevDir = activeTenantDir;
  activeAccount = null;
  activeTenantDir = null;

  if (prev?.userId) {
    const accounts = readAccountsRegistry();
    if (deleteData) {
      writeAccountsRegistry(accounts.filter(a => a.userId !== prev.userId));
      if (prevDir) {
        try { fs.rmSync(prevDir, { recursive: true, force: true }); } catch (e) {}
      }
      console.log(`[DB] Deleted tenant data for ${prev.userId}`);
    } else {
      const target = accounts.find(a => a.userId === prev.userId);
      if (target) {
        target.loggedOutAt = Date.now();
        writeAccountsRegistry(accounts);
      }
      console.log(`[DB] Deactivated tenant ${prev.userId} (retained for 7 days)`);
    }
  }
}

// Startup: purge expired logged-out tenants (>7 days) and auto-activate if a saved session exists
purgeExpiredTenants();
const startupOwner = getOwnerInfo();
if (startupOwner.phone || startupOwner.lid) {
  activateTenant({
    waKey: startupOwner.phone || startupOwner.lid,
    phone: startupOwner.phone,
    lid: startupOwner.lid,
    name: startupOwner.name
  });
}

function resolveMention(rawId) {
  if (!rawId) return rawId;
  const rawClean = rawId.replace(/[^0-9]/g, '');
  if (!rawClean || rawClean.length < 8) return rawId;

  // 0. The owner's own contact row can carry a numeric name; prefer the profile name
  const owner = getOwnerInfo();
  const ownerDigits = (owner.phone || '').replace(/\D/g, '');
  const ownerLid = String(owner.lid || '').replace(/\D/g, '');
  if ((ownerLid && rawClean === ownerLid) || (ownerDigits && (rawClean === ownerDigits || (rawClean.length >= 10 && ownerDigits.endsWith(rawClean))))) {
    return (owner.name && owner.name.trim()) || formatPhoneNumber(ownerDigits) || 'You';
  }

  // 1. Check contacts table
  try {
    const contact = db.prepare('SELECT * FROM contacts WHERE jid = ? OR jid = ? OR phone = ? OR lid = ? OR jid LIKE ?').get(
      rawClean,
      `${rawClean}@s.whatsapp.net`,
      rawClean,
      rawClean,
      `%${rawClean}%`
    );
    if (contact) {
      if (contact.name && contact.name.trim()) return contact.name.trim();
      if (contact.notify && contact.notify.trim()) return formatUnsavedPushName(contact.notify);
      if (contact.phone) return formatPhoneNumber(contact.phone);
    }
  } catch (e) {}

  // 2. Check reverse LID mapping file
  const resolvedJid = resolveLidToPhone(`${rawClean}@lid`);
  if (resolvedJid && resolvedJid !== `${rawClean}@lid`) {
    const phone = resolvedJid.split('@')[0];
    try {
      const contactByPhone = db.prepare('SELECT * FROM contacts WHERE phone = ? OR jid = ?').get(phone, `${phone}@s.whatsapp.net`);
      if (contactByPhone?.name && contactByPhone.name.trim()) return contactByPhone.name.trim();
      if (contactByPhone?.notify && contactByPhone.notify.trim()) return formatUnsavedPushName(contactByPhone.notify);
    } catch (e) {}
    return formatPhoneNumber(phone);
  }

  // 3. If rawClean looks like phone number (10-15 digits)
  if (rawClean.length >= 10 && rawClean.length <= 15) {
    return formatPhoneNumber(rawClean);
  }

  return rawId;
}

function parseJsonArray(val) {
  if (Array.isArray(val)) return val;
  if (!val || typeof val !== 'string') return [];
  try {
    const parsed = JSON.parse(val);
    return Array.isArray(parsed) ? parsed : [];
  } catch (e) {
    return [];
  }
}

function expandMentionTargetTerms(target) {
  const names = new Set();
  const ids = new Set();
  if (!target) return { names: [], ids: [] };

  const rawName = String(target.name || '').replace(/^~\s*/, '').trim();
  if (rawName && !/^\d+$/.test(rawName)) {
    names.add(rawName.toLowerCase());
    const firstWord = rawName.split(/\s+/)[0];
    if (firstWord && firstWord.length >= 3) {
      names.add(firstWord.toLowerCase());
    }
  }

  const addDigits = (val) => {
    const d = normalizePhone(val);
    if (!d) return;
    ids.add(d);
    if (d.length >= 10) ids.add(d.slice(-10));
  };

  addDigits(target.phone);
  addDigits(target.lid);
  if (target.jid) {
    addDigits(target.jid);
    if (db) {
      try {
        const { candidates, phone, lid } = contactCandidates(target.jid);
        addDigits(phone);
        addDigits(lid);
        for (const cJid of candidates || []) {
          addDigits(cJid);
        }
      } catch (e) {}
    }
  }
  if (db && target.phone) {
    const cleanP = normalizePhone(target.phone);
    if (cleanP) {
      try {
        const last10 = cleanP.length >= 10 ? cleanP.slice(-10) : cleanP;
        const rows = db.prepare("SELECT jid, lid, phone, name FROM contacts WHERE phone = ? OR phone LIKE ? OR jid = ?").all(cleanP, `%${last10}`, `${cleanP}@s.whatsapp.net`);
        for (const r of rows) {
          addDigits(r.phone);
          addDigits(r.lid);
          addDigits(r.jid);
          if (r.name && hasRealLetters(r.name)) {
            names.add(r.name.trim().toLowerCase());
          }
        }
      } catch (e) {}
    }
  }

  return { names: [...names], ids: [...ids] };
}

function messageMentionsTargets(text, targets, mentionedJids = []) {
  if (!text && (!mentionedJids || !mentionedJids.length)) return false;
  const list = parseJsonArray(targets);
  if (!list.length) return false;
  const lower = String(text || '').toLowerCase();
  const mentionedDigits = (mentionedJids || []).map(j => normalizePhone(j)).filter(Boolean);

  for (const t of list) {
    const { names, ids } = expandMentionTargetTerms(t);
    for (const n of names) {
      if (lower.includes(`@${n}`)) return true;
    }
    for (const id of ids) {
      if (lower.includes(`@${id}`) || lower.includes(id)) return true;
      for (const md of mentionedDigits) {
        if (md === id || (md.length >= 10 && id.length >= 10 && md.slice(-10) === id.slice(-10))) {
          return true;
        }
      }
    }
  }
  return false;
}

function messageMentionsGroupAdmin(chatJid, text, mentionedJids = []) {
  if (!db || !chatJid || !chatJid.endsWith('@g.us')) return false;
  try {
    const admins = db.prepare('SELECT participant_jid, phone, lid FROM group_admins WHERE group_jid = ?').all(chatJid);
    if (!admins.length) return false;
    const targets = admins.map(a => ({
      jid: a.participant_jid,
      phone: a.phone,
      lid: a.lid
    }));
    return messageMentionsTargets(text, targets, mentionedJids);
  } catch (e) {
    return false;
  }
}

function buildRuleMatchQuery(rule) {
  const keywords = (rule.keyword || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  const mentionType = rule.mention || 'none';
  const owner = getOwnerInfo ? getOwnerInfo() : {};
  
  const whereClauses = [];
  const params = [];
  
  // 1. Keyword clause
  let kwClause = null;
  if (keywords.length > 0) {
    const kwClauses = keywords.map(k => {
      params.push(`%${k}%`);
      return 'LOWER(m.text) LIKE ?';
    });
    kwClause = `(${kwClauses.join(' OR ')})`;
  }
  
  // 2. Mention clause
  let mentionClause = null;
  if (mentionType !== 'none') {
    const mClauses = [];
    if (mentionType === 'all') {
      mClauses.push("(LOWER(m.text) LIKE '%@all%' OR LOWER(m.text) LIKE '%@everyone%' OR LOWER(m.text) LIKE '%@here%' OR LOWER(m.text) LIKE '%@channel%')");
    } else if (mentionType === 'owner') {
      const ownerTerms = [];
      if (owner.name) {
        params.push(`%@${owner.name.toLowerCase()}%`);
        ownerTerms.push('LOWER(m.text) LIKE ?');
        const first = owner.name.split(' ')[0].toLowerCase();
        if (first.length >= 3) {
          params.push(`%@${first}%`);
          ownerTerms.push('LOWER(m.text) LIKE ?');
        }
      }
      if (owner.phone) {
        params.push(`%@${owner.phone}%`);
        ownerTerms.push('m.text LIKE ?');
      }
      // Phone-sent mentions embed the target's LID, not name/phone
      if (owner.lid) {
        params.push(`%${String(owner.lid).toLowerCase()}%`);
        ownerTerms.push('LOWER(m.text) LIKE ?');
      }
      ownerTerms.push("(LOWER(m.text) LIKE '%@me%' OR LOWER(m.text) LIKE '%@you%')");
      mClauses.push(`(${ownerTerms.join(' OR ')})`);
    } else if (mentionType === 'anyone') {
      mClauses.push("m.text LIKE '%@%'");
    } else if (mentionType === 'group_admin') {
      mClauses.push(`(
        m.chat_jid LIKE '%@g.us'
        AND EXISTS (
          SELECT 1 FROM group_admins ga
          LEFT JOIN contacts c_adm ON (
            (ga.lid IS NOT NULL AND ga.lid != '' AND c_adm.lid = ga.lid)
            OR (ga.phone IS NOT NULL AND ga.phone != '' AND c_adm.phone = ga.phone)
            OR c_adm.jid = ga.participant_jid
          )
          WHERE ga.group_jid = m.chat_jid
            AND (
              (ga.lid IS NOT NULL AND ga.lid != '' AND m.text LIKE '%@' || ga.lid || '%')
              OR (ga.phone IS NOT NULL AND ga.phone != '' AND (
                m.text LIKE '%@' || ga.phone || '%'
                OR (LENGTH(ga.phone) >= 10 AND m.text LIKE '%@%' || SUBSTR(ga.phone, -10) || '%')
              ))
              OR (c_adm.name IS NOT NULL AND TRIM(c_adm.name) != '' AND LOWER(m.text) LIKE '%@' || LOWER(TRIM(c_adm.name)) || '%')
            )
        )
      )`);
    } else if (mentionType === 'custom') {
      const targets = parseJsonArray(rule.mention_targets);
      const customTerms = [];
      for (const t of targets) {
        const { names, ids } = expandMentionTargetTerms(t);
        for (const n of names) {
          params.push(`%@${n}%`);
          customTerms.push('LOWER(m.text) LIKE ?');
        }
        for (const id of ids) {
          params.push(`%${id}%`);
          customTerms.push('m.text LIKE ?');
        }
      }
      if (customTerms.length > 0) {
        mClauses.push(`(${customTerms.join(' OR ')})`);
      } else {
        mClauses.push('1=0');
      }
    }
    if (mClauses.length > 0) {
      mentionClause = mClauses.join(' OR ');
    }
  }
  
  if (kwClause && mentionClause) {
    whereClauses.push(`(${kwClause} AND (${mentionClause}))`);
  } else if (kwClause) {
    whereClauses.push(kwClause);
  } else if (mentionClause) {
    whereClauses.push(`(${mentionClause})`);
  } else {
    return { sql: '1=0', params: [] };
  }
  
  // 3. Target chats / condition / scope
  const targetChats = parseJsonArray(rule.target_chats);
  if (targetChats.length > 0) {
    const placeholders = targetChats.map(() => '?').join(',');
    whereClauses.push(`m.chat_jid IN (${placeholders})`);
    params.push(...targetChats);
  } else {
    const cond = rule.condition || 'All chats';
    if (cond === 'Direct chats only' || cond === 'Chat is not a group') {
      whereClauses.push("(m.chat_jid NOT LIKE '%@g.us' AND m.chat_jid != 'status@broadcast')");
    } else if (cond === 'Group chats only' || cond === 'Chat is a group') {
      whereClauses.push("m.chat_jid LIKE '%@g.us'");
    } else if (cond !== 'All chats' && cond !== 'Selected chats' && cond.includes('@')) {
      whereClauses.push("m.chat_jid = ?");
      params.push(cond);
    }
  }
  
  return { sql: whereClauses.join(' AND '), params };
}

function contactCandidates(jid) {
  const candidates = new Set();
  if (!jid) return [];
  jid = normalizeJid(jid);
  candidates.add(jid);
  const resolved = resolveLidToPhone(jid);
  if (resolved) candidates.add(normalizeJid(resolved));

  const phone = jid.endsWith('@s.whatsapp.net') ? normalizePhone(jid) : normalizePhone(resolved);
  if (phone) candidates.add(`${phone}@s.whatsapp.net`);

  let lid = jid.endsWith('@lid') ? normalizeLid(jid) : null;
  if (!lid && phone) {
    try {
      const row = db.prepare('SELECT lid FROM contacts WHERE phone = ? OR jid = ? LIMIT 1').get(phone, `${phone}@s.whatsapp.net`);
      if (row?.lid) lid = normalizeLid(row.lid);
    } catch (e) {}
  }
  let extraPhone = phone;
  if (!extraPhone && lid) {
    try {
      const row = db.prepare("SELECT phone FROM contacts WHERE lid = ? AND phone IS NOT NULL AND trim(phone) <> '' LIMIT 1").get(lid);
      if (row?.phone) {
        extraPhone = normalizePhone(row.phone);
        if (extraPhone) candidates.add(`${extraPhone}@s.whatsapp.net`);
      }
    } catch (e) {}
  }
  if (lid) candidates.add(`${lid}@lid`);

  return { candidates: [...candidates], phone: extraPhone, lid };
}

function lookupContact(jid) {
  const { candidates, phone, lid } = contactCandidates(jid);
  if (candidates.length === 0 && !phone && !lid) return null;
  const placeholders = candidates.map(() => '?').join(',') || 'NULL';
  const last10 = phone && phone.length >= 10 ? `%${phone.slice(-10)}` : null;
  try {
    return db
      .prepare(
        `SELECT name, notify FROM contacts
         WHERE jid IN (${placeholders}) OR phone = ? OR lid = ?${last10 ? ' OR (phone IS NOT NULL AND phone LIKE ?)' : ''}
         ORDER BY (name IS NOT NULL AND trim(name) <> '') DESC,
                  (notify IS NOT NULL AND trim(notify) <> '') DESC
         LIMIT 1`
      )
      .get(...candidates, phone, lid, ...(last10 ? [last10] : []));
  } catch (e) {
    return null;
  }
}

function hasRealLetters(str) {
  return Boolean(str && /[a-zA-Z\u0900-\u097F]/.test(str));
}

const SYSTEM_DISPLAY_LABELS = new Set([
  'group chat',
  'whatsapp user',
  'group member',
  'whatsapp',
  'whatsapp channel',
  'whatsapp status',
  'broadcast list',
  'unknown',
  'me (you)',
  'me (admin)',
  'me',
  'you'
]);

function formatUnsavedPushName(val) {
  if (!val) return '';
  const trimmed = String(val).trim();
  if (!trimmed) return '';
  if (SYSTEM_DISPLAY_LABELS.has(trimmed.toLowerCase())) return trimmed;
  return trimmed.startsWith('~') ? trimmed : `~${trimmed}`;
}

// Stored text carries "@<lid>" (or "@<phone>") mentions; every surface that previews
// message text needs the same name/phone substitution the message reader does.
// A literal repeat of the resolved number right after the mention is dropped
// (e.g. "@<lid>+91 88639 43053" renders once, not twice).
function resolveMentionText(text, fastResolveMention, fastMentionPhone, mentionCollector, fastResolveMentionTarget, mentionTargetCollector) {
  if (!text || !text.includes('@')) return text || '';
  return text.replace(/@(\d{8,20})(\+?\d(?:[\d\s-]{3,17}\d)?)?/g, (match, id, tail) => {
    const resolvedName = fastResolveMention(id);
    const targetJid = fastResolveMentionTarget ? fastResolveMentionTarget(id) : null;
    if (mentionCollector && (resolvedName !== id || targetJid)) mentionCollector.push(resolvedName);
    if (mentionTargetCollector && targetJid) {
      mentionTargetCollector[resolvedName] = targetJid;
    }
    const resolved = '@' + resolvedName;
    if (!tail) return resolved;
    const resolvedDigits = resolved.replace(/\D/g, '');
    const mentionDigits = fastMentionPhone ? fastMentionPhone(id) : null;
    const tailDigits = String(tail).replace(/\D/g, '');
    const sameNumber = (a, b) => a && b && (a.endsWith(b) || b.endsWith(a));
    if (sameNumber(resolvedDigits, tailDigits) || sameNumber(mentionDigits, tailDigits)) {
      return resolved;
    }
    return resolved + tail;
  });
}

function createFastResolver() {
  const allContacts = db.prepare('SELECT jid, name, notify, phone, lid FROM contacts').all();
  const allDirectChats = db.prepare("SELECT jid FROM chats WHERE jid NOT LIKE '%@g.us' AND jid != 'status@broadcast'").all();
  const allGroupChats = db.prepare("SELECT jid, name FROM chats WHERE jid LIKE '%@g.us' AND name IS NOT NULL AND TRIM(name) != '' AND name != 'Group Chat'").all();
  const byJid = new Map();
  const byPhone = new Map();
  const byPhone10 = new Map();
  const byLid = new Map();
  const chatByPhone = new Map();
  const chatByLid = new Map();
  const groupNameByJid = new Map();
  const lidPhoneMap = new Map();
  for (const [k, v] of lidToPhoneCache.entries()) {
    if (k && v) lidPhoneMap.set(k, v);
  }
  const owner = getOwnerInfo();
  const ownerDigits = (owner.phone || '').replace(/\D/g, '');
  const ownerLidDigits = String(owner.lid || '').replace(/\D/g, '');

  for (const gc of allGroupChats) {
    if (gc.jid && gc.name && !/^\d+$/.test(gc.name.trim())) groupNameByJid.set(gc.jid, gc.name.trim());
  }

  for (const dc of allDirectChats) {
    if (!dc.jid) continue;
    if (dc.jid.endsWith('@s.whatsapp.net')) {
      const p = normalizePhone(dc.jid);
      if (p) chatByPhone.set(p, dc.jid);
    } else if (dc.jid.endsWith('@lid')) {
      const l = normalizeLid(dc.jid);
      if (l) chatByLid.set(l, dc.jid);
    }
  }

  // The connected account's own contact row often has a numeric name, so mentions
  // of the owner must resolve to the profile name rather than that number.
  const isOwnerMention = digits => {
    if (!digits) return false;
    if (ownerLidDigits && digits === ownerLidDigits) return true;
    if (!ownerDigits) return false;
    return digits === ownerDigits || (digits.length >= 10 && ownerDigits.endsWith(digits));
  };

  const isOwnerJid = jid => {
    if (!jid) return false;
    const digits = String(jid).split(':')[0].split('@')[0].replace(/[^0-9]/g, '');
    return isOwnerMention(digits);
  };

  for (const c of allContacts) {
    const normContactJid = normalizeJid(c.jid);
    const cPhone = normalizePhone(c.phone) || (normContactJid?.endsWith('@s.whatsapp.net') ? normalizePhone(normContactJid) : null);
    const cLid = normalizeLid(c.lid) || (normContactJid?.endsWith('@lid') ? normalizeLid(normContactJid) : null);
    if (normContactJid) {
      const prevJ = byJid.get(normContactJid);
      if (!prevJ || (!hasRealLetters(prevJ.name) && hasRealLetters(c.name)) || (!prevJ.name && c.name)) {
        byJid.set(normContactJid, c);
      }
    }
    if (cLid && cPhone && !lidPhoneMap.get(cLid)) {
      lidPhoneMap.set(cLid, cPhone);
    }
    const existingP = cPhone ? byPhone.get(cPhone) : null;
    if (cPhone && (!existingP || (!hasRealLetters(existingP.name) && hasRealLetters(c.name)) || (!existingP.name && c.name))) {
      byPhone.set(cPhone, c);
    }
    if (cPhone && cPhone.length >= 10) {
      const p10 = cPhone.slice(-10);
      const existingP10 = byPhone10.get(p10);
      if (!existingP10 || (!hasRealLetters(existingP10.name) && hasRealLetters(c.name)) || (!existingP10.name && c.name)) {
        byPhone10.set(p10, c);
      }
    }
    const existingL = cLid ? byLid.get(cLid) : null;
    if (cLid && (!existingL || (!hasRealLetters(existingL.name) && hasRealLetters(c.name)) || (!existingL.name && c.name))) {
      byLid.set(cLid, c);
    }
  }

  const fastResolveLid = (jid) => {
    const norm = normalizeJid(jid);
    if (!norm || !norm.endsWith('@lid')) return norm;
    const lid = normalizeLid(norm);
    const phone = lidPhoneMap.get(lid);
    return phone ? `${phone}@s.whatsapp.net` : norm;
  };

  const fastLookup = (jid) => {
    if (!jid) return null;
    const norm = normalizeJid(jid);
    const resolved = fastResolveLid(norm);
    const phone = norm.endsWith('@s.whatsapp.net') ? normalizePhone(norm) : normalizePhone(resolved);
    const direct = byJid.get(norm);
    const lid = norm.endsWith('@lid')
      ? normalizeLid(norm)
      : (normalizeLid(direct?.lid) || (phone ? normalizeLid(byPhone.get(phone)?.lid) : null));
    const resolvedPhone =
      phone ||
      (direct?.phone ? normalizePhone(direct.phone) : null) ||
      (lid && byLid.get(lid)?.phone ? normalizePhone(byLid.get(lid).phone) : null) ||
      (lid ? lidPhoneMap.get(lid) : null);
    const candidates = [
      direct,
      resolved !== norm ? byJid.get(resolved) : null,
      resolvedPhone ? byJid.get(`${resolvedPhone}@s.whatsapp.net`) : null,
      resolvedPhone ? byPhone.get(resolvedPhone) : null,
      resolvedPhone && resolvedPhone.length >= 10 ? byPhone10.get(resolvedPhone.slice(-10)) : null,
      lid ? byLid.get(lid) : null
    ].filter(Boolean);
    if (!candidates.length) return null;

    let bestName = null;
    let bestNotify = null;
    let bestPhone = resolvedPhone || null;
    let bestLid = lid || null;
    for (const c of candidates) {
      if (!bestName && hasRealLetters(c.name)) bestName = c.name;
      if (!bestNotify && hasRealLetters(c.notify)) bestNotify = c.notify;
      if (!bestPhone && c.phone) bestPhone = c.phone;
      if (!bestLid && c.lid) bestLid = c.lid;
    }
    if (!bestName) {
      for (const c of candidates) {
        if (c.name && c.name.trim() && !/^\d{14,}$/.test(c.name.trim())) {
          bestName = c.name;
          break;
        }
      }
    }
    if (!bestNotify) {
      for (const c of candidates) {
        if (c.notify && c.notify.trim() && !/^\d{14,}$/.test(c.notify.trim())) {
          bestNotify = c.notify;
          break;
        }
      }
    }
    return { name: bestName, notify: bestNotify, phone: bestPhone, lid: bestLid };
  };

  const fastDisplayName = (jid, rawName) => {
    if (!jid) return rawName || 'Unknown';
    if (jid === 'Me' || jid.includes('Me')) return 'Me (You)';
    if (jid === '0@s.whatsapp.net' || jid === '0@c.us') return 'WhatsApp';
    if (jid === 'status@broadcast') return 'WhatsApp Status';
    if (jid.endsWith('@broadcast')) {
      return (rawName && !rawName.includes('@') && hasRealLetters(rawName)) ? rawName.trim() : 'Broadcast List';
    }
    if (jid.endsWith('@newsletter')) {
      return (rawName && rawName !== jid && !rawName.includes('@') && hasRealLetters(rawName)) ? rawName.trim() : 'WhatsApp Channel';
    }
    if (jid.endsWith('@g.us')) {
      const trimmedRaw = (rawName || '').trim();
      if (
        trimmedRaw &&
        trimmedRaw !== 'Group Chat' &&
        trimmedRaw !== jid &&
        !trimmedRaw.includes('@g.us') &&
        trimmedRaw !== jid.split('@')[0] &&
        !/^\d+$/.test(trimmedRaw)
      ) {
        return trimmedRaw;
      }
      return groupNameByJid.get(jid) || 'Group Chat';
    }
    // Self-chat ("Message yourself") shows the account's own name
    if (isOwnerJid(jid)) {
      return `${(owner.name && owner.name.trim()) || 'You'} (Me)`;
    }
    const isLid = jid.endsWith('@lid');
    const resolvedJid = fastResolveLid(jid);
    const phoneDigits = isLid ? (resolvedJid.endsWith('@s.whatsapp.net') ? normalizePhone(resolvedJid) : null) : normalizePhone(jid);

    const contact = fastLookup(jid);
    if (contact) {
      if (hasRealLetters(contact.name)) return contact.name.trim();
      if (hasRealLetters(contact.notify)) return formatUnsavedPushName(contact.notify);
    }
    if (rawName && rawName !== jid && !rawName.includes('@') && hasRealLetters(rawName)) {
      return formatUnsavedPushName(rawName);
    }
    if (contact) {
      if (contact.name && contact.name.trim() && !/^\d{14,}$/.test(contact.name.trim())) return contact.name.trim();
      if (contact.notify && contact.notify.trim() && !/^\d{14,}$/.test(contact.notify.trim())) return formatUnsavedPushName(contact.notify);
    }
    if (phoneDigits && phoneDigits.length >= 10 && phoneDigits.length <= 15) {
      return formatPhoneNumber(phoneDigits);
    }
    if (isLid) return 'WhatsApp User';
    const trimmedFallback = (rawName || '').trim();
    if (trimmedFallback && !/^\d+$/.test(trimmedFallback) && !trimmedFallback.includes('@')) {
      return formatUnsavedPushName(trimmedFallback);
    }
    return 'WhatsApp User';
  };

  const fastResolveMention = (rawId) => {
    if (!rawId) return rawId;
    const rawClean = rawId.replace(/[^0-9]/g, '');
    if (!rawClean || rawClean.length < 8) return rawId;
    if (isOwnerMention(rawClean)) {
      return (owner.name && owner.name.trim()) || formatPhoneNumber(ownerDigits) || 'You';
    }
    const contact = byJid.get(rawClean) || byJid.get(`${rawClean}@s.whatsapp.net`) || byPhone.get(rawClean) || byLid.get(rawClean);
    if (contact) {
      if (hasRealLetters(contact.name)) return contact.name.trim();
      if (hasRealLetters(contact.notify)) return formatUnsavedPushName(contact.notify);
      if (contact.name && contact.name.trim()) return contact.name.trim();
      if (contact.notify && contact.notify.trim()) return formatUnsavedPushName(contact.notify);
      if (contact.phone) return formatPhoneNumber(contact.phone);
    }
    const phone = lidPhoneMap.get(rawClean);
    if (phone) {
      const byP = byPhone.get(phone) || byJid.get(`${phone}@s.whatsapp.net`);
      if (byP?.name && byP.name.trim()) return byP.name.trim();
      if (byP?.notify && byP.notify.trim()) return formatUnsavedPushName(byP.notify);
      return formatPhoneNumber(phone);
    }
    if (rawClean.length >= 10 && rawClean.length <= 15) {
      return formatPhoneNumber(rawClean);
    }
    return rawId;
  };

  // Phone behind a mention id, used to detect a redundant number typed after the
  // mention (e.g. "@<lid>+91 88639 43053") even when the label is a name.
  const fastMentionPhone = (rawId) => {
    if (!rawId) return null;
    const rawClean = rawId.replace(/[^0-9]/g, '');
    if (!rawClean) return null;
    if (isOwnerMention(rawClean)) return ownerDigits || null;
    const contact = byJid.get(rawClean) || byJid.get(`${rawClean}@s.whatsapp.net`) || byPhone.get(rawClean) || byLid.get(rawClean);
    if (contact?.phone) return normalizePhone(contact.phone);
    const phone = lidPhoneMap.get(rawClean);
    if (phone) return normalizePhone(phone);
    if (rawClean.length >= 10 && rawClean.length <= 15) return rawClean;
    return null;
  };

  // Resolve mention ID (phone or LID) to the canonical direct chat JID so clicking a mention opens 1-on-1 chat.
  const fastResolveMentionTarget = (rawId) => {
    if (!rawId) return null;
    const rawClean = String(rawId).replace(/[^0-9]/g, '');
    if (!rawClean || rawClean.length < 8) return null;
    if (isOwnerMention(rawClean)) {
      if (ownerDigits && chatByPhone.get(ownerDigits)) return chatByPhone.get(ownerDigits);
      if (ownerLidDigits && chatByLid.get(ownerLidDigits)) return chatByLid.get(ownerLidDigits);
      if (ownerDigits) return `${ownerDigits}@s.whatsapp.net`;
      if (ownerLidDigits) return `${ownerLidDigits}@lid`;
      return null;
    }
    const contact = byJid.get(rawClean) || byJid.get(`${rawClean}@s.whatsapp.net`) || byPhone.get(rawClean) || byLid.get(rawClean);
    const phone =
      (contact?.phone && normalizePhone(contact.phone)) ||
      lidPhoneMap.get(rawClean) ||
      (contact?.jid?.endsWith('@s.whatsapp.net') ? normalizePhone(contact.jid) : null) ||
      null;
    const lid = (contact?.lid && normalizeLid(contact.lid)) || (!phone ? rawClean : null);

    if (phone && chatByPhone.get(phone)) return chatByPhone.get(phone);
    if (lid && chatByLid.get(lid)) return chatByLid.get(lid);
    if (chatByLid.get(rawClean)) return chatByLid.get(rawClean);
    if (phone) return `${phone}@s.whatsapp.net`;
    if (contact?.jid && !contact.jid.endsWith('@g.us')) return contact.jid;
    if (rawClean.length >= 10 && rawClean.length <= 13) return `${rawClean}@s.whatsapp.net`;
    return `${rawClean}@lid`;
  };

  return { fastResolveLid, fastDisplayName, fastResolveMention, fastMentionPhone, fastResolveMentionTarget };
}

function getDisplayName(jid, rawName) {
  if (!jid) return rawName || 'Unknown';
  if (jid === 'Me' || jid.includes('Me')) return 'Me (You)';
  if (jid === '0@s.whatsapp.net' || jid === '0@c.us') return 'WhatsApp';
  if (jid === 'status@broadcast') return 'WhatsApp Status';
  if (jid.endsWith('@broadcast')) {
    return (rawName && !rawName.includes('@') && hasRealLetters(rawName)) ? rawName.trim() : 'Broadcast List';
  }
  if (jid.endsWith('@newsletter')) {
    return (rawName && rawName !== jid && !rawName.includes('@') && hasRealLetters(rawName)) ? rawName.trim() : 'WhatsApp Channel';
  }

  // 1. Group chat
  if (jid.endsWith('@g.us')) {
    const trimmedRaw = (rawName || '').trim();
    if (
      trimmedRaw &&
      trimmedRaw !== 'Group Chat' &&
      trimmedRaw !== jid &&
      !trimmedRaw.includes('@g.us') &&
      trimmedRaw !== jid.split('@')[0] &&
      !/^\d+$/.test(trimmedRaw)
    ) {
      return trimmedRaw;
    }
    try {
      const chatRow = db.prepare("SELECT name FROM chats WHERE jid = ? AND name IS NOT NULL AND TRIM(name) != '' AND name != 'Group Chat' LIMIT 1").get(jid);
      if (chatRow?.name && !/^\d+$/.test(chatRow.name.trim())) return chatRow.name.trim();
    } catch (e) {}
    return 'Group Chat';
  }

  const isLid = jid.endsWith('@lid');
  const resolvedJid = resolveLidToPhone(jid);
  const phoneDigits = isLid ? (resolvedJid.endsWith('@s.whatsapp.net') ? normalizePhone(resolvedJid) : null) : normalizePhone(jid);

  // 2. Check contacts table (prefer real letter names over numeric/formatted phone strings)
  const contact = lookupContact(jid);
  if (contact) {
    if (hasRealLetters(contact.name)) return contact.name.trim();
    if (hasRealLetters(contact.notify)) return formatUnsavedPushName(contact.notify);
  }

  // 3. If rawName is a valid person/business name with letters (unsaved push name)
  if (rawName && rawName !== jid && !rawName.includes('@') && hasRealLetters(rawName)) {
    return formatUnsavedPushName(rawName);
  }

  if (contact) {
    if (contact.name && contact.name.trim() && !/^\d{14,}$/.test(contact.name.trim())) return contact.name.trim();
    if (contact.notify && contact.notify.trim() && !/^\d{14,}$/.test(contact.notify.trim())) return formatUnsavedPushName(contact.notify);
  }

  // 4. If we have a real phone number, format it nicely (+91 79037 69673)
  if (phoneDigits && phoneDigits.length >= 10 && phoneDigits.length <= 15) {
    return formatPhoneNumber(phoneDigits);
  }

  // 5. Never render an unresolved LID or raw numeric ID as a phone number
  if (isLid) return 'WhatsApp User';

  const trimmedFallback = (rawName || '').trim();
  if (trimmedFallback && !/^\d+$/.test(trimmedFallback) && !trimmedFallback.includes('@')) {
    return formatUnsavedPushName(trimmedFallback);
  }
  return 'WhatsApp User';
}

// Placeholder names must never overwrite a real subject/contact name on sync
function nonGenericName(name) {
  if (!name) return null;
  const n = String(name).trim();
  return (n === 'Group Chat' || n === 'WhatsApp User' || n === 'Group Member') ? null : n;
}

// Startup migration: resolve any existing ugly numeric or LID chat names
try {
  const existingChats = db.prepare('SELECT jid, name FROM chats').all();
  for (const c of existingChats) {
    const resolved = getDisplayName(c.jid, c.name);
    if (resolved && resolved !== c.name) {
      db.prepare('UPDATE chats SET name = ? WHERE jid = ?').run(resolved, c.jid);
    }
  }
  // Clean up any historical group messages where sender was mistakenly set to the group ID
  db.prepare(`
    UPDATE messages
    SET sender = 'Group Member'
    WHERE chat_jid LIKE '%@g.us'
      AND (sender LIKE '%@g.us' OR sender GLOB '[0-9]*-[0-9]*' OR sender = REPLACE(chat_jid, '@g.us', ''))
  `).run();

  // Sync latest message text and timestamp from messages table
  const latestMsgs = db.prepare(`
    SELECT chat_jid, text, timestamp 
    FROM (
      SELECT chat_jid, text, timestamp, 
             ROW_NUMBER() OVER (PARTITION BY chat_jid ORDER BY timestamp DESC) as rn 
      FROM messages
    ) 
    WHERE rn = 1
  `).all();

  db.exec('BEGIN TRANSACTION;');
  for (const r of latestMsgs) {
    db.prepare(`
      UPDATE chats 
      SET last_message = CASE WHEN length(trim(?)) > 0 THEN ? ELSE last_message END, 
          last_message_time = MAX(last_message_time, ?) 
      WHERE jid = ?
    `).run(r.text, r.text, r.timestamp, r.chat_jid);
  }
  // Reset last_message_time for empty chats with 0 messages so they don't jump to the top
  db.prepare(`
    UPDATE chats 
    SET last_message_time = 0 
    WHERE jid NOT IN (SELECT DISTINCT chat_jid FROM messages)
  `).run();
  db.exec('COMMIT;');

  // Fix chat names: for 1-on-1 chats showing only phone numbers, pull the best known sender name from messages
  try {
    const phoneLikeChats = db.prepare(`SELECT jid, name FROM chats WHERE jid NOT LIKE '%@g.us' AND jid != 'status@broadcast'`).all();
    for (const c of phoneLikeChats) {
      const currentName = (c.name || '').trim();
      // Skip if name already looks like a real name (contains letters, not just digits/spaces/+)
      if (currentName && /[a-zA-Z\u0900-\u097F]/.test(currentName)) continue;
      // Pull best name from messages sender field (most recent non-me message)
      const bestMsg = db.prepare(`SELECT sender FROM messages WHERE chat_jid = ? AND from_me = 0 AND sender IS NOT NULL AND sender != '' AND sender != 'Group Member' ORDER BY timestamp DESC LIMIT 1`).get(c.jid);
      if (bestMsg && bestMsg.sender && /[a-zA-Z\u0900-\u097F]/.test(bestMsg.sender)) {
        db.prepare('UPDATE chats SET name = ? WHERE jid = ?').run(bestMsg.sender.trim(), c.jid);
      }
    }
  } catch (e) { console.error('[DB] name migration error:', e); }
} catch (e) {
  try { db.exec('ROLLBACK;'); } catch (err) {}
}

function propagateContactName(jid, name, isSaved = false) {
  if (!jid || !name || !String(name).trim()) return;
  const resolvedName = isSaved ? String(name).trim() : formatUnsavedPushName(name);
  if (!resolvedName) return;
  const { candidates } = contactCandidates(jid);
  if (candidates.length === 0) return;
  const placeholders = candidates.map(() => '?').join(',');
  const replaceUnsavedClause = isSaved ? " OR name LIKE '~%'" : '';
  try {
    db.prepare(`
      UPDATE chats SET name = ?, updated_at = ?
      WHERE jid IN (${placeholders})
        AND (name IS NULL OR trim(name) = '' OR name GLOB '[0-9]*' OR name GLOB '+*' OR name LIKE '%@%' OR name = 'WhatsApp User'${replaceUnsavedClause})
    `).run(resolvedName, Date.now(), ...candidates);
  } catch (e) {
    console.error('[DB] propagateContactName error:', e);
  }
}

// Message content can be nested one or more wrappers deep (device-sent echoes from
// the phone, disappearing messages, view-once, docs with captions). Media and text
// live on the innermost content, so unwrap before extracting.
const MESSAGE_WRAPPER_KEYS = [
  'deviceSentMessage',
  'ephemeralMessage',
  'viewOnceMessage',
  'viewOnceMessageV2',
  'viewOnceMessageV2Extension',
  'documentWithCaptionMessage',
  'editedMessage',
  'groupStatusMessage',
  'groupStatusMessageV2',
  'associatedChildMessage',
  'lottieStickerMessage'
];

function unwrapMessageContent(message) {
  let content = message;
  for (let depth = 0; depth < 8 && content; depth++) {
    const key = MESSAGE_WRAPPER_KEYS.find(k => content[k] && content[k].message);
    if (key) {
      content = content[key].message;
      continue;
    }
    if (content.protocolMessage?.editedMessage) {
      content = content.protocolMessage.editedMessage;
      continue;
    }
    break;
  }
  return content || message || {};
}

// Detect WhatsApp MESSAGE_EDIT protocol messages before unwrapping into the edited body,
// returning the original target message ID and the replacement content.
function extractEditedMessageInfo(message) {
  let content = message;
  for (let depth = 0; depth < 8 && content; depth++) {
    if (content.protocolMessage) {
      const pm = content.protocolMessage;
      if (pm.editedMessage && pm.key?.id) {
        return {
          targetMessageId: pm.key.id,
          editedContent: pm.editedMessage,
          editedAt: pm.timestampMs ? Number(pm.timestampMs) : null
        };
      }
      return null;
    }
    const key = MESSAGE_WRAPPER_KEYS.find(k => content[k] && content[k].message);
    if (key) {
      content = content[key].message;
      continue;
    }
    break;
  }
  return null;
}

function defaultFilenameFromMime(mimetype, fallbackBase, fallbackExt) {
  const mime = String(mimetype || '').toLowerCase();
  const map = {
    pdf: 'pdf',
    'vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
    msword: 'doc',
    'vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
    'vnd.ms-excel': 'xls',
    'vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
    'vnd.ms-powerpoint': 'ppt',
    csv: 'csv',
    plain: 'txt',
    zip: 'zip',
    png: 'png',
    jpeg: 'jpg',
    jpg: 'jpg',
    webp: 'webp',
    mp4: 'mp4',
    ogg: 'ogg',
    mpeg: 'mp3'
  };
  for (const [needle, ext] of Object.entries(map)) {
    if (mime.includes(needle)) return `${fallbackBase}.${ext}`;
  }
  return `${fallbackBase}.${fallbackExt}`;
}

function extractMessageMedia(message) {
  const content = unwrapMessageContent(message);
  const doc = content.documentMessage || content.documentWithCaptionMessage?.message?.documentMessage;
  const img = content.imageMessage;
  const vid = content.videoMessage || content.ptvMessage;
  const aud = content.audioMessage;
  const stk = content.stickerMessage || content.lottieStickerMessage?.message?.stickerMessage;

  let media_type = null;
  let media_filename = null;
  let media_mimetype = null;
  let media_size = 0;

  if (doc) {
    media_type = 'document';
    media_mimetype = doc.mimetype || 'application/pdf';
    media_filename = doc.fileName || doc.title || defaultFilenameFromMime(media_mimetype, 'Document', 'pdf');
    media_size = doc.fileLength ? Number(doc.fileLength) : 0;
  } else if (img) {
    media_type = 'image';
    media_mimetype = img.mimetype || 'image/jpeg';
    media_filename = defaultFilenameFromMime(media_mimetype, 'Photo', 'jpg');
    media_size = img.fileLength ? Number(img.fileLength) : 0;
  } else if (vid) {
    media_type = 'video';
    media_mimetype = vid.mimetype || 'video/mp4';
    media_filename = vid.gifPlayback ? 'GIF.mp4' : 'Video.mp4';
    media_size = vid.fileLength ? Number(vid.fileLength) : 0;
  } else if (aud) {
    media_type = 'audio';
    media_mimetype = aud.mimetype || 'audio/ogg';
    media_filename = aud.ptt ? 'Voice Note.ogg' : defaultFilenameFromMime(media_mimetype, 'Audio', 'ogg');
    media_size = aud.seconds || 0;
  } else if (stk) {
    media_type = 'sticker';
    media_filename = 'Sticker.webp';
    media_mimetype = stk.mimetype || 'image/webp';
    media_size = stk.fileLength ? Number(stk.fileLength) : 0;
  }

  const poll = content.pollCreationMessage || content.pollCreationMessageV2 || content.pollCreationMessageV3;
  const loc = content.locationMessage || content.liveLocationMessage;
  const fallbackText =
    content.contactMessage ? `Contact: ${content.contactMessage.displayName || 'Shared Contact'}` :
    content.contactsArrayMessage ? `Contacts (${content.contactsArrayMessage.contacts?.length || 0})` :
    loc ? `Location${loc.name ? `: ${loc.name}` : ''}` :
    poll ? `Poll: ${poll.name || 'Poll'}` :
    content.eventMessage ? `Event: ${content.eventMessage.name || 'Event'}` :
    content.interactiveMessage?.body?.text ||
    '';

  const text = content.conversation ||
               content.extendedTextMessage?.text ||
               doc?.caption ||
               img?.caption ||
               vid?.caption ||
               fallbackText ||
               '';

  const contextInfo =
    content.extendedTextMessage?.contextInfo ||
    doc?.contextInfo ||
    img?.contextInfo ||
    vid?.contextInfo ||
    aud?.contextInfo ||
    stk?.contextInfo ||
    content.contextInfo ||
    null;

  const quoted_stanza_id = contextInfo?.stanzaId || null;
  const mentioned_jids = Array.isArray(contextInfo?.mentionedJid) ? contextInfo.mentionedJid : [];

  return { content, doc, img, vid, aud, stk, media_type, media_filename, media_mimetype, media_size, text, quoted_stanza_id, mentioned_jids };
}

// Reactions, edits, receipts and bare key bundles carry no user-visible body;
// storing them produced empty bubbles that the UI rendered as fake attachments.
function isContentlessMessage(content) {
  if (!content) return true;
  const keys = Object.keys(content).filter(k => k !== 'messageContextInfo' && k !== 'senderKeyDistributionMessage');
  if (keys.length === 0) return true;
  return keys.every(k => [
    'reactionMessage',
    'encReactionMessage',
    'protocolMessage',
    'pollUpdateMessage',
    'keepInChatMessage',
    'pinInChatMessage',
    'albumMessage',
    'bcallMessage',
    'callLogMesssage',
    'secretEncryptedMessage'
  ].includes(k));
}

function mapWaStatus(waStatus, fromMe) {
  if (!fromMe) return 'received';
  if (waStatus === 'read' || waStatus === 'played' || waStatus === 4 || waStatus === 5) return 'read';
  if (waStatus === 'delivered' || waStatus === 3) return 'delivered';
  if (waStatus === 'error' || waStatus === 0) return 'error';
  return 'sent';
}

module.exports = {
  get db() { return db; },
  TENANT_RETENTION_MS,
  mapWaStatus,
  activateTenant,
  deactivateTenant,
  purgeExpiredTenants,
  getActiveAccount: () => activeAccount,
  getTenantMediaDir: () => (activeTenantDir ? path.join(activeTenantDir, 'media') : null),
  getTenantAvatarDir: () => (activeTenantDir ? path.join(activeTenantDir, 'avatars') : null),
  extractMessageMedia,
  extractEditedMessageInfo,
  isContentlessMessage,
  syncLidMappings,
  resolveLidToPhone,
  formatPhoneNumber,
  getDisplayName,
  resolveMention,
  getOwnerInfo,
  messageMentionsOwner,
  messageMentionsTargets,
  messageMentionsGroupAdmin,
  saveGroupAdmins: (groupJid, participants) => {
    if (!db || !groupJid || !Array.isArray(participants)) return;
    try {
      const normGroup = normalizeJid(groupJid);
      const now = Date.now();
      const admins = participants.filter(p => p && p.id && (p.admin === 'admin' || p.admin === 'superadmin'));
      db.exec('BEGIN TRANSACTION;');
      db.prepare('DELETE FROM group_admins WHERE group_jid = ?').run(normGroup);
      const stmt = db.prepare(`
        INSERT OR REPLACE INTO group_admins (group_jid, participant_jid, phone, lid, role, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `);
      for (const p of admins) {
        const pJid = normalizeJid(p.id);
        let phone = normalizePhone(p.phoneNumber) || (pJid.endsWith('@s.whatsapp.net') ? normalizePhone(pJid) : null);
        const lid = normalizeLid(p.lid) || (pJid.endsWith('@lid') ? normalizeLid(pJid) : null);
        if (!phone && lid) {
          const resolved = resolveLidToPhone(`${lid}@lid`);
          if (resolved && resolved.endsWith('@s.whatsapp.net')) {
            phone = normalizePhone(resolved);
          }
        }
        stmt.run(normGroup, pJid, phone || null, lid || null, p.admin || 'admin', now);
      }
      db.exec('COMMIT;');
    } catch (e) {
      try { db.exec('ROLLBACK;'); } catch (err) {}
      console.error('[DB] saveGroupAdmins error:', e);
    }
  },
  getGroupAdmins: (groupJid) => {
    if (!db || !groupJid) return [];
    try {
      return db.prepare('SELECT group_jid, participant_jid, phone, lid, role FROM group_admins WHERE group_jid = ?').all(normalizeJid(groupJid));
    } catch (e) {
      return [];
    }
  },
  getAllGroupAdminsMap: () => {
    if (!db) return {};
    try {
      const rows = db.prepare('SELECT group_jid, participant_jid, phone, lid, role FROM group_admins').all();
      const { fastDisplayName } = createFastResolver();
      const map = {};
      for (const r of rows) {
        if (!map[r.group_jid]) map[r.group_jid] = [];
        const resolvedName = fastDisplayName(r.participant_jid, null);
        map[r.group_jid].push({
          participant_jid: r.participant_jid,
          phone: r.phone || null,
          lid: r.lid || null,
          role: r.role || 'admin',
          name: (resolvedName && resolvedName !== 'WhatsApp User' && !resolvedName.startsWith('+'))
            ? resolvedName.replace(/^~\s*/, '')
            : null
        });
      }
      return map;
    } catch (e) {
      return {};
    }
  },
  getSetting: (key, defaultValue = null) => {
    try {
      const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
      return row ? row.value : defaultValue;
    } catch (e) {
      return defaultValue;
    }
  },
  setSetting: (key, value) => {
    try {
      db.prepare(`
        INSERT INTO settings (key, value)
        VALUES (?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `).run(key, String(value));
    } catch (e) {
      console.error('[DB] setSetting error:', e);
    }
  },
  getChatScope: () => {
    try {
      const row = db.prepare('SELECT value FROM settings WHERE key = ?').get('chat_scope');
      const v = row?.value;
      return (v === 'groups' || v === 'direct' || v === 'all') ? v : 'all';
    } catch (e) {
      return 'all';
    }
  },
  isChatScopeConfigured: () => {
    try {
      const row = db.prepare('SELECT value FROM settings WHERE key = ?').get('chat_scope');
      return Boolean(row && (row.value === 'groups' || row.value === 'direct' || row.value === 'all'));
    } catch (e) {
      return false;
    }
  },
  setChatScope: (scope) => {
    const normalized = (scope === 'groups' || scope === 'direct' || scope === 'all') ? scope : 'all';
    db.prepare(`
      INSERT INTO settings (key, value)
      VALUES ('chat_scope', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(normalized);
    return normalized;
  },
  clearChatScope: () => {
    try {
      db.prepare("DELETE FROM settings WHERE key = 'chat_scope'").run();
    } catch (e) {}
  },
  clearAccountData: () => {
    deactivateTenant({ deleteData: true });
  },
  isJidAllowedByScope: (jid, scope) => {
    if (!jid) return false;
    const activeScope = scope || module.exports.getChatScope();
    if (activeScope === 'groups') return jid.endsWith('@g.us');
    if (activeScope === 'direct') return !jid.endsWith('@g.us') && jid !== 'status@broadcast' && !jid.endsWith('@broadcast');
    return true;
  },
  updateGroupName: (jid, name) => {
    try {
      if (!jid || !name) return;
      const existing = db.prepare('SELECT jid FROM chats WHERE jid = ?').get(jid);
      if (existing) {
        db.prepare('UPDATE chats SET name = ? WHERE jid = ?').run(name.trim(), jid);
      } else {
        db.prepare(`
          INSERT INTO chats (jid, name, unread_count, last_message, last_message_time, updated_at)
          VALUES (?, ?, 0, '', ?, ?)
        `).run(jid, name.trim(), Date.now(), Date.now());
      }
    } catch (e) {
      console.error('[DB] updateGroupName error:', e);
    }
  },
  getChats: () => {
    if (!db) return [];
    const scope = module.exports.getChatScope();
    let whereClause = '';
    if (scope === 'groups') {
      whereClause = "WHERE c.jid LIKE '%@g.us'";
    } else if (scope === 'direct') {
      whereClause = "WHERE c.jid NOT LIKE '%@g.us' AND c.jid != 'status@broadcast'";
    }
    const rows = db.prepare(`
      SELECT c.*, COALESCE(mc.cnt, 0) as msg_count,
             MAX(COALESCE(mc.max_ts, 0), COALESCE(c.last_message_time, 0)) as effective_last_time,
             lm.from_me as last_from_me,
             lm.status as last_status
      FROM chats c
      LEFT JOIN (
        SELECT chat_jid, COUNT(*) as cnt, MAX(timestamp) as max_ts
        FROM messages
        GROUP BY chat_jid
      ) mc ON mc.chat_jid = c.jid
      LEFT JOIN (
        SELECT chat_jid, from_me, status
        FROM (
          SELECT chat_jid, from_me, status,
                 ROW_NUMBER() OVER (PARTITION BY chat_jid ORDER BY timestamp DESC, rowid DESC) as rn
          FROM messages
        )
        WHERE rn = 1
      ) lm ON lm.chat_jid = c.jid
      ${whereClause}
      ORDER BY 
        CASE WHEN COALESCE(mc.cnt, 0) > 0 THEN 1 ELSE 0 END DESC,
        effective_last_time DESC
    `).all();
    const { fastResolveLid, fastDisplayName, fastResolveMention, fastMentionPhone } = createFastResolver();
    return rows.map(c => {
      const resolved = fastResolveLid(c.jid);
      let displayJid = c.jid;
      if (c.jid.endsWith('@g.us')) {
        displayJid = 'Group · WhatsApp';
      } else if (c.jid.endsWith('@newsletter')) {
        displayJid = 'Channel · WhatsApp';
      } else if (c.jid === '0@s.whatsapp.net' || c.jid === '0@c.us') {
        displayJid = 'Official · WhatsApp';
      } else if (c.jid === 'status@broadcast' || c.jid.endsWith('@broadcast')) {
        displayJid = 'Broadcast · WhatsApp';
      } else if (resolved.endsWith('@lid')) {
        displayJid = 'WhatsApp User';
      } else if (resolved.includes('@')) {
        displayJid = formatPhoneNumber(resolved.split('@')[0]);
      }
      return {
        ...c,
        last_message_time: c.effective_last_time || c.last_message_time || 0,
        last_message_from_me: Boolean(c.last_from_me),
        last_message_status: c.last_status || null,
        is_group: c.jid.endsWith('@g.us'),
        name: fastDisplayName(c.jid, c.name),
        last_message: resolveMentionText(c.last_message, fastResolveMention, fastMentionPhone),
        display_jid: displayJid
      };
    });
  },
  setAvatarVersion: (jid, version) => {
    try {
      db.prepare('UPDATE chats SET avatar_ver = ? WHERE jid = ?').run(version || Date.now(), normalizeJid(jid));
    } catch (e) {}
  },
  getMessages: (chatJid, limit = 100, before = null) => {
    if (!db || !chatJid) return [];
    const altJid = resolveLidToPhone(chatJid);
    let lidJid = null;
    try {
      const contact = db.prepare('SELECT lid, phone FROM contacts WHERE jid = ? OR jid = ? OR phone = ? OR lid = ?').get(chatJid, altJid, chatJid.split('@')[0], chatJid.split('@')[0]);
      if (contact?.lid) lidJid = `${contact.lid}@lid`;
    } catch (e) {}

    let sql = `
      SELECT * FROM (
        SELECT * FROM messages 
        WHERE (chat_jid = ? 
           OR chat_jid = ? 
           OR (chat_jid = ? AND ? IS NOT NULL))
          AND (COALESCE(text, '') != ''
            OR media_type IS NOT NULL
            OR media_filename IS NOT NULL
            OR raw_message IS NOT NULL
            OR COALESCE(media_size, 0) > 0)
    `;
    const params = [chatJid, altJid, lidJid, lidJid];
    if (before && !isNaN(before)) {
      sql += ` AND timestamp < ?`;
      params.push(Number(before));
    }
    sql += `
        ORDER BY timestamp DESC
        LIMIT ?
      ) ORDER BY timestamp ASC
    `;
    params.push(limit || 100);

    const rows = db.prepare(sql).all(...params);
    const { fastDisplayName, fastResolveMention, fastMentionPhone, fastResolveMentionTarget } = createFastResolver();

    return rows.map(m => {
      const mentions = [];
      const mentionTargets = {};
      const text = resolveMentionText(m.text, fastResolveMention, fastMentionPhone, mentions, fastResolveMentionTarget, mentionTargets);
      const previous_text = m.previous_text
        ? resolveMentionText(m.previous_text, fastResolveMention, fastMentionPhone)
        : m.previous_text;

      let sender = m.sender;
      if (!m.from_me) {
        if (m.participant) {
          sender = fastDisplayName(m.participant, m.sender !== 'Group Member' ? m.sender : null);
        } else if (m.chat_jid && !m.chat_jid.endsWith('@g.us')) {
          sender = fastDisplayName(m.chat_jid, m.sender !== 'Group Member' ? m.sender : null);
        } else if (sender && sender !== 'Group Member' && sender.includes('@')) {
          sender = fastDisplayName(sender, null);
        }
      }

      return {
        ...m,
        sender,
        text,
        previous_text,
        mentions: mentions.length ? mentions : undefined,
        mention_targets: Object.keys(mentionTargets).length ? mentionTargets : undefined
      };
    });
  },
  saveContact: ({ jid, name, notify, phone, lid }) => {
    try {
      jid = normalizeJid(jid);
      if (!jid) return;

      const nameVal = name && String(name).trim() ? String(name).trim() : null;
      const notifyVal = notify && String(notify).trim() ? String(notify).trim() : null;
      const phoneVal = normalizePhone(phone) || (jid.endsWith('@s.whatsapp.net') ? normalizePhone(jid) : null);
      const lidVal = normalizeLid(lid) || (jid.endsWith('@lid') ? normalizeLid(jid) : null);

      if (lidVal && phoneVal) {
        lidToPhoneCache.set(lidVal, phoneVal);
      }

      // Never null-out fields on partial updates (pushName/picture notifications only carry some columns)
      db.prepare(`
        INSERT INTO contacts (jid, name, notify, phone, lid)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(jid) DO UPDATE SET
          name = COALESCE(excluded.name, contacts.name),
          notify = COALESCE(excluded.notify, contacts.notify),
          phone = COALESCE(excluded.phone, contacts.phone),
          lid = COALESCE(excluded.lid, contacts.lid)
      `).run(jid, nameVal, notifyVal, phoneVal, lidVal);

      if (phoneVal && lidVal) {
        db.prepare('UPDATE contacts SET lid = COALESCE(lid, ?) WHERE phone = ? OR jid = ?').run(lidVal, phoneVal, `${phoneVal}@s.whatsapp.net`);
        db.prepare('UPDATE contacts SET phone = COALESCE(phone, ?) WHERE lid = ? OR jid = ?').run(phoneVal, lidVal, `${lidVal}@lid`);
      }

      if (nameVal) {
        propagateContactName(jid, nameVal, true);
      } else if (notifyVal) {
        propagateContactName(jid, notifyVal, false);
      }
    } catch (e) {
      console.error('[DB] saveContact error:', e);
    }
  },
  saveContactsBatch: (contactsList) => {
    if (!contactsList || contactsList.length === 0) return;
    try {
      db.exec('BEGIN TRANSACTION;');
      const stmt = db.prepare(`
        INSERT INTO contacts (jid, name, notify, phone, lid)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(jid) DO UPDATE SET
          name = COALESCE(excluded.name, contacts.name),
          notify = COALESCE(excluded.notify, contacts.notify),
          phone = COALESCE(excluded.phone, contacts.phone),
          lid = COALESCE(excluded.lid, contacts.lid)
      `);
      const linkLidStmt = db.prepare('UPDATE contacts SET lid = COALESCE(lid, ?) WHERE phone = ? OR jid = ?');
      const linkPhoneStmt = db.prepare('UPDATE contacts SET phone = COALESCE(phone, ?) WHERE lid = ? OR jid = ?');
      for (const c of contactsList) {
        const jid = normalizeJid(c.jid);
        if (!jid) continue;
        const nameVal = c.name && String(c.name).trim() ? String(c.name).trim() : null;
        const notifyVal = c.notify && String(c.notify).trim() ? String(c.notify).trim() : null;
        const phoneVal = normalizePhone(c.phone) || (jid.endsWith('@s.whatsapp.net') ? normalizePhone(jid) : null);
        const lidVal = normalizeLid(c.lid) || (jid.endsWith('@lid') ? normalizeLid(jid) : null);
        if (lidVal && phoneVal) {
          lidToPhoneCache.set(lidVal, phoneVal);
        }
        stmt.run(jid, nameVal, notifyVal, phoneVal, lidVal);
        if (phoneVal && lidVal) {
          linkLidStmt.run(lidVal, phoneVal, `${phoneVal}@s.whatsapp.net`);
          linkPhoneStmt.run(phoneVal, lidVal, `${lidVal}@lid`);
        }
      }
      db.exec('COMMIT;');

      for (const c of contactsList) {
        const savedName = c.name && String(c.name).trim() ? String(c.name).trim() : null;
        const notifyName = c.notify && String(c.notify).trim() ? String(c.notify).trim() : null;
        if (savedName) {
          propagateContactName(c.jid, savedName, true);
        } else if (notifyName) {
          propagateContactName(c.jid, notifyName, false);
        }
      }
    } catch (e) {
      try { db.exec('ROLLBACK;'); } catch (err) {}
      console.error('[DB] saveContactsBatch error:', e);
    }
  },
  saveChat: ({ jid, name, unread_count, last_message, last_message_time }) => {
    try {
      if (!module.exports.isJidAllowedByScope(jid)) return;
      const displayName = getDisplayName(jid, name);
      const existing = db.prepare('SELECT * FROM chats WHERE jid = ?').get(jid);
      if (existing) {
        db.prepare(`
          UPDATE chats
          SET name = COALESCE(?, name),
              unread_count = COALESCE(?, unread_count),
              last_message = CASE WHEN ? != '' THEN ? ELSE last_message END,
              last_message_time = MAX(last_message_time, ?),
              updated_at = ?
          WHERE jid = ?
        `).run(nonGenericName(displayName), unread_count, last_message, last_message, last_message_time, Date.now(), jid);
      } else {
        db.prepare(`
          INSERT OR REPLACE INTO chats (jid, name, unread_count, last_message, last_message_time, updated_at)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(jid, displayName, unread_count || 0, last_message || '', last_message_time || Date.now(), Date.now());
      }
    } catch (e) {
      console.error('[DB] saveChat error:', e);
    }
  },
  saveChatsBatch: (chats) => {
    if (!chats || chats.length === 0) return;
    try {
      const scope = module.exports.getChatScope();
      db.exec('BEGIN TRANSACTION;');
      for (const c of chats) {
        if (!c.id) continue;
        if (!module.exports.isJidAllowedByScope(c.id, scope)) continue;
        const displayName = getDisplayName(c.id, c.name || c.verifiedName);
        const existing = db.prepare('SELECT jid, last_message_time FROM chats WHERE jid = ?').get(c.id);
        const time = c.conversationTimestamp ? Number(c.conversationTimestamp) * 1000 : (existing ? existing.last_message_time : 0);
        if (existing) {
          db.prepare(`
            UPDATE chats
            SET name = COALESCE(?, name),
                unread_count = COALESCE(?, unread_count),
                last_message_time = MAX(last_message_time, ?),
                updated_at = ?
            WHERE jid = ?
          `).run(nonGenericName(displayName), c.unreadCount || 0, time, Date.now(), c.id);
        } else {
          db.prepare(`
            INSERT OR REPLACE INTO chats (jid, name, unread_count, last_message, last_message_time, updated_at)
            VALUES (?, ?, ?, ?, ?, ?)
          `).run(c.id, displayName, c.unreadCount || 0, '', time, Date.now());
        }
      }
      db.exec('COMMIT;');
    } catch (e) {
      try { db.exec('ROLLBACK;'); } catch (err) {}
      console.error('[DB] saveChatsBatch error:', e);
    }
  },
  saveMessage: ({ id, chat_jid, sender, text, timestamp, from_me, status, participant, media_type, media_filename, media_mimetype, media_size, media_path, raw_message, quoted_stanza_id, is_edited, edited_at, previous_text }) => {
    try {
      if (!module.exports.isJidAllowedByScope(chat_jid)) return;
      // 1. Ensure chat exists first so foreign key is always satisfied
      const chat = db.prepare('SELECT * FROM chats WHERE jid = ?').get(chat_jid);
      const previewText = text || (media_filename ? `📎 ${media_filename}` : '📎 Attachment');
      if (chat) {
        db.prepare(`
          UPDATE chats 
          SET last_message = ?, last_message_time = ?, updated_at = ?, unread_count = unread_count + ?
          WHERE jid = ?
        `).run(previewText, timestamp, timestamp, from_me ? 0 : 1, chat_jid);
      } else {
        const resolvedChatName = getDisplayName(chat_jid, from_me ? null : sender);
        db.prepare(`
          INSERT OR REPLACE INTO chats (jid, name, unread_count, last_message, last_message_time, updated_at)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(chat_jid, resolvedChatName, from_me ? 0 : 1, previewText, timestamp, timestamp);
      }

      // 2. Now insert or update message (preserving edit metadata on conflict)
      const insert = db.prepare(`
        INSERT INTO messages (id, chat_jid, sender, text, timestamp, from_me, status, participant, media_type, media_filename, media_mimetype, media_size, media_path, raw_message, quoted_stanza_id, is_edited, edited_at, previous_text)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          text = CASE WHEN messages.is_edited = 1 AND excluded.is_edited = 0 THEN messages.text ELSE excluded.text END,
          status = excluded.status,
          participant = COALESCE(excluded.participant, messages.participant),
          media_type = COALESCE(excluded.media_type, messages.media_type),
          media_filename = COALESCE(excluded.media_filename, messages.media_filename),
          media_mimetype = COALESCE(excluded.media_mimetype, messages.media_mimetype),
          media_size = CASE WHEN excluded.media_size > 0 THEN excluded.media_size ELSE messages.media_size END,
          media_path = COALESCE(excluded.media_path, messages.media_path),
          raw_message = COALESCE(excluded.raw_message, messages.raw_message),
          quoted_stanza_id = COALESCE(excluded.quoted_stanza_id, messages.quoted_stanza_id),
          is_edited = MAX(COALESCE(messages.is_edited, 0), COALESCE(excluded.is_edited, 0)),
          edited_at = COALESCE(excluded.edited_at, messages.edited_at),
          previous_text = COALESCE(messages.previous_text, excluded.previous_text)
      `);
      insert.run(
        id,
        chat_jid,
        sender,
        text || '',
        timestamp,
        from_me ? 1 : 0,
        status || 'received',
        participant || null,
        media_type || null,
        media_filename || null,
        media_mimetype || null,
        media_size || 0,
        media_path || null,
        raw_message ? (typeof raw_message === 'string' ? raw_message : JSON.stringify(raw_message)) : null,
        quoted_stanza_id || null,
        is_edited ? 1 : 0,
        edited_at || null,
        previous_text !== undefined ? previous_text : null
      );
    } catch (err) {
      console.error('[DB] saveMessage error:', err);
    }
  },
  applyMessageEdit: ({ chatJid, targetMessageId, editedText, editedAt, media_type, media_filename, media_mimetype, media_size }) => {
    if (!db || !targetMessageId) return { existedInMessages: false, messageUpdated: false, updatedAlerts: [] };
    const editTs = editedAt || Date.now();
    const newText = editedText || '';
    let existedInMessages = false;
    let messageUpdated = false;
    const updatedAlerts = [];

    try {
      const existingMsg = db.prepare('SELECT id, chat_jid, text, media_type, media_filename, is_edited, edited_at, previous_text FROM messages WHERE id = ?').get(targetMessageId);
      if (existingMsg) {
        existedInMessages = true;
        const currentText = existingMsg.text || '';
        const textChanged = currentText !== newText;
        if (textChanged || !existingMsg.is_edited) {
          const prevText = textChanged
            ? (existingMsg.previous_text !== null && existingMsg.previous_text !== undefined ? existingMsg.previous_text : currentText)
            : existingMsg.previous_text;
          db.prepare(`
            UPDATE messages
            SET text = ?,
                is_edited = 1,
                edited_at = ?,
                previous_text = ?,
                media_type = COALESCE(?, media_type),
                media_filename = COALESCE(?, media_filename),
                media_mimetype = COALESCE(?, media_mimetype),
                media_size = CASE WHEN ? IS NOT NULL AND ? > 0 THEN ? ELSE media_size END
            WHERE id = ?
          `).run(
            newText,
            editTs,
            prevText ?? null,
            media_type || null,
            media_filename || null,
            media_mimetype || null,
            media_size || null,
            media_size || 0,
            media_size || 0,
            targetMessageId
          );
          messageUpdated = true;

          const effectiveChatJid = existingMsg.chat_jid || chatJid;
          if (effectiveChatJid) {
            const latest = db.prepare('SELECT id FROM messages WHERE chat_jid = ? ORDER BY timestamp DESC LIMIT 1').get(effectiveChatJid);
            if (latest && latest.id === targetMessageId) {
              const previewText = newText || (media_filename ? `📎 ${media_filename}` : (existingMsg.media_filename ? `📎 ${existingMsg.media_filename}` : ''));
              if (previewText) {
                db.prepare('UPDATE chats SET last_message = ? WHERE jid = ?').run(previewText, effectiveChatJid);
              }
            }
          }
        }
      }

      const alertRows = db.prepare('SELECT * FROM alerts WHERE message_id = ?').all(targetMessageId);
      for (const alert of alertRows) {
        const currentAlertText = alert.message_text || '';
        const textChanged = currentAlertText !== newText;
        if (textChanged || !alert.is_edited) {
          const prevAlertText = textChanged
            ? (alert.previous_message_text !== null && alert.previous_message_text !== undefined ? alert.previous_message_text : currentAlertText)
            : alert.previous_message_text;
          db.prepare(`
            UPDATE alerts
            SET message_text = ?,
                is_edited = 1,
                edited_at = ?,
                previous_message_text = ?
            WHERE id = ?
          `).run(newText, editTs, prevAlertText ?? null, alert.id);
          const updatedRow = db.prepare('SELECT * FROM alerts WHERE id = ?').get(alert.id);
          if (updatedRow) updatedAlerts.push(updatedRow);

          if (textChanged) {
            module.exports.addAuditLog({
              eventType: 'alert_edited',
              chatJid: alert.chat_jid,
              chatName: alert.chat_name || getDisplayName(alert.chat_jid, null),
              actor: alert.sender_name || alert.watched_person_name || 'Member',
              targetPerson: alert.watched_person_name || alert.sender_name,
              messageId: targetMessageId,
              summary: newText || '(Media / Attachment)',
              details: prevAlertText ? `Edited from "${prevAlertText}"` : 'Message edited',
              createdAt: editTs
            });
          }
        }
      }

      const replyAlertRows = db.prepare('SELECT * FROM alerts WHERE reply_msg_id = ?').all(targetMessageId);
      for (const alert of replyAlertRows) {
        const currentReplyText = alert.reply_text || '';
        const textChanged = currentReplyText !== newText;
        if (textChanged || !alert.reply_is_edited) {
          const prevReplyText = textChanged
            ? (alert.previous_reply_text !== null && alert.previous_reply_text !== undefined ? alert.previous_reply_text : currentReplyText)
            : alert.previous_reply_text;
          db.prepare(`
            UPDATE alerts
            SET reply_text = ?,
                reply_is_edited = 1,
                reply_edited_at = ?,
                previous_reply_text = ?
            WHERE id = ?
          `).run(newText, editTs, prevReplyText ?? null, alert.id);
          const updatedRow = db.prepare('SELECT * FROM alerts WHERE id = ?').get(alert.id);
          if (updatedRow) updatedAlerts.push(updatedRow);
        }
      }
    } catch (err) {
      console.error('[DB] applyMessageEdit error:', err);
    }

    return { existedInMessages, messageUpdated, updatedAlerts };
  },
  saveMessagesBatch: (messages) => {
    if (!messages || messages.length === 0) return;
    try {
      const scope = module.exports.getChatScope();
      db.exec('BEGIN TRANSACTION;');
      for (const msg of messages) {
        if (!msg.message) continue;
        const chatJid = msg.key.remoteJid;
        if (!chatJid) continue;
        if (!module.exports.isJidAllowedByScope(chatJid, scope)) continue;
        const fromMe = Boolean(msg.key.fromMe);
        const editInfo = extractEditedMessageInfo(msg.message);
        const id = (editInfo && editInfo.targetMessageId) ? editInfo.targetMessageId : msg.key.id;
        const isEditedMsg = Boolean(editInfo?.targetMessageId || msg.message?.editedMessage);
        const timestamp = (msg.messageTimestamp ? Number(msg.messageTimestamp) * 1000 : Date.now());
        const editedAt = isEditedMsg ? (editInfo?.editedAt || timestamp) : null;

        const sourceMessage = (editInfo && editInfo.editedContent) ? editInfo.editedContent : msg.message;
        const { content, doc, img, vid, aud, stk, media_type, media_filename, media_mimetype, media_size, text, quoted_stanza_id } = extractMessageMedia(sourceMessage);
        if (!text && !media_type) {
          if (isContentlessMessage(content)) {
            if (!editInfo) {
              db.prepare("DELETE FROM messages WHERE id = ? AND media_type IS NULL AND (text IS NULL OR text = '')").run(id);
            }
            continue;
          }
          console.log('[DB] Unhandled empty message keys:', id, Object.keys(msg.message || {}), Object.keys(content || {}));
        }

        if (editInfo && editInfo.targetMessageId) {
          const existingTarget = db.prepare('SELECT id, text, previous_text FROM messages WHERE id = ?').get(id);
          if (existingTarget) {
            const currentText = existingTarget.text || '';
            const nextText = text || '';
            const textChanged = currentText !== nextText;
            const prevText = textChanged
              ? (existingTarget.previous_text !== null && existingTarget.previous_text !== undefined ? existingTarget.previous_text : currentText)
              : existingTarget.previous_text;
            db.prepare(`
              UPDATE messages
              SET text = ?, is_edited = 1, edited_at = ?, previous_text = ?
              WHERE id = ?
            `).run(nextText, editedAt, prevText ?? null, id);
            continue;
          }
        }

        const previewText = text || (media_filename ? `📎 ${media_filename}` : '');
        const isGroup = chatJid.endsWith('@g.us');
        const participant = msg.key.participant || msg.participant || msg.key.participantAlt || msg.key.participantPn;
        let sender = 'Me';
        if (!fromMe) {
          if (msg.pushName) {
            sender = msg.pushName;
          } else if (isGroup && participant) {
            sender = getDisplayName(participant, null);
          } else {
            sender = getDisplayName(chatJid, null);
          }
        }

        // 1. Ensure chat exists and update name if we have a better one
        const chat = db.prepare('SELECT jid, name FROM chats WHERE jid = ?').get(chatJid);
        if (chat) {
          // Update chat name if current name looks like a raw phone number and we have a pushName
          const currentName = chat.name || '';
          const looksLikePhone = /^\+?[\d\s\-().]+$/.test(currentName.trim());
          const betterName = !fromMe && msg.pushName && msg.pushName.trim() && !isGroup
            ? msg.pushName.trim()
            : null;
          if (previewText || (betterName && looksLikePhone)) {
            db.prepare(`
              UPDATE chats
              SET last_message = CASE WHEN ? != '' THEN ? ELSE last_message END,
                  last_message_time = MAX(last_message_time, ?),
                  name = CASE WHEN ? IS NOT NULL THEN ? ELSE name END,
                  updated_at = ?
              WHERE jid = ?
            `).run(previewText, previewText, timestamp, betterName, betterName, timestamp, chatJid);
          }
        } else {
          const chatName = getDisplayName(chatJid, fromMe ? null : msg.pushName);
          db.prepare(`
            INSERT OR REPLACE INTO chats (jid, name, unread_count, last_message, last_message_time, updated_at)
            VALUES (?, ?, ?, ?, ?, ?)
          `).run(chatJid, chatName, 0, previewText, timestamp, timestamp);
        }

        // 2. Insert or merge message
        db.prepare(`
          INSERT INTO messages (id, chat_jid, sender, text, timestamp, from_me, status, participant, media_type, media_filename, media_mimetype, media_size, media_path, raw_message, quoted_stanza_id, is_edited, edited_at, previous_text)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            text = CASE
              WHEN excluded.is_edited = 1 THEN excluded.text
              WHEN messages.is_edited = 1 THEN messages.text
              ELSE excluded.text
            END,
            previous_text = CASE
              WHEN excluded.is_edited = 1 AND messages.text != excluded.text THEN COALESCE(messages.previous_text, messages.text)
              ELSE messages.previous_text
            END,
            is_edited = MAX(COALESCE(messages.is_edited, 0), COALESCE(excluded.is_edited, 0)),
            edited_at = COALESCE(excluded.edited_at, messages.edited_at),
            participant = COALESCE(excluded.participant, messages.participant),
            media_type = COALESCE(excluded.media_type, messages.media_type),
            media_filename = COALESCE(excluded.media_filename, messages.media_filename),
            media_mimetype = COALESCE(excluded.media_mimetype, messages.media_mimetype),
            media_size = CASE WHEN excluded.media_size > 0 THEN excluded.media_size ELSE messages.media_size END,
            quoted_stanza_id = COALESCE(excluded.quoted_stanza_id, messages.quoted_stanza_id)
        `).run(
          id,
          chatJid,
          sender,
          text || '',
          timestamp,
          fromMe ? 1 : 0,
          mapWaStatus(msg.status, fromMe),
          participant || null,
          media_type,
          media_filename,
          media_mimetype,
          media_size,
          null,
          (doc || img || vid || aud || stk) ? JSON.stringify(msg) : null,
          quoted_stanza_id || null,
          isEditedMsg ? 1 : 0,
          editedAt,
          null
        );
      }
      db.exec('COMMIT;');
    } catch (e) {
      try { db.exec('ROLLBACK;'); } catch (err) {}
      console.error('[DB] saveMessagesBatch error:', e);
    }
  },
  getMessageWithRaw: (id) => {
    try {
      return db.prepare('SELECT id, chat_jid, sender, text, timestamp, from_me, status, participant, media_type, media_filename, media_mimetype, media_size, media_path, raw_message FROM messages WHERE id = ?').get(id);
    } catch (e) {
      return null;
    }
  },
  deleteMessageById: (id) => {
    if (!db || !id) return false;
    try {
      const existing = db.prepare('SELECT id, chat_jid, media_path FROM messages WHERE id = ?').get(id);
      if (!existing) return false;
      db.prepare('DELETE FROM messages WHERE id = ?').run(id);

      const latest = db.prepare(`
        SELECT text, media_filename, timestamp
        FROM messages
        WHERE chat_jid = ?
        ORDER BY timestamp DESC
        LIMIT 1
      `).get(existing.chat_jid);

      if (latest) {
        const preview = latest.text || (latest.media_filename ? `📎 ${latest.media_filename}` : '');
        db.prepare('UPDATE chats SET last_message = ?, last_message_time = ?, updated_at = ? WHERE jid = ?')
          .run(preview, latest.timestamp, Date.now(), existing.chat_jid);
      } else {
        db.prepare('UPDATE chats SET last_message = ?, last_message_time = 0, updated_at = ? WHERE jid = ?')
          .run('', Date.now(), existing.chat_jid);
      }
      return existing;
    } catch (e) {
      console.error('[DB] deleteMessageById error:', e);
      return false;
    }
  },
  updateMediaPath: (id, mediaPath) => {
    try {
      return db.prepare('UPDATE messages SET media_path = ? WHERE id = ?').run(mediaPath, id);
    } catch (e) {
      return null;
    }
  },
  updateMessageStatus: (id, nextStatus) => {
    if (!db || !id || !nextStatus) return false;
    try {
      const rank = { error: 0, received: 1, sent: 1, delivered: 2, read: 3 };
      const row = db.prepare('SELECT id, from_me, status FROM messages WHERE id = ?').get(id);
      if (!row || !row.from_me) return false;
      const curRank = rank[row.status] ?? 1;
      const nextRank = rank[nextStatus] ?? 1;
      if (nextRank <= curRank && row.status === nextStatus) return false;
      if (nextRank < curRank && nextStatus !== 'error') return false;
      db.prepare('UPDATE messages SET status = ? WHERE id = ?').run(nextStatus, id);
      return true;
    } catch (e) {
      return false;
    }
  },
  getRules: () => {
    if (!db) return [];
    const rows = db.prepare('SELECT * FROM rules ORDER BY id ASC').all();
    return rows.map(r => ({
      ...r,
      mention: r.mention || 'none',
      mention_targets: parseJsonArray(r.mention_targets),
      target_chats: parseJsonArray(r.target_chats)
    }));
  },
  addRule: ({ name, keyword, condition, action, template, delay_sec, enabled, mention, mention_targets, target_chats }) => {
    const serializedMentionTargets = mention_targets !== undefined
      ? JSON.stringify(parseJsonArray(mention_targets))
      : '[]';
    const serializedTargetChats = target_chats !== undefined
      ? JSON.stringify(parseJsonArray(target_chats))
      : '[]';
    return db.prepare(`
      INSERT INTO rules (name, keyword, condition, action, template, delay_sec, enabled, mention, mention_targets, target_chats)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      name,
      keyword || '',
      condition || 'All chats',
      action || 'Filter & Highlight',
      template || '',
      delay_sec !== undefined ? delay_sec : 0,
      enabled !== undefined ? enabled : 1,
      mention || 'none',
      serializedMentionTargets,
      serializedTargetChats
    );
  },
  updateRule: ({ id, name, keyword, condition, action, template, delay_sec, enabled, mention, mention_targets, target_chats }) => {
    const serializedMentionTargets = mention_targets !== undefined
      ? JSON.stringify(parseJsonArray(mention_targets))
      : null;
    const serializedTargetChats = target_chats !== undefined
      ? JSON.stringify(parseJsonArray(target_chats))
      : null;
    return db.prepare(`
      UPDATE rules
      SET name = COALESCE(?, name),
          keyword = COALESCE(?, keyword),
          condition = COALESCE(?, condition),
          action = COALESCE(?, action),
          template = COALESCE(?, template),
          delay_sec = COALESCE(?, delay_sec),
          enabled = COALESCE(?, enabled),
          mention = COALESCE(?, mention),
          mention_targets = COALESCE(?, mention_targets),
          target_chats = COALESCE(?, target_chats)
      WHERE id = ?
    `).run(
      name !== undefined ? name : null,
      keyword !== undefined ? keyword : null,
      condition !== undefined ? condition : null,
      action !== undefined ? action : null,
      template !== undefined ? template : null,
      delay_sec !== undefined ? delay_sec : null,
      enabled !== undefined ? enabled : null,
      mention !== undefined ? mention : null,
      serializedMentionTargets,
      serializedTargetChats,
      id
    );
  },
  toggleRule: (id, enabled) => {
    db.prepare('UPDATE rules SET enabled = ? WHERE id = ?').run(enabled ? 1 : 0, id);
  },
  deleteRule: (id) => {
    db.prepare('DELETE FROM rules WHERE id = ?').run(id);
  },
  getRuleSummary: () => {
    if (!db) return [];
    const rules = db.prepare('SELECT * FROM rules ORDER BY id ASC').all();
    return rules.map(rule => {
      const normalizedRule = {
        ...rule,
        mention: rule.mention || 'none',
        mention_targets: parseJsonArray(rule.mention_targets),
        target_chats: parseJsonArray(rule.target_chats)
      };
      const q = buildRuleMatchQuery(normalizedRule);
      let total_matches = 0;
      let total_chats = 0;
      try {
        const res = db.prepare(`SELECT COUNT(*) as matches, COUNT(DISTINCT m.chat_jid) as chats FROM messages m WHERE ${q.sql}`).get(...q.params);
        total_matches = res.matches || 0;
        total_chats = res.chats || 0;
      } catch (e) {
        console.error('[DB] rule count error:', e);
      }
      return {
        rule: normalizedRule,
        total_matches,
        total_chats
      };
    });
  },
  getRuleMatches: (ruleId, limit = 150) => {
    if (!db) return [];
    const rule = db.prepare('SELECT * FROM rules WHERE id = ?').get(ruleId);
    if (!rule) return [];
    const q = buildRuleMatchQuery(rule);
    const scope = module.exports.getChatScope();
    const scopeClause = scope === 'groups'
      ? " AND m.chat_jid LIKE '%@g.us'"
      : scope === 'direct'
        ? " AND m.chat_jid NOT LIKE '%@g.us' AND m.chat_jid != 'status@broadcast'"
        : '';
    try {
      const sql = `
        SELECT m.id, m.chat_jid, m.sender, m.participant, m.text, m.timestamp, m.from_me,
               COALESCE(c.name, m.chat_jid) as chat_name, c.avatar_ver
        FROM messages m
        LEFT JOIN chats c ON m.chat_jid = c.jid
        WHERE ${q.sql}${scopeClause}
        ORDER BY m.timestamp DESC
        LIMIT ?
      `;
      const rows = db.prepare(sql).all(...q.params, limit);
      const { fastDisplayName, fastResolveMention, fastMentionPhone } = createFastResolver();
      return rows.map(r => {
        let sender = r.sender;
        if (!r.from_me) {
          if (r.participant) {
            sender = fastDisplayName(r.participant, r.sender !== 'Group Member' ? r.sender : null);
          } else if (r.chat_jid && !r.chat_jid.endsWith('@g.us')) {
            sender = fastDisplayName(r.chat_jid, r.sender !== 'Group Member' ? r.sender : null);
          } else if (sender && sender !== 'Group Member' && sender.includes('@')) {
            sender = fastDisplayName(sender, null);
          }
        }
        return {
          ...r,
          sender,
          text: resolveMentionText(r.text, fastResolveMention, fastMentionPhone),
          chat_name: fastDisplayName(r.chat_jid, r.chat_name)
        };
      });
    } catch (e) {
      console.error('[DB] getRuleMatches error:', e);
      return [];
    }
  },
  renameContact: (jid, newName) => {
    try {
      if (!jid || !newName || !newName.trim()) return;
      const name = newName.trim();
      const resolvedJid = resolveLidToPhone(jid);
      const phoneRaw = resolvedJid.split('@')[0];

      // 1. Update chats table
      db.prepare('UPDATE chats SET name = ? WHERE jid = ? OR jid = ?').run(name, jid, resolvedJid);

      // 2. Update contacts table
      db.prepare(`
        INSERT INTO contacts (jid, name, notify, phone, lid)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(jid) DO UPDATE SET name = excluded.name, notify = excluded.notify
      `).run(jid, name, name, phoneRaw, jid.includes('@lid') ? jid.split('@')[0] : null);

      if (resolvedJid && resolvedJid !== jid) {
        db.prepare(`
          INSERT INTO contacts (jid, name, notify, phone, lid)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(jid) DO UPDATE SET name = excluded.name, notify = excluded.notify
        `).run(resolvedJid, name, name, phoneRaw, jid.includes('@lid') ? jid.split('@')[0] : null);
      }
    } catch (e) {
      console.error('[DB] renameContact error:', e);
    }
  },
  getTriggerLogs: (limit = 20) => (db ? db.prepare('SELECT * FROM trigger_logs ORDER BY created_at DESC LIMIT ?').all(limit) : []),
  logTrigger: ({ rule_id, rule_name, chat_jid, contact_name, matched_keyword, action_taken }) => {
    db.prepare(`
      INSERT INTO trigger_logs (rule_id, rule_name, chat_jid, contact_name, matched_keyword, action_taken, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(rule_id || null, rule_name, chat_jid, contact_name, matched_keyword, action_taken, Date.now());
  },
  searchMessages: (queryOrOpts, filterArg = 'all') => {
    if (!db) return [];
    const opts = (queryOrOpts && typeof queryOrOpts === 'object')
      ? queryOrOpts
      : { query: queryOrOpts || '', filter: filterArg || 'all' };
    const query = String(opts.query || '').trim();
    const filter = String(opts.filter || 'all');
    const type = String(opts.type || 'all').toLowerCase();
    const chatJid = String(opts.chatJid || '').trim();
    const sender = String(opts.sender || '').trim();
    const dateFrom = String(opts.dateFrom || '').trim();
    const dateTo = String(opts.dateTo || '').trim();
    const limit = Math.min(300, Math.max(10, parseInt(opts.limit, 10) || 150));

    const hasAnyCriterion = Boolean(
      query ||
      type !== 'all' ||
      chatJid ||
      sender ||
      dateFrom ||
      dateTo ||
      filter !== 'all'
    );
    if (!hasAnyCriterion) return [];

    const scope = module.exports.getChatScope();
    let sql = `
      SELECT m.*, c.name as contact_name, c.avatar_ver
      FROM messages m
      LEFT JOIN chats c ON m.chat_jid = c.jid
      WHERE (COALESCE(m.text, '') != '' OR m.media_type IS NOT NULL OR m.media_filename IS NOT NULL)
    `;
    const params = [];

    if (query) {
      sql += ' AND (m.text LIKE ? OR COALESCE(m.media_filename, \'\') LIKE ?)';
      params.push(`%${query}%`, `%${query}%`);
    }
    if (scope === 'groups') {
      sql += " AND m.chat_jid LIKE '%@g.us'";
    } else if (scope === 'direct') {
      sql += " AND m.chat_jid NOT LIKE '%@g.us' AND m.chat_jid != 'status@broadcast'";
    }
    if (chatJid) {
      sql += ' AND m.chat_jid = ?';
      params.push(chatJid);
    }
    if (type === 'text') {
      sql += " AND m.media_type IS NULL AND COALESCE(m.text, '') != ''";
    } else if (type !== 'all') {
      sql += ' AND LOWER(COALESCE(m.media_type, \'\')) = ?';
      params.push(type);
    }
    if (filter === 'incoming') {
      sql += ' AND m.from_me = 0';
    } else if (filter === 'last30') {
      sql += ' AND m.timestamp >= ?';
      params.push(Date.now() - 30 * 24 * 60 * 60 * 1000);
    }
    if (dateFrom) {
      const parsedFrom = new Date(`${dateFrom}T00:00:00`).getTime();
      if (!Number.isNaN(parsedFrom)) {
        sql += ' AND m.timestamp >= ?';
        params.push(parsedFrom);
      }
    }
    if (dateTo) {
      const parsedTo = new Date(`${dateTo}T23:59:59.999`).getTime();
      if (!Number.isNaN(parsedTo)) {
        sql += ' AND m.timestamp <= ?';
        params.push(parsedTo);
      }
    }

    // Fetch a larger pool when filtering by resolved sender name in JS
    sql += ' ORDER BY m.timestamp DESC LIMIT ?';
    params.push(sender ? 800 : limit);

    const rows = db.prepare(sql).all(...params);
    const { fastDisplayName, fastResolveMention, fastMentionPhone } = createFastResolver();
    const senderLower = sender.toLowerCase();

    const mapped = rows.map(r => {
      const resolvedChatName = fastDisplayName(r.chat_jid, r.contact_name);
      const resolvedSenderName = r.from_me
        ? 'Me (Admin)'
        : (r.participant
          ? fastDisplayName(r.participant, r.sender !== 'Group Member' ? r.sender : null)
          : (r.chat_jid?.endsWith('@g.us') ? (r.sender || 'Group Member') : resolvedChatName));
      return {
        ...r,
        contact_name: resolvedChatName,
        sender_name: resolvedSenderName,
        text: resolveMentionText(r.text, fastResolveMention, fastMentionPhone)
      };
    });

    if (!senderLower) return mapped.slice(0, limit);
    return mapped
      .filter(r =>
        (r.sender_name || '').toLowerCase().includes(senderLower) ||
        (r.sender || '').toLowerCase().includes(senderLower) ||
        (r.participant || '').toLowerCase().includes(senderLower)
      )
      .slice(0, limit);
  },
  getWatchedPeople: () => {
    try {
      return db.prepare('SELECT * FROM watched_people ORDER BY id DESC').all();
    } catch (e) {
      return [];
    }
  },
  getContactSuggestions: () => {
    try {
      const owner = getOwnerInfo();
      const ownerDigits = (owner.phone || '').replace(/\D/g, '');
      const ownerLidDigits = String(owner.lid || '').replace(/\D/g, '');
      const isOwner = (jid, phone, lid) => {
        const jidDigits = normalizePhone(jid);
        const candidates = [jidDigits, phone, lid].filter(Boolean);
        return candidates.some(d =>
          (ownerLidDigits && d === ownerLidDigits) ||
          (ownerDigits && (d === ownerDigits || (d.length >= 10 && ownerDigits.endsWith(d))))
        );
      };

      const ignoredLabels = new Set(['whatsapp user', 'unknown', 'group chat', 'me (you)']);
      const contactRows = db.prepare(`
        SELECT jid, name, notify, phone, lid
        FROM contacts
        WHERE jid NOT LIKE '%@g.us' AND jid != 'status@broadcast'
      `).all();
      const chatRows = db.prepare(`
        SELECT jid, name, avatar_ver
        FROM chats
        WHERE jid NOT LIKE '%@g.us' AND jid != 'status@broadcast'
          AND ( (name IS NOT NULL AND TRIM(name) != '') OR COALESCE(avatar_ver, 0) > 0 )
      `).all();

      const avatarVerByJid = new Map();
      for (const ch of chatRows) {
        if (ch.jid && ch.avatar_ver) avatarVerByJid.set(ch.jid, ch.avatar_ver);
      }

      const merged = new Map();
      const ingest = (row, sourcePriority) => {
        const savedName = row.name && String(row.name).trim();
        const notifyName = row.notify && String(row.notify).trim();
        const isSaved = hasRealLetters(savedName) && !ignoredLabels.has(savedName.toLowerCase());
        const candidateLabel = isSaved
          ? savedName
          : (hasRealLetters(notifyName) ? formatUnsavedPushName(notifyName) : '');
        if (!candidateLabel || ignoredLabels.has(candidateLabel.replace(/^~\s*/, '').toLowerCase())) return;

        let phone = normalizePhone(row.phone) || (row.jid?.endsWith('@s.whatsapp.net') ? normalizePhone(row.jid) : null);
        const lid = normalizeLid(row.lid) || (row.jid?.endsWith('@lid') ? normalizeLid(row.jid) : null);
        if (!phone && lid) {
          const resolvedJid = resolveLidToPhone(`${lid}@lid`);
          if (resolvedJid && resolvedJid.endsWith('@s.whatsapp.net')) {
            phone = normalizePhone(resolvedJid);
          }
        }
        if (isOwner(row.jid, phone, lid)) return;

        const key = phone || lid || row.jid;
        if (!key) return;
        const labelPriority = hasRealLetters(savedName) ? sourcePriority : sourcePriority - 1;
        const preferredJid = phone ? `${phone}@s.whatsapp.net` : (row.jid || (lid ? `${lid}@lid` : ''));
        const rowAvatarVer = row.avatar_ver || avatarVerByJid.get(preferredJid) || avatarVerByJid.get(row.jid) || (lid ? avatarVerByJid.get(`${lid}@lid`) : 0) || 0;
        const prev = merged.get(key);
        const aliasTerms = [savedName, notifyName]
          .filter(v => v && hasRealLetters(v) && !ignoredLabels.has(v.toLowerCase()));
        if (!prev) {
          merged.set(key, {
            name: candidateLabel,
            phone: phone || '',
            jid: preferredJid,
            lid: lid || '',
            avatar_ver: rowAvatarVer,
            _aliases: new Set(aliasTerms),
            _prio: labelPriority
          });
        } else {
          for (const a of aliasTerms) prev._aliases.add(a);
          if (labelPriority > prev._prio) {
            prev.name = candidateLabel;
            prev._prio = labelPriority;
          }
          if (!prev.phone && phone) prev.phone = phone;
          if (!prev.lid && lid) prev.lid = lid;
          if (!prev.avatar_ver && rowAvatarVer) prev.avatar_ver = rowAvatarVer;
          if ((!prev.jid || prev.jid.endsWith('@lid')) && preferredJid.endsWith('@s.whatsapp.net')) {
            prev.jid = preferredJid;
          }
        }
      };

      for (const c of contactRows) ingest(c, 3);
      for (const ch of chatRows) ingest({ jid: ch.jid, name: null, avatar_ver: ch.avatar_ver, notify: ch.name, phone: null, lid: null }, 1);

      return Array.from(merged.values())
        .map(({ _prio, _aliases, ...rest }) => ({
          ...rest,
          aliases: Array.from(_aliases).filter(a => a !== rest.name).join(' ')
        }))
        .sort((a, b) => a.name.replace(/^~\s*/, '').localeCompare(b.name.replace(/^~\s*/, ''), undefined, { sensitivity: 'base' }))
        .slice(0, 1000);
    } catch (e) {
      return [];
    }
  },
  addWatchedPerson: ({ name, phone, jid, lid }) => {
    const cleanPhone = normalizePhone(phone) || (jid && jid.endsWith('@s.whatsapp.net') ? normalizePhone(jid) : null);
    let cleanLid = normalizeLid(lid) || (jid && jid.endsWith('@lid') ? normalizeLid(jid) : null);
    let cleanJid = jid ? normalizeJid(jid) : (cleanPhone ? `${cleanPhone}@s.whatsapp.net` : (cleanLid ? `${cleanLid}@lid` : null));

    // Enrich from contacts table so both phone and LID match reliably
    let resolvedContact = null;
    if (cleanJid) resolvedContact = lookupContact(cleanJid);
    if (!resolvedContact && cleanPhone) {
      resolvedContact = db.prepare('SELECT * FROM contacts WHERE phone = ? OR phone LIKE ? LIMIT 1').get(cleanPhone, `%${cleanPhone.slice(-10)}`);
    }
    if (resolvedContact) {
      if (!cleanLid && resolvedContact.lid) cleanLid = normalizeLid(resolvedContact.lid);
      if (!cleanJid && resolvedContact.jid) cleanJid = normalizeJid(resolvedContact.jid);
    }

    const finalPhone = normalizePhone(resolvedContact?.phone || cleanPhone);
    const finalName = (name && String(name).trim())
      || (resolvedContact?.name && resolvedContact.name.trim())
      || (resolvedContact?.notify && resolvedContact.notify.trim())
      || (finalPhone ? formatPhoneNumber(finalPhone) : 'Watched Person');

    // Prevent duplicates by phone/LID/jid
    const existing = db.prepare('SELECT * FROM watched_people').all().find(w =>
      (finalPhone && w.phone && (w.phone === finalPhone || (finalPhone.length >= 10 && w.phone.endsWith(finalPhone.slice(-10)))))
      || (cleanLid && w.lid && w.lid === cleanLid)
      || (cleanJid && w.jid && w.jid === cleanJid)
    );
    if (existing) {
      db.prepare('UPDATE watched_people SET name = ?, phone = COALESCE(?, phone), jid = COALESCE(?, jid), lid = COALESCE(?, lid) WHERE id = ?')
        .run(finalName, finalPhone, cleanJid, cleanLid, existing.id);
      return db.prepare('SELECT * FROM watched_people WHERE id = ?').get(existing.id);
    }

    const info = db.prepare(`
      INSERT INTO watched_people (name, phone, jid, lid, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(finalName, finalPhone, cleanJid, cleanLid, Date.now());
    return db.prepare('SELECT * FROM watched_people WHERE id = ?').get(info.lastInsertRowid);
  },
  removeWatchedPerson: (id) => {
    const numId = Number(id);
    db.prepare('DELETE FROM watched_people WHERE id = ?').run(numId);
    db.prepare("DELETE FROM alerts WHERE alert_type = 'watched_person' AND (watched_person_id = ? OR watched_person_id IS NULL OR watched_person_id NOT IN (SELECT id FROM watched_people))").run(numId);
  },
  findWatchedPersonMatch: ({ participant, participantAlt, participantPn, senderName }) => {
    const watched = db.prepare('SELECT * FROM watched_people').all();
    if (!watched.length) return null;

    const digitSet = new Set();
    const collect = (val) => {
      if (!val) return;
      const str = String(val).split(':')[0].split('@')[0].replace(/\D/g, '');
      if (str) digitSet.add(str);
    };
    collect(participant);
    collect(participantAlt);
    collect(participantPn);

    if (participant && String(participant).endsWith('@lid')) {
      const resolved = resolveLidToPhone(participant);
      if (resolved !== participant) collect(resolved);
    }
    for (const jid of [participant, participantAlt, participantPn].filter(Boolean)) {
      const contact = lookupContact(jid);
      if (contact) {
        collect(contact.phone);
        collect(contact.lid);
        collect(contact.jid);
      }
    }

    const sameDigits = (a, b) => {
      if (!a || !b) return false;
      if (a === b) return true;
      return a.length >= 10 && b.length >= 10 && (a.endsWith(b.slice(-10)) || b.endsWith(a.slice(-10)));
    };

    for (const w of watched) {
      const wPhone = normalizePhone(w.phone);
      const wLid = normalizeLid(w.lid);
      const wJidDigits = w.jid ? String(w.jid).split(':')[0].split('@')[0].replace(/\D/g, '') : null;
      for (const d of digitSet) {
        if (sameDigits(d, wPhone) || (wLid && d === wLid) || sameDigits(d, wJidDigits)) {
          return w;
        }
      }
    }

    const normSender = senderName ? String(senderName).trim().toLowerCase() : '';
    if (normSender && !['me', 'group member', 'group chat', 'whatsapp user'].includes(normSender)) {
      for (const w of watched) {
        if (w.name && w.name.trim().toLowerCase() === normSender) {
          return w;
        }
      }
    }
    return null;
  },
  createWatchedPersonAlert: ({ watchedPerson, chatJid, messageId, senderJid, senderName, messageText, messageTimestamp, isEdited = false, editedAt = null, previousMessageText = null }) => {
    if (!watchedPerson || !chatJid || !messageId) return null;
    const chatName = getDisplayName(chatJid, null);
    const resolvedSender = senderJid ? getDisplayName(senderJid, senderName) : (senderName || watchedPerson.name);
    const res = db.prepare(`
      INSERT OR IGNORE INTO alerts (
        alert_type, watched_person_id, watched_person_name,
        chat_jid, chat_name, message_id, sender_jid, sender_name,
        message_text, message_timestamp, status, created_at,
        is_edited, edited_at, previous_message_text
      ) VALUES ('watched_person', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)
    `).run(
      watchedPerson.id,
      watchedPerson.name,
      chatJid,
      chatName,
      messageId,
      senderJid || watchedPerson.jid || null,
      resolvedSender,
      messageText || '',
      messageTimestamp || Date.now(),
      Date.now(),
      isEdited ? 1 : 0,
      editedAt || null,
      previousMessageText !== undefined ? previousMessageText : null
    );
    if (res.changes === 0) return null;
    const created = db.prepare('SELECT * FROM alerts WHERE id = ?').get(res.lastInsertRowid);
    const isGroupChat = chatJid.endsWith('@g.us');
    module.exports.addAuditLog({
      eventType: 'alert_created',
      chatJid,
      chatName,
      actor: resolvedSender,
      targetPerson: watchedPerson.name,
      messageId,
      summary: messageText || '(Media / Attachment)',
      details: isGroupChat ? 'Watched person posted in group' : 'Watched person sent a direct message',
      createdAt: messageTimestamp || Date.now()
    });
    return created;
  },
  markAlertsRepliedOnMessage: ({ chatJid, replyMsgId, replySenderJid, replySenderName, replyText, replyTimestamp, quotedStanzaId, mentionedJids = [], fromMe = false }) => {
    if (!chatJid || !replyMsgId) return [];
    const pending = db.prepare(`
      SELECT * FROM alerts
      WHERE chat_jid = ? AND status = 'pending' AND message_timestamp <= ? AND message_id != ?
      ORDER BY message_timestamp ASC
    `).all(chatJid, replyTimestamp || Date.now(), replyMsgId);

    if (!pending.length) return [];

    const replyDigits = new Set();
    if (replySenderJid && replySenderJid !== 'Me') {
      const d = String(replySenderJid).split(':')[0].split('@')[0].replace(/\D/g, '');
      if (d) replyDigits.add(d);
      if (String(replySenderJid).endsWith('@lid')) {
        const res = resolveLidToPhone(replySenderJid);
        const rd = String(res).split(':')[0].split('@')[0].replace(/\D/g, '');
        if (rd) replyDigits.add(rd);
      }
      const c = lookupContact(replySenderJid);
      if (c?.phone) replyDigits.add(normalizePhone(c.phone));
      if (c?.lid) replyDigits.add(normalizeLid(c.lid));
    }

    const mentionDigits = new Set(
      (mentionedJids || []).map(j => String(j).split(':')[0].split('@')[0].replace(/\D/g, '')).filter(Boolean)
    );

    const samePerson = (a, b) => {
      if (!a || !b) return false;
      if (a === b) return true;
      return a.length >= 10 && b.length >= 10 && (a.endsWith(b.slice(-10)) || b.endsWith(a.slice(-10)));
    };

    const owner = getOwnerInfo();
    const ownerDisplayName = (owner.name && owner.name.trim()) || (owner.phone ? formatPhoneNumber(owner.phone) : 'Me');
    const ownerJid = owner.phone ? `${owner.phone}@s.whatsapp.net` : 'Me';

    const resolvedReplySender = fromMe
      ? ownerDisplayName
      : (replySenderJid ? getDisplayName(replySenderJid, replySenderName) : (replySenderName || 'Group member'));
    const resolvedReplySenderJid = fromMe ? ownerJid : (replySenderJid || null);

    const updateStmt = db.prepare(`
      UPDATE alerts
      SET status = 'replied',
          reply_type = ?,
          reply_msg_id = ?,
          reply_sender = ?,
          reply_sender_jid = ?,
          reply_text = ?,
          replied_at = ?
      WHERE id = ?
    `);

    const updated = [];
    for (const alert of pending) {
      // Collect digits belonging to the watched person on this alert
      const watchedDigits = new Set();
      if (alert.sender_jid) {
        const d = String(alert.sender_jid).split(':')[0].split('@')[0].replace(/\D/g, '');
        if (d) watchedDigits.add(d);
      }
      if (alert.watched_person_id) {
        const wp = db.prepare('SELECT phone, jid, lid FROM watched_people WHERE id = ?').get(alert.watched_person_id);
        if (wp?.phone) watchedDigits.add(normalizePhone(wp.phone));
        if (wp?.lid) watchedDigits.add(normalizeLid(wp.lid));
        if (wp?.jid) watchedDigits.add(String(wp.jid).split(':')[0].split('@')[0].replace(/\D/g, ''));
      }

      // A follow-up message from the same watched person does not count as someone replying to them
      if (!fromMe) {
        let isSameSender = false;
        for (const rd of replyDigits) {
          for (const wd of watchedDigits) {
            if (samePerson(rd, wd)) {
              isSameSender = true;
              break;
            }
          }
          if (isSameSender) break;
        }
        if (isSameSender) continue;
      }

      let replyType = null;
      if (quotedStanzaId && quotedStanzaId === alert.message_id) {
        replyType = 'quoted';
      } else {
        let isMentioned = false;
        for (const md of mentionDigits) {
          for (const wd of watchedDigits) {
            if (samePerson(md, wd)) {
              isMentioned = true;
              break;
            }
          }
          if (isMentioned) break;
        }
        if (isMentioned) {
          replyType = 'mention';
        } else {
          // Any message in the group after the watched person's message counts as replied
          replyType = fromMe ? 'manual' : 'untagged';
        }
      }

      updateStmt.run(
        replyType,
        replyMsgId,
        resolvedReplySender,
        resolvedReplySenderJid,
        replyText || '',
        replyTimestamp || Date.now(),
        alert.id
      );
      const updatedRow = db.prepare('SELECT * FROM alerts WHERE id = ?').get(alert.id);
      updated.push(updatedRow);
      module.exports.addAuditLog({
        eventType: 'alert_replied',
        chatJid: alert.chat_jid,
        chatName: alert.chat_name || getDisplayName(alert.chat_jid, null),
        actor: resolvedReplySender,
        targetPerson: alert.alert_type === 'unanswered_2h'
          ? (alert.sender_name || 'Group thread')
          : (alert.watched_person_name || alert.sender_name),
        messageId: replyMsgId,
        summary: replyText || '(Media / Attachment)',
        details: `${alert.alert_type === 'unanswered_2h' ? 'Unanswered >2h' : 'Watched person'} marked replied (${replyType})`,
        createdAt: replyTimestamp || Date.now()
      });
    }

    return updated;
  },
  getAlerts: (statusFilter = 'all', limit = 200, typeFilter = 'all') => {
    if (!db) return [];
    try {
      const scope = module.exports.getChatScope();
      const baseExclude = "chat_jid != 'status@broadcast' AND chat_jid NOT LIKE '%@broadcast' AND chat_jid NOT LIKE '%@newsletter' AND chat_jid != '0@s.whatsapp.net' AND chat_jid != '0@c.us'";
      const scopeClause = scope === 'groups'
        ? "chat_jid LIKE '%@g.us'"
        : scope === 'direct'
          ? `(chat_jid NOT LIKE '%@g.us' AND ${baseExclude})`
          : `(${baseExclude})`;

      const includeUnanswered = module.exports.getSetting('alert_unanswered_enabled', '1') !== '0';
      const unansweredScope = module.exports.getSetting('alert_unanswered_scope', 'watched');

      let sql = 'SELECT * FROM alerts';
      const clauses = [scopeClause];
      if (!includeUnanswered) {
        clauses.push("alert_type != 'unanswered_2h'");
      } else if (unansweredScope !== 'all') {
        clauses.push("(alert_type != 'unanswered_2h' OR (watched_person_id IS NOT NULL AND watched_person_id IN (SELECT id FROM watched_people)))");
      }
      const params = [];
      if (statusFilter === 'pending' || statusFilter === 'replied') {
        clauses.push('status = ?');
        params.push(statusFilter);
      }
      if (typeFilter === 'watched_person' || typeFilter === 'unanswered_2h') {
        clauses.push('alert_type = ?');
        params.push(typeFilter);
      }
      if (clauses.length) {
        sql += ' WHERE ' + clauses.join(' AND ');
      }
      sql += ' ORDER BY message_timestamp DESC LIMIT ?';
      params.push(limit);
      const rows = db.prepare(sql).all(...params);
      const { fastDisplayName, fastResolveMention, fastMentionPhone } = createFastResolver();
      const owner = getOwnerInfo();
      const ownerName = (owner.name && owner.name.trim()) || (owner.phone ? formatPhoneNumber(owner.phone) : 'Me');
      const ownerJid = owner.phone ? `${owner.phone}@s.whatsapp.net` : null;

      return rows.map(a => {
        const isOwnerReply = Boolean(
          a.reply_type === 'manual' ||
          a.reply_sender === 'Me (Admin)' ||
          a.reply_sender === 'Me' ||
          a.reply_sender_jid === 'Me' ||
          (ownerJid && a.reply_sender_jid === ownerJid)
        );
        const resolvedReplySender = isOwnerReply
          ? ownerName
          : (a.reply_sender_jid ? fastDisplayName(a.reply_sender_jid, a.reply_sender) : a.reply_sender);
        const resolvedWatchedName = a.watched_person_name
          ? (a.sender_jid ? fastDisplayName(a.sender_jid, a.watched_person_name) : a.watched_person_name)
          : null;
        return {
          ...a,
          chat_name: fastDisplayName(a.chat_jid, a.chat_name),
          sender_name: a.sender_jid ? fastDisplayName(a.sender_jid, a.sender_name) : (a.sender_name || a.watched_person_name),
          watched_person_name: resolvedWatchedName || a.watched_person_name,
          reply_sender: resolvedReplySender,
          reply_sender_jid: isOwnerReply ? ownerJid : (a.reply_sender_jid || null),
          is_owner_reply: isOwnerReply,
          owner_jid: ownerJid,
          message_text: resolveMentionText(a.message_text || '', fastResolveMention, fastMentionPhone),
          previous_message_text: a.previous_message_text ? resolveMentionText(a.previous_message_text, fastResolveMention, fastMentionPhone) : a.previous_message_text,
          reply_text: resolveMentionText(a.reply_text || '', fastResolveMention, fastMentionPhone),
          previous_reply_text: a.previous_reply_text ? resolveMentionText(a.previous_reply_text, fastResolveMention, fastMentionPhone) : a.previous_reply_text
        };
      });
    } catch (e) {
      console.error('[DB] getAlerts error:', e);
      return [];
    }
  },
  getAlertCounts: () => {
    if (!db) return { total: 0, pending: 0, replied: 0, unansweredPending: 0, watchedPending: 0 };
    try {
      const scope = module.exports.getChatScope();
      const baseExclude = "chat_jid != 'status@broadcast' AND chat_jid NOT LIKE '%@broadcast' AND chat_jid NOT LIKE '%@newsletter' AND chat_jid != '0@s.whatsapp.net' AND chat_jid != '0@c.us'";
      const scopeClause = scope === 'groups'
        ? "chat_jid LIKE '%@g.us'"
        : scope === 'direct'
          ? `(chat_jid NOT LIKE '%@g.us' AND ${baseExclude})`
          : `(${baseExclude})`;

      const includeUnanswered = module.exports.getSetting('alert_unanswered_enabled', '1') !== '0';
      const unansweredScope = module.exports.getSetting('alert_unanswered_scope', 'watched');
      const unansweredExclusion = !includeUnanswered
        ? " AND alert_type != 'unanswered_2h'"
        : (unansweredScope !== 'all'
          ? " AND (alert_type != 'unanswered_2h' OR (watched_person_id IS NOT NULL AND watched_person_id IN (SELECT id FROM watched_people)))"
          : '');
      const thresholdHours = Math.min(168, Math.max(1, parseInt(module.exports.getSetting('alert_threshold_hours', '2'), 10) || 2));
      const cutoffTs = Date.now() - thresholdHours * 60 * 60 * 1000;

      const row = db.prepare(`
        SELECT
          COUNT(*) as total,
          SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) as pending,
          SUM(CASE WHEN status = 'replied' THEN 1 ELSE 0 END) as replied,
          SUM(CASE WHEN status = 'pending' AND (alert_type = 'unanswered_2h' OR message_timestamp <= ?) THEN 1 ELSE 0 END) as unansweredPending,
          SUM(CASE WHEN status = 'pending' AND alert_type = 'watched_person' THEN 1 ELSE 0 END) as watchedPending
        FROM alerts
        WHERE ${scopeClause}${unansweredExclusion}
      `).get(cutoffTs);
      return {
        total: row?.total || 0,
        pending: row?.pending || 0,
        replied: row?.replied || 0,
        unansweredPending: row?.unansweredPending || 0,
        watchedPending: row?.watchedPending || 0
      };
    } catch (e) {
      return { total: 0, pending: 0, replied: 0, unansweredPending: 0, watchedPending: 0 };
    }
  },
  scanUnansweredGroupThreads: (days = 7, thresholdHours = 2) => {
    if (!db) return { created: 0 };
    const hours = Math.max(1, Number(thresholdHours) || 2);
    const thresholdMs = hours * 60 * 60 * 1000;
    const now = Date.now();
    const since = now - Math.max(1, Number(days) || 7) * 24 * 60 * 60 * 1000;
    const trivialAckRe = /^(?:ok+|okay|k+|ty|thx|thanks+|thank\s+you|noted|sure|done|yes|yep|yeah|no|nope|hmm+|cool|great|nice|good\s+morning|good\s+night|gm|gn|congrats|congratulations|welcome)$/i;
    const celebrationRe = /\b(?:happy\s+(?:(?:\w+|\d+(?:st|nd|rd|th))\s+){0,3}(?:birthday|bday|anniversary|work\s+anniversary|new\s+year|diwali|holi|eid|christmas)|wishes\s+you\s+a\s+very\s+happy)\b/i;

    const scope = module.exports.getChatScope();
    const baseExclude = "chat_jid != 'status@broadcast' AND chat_jid NOT LIKE '%@broadcast' AND chat_jid NOT LIKE '%@newsletter' AND chat_jid != '0@s.whatsapp.net' AND chat_jid != '0@c.us'";
    const scopeClause = scope === 'groups'
      ? "chat_jid LIKE '%@g.us'"
      : scope === 'direct'
        ? `(chat_jid NOT LIKE '%@g.us' AND ${baseExclude})`
        : `(${baseExclude})`;

    const chatsToScan = db.prepare(`
      SELECT DISTINCT chat_jid
      FROM messages
      WHERE ${scopeClause} AND timestamp >= ?
    `).all(since);

    const unansweredScope = module.exports.getSetting('alert_unanswered_scope', 'watched');
    const { fastDisplayName } = createFastResolver();
    const insertAlert = db.prepare(`
      INSERT OR IGNORE INTO alerts (
        alert_type, watched_person_id, watched_person_name,
        chat_jid, chat_name, message_id, sender_jid, sender_name,
        message_text, message_timestamp, status, created_at,
        is_edited, edited_at, previous_message_text
      ) VALUES ('unanswered_2h', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)
    `);

    let created = 0;
    for (const g of chatsToScan) {
      const msgs = db.prepare(`
        SELECT id, chat_jid, sender, participant, text, media_type, media_filename, timestamp, from_me, is_edited, edited_at, previous_text
        FROM messages
        WHERE chat_jid = ? AND timestamp >= ?
          AND (COALESCE(text, '') != '' OR media_type IS NOT NULL OR media_filename IS NOT NULL)
        ORDER BY timestamp DESC
        LIMIT 25
      `).all(g.chat_jid, since);

      if (!msgs.length) continue;
      const latest = msgs[0];
      if (latest.from_me) continue;
      if (now - (latest.timestamp || 0) < thresholdMs) continue;

      // Walk backwards over consecutive messages from the same trailing sender so rapid
      // multi-part messages count from the start of their unanswered turn.
      const tailSender = latest.participant || latest.sender || '';
      let turnStartTs = latest.timestamp;
      for (let i = 1; i < msgs.length; i++) {
        const cur = msgs[i];
        if (cur.from_me) break;
        const curSender = cur.participant || cur.sender || '';
        if (curSender && tailSender && curSender !== tailSender) break;
        turnStartTs = cur.timestamp;
      }

      if (now - turnStartTs < thresholdMs) continue;

      const body = String(latest.text || '').trim();
      const hasAttachment = Boolean(latest.media_type || latest.media_filename);
      if (!hasAttachment) {
        const plainBody = body.replace(/[\p{Emoji}\p{Emoji_Component}\p{Extended_Pictographic}\u200D\uFE0F\s\p{P}]/gu, '');
        if (plainBody.length < 4) continue;
        if (trivialAckRe.test(body)) continue;
      }
      if (body && !body.includes('?') && celebrationRe.test(body)) continue;

      const isGroupChat = g.chat_jid.endsWith('@g.us');
      const chatName = fastDisplayName(g.chat_jid, null);
      const effectiveSenderJid = isGroupChat ? (latest.participant || null) : g.chat_jid;
      const watchedMatch = module.exports.findWatchedPersonMatch({
        participant: effectiveSenderJid,
        senderName: latest.sender
      });
      if (unansweredScope !== 'all') {
        if (!watchedMatch) continue;
        if (watchedMatch.created_at && turnStartTs < watchedMatch.created_at) continue;
      }
      const existingSameAlert = db.prepare('SELECT id FROM alerts WHERE message_id = ? LIMIT 1').get(latest.id);
      if (existingSameAlert) continue;

      const senderName = effectiveSenderJid
        ? fastDisplayName(effectiveSenderJid, latest.sender !== 'Group Member' ? latest.sender : null)
        : (latest.sender || (isGroupChat ? 'Group Member' : chatName));
      const displayBody = body || (latest.media_filename ? `📎 ${latest.media_filename}` : '(Media / Attachment)');

      const res = insertAlert.run(
        watchedMatch?.id || null,
        watchedMatch?.name || null,
        g.chat_jid,
        chatName,
        latest.id,
        effectiveSenderJid,
        senderName,
        displayBody,
        turnStartTs,
        now,
        latest.is_edited ? 1 : 0,
        latest.edited_at || null,
        latest.previous_text ?? null
      );
      if (res.changes > 0) {
        created++;
        module.exports.addAuditLog({
          eventType: 'alert_created',
          chatJid: g.chat_jid,
          chatName,
          actor: senderName,
          targetPerson: watchedMatch ? `Not replied to ${watchedMatch.name} > ${hours}h` : `Unanswered > ${hours}h`,
          messageId: latest.id,
          summary: displayBody,
          details: isGroupChat
            ? `Group message unanswered for more than ${hours} hour(s)`
            : `Direct chat unanswered for more than ${hours} hour(s)`,
          createdAt: now
        });
      }
    }

    return { created };
  },
  scanGroupHistoryForAlerts: (days = 7) => {
    if (!db) return { created: 0, replied: 0 };
    if (db.prepare("SELECT value FROM settings WHERE key = 'alert_watched_enabled'").get()?.value === '0') {
      return { created: 0, replied: 0 };
    }
    const watched = db.prepare('SELECT * FROM watched_people').all();
    if (!watched.length) return { created: 0, replied: 0 };

    const scope = module.exports.getChatScope();
    const baseExclude = "chat_jid != 'status@broadcast' AND chat_jid NOT LIKE '%@broadcast' AND chat_jid NOT LIKE '%@newsletter' AND chat_jid != '0@s.whatsapp.net' AND chat_jid != '0@c.us'";
    const scopeClause = scope === 'groups'
      ? "chat_jid LIKE '%@g.us'"
      : scope === 'direct'
        ? `(chat_jid NOT LIKE '%@g.us' AND ${baseExclude})`
        : `(${baseExclude})`;

    const since = Date.now() - days * 24 * 60 * 60 * 1000;
    const rows = db.prepare(`
      SELECT id, chat_jid, sender, participant, text, timestamp, from_me, quoted_stanza_id, is_edited, edited_at, previous_text
      FROM messages
      WHERE ${scopeClause} AND timestamp >= ?
      ORDER BY timestamp ASC
    `).all(since);

    let created = 0;
    let replied = 0;
    for (const m of rows) {
      const isGroupChat = m.chat_jid?.endsWith('@g.us');
      const senderJid = isGroupChat ? (m.participant || null) : m.chat_jid;
      const updated = module.exports.markAlertsRepliedOnMessage({
        chatJid: m.chat_jid,
        replyMsgId: m.id,
        replySenderJid: m.from_me ? 'Me' : senderJid,
        replySenderName: m.sender,
        replyText: m.text,
        replyTimestamp: m.timestamp,
        quotedStanzaId: m.quoted_stanza_id || null,
        mentionedJids: [],
        fromMe: Boolean(m.from_me)
      });
      replied += updated.length;

      if (!m.from_me) {
        const match = module.exports.findWatchedPersonMatch({
          participant: senderJid,
          senderName: m.sender
        });
        if (match && m.timestamp >= (match.created_at || 0)) {
          const inserted = module.exports.createWatchedPersonAlert({
            watchedPerson: match,
            chatJid: m.chat_jid,
            messageId: m.id,
            senderJid,
            senderName: m.sender,
            messageText: m.text,
            messageTimestamp: m.timestamp,
            isEdited: Boolean(m.is_edited),
            editedAt: m.edited_at || null,
            previousMessageText: m.previous_text ?? null
          });
          if (inserted) created++;
        }
      }
    }
    return { created, replied };
  },
  addAuditLog: ({ eventType, chatJid, chatName, actor, targetPerson, messageId, summary, details, createdAt }) => {
    try {
      if (!eventType) return null;
      if (messageId) {
        const existing = db.prepare('SELECT id FROM audit_logs WHERE event_type = ? AND message_id = ? LIMIT 1').get(eventType, messageId);
        if (existing) return existing;
      }
      const res = db.prepare(`
        INSERT INTO audit_logs (event_type, chat_jid, chat_name, actor, target_person, message_id, summary, details, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        eventType,
        chatJid || null,
        chatName || (chatJid ? getDisplayName(chatJid, null) : null),
        actor || 'System',
        targetPerson || null,
        messageId || null,
        summary || '',
        details || '',
        createdAt || Date.now()
      );
      return db.prepare('SELECT * FROM audit_logs WHERE id = ?').get(res.lastInsertRowid);
    } catch (e) {
      console.error('[DB] addAuditLog error:', e);
      return null;
    }
  },
  seedAuditLogsIfEmpty: () => {
    try {
      const count = db.prepare('SELECT COUNT(*) c FROM audit_logs').get().c;
      if (count > 0) return;

      const existingAlerts = db.prepare('SELECT * FROM alerts ORDER BY message_timestamp DESC LIMIT 200').all();
      for (const a of existingAlerts) {
        module.exports.addAuditLog({
          eventType: 'alert_created',
          chatJid: a.chat_jid,
          chatName: a.chat_name,
          actor: a.sender_name || a.watched_person_name || 'Group Member',
          targetPerson: a.alert_type === 'unanswered_2h' ? 'Unanswered > 2h' : (a.watched_person_name || 'Watched Person'),
          messageId: a.message_id,
          summary: a.message_text || '(Media / Attachment)',
          details: a.alert_type === 'unanswered_2h' ? 'Group thread unanswered > 2h' : 'Watched person posted in group',
          createdAt: a.message_timestamp || a.created_at || Date.now()
        });
        if (a.status === 'replied' && a.replied_at) {
          module.exports.addAuditLog({
            eventType: 'alert_replied',
            chatJid: a.chat_jid,
            chatName: a.chat_name,
            actor: a.reply_sender || 'Group member',
            targetPerson: a.watched_person_name || a.sender_name || 'Alert thread',
            messageId: a.reply_msg_id || `${a.message_id}_reply`,
            summary: a.reply_text || '(Media / Attachment)',
            details: `Marked replied (${a.reply_type || 'thread'})`,
            createdAt: a.replied_at
          });
        }
      }

      const sentMsgs = db.prepare(`
        SELECT id, chat_jid, text, timestamp, quoted_stanza_id
        FROM messages
        WHERE from_me = 1 AND status = 'sent' AND COALESCE(text, '') != ''
        ORDER BY timestamp DESC
        LIMIT 100
      `).all();
      for (const m of sentMsgs) {
        module.exports.addAuditLog({
          eventType: 'manual_reply_sent',
          chatJid: m.chat_jid,
          chatName: getDisplayName(m.chat_jid, null),
          actor: 'Admin (Dashboard)',
          targetPerson: m.quoted_stanza_id ? 'Quoted Reply' : null,
          messageId: m.id,
          summary: m.text,
          details: m.quoted_stanza_id ? `Quoted ${m.quoted_stanza_id}` : 'Sent from dashboard',
          createdAt: m.timestamp || Date.now()
        });
      }
    } catch (e) {
      console.error('[DB] seedAuditLogsIfEmpty error:', e);
    }
  },
  getAuditLogs: ({ eventType = 'all', chatJid = '', limit = 250 } = {}) => {
    try {
      module.exports.seedAuditLogsIfEmpty();
      const includeUnanswered = module.exports.getSetting('alert_unanswered_enabled', '1') !== '0';
      const unansweredScope = module.exports.getSetting('alert_unanswered_scope', 'watched');
      const clauses = [];
      const params = [];
      if (!includeUnanswered || unansweredScope !== 'all') {
        clauses.push("NOT (event_type IN ('alert_created', 'alert_replied') AND target_person LIKE 'Unanswered >%')");
      }
      if (eventType && eventType !== 'all') {
        clauses.push('event_type = ?');
        params.push(eventType);
      }
      if (chatJid) {
        clauses.push('chat_jid = ?');
        params.push(chatJid);
      }
      let sql = 'SELECT * FROM audit_logs';
      if (clauses.length) sql += ' WHERE ' + clauses.join(' AND ');
      sql += ' ORDER BY created_at DESC LIMIT ?';
      params.push(Math.min(500, Math.max(10, parseInt(limit, 10) || 250)));

      const rows = db.prepare(sql).all(...params);
      const { fastDisplayName, fastResolveMention, fastMentionPhone } = createFastResolver();
      const owner = getOwnerInfo();
      const ownerName = (owner.name && owner.name.trim()) || (owner.phone ? formatPhoneNumber(owner.phone) : 'Me');
      return rows.map(r => {
        const resolvedChatName = r.chat_jid ? fastDisplayName(r.chat_jid, r.chat_name) : (r.chat_name || '');
        const isOwnerActor = Boolean(
          r.actor === 'Admin (Dashboard)' ||
          r.actor === 'Me (Admin)' ||
          r.actor === 'Me'
        );
        const resolvedActor = isOwnerActor
          ? ownerName
          : (r.chat_jid && !r.chat_jid.endsWith('@g.us') && resolvedChatName)
            ? resolvedChatName
            : r.actor;
        return {
          ...r,
          chat_name: resolvedChatName,
          actor: resolvedActor,
          summary: resolveMentionText(r.summary || '', fastResolveMention, fastMentionPhone)
        };
      });
    } catch (e) {
      console.error('[DB] getAuditLogs error:', e);
      return [];
    }
  },
  getAuditCounts: () => {
    try {
      module.exports.seedAuditLogsIfEmpty();
      const includeUnanswered = module.exports.getSetting('alert_unanswered_enabled', '1') !== '0';
      const unansweredScope = module.exports.getSetting('alert_unanswered_scope', 'watched');
      const scopeExclusion = (!includeUnanswered || unansweredScope !== 'all')
        ? "WHERE NOT (event_type IN ('alert_created', 'alert_replied') AND target_person LIKE 'Unanswered >%')"
        : '';
      const row = db.prepare(`
        SELECT
          COUNT(*) as total,
          SUM(CASE WHEN event_type = 'manual_reply_sent' THEN 1 ELSE 0 END) as manualReplies,
          SUM(CASE WHEN event_type = 'alert_created' THEN 1 ELSE 0 END) as alertsCreated,
          SUM(CASE WHEN event_type = 'alert_replied' THEN 1 ELSE 0 END) as alertsReplied
        FROM audit_logs
        ${scopeExclusion}
      `).get();
      return {
        total: row?.total || 0,
        manualReplies: row?.manualReplies || 0,
        alertsCreated: row?.alertsCreated || 0,
        alertsReplied: row?.alertsReplied || 0
      };
    } catch (e) {
      return { total: 0, manualReplies: 0, alertsCreated: 0, alertsReplied: 0 };
    }
  },
  addSyncLog: ({ scope, chatsCount, messagesCount, message }) => {
    try {
      const normScope = scope || 'all';
      const normChats = chatsCount || 0;
      const normMsgs = messagesCount || 0;
      const normMsg = message || '';
      const now = Date.now();
      const latest = db.prepare('SELECT id, scope, chats_count, messages_count FROM sync_logs ORDER BY created_at DESC LIMIT 1').get();
      if (latest && latest.scope === normScope && latest.chats_count === normChats && latest.messages_count === normMsgs) {
        db.prepare('UPDATE sync_logs SET message = ?, created_at = ? WHERE id = ?').run(normMsg, now, latest.id);
        return;
      }
      db.prepare(`
        INSERT INTO sync_logs (scope, chats_count, messages_count, message, created_at)
        VALUES (?, ?, ?, ?, ?)
      `).run(normScope, normChats, normMsgs, normMsg, now);
    } catch (e) {
      console.error('[DB] addSyncLog error:', e);
    }
  },
  getSyncLogs: (limit = 20) => {
    try {
      return db.prepare('SELECT * FROM sync_logs ORDER BY created_at DESC LIMIT ?').all(limit);
    } catch (e) {
      return [];
    }
  },
  resolveDirectChat: ({ jid, name }) => {
    const { fastResolveLid, fastDisplayName, fastResolveMention, fastMentionPhone } = createFastResolver();
    const rawJid = jid ? normalizeJid(jid) : '';
    const cleanName = name ? String(name).trim() : '';

    let phone = null;
    let lid = null;
    let contact = null;

    if (rawJid) {
      const resolvedPhoneJid = resolveLidToPhone(rawJid);
      const rawDigits = normalizePhone(rawJid);
      phone = rawJid.endsWith('@s.whatsapp.net')
        ? normalizePhone(rawJid)
        : (resolvedPhoneJid.endsWith('@s.whatsapp.net') ? normalizePhone(resolvedPhoneJid) : null);
      lid = rawJid.endsWith('@lid') ? normalizeLid(rawJid) : null;
      contact = db.prepare(
        'SELECT * FROM contacts WHERE jid = ? OR jid = ? OR (phone = ? AND ? IS NOT NULL) OR (lid = ? AND ? IS NOT NULL) LIMIT 1'
      ).get(rawJid, resolvedPhoneJid, phone, phone, lid || rawDigits, lid || rawDigits) || null;
      if (!phone && contact?.phone) phone = normalizePhone(contact.phone);
      if (!lid && contact?.lid) lid = normalizeLid(contact.lid);
    } else if (cleanName) {
      contact = db.prepare(
        "SELECT * FROM contacts WHERE LOWER(TRIM(COALESCE(name, ''))) = LOWER(?) OR LOWER(TRIM(COALESCE(notify, ''))) = LOWER(?) LIMIT 1"
      ).get(cleanName, cleanName) || null;
      if (contact?.phone) phone = normalizePhone(contact.phone);
      if (contact?.lid) lid = normalizeLid(contact.lid);
    }

    const candidates = [
      phone ? `${phone}@s.whatsapp.net` : null,
      rawJid && !rawJid.endsWith('@g.us') ? rawJid : null,
      lid ? `${lid}@lid` : null,
      contact?.jid && !contact.jid.endsWith('@g.us') ? contact.jid : null
    ].filter(Boolean);

    let existingChat = null;
    for (const cand of candidates) {
      const row = db.prepare('SELECT * FROM chats WHERE jid = ? LIMIT 1').get(cand);
      if (row) {
        existingChat = row;
        break;
      }
    }

    if (!existingChat && cleanName) {
      existingChat = db.prepare(
        "SELECT * FROM chats WHERE jid NOT LIKE '%@g.us' AND jid != 'status@broadcast' AND LOWER(TRIM(COALESCE(name, ''))) = LOWER(?) LIMIT 1"
      ).get(cleanName) || null;
    }

    const targetJid = existingChat?.jid || candidates[0] || '';
    if (!targetJid) return null;

    const resolvedDisplayJid = fastResolveLid(targetJid);
    return {
      ...(existingChat || {}),
      jid: targetJid,
      name: fastDisplayName(targetJid, existingChat?.name || contact?.name || contact?.notify || cleanName || targetJid),
      display_jid: resolvedDisplayJid.includes('@') ? formatPhoneNumber(resolvedDisplayJid.split('@')[0]) : targetJid,
      is_group: false,
      last_message: existingChat?.last_message ? resolveMentionText(existingChat.last_message, fastResolveMention, fastMentionPhone) : '',
      last_message_time: existingChat?.last_message_time || 0,
      unread_count: existingChat?.unread_count || 0,
      avatar_ver: existingChat?.avatar_ver || 0
    };
  },
  getStats: () => {
    if (!db) {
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
    const scope = module.exports.getChatScope();
    const scopeSql = scope === 'groups'
      ? "chat_jid LIKE '%@g.us'"
      : scope === 'direct'
        ? "chat_jid NOT LIKE '%@g.us' AND chat_jid != 'status@broadcast'"
        : '1=1';

    const totalMessages = db.prepare(`SELECT COUNT(*) as count FROM messages WHERE ${scopeSql}`).get().count;
    const activeRules = db.prepare('SELECT COUNT(*) as count FROM rules WHERE enabled = 1').get().count;
    const totalRules = db.prepare('SELECT COUNT(*) as count FROM rules').get().count;
    const startOfToday = new Date().setHours(0, 0, 0, 0);
    const autoRepliesEnabled = module.exports.getSetting('auto_replies_enabled', '1') !== '0';
    const autoRepliesToday = db.prepare(
      "SELECT COUNT(*) as count FROM audit_logs WHERE event_type = 'auto_reply_sent' AND created_at >= ?"
    ).get(startOfToday)?.count || 0;
    const ruleTriggersToday = db.prepare(
      'SELECT COUNT(*) as count FROM trigger_logs WHERE created_at >= ?'
    ).get(startOfToday)?.count || 0;

    const todayRow = db.prepare(`
      SELECT
        COUNT(*) as total,
        SUM(CASE WHEN from_me = 0 THEN 1 ELSE 0 END) as incoming,
        SUM(CASE WHEN from_me = 1 THEN 1 ELSE 0 END) as outgoing
      FROM messages
      WHERE timestamp >= ? AND ${scopeSql}
    `).get(startOfToday);
    const messagesToday = todayRow?.total || 0;
    const incomingToday = todayRow?.incoming || 0;
    const outgoingToday = todayRow?.outgoing || 0;

    const totalsRow = db.prepare(`
      SELECT
        SUM(CASE WHEN from_me = 0 THEN 1 ELSE 0 END) as incoming,
        SUM(CASE WHEN from_me = 1 THEN 1 ELSE 0 END) as outgoing,
        SUM(CASE WHEN media_type IS NOT NULL AND trim(media_type) != '' THEN 1 ELSE 0 END) as media
      FROM messages
      WHERE ${scopeSql}
    `).get();
    const incomingTotal = totalsRow?.incoming || 0;
    const outgoingTotal = totalsRow?.outgoing || 0;
    const mediaCount = totalsRow?.media || 0;

    const sentCount = outgoingTotal;
    const deliveryRate = totalMessages > 0 ? `${Math.round((sentCount / totalMessages) * 100)}%` : '100%';

    // Calculate real messages per day for the last 7 days (Monday to Sunday order)
    const days = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
    const now = new Date();
    // Monday of current week
    const currentDayOfWeek = (now.getDay() + 6) % 7; // 0 for Mon, 6 for Sun
    const monday = new Date(now);
    monday.setDate(now.getDate() - currentDayOfWeek);
    monday.setHours(0, 0, 0, 0);

    const weeklyCounts = [];
    let maxCount = 1;

    for (let i = 0; i < 7; i++) {
      const dayStart = new Date(monday);
      dayStart.setDate(monday.getDate() + i);
      const dayEnd = new Date(dayStart);
      dayEnd.setDate(dayStart.getDate() + 1);

      const row = db.prepare(`
        SELECT
          COUNT(*) as count,
          SUM(CASE WHEN from_me = 0 THEN 1 ELSE 0 END) as incoming,
          SUM(CASE WHEN from_me = 1 THEN 1 ELSE 0 END) as outgoing
        FROM messages
        WHERE timestamp >= ? AND timestamp < ? AND ${scopeSql}
      `).get(dayStart.getTime(), dayEnd.getTime());

      const count = row?.count || 0;
      const incoming = row?.incoming || 0;
      const outgoing = row?.outgoing || 0;
      weeklyCounts.push({ day: days[i], count, incoming, outgoing });
      if (count > maxCount) maxCount = count;
    }

    const weeklyActivity = weeklyCounts.map(item => ({
      day: item.day,
      count: item.count,
      incoming: item.incoming,
      outgoing: item.outgoing,
      heightPercent: item.count > 0 ? Math.max(12, Math.round((item.count / maxCount) * 100)) : 4
    }));

    return {
      messagesSynced: totalMessages,
      messagesToday,
      incomingToday,
      outgoingToday,
      incomingTotal,
      outgoingTotal,
      mediaCount,
      activeRules,
      totalRules,
      autoRepliesToday,
      ruleTriggersToday,
      autoRepliesEnabled,
      deliveryRate,
      weeklyActivity
    };
  }
};
