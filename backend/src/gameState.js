/**
 * gameState.js
 * Central game state and logic for a single-room Bingo game.
 *
 * Game phases:
 *   lobby   → players select cards, countdown runs
 *   playing → numbers are called, players can claim bingo
 *   ended   → game over, results shown, then reset after delay
 */

const { BINGO_CARDS } = require('./cardGenerator');
const { hasWin, getWinningLines, countWinPatterns } = require('./winDetector');
const db = require('./db');

const LOBBY_DURATION = 40;   // seconds
const RESULT_DISPLAY = 7;    // seconds to show results before reset
const NUMBER_CALL_INTERVAL = 4;  // seconds between number calls
const MAX_CARDS_PER_USER = 2;
// ─── Dynamic settings (loaded from DB, updated via /setstake) ─────────────────
let STAKE = 20;
let PRIZE_PER_CARD = 16;  // STAKE - OWNER_CUT
let OWNER_CUT = 4;
let AGENT_COMMISSION = 1;
let MAINTENANCE_MODE = false;
let KILL_GAMES = false;

// ─── Deferred settings (applied only on reset) ──────────────────────────────────
let NEXT_STAKE = 20;
let NEXT_OWNER_CUT = 4;
let NEXT_AGENT_COMMISSION = 1;

async function loadGameSettings() {
    try {
        if (db.dbReady) await db.dbReady;
        const res = await db.query('SELECT key, value FROM system_settings');
        for (const row of res.rows) {
            const val = row.value;
            if (row.key === 'stake') NEXT_STAKE = parseFloat(val);
            if (row.key === 'system_fee') NEXT_OWNER_CUT = parseFloat(val);
            if (row.key === 'agent_commission') NEXT_AGENT_COMMISSION = parseFloat(val);
            if (row.key === 'maintenance_mode') MAINTENANCE_MODE = (val === 'true');
            if (row.key === 'kill_games') KILL_GAMES = (val === 'true');
        }

        // If we are currently in the lobby AND empty (or just starting up), apply immediately
        if (instance && instance.phase === 'lobby' && instance.takenCards && instance.takenCards.size === 0) {
            instance._applySettings();
        }

        console.log(`[GameState] Settings loaded — Next Stake: ${NEXT_STAKE}, Maintain: ${MAINTENANCE_MODE}, KillGame: ${KILL_GAMES}`);
    } catch (err) {
        console.warn('[GameState] Could not load settings:', err.message);
    }
}


class GameState {
    constructor() {
        this.io = null; // set after server init
        this.playerAutoModes = new Map(); // userId (string) -> boolean (persists across game resets)
        this._reset();
    }

    _reset() {
        this.phase = 'lobby';
        this.timer = LOBBY_DURATION;
        this.takenCards = new Map(); // cardId -> { userId, userName }
        this.playerCards = new Map(); // userId -> [cardId, ...]
        this.playerMarks = new Map(); // userId -> { cardId: Set<numbers> }
        this.userNames = new Map(); // userId -> name
        this.calledNumbers = [];
        this.suspendedCards = new Set();
        this.winners = [];
        this.gameOver = false;
        this.winPatternsCount = new Map(); // cardId -> how many lines are currently completed
        this.lastWinCallIndex = new Map(); // cardId -> last call index where a NEW line was completed
        this.pendingBingoClaims = new Map(); // cardId -> { userId, userName } — collected during current window
        this._timerInterval = null;
        this._callInterval = null;

        this._applySettings(); // Apply new stake/fee settings
    }

    _applySettings() {
        if (STAKE !== NEXT_STAKE || OWNER_CUT !== NEXT_OWNER_CUT || AGENT_COMMISSION !== NEXT_AGENT_COMMISSION) {
            STAKE = NEXT_STAKE;
            OWNER_CUT = NEXT_OWNER_CUT;
            AGENT_COMMISSION = NEXT_AGENT_COMMISSION;
            PRIZE_PER_CARD = STAKE - OWNER_CUT;

            console.log(`[GameState] Applied new settings: Stake=${STAKE}, Cut=${OWNER_CUT}`);
            if (this.io) {
                this.io.emit('stakeUpdated', { stake: STAKE, prizePerCard: PRIZE_PER_CARD });
            }
        }
    }

