import { createHash } from 'node:crypto';
import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const START = Date.parse('2026-12-26T23:47:00Z');
const END = Date.parse('2027-01-02T23:47:00Z');
const BUY_END = Date.parse('2027-01-02T20:00:00Z');
const DAY = 86400000;
const SUFFIX = '_YES.POLYMARKET';
const list = (doc) => {
  const rows = Array.isArray(doc) ? doc : doc?.items;
  if (!Array.isArray(rows)) throw new Error('Expected array or items list');
  return rows;
};
const validPrice = (p) => Number.isFinite(p) && p > 0 && p < 1;
const floorQty = (n) => (Math.floor(n * 100 + 1e-9) / 100).toFixed(2);
const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
export function weight(history) {
  if (history.length < 12) return null;
  const slow = mean(history.slice(-12));
  const rel = (mean(history.slice(-4)) - slow) / slow;
  return Math.abs(rel) < 0.004 ? 0 : Math.max(0, Math.min(1, rel * 25)) * 0.05;
}

export function contractSymbol(slug, token) {
  let name = slug.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
  const room = 64 - SUFFIX.length;
  if (name.length > room) {
    const hash = createHash('sha256').update(`${name}:${token}`).digest('hex').slice(0, 8).toUpperCase();
    name = `${name.slice(0, room - 9).replace(/_$/, '')}_${hash}`;
  }
  return name + SUFFIX;
}

async function json(url, init = {}) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
  return res.json();
}

