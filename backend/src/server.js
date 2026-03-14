/**
 * server.js
 * Express + Socket.IO server for the Bingo Telegram Mini App.
 */

require('dotenv').config();
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const gameState = require('./gameState');
const { BINGO_CARDS } = require('./cardGenerator');

// Initialize the Telegram bot alongside the server
const telegramBot = require('./telegramBot');

// Initialize the Agent Bot
const agentBot = require('./agentBot');

// Initialize the Admin Bot
const adminBot = require('./adminBot');

const PORT = process.env.PORT || 3001;
const FRONTEND_URL = process.env.FRONTEND_URL || 'http://localhost:5173';
// Webhook base URL (should be your public backend URL)
// Using FRONTEND_URL as fallback if backend is on same domain, but typically matches ngrok URL
const WEBHOOK_BASE = process.env.FRONTEND_URL || process.env.WEBAPP_URL;

const app = express();
const server = http.createServer(app);
const isProd = process.env.NODE_ENV === 'production';

const io = new Server(server, {
    cors: {
        origin: isProd ? FRONTEND_URL : '*',
        methods: ['GET', 'POST'],
    },
});

app.use(cors({
    origin: isProd ? FRONTEND_URL : '*',
}));
app.use(express.json());

// Request logging for debugging webhooks
app.use((req, res, next) => {
    console.log(`[Server] ${req.method} ${req.url}`);
    next();
});

// ─── Telegram Webhook Routes ──────────────────────────────────────────────────
// Moved up and made more robust
const handleWebhook = (botModule, req, res) => {
    console.log(`[Webhook] Received update for ${req.url}`);
    if (botModule && botModule.processUpdate) {
        botModule.processUpdate(req.body);
    } else {
        console.error(`[Webhook] Bot module not ready for ${req.url}`);
    }
    res.sendStatus(200);
};

app.post(['/webhook/bingo', '/webhook/bingo/'], (req, res) => handleWebhook(telegramBot, req, res));
app.post(['/webhook/agent', '/webhook/agent/'], (req, res) => handleWebhook(agentBot, req, res));
app.post(['/webhook/admin', '/webhook/admin/'], (req, res) => handleWebhook(adminBot, req, res));

// Test routes (GET)
app.get('/webhook-test', (req, res) => res.send('Webhook endpoints are active!'));

// Home page for verification
app.get('/', (_, res) => res.send('<h1>🎱 Ras Bingo Backend is Running!</h1><p>Health check: <a href="/health">/health</a></p>'));

// Health check
app.get('/health', (_, res) => res.json({ ok: true, phase: gameState.phase }));

// Serve all 400 cards (for frontend pre-render)
app.get('/cards', (_, res) => res.json(BINGO_CARDS));

// ─── Socket.IO ────────────────────────────────────────────────────────────────

io.on('connection', (socket) => {
    console.log(`[connect] ${socket.id}`);

    // ── join: player registers with Telegram identity ──────────────────────────
    socket.on('join', async ({ userId, userName }) => {
        if (!userId) return;
        socket.userId = String(userId);
        socket.userName = userName || `Player_${userId}`;
        await gameState.getOrCreatePlayer(socket.userId, socket.userName);

        // Send full current state to this client
        const fullState = await gameState.getFullState(socket.userId);
        socket.emit('gameState', fullState);
    });

    // ── takeCard ───────────────────────────────────────────────────────────────
    socket.on('takeCard', async ({ cardId }, callback) => {
        if (!socket.userId) return callback?.({ ok: false, error: 'Not joined' });
        const result = await gameState.takeCard(socket.userId, cardId);
        callback?.(result);
        if (result.ok) {
            io.emit('cardTaken', {
                cardId,
                userName: socket.userName,
                totalTaken: result.totalTaken,
                winPot: result.winPot,
            });
        }
    });

    // ── cancelCard ─────────────────────────────────────────────────────────────
    socket.on('cancelCard', async ({ cardId }, callback) => {
        if (!socket.userId) return callback?.({ ok: false, error: 'Not joined' });
        const result = await gameState.cancelCard(socket.userId, cardId);
        callback?.(result);
        if (result.ok) {
            io.emit('cardReleased', {
                cardId,
                totalTaken: result.totalTaken,
                winPot: result.winPot,
            });
        }
    });

    // ── markNumber (player manually marks a called number) ─────────────────────
    socket.on('markNumber', ({ cardId, number }) => {
        if (!socket.userId) return;
        gameState.markNumber(socket.userId, cardId, number);
        // Emit back only to this player
        socket.emit('markUpdated', { cardId, number });
    });

    // ── claimBingo ─────────────────────────────────────────────────────────────
    socket.on('claimBingo', async ({ cardId }, callback) => {
        if (!socket.userId) return callback?.({ ok: false, error: 'Not joined' });
        const result = await gameState.claimBingo(socket.userId, cardId);
        callback?.(result);
        if (result.suspended) {
            // Notify everyone the card is suspended
            io.emit('cardSuspended', { cardId, userName: socket.userName });
        }
        // game over event is emitted inside gameState via io.emit('gameOver', ...)
    });

    // ── setAutoMode ────────────────────────────────────────────────────────────
    socket.on('setAutoMode', ({ enabled }) => {
        if (!socket.userId) return;
        gameState.setAutoMode(socket.userId, enabled);
    });

    // ── disconnect ─────────────────────────────────────────────────────────────
    socket.on('disconnect', () => {
        console.log(`[disconnect] ${socket.id}`);
    });
});

// ─── Start ────────────────────────────────────────────────────────────────────

server.listen(PORT, '0.0.0.0', async () => {
    console.log(`Bingo server running on http://0.0.0.0:${PORT}`);
    gameState.init(io);
    console.log('Game state initialized — lobby started');

    // Register Webhooks
    if (WEBHOOK_BASE) {
        console.log(`[Webhook] Registering webhooks with base URL: ${WEBHOOK_BASE}`);
        try {
            await telegramBot.bot.setWebHook(`${WEBHOOK_BASE}/webhook/bingo`);
            await agentBot.bot.setWebHook(`${WEBHOOK_BASE}/webhook/agent`);
            await adminBot.bot.setWebHook(`${WEBHOOK_BASE}/webhook/admin`);
            console.log('[Webhook] All webhooks registered successfully');
        } catch (err) {
            console.error('[Webhook] Registration failed:', err.message);
        }
    } else {
        console.warn('[Webhook] WEBHOOK_BASE not set — webhooks NOT registered. Bots will not receive messages.');
    }
});
