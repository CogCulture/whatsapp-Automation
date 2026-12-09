const db = require('./server/db.cjs');

// Find all distinct chat_jid and sender where sender is a real person name (letters, not Me, not Group Member, not pure numbers, not phone)
const candidates = db.db.prepare(`
  SELECT chat_jid, sender, count(*) as count
  FROM messages
  WHERE sender != 'Me' 
    AND sender != 'Group Member' 
    AND sender NOT LIKE '+%' 
    AND sender NOT LIKE '%@%'
    AND sender NOT GLOB '[0-9]*'
    AND length(trim(sender)) > 1
    AND sender != 'Group Chat'
  GROUP BY chat_jid, sender
  ORDER BY count DESC
`).all();

console.log('Candidates found:', candidates);

let updated = 0;
for (const c of candidates) {
  // Check if chat is a group or direct
  const chat = db.db.prepare('SELECT * FROM chats WHERE jid = ?').get(c.chat_jid);
  if (chat && !c.chat_jid.endsWith('@g.us')) {
    console.log(`Updating chat ${chat.name} (${chat.jid}) to real name -> ${c.sender}`);
    db.db.prepare('UPDATE chats SET name = ? WHERE jid = ?').run(c.sender, c.chat_jid);
    db.db.prepare(`
      INSERT OR REPLACE INTO contacts (jid, name, notify, phone, lid)
      VALUES (?, ?, ?, ?, ?)
    `).run(c.chat_jid, c.sender, c.sender, null, c.chat_jid.split('@')[0]);
    updated++;
  }
}
console.log('Total direct chats updated with real names:', updated);
