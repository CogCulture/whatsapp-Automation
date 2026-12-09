const db = require('./server/db.cjs');

const rows = db.db.prepare("SELECT id, text FROM messages WHERE text LIKE '%@%' LIMIT 20").all();
console.log('Sample messages with @:');
const mentions = new Set();
rows.forEach(r => {
  const matches = r.text.match(/@([0-9]{8,20})/g);
  if (matches) {
    matches.forEach(m => mentions.add(m.slice(1)));
    console.log(r.text);
  }
});
console.log('Mentions IDs found:', Array.from(mentions));