    /** Called once after socket.io server is created */
    init(io) {
        this.io = io;
        this.startLobby();
    }

    // ─── Timer helpers ────────────────────────────────────────────────────────

    startLobby() {
        this.phase = 'lobby';
        this.timer = LOBBY_DURATION;
        this._clearIntervals();
        this._timerInterval = setInterval(() => {
            const uniquePlayers = new Set([...this.takenCards.values()].map(v => v.userId)).size;

            if (uniquePlayers < 2) {
                // Not enough players, reset timer to 40 and stay in lobby
                if (this.timer !== LOBBY_DURATION) {
                    this.timer = LOBBY_DURATION;
                }
                this.io.emit('timerTick', { timer: 'WAITING', phase: this.phase });
                return;
            }

            this.timer--;
            this.io.emit('timerTick', { timer: this.timer, phase: this.phase });
            if (this.timer <= 0) {
                this._clearIntervals();
                this.startGame();
            }
        }, 1000);
    }

    startGame() {
        this.phase = 'playing';
        this._clearIntervals();

        // ── Pay agent commissions for all cards in the game ──────────────────────
        this._payAgentCommissions().catch(err =>
            console.error('[GameState] _payAgentCommissions error:', err)
        );
        // ────────────────────────────────────────────────────────────────────────

        this.io.emit('gameStarted', {
            takenCards: this._takenCardsPublic(),
            playerCount: this.takenCards.size > 0
                ? new Set([...this.takenCards.values()].map(v => v.userId)).size
                : 0,
            winPot: this._winPot(),
        });

        // Call a number every N seconds
        this._callInterval = setInterval(async () => {

            // ── STEP 1: Process any pending Bingo claims from the previous window ──
            if (this.pendingBingoClaims.size > 0) {
                const claimsToProcess = new Map(this.pendingBingoClaims);
                this.pendingBingoClaims.clear();

                // Re-verify each claim against server-authoritative calledNumbers
                const validWinners = [];
                for (const [cardId, { userId, userName }] of claimsToProcess.entries()) {
                    if (this.suspendedCards.has(cardId)) continue;
                    const card = BINGO_CARDS[cardId - 1];
                    const winningLines = getWinningLines(card, this.calledNumbers);
                    if (winningLines.length >= 2) {
                        validWinners.push({ userId, userName, cardId, winningLines });
                    }
                }

                if (validWinners.length > 0) {
                    this._clearIntervals();
                    await this._endGame(validWinners);
                    return;
                }
                // If no valid winners (false claims were already suspended), continue
            }

            // ── STEP 2: Check if all 75 numbers have been called ───────────────────
            if (this.calledNumbers.length >= 75) {
                this._clearIntervals();
                await this._endGame([]);
                return;
            }

            // ── STEP 3: Pick and call the next number ─────────────────────────────
            const next = this._pickNextNumber();
            // Safety guard: prevent calling null or a duplicate number
            if (next === null || next === undefined || this.calledNumbers.includes(next)) {
                console.warn(`[GameState] _pickNextNumber returned invalid value: ${next}. Skipping tick.`);
                return;
            }
            this.calledNumbers.push(next);

            // ── STEP 4: Update win pattern tracking for late-bingo detection ──────
            for (const [cardId, obj] of this.takenCards.entries()) {
                if (this.suspendedCards.has(cardId)) continue;
                if (this.winners.some(w => w.cardId === cardId)) continue;

                const card = BINGO_CARDS[cardId - 1];
                const newPatternsCount = countWinPatterns(card, this.calledNumbers);
                const oldPatternsCount = this.winPatternsCount.get(cardId) || 0;

                if (newPatternsCount > oldPatternsCount) {
                    this.winPatternsCount.set(cardId, newPatternsCount);
                    // Only anchor the late-bingo window when the 2nd (or more) line completes
                    if (newPatternsCount >= 2) {
                        this.lastWinCallIndex.set(cardId, this.calledNumbers.length);
                        
                        // ── Server-Side Auto Bingo Claim ──
                        const uId = String(obj.userId);
                        if (this.playerAutoModes.get(uId) === true && !this.pendingBingoClaims.has(cardId)) {
                            console.log(`[GameState] Server auto-claiming bingo for user ${uId} on card ${cardId}`);
                            this.claimBingo(uId, cardId).catch(err => 
                                console.error(`[AutoBingo] Error auto-claiming for card ${cardId}:`, err)
                            );
                        }
                    }
                }
            }

            // ── STEP 5: Broadcast the new number ─────────────────────────────────
            this.io.emit('numberCalled', {
                number: next,
                calledNumbers: this.calledNumbers,
                callCount: this.calledNumbers.length,
            });
        }, NUMBER_CALL_INTERVAL * 1000);
    }

