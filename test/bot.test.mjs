import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Bot, weight, contractSymbol } from '../node/bot.mjs';
import { computeBindNonce } from '../node/bind.mjs';

const NOW = Date.parse('2026-12-27T12:00:00Z');
const symbol = 'EXAMPLE_YES.POLYMARKET';
function fixture({ equity = 10000, positions = [], fills = [], price = 0.5, picks = [symbol] } = {}) {
  const bot = new Bot({ CT_API_KEY: 'dummy', RACE_COMMIT8: 'abcdef12', DRY_RUN: '1', ONCE: '1' });
  bot.save = async () => {};
  bot.api = async (path) => {
    assert.equal(path, '/v1/account');
    return { equity: String(equity) };
  };
  bot.pages = async (path) => path === '/v1/positions' ? positions : fills;
  bot.picks = async () => { bot.state.picks = picks; };
  bot.lookup = async () => [];
  bot.books = async (symbols) => new Map(symbols.map((s) => [s, { price, spread: 0.02 }]));
  return bot;
}
const log = () => ({ orders: [] });

test('signal warm-up, flat dead zone, positive clamp and long-only negative', () => {
  assert.equal(weight(Array(11).fill(0.5)), null);
  assert.equal(weight(Array(12).fill(0.5)), 0);
  assert.equal(weight([...Array(8).fill(0.4), ...Array(4).fill(0.6)]), 0.05);
  assert.equal(weight([...Array(8).fill(0.6), ...Array(4).fill(0.4)]), 0);
  const history = [...Array(8).fill(0.5), ...Array(4).fill(0.51)];
  const slow = history.reduce((a, b) => a + b) / 12;
  assert.ok(Math.abs(weight(history) - ((0.51 - slow) / slow) * 25 * 0.05) < 1e-12);
});

test('starter entry uses 2% equity, qty and attributed ID; only once per contract', async () => {
  const bot = fixture();
  const first = log();
  await bot.step(first, NOW);
  assert.equal(first.orders.length, 1);
  assert.equal(first.orders[0].qty, '400.00');
  assert.equal(first.orders[0].client_order_id, 'mf1.abcdef12.1');
  assert.equal(first.orders[0].asset_class, 'prediction');
  assert.equal(first.orders[0].type, 'market');
  assert.equal(first.orders[0].time_in_force, 'gtc');
  const second = log();
  await bot.step(second, NOW + 300000);
  assert.equal(second.orders.length, 0);
});

test('ten window fills disable starter entries; outside-window fills do not', async () => {
  const fills = Array.from({ length: 10 }, () => ({ symbol, created_at: '2026-12-27T01:00:00Z' }));
  const a = log();
  await fixture({ fills }).step(a, NOW);
  assert.equal(a.orders.length, 0);
  const b = log();
  await fixture({ fills: fills.map((f) => ({ ...f, created_at: '2026-12-25T01:00:00Z' })) }).step(b, NOW);
  assert.equal(b.orders.length, 1);
});

test('starter prices outside fair range and tiny accounts skip orders', async () => {
  for (const options of [{ price: 0.3 }, { equity: 100 }]) {
    const result = log();
    await fixture(options).step(result, NOW);
    assert.equal(result.orders.length, 0);
  }
});

test('warm-up exposure breach generates capped risk reduction, not buys', async () => {
  const bot = fixture({ positions: [{ symbol, qty: '12000' }] });
  const result = log();
  await bot.step(result, NOW);
  assert.equal(result.orders.length, 1);
  assert.equal(result.orders[0].side, 'sell');
  assert.equal(result.orders[0].qty, '4000.00');
  assert.equal(Number(result.orders[0].qty) * 0.5, 10000 * 0.2);
});

test('gross budget includes every held contract and does not assume sells filled', async () => {
  const positions = [{ symbol: 'OTHER_YES.POLYMARKET', qty: '7990' }];
  const result = log();
  await fixture({ positions }).step(result, NOW);
  const buys = result.orders.filter((o) => o.side === 'buy');
  assert.ok(buys.reduce((sum, o) => sum + Number(o.qty) * 0.5, 0) <= 5);
});

