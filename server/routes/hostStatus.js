const express = require('express');
const crypto = require('crypto');
const { query, queryOne, execute } = require('../db');

const router = express.Router();

// 关注（点开详情）时的快速上报间隔（秒）；普通状态上报间隔（秒）
const FAST_INTERVAL = 2;
const NORMAL_INTERVAL = 10;
// 关注状态最长保留时间（秒）：前端关闭弹窗后若 unfocus 请求丢失，到期自动退回普通间隔
const FOCUS_TTL = 180;
// 参与峰值/曲线峰值统计的最小采样间隔（秒）：短于该间隔的段（关注提速 2 秒）
// 波动大，纳入会把突发尖峰放大，故峰值与曲线峰值都只取常规间隔段
const MIN_PEAK_INTERVAL = 5;

function requireAuth(req, res, next) {
    if (!req.session.userId) return res.status(401).json({ error: '请先登录' });
    next();
}

function getClientIp(req) {
    const fwd = req.headers['x-forwarded-for'];
    if (fwd) return String(fwd).split(',')[0].trim();
    return req.ip || (req.socket && req.socket.remoteAddress) || '';
}

// 校验 Agent 自报的公网 IP 合法（IPv4 / IPv6），非法则回退来源 IP
function validIp(v) {
    if (v === null || v === undefined) return false;
    const s = String(v).trim();
    if (!s) return false;
    return /^(\d{1,3}\.){3}\d{1,3}$/.test(s) || /^[0-9a-fA-F:]+$/.test(s);
}

// IP 归属地查询（带 24h 内存缓存，避免重复请求）；返回 { code, name }，失败返回 null
const geoCache = new Map();
async function lookupGeo(ip) {
    const now = Date.now();
    const cached = geoCache.get(ip);
    if (cached && now - cached.ts < 24 * 3600 * 1000) return cached.data;
    try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 5000);
        const resp = await fetch(`https://ipinfo.io/${encodeURIComponent(ip)}/json`, {
            signal: ctrl.signal,
            headers: { 'Accept': 'application/json' }
        });
        clearTimeout(timer);
        if (!resp.ok) return null;
        const j = await resp.json();
        const code = String(j.country || '').trim();
        if (!code) return null;
        const data = { code, name: String(j.region || j.city || '').trim() };
        geoCache.set(ip, { ts: now, data });
        return data;
    } catch (e) {
        return null;
    }
}

// 数值兜底：非有限数字返回 0
function num(v) {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
}

// 字符串兜底：截断长度，防止脏数据
function str(v) {
    if (v === null || v === undefined) return '';
    return String(v).slice(0, 255);
}

// 按关注状态与过期时间计算本次上报后应使用的间隔（秒）
function focusInterval(host) {
    if (host.focused !== 1 && host.focused !== '1') return NORMAL_INTERVAL;
    if (!host.focused_at) return NORMAL_INTERVAL;
    const t = Date.parse(String(host.focused_at).replace(' ', 'T'));
    if (!t) return NORMAL_INTERVAL;
    const age = (Date.now() - t) / 1000;
    return age < FOCUS_TTL ? FAST_INTERVAL : NORMAL_INTERVAL;
}

// ========== 主机列表（需登录） ==========

router.get('/hosts', requireAuth, async (req, res) => {
    try {
        const userId = req.session.userId;
        const tagId = String(req.query.tagId === undefined ? 'all' : req.query.tagId);
        let where = 'user_id = ?';
        const params = [userId];
        if (tagId !== 'all') {
            where += ' AND tag_id = ?';
            params.push(Number(tagId) || 0);
        }
        const hosts = await query(
            `SELECT * FROM host_status WHERE ${where} ORDER BY host_order ASC, id ASC`,
            params
        );
        res.json(hosts);
    } catch (err) {
        console.error('获取主机状态错误:', err);
        res.status(500).json({ error: '服务器错误' });
    }
});

// ========== 主机分类标签 ==========

router.get('/tags', requireAuth, async (req, res) => {
    try {
        const userId = req.session.userId;
        const tags = await query('SELECT * FROM host_tags WHERE user_id = ? ORDER BY tag_order, created_at', [userId]);
        res.json(tags);
    } catch (err) {
        console.error('获取主机分类错误:', err);
        res.status(500).json({ error: '服务器错误' });
    }
});

