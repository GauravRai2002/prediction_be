/**
 * server.js
 * ─────────────────────────────────────────────────────────────────────────────
 * Main entry point for the Prediction Market Aggregator backend.
 *
 * Responsibilities:
 *   1. Starts an Express HTTP server (health check endpoint).
 *   2. Starts a WebSocket server on the same port for frontend clients.
 *   3. Decides whether to use real venue WebSocket clients or mock data,
 *      based on whether API credentials are configured in .env.
 *   4. Broadcasts the merged order book to all connected frontend clients
 *      whenever either venue updates its data.
 *   5. Handles quote calculation requests from the frontend over the
 *      same WebSocket connection.
 *
 * Message protocol (server → frontend):
 *   {
 *     type: 'book_update',
 *     payload: { bids, asks, spread, midPrice, byVenue, connectionStatus, lastUpdated }
 *   }
 *
 * Message protocol (frontend → server):
 *   {
 *     type: 'get_quote',
 *     id: <string>,           // request correlation ID
 *     payload: { dollarAmount: number, outcome: 'YES' | 'NO' }
 *   }
 *
 * Server → frontend (quote response):
 *   {
 *     type: 'quote_result',
 *     id: <string>,           // matches request id
 *     payload: { totalShares, effectiveAvgPrice, fills, fillsByVenue, unfilled }
 *   }
 * ─────────────────────────────────────────────────────────────────────────────
 */

'use strict';

// Load environment variables from .env file (if it exists).
// Variables already set in the shell take precedence over .env values.
require('dotenv').config();

const http = require('http');
const express = require('express');
const WebSocket = require('ws');
const cors = require('cors');

const aggregator = require('./lib/aggregator');
const polymarket = require('./lib/polymarket');
const kalshi = require('./lib/kalshi');
const { getMockSnapshot, tickVenueBook } = require('./lib/mockData');

// ── Configuration ─────────────────────────────────────────────────────────────

const PORT = parseInt(process.env.PORT || '3001', 10);
const KALSHI_API_KEY = process.env.KALSHI_API_KEY || '';
const KALSHI_MARKET_TICKER = process.env.KALSHI_MARKET_TICKER || 'PRES-2028-JDV';
const POLYMARKET_TOKEN_ID = process.env.POLYMARKET_TOKEN_ID || '';
const MOCK_INTERVAL_MS = parseInt(process.env.MOCK_UPDATE_INTERVAL_MS || '2000', 10);

// A venue is considered "live" when its credential is set.
const polymarketLive = Boolean(POLYMARKET_TOKEN_ID);
const kalshiLive = Boolean(KALSHI_API_KEY && KALSHI_MARKET_TICKER);

// ── Express App ───────────────────────────────────────────────────────────────

const app = express();
app.use(cors());
app.use(express.json());

/**
 * GET /health
 * Simple liveness probe. Returns the current connection status for each venue.
 */
app.get('/health', (_req, res) => {
    const book = aggregator.getMergedBook();
    res.json({
        status: 'ok',
        mode: {
            polymarket: polymarketLive ? 'live' : 'mock',
            kalshi: kalshiLive ? 'live' : 'mock',
        },
        connectionStatus: book.connectionStatus,
        lastUpdated: book.lastUpdated,
        timestamp: Date.now(),
    });
});

/**
 * GET /book
 * Returns the current merged order book snapshot over HTTP (useful for
 * debugging without a WebSocket client).
 */
app.get('/book', (_req, res) => {
    res.json(aggregator.getMergedBook());
});

// ── HTTP + WebSocket Server ───────────────────────────────────────────────────

const server = http.createServer(app);

/**
 * WebSocket server — all frontend clients connect here.
 * We reuse the same HTTP server so both run on the same port.
 */
const wss = new WebSocket.Server({ server });

/**
 * Broadcasts the current merged order book to every connected frontend client.
 * Called whenever a venue updates its book (real or mock).
 */
function broadcastBookUpdate() {
    const payload = aggregator.getMergedBook();
    const message = JSON.stringify({ type: 'book_update', payload });

    wss.clients.forEach((client) => {
        if (client.readyState === WebSocket.OPEN) {
            client.send(message);
        }
    });
}

/**
 * Handles a new frontend WebSocket connection.
 * On connect, immediately sends the current book so the UI is not blank.
 */
wss.on('connection', (clientWs, req) => {
    const clientIp = req.socket.remoteAddress;
    console.log(`[Server] Frontend client connected (${clientIp}). Total: ${wss.clients.size}`);

    // Send current snapshot immediately so the UI populates without waiting
    // for the next tick.
    const snapshot = aggregator.getMergedBook();
    clientWs.send(JSON.stringify({ type: 'book_update', payload: snapshot }));

    // Handle messages from the frontend (currently only 'get_quote').
    clientWs.on('message', (data) => {
        let msg;
        try {
            msg = JSON.parse(data.toString());
        } catch {
            console.warn('[Server] Malformed message from client:', data.toString());
            return;
        }

        if (msg.type === 'get_quote') {
            const { dollarAmount, outcome } = msg.payload || {};
            if (typeof dollarAmount !== 'number' || dollarAmount <= 0) {
                clientWs.send(JSON.stringify({
                    type: 'quote_error',
                    id: msg.id,
                    error: 'dollarAmount must be a positive number',
                }));
                return;
            }
            const result = aggregator.calculateQuote(dollarAmount, outcome || 'YES');
            clientWs.send(JSON.stringify({
                type: 'quote_result',
                id: msg.id,
                payload: result,
            }));
        }
    });

    clientWs.on('close', () => {
        console.log(`[Server] Frontend client disconnected. Total: ${wss.clients.size}`);
    });

    clientWs.on('error', (err) => {
        console.error('[Server] Client WebSocket error:', err.message);
    });
});