test('equity stop persists pause and sends exact full close quantity', async () => {
  const bot = fixture({ equity: 9700, positions: [{ symbol, qty: '123.456789' }] });
  bot.state.peak = 10000;
  const result = log();
  await bot.step(result, NOW);
  assert.equal(bot.state.pauseUntil, NOW + 3600000);
  assert.equal(bot.state.liquidating, true);
  assert.equal(result.orders[0].side, 'sell');
  assert.equal(result.orders[0].qty, '123.456789');
});

test('deadline blocks buys, allows sells; outside race blocks everything', async () => {
  const cutoff = Date.parse('2027-01-02T20:01:00Z');
  const a = log();
  await fixture().step(a, cutoff);
  assert.equal(a.orders.length, 0);
  const b = log();
  await fixture({ positions: [{ symbol, qty: '1000' }], picks: [] }).step(b, cutoff);
  assert.equal(b.orders[0].side, 'sell');
  const c = log();
  await fixture().step(c, Date.parse('2027-01-03T00:00:00Z'));
  assert.equal(c.orders.length, 0);
});

test('dry-run order path cannot POST even if called directly', async () => {
  const bot = new Bot({ CT_API_KEY: 'dummy', RACE_COMMIT8: 'abcdef12', DRY_RUN: '1' });
  assert.throws(() => bot.api('/v1/orders', { method: 'POST' }), /DRY_RUN/);
});

test('sequence is saved before sending, with a new ID after failure', async () => {
  const bot = fixture();
  bot.dry = false;
  const events = [];
  bot.save = async () => { events.push(`save:${bot.state.seq}`); };
  bot.api = async (_path, init) => {
    events.push(JSON.parse(init.body).client_order_id);
    throw new Error('ambiguous timeout');
  };
  await assert.rejects(bot.order(symbol, 'buy', '1.00', log()), /timeout/);
  await assert.rejects(bot.order(symbol, 'buy', '1.00', log()), /timeout/);
  assert.deepEqual(events, ['save:1', 'mf1.abcdef12.1', 'save:2', 'mf1.abcdef12.2']);
});

test('missing held price fails closed', async () => {
  const bot = fixture({ positions: [{ symbol, qty: '100' }] });
  bot.books = async () => new Map();
  await assert.rejects(bot.step(log(), NOW), /Missing held price/);
});

test('daily selection supports bare instruments and liquidity ranking', async () => {
  const bot = fixture();
  bot.picks = Bot.prototype.picks;
  bot.pages = Bot.prototype.pages;
  const symbols = ['B_YES.POLYMARKET', 'A_YES.POLYMARKET', 'C_YES.POLYMARKET'];
  let requests = 0;
  bot.api = async () => { requests++; return symbols.map((s) => ({ symbol: s, tradable: true, close_only: false })); };
  bot.lookup = async () => symbols.map((s, i) => ({ symbol: s, volume: i === 2 ? 20 : 10, endsAt: NOW + 9 * 86400000 }));
  await bot.picks(NOW);
  assert.deepEqual(bot.state.picks, [symbols[2], symbols[1], symbols[0]]);
  await bot.picks(NOW + 300000);
  assert.equal(requests, 1);
});

test('symbol mapping is deterministic and length bounded', () => {
  assert.equal(contractSymbol('example-market', '123'), 'EXAMPLE_MARKET_YES.POLYMARKET');
  const long = contractSymbol('very-long-market-'.repeat(10), '123');
  assert.ok(long.length <= 64);
  assert.match(long, /_[A-F0-9]{8}_YES\.POLYMARKET$/);
});

test('bind nonce matches independent binary-string base32 encoding', () => {
  const text = 'makefun predicted bind v1\npredicted-predictions-week-01\naccount\nagent';
  const bits = [...createHash('sha256').update(text).digest()].map((b) => b.toString(2).padStart(8, '0')).join('');
  let expected = '';
  for (let i = 0; i < 200; i += 5) expected += 'abcdefghijklmnopqrstuvwxyz234567'[parseInt(bits.slice(i, i + 5), 2)];
  assert.equal(computeBindNonce('predicted-predictions-week-01', 'account', 'agent'), 'mf1:' + expected);
});
