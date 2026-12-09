const db = require('./server/db.cjs');

const sonal = db.db.prepare("SELECT * FROM contacts WHERE lid LIKE '%193604274360369%' OR jid LIKE '%193604274360369%' OR phone LIKE '%7903769673%'").all();
console.log('Sonal in contacts table:', sonal);

const chat = db.db.prepare("SELECT * FROM chats WHERE jid LIKE '%193604274360369%'").all();
console.log('Sonal in chats table:', chat);
