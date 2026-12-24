const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const fs = require('fs');
const bcrypt = require('bcrypt');
const { generateRandomPassword } = require('./crypto');

const DB_PATH = path.join(__dirname, '../data/accounting.db');
let db = null;

function initDatabase() {
    const dir = path.dirname(DB_PATH);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

    db = new sqlite3.Database(DB_PATH, (err) => {
        if (err) { console.error('数据库连接失败:', err.message); process.exit(1); }
        // WAL：读写并发更好；synchronous=NORMAL：WAL 下兼顾安全与写入速度；
        // cache_size=-10240：缓存上限 10MB（负值单位 KB），控制 2G 内存机器占用；
        // busy_timeout=5000：写锁冲突时等待 5 秒，避免高频写入直接报 SQLITE_BUSY
        db.run('PRAGMA journal_mode=WAL;');
        db.run('PRAGMA synchronous=NORMAL;');
        db.run('PRAGMA cache_size=-10240;');
        db.run('PRAGMA busy_timeout=5000;');
        console.log('✅ 数据库连接成功');
        createTables();
    });
}

function createTables() {
    db.serialize(() => {
        db.run(`CREATE TABLE IF NOT EXISTS users (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT UNIQUE NOT NULL,
            password TEXT NOT NULL,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )`);

        db.run(`CREATE TABLE IF NOT EXISTS tabs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL,
            name TEXT NOT NULL,
            tab_type TEXT DEFAULT 'dedicated',
            tab_order INTEGER DEFAULT 0,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (user_id) REFERENCES users(id)
        )`);

        db.run(`CREATE TABLE IF NOT EXISTS column_defs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL,
            tab_id INTEGER NOT NULL,
            col_key TEXT NOT NULL,
            col_name TEXT NOT NULL,
            col_type TEXT DEFAULT 'text',
            col_options TEXT,
            col_width INTEGER DEFAULT 150,
            col_visible INTEGER DEFAULT 1,
            col_order INTEGER DEFAULT 0,
            is_system INTEGER DEFAULT 0,
            is_income INTEGER DEFAULT 0,
            col_owner TEXT DEFAULT 'server',
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (user_id) REFERENCES users(id),
            FOREIGN KEY (tab_id) REFERENCES tabs(id),
            UNIQUE(user_id, tab_id, col_key)
        )`);

        db.run(`CREATE TABLE IF NOT EXISTS records (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL,
            tab_id INTEGER NOT NULL,
            data TEXT NOT NULL,
            record_type TEXT DEFAULT 'server',
            parent_id INTEGER,
            sort_order INTEGER DEFAULT 0,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (user_id) REFERENCES users(id),
            FOREIGN KEY (tab_id) REFERENCES tabs(id),
            FOREIGN KEY (parent_id) REFERENCES records(id) ON DELETE CASCADE
        )`);

        db.run(`CREATE TABLE IF NOT EXISTS settings (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL,
            key TEXT NOT NULL,
            value TEXT,
            FOREIGN KEY (user_id) REFERENCES users(id),
            UNIQUE(user_id, key)
        )`);

        db.run(`CREATE TABLE IF NOT EXISTS income_records (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL,
            record_id INTEGER NOT NULL,
            tab_id INTEGER NOT NULL,
            amount REAL NOT NULL,
            income_date DATE NOT NULL,
            remark TEXT,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (user_id) REFERENCES users(id),
            FOREIGN KEY (record_id) REFERENCES records(id) ON DELETE CASCADE,
            FOREIGN KEY (tab_id) REFERENCES tabs(id)
        )`);

        db.run(`CREATE TABLE IF NOT EXISTS expense_records (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL,
            record_id INTEGER NOT NULL,
            tab_id INTEGER NOT NULL,
            amount REAL NOT NULL,
            expense_date DATE NOT NULL,
            remark TEXT,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (user_id) REFERENCES users(id),
            FOREIGN KEY (record_id) REFERENCES records(id) ON DELETE CASCADE,
            FOREIGN KEY (tab_id) REFERENCES tabs(id)
        )`);

        db.run(`CREATE TABLE IF NOT EXISTS conditional_formats (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL,
            tab_id INTEGER NOT NULL,
            col_key TEXT NOT NULL,
            condition_type TEXT NOT NULL,
            condition_value TEXT NOT NULL,
            text_color TEXT,
            is_bold INTEGER DEFAULT 0,
            sort_order INTEGER DEFAULT 0,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (user_id) REFERENCES users(id),
            FOREIGN KEY (tab_id) REFERENCES tabs(id)
        )`);

        db.run(`CREATE TABLE IF NOT EXISTS hosts (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL,
            name TEXT NOT NULL,
            host TEXT NOT NULL,
            port INTEGER DEFAULT 22,
            username TEXT NOT NULL,
            password TEXT,
            remark TEXT,
            sort_order INTEGER DEFAULT 0,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (user_id) REFERENCES users(id)
        )`);

        db.run(`CREATE TABLE IF NOT EXISTS command_folders (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL,
            name TEXT NOT NULL,
            sort_order INTEGER DEFAULT 0,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (user_id) REFERENCES users(id)
        )`);

        db.run(`CREATE TABLE IF NOT EXISTS saved_commands (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL,
            folder_id INTEGER,
            name TEXT NOT NULL,
            command TEXT NOT NULL,
            remark TEXT,
            sort_order INTEGER DEFAULT 0,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (user_id) REFERENCES users(id),
            FOREIGN KEY (folder_id) REFERENCES command_folders(id) ON DELETE CASCADE
        )`);

        // 主机支出明细表：每条记录对应一次"月数+1"的续费/购买行为
        // 单价 unit_price 为该笔明细生成时的单价；expense_date 可由用户编辑
        db.run(`CREATE TABLE IF NOT EXISTS host_expense_details (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL,
            record_id INTEGER NOT NULL,
            unit_price REAL NOT NULL DEFAULT 0,
            expense_date DATE NOT NULL,
            remark TEXT,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (user_id) REFERENCES users(id),
            FOREIGN KEY (record_id) REFERENCES records(id) ON DELETE CASCADE
        )`);
        db.run(`CREATE INDEX IF NOT EXISTS idx_host_expense_record ON host_expense_details(record_id)`);
        // 收入/支出明细：按 record_id 关联汇总（列表/财务统计），按 user_id+tab_id 拉取整标签明细
        db.run(`CREATE INDEX IF NOT EXISTS idx_income_record ON income_records(record_id)`);
        db.run(`CREATE INDEX IF NOT EXISTS idx_expense_record ON expense_records(record_id)`);
        db.run(`CREATE INDEX IF NOT EXISTS idx_income_user_tab ON income_records(user_id, tab_id)`);
        db.run(`CREATE INDEX IF NOT EXISTS idx_expense_user_tab ON expense_records(user_id, tab_id)`);
        db.run(`ALTER TABLE host_expense_details ADD COLUMN remark TEXT`, () => {});

        // Migration: add tab_type and tab_order to existing tabs table
        db.run(`ALTER TABLE tabs ADD COLUMN tab_type TEXT DEFAULT 'dedicated'`, () => {});
        db.run(`ALTER TABLE tabs ADD COLUMN tab_order INTEGER DEFAULT 0`, () => {});
        db.run(`ALTER TABLE column_defs ADD COLUMN col_owner TEXT DEFAULT 'server'`, (err) => {
            // 仅首次新增字段时回填内置客户列，之后允许用户自行调整归属
            if (!err) {
                db.run(`UPDATE column_defs SET col_owner = 'client' WHERE col_key IN ('client_purchase', 'client_expire', 'client_remaining', 'client_name', 'unit_price', 'fee')`, () => {});
            }
        });

        db.run(`ALTER TABLE records ADD COLUMN record_type TEXT DEFAULT 'server'`, () => {});
        db.run(`ALTER TABLE records ADD COLUMN parent_id INTEGER`, () => {});
        db.run(`ALTER TABLE records ADD COLUMN sort_order INTEGER DEFAULT 0`, () => {});
        db.run(`ALTER TABLE hosts ADD COLUMN last_connected DATETIME`, () => {});
        db.run(`ALTER TABLE hosts ADD COLUMN is_favorite INTEGER DEFAULT 0`, () => {});
        db.run(`ALTER TABLE hosts ADD COLUMN cloud_base_url TEXT`, () => {});
        db.run(`ALTER TABLE hosts ADD COLUMN cloud_product_id TEXT`, () => {});
        db.run(`ALTER TABLE hosts ADD COLUMN cloud_cookie TEXT`, () => {});
        db.run(`ALTER TABLE hosts ADD COLUMN cloud_last_fetch DATETIME`, () => {});
        db.run(`ALTER TABLE hosts ADD COLUMN cloud_flow_cache TEXT`, () => {});

        // 备忘标签表
        db.run(`CREATE TABLE IF NOT EXISTS memo_tags (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL,
            name TEXT NOT NULL,
            tag_order INTEGER DEFAULT 0,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (user_id) REFERENCES users(id)
        )`);

        // 备忘记录表
        db.run(`CREATE TABLE IF NOT EXISTS memos (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL,
            tag_id INTEGER NOT NULL,
            title TEXT NOT NULL DEFAULT '',
            content TEXT NOT NULL DEFAULT '',
            is_visible INTEGER DEFAULT 1,
            memo_order INTEGER DEFAULT 0,
            width_units INTEGER DEFAULT 1,
            height_units INTEGER DEFAULT 1,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (user_id) REFERENCES users(id),
            FOREIGN KEY (tag_id) REFERENCES memo_tags(id) ON DELETE CASCADE
        )`);

        db.run(`ALTER TABLE memos ADD COLUMN width_units INTEGER DEFAULT 1`, () => {});
        db.run(`ALTER TABLE memos ADD COLUMN height_units INTEGER DEFAULT 1`, () => {});

        // 网络报价标签表
        db.run(`CREATE TABLE IF NOT EXISTS network_quote_tags (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL,
            name TEXT NOT NULL,
            tag_order INTEGER DEFAULT 0,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (user_id) REFERENCES users(id)
        )`);

        // 网络报价数据表（存每个标签的完整表格数据，JSON 格式）
        db.run(`CREATE TABLE IF NOT EXISTS network_quote_data (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL,
            tag_id INTEGER NOT NULL,
            grid_data TEXT NOT NULL DEFAULT '{}',
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (user_id) REFERENCES users(id),
            FOREIGN KEY (tag_id) REFERENCES network_quote_tags(id) ON DELETE CASCADE
        )`);

        // ========== 主机状态监控 ==========
        // 被监控 VPS 通过 Agent 定时上报实时状态；focused/focused_at 用于"点开详情临时提速"
        db.run(`CREATE TABLE IF NOT EXISTS host_status (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL,
            name TEXT NOT NULL,
            agent_key TEXT UNIQUE NOT NULL,
            hostname TEXT DEFAULT '',
            ip TEXT DEFAULT '',
            os TEXT DEFAULT '',
            kernel TEXT DEFAULT '',
            arch TEXT DEFAULT '',
            cpu_model TEXT DEFAULT '',
            cpu_cores INTEGER DEFAULT 0,
            cpu_usage REAL DEFAULT 0,
            mem_total INTEGER DEFAULT 0,
            mem_used INTEGER DEFAULT 0,
            mem_usage REAL DEFAULT 0,
            swap_total INTEGER DEFAULT 0,
            swap_used INTEGER DEFAULT 0,
            disk_total INTEGER DEFAULT 0,
            disk_used INTEGER DEFAULT 0,
            disk_usage REAL DEFAULT 0,
            load_1 TEXT DEFAULT '',
            load_5 TEXT DEFAULT '',
            load_15 TEXT DEFAULT '',
            uptime INTEGER DEFAULT 0,
            net_iface TEXT DEFAULT '',
            processes INTEGER DEFAULT 0,
            login_users INTEGER DEFAULT 0,
            focused INTEGER DEFAULT 0,
            focused_at DATETIME,
            country TEXT DEFAULT '',
            country_name TEXT DEFAULT '',
            last_report_at DATETIME,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (user_id) REFERENCES users(id)
        )`);

        // 主机状态分类标签表
        db.run(`CREATE TABLE IF NOT EXISTS host_tags (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL,
            name TEXT NOT NULL,
            tag_order INTEGER DEFAULT 0,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (user_id) REFERENCES users(id)
        )`);

        // 每次上报落一条历史快照，用于趋势曲线与流量带宽统计
        db.run(`CREATE TABLE IF NOT EXISTS host_metric (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            host_id INTEGER NOT NULL,
            report_at DATETIME,
            cpu_usage REAL DEFAULT 0,
            mem_total INTEGER DEFAULT 0,
            mem_used INTEGER DEFAULT 0,
            mem_usage REAL DEFAULT 0,
            swap_total INTEGER DEFAULT 0,
            swap_used INTEGER DEFAULT 0,
            load_1 REAL DEFAULT 0,
            load_5 REAL DEFAULT 0,
            load_15 REAL DEFAULT 0,
            uptime INTEGER DEFAULT 0,
            rx_bytes INTEGER DEFAULT 0,
            tx_bytes INTEGER DEFAULT 0,
            disks TEXT DEFAULT '',
            processes INTEGER DEFAULT 0,
            login_users INTEGER DEFAULT 0,
            FOREIGN KEY (host_id) REFERENCES host_status(id) ON DELETE CASCADE
        )`);
        db.run(`CREATE INDEX IF NOT EXISTS idx_metric_host_time ON host_metric(host_id, report_at)`);

        // 老库补列（已存在则忽略错误）
        ['net_iface TEXT DEFAULT \'\'', 'processes INTEGER DEFAULT 0', 'login_users INTEGER DEFAULT 0', 'focused INTEGER DEFAULT 0', 'focused_at DATETIME', 'country TEXT DEFAULT \'\'', 'country_name TEXT DEFAULT \'\'', 'tag_id INTEGER DEFAULT 0', 'host_order INTEGER DEFAULT 0'].forEach(col => {
            db.run(`ALTER TABLE host_status ADD COLUMN ${col}`, () => {});
        });

        createDefaultAdmin();
        // 默认关闭注册功能（INSERT OR IGNORE 不更新已有记录，所以额外用 UPDATE 确保）
        db.run(`INSERT OR IGNORE INTO settings (user_id, key, value) VALUES (1, 'allow_register', 'false')`);
        db.run(`UPDATE settings SET value = 'false' WHERE key = 'allow_register' AND user_id = 1`);

        // 等前面的建表语句都执行完后再启动历史清理，避免启动瞬间表尚未创建
        db.run('SELECT 1', () => startMetricPurge());
    });
}

