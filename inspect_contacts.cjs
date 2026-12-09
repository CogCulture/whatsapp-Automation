const db = require('./server/db.cjs');

const totalContacts = db.db.prepare('SELECT count(*) as c FROM contacts').get().c;
const withName = db.db.prepare('SELECT count(*) as c FROM contacts WHERE name IS NOT NULL').get().c;
const withNotify = db.db.prepare('SELECT count(*) as c FROM contacts WHERE notify IS NOT NULL').get().c;
console.log('Total contacts:', totalContacts, 'withName:', withName, 'withNotify:', withNotify);

// Also check messages table: how many distinct senders or push names exist?
const senders = db.db.prepare(`
  SELECT sender, count(*) as count 
  FROM messages 
  WHERE sender != 'Me' AND sender != 'Group Member' AND sender NOT LIKE '+%' AND sender NOT LIKE '%@%'
  GROUP BY sender 
  ORDER BY count DESC 
  LIMIT 20
`).all();
console.log('Top real sender names from messages:', senders);

// Check chats: how many have names that are letters vs numbers?
const chatRows = db.db.prepare('SELECT name, jid FROM chats WHERE name IS NOT NULL').all();
const letterNames = chatRows.filter(c => /[a-zA-Z]/.test(c.name) && !c.name.includes('@') && c.name !== 'Group Chat');
const numberNames = chatRows.filter(c => !/[a-zA-Z]/.test(c.name) || c.name.startsWith('+'));
console.log('Chats with letter names:', letterNames.length, 'Chats with numbers/phone:', numberNames.length);
console.log('Sample letter named chats:', letterNames.slice(0, 15).map(c => ({ name: c.name, jid: c.jid })));
