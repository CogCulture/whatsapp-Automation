const db = require('./server/db.cjs');

function resolveMention(rawId) {
  // Check contacts table by jid directly first
  const lidJid = `${rawId}@lid`;
  const contact = db.db.prepare('SELECT name, notify, phone FROM contacts WHERE jid = ? OR jid = ? OR lid = ? OR phone = ?').get(lidJid, `${rawId}@s.whatsapp.net`, rawId, rawId);
  if (contact?.name && contact.name.trim()) return contact.name.trim();
  if (contact?.notify && contact.notify.trim()) return contact.notify.trim();

  // If LID, resolve to phone
  const phoneJid = db.resolveLidToPhone(lidJid);
  const phoneRaw = phoneJid.includes('@') ? phoneJid.split('@')[0] : rawId;

  // Check contacts with resolved phone
  const contact2 = db.db.prepare('SELECT name, notify FROM contacts WHERE jid = ? OR phone = ?').get(phoneJid, phoneRaw);
  if (contact2?.name && contact2.name.trim()) return contact2.name.trim();
  if (contact2?.notify && contact2.notify.trim()) return contact2.notify.trim();

  // Return formatted phone number
  if (phoneRaw && phoneRaw.length >= 10 && phoneRaw.length <= 15) {
    return db.formatPhoneNumber(phoneRaw);
  }

  return rawId;
}

console.log('Resolving 15449064493214:', resolveMention('15449064493214'));
console.log('Resolving 48438842552421:', resolveMention('48438842552421'));
