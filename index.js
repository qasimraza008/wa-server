const express = require('express');
const makeWASocket = require('@whiskeysockets/baileys').default;
const { useMultiFileAuthState, DisconnectReason } = require('@whiskeysockets/baileys');
const qrcode = require('qrcode');
const cors = require('cors');
const pino = require('pino');
const fs = require('fs');

const app = express();
app.use(cors());
app.use(express.json());

const sessions = {};

async function startSession(schoolId) {
    if (sessions[schoolId]?.status === 'connected') return;
    if (sessions[schoolId]?.status === 'initializing') return;
    const authDir = `./auth_sessions/school_${schoolId}`;
    if (!fs.existsSync(authDir)) fs.mkdirSync(authDir, { recursive: true });
    const { state, saveCreds } = await useMultiFileAuthState(authDir);
    const sock = makeWASocket({
        auth: state,
        printQRInTerminal: false,
        logger: pino({ level: 'silent' })
    });
    sessions[schoolId] = { sock, status: 'initializing', qrData: null, ready: false };

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;
        if (qr) {
            sessions[schoolId].status = 'qr_ready';
            sessions[schoolId].ready  = false;
            sessions[schoolId].qrData = await qrcode.toDataURL(qr);
        }
        if (connection === 'open') {
            sessions[schoolId].status = 'connected';
            sessions[schoolId].ready  = true;
            sessions[schoolId].qrData = null;
            console.log(`[WA] School ${schoolId} connected!`);
        }
        if (connection === 'close') {
            const shouldReconnect = lastDisconnect?.error?.output?.statusCode !== DisconnectReason.loggedOut;
            sessions[schoolId].status = 'disconnected';
            sessions[schoolId].ready  = false;
            console.log(`[WA] School ${schoolId} disconnected. Reconnect: ${shouldReconnect}`);
            if (shouldReconnect) setTimeout(() => startSession(schoolId), 3000);
        }
    });
    sock.ev.on('creds.update', saveCreds);
}

// ── Auto-start default session on boot ───────────────────────
startSession('0');

// ════════════════════════════════════════════════════════════
// ROUTES
// ════════════════════════════════════════════════════════════

// Root
app.get('/', (req, res) => res.send(`
<html><body style="font-family:sans-serif;text-align:center;padding:40px;background:#1a6b3a;color:white">
<h1>🟢 QR Smart School WhatsApp v3.1</h1>
<p>Multi-school — har school ka alag WhatsApp</p>
<p>Developer: Qasim Raza | 0311-1574470</p>
<p><a href="/qr/0" style="color:#90EE90">QR Scan Karo →</a></p>
</body></html>`));

// ── GET /qr  (PHP se call hota hai — default school 0) ───────
app.get('/qr', async (req, res) => {
    await startSession('0');
    const s = sessions['0'];
    if (!s) {
        return res.json({ ok: false, status: 'initializing', qr: null, message: '5 sec baad retry karain' });
    }
    if (s.ready || s.status === 'connected') {
        return res.json({ ok: true, status: 'connected', connected: true, qr: null, message: 'Already connected!' });
    }
    if (s.qrData) {
        return res.json({ ok: true, status: 'qr_pending', connected: false, qr: s.qrData });
    }
    return res.json({ ok: false, status: s.status || 'initializing', connected: false, qr: null, message: 'QR ban rahi hai — 5 sec baad retry karain' });
});

// ── GET /status  (PHP se call hota hai) ──────────────────────
app.get('/status', async (req, res) => {
    await startSession('0');
    const s = sessions['0'];
    res.json({
        ok:        true,
        status:    s?.status    || 'initializing',
        connected: s?.ready     || false,
        qr_available: !!(s?.qrData)
    });
});

// ── GET /qr/:schoolId  (Browser se direct scan) ──────────────
app.get('/qr/:schoolId', async (req, res) => {
    const sid = req.params.schoolId;
    await startSession(sid);
    const s = sessions[sid];
    if (s?.ready) return res.send(`
<html><body style="font-family:sans-serif;text-align:center;padding:40px;background:#1a6b3a;color:white">
<h1>✅ School ${sid} Connected!</h1><p>Messages automatic jayenge.</p>
<p>Developer: Qasim Raza | 0311-1574470</p>
</body></html>`);
    if (s?.qrData) return res.send(`
<html><body style="font-family:sans-serif;text-align:center;padding:40px;background:#1a6b3a;color:white">
<h1>📱 School ${sid} — WhatsApp Scan Karo</h1>
<p>WhatsApp → Linked Devices → Link a Device → Scan</p>
<img src="${s.qrData}" style="border:8px solid white;border-radius:12px;margin:20px auto;display:block;max-width:280px"/>
<p>Page 20 sec mein auto-refresh hoga</p>
<script>setTimeout(()=>location.reload(),20000)</script>
</body></html>`);
    res.send(`
<html><body style="font-family:sans-serif;text-align:center;padding:40px;background:#1a6b3a;color:white">
<h1>⏳ Starting...</h1><p>Kuch seconds wait karain</p>
<script>setTimeout(()=>location.reload(),5000)</script>
</body></html>`);
});

// ── GET /status/:schoolId ─────────────────────────────────────
app.get('/status/:schoolId', (req, res) => {
    const s = sessions[req.params.schoolId];
    res.json({ status: s?.status || 'not_started', ready: s?.ready || false });
});

// ── POST /send ────────────────────────────────────────────────
app.post('/send', async (req, res) => {
    const { phone, message, school_id } = req.body;
    const sid = String(school_id || '0');
    if (!phone || !message) return res.json({ ok: false, msg: 'phone aur message required' });
    const s = sessions[sid];
    if (!s?.ready || !s?.sock) return res.json({ ok: false, msg: `School ${sid} WhatsApp connected nahi — pehle QR scan karo: /qr/${sid}` });
    try {
        let num = phone.replace(/[^0-9]/g, '');
        if (num.startsWith('0')) num = '92' + num.substring(1);
        if (num.length === 10) num = '92' + num;
        await s.sock.sendMessage(num + '@s.whatsapp.net', { text: message });
        res.json({ ok: true, msg: 'Message sent!' });
    } catch(e) {
        res.json({ ok: false, msg: e.message });
    }
});

// ── POST /logout ──────────────────────────────────────────────
app.post('/logout', async (req, res) => {
    const sid = req.body.school_id ? String(req.body.school_id) : '0';
    try {
        if (sessions[sid]?.sock) {
            await sessions[sid].sock.logout().catch(() => {});
        }
        // Clear auth
        const authDir = `./auth_sessions/school_${sid}`;
        try { fs.rmSync(authDir, { recursive: true, force: true }); } catch(e) {}
        delete sessions[sid];
        // Restart fresh
        setTimeout(() => startSession(sid), 1500);
        res.json({ ok: true, msg: 'Logout ho gaya. Naya QR generate hoga.' });
    } catch(e) {
        res.json({ ok: false, msg: e.message });
    }
});

// ── Start server ──────────────────────────────────────────────
app.listen(process.env.PORT || 3000, () => {
    console.log('[SERVER] QR Smart School WhatsApp Gateway v3.1 running');
    console.log('[SERVER] Endpoints: GET /qr  GET /status  POST /send  POST /logout');
});