router.post('/tags', requireAuth, async (req, res) => {
    try {
        const userId = req.session.userId;
        const name = (req.body.name || '').trim();
        if (!name) return res.status(400).json({ error: '分类名称不能为空' });

        const maxResult = await queryOne('SELECT MAX(tag_order) AS max_order FROM host_tags WHERE user_id = ?', [userId]);
        const nextOrder = (maxResult && maxResult.max_order !== null) ? maxResult.max_order + 1 : 0;

        const result = await execute(
            'INSERT INTO host_tags (user_id, name, tag_order) VALUES (?, ?, ?)',
            [userId, name, nextOrder]
        );
        res.json({ success: true, id: result.lastID, name });
    } catch (err) {
        console.error('创建主机分类错误:', err);
        res.status(500).json({ error: '服务器错误' });
    }
});

router.put('/tags/:id', requireAuth, async (req, res) => {
    try {
        const userId = req.session.userId;
        const tagId = req.params.id;
        const name = (req.body.name || '').trim();
        if (!name) return res.status(400).json({ error: '分类名称不能为空' });

        const existing = await queryOne('SELECT id FROM host_tags WHERE id = ? AND user_id = ?', [tagId, userId]);
        if (!existing) return res.status(404).json({ error: '分类不存在' });

        await execute('UPDATE host_tags SET name = ? WHERE id = ?', [name, tagId]);
        res.json({ success: true });
    } catch (err) {
        console.error('更新主机分类错误:', err);
        res.status(500).json({ error: '服务器错误' });
    }
});

router.post('/tags/reorder', requireAuth, async (req, res) => {
    try {
        const userId = req.session.userId;
        const { tagIds } = req.body;
        if (!Array.isArray(tagIds)) return res.status(400).json({ error: '参数错误' });

        for (let i = 0; i < tagIds.length; i++) {
            await execute('UPDATE host_tags SET tag_order = ? WHERE id = ? AND user_id = ?', [i, tagIds[i], userId]);
        }
        res.json({ success: true });
    } catch (err) {
        console.error('更新分类顺序错误:', err);
        res.status(500).json({ error: '服务器错误' });
    }
});

router.delete('/tags/:id', requireAuth, async (req, res) => {
    try {
        const userId = req.session.userId;
        const tagId = req.params.id;

        const existing = await queryOne('SELECT id FROM host_tags WHERE id = ? AND user_id = ?', [tagId, userId]);
        if (!existing) return res.status(404).json({ error: '分类不存在' });

        // 分类下的主机回退到未分类（tag_id=0），不删除主机
        await execute('UPDATE host_status SET tag_id = 0 WHERE tag_id = ? AND user_id = ?', [tagId, userId]);
        await execute('DELETE FROM host_tags WHERE id = ? AND user_id = ?', [tagId, userId]);
        res.json({ success: true });
    } catch (err) {
        console.error('删除主机分类错误:', err);
        res.status(500).json({ error: '服务器错误' });
    }
});

// ========== 添加主机，生成 Agent 上报密钥 ==========

router.post('/hosts', requireAuth, async (req, res) => {
    try {
        const userId = req.session.userId;
        const name = (req.body.name || '').trim();
        if (!name) return res.status(400).json({ error: '主机名称不能为空' });

        let tagId = Number(req.body.tag_id);
        if (!tagId) tagId = 0;
        if (tagId !== 0) {
            const tag = await queryOne('SELECT id FROM host_tags WHERE id = ? AND user_id = ?', [tagId, userId]);
            if (!tag) return res.status(400).json({ error: '所选分类不存在' });
        }

        const maxOrder = await queryOne(
            'SELECT MAX(host_order) AS max_order FROM host_status WHERE user_id = ? AND tag_id = ?',
            [userId, tagId]
        );
        const nextOrder = (maxOrder && maxOrder.max_order !== null) ? maxOrder.max_order + 1 : 0;

        const agentKey = crypto.randomBytes(24).toString('hex');
        const result = await execute(
            'INSERT INTO host_status (user_id, name, agent_key, tag_id, host_order) VALUES (?, ?, ?, ?, ?)',
            [userId, name, agentKey, tagId, nextOrder]
        );
        const host = await queryOne('SELECT * FROM host_status WHERE id = ?', [result.lastID]);
        res.json({ success: true, host });
    } catch (err) {
        console.error('创建主机错误:', err);
        res.status(500).json({ error: '服务器错误' });
    }
});

