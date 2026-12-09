const db = require('./server/db.cjs');

const msgs = db.db.prepare(`
  SELECT id, chat_jid, sender, text, timestamp, from_me 
  FROM messages 
  WHERE chat_jid = '919999803871-1605014333@g.us'
  ORDER BY timestamp DESC 
  LIMIT 20
`).all();

console.log('Sample group messages:');
msgs.forEach(m => console.log({ sender: m.sender, text: m.text.slice(0, 50), from_me: m.from_me }));
