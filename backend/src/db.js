const { Pool } = require('pg');
require('dotenv').config();

const poolConfig = process.env.DATABASE_URL 
    ? { connectionString: process.env.DATABASE_URL }
    : {
        user: process.env.DB_USER,
        host: process.env.DB_HOST,
        database: process.env.DB_NAME,
        password: process.env.DB_PASSWORD,
        port: process.env.DB_PORT || 5432,
    };

const pool = new Pool(poolConfig);

pool.on('error', (err, client) => {
    console.error('Unexpected error on idle client', err);
    process.exit(-1);
});

// Initialize database
async function initDB() {
    try {
        await pool.query(`
            CREATE TABLE IF NOT EXISTS users (
                chat_id BIGINT PRIMARY KEY,
                phone_number VARCHAR(20),
                first_name VARCHAR(100),
                last_name VARCHAR(100),
                username VARCHAR(100),
                balance DECIMAL(10, 2) DEFAULT 0.00,
                is_blocked BOOLEAN DEFAULT FALSE
            );
        `);
        await pool.query(`
            ALTER TABLE users ADD COLUMN IF NOT EXISTS is_blocked BOOLEAN DEFAULT FALSE;
        `);
        console.log('[Database] users table checked');
        // Add referred_by for agent commission tracking
        await pool.query(`
            ALTER TABLE users ADD COLUMN IF NOT EXISTS referred_by BIGINT;
        `);
        console.log('[Database] users.referred_by checked');
        // Add locked_balance for tracking funds during withdrawal
        await pool.query(`
            ALTER TABLE users ADD COLUMN IF NOT EXISTS locked_balance DECIMAL(10, 2) DEFAULT 0.00;
        `);
        await pool.query(`
            ALTER TABLE users ADD COLUMN IF NOT EXISTS bonus_balance DECIMAL(10, 2) DEFAULT 0.00;
        `);
        console.log('[Database] users.created_at checked');
        await pool.query(`
            CREATE TABLE IF NOT EXISTS deposits (
                id SERIAL PRIMARY KEY,
                chat_id BIGINT REFERENCES users(chat_id),
                tx_id VARCHAR(100) UNIQUE,
                amount DECIMAL(10,2),
                method VARCHAR(50),
                created_at TIMESTAMP DEFAULT NOW()
            );
        `);
        await pool.query(`
            ALTER TABLE deposits ADD COLUMN IF NOT EXISTS admin_id BIGINT;
        `);
        console.log('[Database] deposits table checked');
        // Add withdrawals table
        await pool.query(`
            CREATE TABLE IF NOT EXISTS withdrawals (
                id SERIAL PRIMARY KEY,
                chat_id BIGINT REFERENCES users(chat_id),
                amount DECIMAL(10,2),
                method VARCHAR(50),
                account_name VARCHAR(255),
                account_details VARCHAR(255),
                status VARCHAR(20) DEFAULT 'pending',
                created_at TIMESTAMP DEFAULT NOW()
            );
        `);
        await pool.query(`
            ALTER TABLE withdrawals ADD COLUMN IF NOT EXISTS account_name VARCHAR(255);
        `);
        console.log('[Database] withdrawals table checked');
        // ── Agent tables ────────────────────────────────────────────────────────
        await pool.query(`
            CREATE TABLE IF NOT EXISTS agents (
                chat_id BIGINT PRIMARY KEY,
                first_name VARCHAR(100),
                username VARCHAR(100),
                balance DECIMAL(10,2) DEFAULT 0.00,
                is_approved BOOLEAN DEFAULT FALSE,
                referral_code VARCHAR(50) UNIQUE,
                created_at TIMESTAMP DEFAULT NOW()
            );
        `);
        console.log('[Database] agents table checked');
        await pool.query(`
            ALTER TABLE agents ADD COLUMN IF NOT EXISTS referral_code VARCHAR(50);
        `);
        await pool.query(`
            CREATE TABLE IF NOT EXISTS pending_agents (
                chat_id BIGINT PRIMARY KEY,
                first_name VARCHAR(100),
                last_name  VARCHAR(100),
                username   VARCHAR(100),
                phone      VARCHAR(20),
                requested_at TIMESTAMP DEFAULT NOW()
            );
        `);
        console.log('[Database] pending_agents table checked');
        // Add FK after agents table exists (safe to run repeatedly)
        await pool.query(`
            DO $$
            BEGIN
                IF NOT EXISTS (
                    SELECT 1 FROM pg_constraint WHERE conname = 'users_referred_by_fkey'
                ) THEN
                    ALTER TABLE users ADD CONSTRAINT users_referred_by_fkey
                    FOREIGN KEY (referred_by) REFERENCES agents(chat_id);
                END IF;
            END;
            $$;
        `);
        console.log('[Database] Foreign keys checked');
        await pool.query(`
            CREATE TABLE IF NOT EXISTS agent_earnings (
                id SERIAL PRIMARY KEY,
                agent_id BIGINT REFERENCES agents(chat_id),
                user_id BIGINT REFERENCES users(chat_id),
                amount DECIMAL(10,2),
                created_at TIMESTAMP DEFAULT NOW()
            );
        `);
        await pool.query(`
            CREATE TABLE IF NOT EXISTS agent_withdrawals (
                id SERIAL PRIMARY KEY,
                agent_id BIGINT REFERENCES agents(chat_id),
                amount DECIMAL(10,2),
                method VARCHAR(50),
                account_name VARCHAR(255),
                account_details VARCHAR(255),
                status VARCHAR(20) DEFAULT 'pending',
                created_at TIMESTAMP DEFAULT NOW()
            );
        `);
        await pool.query(`
            ALTER TABLE agent_withdrawals ADD COLUMN IF NOT EXISTS account_name VARCHAR(255);
        `);
        console.log('[Database] agent_withdrawals table checked');
        // ── Admin tables ──────────────────────────────────────────────────────────
        await pool.query(`
            CREATE TABLE IF NOT EXISTS admins (
                chat_id BIGINT PRIMARY KEY,
                username VARCHAR(100),
                added_by BIGINT,
                created_at TIMESTAMP DEFAULT NOW()
            );
        `);
        // Add permissions JSON column for RBAC
        await pool.query(`
            ALTER TABLE admins ADD COLUMN IF NOT EXISTS permissions TEXT DEFAULT '{}';
        `);
        // Seed the root admin (SEED_ADMIN_ID from env) if not already present
        if (process.env.SEED_ADMIN_ID) {
            await pool.query(`
                ALTER TABLE admins ADD COLUMN IF NOT EXISTS role VARCHAR(20) DEFAULT 'ADMIN';
            `);
            await pool.query(`
                INSERT INTO admins (chat_id, username, added_by, role)
                VALUES ($1, 'root_admin', $1, 'SUPER_ADMIN')
                ON CONFLICT (chat_id) DO UPDATE SET role = 'SUPER_ADMIN';
            `, [process.env.SEED_ADMIN_ID]);
        }
        await pool.query(`
            CREATE TABLE IF NOT EXISTS system_settings (
                key VARCHAR(50) PRIMARY KEY,
                value VARCHAR(100) NOT NULL,
                updated_at TIMESTAMP DEFAULT NOW()
            );
        `);
        // Seed default settings
        await pool.query(`
            INSERT INTO system_settings (key, value) VALUES
                ('stake', '20'),
                ('system_fee', '4'),
                ('agent_commission', '1'),
                ('min_deposit', '50'),
                ('max_deposit', '10000'),
                ('min_withdrawal', '100'),
                ('max_withdrawal', '5000'),
                ('maintenance_mode', 'false'),
                ('kill_deposits', 'false'),
                ('kill_withdrawals', 'false'),
                ('kill_games', 'false')
            ON CONFLICT (key) DO NOTHING;
        `);
        await pool.query(`
            CREATE TABLE IF NOT EXISTS message_templates (
                key VARCHAR(50) PRIMARY KEY,
                template TEXT NOT NULL,
                updated_at TIMESTAMP DEFAULT NOW()
            );
        `);
        // Seed default templates
        await pool.query(`
            INSERT INTO message_templates (key, template) VALUES
                ('deposit_success', '✅ *Deposit Successful!*\n\n💰 Amount: *{amount} ETB*\n🆔 TX ID: \`{txId}\`\nNew Balance: *{balance} ETB*'),
                ('withdraw_success', '💸 *Withdrawal Approved!*\n\n💰 Amount: *{amount} ETB*\nNew Balance: *{balance} ETB*'),
                ('game_win', '🎉 *Congratulations! You Won!*\n\n💰 Prize: *{amount} ETB*\nNew Balance: *{balance} ETB*'),
                ('welcome_bonus', '🎁 *Welcome Bonus!*\n\nYou received *{amount} ETB* as a welcome gift! 🦁')
            ON CONFLICT (key) DO NOTHING;
        `);
        await pool.query(`
            CREATE TABLE IF NOT EXISTS admin_log (
                id SERIAL PRIMARY KEY,
                admin_id BIGINT,
                action VARCHAR(100),
                target VARCHAR(100),
                detail TEXT,
                created_at TIMESTAMP DEFAULT NOW()
            );
        `);
        // is_blocked for agents
        await pool.query(`
            ALTER TABLE agents ADD COLUMN IF NOT EXISTS is_blocked BOOLEAN DEFAULT FALSE;
        `);

        // Add referral bonus columns and is_frozen
        await pool.query(`
            ALTER TABLE users ADD COLUMN IF NOT EXISTS received_welcome_bonus BOOLEAN DEFAULT FALSE;
            ALTER TABLE users ADD COLUMN IF NOT EXISTS inviter_bonus_paid BOOLEAN DEFAULT FALSE;
            ALTER TABLE users ADD COLUMN IF NOT EXISTS is_frozen BOOLEAN DEFAULT FALSE;
        `);

        // Remove agent-only constraint on referred_by to allow any user to invite
        await pool.query(`
            ALTER TABLE users DROP CONSTRAINT IF EXISTS users_referred_by_fkey;
        `);

        // ── New Analytics & Audit Tables ──────────────────────────────────────────
        await pool.query(`
            CREATE TABLE IF NOT EXISTS game_history (
                id SERIAL PRIMARY KEY,
                winners JSONB,
                total_pot DECIMAL(10,2),
                stake DECIMAL(10,2),
                player_count INTEGER,
                created_at TIMESTAMP DEFAULT NOW()
            );
        `);
        console.log('[Database] game_history table checked');

        await pool.query(`
            CREATE TABLE IF NOT EXISTS suspicious_logs (
                id SERIAL PRIMARY KEY,
                chat_id BIGINT,
                type VARCHAR(50),
                details TEXT,
                created_at TIMESTAMP DEFAULT NOW()
            );
        `);
        console.log('[Database] suspicious_logs table checked');

        await pool.query(`
            CREATE TABLE IF NOT EXISTS used_transactions (
                tx_id VARCHAR(100) PRIMARY KEY,
                bank VARCHAR(50),
                amount DECIMAL(10,2),
                receiver_name VARCHAR(200),
                receiver_account VARCHAR(100),
                sender_name VARCHAR(200),
                sender_account VARCHAR(100),
                tx_date VARCHAR(100),
                marked_by BIGINT,
                marked_at TIMESTAMP DEFAULT NOW()
            );
        `);
        console.log('[Database] used_transactions table checked');

        console.log('[Database] Tables initialized');
    } catch (err) {
        console.error('[Database] Error initializing database:', err);
    }
}

const dbReady = initDB();

module.exports = {
    query: (text, params) => pool.query(text, params),
    dbReady
};