// 编辑主机：改名 / 换分组 / 改顺序
router.put('/hosts/:id', requireAuth, async (req, res) => {
    try {
        const userId = req.session.userId;
        const id = req.params.id;
        const existing = await queryOne('SELECT * FROM host_status WHERE id = ? AND user_id = ?', [id, userId]);
        if (!existing) return res.status(404).json({ error: '主机不存在' });

        const name = req.body.name !== undefined ? String(req.body.name).trim() : existing.name;
        if (!name) return res.status(400).json({ error: '主机名称不能为空' });

        let tagId = req.body.tag_id !== undefined ? Number(req.body.tag_id) : Number(existing.tag_id) || 0;
        if (!tagId) tagId = 0;
        if (tagId !== 0) {
            const tag = await queryOne('SELECT id FROM host_tags WHERE id = ? AND user_id = ?', [tagId, userId]);
            if (!tag) return res.status(400).json({ error: '所选分类不存在' });
        }
        const hostOrder = req.body.host_order !== undefined ? Number(req.body.host_order) : Number(existing.host_order) || 0;

        await execute(
            'UPDATE host_status SET name = ?, tag_id = ?, host_order = ? WHERE id = ? AND user_id = ?',
            [name, tagId, hostOrder, id, userId]
        );
        res.json({ success: true });
    } catch (err) {
        console.error('更新主机错误:', err);
        res.status(500).json({ error: '服务器错误' });
    }
});

// 主机排序：按传入 id 顺序写 host_order
router.post('/hosts/reorder', requireAuth, async (req, res) => {
    try {
        const userId = req.session.userId;
        const { hostIds } = req.body;
        if (!Array.isArray(hostIds)) return res.status(400).json({ error: '参数错误' });

        for (let i = 0; i < hostIds.length; i++) {
            await execute('UPDATE host_status SET host_order = ? WHERE id = ? AND user_id = ?', [i, hostIds[i], userId]);
        }
        res.json({ success: true });
    } catch (err) {
        console.error('更新主机顺序错误:', err);
        res.status(500).json({ error: '服务器错误' });
    }
});

// ========== 删除主机（级联删除历史快照） ==========

router.delete('/hosts/:id', requireAuth, async (req, res) => {
    try {
        const userId = req.session.userId;
        const id = req.params.id;
        const existing = await queryOne(
            'SELECT id FROM host_status WHERE id = ? AND user_id = ?',
            [id, userId]
        );
        if (!existing) return res.status(404).json({ error: '主机不存在' });

        await execute('DELETE FROM host_metric WHERE host_id = ?', [id]);
        await execute('DELETE FROM host_status WHERE id = ? AND user_id = ?', [id, userId]);
        res.json({ success: true });
    } catch (err) {
        console.error('删除主机错误:', err);
        res.status(500).json({ error: '服务器错误' });
    }
});

// ========== 关注 / 解除关注（详情弹窗打开与关闭） ==========

router.post('/hosts/:id/focus', requireAuth, async (req, res) => {
    try {
        const userId = req.session.userId;
        const id = req.params.id;
        const existing = await queryOne(
            'SELECT id FROM host_status WHERE id = ? AND user_id = ?',
            [id, userId]
        );
        if (!existing) return res.status(404).json({ error: '主机不存在' });

        await execute(
            "UPDATE host_status SET focused = 1, focused_at = datetime('now','localtime') WHERE id = ?",
            [id]
        );
        res.json({ success: true, interval: FAST_INTERVAL });
    } catch (err) {
        console.error('关注主机错误:', err);
        res.status(500).json({ error: '服务器错误' });
    }
});

router.post('/hosts/:id/unfocus', requireAuth, async (req, res) => {
    try {
        const userId = req.session.userId;
        const id = req.params.id;
        const existing = await queryOne(
            'SELECT id FROM host_status WHERE id = ? AND user_id = ?',
            [id, userId]
        );
        if (!existing) return res.status(404).json({ error: '主机不存在' });

        await execute(
            "UPDATE host_status SET focused = 0, focused_at = NULL WHERE id = ?",
            [id]
        );
        res.json({ success: true, interval: NORMAL_INTERVAL });
    } catch (err) {
        console.error('解除关注错误:', err);
        res.status(500).json({ error: '服务器错误' });
    }
});