    _pickNextNumber() {
        const called = new Set(this.calledNumbers);
        const pool = [];
        for (let i = 1; i <= 75; i++) if (!called.has(i)) pool.push(i);
        return pool[Math.floor(Math.random() * pool.length)];
    }

    _clearIntervals() {
        if (this._timerInterval) { clearInterval(this._timerInterval); this._timerInterval = null; }
        if (this._callInterval) { clearInterval(this._callInterval); this._callInterval = null; }
    }

    // ─── Player registration ───────────────────────────────────────────────────

    async getOrCreatePlayer(userId, userName) {
        if (!this.userNames.has(userId)) {
            this.userNames.set(userId, userName || `Player_${userId}`);
        }
        if (!this.playerCards.has(userId)) {
            this.playerCards.set(userId, []);
        }
        if (!this.playerMarks.has(userId)) {
            this.playerMarks.set(userId, {});
        }

        try {
            const result = await db.query('SELECT balance FROM users WHERE chat_id = $1', [userId]);
            if (result.rows.length === 0) {
                // Auto-register user from frontend if they didn't use telegram bot /start yet
                await db.query(
                    'INSERT INTO users (chat_id, first_name, last_name, username) VALUES ($1, $2, $3, $4)',
                    [userId, userName || '', '', '']
                );
            }
        } catch (e) {
            console.error('DB error linking user', e);
        }
    }

    // ─── Card selection ────────────────────────────────────────────────────────

    async takeCard(userId, cardId) {
        if (MAINTENANCE_MODE) {
            return { ok: false, error: 'System is under maintenance. Game entries are temporarily paused. 🛠️' };
        }
        if (KILL_GAMES) {
            return { ok: false, error: 'Game entries are temporarily disabled by the administrator. 🚫' };
        }
        if (this.phase !== 'lobby') return { ok: false, error: 'Game already started' };

        const userCardList = this.playerCards.get(userId) || [];
        if (userCardList.length >= MAX_CARDS_PER_USER)
            return { ok: false, error: 'Maximum 2 cards per player' };

        if (this.takenCards.has(cardId))
            return { ok: false, error: 'Card already taken' };

        // --- ATOMIC RESERVATION START ---
        // Mark as taken immediately to block concurrent requests while we process DB logic
        const userName = this.userNames.get(userId) || `Player_${userId}`;
        this.takenCards.set(cardId, { userId, userName });
        // --- ATOMIC RESERVATION END ---

        try {
            const res = await db.query('SELECT balance, bonus_balance FROM users WHERE chat_id = $1', [userId]);
            if (res.rows.length === 0) {
                this.takenCards.delete(cardId); // Rollback
                return { ok: false, error: 'User not found in database' };
            }

            let balance = parseFloat(res.rows[0].balance);
            let bonusBalance = parseFloat(res.rows[0].bonus_balance || 0);

            if (balance + bonusBalance < STAKE) {
                this.takenCards.delete(cardId); // Rollback
                return { ok: false, error: `Insufficient balance. Need ${STAKE} ETB` };
            }

            // Deduct stake: bonus first, then main
            if (bonusBalance >= STAKE) {
                bonusBalance -= STAKE;
            } else {
                const deductedMain = STAKE - bonusBalance;
                bonusBalance = 0;
                balance -= deductedMain;
            }

            await db.query('UPDATE users SET balance = $1, bonus_balance = $2 WHERE chat_id = $3', [balance, bonusBalance, userId]);

            // Finalize registration in user's list
            userCardList.push(cardId);
            this.playerCards.set(userId, userCardList);

            // Init marks for this card (FREE center auto-marked)
            const marks = this.playerMarks.get(userId) || {};
            marks[cardId] = new Set();
            this.playerMarks.set(userId, marks);

            return {
                ok: true,
                balance: balance,
                bonusBalance: bonusBalance,
                totalTaken: this.takenCards.size,
                winPot: this._winPot(),
            };
        } catch (e) {
            console.error('DB Error taking card', e);
            this.takenCards.delete(cardId); // Rollback
            return { ok: false, error: 'Database error' };
        }
    }

