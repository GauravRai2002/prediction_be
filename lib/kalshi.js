/**
 * kalshi.js
 * ─────────────────────────────────────────────────────────────────────────────
 * Kalshi WebSocket client.
 *
 * Connects to: wss://api.kalshi.co/trade-api/ws/v2
 *
 * Protocol overview:
 *   1. Open WebSocket with an Authorization header (Bearer token).
 *   2. Send a "subscribe" command for the `orderbook_delta` channel.
 *   3. Receive `orderbook_snapshot` (full state) then `orderbook_delta`
 *      messages as the book changes.
 *
 * Kalshi price model (YES/NO duality):
 *   Kalshi is a binary market: a YES bid at X cents implies a NO ask at
 *   (100 - X) cents. The API only sends YES bids and NO bids; we derive
 *   the full YES order book as follows:
 *
 *     YES bids  = as-received YES bids
 *     YES asks  = NO bids converted: price → (100 - price), side flipped
 *
 *   All prices are converted from cents (0–100) to dollars (0.00–1.00).
 *
 * Reconnection:
 *   Same exponential back-off strategy as polymarket.js.
 *
 * ADDING A REAL API KEY:
 *   Set KALSHI_API_KEY in your .env file.
 *   The key is passed as an Authorization header on the WebSocket handshake.
 *   No other code changes are required.
 * ─────────────────────────────────────────────────────────────────────────────
 */

'use strict';

const WebSocket = require('ws');
const { updateVenueBook, setVenueStatus } = require('./aggregator');

// ── Constants ─────────────────────────────────────────────────────────────────

const WS_URL = 'wss://api.kalshi.co/trade-api/ws/v2';
const VENUE = 'kalshi';
const INITIAL_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;

// ── State ─────────────────────────────────────────────────────────────────────

/** In-memory YES order book built from snapshots and deltas. */
let book = { bids: [], asks: [] };

let backoffMs = INITIAL_BACKOFF_MS;
let reconnectTimer = null;
let ws = null;
let onUpdateCallback = null;

// Sequence number tracking — Kalshi sends a `seq` field; gaps mean we missed
// a message and should request a fresh snapshot.
let lastSeq = null;

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Converts a Kalshi price in cents (0–100) to dollar float (0.00–1.00).
 *
 * @param {number} cents
 * @returns {number}
 */
const centsToPrice = (cents) => parseFloat((cents / 100).toFixed(4));

/**
 * Creates a normalised level object.
 *
 * @param {number} priceInCents
 * @param {number} size
 * @returns {{ price: number, size: number, venue: string }}
 */
const makeLevel = (priceInCents, size) => ({
    price: centsToPrice(priceInCents),
    size,
    venue: VENUE,
});

// ── Book Processing ───────────────────────────────────────────────────────────

/**
 * Rebuilds the entire in-memory YES book from a Kalshi snapshot.
 *
 * Snapshot shape:
 *   { yes: [[price_cents, qty], ...], no: [[price_cents, qty], ...] }
 *
 * Method:
 *   - YES bids  → take `yes` array directly (bids to buy YES)
 *   - YES asks  → take `no` array, invert price (100 - p) to get YES ask price
 *
 * @param {object} data - `msg.data` from the snapshot message.
 */
function applySnapshot(data) {
    const yesBids = (data.yes || []).map(([p, s]) => makeLevel(p, s));
    // NO bids at price P → YES asks at price (100 - P)
    const yesAsks = (data.no || []).map(([p, s]) => makeLevel(100 - p, s));

    book = {
        bids: yesBids.sort((a, b) => b.price - a.price),
        asks: yesAsks.sort((a, b) => a.price - b.price),
    };

    pushUpdate();
}

/**
 * Applies an incremental delta to the in-memory YES book.
 *
 * Delta shape:
 *   { side: 'yes'|'no', price: cents, delta: quantity_change }
 *
 * `delta` can be positive (add liquidity) or negative (remove liquidity).
 * After applying, discard levels with quantity ≤ 0.
 *
 * @param {object} data - `msg.data` from a delta message.
 */
function applyDelta(data) {
    const changes = Array.isArray(data) ? data : [data];

    for (const change of changes) {
        const { side, price: priceCents, delta } = change;

        // Determine which side of the YES book this affects.
        let bookSide, normalPrice;
        if (side === 'yes') {
            bookSide = 'bids';
            normalPrice = centsToPrice(priceCents);
        } else {
            // NO bid at X → YES ask at (100 - X)
            bookSide = 'asks';
            normalPrice = centsToPrice(100 - priceCents);
        }

        // Find existing level.
        const idx = book[bookSide].findIndex(
            (lvl) => Math.abs(lvl.price - normalPrice) < 0.0001
        );

        if (idx >= 0) {
            book[bookSide][idx].size += delta;
            if (book[bookSide][idx].size <= 0) {
                book[bookSide].splice(idx, 1); // level removed
            }
        } else if (delta > 0) {
            // New level
            book[bookSide].push(makeLevel(
                side === 'yes' ? priceCents : 100 - priceCents,
                delta
            ));
        }

        // Re-sort after each change.
        book.bids.sort((a, b) => b.price - a.price);
        book.asks.sort((a, b) => a.price - b.price);
    }

    pushUpdate();
}