function createDefaultAdmin() {
    const username = process.env.ADMIN_USERNAME || 'admin';
    const password = process.env.ADMIN_PASSWORD || generateRandomPassword();

    db.get('SELECT id FROM users WHERE username = ?', [username], (err, row) => {
        if (err) return;
        if (!row) {
            const hashedPassword = bcrypt.hashSync(password, 10);
            db.run('INSERT INTO users (username, password) VALUES (?, ?)', [username, hashedPassword], function(err) {
                if (err) return;
                const newUserId = this.lastID;
                console.log('✅ 管理员账号已创建');
                console.log(`   用户名: ${username}`);
                console.log(`   密码: ${password}`);
                console.log('   ⚠️  请立即登录并修改密码！');
                // 将密码写入一次性文件，方便用户查看
                const credFile = path.join(__dirname, '../data/.admin_credentials');
                fs.writeFileSync(credFile, `用户名: ${username}\n密码: ${password}\n\n请登录后立即修改密码并删除此文件！\n`, { mode: 0o600 });
                console.log(`   凭证已保存到: ${credFile}`);
                createDefaultTabForUser(newUserId);
            });
        } else {
            const userId = row.id;
            db.get('SELECT id FROM tabs WHERE user_id = ? LIMIT 1', [userId], (err, tabRow) => {
                if (err) return;
                if (!tabRow) createDefaultTabForUser(userId);
            });
        }
    });
}

