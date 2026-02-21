/**
 * aggregator.js
 * ─────────────────────────────────────────────────────────────────────────────
 * Combines order book data from Polymarket and Kalshi into a single merged
 * view that the frontend can display.
 *
 * Design decisions:
 *  - Each venue's book is kept separate and merged on read, so per-venue views
 *    stay accurate even when one venue is stale.
 *  - Price levels from the same venue at the same price are aggregated (summed).
 *  - Price levels from different venues at the same price are merged and labelled
 *    "both" so the UI can show combined depth while still attributing liquidity.
 *  - Prices are always in dollars [0.00 – 1.00] regardless of source format.
 *  - We track a `lastUpdated` timestamp per venue so the frontend can warn the
 *    user if a venue has gone stale (no update for > N seconds).
 * ─────────────────────────────────────────────────────────────────────────────
 */

'use strict';

// ── Internal State ────────────────────────────────────────────────────────────

/**
 * Holds the most recent normalised order book for each venue.
 * Shape: { bids: [{price, size, venue}], asks: [{price, size, venue}] }
 */
const state = {
    polymarket: { bids: [], asks: [] },
    kalshi: { bids: [], asks: [] },
};

/**
 * Tracks when each venue last sent us valid data.
 * Used by the frontend to display staleness warnings.
 */
const lastUpdated = {
    polymarket: null,
    kalshi: null,
};

/**
 * Connection status per venue: 'connected' | 'reconnecting' | 'disconnected' | 'mock'
 */
const connectionStatus = {
    polymarket: 'disconnected',
    kalshi: 'disconnected',
};

// ── Update Functions ──────────────────────────────────────────────────────────

/**
 * Stores a new order book snapshot for a venue and records the update time.
 *
 * @param {'polymarket'|'kalshi'} venue
 * @param {{ bids: Array, asks: Array }} book - Normalised book (prices 0–1).
 */
function updateVenueBook(venue, book) {
    state[venue] = book;
    lastUpdated[venue] = Date.now();
}

/**
 * Updates the connection status for a venue.
 *
 * @param {'polymarket'|'kalshi'} venue
 * @param {'connected'|'reconnecting'|'disconnected'|'mock'} status
 */
function setVenueStatus(venue, status) {
    connectionStatus[venue] = status;
}

// ── Merge Logic ───────────────────────────────────────────────────────────────

/**
 * Merges two arrays of price levels (from different venues) into one combined
 * array, grouping levels that share the same price.
 *
 * @param {Array} pmLevels    - Levels from Polymarket.
 * @param {Array} kalshiLevels - Levels from Kalshi.
 * @param {'bids'|'asks'} side
 * @returns {Array<{price, size, venue, polymarketSize, kalshiSize}>}
 *   Each entry carries a `venue` tag:
 *     'polymarket' — only Polymarket quotes at this price
 *     'kalshi'     — only Kalshi quotes at this price
 *     'both'       — both venues quote at this price (combined size)
 */
function mergeSide(pmLevels, kalshiLevels, side) {
    // Build a map keyed by price string to avoid float equality issues.
    const map = new Map();

    const addLevels = (levels, venueKey) => {
        for (const lvl of levels) {
            const key = lvl.price.toFixed(2);
            if (map.has(key)) {
                const existing = map.get(key);
                existing.size += lvl.size;
                existing[`${venueKey}Size`] = (existing[`${venueKey}Size`] || 0) + lvl.size;
                // If the other venue was already present, mark as 'both'.
                existing.venue = 'both';
            } else {
                map.set(key, {
                    price: lvl.price,
                    size: lvl.size,
                    venue: venueKey,
                    polymarketSize: venueKey === 'polymarket' ? lvl.size : 0,
                    kalshiSize: venueKey === 'kalshi' ? lvl.size : 0,
                });
            }
        }
    };

    addLevels(pmLevels, 'polymarket');
    addLevels(kalshiLevels, 'kalshi');

    // Sort: bids descending (highest first), asks ascending (lowest first).
    const entries = Array.from(map.values());
    if (side === 'bids') {
        entries.sort((a, b) => b.price - a.price);
    } else {
        entries.sort((a, b) => a.price - b.price);
    }

    return entries;
}

/**
 * Creates the full merged order book from the current per-venue states.
 *
 * Also computes:
 *  - `spread`: difference between best ask and best bid in the combined book.
 *  - `midPrice`: midpoint of best bid and best ask.
 *  - `byVenue`: raw per-venue books (used for the Venue Comparison panel).
 *
 * @returns {{
 *   bids: Array,
 *   asks: Array,
 *   spread: number|null,
 *   midPrice: number|null,
 *   byVenue: { polymarket: {bids, asks}, kalshi: {bids, asks} },
 *   connectionStatus: object,
 *   lastUpdated: object
 * }}
 */