// ========== 时间窗口与流量带宽汇总 ==========

const WINDOWS = [
    { key: '1h', label: '近1小时', seconds: 3600, bucket: 60 },        // 每分钟
    { key: '24h', label: '近24小时', seconds: 86400, bucket: 3600 },    // 每小时
    { key: '7d', label: '近7天', seconds: 604800, bucket: 86400 },    // 每天
    { key: '15d', label: '近15天', seconds: 1296000, bucket: 86400 }, // 每天
    { key: '30d', label: '近30天', seconds: 2592000, bucket: 86400 }   // 每天
];

const BYTES_PER_GB = 1024 * 1024 * 1024;

function parseDisks(v) {
    let arr;
    if (Array.isArray(v)) arr = v;
    else if (!v) return [];
    else { try { arr = JSON.parse(v); } catch (e) { return []; } }
    if (!Array.isArray(arr)) return [];
    // 兼容旧版 Agent 双层嵌套：[[{...}]] → [{...}]
    if (arr.length === 1 && Array.isArray(arr[0])) arr = arr[0];
    return arr.filter(d => d && typeof d === 'object' && !Array.isArray(d));
}

// 由一段历史快照计算流量(GB)与带宽(Mbps)，并降采样出趋势点
function summarizeMetrics(rows, bucketSec) {
    const out = {
        rx_gb: 0, tx_gb: 0, total_gb: 0,
        rx_peak_mbps: 0, tx_peak_mbps: 0,
        rx_avg_mbps: 0, tx_avg_mbps: 0,
        span_sec: 0, points: []
    };
    if (!rows || rows.length < 2) return out;

    const first = rows[0], last = rows[rows.length - 1];
    const t0 = Date.parse(String(first.report_at).replace(' ', 'T'));
    const t1 = Date.parse(String(last.report_at).replace(' ', 'T'));
    out.span_sec = Math.max(1, Math.round((t1 - t0) / 1000));

    // 逐段正向增量累加：避免窗口内计数器重启/回绕后被“首尾相减”清零。
    // 每段只取非负差值，计数器回落（重置/回绕）的那一段不计。
    let rxTotal = 0, txTotal = 0;
    const segs = [];
    for (let i = 1; i < rows.length; i++) {
        const p = rows[i - 1], c = rows[i];
        const pt = Date.parse(String(p.report_at).replace(' ', 'T'));
        const ct = Date.parse(String(c.report_at).replace(' ', 'T'));
        const dt = Math.max(1, (ct - pt) / 1000);
        const drx = Math.max(0, num(c.rx_bytes) - num(p.rx_bytes));
        const dtx = Math.max(0, num(c.tx_bytes) - num(p.tx_bytes));
        rxTotal += drx;
        txTotal += dtx;
        const rxMbps = drx * 8 / dt / 1e6;
        const txMbps = dtx * 8 / dt / 1e6;
        segs.push({ t: ct, dt, rx: rxMbps, tx: txMbps });
    }

    // 峰值只采用常规间隔段；若窗口内全是短段则回退全部段，避免空窗
    const regSegs = segs.filter(s => s.dt >= MIN_PEAK_INTERVAL);
    const pool = regSegs.length ? regSegs : segs;
    for (const s of pool) {
        out.rx_peak_mbps = Math.max(out.rx_peak_mbps, s.rx);
        out.tx_peak_mbps = Math.max(out.tx_peak_mbps, s.tx);
    }

    out.rx_gb = +(rxTotal / BYTES_PER_GB).toFixed(2);
    out.tx_gb = +(txTotal / BYTES_PER_GB).toFixed(2);
    out.total_gb = +((rxTotal + txTotal) / BYTES_PER_GB).toFixed(2);
    out.rx_peak_mbps = +out.rx_peak_mbps.toFixed(2);
    out.tx_peak_mbps = +out.tx_peak_mbps.toFixed(2);
    out.rx_avg_mbps = +(rxTotal * 8 / out.span_sec / 1e6).toFixed(2);
    out.tx_avg_mbps = +(txTotal * 8 / out.span_sec / 1e6).toFixed(2);

    // 分桶降采样：桶内取该桶常规段的峰值速率（与表格峰值同口径），按本地自然时间归桶（分钟 / 小时 / 天）
    const buckets = new Map();
    for (const s of pool) {
        const d = new Date(s.t);
        let key, bt;
        if (bucketSec >= 86400) {
            bt = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
            key = 'D' + bt;
        } else if (bucketSec >= 3600) {
            bt = new Date(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours()).getTime();
            key = 'H' + bt;
        } else {
            bt = new Date(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes()).getTime();
            key = 'M' + bt;
        }
        const b = buckets.get(key) || { t: bt, rxMax: 0, txMax: 0 };
        b.rxMax = Math.max(b.rxMax, s.rx);
        b.txMax = Math.max(b.txMax, s.tx);
        buckets.set(key, b);
    }
    out.points = [...buckets.values()]
        .sort((a, b) => a.t - b.t)
        .map(b => ({ t: b.t, rx: +b.rxMax.toFixed(2), tx: +b.txMax.toFixed(2) }));
    return out;
}