/**
 * Sends the current book to the aggregator and fires the update callback.
 */
function pushUpdate() {
    updateVenueBook(VENUE, book);
    if (typeof onUpdateCallback === 'function') {
        onUpdateCallback(VENUE);
    }
}

// ── WebSocket Lifecycle ───────────────────────────────────────────────────────

/**
 * Sends the subscription command for the orderbook_delta channel.
 *
 * @param {string} marketTicker - Kalshi market ticker from .env.
 */
function subscribe(marketTicker) {
    const msg = {
        id: 1,
        cmd: 'subscribe',
        params: {
            channels: ['orderbook_delta'],
            market_tickers: [marketTicker],
        },
    };
    ws.send(JSON.stringify(msg));
    console.log(`[Kalshi] Subscribed to market ${marketTicker}`);
}

/**
 * Handles incoming Kalshi messages.
 *
 * @param {string} raw
 * @param {string} marketTicker
 */
function handleMessage(raw, marketTicker) {
    let msg;
    try {
        msg = JSON.parse(raw);
    } catch {
        console.warn('[Kalshi] Failed to parse message:', raw);
        return;
    }

    // Sequence gap detection — if we receive seq > lastSeq + 1, we missed updates.
    // The safe recovery is to close and reconnect (server will resend snapshot).
    if (msg.seq !== undefined) {
        if (lastSeq !== null && msg.seq > lastSeq + 1) {
            console.warn(`[Kalshi] Sequence gap detected (expected ${lastSeq + 1}, got ${msg.seq}). Reconnecting…`);
            ws.terminate();
            return;
        }
        lastSeq = msg.seq;
    }

    const type = msg.type;

    if (type === 'subscribed') {
        console.log('[Kalshi] Subscription confirmed.');
    } else if (type === 'orderbook_snapshot') {
        applySnapshot(msg.msg || msg.data || {});
    } else if (type === 'orderbook_delta') {
        applyDelta(msg.msg || msg.data || {});
    }
    // Ignore heartbeats, error messages for other markets, etc.
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Starts the Kalshi WebSocket client.
 *
 * @param {string} apiKey       - Kalshi Bearer token from .env (may be empty).
 * @param {string} marketTicker - Kalshi market ticker from .env.
 * @param {Function} onUpdate   - Callback fired whenever the book changes.
 */
function start(apiKey, marketTicker, onUpdate) {
    if (!apiKey || !marketTicker) {
        console.warn('[Kalshi] No KALSHI_API_KEY or KALSHI_MARKET_TICKER set — skipping live connection.');
        return;
    }

    onUpdateCallback = onUpdate;

    function connect() {
        console.log(`[Kalshi] Connecting to ${WS_URL}…`);
        setVenueStatus(VENUE, 'reconnecting');
        lastSeq = null;

        // Kalshi authenticates via Authorization header on the WebSocket handshake.
        ws = new WebSocket(WS_URL, {
            headers: {
                Authorization: `Bearer ${apiKey}`,
            },
        });

        ws.on('open', () => {
            console.log('[Kalshi] Connected.');
            backoffMs = INITIAL_BACKOFF_MS;
            setVenueStatus(VENUE, 'connected');
            subscribe(marketTicker);
        });

        ws.on('message', (data) => {
            handleMessage(data.toString(), marketTicker);
        });

        ws.on('close', (code, reason) => {
            console.warn(`[Kalshi] Connection closed (${code}: ${reason}). Reconnecting in ${backoffMs}ms…`);
            setVenueStatus(VENUE, 'reconnecting');
            scheduleReconnect(connect);
        });

        ws.on('error', (err) => {
            console.error('[Kalshi] WebSocket error:', err.message);
            setVenueStatus(VENUE, 'reconnecting');
        });
    }

    connect();
}

/**
 * Schedules a reconnection attempt with exponential back-off.
 *
 * @param {Function} connectFn
 */
function scheduleReconnect(connectFn) {
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(() => {
        backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
        connectFn();
    }, backoffMs);
}

/**
 * Gracefully closes the WebSocket and cancels any pending reconnect.
 */
function stop() {
    if (reconnectTimer) clearTimeout(reconnectTimer);
    if (ws) ws.close();
    setVenueStatus(VENUE, 'disconnected');
    console.log('[Kalshi] Client stopped.');
}

module.exports = { start, stop };