// ── Venue Clients / Mock Mode ─────────────────────────────────────────────────

/**
 * If a venue has real credentials, we start its live WebSocket client.
 * Otherwise, we initialise the aggregator with mock data for that venue
 * and set up a periodic tick to keep the UI animated.
 */

// --- Polymarket ---
if (polymarketLive) {
    console.log('[Server] Starting Polymarket live client…');
    polymarket.start(POLYMARKET_TOKEN_ID, (venue) => {
        // This callback fires on every book update from Polymarket.
        broadcastBookUpdate();
    });
} else {
    console.log('[Server] Polymarket: no token set — using mock data.');
    aggregator.setVenueStatus('polymarket', 'mock');
}

// --- Kalshi ---
if (kalshiLive) {
    console.log('[Server] Starting Kalshi live client…');
    kalshi.start(KALSHI_API_KEY, KALSHI_MARKET_TICKER, (venue) => {
        broadcastBookUpdate();
    });
} else {
    console.log('[Server] Kalshi: no API key set — using mock data.');
    aggregator.setVenueStatus('kalshi', 'mock');
}

// --- Mock data initialisation and tick loop ---
// We only need the mock loop if at least one venue is in mock mode.
if (!polymarketLive || !kalshiLive) {

    /**
     * Initialise mock book(s) for venues that are not live.
     *
     * If Polymarket is live, we wait a short delay for it to send its first
     * snapshot, then read the live mid-price and centre the mock Kalshi book
     * around it. This prevents a "crossed book" where the two venues have
     * completely different price ranges.
     *
     * If both are mock, we just use the default BASE_MID straight away.
     */
    function initialiseMockBooks() {
        // Read the current Polymarket mid (if live) — may be null before first update.
        const liveBook = aggregator.getMergedBook();
        const liveMid = polymarketLive ? liveBook.byVenue.polymarket?.bids?.[0]?.price : undefined;

        // Build mock snapshot, optionally centred on live data.
        const mockSnap = getMockSnapshot(liveMid);

        if (!polymarketLive) {
            aggregator.updateVenueBook('polymarket', mockSnap.polymarket);
        }
        if (!kalshiLive) {
            aggregator.updateVenueBook('kalshi', mockSnap.kalshi);
        }

        console.log(`[Server] Mock books initialised${liveMid ? ` (mid anchored at ${(liveMid * 100).toFixed(1)}¢)` : ' (default mid)'}.`);
    }

    // If Polymarket is live, delay initialisation so its first snapshot arrives first.
    // If both are mock, initialise immediately.
    const initDelay = polymarketLive ? 3000 : 0;
    setTimeout(initialiseMockBooks, initDelay);

    /**
     * Periodic tick that mutates the mock book(s) to simulate live updates.
     * Only touches books that are in mock mode; live venue books are left alone.
     */
    setInterval(() => {
        if (!polymarketLive) {
            const pmBook = aggregator.getMergedBook().byVenue.polymarket;
            tickVenueBook(pmBook, 'polymarket');
            aggregator.updateVenueBook('polymarket', pmBook);
        }
        if (!kalshiLive) {
            const kBook = aggregator.getMergedBook().byVenue.kalshi;
            tickVenueBook(kBook, 'kalshi');
            aggregator.updateVenueBook('kalshi', kBook);
        }
        broadcastBookUpdate();
    }, MOCK_INTERVAL_MS);
}


// ── Start Listening ───────────────────────────────────────────────────────────

server.listen(PORT, () => {
    console.log(`\n🚀 Prediction Market Aggregator backend running on port ${PORT}`);
    console.log(`   HTTP health check : http://localhost:${PORT}/health`);
    console.log(`   WebSocket endpoint: ws://localhost:${PORT}`);
    console.log(`   Polymarket mode   : ${polymarketLive ? 'LIVE' : 'MOCK'}`);
    console.log(`   Kalshi mode       : ${kalshiLive ? 'LIVE' : 'MOCK'}`);
    console.log('');
});

// ── Graceful Shutdown ─────────────────────────────────────────────────────────

function shutdown(signal) {
    console.log(`\n[Server] Received ${signal}. Shutting down gracefully…`);
    polymarket.stop();
    kalshi.stop();
    server.close(() => {
        console.log('[Server] HTTP server closed.');
        process.exit(0);
    });
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
