/**
 * polymarket.js
 * ─────────────────────────────────────────────────────────────────────────────
 * Polymarket CLOB WebSocket client.
 *
 * Connects to: wss://ws-subscriptions-clob.polymarket.com/ws/market
 *
 * Protocol overview:
 *   1. After connection, send a "subscribe" message for the configured token ID.
 *   2. The server responds with an initial "book" event (full snapshot).
 *   3. Subsequent "price_change" events carry incremental updates.
 *
 * Normalisation:
 *   Polymarket prices arrive as strings in cents-per-dollar format (e.g. "0.55").
 *   We parse them to JS numbers in [0, 1] dollar units.
 *   Sizes (shares) arrive as strings too — parsed to integers.
 *
 * Reconnection:
 *   Uses exponential back-off (1 s → 2 s → 4 s … up to MAX_BACKOFF_MS).
 *   On reconnect the server sends a fresh snapshot, so state is always consistent.
 *
 * ADDING A REAL API KEY:
 *   Polymarket's *market* WebSocket channel is unauthenticated (public data).
 *   If you later want to place orders, use the authenticated "user" channel.
 *   No changes are needed here for reading order books.
 * ─────────────────────────────────────────────────────────────────────────────
 */

'use strict';

const WebSocket = require('ws');
const { updateVenueBook, setVenueStatus } = require('./aggregator');

// ── Constants ─────────────────────────────────────────────────────────────────

const WS_URL = 'wss://ws-subscriptions-clob.polymarket.com/ws/market';
const VENUE = 'polymarket';
const INITIAL_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;

// ── State ─────────────────────────────────────────────────────────────────────

/** In-memory order book maintained by applying snapshots and deltas. */
let book = { bids: [], asks: [] };

/** Current reconnection delay (doubles on each failure). */
let backoffMs = INITIAL_BACKOFF_MS;

/** Reconnection timer handle — kept so we can cancel on clean shutdown. */
let reconnectTimer = null;

/** The active WebSocket instance. */
let ws = null;

/** Callback invoked whenever the book is updated (supplied by server.js). */
let onUpdateCallback = null;

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Converts a Polymarket price string/number to a JS float in [0, 1].
 * Polymarket prices are already in dollar units (0.55 = 55 ¢).
 *
 * @param {string|number} p
 * @returns {number}
 */
const toPrice = (p) => parseFloat(parseFloat(p).toFixed(4));

/**
 * Converts a Polymarket size string/number to an integer number of shares.
 *
 * @param {string|number} s
 * @returns {number}
 */
const toSize = (s) => Math.round(parseFloat(s));

/**
 * Normalises a raw Polymarket level into our schema.
 * The real Polymarket WebSocket sends objects: {price: "0.55", size: "100"}
 * (not [price, size] arrays as older docs suggest).
 *
 * @param {{price: string|number, size: string|number}} level
 * @returns {{ price: number, size: number, venue: string }}
 */
const normaliseLevel = (level) => ({
    price: toPrice(Array.isArray(level) ? level[0] : level.price),
    size: toSize(Array.isArray(level) ? level[1] : level.size),
    venue: VENUE,
});

// ── Book Processing ───────────────────────────────────────────────────────────

/**
 * Replaces the entire in-memory book with the snapshot received on connect.
 * Called when event_type === 'book'.
 *
 * @param {object} data - Raw message data from Polymarket.
 */
function applySnapshot(data) {
    // Snapshot format: { bids: [["0.55", "100"], ...], asks: [...] }
    book = {
        bids: (data.bids || []).map(normaliseLevel).sort((a, b) => b.price - a.price),
        asks: (data.asks || []).map(normaliseLevel).sort((a, b) => a.price - b.price),
    };
    pushUpdate();
}

/**
 * Applies an incremental price_change event to the in-memory book.
 * Each change carries a new price and size; size === 0 means remove the level.
 *
 * @param {object} data - Raw message data from Polymarket.
 */
