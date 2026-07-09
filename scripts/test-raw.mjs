// Raw diagnostic: dumps EVERY frame from both the /sync and /session/in-progress
// sockets, so we can see exactly what the charger sends (esp. while charging).
//
//   npm run build
//   HYPERVOLT_EMAIL='you@example.com' HYPERVOLT_PASSWORD='secret' node scripts/test-raw.mjs
//
// Run it while the car is actively charging. Let it run ~90s. It sends no commands.

import { HypervoltClient } from '../dist/hypervoltClient.js';

const email = process.env.HYPERVOLT_EMAIL;
const password = process.env.HYPERVOLT_PASSWORD;
if (!email || !password) {
  console.error('Set HYPERVOLT_EMAIL and HYPERVOLT_PASSWORD env vars.');
  process.exit(1);
}

const log = {
  info: (...a) => console.log('[info]', ...a),
  warn: (...a) => console.log('[warn]', ...a),
  error: (...a) => console.log('[error]', ...a),
  debug: (...a) => console.log('[debug]', ...a),
};

const ts = () => new Date().toISOString().slice(11, 23);
const client = new HypervoltClient(email, password, log);

const chargers = await client.listChargers();
console.log('Chargers:', chargers);
if (!chargers.length) process.exit(1);
const target = process.env.CHARGER_ID
  ? chargers.find((c) => c.id === process.env.CHARGER_ID)
  : chargers[0];
console.log('Connecting to:', target);

client.on('raw', (socket, raw) => {
  console.log(`${ts()}  <${socket.toUpperCase()}>  ${raw}`);
});
client.on('ready', (s) => console.log(`${ts()}  READY parsed:`, s));
client.on('update', (s) => console.log(`${ts()}  UPDATE parsed:`, s));

await client.connect(target.id);

setTimeout(() => {
  console.log('Done (90s). Closing.');
  client.close();
  process.exit(0);
}, 90_000);
