/**
 * telegramBot.js
 * Telegram bot integration for Ras Bingo.
 * Handles registration, play, deposit, withdraw, transfer, agent, contact commands.
 */

require('dotenv').config();
const TelegramBot = require('node-telegram-bot-api');

const db = require('./db');
const { verifyTelebirr, verifyCBEBirr, verifyCBE, verifyAbyssinia } = require('./utils/scraper');

const BOT_TOKEN = process.env.BOT_TOKEN;
const WEBAPP_URL = process.env.WEBAPP_URL || 'https://your-frontend-url.com';
const SUPPORT_USERNAME = '@rasbingosupport';

// Payment account details
const ACCOUNTS = {
    telebirr: { number: '0940072277', name: 'Yonatan' },
    cbebirr: { number: '0940072277', name: 'Yonatan' },
    cbe: { number: '1000708792067', name: 'Yonatan' },
    abyssinia: { number: '251511349', name: 'Yonatan' },
};

if (!BOT_TOKEN) {
    console.warn('[TelegramBot] BOT_TOKEN not set in .env — bot disabled');
    module.exports = null;
} else {
    const botCommands = [
        { command: 'play', description: 'Start play' },
        { command: 'balance', description: 'balance' },
        { command: 'deposit', description: 'Deposit' },
        { command: 'withdraw', description: 'Withdraw' },
        { command: 'transfer', description: 'Transfer' },
        { command: 'agent', description: 'agent' },
        { command: 'invite', description: 'Invite & Earn' },
        { command: 'contact', description: 'Support' }
    ];

    const adminBot = require('./adminBot');

    async function checkMaintenance(chatId) {
        const settings = adminBot.getSettings();
        if (settings.maintenance_mode === true || settings.maintenance_mode === 'true') {
            const isAdmin = await db.query('SELECT 1 FROM admins WHERE chat_id = $1', [chatId]);
            if (isAdmin.rows.length === 0) {
                bot.sendMessage(chatId, '🛠 *System Maintenance*\n\nRas Bingo is currently undergoing maintenance. Deposits, withdrawals, and game entries are temporarily paused. Please try again later!', { parse_mode: 'Markdown' });
                return true;
            }
        }
        return false;
    }

    const bot = new TelegramBot(BOT_TOKEN, { webHook: false });

    // Patch sendMessage to log outgoing messages
    const originalSendMessage = bot.sendMessage.bind(bot);
    bot.sendMessage = async (...args) => {
        console.log(`[TelegramBot] Sending message to ${args[0]}: "${args[1].slice(0, 50)}..."`);
        return originalSendMessage(...args);
    };

    bot.setMyCommands(botCommands).catch(err => console.error('Failed to set bot commands:', err));

    bot.on('message', (msg) => {
        console.log(`[TelegramBot] Received message from ${msg.chat.id}: "${msg.text || '[not text]'}"`);
    });

    async function logSuspicious(chatId, type, details) {
        try {
            await db.query(
                `INSERT INTO suspicious_logs (chat_id, type, details) VALUES ($1, $2, $3)`,
                [chatId, type, details]
            );
            console.log(`[Security] Logged suspicious activity for ${chatId}: ${type}`);
        } catch (e) {
            console.error('[Security] Error logging suspicious activity:', e);
        }
    }

    // ─── In-memory state tracking ──────────────────────────────────────────────────────
    const pendingDeposit = {};
    const pendingWithdrawal = {};
    const pendingTransfer = {};
    const pendingReferral = {};  // { [chatId]: agentChatId } — set during /start with ref param


    // ─── Helper: requireRegistered ────────────────────────────────────────────────
    async function isRegistered(chatId) {
        const result = await db.query('SELECT chat_id FROM users WHERE chat_id = $1', [chatId]);
        return result.rows.length > 0;
    }

    // ─── Helper: sendPlayLink ────────────────────────────────────────────────────
    function sendPlayLink(chatId) {
        bot.sendMessage(chatId, '🎱 Enjoy playing Ras Bingo.', {
            reply_markup: {
                inline_keyboard: [
                    [{ text: '🎲 Play', web_app: { url: WEBAPP_URL } }]
                ],
            },
        });
    }

    // ─── /start ──────────────────────────────────────────────────────────────────
    bot.onText(/\/start(?:\s+(\S+))?/, async (msg, match) => {
        const chatId = msg.chat.id;
        if (await checkMaintenance(chatId)) return;
        const param = match?.[1] || '';            // e.g. "ref_123456789"
        try {
            const alreadyRegistered = await isRegistered(chatId);

            // ── Handle referral deep link (only for NEW / unregistered users) ──
            if (param.startsWith('ref_') && !alreadyRegistered) {
                const agentChatId = param.slice(4);   // strip "ref_"
                if (agentChatId && chatId !== parseInt(agentChatId, 10)) {
                    try {
                        // Store for after phone-number registration
                        pendingReferral[chatId] = agentChatId;
                    } catch (refErr) {
                        console.error('[TelegramBot] Referral link error:', refErr);
                    }
                }
            }

            if (!alreadyRegistered) {
                bot.sendMessage(chatId, '📋 *Registration Process*\n\nPlease share your phone number to register automatically.\n\nUse the button below to share your phone number securely:', {
                    parse_mode: 'Markdown',
                    reply_markup: {
                        keyboard: [[{ text: '📱 Share Phone Number', request_contact: true }]],
                        resize_keyboard: true,
                        one_time_keyboard: true
                    },
                });
            } else {
                sendPlayLink(chatId);
            }
        } catch (err) {
            console.error('[TelegramBot] /start error:', err);
            bot.sendMessage(chatId, '⚠️ We encountered an issue while starting. Please try again later or contact support.', { parse_mode: 'Markdown' });
        }
    });

    // ─── Contact sharing (registration) ─────────────────────────────────────────────
    bot.on('contact', async (msg) => {
        const chatId = msg.chat.id;
        if (msg.contact?.phone_number) {
            try {
                const checkRes = await db.query('SELECT chat_id FROM users WHERE chat_id = $1', [chatId]);
                if (checkRes.rows.length === 0) {
                    await db.query(
                        'INSERT INTO users (chat_id, phone_number, first_name, last_name, username) VALUES ($1, $2, $3, $4, $5)',
                        [chatId, msg.contact.phone_number, msg.contact.first_name || '', msg.contact.last_name || '', msg.from.username || '']
                    );
                    // Give Universal Welcome Bonus (to bonus_balance) based on setting
                    const settings = adminBot.getSettings();
                    const welcomeBonus = settings.welcome_bonus !== undefined ? parseFloat(settings.welcome_bonus) : 20;

                    if (welcomeBonus > 0) {
                        await db.query(
                            'UPDATE users SET bonus_balance = bonus_balance + $1, received_welcome_bonus = TRUE WHERE chat_id = $2 AND received_welcome_bonus = FALSE',
                            [welcomeBonus, chatId]
                        );
                        bot.sendMessage(chatId, `🎁 *Welcome Bonus!* You received *${welcomeBonus} ETB* bonus for joining Ras Bingo!\n_Note: Bonus balance can only be used for playing._`, { parse_mode: 'Markdown' });
                    }

                    // Attach pending referral if any (for inviter bonus later)
                    if (pendingReferral[chatId]) {
                        const agentId = pendingReferral[chatId];
                        const inviterCheck = await db.query(
                            'SELECT chat_id FROM users WHERE chat_id = $1 UNION SELECT chat_id FROM agents WHERE chat_id = $1 AND is_approved = TRUE',
                            [agentId]
                        );
                        if (inviterCheck.rows.length > 0) {
                            await db.query(
                                'UPDATE users SET referred_by = $1 WHERE chat_id = $2',
                                [agentId, chatId]
                            );
                        }
                        delete pendingReferral[chatId];
                    }
                }
                bot.sendMessage(chatId, 'Thank you!\n\n-------------እንኳን በደህና መጡ!!-------------', {
                    reply_markup: { remove_keyboard: true }
                }).then(() => sendPlayLink(chatId));
            } catch (err) {
                console.error('[TelegramBot] contact error:', err);
                bot.sendMessage(chatId, '⚠️ There was a problem saving your registration. Please try again or contact support.', { parse_mode: 'Markdown' });
            }
        }
    });

    // ─── /play ───────────────────────────────────────────────────────────────────
    bot.onText(/\/play/, async (msg) => {
        const chatId = msg.chat.id;
        if (await checkMaintenance(chatId)) return;
        try {
            if (!(await isRegistered(chatId))) return bot.sendMessage(chatId, '⚠️ Please type /start to register first before playing.');
            sendPlayLink(chatId);
        } catch (err) {
            bot.sendMessage(chatId, '⚠️ There was an issue launching the game. Please try again.', { parse_mode: 'Markdown' });
        }
    });

    // ─── /balance ────────────────────────────────────────────────────────────────
    bot.onText(/\/balance/, async (msg) => {
        const chatId = msg.chat.id;
        if (await checkMaintenance(chatId)) return;
        try {
            const result = await db.query('SELECT balance, bonus_balance FROM users WHERE chat_id = $1', [chatId]);
            if (result.rows.length > 0) {
                const main = parseFloat(result.rows[0].balance);
                const bonus = parseFloat(result.rows[0].bonus_balance || 0);
                bot.sendMessage(chatId,
                    `🏦 *Your Balance*\n\n` +
                    `💰 Withdrawable: *${main.toFixed(2)} ETB*\n` +
                    `🎁 Bonus: *${bonus.toFixed(2)} ETB*\n\n` +
                    `Total Match Balance: *${(main + bonus).toFixed(2)} ETB*`,
                    { parse_mode: 'Markdown' });
            } else {
                bot.sendMessage(chatId, '⚠️ Please register first by typing /start.');
            }
        } catch (err) {
            console.error('[TelegramBot] /balance error:', err);
            bot.sendMessage(chatId, '⚠️ We couldn\'t retrieve your balance. Please try again in a moment.', { parse_mode: 'Markdown' });
        }
    });

    // ─── /deposit ────────────────────────────────────────────────────────────────
    bot.onText(/\/deposit/, async (msg) => {
        const chatId = msg.chat.id;
        if (await checkMaintenance(chatId)) return;

        const settings = adminBot.getSettings();
        if (settings.kill_deposits === true || settings.kill_deposits === 'true') {
            return bot.sendMessage(chatId, '🚫 *Deposits are temporarily disabled.* Please try again later.', { parse_mode: 'Markdown' });
        }

        try {
            if (!(await isRegistered(chatId))) return bot.sendMessage(chatId, '⚠️ Please type /start to register first.');
            // Clear any pending deposit state
            delete pendingDeposit[chatId];
            bot.sendMessage(chatId,
                '💳 *Deposit Funds*\n\nPlease choose your preferred payment method:',
                {
                    parse_mode: 'Markdown',
                    reply_markup: {
                        inline_keyboard: [
                            [
                                { text: '📱 Telebirr', callback_data: 'dep_telebirr' },
                                { text: '💳 CBEBirr', callback_data: 'dep_cbebirr' },
                            ],
                            [
                                { text: '🏦 CBE', callback_data: 'dep_cbe' },
                                { text: '🏦 Abyssinia (BOA)', callback_data: 'dep_abyssinia' },
                            ],
                        ]
                    }
                }
            );
        } catch (err) {
            console.error('[TelegramBot] /deposit error:', err);
            bot.sendMessage(chatId, '⚠️ Unable to process deposit request at this time. Please try again.', { parse_mode: 'Markdown' });
        }
    });

    // ─── Deposit method instruction messages ──────────────────────────────────────
    function depositInstructions(method) {
        const account = ACCOUNTS[method];
        const methodNames = {
            telebirr: '📱 Telebirr',
            cbebirr: '💳 CBEBirr',
            cbe: '🏦 CBE',
            abyssinia: '🏦 BOA',
        };
        const label = methodNames[method] || method;

        const isBOA = method === 'abyssinia';
        const stepIcon = isBOA ? '🏛️' : '📱';
        const stepsLabel = isBOA ? 'BOA Deposit Steps' : `${label.replace(/[📱💳🏦]\s?/g, '')} Deposit Steps`;
        const supportText = isBOA ? `${SUPPORT_USERNAME} ያናግሩ` : `${SUPPORT_USERNAME} ያናግሩ`;
        const copyPasteText = isBOA ? 'ኮፒ በማረግ በዚህ ቻት ፔስት አድርጉ' : 'ሙሉ በሙሉ ኮፒ (copy) በማረግ በዚህ ቻት ፔስት (paste) አድርጉ';

        return (
            `🏦 *${label} Deposit*\n\n` +
            `*Account:* \`${account.number}\` — ${account.name}\n\n` +
            `━━━━━━━━━━━━━━━\n` +
            `${stepIcon} *${stepsLabel}*\n\n` +
            `1️1 ከላይ ባለው የ ${label.replace(/[📱💳🏦]\s?/g, '')} አካውንት ገንዘቡን ያስገቡ።\n` +
            `2️⃣ ክፍያ ካደረጉ በኋላ የ ${label.replace(/[📱💳🏦]\s?/g, '')} የጹሁፍ መልክት (SMS) ይደርሳችኋል።\n` +
            `3️⃣ የደረሳችሁን SMS ${copyPasteText}።\n\n` +
            `💬 የክፍያ ችግር ካለ፣ ${supportText}።\n\n` +
            `━━━━━━━━━━━━━━━\n` +
            `📤 After sending payment, please paste the SMS confirmation below 👇`
        );
    }

    // ─── callback_query: deposit method button clicks ────────────────────────────

    function sendInvite(chatId) {
        const link = `https://t.me/${process.env.BINGO_BOT_USERNAME || 'RasBingo_Bot'}?start=ref_${chatId}`;
        const text = `🔗 *Your Invitation Link*\n\n` +
            `Share this link with your friends! When they register, they get *20 ETB* bonus!\n\n` +
            `Link: \`${link}\``;
        bot.sendMessage(chatId, text, { parse_mode: 'Markdown' });
    }

    // ─── callback_query: handle main menu invite button ──────────────────────────
    bot.on('callback_query', async (query) => {
        const chatId = query.message.chat.id;
        if (await checkMaintenance(chatId)) return bot.answerCallbackQuery(query.id);
        const data = query.data;
        bot.answerCallbackQuery(query.id);

        if (data === 'main_invite') {
            return sendInvite(chatId);
        }

        if (data.startsWith('wd_')) {
            const methodMap = { wd_telebirr: 'telebirr', wd_cbebirr: 'cbebirr', wd_cbe: 'cbe', wd_abyssinia: 'abyssinia' };
            const method = methodMap[data];
            if (!method) return;

            pendingWithdrawal[chatId] = { step: 'account_name', method };

            return bot.editMessageText(`💸 *Withdraw via ${method.toUpperCase()}*\n\n📝 Please enter the *Account Holder Name*:`, {
                chat_id: chatId, message_id: query.message.message_id, parse_mode: 'Markdown'
            });
        }

        const methodMap = { dep_telebirr: 'telebirr', dep_cbebirr: 'cbebirr', dep_cbe: 'cbe', dep_abyssinia: 'abyssinia' };
        const method = methodMap[data];
        if (!method) return;

        // Set pending deposit state so next text message is treated as SMS
        pendingDeposit[chatId] = { method };

        bot.editMessageText(depositInstructions(method), {
            chat_id: chatId,
            message_id: query.message.message_id,
            parse_mode: 'Markdown'
        });
    });

    // ─── SMS paste handler ────────────────────────────────────────────────────────
    // This intercepts any plain text message and checks if the user is in a pending deposit
    bot.on('message', async (msg) => {
        const chatId = msg.chat.id;
        if (await checkMaintenance(chatId)) return;

        // Only handle plain text messages (not commands or contact shares)
        if (!msg.text || msg.text.startsWith('/') || msg.contact) return;

        const textInput = msg.text.trim();

        // ─── TRANSFER STATE MACHINE ────────────────────────────────────────────────────
        if (pendingTransfer[chatId]) {
            const state = pendingTransfer[chatId];

            if (state.step === 'phone') {
                // Search for user by phone number (matching last 9 digits to be safe with prefixes)
                const phoneQuery = '%' + textInput.replace(/\s+/g, '').slice(-9);
                try {
                    const tRes = await db.query('SELECT chat_id, first_name, last_name, username, phone_number FROM users WHERE phone_number LIKE $1', [phoneQuery]);

                    if (tRes.rows.length === 0) {
                        delete pendingTransfer[chatId];
                        return bot.sendMessage(chatId, `❌ User with phone number \`${textInput}\` is not registered. Transfer cancelled.`, { parse_mode: 'Markdown' });
                    }

                    const targetUser = tRes.rows[0];
                    if (targetUser.chat_id === chatId) {
                        delete pendingTransfer[chatId];
                        return bot.sendMessage(chatId, `❌ You cannot transfer to yourself. Transfer cancelled.`);
                    }

                    state.targetChatId = targetUser.chat_id;
                    state.targetName = `${targetUser.first_name} ${targetUser.last_name || ''}`.trim() || targetUser.username || targetUser.phone_number;
                    state.step = 'amount';

                    return bot.sendMessage(chatId,
                        `👤 Receiver: *${state.targetName}*\n\nPlease enter the *amount* you want to transfer (Minimum: 20 ETB):`,
                        { parse_mode: 'Markdown' });
                } catch (err) {
                    console.error('[TelegramBot] Transfer phone check error:', err);
                    delete pendingTransfer[chatId];
                    return bot.sendMessage(chatId, '⚠️ We encountered an error checking that phone number. Please try again.', { parse_mode: 'Markdown' });
                }
            }

            if (state.step === 'amount') {
                const amount = parseFloat(textInput);
                if (isNaN(amount) || amount < 20) {
                    return bot.sendMessage(chatId, '❌ Invalid amount. Minimum transfer is *20 ETB*. Please enter a valid number:', { parse_mode: 'Markdown' });
                }

                try {
                    await db.query('BEGIN');
                    const userRes = await db.query('SELECT balance FROM users WHERE chat_id = $1 FOR UPDATE', [chatId]);
                    const currentBalance = parseFloat(userRes.rows[0].balance);

                    if (amount > currentBalance) {
                        await db.query('ROLLBACK');
                        return bot.sendMessage(chatId, `❌ Insufficient withdrawable balance.\nOnly main balance can be transferred. Your withdrawable balance is *${currentBalance.toFixed(2)} ETB*.\nPlease enter a lower amount:`, { parse_mode: 'Markdown' });
                    }

                    // Deduct from sender
                    await db.query('UPDATE users SET balance = balance - $1 WHERE chat_id = $2', [amount, chatId]);
                    // Add to receiver
                    await db.query('UPDATE users SET balance = balance + $1 WHERE chat_id = $2', [amount, state.targetChatId]);

                    await db.query('COMMIT');

                    bot.sendMessage(chatId, `✅ You sent *${amount.toFixed(2)} ETB* to *${state.targetName}* successfully!`, { parse_mode: 'Markdown' });

                    // Notify receiver smoothly
                    bot.sendMessage(state.targetChatId, `💵 You received *${amount.toFixed(2)} ETB* from a user!`).catch(() => { });

                    delete pendingTransfer[chatId];
                } catch (err) {
                    await db.query('ROLLBACK');
                    console.error('[TelegramBot] Transfer transaction error:', err);
                    bot.sendMessage(chatId, '⚠️ Transfer failed due to an internal error. Please try again later.', { parse_mode: 'Markdown' });
                    delete pendingTransfer[chatId];
                }
                return;
            }
        }

        // ─── WITHDRAWAL STATE MACHINE ──────────────────────────────────────────────────
        if (pendingWithdrawal[chatId]) {
            const state = pendingWithdrawal[chatId];

            if (state.step === 'account_name') {
                state.accountName = textInput;
                state.step = 'account';
                const promptText = (state.method === 'telebirr' || state.method === 'cbebirr')
                    ? '📱 Please enter your *phone number*:'
                    : '🏦 Please enter your *account number*:';
                return bot.sendMessage(chatId, `✅ Name saved: *${state.accountName}*\n\n${promptText}`, { parse_mode: 'Markdown' });
            }

            if (state.step === 'account') {
                state.accountDetails = textInput;
                state.step = 'amount';
                return bot.sendMessage(chatId, `💰 Account saved.\n\nPlease enter the *amount* you want to withdraw (Minimum: 100):`, { parse_mode: 'Markdown' });
            }

            if (state.step === 'amount') {
                const amount = parseFloat(textInput);
                const settings = adminBot.getSettings();
                if (isNaN(amount) || amount < parseFloat(settings.min_withdrawal || 100)) {
                    return bot.sendMessage(chatId, `❌ Minimum withdrawal is *${settings.min_withdrawal || 100} ETB*.`, { parse_mode: 'Markdown' });
                }
                if (amount > parseFloat(settings.max_withdrawal || 5000)) {
                    return bot.sendMessage(chatId, `❌ Maximum withdrawal per request is *${settings.max_withdrawal || 5000} ETB*.`, { parse_mode: 'Markdown' });
                }

                try {
                    // Start DB Transaction
                    await db.query('BEGIN');

                    const userRes = await db.query('SELECT balance FROM users WHERE chat_id = $1 FOR UPDATE', [chatId]);
                    const currentBalance = parseFloat(userRes.rows[0].balance);

                    if (amount > currentBalance) {
                        await db.query('ROLLBACK');
                        return bot.sendMessage(chatId,
                            `⚠️ *Insufficient Withdrawable Balance*\n\n` +
                            `Your main (withdrawable) balance is *${currentBalance.toFixed(2)} ETB*.\n` +
                            `Bonus balance ($${(await db.query('SELECT bonus_balance FROM users WHERE chat_id = $1', [chatId])).rows[0].bonus_balance} ETB) cannot be withdrawn.\n\n` +
                            `Please enter a lower amount:`,
                            { parse_mode: 'Markdown' }
                        );
                    }

                    // Deduct from balance, add to locked_balance
                    await db.query(`
                        UPDATE users 
                        SET balance = balance - $1, locked_balance = locked_balance + $1 
                        WHERE chat_id = $2
                    `, [amount, chatId]);

                    // Insert withdrawal request
                    const wdRes = await db.query(`
                        INSERT INTO withdrawals (chat_id, amount, method, account_name, account_details, status) 
                        VALUES ($1, $2, $3, $4, $5, 'pending') RETURNING id
                    `, [chatId, amount, state.method, state.accountName, state.accountDetails]);

                    await db.query('COMMIT');

                    const reqId = wdRes.rows[0].id;

                    bot.sendMessage(chatId, `✅ *Withdrawal request #${reqId} approved!*\n\nPlease wait a few minutes while we process your request manually. Your funds have been locked.`, { parse_mode: 'Markdown' });
                    delete pendingWithdrawal[chatId];

                    // TODO: Notify Admin bot here
                    console.log(`[Admin Notification Stub] New withdrawal request #${reqId} | User: ${chatId} | Amount: ${amount} | Method: ${state.method} | Account: ${state.accountDetails}`);

                } catch (err) {
                    await db.query('ROLLBACK');
                    console.error('[TelegramBot] Withdrawal transaction error:', err);
                    bot.sendMessage(chatId, '⚠️ Withdrawal request failed due to an internal error. Please try again later.', { parse_mode: 'Markdown' });
                    delete pendingWithdrawal[chatId];
                }
                return;
            }
        }

        // ─── DEPOSIT STATE MACHINE ─────────────────────────────────────────────────────
        // Not waiting for an SMS? Ignore.
        if (!pendingDeposit[chatId]) return;

        const { method } = pendingDeposit[chatId];
        const smsText = textInput;

        try {
            // ── Step 1: Extract receipt URL and TX ID ──
            // Primary:  extract the full receipt URL from the SMS (bank URL = tamper-proof source)
            // Fallback: if no link in SMS, extract TX ID and construct the known bank URL

            const urlPatterns = {
                telebirr: /(https?:\/\/transactioninfo\.ethiotelecom\.et\/receipt\/[A-Z0-9]+)/i,
                cbebirr: /(https?:\/\/cbepay1\.cbe\.com\.et\/aureceipt\?[^\s"']+)/i,
                cbe: /(https?:\/\/apps\.cbe\.com\.et:\d+\/\?id=[A-Z0-9]+)/i,
                abyssinia: /(https?:\/\/cs\.bankofabyssinia\.com\/slip\/\?trx=[A-Z0-9]+)/i,
            };

            // TX ID patterns to use when no URL is in the SMS
            const txIdPatterns = [
                /(?:txn?\s*id)[:\s]+([A-Z0-9]+)/i,
                /(?:transaction\s*(?:number|id|no\.?)[:\s]+)([A-Z0-9]+)/i,
                /[?&]TID=([A-Z0-9]+)/i,
                /[?&](?:id|trx)=([A-Z0-9]+)/i,
                /\/receipt\/([A-Z0-9]+)/i,
                /\b([A-Z0-9]{8,20})\b/,
            ];

            // Construct URL from TX ID for each bank
            const buildUrl = {
                telebirr: (id) => `https://transactioninfo.ethiotelecom.et/receipt/${id}`,
                cbebirr: (id) => {
                    const number = ACCOUNTS.cbebirr.number;
                    // Convert 09... to 2519...
                    const ph = number.startsWith('0') ? '251' + number.slice(1) : number;
                    return `https://cbepay1.cbe.com.et/aureceipt?TID=${id}&PH=${ph}`;
                },
                cbe: (id) => `https://apps.cbe.com.et:100/?id=${id}`,
                abyssinia: (id) => `https://cs.bankofabyssinia.com/slip/?trx=${id}`,
            };

            // Try primary: find full URL in SMS
            const urlMatch = smsText.match(urlPatterns[method]);
            let receiptUrl = urlMatch ? urlMatch[1] : null;
            let txId = null;

            if (receiptUrl) {
                // Extract TX ID from the URL for duplicate checking
                const idFromUrl = receiptUrl.match(/[/?](receipt\/|TID=|id=|trx=)([A-Z0-9]+)/i);
                txId = idFromUrl ? idFromUrl[2].toUpperCase() : null;
                console.log(`[Deposit] URL found in SMS. TX ID: ${txId}`);
            } else {
                // Fallback: extract TX ID from SMS text and build the URL
                for (const pattern of txIdPatterns) {
                    const match = smsText.match(pattern);
                    if (match && match[1]) { txId = match[1].toUpperCase(); break; }
                }
                if (txId && buildUrl[method]) {
                    receiptUrl = buildUrl[method](txId);
                    console.log(`[Deposit] No link in SMS — built URL from TX ID ${txId}: ${receiptUrl}`);
                }
            }

            if (!receiptUrl) {
                await logSuspicious(chatId, 'Malformed Deposit', `No URL/TXID found in SMS: ${smsText.slice(0, 100)}...`);
                return bot.sendMessage(chatId,
                    '❌ *Deposit Verification Failed*\n\n' +
                    `We could not find a receipt link or transaction ID in your message.\n\n` +
                    '📝 Please paste the *full SMS message* from your bank.\n\n' +
                    `💬 Need help? Contact ${SUPPORT_USERNAME}`,
                    { parse_mode: 'Markdown' }
                );
            }

            // ── Step 2: Check for duplicate transaction ──
            if (txId) {
                const dupCheck = await db.query('SELECT id FROM deposits WHERE tx_id = $1', [txId]);
                if (dupCheck.rows.length > 0) {
                    await logSuspicious(chatId, 'Duplicate TXID', `Attempted reuse of TXID: ${txId}`);
                    delete pendingDeposit[chatId];
                    return bot.sendMessage(chatId,
                        '❌ *Deposit Verification Failed*\n\n' +
                        `This transaction has already been verified and credited.\n\n` +
                        `💬 Need help? Contact ${SUPPORT_USERNAME}`,
                        { parse_mode: 'Markdown' }
                    );
                }
            }

            // ── Step 3: Secure Scrape Verification ──
            const verifyingMsg = await bot.sendMessage(chatId, `🔍 *Verifying your payment...*\nPlease wait a moment.`, { parse_mode: 'Markdown' });

            const account = ACCOUNTS[method];
            let verifyResult;

            if (method === 'telebirr') {
                verifyResult = await verifyTelebirr(receiptUrl, account.number, account.name);
            } else if (method === 'cbebirr') {
                verifyResult = await verifyCBEBirr(receiptUrl, account.number, account.name);
            } else if (method === 'cbe') {
                verifyResult = await verifyCBE(receiptUrl, account.number, account.name);
            } else if (method === 'abyssinia') {
                verifyResult = await verifyAbyssinia(receiptUrl, account.number, account.name);
            }

            if (!verifyResult || !verifyResult.ok) {
                await logSuspicious(chatId, 'Failed Scrape Verification', `TXID ${txId} via ${method}. Scraper rejected receipt.`);
                bot.deleteMessage(chatId, verifyingMsg.message_id).catch(() => { });
                delete pendingDeposit[chatId];
                return bot.sendMessage(chatId,
                    '❌ *Deposit Verification Failed*\n\n' +
                    `The transaction \`${txId}\` could not be verified.\n\n` +
                    `📝 Please ensure you have paid to the correct account: \`${account.number}\`\n\n` +
                    `💬 If you are sure this is correct, contact ${SUPPORT_USERNAME}`,
                    { parse_mode: 'Markdown' }
                );
            }

            const { amount, txDate } = verifyResult;

            // ── Step 4: Validate Transaction Age (Max 72 Hours) ──
            if (!txDate) {
                bot.deleteMessage(chatId, verifyingMsg.message_id).catch(() => { });
                delete pendingDeposit[chatId];
                return bot.sendMessage(chatId,
                    '❌ *Deposit Verification Failed*\n\n' +
                    `Could not verify the exact transaction date from the receipt. For security, this transaction cannot be processed automatically.\n\n` +
                    `💬 Please contact ${SUPPORT_USERNAME}`,
                    { parse_mode: 'Markdown' }
                );
            }

            const now = new Date();
            const diffMs = now - txDate;
            const diffHours = diffMs / (1000 * 60 * 60);

            if (diffHours > 48) {
                bot.deleteMessage(chatId, verifyingMsg.message_id).catch(() => { });
                delete pendingDeposit[chatId];
                return bot.sendMessage(chatId,
                    '❌ *Deposit Rejected*\n\n' +
                    'This transaction is too old. Transactions must be submitted within *48 hours* of transfer.\n\n' +
                    `Transaction Date: *${txDate.toLocaleString()}*`,
                    { parse_mode: 'Markdown' }
                );
            }

            // ── Step 5: All checks passed — credit balance and save to DB ──
            try {
                await db.query(
                    'INSERT INTO deposits (chat_id, tx_id, amount, method) VALUES ($1, $2, $3, $4)',
                    [chatId, txId, amount, method]
                );
            } catch (err) {
                if (err.code === '23505') { // Unique violation
                    bot.deleteMessage(chatId, verifyingMsg.message_id).catch(() => { });
                    delete pendingDeposit[chatId];

                    const msgText = `🚨 *FRAUD ALERT: Duplicate Transaction*\n\nUser: \`${chatId}\`\nTX ID: \`${txId}\`\nAmount: *${amount} ETB*\n\nThis user attempted to reuse a transaction ID!`;
                    if (ADMIN_CHAT_ID) adminBot.bot.sendMessage(ADMIN_CHAT_ID, msgText, { parse_mode: 'Markdown' }).catch(() => { });

                    return bot.sendMessage(chatId,
                        '❌ *Deposit Rejected*\n\n' +
                        'This transaction ID has already been used. Attempting to reuse transactions may lead to account suspension.',
                        { parse_mode: 'Markdown' }
                    );
                }
                throw err;
            }

            await db.query(
                'UPDATE users SET balance = balance + $1 WHERE chat_id = $2',
                [amount, chatId]
            );

            const balRes = await db.query('SELECT balance FROM users WHERE chat_id = $1', [chatId]);
            const newBalance = parseFloat(balRes.rows[0].balance).toFixed(2);

            bot.deleteMessage(chatId, verifyingMsg.message_id).catch(() => { });
            delete pendingDeposit[chatId];

            bot.sendMessage(chatId,
                `✅ *Deposit Successful!*\n\n` +
                `💰 Amount Credited: *${amount.toFixed(2)} ETB*\n` +
                `🔖 Transaction ID: \`${txId}\`\n` +
                `💳 Method: ${method.toUpperCase()}\n\n` +
                `📊 New Balance: *${newBalance} ETB*\n\n` +
                `Thank you! You can now play. Use /play to start. 🎱`,
                { parse_mode: 'Markdown' }
            );

        } catch (err) {
            console.error('[TelegramBot] SMS verification error:', err);
            bot.sendMessage(chatId, '⚠️ We encountered an internal error during verification. Please try again or contact support.', { parse_mode: 'Markdown' });
        }
    });

    // ─── /withdraw ───────────────────────────────────────────────────────────────
    bot.onText(/\/withdraw/, async (msg) => {
        const chatId = msg.chat.id;
        if (await checkMaintenance(chatId)) return;

        const settings = adminBot.getSettings();
        if (settings.kill_withdrawals === true || settings.kill_withdrawals === 'true') {
            return bot.sendMessage(chatId, '🚫 *Withdrawals are temporarily disabled.* Please try again later.', { parse_mode: 'Markdown' });
        }

        try {
            if (!(await isRegistered(chatId))) return bot.sendMessage(chatId, '⚠️ Please type /start to register first.');

            // Clear any pending state
            delete pendingDeposit[chatId];
            delete pendingWithdrawal[chatId];
            delete pendingTransfer[chatId];

            const res = await db.query('SELECT balance FROM users WHERE chat_id = $1', [chatId]);
            const balance = res.rows.length > 0 ? parseFloat(res.rows[0].balance) : 0;

            if (balance < 100) {
                return bot.sendMessage(chatId,
                    `❌ *Insufficient balance to withdraw.*\n\n` +
                    `Minimum withdraw amount is *100 ETB*\n` +
                    `Your current balance is *${balance.toFixed(2)} ETB*`,
                    { parse_mode: 'Markdown' }
                );
            }

            const pendingCheck = await db.query("SELECT id FROM withdrawals WHERE chat_id = $1 AND status = 'pending'", [chatId]);
            if (pendingCheck.rows.length > 0) {
                return bot.sendMessage(chatId,
                    `⏳ *Withdrawal Already Pending*\n\n` +
                    `You already have a pending withdrawal request. Please wait for it to be processed before requesting another one.`,
                    { parse_mode: 'Markdown' }
                );
            }

            // Balance is >= 100, show method selection
            bot.sendMessage(chatId,
                `💸 *Withdraw Funds*\n\n` +
                `💰 Current Balance: *${balance.toFixed(2)} ETB*\n\n` +
                `Please choose your preferred withdrawal method:`,
                {
                    parse_mode: 'Markdown',
                    reply_markup: {
                        inline_keyboard: [
                            [
                                { text: '📱 Telebirr', callback_data: 'wd_telebirr' },
                                { text: '💳 CBEBirr', callback_data: 'wd_cbebirr' },
                            ],
                            [
                                { text: '🏦 CBE', callback_data: 'wd_cbe' },
                                { text: '🏦 Abyssinia (BOA)', callback_data: 'wd_abyssinia' },
                            ],
                        ]
                    }
                }
            );
        } catch (err) {
            console.error('[TelegramBot] /withdraw error:', err);
            bot.sendMessage(chatId, '⚠️ There was an issue processing your withdrawal request. Please try again.', { parse_mode: 'Markdown' });
        }
    });

    // ─── /transfer ───────────────────────────────────────────────────────────────
    bot.onText(/\/transfer/, async (msg) => {
        const chatId = msg.chat.id;
        if (await checkMaintenance(chatId)) return;
        try {
            if (!(await isRegistered(chatId))) return bot.sendMessage(chatId, '⚠️ Please type /start to register first.');

            // Clear any pending state
            delete pendingDeposit[chatId];
            delete pendingWithdrawal[chatId];
            delete pendingTransfer[chatId];

            const res = await db.query('SELECT balance FROM users WHERE chat_id = $1', [chatId]);
            const balance = res.rows.length > 0 ? parseFloat(res.rows[0].balance) : 0;

            if (balance < 20) {
                return bot.sendMessage(chatId,
                    `❌ *Insufficient balance to transfer.*\n\n` +
                    `Minimum transfer amount is *20 ETB*\n` +
                    `Your current balance is *${balance.toFixed(2)} ETB*`,
                    { parse_mode: 'Markdown' }
                );
            }

            pendingTransfer[chatId] = { step: 'phone' };
            bot.sendMessage(chatId, `🔄 *Transfer Funds*\n\nPlease enter the receiver's *phone number*:`, { parse_mode: 'Markdown' });
        } catch (err) {
            console.error('[TelegramBot] /transfer error:', err);
            bot.sendMessage(chatId, 'An error occurred. Please try again.');
        }
    });

    // ─── /agent ────────────────────────────────────────────────────────────────
    bot.onText(/\/agent/, async (msg) => {
        const chatId = msg.chat.id;
        if (await checkMaintenance(chatId)) return;
        const AGENT_BOT_USERNAME = process.env.AGENT_BOT_USERNAME || 'the agent bot';
        bot.sendMessage(msg.chat.id,
            `💼 *Become a Ras Bingo Agent*\n\n` +
            `Earn commissions every time your invited players play!\n\n` +
            `💰 *Commission:* 1 ETB per card played by your invited users\n\n` +
            `👉 Register here as an agent:\n@${AGENT_BOT_USERNAME}`,
            { parse_mode: 'Markdown' }
        );
    });

    // ─── /contact ────────────────────────────────────────────────────────────────
    bot.onText(/\/contact/, (msg) => {
        bot.sendMessage(msg.chat.id,
            `🎧 *Customer Support*\n\nFor any questions or support, please contact: ${SUPPORT_USERNAME}`,
            { parse_mode: 'Markdown' }
        );
    });

    // ─── /invite ────────────────────────────────────────────────────────────────
    bot.onText(/\/invite/, async (msg) => {
        const chatId = msg.chat.id;
        if (await checkMaintenance(chatId)) return;
        sendInvite(chatId);
    });

    console.log('[TelegramBot] Main bot initialized (Webhook mode)');
    module.exports = {
        bot,
        processUpdate: (update) => bot.processUpdate(update)
    };
}
