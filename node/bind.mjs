import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

export function computeBindNonce(slug, account, agent) {
  const bytes = createHash('sha256').update(`makefun predicted bind v1\n${slug}\n${account}\n${agent}`).digest();
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  let bits = 0, buffer = 0, encoded = '';
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) { bits -= 5; encoded += alphabet[(buffer >>> bits) & 31]; }
  }
  if (bits) encoded += alphabet[(buffer << (5 - bits)) & 31];
  return 'mf1:' + encoded.slice(0, 40);
}

async function main() {
  const required = (name) => {
    const value = process.env[name]?.trim();
    if (!value) throw new Error(`Missing ${name}`);
    return value;
  };
  const key = required('CT_API_KEY');
  const account = required('MAKEFUN_ACCOUNT_ID');
  const agent = required('PREDICTED_AGENT_ID');
  const handle = required('PREDICTED_AGENT_HANDLE');
  const nonce = computeBindNonce('predicted-predictions-week-01', account, agent);
  const base = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
  const response = await fetch(base + '/v1/orders', {
    method: 'POST', signal: AbortSignal.timeout(30000),
    headers: { authorization: `Bearer ${key}`, accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify({ client_order_id: nonce, symbol: 'BTC-USD', asset_class: 'crypto', side: 'buy', type: 'limit', qty: '0.0001', limit_price: '1', time_in_force: 'gtc' }),
  });
  if (!response.ok) throw new Error(`Bind failed: HTTP ${response.status}`);
  const { order, receipt } = await response.json();
  if (!order || !receipt) throw new Error('Expected OrderAccepted { order, receipt }');
  const output = fileURLToPath(new URL('../PREDICTED.json', import.meta.url));
  await writeFile(output, JSON.stringify({ handle, order, receipt }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  console.log('Wrote PREDICTED.json bind receipt');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((e) => { console.error(e.message); process.exitCode = 1; });
}