function createDefaultTabForUser(userId) {
    db.run('INSERT INTO tabs (user_id, name, tab_type) VALUES (?, ?, ?)', [userId, '默认', 'dedicated'], function(err) {
        if (err) return;
        const tabId = this.lastID;
        createDefaultColumnsForTab(userId, tabId, 'dedicated');
        console.log(`✅ 用户 ${userId} 的默认标签已创建`);
    });
}

function createDefaultColumnsForTab(userId, tabId, tabType) {
    let defaultColumns;
    if (tabType === 'simple') {
        defaultColumns = [
            { col_key: 'remark', col_name: '备注', col_type: 'text', col_order: 0 },
            { col_key: 'expense', col_name: '支出', col_type: 'text', col_order: 1, is_income: 2 },
            { col_key: 'fee', col_name: '收入', col_type: 'text', col_order: 2, is_income: 1 }
        ];
    } else if (tabType === 'shared') {
        defaultColumns = [
            { col_key: 'provider', col_name: '服务商', col_type: 'text', col_order: 0 },
            { col_key: 'months', col_name: '月数', col_type: 'number', col_order: 1 },
            { col_key: 'host_purchase', col_name: '主机购买时间', col_type: 'date', col_order: 2 },
            { col_key: 'host_expire', col_name: '主机到期时间', col_type: 'date', col_order: 3 },
            { col_key: 'host_remaining', col_name: '主机剩余天数', col_type: 'days_remaining', col_order: 4 },
            { col_key: 'ip_address', col_name: 'IP地址', col_type: 'text', col_order: 5 },
            { col_key: 'password', col_name: '密码', col_type: 'text', col_order: 6 },
            { col_key: 'domain', col_name: '域名', col_type: 'text', col_order: 7 },
            { col_key: 'remark', col_name: '备注', col_type: 'text', col_order: 8 },
            { col_key: 'address', col_name: '地址', col_type: 'address_select', col_options: JSON.stringify(['IP地址', '域名地址']), col_order: 9 },
            { col_key: 'expense', col_name: '支出', col_type: 'number', col_order: 10, is_income: 2 },
            { col_key: 'ip_info', col_name: 'IP信息', col_type: 'text', col_order: 11 },
            { col_key: 'client_purchase', col_name: '客户购买时间', col_type: 'date', col_order: 12 },
            { col_key: 'client_expire', col_name: '客户到期时间', col_type: 'date', col_order: 13 },
            { col_key: 'client_remaining', col_name: '客户剩余天数', col_type: 'days_remaining', col_order: 14 },
            { col_key: 'client_name', col_name: '客户名', col_type: 'text', col_order: 15 },
            { col_key: 'unit_price', col_name: '单价/备注', col_type: 'text', col_order: 16 },
            { col_key: 'fee', col_name: '收入', col_type: 'text', col_order: 17, is_income: 1 },
            { col_key: 'is_expired', col_name: '是否过期', col_type: 'text', col_order: 18 }
        ];
    } else {
        defaultColumns = [
            { col_key: 'provider', col_name: '服务商', col_type: 'text', col_order: 0 },
            { col_key: 'months', col_name: '月数', col_type: 'number', col_order: 1 },
            { col_key: 'host_purchase', col_name: '主机购买时间', col_type: 'date', col_order: 2 },
            { col_key: 'host_expire', col_name: '主机到期时间', col_type: 'date', col_order: 3 },
            { col_key: 'host_remaining', col_name: '主机剩余天数', col_type: 'days_remaining', col_order: 4 },
            { col_key: 'ip_address', col_name: 'IP地址', col_type: 'text', col_order: 5 },
            { col_key: 'password', col_name: '密码', col_type: 'text', col_order: 6 },
            { col_key: 'domain', col_name: '域名', col_type: 'text', col_order: 7 },
            { col_key: 'remark', col_name: '备注', col_type: 'text', col_order: 8 },
            { col_key: 'address', col_name: '地址', col_type: 'address_select', col_options: JSON.stringify(['IP地址', '域名地址']), col_order: 9 },
            { col_key: 'expense', col_name: '支出', col_type: 'number', col_order: 10, is_income: 2 },
            { col_key: 'ip_info', col_name: 'IP信息', col_type: 'text', col_order: 11 },
            { col_key: 'client_purchase', col_name: '客户购买时间', col_type: 'date', col_order: 12 },
            { col_key: 'client_expire', col_name: '客户到期时间', col_type: 'date', col_order: 13 },
            { col_key: 'client_remaining', col_name: '客户剩余天数', col_type: 'days_remaining', col_order: 14 },
            { col_key: 'client_name', col_name: '客户名', col_type: 'text', col_order: 15 },
            { col_key: 'unit_price', col_name: '单价/备注', col_type: 'text', col_order: 16 },
            { col_key: 'fee', col_name: '收入', col_type: 'text', col_order: 17, is_income: 1 },
            { col_key: 'is_expired', col_name: '是否过期', col_type: 'text', col_order: 18 }
        ];
    }

    const stmt = db.prepare(`
        INSERT OR IGNORE INTO column_defs 
        (user_id, tab_id, col_key, col_name, col_type, col_options, col_order, is_system, col_width, col_visible, is_income, col_owner)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    defaultColumns.forEach(col => {
        stmt.run([
            userId, tabId, col.col_key, col.col_name, col.col_type,
            col.col_options || null, col.col_order || 0,
            1, 150, 1, col.is_income || 0,
            col.col_owner || (['client_purchase', 'client_expire', 'client_remaining', 'client_name', 'unit_price', 'fee'].includes(col.col_key) ? 'client' : 'server')
        ]);
    });
    stmt.finalize();
    console.log(`✅ 标签 ${tabId} (${tabType}) 的默认列已创建`);
}

function getDB() { return db; }
function query(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.all(sql, params, (err, rows) => {
            if (err) reject(err);
            else resolve(rows);
        });
    });
}
function queryOne(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.get(sql, params, (err, row) => {
            if (err) reject(err);
            else resolve(row);
        });
    });
}
function execute(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.run(sql, params, function(err) {
            if (err) reject(err);
            else resolve({ lastID: this.lastID, changes: this.changes });
        });
    });
}
function transaction(callback) {
    return new Promise((resolve, reject) => {
        db.serialize(() => {
            db.run('BEGIN TRANSACTION');
            try {
                const result = callback();
                db.run('COMMIT');
                resolve(result);
            } catch (err) {
                db.run('ROLLBACK');
                reject(err);
            }
        });
    });
}

// 监控历史只保留 30 天：删除早于 30 天的主机指标快照，避免记录长期堆积撑大数据库
async function purgeOldMetrics() {
    try {
        const r = await execute(
            "DELETE FROM host_metric WHERE report_at IS NOT NULL AND report_at < datetime('now','localtime','-30 days')"
        );
        if (r.changes > 0) console.log(`🗑️ 已清理 ${r.changes} 条超过 30 天的主机监控记录`);
        return r.changes;
    } catch (e) {
        console.error('清理监控历史失败:', e.message);
        return 0;
    }
}

// 启动时清理一次，之后每 24 小时清理一次
function startMetricPurge() {
    purgeOldMetrics();
    setInterval(() => { purgeOldMetrics(); }, 24 * 60 * 60 * 1000);
}

module.exports = {
    initDatabase, getDB, query, queryOne, execute, transaction, DB_PATH,
    purgeOldMetrics, startMetricPurge
};