    async cancelCard(userId, cardId) {
        if (this.phase !== 'lobby') return { ok: false, error: 'Game already started' };
        const entry = this.takenCards.get(cardId);
        if (!entry || entry.userId !== userId)
            return { ok: false, error: 'Card not yours' };

        // Refund
        this.takenCards.delete(cardId);
        const list = (this.playerCards.get(userId) || []).filter(id => id !== cardId);
        this.playerCards.set(userId, list);

        let finalBalance = 0;
        let finalBonus = 0;
        try {
            const res = await db.query('SELECT balance, bonus_balance FROM users WHERE chat_id = $1', [userId]);
            if (res.rows.length > 0) {
                finalBalance = parseFloat(res.rows[0].balance) + STAKE;
                finalBonus = parseFloat(res.rows[0].bonus_balance || 0);
                await db.query('UPDATE users SET balance = $1 WHERE chat_id = $2', [finalBalance, userId]);
            }
        } catch (e) {
            console.error('DB Error cancelling card', e);
        }

        return {
            ok: true,
            balance: finalBalance,
            bonusBalance: finalBonus,
            totalTaken: this.takenCards.size,
            winPot: this._winPot(),
        };
    }

    // ─── Player manually marks a number on their card ─────────────────────────

    markNumber(userId, cardId, number) {
        if (this.phase !== 'playing') return;
        const entry = this.takenCards.get(cardId);
        if (!entry || entry.userId !== userId) return;

        const marks = this.playerMarks.get(userId) || {};
        if (!marks[cardId]) marks[cardId] = new Set();
        if (marks[cardId].has(number)) {
            marks[cardId].delete(number); // toggle off
        } else {
            marks[cardId].add(number);
        }
        this.playerMarks.set(userId, marks);
    }

    // ─── Bingo claim ──────────────────────────────────────────────────────────

    async claimBingo(userId, cardId) {
        if (this.phase !== 'playing') return { ok: false, error: 'Game not in progress' };
        if (this.suspendedCards.has(cardId)) return { ok: false, error: 'Card suspended' };
        if (this.winners.some(w => w.cardId === cardId)) return { ok: false, error: 'Already won' };
        // Prevent duplicate claims for same card in the same window
        if (this.pendingBingoClaims.has(cardId)) return { ok: false, error: 'Bingo already claimed for this card' };

        const entry = this.takenCards.get(cardId);
        if (!entry || entry.userId !== userId)
            return { ok: false, error: 'Card not yours' };

        const card = BINGO_CARDS[cardId - 1];

        // ── Late Bingo Check ───────────────────────────────────────────────────
        if (this.lastWinCallIndex.has(cardId)) {
            const latestWinCall = this.lastWinCallIndex.get(cardId);
            const currentCall = this.calledNumbers.length;
            if (currentCall > latestWinCall) {
                this.suspendedCards.add(cardId);
                console.log(`[LateBingo] Card ${cardId} suspended — latest win was at call ${latestWinCall}, claimed at ${currentCall}`);
                return { ok: false, suspended: true, lateBingo: true };
            }
        }
        // ──────────────────────────────────────────────────────────────────────

        if (countWinPatterns(card, this.calledNumbers) >= 2) {
            // Valid win (2+ lines) — add to pending claims for this window
            this.pendingBingoClaims.set(cardId, { userId, userName: this.userNames.get(userId) });
            console.log(`[ClaimBingo] Card ${cardId} claim registered — pending window close`);
            return { ok: true, pending: true };
        } else {
            // False bingo — suspend card (includes single-line claims)
            this.suspendedCards.add(cardId);
            return { ok: false, suspended: true };
        }
    }

