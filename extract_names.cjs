const db = require('./server/db.cjs');

const rows = db.db.prepare(`
  SELECT DISTINCT chat_jid, sender 
  FROM messages 
  WHERE sender != 'Me' AND sender != 'Group Member' AND sender NOT LIKE '+%' AND sender NOT LIKE '%@%'
    AND length(sender) > 1 AND sender NOT GLOB '[0-9]*'
`).all();

console.log('Unique sender names found across messages:', rows.length);
rows.slice(0, 30).forEach(r => console.log(r.chat_jid, '-->', r.sender));