// ========== Agent 上报（不依赖登录 session，用 agent_key 鉴权） ==========

router.post('/report', async (req, res) => {
    try {
        const agentKey = String(req.headers['x-agent-key'] || req.body.agent_key || '').trim();
        if (!agentKey) return res.status(401).json({ error: '缺少 agent_key' });

        const host = await queryOne('SELECT * FROM host_status WHERE agent_key = ?', [agentKey]);
        if (!host) return res.status(401).json({ error: 'agent_key 无效' });

        const b = req.body || {};
        const ip = getClientIp(req);
        const reportedIp = validIp(b.ip) ? str(b.ip) : str(ip);
        const disks = parseDisks(b.disks);

        // 归属地：IP 变化或缺失时查询并缓存；保留上次国家/地区
        let geoCode = str(host.country), geoName = str(host.country_name);
        if ((!geoCode || host.ip !== reportedIp) && validIp(reportedIp)) {
            const g = await lookupGeo(reportedIp);
            if (g) { geoCode = g.code; geoName = g.name; }
        }

        // 根分区磁盘（兼容旧字段 disk_total/used/usage）
        const root = disks.find(d => d.mount === '/') || disks[0] || {};
        const diskTotal = num(root.total != null ? root.total : b.disk_total);
        const diskUsed = num(root.used != null ? root.used : b.disk_used);
        const diskUsage = num(root.usage != null ? root.usage : b.disk_usage);

        await execute(`UPDATE host_status SET
            hostname = ?, ip = ?, os = ?, kernel = ?, arch = ?,
            cpu_model = ?, cpu_cores = ?, cpu_usage = ?,
            mem_total = ?, mem_used = ?, mem_usage = ?,
            swap_total = ?, swap_used = ?,
            disk_total = ?, disk_used = ?, disk_usage = ?,
            load_1 = ?, load_5 = ?, load_15 = ?, uptime = ?,
            net_iface = ?, processes = ?, login_users = ?,
            country = ?, country_name = ?,
            last_report_at = datetime('now','localtime')
            WHERE id = ?`, [
            str(b.hostname), reportedIp, str(b.os), str(b.kernel), str(b.arch),
            str(b.cpu_model), num(b.cpu_cores), num(b.cpu_usage),
            num(b.mem_total), num(b.mem_used), num(b.mem_usage),
            num(b.swap_total), num(b.swap_used),
            diskTotal, diskUsed, diskUsage,
            str(b.load_1), str(b.load_5), str(b.load_15), num(b.uptime),
            str(b.net_iface), num(b.processes), num(b.login_users),
            geoCode, geoName,
            host.id
        ]);

        // 落一条历史快照（用于趋势曲线与流量带宽统计）
        await execute(`INSERT INTO host_metric
            (host_id, report_at, cpu_usage, mem_total, mem_used, mem_usage, swap_total, swap_used,
             load_1, load_5, load_15, uptime, rx_bytes, tx_bytes, disks, processes, login_users)
            VALUES (?, datetime('now','localtime'), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
            host.id, num(b.cpu_usage), num(b.mem_total), num(b.mem_used), num(b.mem_usage),
            num(b.swap_total), num(b.swap_used),
            num(b.load_1), num(b.load_5), num(b.load_15), num(b.uptime),
            num(b.rx_bytes), num(b.tx_bytes), JSON.stringify(disks),
            num(b.processes), num(b.login_users)
        ]);

        // 关注状态下快速上报，否则普通间隔
        const interval = focusInterval(host);
        res.json({ success: true, interval });
    } catch (err) {
        console.error('主机上报错误:', err);
        res.status(500).json({ error: '服务器错误' });
    }
});

// ========== 主机详情（需登录）：实时快照 + 五窗口流量带宽 + 趋势点 ==========

router.get('/hosts/:id/detail', requireAuth, async (req, res) => {
    try {
        const userId = req.session.userId;
        const host = await queryOne(
            'SELECT * FROM host_status WHERE id = ? AND user_id = ?',
            [req.params.id, userId]
        );
        if (!host) return res.status(404).json({ error: '主机不存在' });

        // 最新一条历史快照，取多挂载点磁盘与实时速率
        const latest = await queryOne(
            'SELECT * FROM host_metric WHERE host_id = ? ORDER BY report_at DESC, id DESC LIMIT 1',
            [host.id]
        );
        const prev = await queryOne(
            'SELECT * FROM host_metric WHERE host_id = ? ORDER BY report_at DESC, id DESC LIMIT 1 OFFSET 1',
            [host.id]
        );

        // 当前实时速率（Mbps），基于最新两条快照差值
        let curRxMbps = 0, curTxMbps = 0;
        if (latest && prev) {
            const pt = Date.parse(String(prev.report_at).replace(' ', 'T'));
            const ct = Date.parse(String(latest.report_at).replace(' ', 'T'));
            const dt = Math.max(1, (ct - pt) / 1000);
            const drx = Math.max(0, num(latest.rx_bytes) - num(prev.rx_bytes));
            const dtx = Math.max(0, num(latest.tx_bytes) - num(prev.tx_bytes));
            curRxMbps = +(drx * 8 / dt / 1e6).toFixed(2);
            curTxMbps = +(dtx * 8 / dt / 1e6).toFixed(2);
        }

        const windows = {};
        for (const w of WINDOWS) {
            const rows = await query(
                `SELECT report_at, rx_bytes, tx_bytes FROM host_metric
                 WHERE host_id = ? AND report_at >= datetime('now','localtime', ?)
                 ORDER BY report_at ASC, id ASC`,
                [host.id, `-${w.seconds} seconds`]
            );
            windows[w.key] = { label: w.label, ...summarizeMetrics(rows, w.bucket) };
        }

        // 自定义区间（≤30 天）：前端传 from / to（本地时间 YYYY-MM-DD[ HH:MM:SS]）
        let custom = null;
        const fromRaw = String(req.query.from || '').trim();
        const toRaw = String(req.query.to || '').trim();
        if (fromRaw && toRaw) {
            const t0 = Date.parse(fromRaw.replace(' ', 'T'));
            const t1 = Date.parse(toRaw.replace(' ', 'T'));
            if (t0 && t1 && t1 > t0 && (t1 - t0) <= 30 * 86400 * 1000) {
                const rows = await query(
                    `SELECT report_at, rx_bytes, tx_bytes FROM host_metric
                     WHERE host_id = ? AND report_at BETWEEN ? AND ?
                     ORDER BY report_at ASC, id ASC`,
                    [host.id, fromRaw, toRaw]
                );
                const secs = Math.round((t1 - t0) / 1000);
                const bucket = secs <= 3600 ? 60 : secs <= 86400 ? 3600 : 86400;
                custom = { label: '自定义', ...summarizeMetrics(rows, bucket) };
            }
        }

        const disks = parseDisks(latest ? latest.disks : null);

        res.json({
            host,
            disks,
            current: { rx_mbps: curRxMbps, tx_mbps: curTxMbps },
            windows,
            custom
        });
    } catch (err) {
        console.error('获取主机详情错误:', err);
        res.status(500).json({ error: '服务器错误' });
    }
});

module.exports = router;
module.exports.summarizeMetrics = summarizeMetrics;