function getMergedBook() {
    const mergedBids = mergeSide(state.polymarket.bids, state.kalshi.bids, 'bids');
    const mergedAsks = mergeSide(state.polymarket.asks, state.kalshi.asks, 'asks');

    const bestBid = mergedBids[0]?.price ?? null;
    const bestAsk = mergedAsks[0]?.price ?? null;
    const spread = bestBid !== null && bestAsk !== null
        ? parseFloat((bestAsk - bestBid).toFixed(4))
        : null;
    const midPrice = bestBid !== null && bestAsk !== null
        ? parseFloat(((bestBid + bestAsk) / 2).toFixed(4))
        : null;

    return {
        bids: mergedBids,
        asks: mergedAsks,
        spread,
        midPrice,
        byVenue: {
            polymarket: state.polymarket,
            kalshi: state.kalshi,
        },
        connectionStatus,
        lastUpdated,
    };
}

/**
 * Calculates how a market order for a given dollar amount would be filled
 * across the merged order book.
 *
 * Sweep algorithm (price-time priority within each price level):
 *   1. Sort ask levels ascending by price (best ask first).
 *   2. Consume levels until the dollar budget is exhausted.
 *   3. Track shares and dollars per venue so the split can be displayed.
 *
 * @param {number} dollarAmount  - How many dollars the user wants to spend.
 * @param {'YES'|'NO'} outcome   - Determines which side of the book we sweep.
 *                                 YES → buy asks, NO → sell bids.
 * @returns {{
 *   totalShares: number,
 *   effectiveAvgPrice: number,
 *   fills: Array<{price, sharesFilledHere, dollarsFilledHere, venue}>,
 *   fillsByVenue: { polymarket: {shares, dollars}, kalshi: {shares, dollars} },
 *   unfilled: number   — remaining dollars if book depth was insufficient
 * }}
 */
function calculateQuote(dollarAmount, outcome = 'YES') {
    // For YES we sweep asks (buying), for NO we sweep bids (selling YES short).
    const levels = outcome === 'YES'
        ? getMergedBook().asks.slice() // ascending price
        : getMergedBook().bids.slice().reverse(); // ascending price from cheapest

    let remaining = dollarAmount;
    let totalShares = 0;
    const fills = [];
    const fillsByVenue = {
        polymarket: { shares: 0, dollars: 0 },
        kalshi: { shares: 0, dollars: 0 },
    };

    for (const level of levels) {
        if (remaining <= 0) break;

        // Max shares we can buy at this price level given remaining budget.
        const maxSharesAtLevel = level.size;
        const maxDollarsAtLevel = maxSharesAtLevel * level.price;
        const dollarsHere = Math.min(remaining, maxDollarsAtLevel);
        const sharesHere = parseFloat((dollarsHere / level.price).toFixed(4));

        fills.push({
            price: level.price,
            sharesFilledHere: sharesHere,
            dollarsFilledHere: parseFloat(dollarsHere.toFixed(4)),
            venue: level.venue,
        });

        // Attribute to venue(s) proportionally when level spans both.
        const pmFraction = level.size > 0 ? (level.polymarketSize || 0) / level.size : 0;
        const kFraction = level.size > 0 ? (level.kalshiSize || 0) / level.size : 0;

        fillsByVenue.polymarket.shares += sharesHere * pmFraction;
        fillsByVenue.polymarket.dollars += dollarsHere * pmFraction;
        fillsByVenue.kalshi.shares += sharesHere * kFraction;
        fillsByVenue.kalshi.dollars += dollarsHere * kFraction;

        totalShares += sharesHere;
        remaining -= dollarsHere;
    }

    // Round accumulated values to 4 decimal places for display.
    const round4 = (n) => parseFloat(n.toFixed(4));
    fillsByVenue.polymarket.shares = round4(fillsByVenue.polymarket.shares);
    fillsByVenue.polymarket.dollars = round4(fillsByVenue.polymarket.dollars);
    fillsByVenue.kalshi.shares = round4(fillsByVenue.kalshi.shares);
    fillsByVenue.kalshi.dollars = round4(fillsByVenue.kalshi.dollars);
    totalShares = round4(totalShares);

    const effectiveAvgPrice = totalShares > 0
        ? round4((dollarAmount - remaining) / totalShares)
        : null;

    return {
        totalShares,
        effectiveAvgPrice,
        fills,
        fillsByVenue,
        unfilled: round4(Math.max(0, remaining)),
    };
}

module.exports = {
    updateVenueBook,
    setVenueStatus,
    getMergedBook,
    calculateQuote,
};
