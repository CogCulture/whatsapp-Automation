const db = require('./server/db.cjs');

function resolveMention(rawId) {
  // 1. If LID, resolve to phone
  const phoneJid = db.resolveLidToPhone(`${rawId}@lid`);
  const phoneRaw = phoneJid.includes('@') ? phoneJid.split('@')[0] : rawId;

  // 2. Check contacts table for saved name
  try {
    const contact = db.db.prepare('SELECT name, notify FROM contacts WHERE lid = ? OR lid = ? OR jid = ? OR phone = ?').get(rawId, `${rawId}@lid`, phoneJid, phoneRaw);
    if (contact?.name && contact.name.trim()) return contact.name.trim();
    if (contact?.notify && contact.notify.trim()) return contact.notify.trim();
  } catch (e) {}

  // 3. Format phone number if we have it
  if (phoneRaw && phoneRaw.length >= 10 && phoneRaw.length <= 15) {
    return db.formatPhoneNumber(phoneRaw);
  }

  return rawId;
}

console.log('Resolving 48438842552421:', resolveMention('48438842552421'));
console.log('Resolving 15449064493214:', resolveMention('15449064493214'));
console.log('Resolving 918863943053:', resolveMention('918863943053'));
