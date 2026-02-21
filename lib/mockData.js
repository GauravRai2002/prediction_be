/**
 * mockData.js
 * ─────────────────────────────────────────────────────────────────────────────
 * Generates realistic synthetic order book data for both Polymarket and Kalshi.
 *
 * Used automatically when API credentials are absent or a connection fails.
 * The mock simulates live market behaviour:
 *   - An initial snapshot is produced around a configurable mid-price.
 *   - Each tick slightly mutates prices and sizes so the UI feels alive.
 *
 * ADDING REAL DATA LATER:
 *   This module is never called when both venue connections are live.
 *   Simply set KALSHI_API_KEY / POLYMARKET_TOKEN_ID in .env and restart —
 *   the real clients take over automatically.
 * ─────────────────────────────────────────────────────────────────────────────
 */

'use strict';

// ── Configuration ────────────────────────────────────────────────────────────

// Mid-market price for the YES outcome (0–1).
// Represents roughly "55 cents on the dollar" probability.
const BASE_MID = 0.55;

// Number of price levels to generate on each side of the book.
const LEVELS = 8;

// Tick size — minimum price increment, matching Polymarket's USDC tick.
const TICK = 0.01;

// ── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Returns a random float between [min, max].
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function rand(min, max) {
  return min + Math.random() * (max - min);
}

/**
 * Rounds a price to the nearest tick and clamps it to [0.01, 0.99].
 * @param {number} price
 * @returns {number}
 */
function snapPrice(price) {
  return Math.min(0.99, Math.max(0.01, Math.round(price / TICK) * TICK));
}

/**
 * Generates one side of an order book (bids or asks) for a given venue.
 *
 * @param {number} startPrice  - Price of the best level (closest to mid).
 * @param {number} direction   - +1 for asks (prices rise away from mid),
 *                               -1 for bids (prices fall away from mid).
 * @param {string} venue       - 'polymarket' | 'kalshi' — used to vary sizes.
 * @returns {Array<{price: number, size: number, venue: string}>}
 */
function generateLevels(startPrice, direction, venue) {
  const levels = [];
  for (let i = 0; i < LEVELS; i++) {
    const price = snapPrice(startPrice + direction * i * TICK);
    // Deeper levels have more size (liquidity is thicker away from mid).
    const baseSize = rand(50, 400) * (1 + i * 0.3);
    const size = Math.round(baseSize);
    levels.push({ price: parseFloat(price.toFixed(2)), size, venue });
  }
  return levels;
}

/**
 * Builds a complete order book snapshot for a single venue.
 *
 * @param {string} venue       - 'polymarket' | 'kalshi'
 * @param {number} midOffset   - Small offset applied to the mid-price so the
 *                               two venues quote slightly differently (realistic).
 * @param {number} [customMid] - Override the default BASE_MID (used to align
 *                               mock Kalshi book with a live Polymarket mid).
 * @returns {{ bids: Array, asks: Array }}
 */
function buildVenueSnapshot(venue, midOffset = 0, customMid) {
  const mid = snapPrice((customMid !== undefined ? customMid : BASE_MID) + midOffset);
  const bestBid = snapPrice(mid - TICK);
  const bestAsk = snapPrice(mid + TICK);

  return {
    bids: generateLevels(bestBid, -1, venue), // descending from best bid
    asks: generateLevels(bestAsk, +1, venue), // ascending from best ask
  };
}

// ── Public API ───────────────────────────────────────────────────────────────

/**
 * Returns a full snapshot of mock order books for both venues.
 * Call once on startup to initialise the aggregator state.
 *
 * @param {number} [midPrice] - Optional mid-price override for both venues.
 *   Pass the live Polymarket midPrice so mock Kalshi aligns with real data.
 * @returns {{ polymarket: {bids, asks}, kalshi: {bids, asks} }}
 */
function getMockSnapshot(midPrice) {
  return {
    // Polymarket quotes slightly tighter (well-established venue, more liquidity)
    polymarket: buildVenueSnapshot('polymarket', 0, midPrice),
    // Kalshi quotes at a slight premium (smaller venue, wider spread)
    kalshi: buildVenueSnapshot('kalshi', 0.005, midPrice),
  };
}

/**
 * Randomly mutates one order book snapshot to simulate a live tick.
 * Prices drift slightly and sizes change, but the book remains valid
 * (bids < asks, all prices within [0.01, 0.99]).
 *
 * @param {{ bids: Array, asks: Array }} book - The book to mutate (in place).
 * @param {string} venue
 * @returns {{ bids: Array, asks: Array }} - The mutated book (same reference).
 */
function tickVenueBook(book, venue) {
  const mutateLevel = (level) => {
    // Small random walk on price (±1 tick, 30 % chance)
    const priceDrift = Math.random() < 0.3 ? (Math.random() < 0.5 ? TICK : -TICK) : 0;
    // Size noise ±10 %
    const sizeDrift = Math.round(level.size * rand(-0.1, 0.1));
    return {
      price: snapPrice(level.price + priceDrift),
      size: Math.max(10, level.size + sizeDrift),
      venue,
    };
  };

  book.bids = book.bids.map(mutateLevel).sort((a, b) => b.price - a.price);
  book.asks = book.asks.map(mutateLevel).sort((a, b) => a.price - b.price);

  // Ensure best bid < best ask (no crossed book)
  if (book.bids[0] && book.asks[0] && book.bids[0].price >= book.asks[0].price) {
    book.asks[0].price = snapPrice(book.bids[0].price + TICK);
  }

  return book;
}

module.exports = { getMockSnapshot, tickVenueBook };
