// Standalone connectivity check — verifies Keycloak auth, charger discovery,
// and the live WebSocket state feed WITHOUT running Homebridge.
//
// Usage:
//   npm run build
//   HYPERVOLT_EMAIL='you@example.com' HYPERVOLT_PASSWORD='secret' node scripts/test-connect.mjs
//
// It will list your chargers, connect to the first one (or CHARGER_ID if set),
// print state updates for ~30s, then exit. It does NOT send any commands.

import { HypervoltClient } from '../dist/hypervoltClient.js';

const email = process.env.HYPERVOLT_EMAIL;
const password = process.env.HYPERVOLT_PASSWORD;
if (!email || !password) {
  console.error('Set HYPERVOLT_EMAIL and HYPERVOLT_PASSWORD env vars.');
  process.exit(1);
}

// Minimal Homebridge-style logger.
const log = {
  info: (...a) => console.log('[info]', ...a),
  warn: (...a) => console.log('[warn]', ...a),
  error: (...a) => console.log('[error]', ...a),
  debug: (...a) => console.log('[debug]', ...a),
};

const client = new HypervoltClient(email, password, log);

const chargers = await client.listChargers();
console.log('Chargers found:', chargers);
if (chargers.length === 0) {
  process.exit(1);
}

const target = process.env.CHARGER_ID
  ? chargers.find((c) => c.id === process.env.CHARGER_ID)
  : chargers[0];
console.log('Connecting to:', target);

client.on('ready', (state) => console.log('READY, first state:', state));
client.on('update', (state) => console.log('UPDATE:', state));

await client.connect(target.id);

setTimeout(() => {
  console.log('Done. Closing.');
  client.close();
  process.exit(0);
}, 30_000);
