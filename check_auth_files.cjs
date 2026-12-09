const fs = require('fs');
const path = require('path');

const authDir = path.join(__dirname, 'baileys_auth_info');
const files = fs.readdirSync(authDir);
console.log('Total files in baileys_auth_info:', files.length);

const types = {};
files.forEach(f => {
  const prefix = f.split('-')[0];
  types[prefix] = (types[prefix] || 0) + 1;
});
console.log('File type counts:', types);