    _findAllWinners() {
        const winners = [];
        for (const [cardId, { userId, userName }] of this.takenCards.entries()) {
            if (this.suspendedCards.has(cardId)) continue;
            const card = BINGO_CARDS[cardId - 1];
            const winningLines = getWinningLines(card, this.calledNumbers);
            if (winningLines.length > 0) {
                winners.push({ userId, userName, cardId, winningLines });
            }
        }
        return winners;
    }

    async _endGame(winners) {
        this._clearIntervals();
        this.phase = 'ended';
        this.winners = winners;

        const totalPot = this._winPot();
        const prize = winners.length > 0
            ? Math.floor((totalPot / winners.length) * 100) / 100
            : 0;

        // ── Enrich winners with user display info ─────────────────────────────
        const enrichedWinners = await Promise.all(winners.map(async (w) => {
            let displayName = w.userName || `Player_${w.userId}`;
            let maskedPhone = null;
            try {
                const res = await db.query(
                    'SELECT first_name, username, phone_number FROM users WHERE chat_id = $1',
                    [w.userId]
                );
                if (res.rows.length > 0) {
                    const row = res.rows[0];
                    displayName = row.first_name || row.username || displayName;
                    if (row.phone_number) {
                        const p = row.phone_number.replace(/\D/g, '');
                        if (p.length >= 8) {
                            maskedPhone = p.slice(0, 4) + '****' + p.slice(-4);
                        } else {
                            maskedPhone = '****' + p.slice(-4);
                        }
                    }
                }
            } catch (e) {
                console.warn('[endGame] Could not fetch user display info:', e.message);
            }
            const wInfo = {
                ...w,
                prize,
                displayName,
                maskedPhone,
                card: BINGO_CARDS[w.cardId - 1],
                calledNumbers: this.calledNumbers,
            };
            return wInfo;
        }));

        // Pay out
        for (const w of winners) {
            try {
                const res = await db.query('SELECT balance FROM users WHERE chat_id = $1', [w.userId]);
                if (res.rows.length > 0) {
                    const bal = parseFloat(res.rows[0].balance) + prize;
                    await db.query('UPDATE users SET balance = $1 WHERE chat_id = $2', [bal, w.userId]);
                }
            } catch (e) {
                console.error('DB Error checking out winner pot', e);
            }
        }

        // ── Save Game History ────────────────────────────────────────────────
        try {
            const historyWinners = enrichedWinners.map(w => ({ id: w.userId, name: w.displayName, prize: w.prize }));
            await db.query(
                'INSERT INTO game_history (winners, total_pot, stake, player_count) VALUES ($1, $2, $3, $4)',
                [JSON.stringify(historyWinners), totalPot, STAKE, this.takenCards.size > 0 ? new Set([...this.takenCards.values()].map(v => v.userId)).size : 0]
            );
        } catch (e) {
            console.error('DB Error saving game history', e);
        }
        // ───────────────────────────────────────────────────────────────────

        this.io.emit('gameOver', {
            winners: enrichedWinners,
            totalPot,
            prize,
        });

        // Auto-reset after delay
        setTimeout(() => {
            this._reset();
            this.io.emit('gameReset', { message: 'New game starting!' });
            this.startLobby();
        }, RESULT_DISPLAY * 1000);
    }

