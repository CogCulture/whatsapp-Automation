const { spawn } = require('node:child_process');
const path = require('node:path');

console.log('🚀 Starting WAutomate (WhatsApp Baileys Service + SQLite + Next.js UI)...');

// 1. Start WhatsApp Service & Database (Port 3001)
const serverProc = spawn(process.execPath, [path.join(__dirname, 'server', 'wa-service.cjs')], {
  stdio: 'inherit',
  env: process.env
});

// 2. Start Next.js Frontend (Port 3000)
const nextBin = path.join(__dirname, 'web', 'node_modules', 'next', 'dist', 'bin', 'next');
const webProc = spawn(process.execPath, [nextBin, 'start', '-p', '3000'], {
  cwd: path.join(__dirname, 'web'),
  stdio: 'inherit',
  env: process.env
});

function cleanup() {
  console.log('\n🛑 Shutting down WAutomate...');
  serverProc.kill('SIGINT');
  webProc.kill('SIGINT');
  process.exit(0);
}

process.on('SIGINT', cleanup);
process.on('SIGTERM', cleanup);