export class Bot {
  constructor(env = process.env) {
    this.key = env.CT_API_KEY;
    this.commit = env.RACE_COMMIT8?.toLowerCase();
    if (!this.key || !/^[0-9a-f]{8}$/.test(this.commit ?? '')) throw new Error('CT_API_KEY and an eight-hex RACE_COMMIT8 are required');
    this.base = (env.PREDICTED_API_URL || env.CT_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
    this.path = resolve(env.BOT_STATE || fileURLToPath(new URL('../bot-state.json', import.meta.url)));
    this.poll = Number(env.POLL_INTERVAL_SEC || 300);
    if (!Number.isFinite(this.poll) || this.poll <= 0) throw new Error('Invalid POLL_INTERVAL_SEC');
    this.dry = env.DRY_RUN === '1';
    this.once = env.ONCE === '1';
    this.history = new Map();
    this.contracts = new Map();
    this.nextLookup = 0;
    this.state = { seq: 0, peak: 0, pauseUntil: 0, day: '', picks: [], entered: [], liquidating: false };
  }
  api(path, init = {}) {
    if (this.dry && init.method === 'POST') throw new Error('DRY_RUN blocks authenticated POST');
    return json(this.base + path, { ...init, headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${this.key}` } });
  }
  async load() {
    try { this.state = JSON.parse(await readFile(this.path, 'utf8')); }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (!Number.isSafeInteger(this.state.seq) || this.state.seq < 0 || !Array.isArray(this.state.picks) || !Array.isArray(this.state.entered) || !Number.isFinite(this.state.peak) || !Number.isFinite(this.state.pauseUntil)) throw new Error('Invalid state; refusing to reset order IDs');
  }
  async save() {
    await mkdir(dirname(this.path), { recursive: true });
    await writeFile(this.path + '.tmp', JSON.stringify(this.state) + '\n', { mode: 0o600 });
    await rename(this.path + '.tmp', this.path);
  }
  async pages(path) {
    const rows = [];
    const seen = new Set();
    let cursor = '';
    do {
      const page = await this.api(path + (path.includes('?') ? '&' : '?') + 'limit=500' + (cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''));
      rows.push(...list(page));
      cursor = page.has_more ? page.next_cursor : '';
      if (page.has_more && (!cursor || seen.has(cursor))) throw new Error('Invalid pagination cursor');
      seen.add(cursor);
    } while (cursor);
    return rows;
  }
  async lookup(symbols) {
    const wanted = new Set(symbols);
    const found = new Map();
    const array = (v) => Array.isArray(v) ? v : JSON.parse(v || '[]');
    for (let offset = 0; offset < 500 && found.size < wanted.size; offset += 100) {
      const markets = list(await json(`https://gamma-api.polymarket.com/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=100&offset=${offset}`));
      for (const m of markets) {
        const tokens = array(m.version === 'v2' ? m.positionIds : m.clobTokenIds);
        if (!m.slug || tokens.length !== 2) continue;
        const symbol = contractSymbol(m.slug, tokens[0]);
        if (wanted.has(symbol)) found.set(symbol, { symbol, token: tokens[0], endsAt: Date.parse(m.endDate), volume: Number(m.volume24hr ?? m.liquidity) || 0 });
      }
      if (markets.length < 100) break;
    }
    for (const [s, c] of found) this.contracts.set(s, c);
    return [...found.values()];
  }
  async books(symbols) {
    const contracts = symbols.map((s) => this.contracts.get(s)).filter(Boolean);
    if (!contracts.length) return new Map();
    const docs = list(await json('https://clob.polymarket.com/books', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(contracts.map((c) => ({ token_id: c.token }))) }));
    const result = new Map();
    for (const c of contracts) {
      const doc = docs.find((d) => String(d.asset_id) === String(c.token));
      const bid = Math.max(...(doc?.bids ?? []).map((l) => Number(l.price)));
      const ask = Math.min(...(doc?.asks ?? []).map((l) => Number(l.price)));
      if (validPrice(bid) && validPrice(ask) && bid <= ask) result.set(c.symbol, { price: (bid + ask) / 2, spread: ask - bid });
    }
    return result;
  }
  async picks(now) {
    const day = new Date(now).toISOString().slice(0, 10);
    if (this.state.day === day) return;
    const instruments = await this.pages('/v1/instruments?asset_class=prediction&resolution_status=open');
    const symbols = instruments.filter((i) => i.tradable && !i.close_only && i.symbol?.endsWith(SUFFIX)).map((i) => i.symbol);
    const candidates = (await this.lookup(symbols)).filter((c) => c.endsAt >= now + 8 * DAY).sort((a, b) => b.volume - a.volume || a.symbol.localeCompare(b.symbol));
    const books = await this.books(candidates.map((c) => c.symbol));
    this.state.picks = candidates.filter((c) => {
      const b = books.get(c.symbol);
      return b && b.price >= 0.15 && b.price <= 0.85 && b.spread <= 0.05;
    }).slice(0, 8).map((c) => c.symbol);
    this.state.day = day;
    await this.save();
  }
  async order(symbol, side, qty, log) {
    if (!(Number(qty) > 0)) return false;
    this.state.seq += 1;
    if (!Number.isSafeInteger(this.state.seq)) throw new Error('Sequence exhausted');
    await this.save(); // Reserve before sending, even on rejection or network ambiguity.
    const request = { client_order_id: `mf1.${this.commit}.${this.state.seq}`, symbol, asset_class: 'prediction', side, type: 'market', qty, time_in_force: 'gtc' };
    if (this.dry) { log.orders.push({ dryRun: true, ...request }); return true; }
    try {
      const accepted = await this.api('/v1/orders', { method: 'POST', body: JSON.stringify(request) });
      if (!accepted.order || !accepted.receipt) throw new Error('Missing order receipt');
      log.orders.push({ ...request, status: accepted.order.status });
      return true;
    } catch (e) {
      log.orders.push({ symbol, side, error: e.message });
      // Do not spend a possibly accepted order's budget again this tick.
      throw e;
    }
  }
  async step(log, now = Date.now()) {
    const [account, rawPositions, fills] = await Promise.all([this.api('/v1/account'), this.pages('/v1/positions'), this.pages('/v1/fills')]);
    const equity = Number(account.equity);
    if (!Number.isFinite(equity) || equity <= 0) throw new Error('Invalid account equity');
    log.equity = equity;
    const positions = rawPositions.map((p) => ({ ...p, qtyText: String(p.qty), qty: Number(p.qty) }));
    if (positions.some((p) => !Number.isFinite(p.qty) || p.qty < 0 || (p.qty > 0 && !p.symbol?.endsWith(SUFFIX)))) throw new Error('Unexpected position; refusing to trade');
    const held = positions.filter((p) => p.qty > 0);
    const windowFills = fills.filter((f) => {
      const at = Date.parse(f.filled_at ?? f.created_at ?? f.timestamp);
      return at >= START && at <= END && (f.asset_class === 'prediction' || f.symbol?.endsWith(SUFFIX));
    }).length;
    for (const p of held) if (!this.state.entered.includes(p.symbol)) this.state.entered.push(p.symbol);
    this.state.peak = Math.max(this.state.peak, equity);
    if (equity < this.state.peak * 0.98 && now >= this.state.pauseUntil) {
      this.state.pauseUntil = now + 3600000;
      this.state.liquidating = true;
    }
    if (!held.length) this.state.liquidating = false;
    await this.save();
    if (now < START || now >= END) { log.note = 'Outside race window'; return; }
    // Liquidation does not depend on daily market discovery succeeding.
    if (!this.state.liquidating) await this.picks(now);
    log.picks = this.state.picks;
    const symbols = [...new Set([...held.map((p) => p.symbol), ...this.state.picks])];
    const unknown = symbols.filter((s) => !this.contracts.has(s));
    if (unknown.length && now >= this.nextLookup) { await this.lookup(unknown); this.nextLookup = now + 900000; }
    const books = await this.books(symbols);
    const values = new Map();
    for (const p of held) {
      const price = books.get(p.symbol)?.price;
      if (!validPrice(price)) throw new Error(`Missing held price for ${p.symbol}; cannot enforce exposure`);
      values.set(p.symbol, p.qty * price);
    }
    const gross = [...values.values()].reduce((a, b) => a + b, 0);
    const overCap = gross > equity * 0.4;
    const plans = [];
    for (const symbol of symbols) {
      const price = books.get(symbol)?.price;
      if (!validPrice(price)) continue;
      const previous = this.history.get(symbol);
      const history = previous && now - previous.at <= this.poll * 4000 ? previous.samples : [];
      history.push(price);
      if (history.length > 12) history.shift();
      this.history.set(symbol, { at: now, samples: history });
      const pos = held.find((p) => p.symbol === symbol);
      const value = values.get(symbol) || 0;
      const signal = weight(history);
      let target = signal === null ? value : equity * signal;
      if (!this.state.picks.includes(symbol)) target = 0;
      if (!pos && !this.state.entered.includes(symbol) && this.state.picks.includes(symbol) && windowFills < 10 && price >= 0.35 && price <= 0.65) target = equity * 0.02;
      if (this.state.liquidating || now < this.state.pauseUntil) target = 0;
      // Price appreciation can breach the cap even while the signal warms up.
      if (overCap) target = Math.min(target, value * (equity * 0.4 / gross));
      const delta = target - value;
      if (!this.state.liquidating && !overCap && Math.abs(delta) < Math.max(25, equity * 0.002)) continue;
      plans.push({ symbol, price, pos, value, target, delta });
    }
    // Sells first, but do not assume an accepted sell has already released cash/exposure.
    plans.sort((a, b) => a.delta - b.delta);
    let buyBudget = Math.max(0, equity * 0.4 - gross);
    for (const p of plans) {
      const side = p.delta > 0 ? 'buy' : 'sell';
      if (side === 'buy' && (now >= BUY_END || now < this.state.pauseUntil || this.state.liquidating)) continue;
      const notional = Math.min(Math.abs(p.delta), equity * 0.2, side === 'buy' ? buyBudget : Infinity);
      if (!(notional > 0)) continue;
      const fullClose = side === 'sell' && p.target === 0 && p.value <= equity * 0.2;
      const qty = fullClose ? p.pos.qtyText : floorQty(Math.min(side === 'sell' ? p.pos.qty : Infinity, notional / p.price));
      if (await this.order(p.symbol, side, qty, log)) {
        if (side === 'buy') {
          buyBudget -= Number(qty) * p.price;
          if (!this.state.entered.includes(p.symbol)) this.state.entered.push(p.symbol);
          await this.save();
        }
      }
    }
  }
  async run() {
    await this.load();
    do {
      const log = { time: new Date().toISOString(), equity: null, picks: this.state.picks, orders: [] };
      try { await this.step(log); } catch (e) { log.error = e.message; }
      console.log(JSON.stringify(log));
      if (this.once) break;
      await new Promise((r) => setTimeout(r, this.poll * 1000));
    } while (true);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  new Bot().run().catch((e) => { console.error(e.message); process.exitCode = 1; });
}