    // ─── Helpers ──────────────────────────────────────────────────────────────

    /**
     * Pay agent commissions for all taken cards at game start.
     * This is deferred from takeCard() so cancelled cards don't cost commission.
     */
    async _payAgentCommissions() {
        // Collect unique (userId -> inviterId) pairs to avoid duplicate per-user queries
        const userInviters = new Map(); // userId -> inviterId

        for (const [, { userId }] of this.takenCards.entries()) {
            if (userInviters.has(userId)) continue;
            try {
                const res = await db.query(
                    'SELECT referred_by FROM users WHERE chat_id = $1',
                    [userId]
                );
                const inviterId = res.rows[0]?.referred_by;
                if (inviterId) userInviters.set(userId, inviterId);
            } catch (e) {
                console.warn(`[GameState] _payAgentCommissions: could not query user ${userId}:`, e.message);
            }
        }

        // Now pay commission for every card in the game
        for (const [, { userId }] of this.takenCards.entries()) {
            const inviterId = userInviters.get(userId);
            if (!inviterId) continue;
            try {
                await db.query(
                    'UPDATE agents SET balance = balance + $1 WHERE chat_id = $2 AND is_approved = TRUE AND is_blocked = FALSE',
                    [AGENT_COMMISSION, inviterId]
                );
                await db.query(
                    'INSERT INTO agent_earnings (agent_id, user_id, amount) VALUES ($1, $2, $3)',
                    [inviterId, userId, AGENT_COMMISSION]
                );
                console.log(`[Commission] Paid ${AGENT_COMMISSION} ETB to agent ${inviterId} for user ${userId}`);
            } catch (e) {
                console.error(`[GameState] Commission payment failed for agent ${inviterId}:`, e.message);
            }
        }
    }

    _winPot() {
        return this.takenCards.size * PRIZE_PER_CARD;
    }

    _takenCardsPublic() {
        const obj = {};
        for (const [cardId, info] of this.takenCards.entries()) {
            obj[cardId] = { userName: info.userName };
        }
        return obj;
    }

    async getFullState(userId) {
        let balance = 0;
        let bonusBalance = 0;
        try {
            const res = await db.query('SELECT balance, bonus_balance FROM users WHERE chat_id = $1', [userId]);
            if (res.rows.length > 0) {
                balance = parseFloat(res.rows[0].balance);
                bonusBalance = parseFloat(res.rows[0].bonus_balance || 0);
            }
        } catch (e) {
            console.error('DB Error getting full state balance', e);
        }

        return {
            phase: this.phase,
            timer: this.timer,
            totalTaken: this.takenCards.size,
            takenCards: this._takenCardsPublic(),
            calledNumbers: this.calledNumbers,
            winPot: this._winPot(),
            balance: balance,
            bonusBalance: bonusBalance,
            maintenanceMode: MAINTENANCE_MODE,
            stake: STAKE,
            myCards: this.playerCards.get(userId) || [],
            suspendedCards: [...this.suspendedCards],
            winners: this.winners,
            cards: BINGO_CARDS,
            playerCount: new Set([...this.takenCards.values()].map(v => v.userId)).size,
            myMarks: (() => {
                const marks = this.playerMarks.get(userId) || {};
                const serialized = {};
                for (const cardId in marks) {
                    serialized[cardId] = Array.from(marks[cardId]);
                }
                return serialized;
            })(),
        };
    }
    setAutoMode(userId, enabled) {
        if (!userId) return;
        const uId = String(userId);
        this.playerAutoModes.set(uId, !!enabled);
        console.log(`[GameState] Auto bingo preference updated for user ${uId}: ${!!enabled}`);
    }
}

const instance = new GameState();
module.exports = instance;
module.exports.reloadSettings = loadGameSettings;

// Load settings AFTER instance is exported
setTimeout(loadGameSettings, 0);