function applyDelta(data) {
    const changes = Array.isArray(data) ? data : [data];

    for (const change of changes) {
        // Polymarket price_change entries: { side: 'buy'|'sell', price: '0.55', size: '100' }
        const side = (change.side === 'buy') ? 'bids' : 'asks';
        const price = toPrice(change.price);
        const size = toSize(change.size);

        // Remove the level if it exists (size = 0 → level gone; otherwise update).
        book[side] = book[side].filter((lvl) => lvl.price !== price);

        if (size > 0) {
            book[side].push({ price, size, venue: VENUE });
        }

        // Keep sort invariant.
        if (side === 'bids') {
            book[side].sort((a, b) => b.price - a.price);
        } else {
            book[side].sort((a, b) => a.price - b.price);
        }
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
 * Sends the subscription message for the configured token ID.
 * Must be called after the WebSocket 'open' event.
 *
 * @param {string} tokenId - The Polymarket CLOB token ID (from .env).
 */
function subscribe(tokenId) {
    const msg = {
        type: 'subscribe',
        channel: 'market',
        assets_ids: [tokenId],
    };
    ws.send(JSON.stringify(msg));
    console.log(`[Polymarket] Subscribed to token ${tokenId}`);
}

/**
 * Handles an incoming WebSocket message from Polymarket.
 *
 * @param {string} raw - Raw string message.
 * @param {string} tokenId - The configured token ID (for filtering).
 */
function handleMessage(raw, tokenId) {
    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch (err) {
        console.warn('[Polymarket] Failed to parse message:', raw);
        return;
    }

    // Messages arrive as an array of events.
    const events = Array.isArray(parsed) ? parsed : [parsed];

    for (const event of events) {
        // Only process events for our configured asset.
        if (event.asset_id && event.asset_id !== tokenId) continue;

        if (event.event_type === 'book') {
            applySnapshot(event);
        } else if (event.event_type === 'price_change') {
            applyDelta(event.changes || []);
        }
        // Ignore other event types (trades, tick_size_change, etc.)
    }
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Starts the Polymarket WebSocket client.
 * Connects, subscribes, and handles reconnection automatically.
 *
 * @param {string} tokenId     - Polymarket CLOB token ID from env.
 * @param {Function} onUpdate  - Callback fired whenever the book changes.
 */
function start(tokenId, onUpdate) {
    if (!tokenId) {
        console.warn('[Polymarket] No POLYMARKET_TOKEN_ID set — skipping live connection.');
        return;
    }

    onUpdateCallback = onUpdate;

    function connect() {
        console.log(`[Polymarket] Connecting to ${WS_URL}…`);
        setVenueStatus(VENUE, 'reconnecting');

        ws = new WebSocket(WS_URL);

        ws.on('open', () => {
            console.log('[Polymarket] Connected.');
            backoffMs = INITIAL_BACKOFF_MS; // reset back-off on successful connect
            setVenueStatus(VENUE, 'connected');
            subscribe(tokenId);
        });

        ws.on('message', (data) => {
            handleMessage(data.toString(), tokenId);
        });

        ws.on('close', (code, reason) => {
            console.warn(`[Polymarket] Connection closed (${code}: ${reason}). Reconnecting in ${backoffMs}ms…`);
            setVenueStatus(VENUE, 'reconnecting');
            scheduleReconnect(connect);
        });

        ws.on('error', (err) => {
            console.error('[Polymarket] WebSocket error:', err.message);
            setVenueStatus(VENUE, 'reconnecting');
            // 'close' will fire after 'error', which triggers the reconnect.
        });
    }

    connect();
}

/**
 * Schedules a reconnection attempt using the current back-off value,
 * then doubles the back-off (capped at MAX_BACKOFF_MS).
 *
 * @param {Function} connectFn - The function to call to reconnect.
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
 * Call this on process exit.
 */
function stop() {
    if (reconnectTimer) clearTimeout(reconnectTimer);
    if (ws) ws.close();
    setVenueStatus(VENUE, 'disconnected');
    console.log('[Polymarket] Client stopped.');
}

module.exports = { start, stop };
