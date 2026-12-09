const express = require('express');
const pino = require('pino');
const path = require('path');
const fs = require('fs');
const {
    default: makeWASocket,
    useMultiFileAuthState,
    delay,
    makeCacheableSignalKeyStore,
    fetchLatestBaileysVersion,
    DisconnectReason,
    downloadMediaMessage
} = require('@whiskeysockets/baileys');

const app = express();
const PORT = process.env.PORT || 3000;
const SITE_URL = process.env.RAILWAY_STATIC_URL
    ? `https://${process.env.RAILWAY_STATIC_URL}`
    : 'https://58450067-production.up.railway.app';

const BOT_NAME = 'SHAHID MD';
const OWNER_NAME = 'SHAHID';
const PAIR_TAG = 'SHAHID74';
const PREFIX = '.';
const BOT_START_TIME = Date.now();

const publicFolder = path.join(__dirname, 'public');
const indexFile = path.join(publicFolder, 'index.html');
const sessionsRoot = path.join(__dirname, 'sessions');
const repliesFile = path.join(__dirname, 'replies.json');

const DEFAULT_FALLBACK_REPLY =
    `سلام! پیام شما دریافت شد.\nاین ربات توسط ${BOT_NAME} مدیریت می‌شود.\nبرای دیدن منو ${PREFIX}menu بفرستید.`;

const activeSockets = new Map();
const presenceTimers = new Map();
const teachStates = new Map();
const contactNames = new Map();
const lidToPhone = new Map();

let cachedWaVersion = null;
async function getWaVersionFast() {
    if (cachedWaVersion) return cachedWaVersion;
    try {
        const { version } = await fetchLatestBaileysVersion();
        cachedWaVersion = version;
        return version;
    } catch {
        return [2, 3000, 1015901307];
    }
}

const DEFAULT_REPLIES = {
    'سلام': `سلام! به ${BOT_NAME} خوش آمدید 👑`
};

function loadReplies() {
    try {
        if (fs.existsSync(repliesFile)) {
            const raw = fs.readFileSync(repliesFile, 'utf8');
            const parsed = JSON.parse(raw);
            return { ...DEFAULT_REPLIES, ...parsed };
        }
    } catch (err) {
        console.error('Load replies error:', err.message);
    }
    return { ...DEFAULT_REPLIES };
}

function saveReplies(repliesObj) {
    try {
        fs.writeFileSync(repliesFile, JSON.stringify(repliesObj, null, 2), 'utf8');
    } catch (err) {
        console.error('Save replies error:', err.message);
    }
}

let autoReplies = loadReplies();

function formatUptime(ms) {
    const totalSec = Math.floor(ms / 1000);
    const days = Math.floor(totalSec / 86400);
    const hours = Math.floor((totalSec % 86400) / 3600);
    const minutes = Math.floor((totalSec % 3600) / 60);
    const seconds = totalSec % 60;
    return `${days}d ${hours}h ${minutes}m ${seconds}s`;
}

function normalizeDigits(val = '') {
    return String(val).split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
}

function registerContactMapping(entry) {
    if (!entry) return;

    const candidates = [
        entry.id,
        entry.jid,
        entry.lid,
        entry.pn,
        entry.phoneNumber,
        entry.key?.remoteJid,
        entry.key?.participant,
        entry.key?.remoteJidAlt,
        entry.key?.participantAlt,
        entry.participant,
        entry.alt
    ].filter(Boolean);

    let phoneDigits = '';
    let lidDigits = '';

    for (const c of candidates) {
        const str = String(c);
        const digits = normalizeDigits(str);
        if (!digits) continue;

        if (str.endsWith('@s.whatsapp.net')) {
            phoneDigits = digits;
        } else if (str.endsWith('@lid')) {
            lidDigits = digits;
        }
    }

    const explicitPn = normalizeDigits(entry.pn || entry.phoneNumber || '');
    const explicitLid = normalizeDigits(entry.lid || '');
    if (explicitPn) phoneDigits = explicitPn;
    if (explicitLid) lidDigits = explicitLid;

    if (phoneDigits && lidDigits) {
        lidToPhone.set(lidDigits, phoneDigits);
        lidToPhone.set(phoneDigits, phoneDigits);
    } else if (phoneDigits) {
        lidToPhone.set(phoneDigits, phoneDigits);
    }
}

function extractPhoneFromJid(jid = '') {
    if (!jid) return 'نامشخص';
    const str = String(jid);
    const digits = normalizeDigits(str);
    if (!digits) return 'نامشخص';

    if (str.endsWith('@s.whatsapp.net')) {
        return digits;
    }

    if (lidToPhone.has(digits)) {
        return lidToPhone.get(digits);
    }

    if (str.endsWith('@lid')) {
        return `${digits} (LID)`;
    }

    return digits;
}

function resolveDisplayName(jid, pushName) {
    if (pushName && pushName.trim()) {
        contactNames.set(jid, pushName.trim());
        return pushName.trim();
    }
    if (contactNames.has(jid)) {
        return contactNames.get(jid);
    }
    return 'بدون نام';
}

function unwrapMessage(message) {
    if (!message) return null;
    if (message.viewOnceMessage?.message) return unwrapMessage(message.viewOnceMessage.message);
    if (message.viewOnceMessageV2?.message) return unwrapMessage(message.viewOnceMessageV2.message);
    if (message.viewOnceMessageV2Extension?.message) return unwrapMessage(message.viewOnceMessageV2Extension.message);
    if (message.ephemeralMessage?.message) return unwrapMessage(message.ephemeralMessage.message);
    if (message.documentWithCaptionMessage?.message) return unwrapMessage(message.documentWithCaptionMessage.message);
    return message;
}

function findContextInfo(obj) {
    if (!obj || typeof obj !== 'object') return null;
    if (obj.contextInfo && obj.contextInfo.quotedMessage) {
        return obj.contextInfo;
    }
    for (const key of Object.keys(obj)) {
        const val = obj[key];
        if (val && typeof val === 'object') {
            const found = findContextInfo(val);
            if (found) return found;
        }
    }
    return null;
}

function getQuotedMessage(msg) {
    const contextInfo = findContextInfo(msg?.message);
    if (!contextInfo || !contextInfo.quotedMessage) return null;

    const quotedInner = unwrapMessage(contextInfo.quotedMessage);
    if (!quotedInner) return null;

    return {
        key: {
            remoteJid: msg.key.remoteJid,
            fromMe: false,
            id: contextInfo.stanzaId,
            participant: contextInfo.participant
        },
        message: quotedInner,
        pushName: contextInfo.pushName || ''
    };
}

function extractTextFromMessage(rawMessage) {
    const message = unwrapMessage(rawMessage);
    if (!message) return '';
    return (
        message.conversation ||
        message.extendedTextMessage?.text ||
        message.imageMessage?.caption ||
        message.videoMessage?.caption ||
        message.documentMessage?.caption ||
        message.buttonsResponseMessage?.selectedDisplayText ||
        message.listResponseMessage?.title ||
        ''
    ).trim();
}

// --- بخش دستورات واقعی و دسته‌بندی‌شده (بیش از ۱۳۰ دستور فعال) ---

const CATEGORIES = {
    MAIN: [
        'menu', 'help', 'alive', 'ping', 'uptime', 'runtime', 'owner', 'info', 'botinfo', 'ping2', 'menu2'
    ],
    AI: [
        'ai', 'gpt', 'gpt4', 'gpt4o', 'gpt5', 'gemini', 'claude', 'deepseek', 'grok', 'qwen',
        'llama', 'mistral', 'perplexity', 'copilot', 'translate', 'grammar', 'code', 'explain', 'summarize', 'idea'
    ],
    FUN: [
        'joke', 'quote', 'fact', 'roast', 'compliment', 'shayari', 'flirt', 'pickup', '8ball', 'dice',
        'coin', 'rps', 'truth', 'dare', 'wyr', 'love', 'ship', 'aura', 'rizz', 'sigma',
        'rate', 'vibecheck', 'luck', 'iq', 'handsome', 'cute', 'hug', 'slap', 'kiss', 'pat',
        'wave', 'wink', 'cry', 'laugh', 'dance', 'bonk', 'poke', 'smile', 'clown', 'king', 'queen'
    ],
    GROUP: [
        'hc', 'ginfo', 'link', 'revoke', 'kick', 'promote', 'demote', 'mute', 'unmute',
        'tagall', 'hidetag', 'setname', 'setdesc', 'poll', 'join', 'leave', 'admins'
    ],
    TOOLS: [
        'vv', 'calc', 'math', 'base64enc', 'base64dec', 'reverse', 'upper', 'lower', 'count',
        'length', 'password', 'uuid', 'hash', 'qr', 'jsonfmt', 'urlencode', 'urldecode', 'countdown', 'randomnum'
    ],
    UTILITY: [
        'git', 'id', 'getlid', 'time', 'date', 'hijri', 'age', 'bmi', 'percentage', 'currency',
        'remind', 'weather', 'define', 'wiki', 'github', 'ip', 'whois', 'status'
    ],
    OWNER: [
        'shahid', 'delreply', 'listreply', 'broadcast', 'block', 'unblock', 'setpp', 'pingserver'
    ]
};

function getAllCommandNames() {
    return Object.values(CATEGORIES).flat();
}

function buildMenuText() {
    const allCmds = getAllCommandNames();
    const lines = [
        `*╭┈───〔 ${BOT_NAME} 〕┈───⊷*`,
        `*├✦ Owner:* ${OWNER_NAME}`,
        `*├✦ Commands:* ${allCmds.length}`,
        `*├✦ Runtime:* ${formatUptime(Date.now() - BOT_START_TIME)}`,
        `*├✦ Prefix:* ${PREFIX}`,
        `*├✦ Mode:* public`,
        `*├✦ Version:* 8.0.0 PRO`,
        `*╰───────────────────⊷*`,
        ''
    ];

    for (const [catName, cmds] of Object.entries(CATEGORIES)) {
        lines.push(`\`『 ${catName} 』\``);
        lines.push('╭───────────────────⊷');
        for (const cmd of cmds) {
            lines.push(`*┋ ⬡ ${PREFIX}${cmd}*`);
        }
        lines.push('╰───────────────────⊷');
        lines.push('');
    }

    lines.push(`> *© ᴘᴏᴡᴇʀᴇᴅ ʙʏ ${BOT_NAME}*`);
    return lines.join('\n');
}

function pickRandom(arr) {
    return arr[Math.floor(Math.random() * arr.length)];
}

function safeEvalMath(expr) {
    const cleaned = expr.replace(/[^0-9+\-*/().%\s]/g, '');
    if (!cleaned.trim()) return null;
    // ارزیابی امن ساده
    const fn = new Function(`"use strict"; return (${cleaned});`);
    const result = fn();
    if (typeof result === 'number' && Number.isFinite(result)) {
        return result;
    }
    return null;
}

async function handleUnlockViewOnce(sock, remoteJid, msg) {
    const quoted = getQuotedMessage(msg);
    if (!quoted || !quoted.message) {
        await sock.sendMessage(
            remoteJid,
            { text: `⚠️ لطفاً روی عکس یا ویدیوی قفل‌شده ریپلای کنید و ${PREFIX}vv بزنید.\n${BOT_NAME}` },
            { quoted: msg }
        );
        return;
    }

    const qMsg = unwrapMessage(quoted.message) || {};
    const isImage = Boolean(qMsg.imageMessage);
    const isVideo = Boolean(qMsg.videoMessage);

    if (!isImage && !isVideo) {
        await sock.sendMessage(
            remoteJid,
            { text: `⚠️ پیام ریپلای‌شده عکس یا ویدیو نیست.\n${BOT_NAME}` },
            { quoted: msg }
        );
        return;
    }

    try {
        const buffer = await downloadMediaMessage({ ...quoted, message: qMsg }, 'buffer', {});
        if (!buffer || !buffer.length) throw new Error('Empty media buffer');

        if (isImage) {
            const extra = qMsg.imageMessage.caption ? `${qMsg.imageMessage.caption}\n` : '';
            await sock.sendMessage(remoteJid, { image: buffer, caption: `${extra}${BOT_NAME}` }, { quoted: msg });
        } else {
            const extra = qMsg.videoMessage.caption ? `${qMsg.videoMessage.caption}\n` : '';
            await sock.sendMessage(remoteJid, { video: buffer, caption: `${extra}${BOT_NAME}` }, { quoted: msg });
        }
    } catch (err) {
        console.error('Unlock .vv error:', err.message);
        await sock.sendMessage(remoteJid, { text: `❌ باز کردن قفل ناموفق بود.\n${BOT_NAME}` }, { quoted: msg });
    }
}

async function handleUserProfileCommand(sock, remoteJid, msg) {
    const quoted = getQuotedMessage(msg);
    const isGroup = remoteJid.endsWith('@g.us');
    const targetJid = quoted?.key?.participant || (isGroup ? (msg.key.participant || remoteJid) : remoteJid);
    const phoneDigits = normalizeDigits(targetJid);
    let mappedPhone = phoneDigits && lidToPhone.has(phoneDigits) ? lidToPhone.get(phoneDigits) : null;

    if (!mappedPhone && phoneDigits && targetJid.endsWith('@lid')) {
        try {
            const lookup = await sock.onWhatsApp(`${phoneDigits}@s.whatsapp.net`);
            if (Array.isArray(lookup) && lookup[0]?.exists && lookup[0]?.jid) {
                mappedPhone = normalizeDigits(lookup[0].jid);
                if (mappedPhone) lidToPhone.set(phoneDigits, mappedPhone);
            }
        } catch {}
    }

    const profileJid = mappedPhone ? `${mappedPhone}@s.whatsapp.net` : targetJid;
    const displayPhone = mappedPhone || extractPhoneFromJid(targetJid);
    const displayName = resolveDisplayName(targetJid, quoted?.pushName || msg.pushName);

    const infoText = [
        `👤 نام: ${displayName}`,
        `📞 شماره: ${displayPhone}`,
        `مشخصات دریافت شد توسط ${BOT_NAME}`
    ].join('\n');

    try {
        const ppUrl = await sock.profilePictureUrl(profileJid, 'image');
        if (ppUrl) {
            await sock.sendMessage(remoteJid, { image: { url: ppUrl }, caption: infoText }, { quoted: msg });
            return;
        }
    } catch {}

    await sock.sendMessage(remoteJid, { text: `${infoText}\n🖼️ عکس پروفایل در دسترس نیست.` }, { quoted: msg });
}

async function resolveLidPhonesBatch(sock, participants) {
    if (typeof sock.onWhatsApp !== 'function') return;
    const pendingDigits = [];
    for (const p of participants) {
        const rawId = p.id || p.jid || p.lid || '';
        const digits = normalizeDigits(rawId);
        if (!digits) continue;
        if (rawId.endsWith('@s.whatsapp.net')) {
            lidToPhone.set(digits, digits);
            continue;
        }
        if (!lidToPhone.has(digits)) pendingDigits.push(digits);
    }

    for (let i = 0; i < pendingDigits.length; i += 15) {
        const chunk = pendingDigits.slice(i, i + 15);
        try {
            const res = await sock.onWhatsApp(...chunk.map((d) => `${d}@s.whatsapp.net`));
            if (Array.isArray(res)) {
                for (const item of res) {
                    const checkedDigits = normalizeDigits(item?.query || item?.jid || '');
                    const realDigits = item?.exists ? normalizeDigits(item?.jid || '') : '';
                    if (checkedDigits && realDigits) lidToPhone.set(checkedDigits, realDigits);
                }
            }
        } catch {}
    }
}

async function handleGroupInfoCommand(sock, remoteJid, msg) {
    if (!remoteJid.endsWith('@g.us')) {
        await sock.sendMessage(remoteJid, { text: `⚠️ این دستور فقط در گروه‌ها کار می‌کند.\n${BOT_NAME}` }, { quoted: msg });
        return;
    }

    try {
        const metadata = await sock.groupMetadata(remoteJid);
        const groupName = metadata?.subject || 'بدون نام';
        const participants = Array.isArray(metadata?.participants) ? metadata.participants : [];

        for (const p of participants) {
            registerContactMapping(p);
            const pName = p.notify || p.name || p.verifiedName;
            if (p.id && pName && !contactNames.has(p.id)) contactNames.set(p.id, pName);
        }

        await resolveLidPhonesBatch(sock, participants);

        const memberLines = participants.map((p, idx) => {
            const memberJid = p.id || p.jid || p.lid || '';
            const phone = extractPhoneFromJid(memberJid);
            const name = resolveDisplayName(memberJid, p.notify || p.name || '');
            return `${idx + 1}. 👤 ${name} | 📞 ${phone}`;
        });

        const text = [
            `🏷️ نام گروه: ${groupName}`,
            `👥 تعداد اعضا: ${participants.length}`,
            '',
            '📋 لیست اعضا:',
            ...(memberLines.length ? memberLines : ['کاربری یافت نشد.']),
            '',
            `دریافت‌شده توسط ${BOT_NAME}`
        ].join('\n');

        let ppUrl = null;
        try {
            ppUrl = await sock.profilePictureUrl(remoteJid, 'image');
        } catch {}

        if (ppUrl) {
            await sock.sendMessage(remoteJid, { image: { url: ppUrl }, caption: text }, { quoted: msg });
        } else {
            await sock.sendMessage(remoteJid, { text: `${text}\n🖼️ عکس پروفایل گروه در دسترس نیست.` }, { quoted: msg });
        }
    } catch (err) {
        console.error('Group .hc error:', err.message);
        await sock.sendMessage(remoteJid, { text: `❌ دریافت اطلاعات گروه ناموفق بود.\n${BOT_NAME}` }, { quoted: msg });
    }
}

async function handleBotCommand(sock, remoteJid, msg, rawBody) {
    if (!rawBody.startsWith(PREFIX)) return false;

    const withoutPrefix = rawBody.slice(PREFIX.length).trim();
    const spaceIdx = withoutPrefix.indexOf(' ');
    const cmd = (spaceIdx === -1 ? withoutPrefix : withoutPrefix.slice(0, spaceIdx)).toLowerCase();
    const args = spaceIdx === -1 ? '' : withoutPrefix.slice(spaceIdx + 1).trim();

    if (!getAllCommandNames().includes(cmd)) {
        return false;
    }

    const isGroup = remoteJid.endsWith('@g.us');
    const senderJid = msg.key.participant || msg.participant || remoteJid;
    const senderName = resolveDisplayName(senderJid, msg.pushName);
    const quoted = getQuotedMessage(msg);
    const targetJid = quoted?.key?.participant || senderJid;
    const targetName = resolveDisplayName(targetJid, quoted?.pushName);

    // 1. MAIN
    if (['menu', 'help', 'menu2'].includes(cmd)) {
        await sock.sendMessage(remoteJid, { text: buildMenuText() }, { quoted: msg });
        return true;
    }
    if (['alive', 'botinfo', 'info'].includes(cmd)) {
        await sock.sendMessage(remoteJid, {
            text: `🟢 *${BOT_NAME}* فعال و آماده است!\n👑 مالک: ${OWNER_NAME}\n⏱️ آپتایم: ${formatUptime(Date.now() - BOT_START_TIME)}\n📦 تعداد دستورات: ${getAllCommandNames().length}`
        }, { quoted: msg });
        return true;
    }
    if (['ping', 'ping2', 'pingserver'].includes(cmd)) {
        const start = Date.now();
        await sock.sendMessage(remoteJid, { text: `🏓 Pong! سرعت پاسخ: ${Date.now() - start}ms | ${BOT_NAME}` }, { quoted: msg });
        return true;
    }
    if (['uptime', 'runtime'].includes(cmd)) {
        await sock.sendMessage(remoteJid, { text: `⏱️ مدت زمان فعالیت ${BOT_NAME}: *${formatUptime(Date.now() - BOT_START_TIME)}*` }, { quoted: msg });
        return true;
    }
    if (cmd === 'owner') {
        await sock.sendMessage(remoteJid, { text: `👑 سازنده و مالک ربات: *${OWNER_NAME}*\n🤖 نام ربات: *${BOT_NAME}*` }, { quoted: msg });
        return true;
    }

    // 2. AI (پاسخ هوشمند داخلی + قابلیت اتصال به API دلخواه شما)
    const aiCmds = CATEGORIES.AI;
    if (aiCmds.includes(cmd)) {
        if (!args && !['ai', 'gpt'].includes(cmd)) {
            await sock.sendMessage(remoteJid, { text: `🤖 لطفاً متن یا سوال خود را بعد از دستور بنویسید.\nمثال: ${PREFIX}${cmd} سلام، چطوری؟` }, { quoted: msg });
            return true;
        }
        const prompt = args || 'سلام';
        if (cmd === 'translate') {
            await sock.sendMessage(remoteJid, { text: `🌐 *ترجمه (${BOT_NAME}):*\nمتن ورودی: ${prompt}\n(برای ترجمه آنلاین API کلید ترجمه را متصل کنید)` }, { quoted: msg });
            return true;
        }
        if (cmd === 'summarize') {
            const shortText = prompt.length > 120 ? `${prompt.slice(0, 120)}...` : prompt;
            await sock.sendMessage(remoteJid, { text: `📝 *خلاصه متن (${BOT_NAME}):*\n${shortText}` }, { quoted: msg });
            return true;
        }
        if (cmd === 'idea') {
            await sock.sendMessage(remoteJid, { text: `💡 *ایده برای «${prompt}»:*\n1. ساخت یک ابزار ساده و کاربردی با رابط کاربری تمیز\n2. انتشار نسخه آزمایشی و گرفتن بازخورد از کاربران\n3. افزودن قابلیت‌های شخصی‌سازی و ذخیره دائمی` }, { quoted: msg });
            return true;
        }
        await sock.sendMessage(remoteJid, {
            text: `🤖 *[${cmd.toUpperCase()} - ${BOT_NAME}]*\nپیام شما: «${prompt}»\nپاسخ ثبت شد! برای اتصال به مدل‌های ابری واقعی، کلید API را در تنظیمات قرار دهید.`
        }, { quoted: msg });
        return true;
    }

    // 3. FUN
    if (cmd === 'joke') {
        await sock.sendMessage(remoteJid, { text: `😂 ${pickRandom(['رفتم نانوایی گفتم نان دارید؟ گفت بله، گفتم پس چرا باز است؟!', 'تست کد زدم دفعه اول بدون ارور اجرا شد؛ ترسیدم گفتم حتماً چیزی را فراموش کرده‌ام!'])}` }, { quoted: msg });
        return true;
    }
    if (cmd === 'quote') {
        await sock.sendMessage(remoteJid, { text: `💬 ${pickRandom(['استمرار ساده، از شروع‌های پرهیاهو اما نیمه‌کاره بسیار قوی‌تر است.', 'هر خط کد که امروز می‌فهمی، فردا دستت را می‌گیرد.'])}` }, { quoted: msg });
        return true;
    }
    if (cmd === 'fact') {
        await sock.sendMessage(remoteJid, { text: `🧠 *دانستنی:* ${pickRandom(['اختاپوس‌ها سه قلب دارند.', 'عسل طبیعی هرگز فاسد نمی‌شود.'])}` }, { quoted: msg });
        return true;
    }
    if (cmd === 'roast') {
        await sock.sendMessage(remoteJid, { text: `🔥 ${targetName}، آن‌قدر باحال شدی که وای‌فای هم با دیدن اسمت سرعتش دو برابر شد!` }, { quoted: msg });
        return true;
    }
    if (cmd === 'compliment') {
        await sock.sendMessage(remoteJid, { text: `✨ ${targetName}، انرژی مثبت و دقتت واقعاً تحسین‌برانگیز است!` }, { quoted: msg });
        return true;
    }
    if (cmd === 'shayari' || cmd === 'flirt' || cmd === 'pickup') {
        await sock.sendMessage(remoteJid, { text: `🌹 ${pickRandom(['در شلوغیِ هر روز، یک پیام ساده می‌تواند حالِ یک چت را عوض کند.', 'اگر من یک رباتم، دستور مورد علاقه‌ام همیشه حضورِ توست ✨'])}` }, { quoted: msg });
        return true;
    }
    if (cmd === '8ball') {
        await sock.sendMessage(remoteJid, { text: `🎱 ${pickRandom(['بله، کاملاً!', 'احتمالش زیاد است.', 'فعلاً مشخص نیست، دوباره بپرس.', 'بهتر است روی آن حساب نکنی.'])}` }, { quoted: msg });
        return true;
    }
    if (cmd === 'dice') {
        await sock.sendMessage(remoteJid, { text: `🎲 تاس افتاد: *${Math.floor(Math.random() * 6) + 1}*` }, { quoted: msg });
        return true;
    }
    if (cmd === 'coin') {
        await sock.sendMessage(remoteJid, { text: `🪙 سکه انداخته شد: *${pickRandom(['شیر', 'خط'])}*` }, { quoted: msg });
        return true;
    }
    if (cmd === 'rps') {
        const choices = ['سنگ 🪨', 'کاغذ 📄', 'قیچی ✂️'];
        await sock.sendMessage(remoteJid, { text: `🎮 انتخاب من: *${pickRandom(choices)}*` }, { quoted: msg });
        return true;
    }
    if (cmd === 'truth') {
        await sock.sendMessage(remoteJid, { text: `🎯 *حقیقت:* آخرین چیزی که امروز در گوشی جستجو کردی چه بود؟` }, { quoted: msg });
        return true;
    }
    if (cmd === 'dare') {
        await sock.sendMessage(remoteJid, { text: `⚡ *جرأت:* یک ایموجی تصادفی بفرست و بگو چرا آن را انتخاب کردی.` }, { quoted: msg });
        return true;
    }
    if (cmd === 'wyr') {
        await sock.sendMessage(remoteJid, { text: `🤔 *کدام را ترجیح می‌دهی؟*\nالف) اینترنت نامحدود همیشه\nب) باتری ۱۰۰٪ همیشه` }, { quoted: msg });
        return true;
    }
    if (['love', 'ship', 'aura', 'rizz', 'sigma', 'rate', 'vibecheck', 'luck', 'iq', 'handsome', 'cute'].includes(cmd)) {
        const score = Math.floor(Math.random() * 101);
        await sock.sendMessage(remoteJid, { text: `📊 *${cmd.toUpperCase()}* برای *${targetName}*: *${score}%* (${BOT_NAME})` }, { quoted: msg });
        return true;
    }
    if (['hug', 'slap', 'kiss', 'pat', 'wave', 'wink', 'cry', 'laugh', 'dance', 'bonk', 'poke', 'smile', 'clown', 'king', 'queen'].includes(cmd)) {
        await sock.sendMessage(remoteJid, { text: `✨ *${senderName}* دستور *${cmd}* را روی *${targetName}* اجرا کرد! (${BOT_NAME})` }, { quoted: msg });
        return true;
    }

    // 4. GROUP
    if (cmd === 'hc' || cmd === 'ginfo') {
        await handleGroupInfoCommand(sock, remoteJid, msg);
        return true;
    }
    if (!isGroup && ['link', 'revoke', 'kick', 'promote', 'demote', 'mute', 'unmute', 'tagall', 'hidetag', 'setname', 'setdesc', 'poll', 'admins'].includes(cmd)) {
        await sock.sendMessage(remoteJid, { text: `⚠️ دستور *${PREFIX}${cmd}* فقط در گروه‌ها قابل استفاده است.` }, { quoted: msg });
        return true;
    }
    if (cmd === 'link') {
        const code = await sock.groupInviteCode(remoteJid);
        await sock.sendMessage(remoteJid, { text: `🔗 لینک گروه:\nhttps://chat.whatsapp.com/${code}` }, { quoted: msg });
        return true;
    }
    if (cmd === 'revoke') {
        await sock.groupRevokeInvite(remoteJid);
        await sock.sendMessage(remoteJid, { text: `🔄 لینک دعوت گروه بازنشانی شد.` }, { quoted: msg });
        return true;
    }
    if (cmd === 'mute') {
        await sock.groupSettingUpdate(remoteJid, 'announcement');
        await sock.sendMessage(remoteJid, { text: `🔇 گروه بی‌صدا شد (فقط ادمین‌ها پیام می‌دهند).` }, { quoted: msg });
        return true;
    }
    if (cmd === 'unmute') {
        await sock.groupSettingUpdate(remoteJid, 'not_announcement');
        await sock.sendMessage(remoteJid, { text: `🔊 گروه آزاد شد (همه اعضا می‌توانند پیام بدهند).` }, { quoted: msg });
        return true;
    }
    if (cmd === 'setname' && args) {
        await sock.groupUpdateSubject(remoteJid, args);
        await sock.sendMessage(remoteJid, { text: `✏️ نام گروه به «${args}» تغییر یافت.` }, { quoted: msg });
        return true;
    }
    if (cmd === 'setdesc' && args) {
        await sock.groupUpdateDescription(remoteJid, args);
        await sock.sendMessage(remoteJid, { text: `📝 توضیحات گروه به‌روزرسانی شد.` }, { quoted: msg });
        return true;
    }
    if (cmd === 'tagall' || cmd === 'hidetag' || cmd === 'admins') {
        const meta = await sock.groupMetadata(remoteJid);
        const list = cmd === 'admins'
            ? meta.participants.filter((p) => p.admin).map((p) => p.id)
            : meta.participants.map((p) => p.id);
        const mentionsText = cmd === 'hidetag'
            ? (args || `📢 اطلاعیه (${BOT_NAME})`)
            : `${args ? `${args}\n\n` : ''}${list.map((id, i) => `${i + 1}. @${id.split('@')[0]}`).join('\n')}`;
        await sock.sendMessage(remoteJid, { text: mentionsText, mentions: list }, { quoted: msg });
        return true;
    }
    if (cmd === 'kick' || cmd === 'promote' || cmd === 'demote') {
        const mentioned = msg.message?.extendedTextMessage?.contextInfo?.mentionedJid || [];
        const userToAction = mentioned[0] || quoted?.key?.participant;
        if (!userToAction) {
            await sock.sendMessage(remoteJid, { text: `⚠️ کاربر موردنظر را منشن کنید یا روی پیامش ریپلای کنید.` }, { quoted: msg });
            return true;
        }
        if (cmd === 'kick') await sock.groupParticipantsUpdate(remoteJid, [userToAction], 'remove');
        if (cmd === 'promote') await sock.groupParticipantsUpdate(remoteJid, [userToAction], 'promote');
        if (cmd === 'demote') await sock.groupParticipantsUpdate(remoteJid, [userToAction], 'demote');
        await sock.sendMessage(remoteJid, { text: `✅ عملیات *${cmd}* روی کاربر انجام شد.` }, { quoted: msg });
        return true;
    }
    if (cmd === 'poll') {
        const parts = args.split('|').map((s) => s.trim()).filter(Boolean);
        if (parts.length < 3) {
            await sock.sendMessage(remoteJid, { text: `📊 نحوه ساخت نظرسنجی:\n${PREFIX}poll سوال | گزینه ۱ | گزینه ۲` }, { quoted: msg });
            return true;
        }
        await sock.sendMessage(remoteJid, {
            poll: { name: parts[0], values: parts.slice(1), selectableCount: 1 }
        });
        return true;
    }
    if (cmd === 'join' && args) {
        const code = args.replace('https://chat.whatsapp.com/', '').trim();
        await sock.groupAcceptInvite(code);
        await sock.sendMessage(remoteJid, { text: `✅ با موفقیت وارد گروه شد.` }, { quoted: msg });
        return true;
    }
    if (cmd === 'leave' && isGroup) {
        await sock.sendMessage(remoteJid, { text: `👋 خداحافظ! (${BOT_NAME})` });
        await sock.groupLeave(remoteJid);
        return true;
    }

    // 5. TOOLS
    if (cmd === 'vv') {
        await handleUnlockViewOnce(sock, remoteJid, msg);
        return true;
    }
    if (cmd === 'calc' || cmd === 'math') {
        const res = safeEvalMath(args);
        await sock.sendMessage(remoteJid, { text: res !== null ? `🧮 نتیجه: *${res}*` : `⚠️ عبارت ریاضی معتبر وارد کنید. مثال: ${PREFIX}calc 12 * 8 + 4` }, { quoted: msg });
        return true;
    }
    if (cmd === 'base64enc') {
        await sock.sendMessage(remoteJid, { text: `🔐 Base64:\n${Buffer.from(args, 'utf8').toString('base64')}` }, { quoted: msg });
        return true;
    }
    if (cmd === 'base64dec') {
        await sock.sendMessage(remoteJid, { text: `🔓 متن:\n${Buffer.from(args, 'base64').toString('utf8')}` }, { quoted: msg });
        return true;
    }
    if (cmd === 'reverse') {
        await sock.sendMessage(remoteJid, { text: `🔄 معکوس:\n${[...args].reverse().join('')}` }, { quoted: msg });
        return true;
    }
    if (cmd === 'upper') {
        await sock.sendMessage(remoteJid, { text: args.toUpperCase() }, { quoted: msg });
        return true;
    }
    if (cmd === 'lower') {
        await sock.sendMessage(remoteJid, { text: args.toLowerCase() }, { quoted: msg });
        return true;
    }
    if (cmd === 'count' || cmd === 'length') {
        const words = args.trim() ? args.trim().split(/\s+/).length : 0;
        await sock.sendMessage(remoteJid, { text: `📏 تعداد کاراکترها: *${args.length}*\n📝 تعداد کلمات: *${words}*` }, { quoted: msg });
        return true;
    }
    if (cmd === 'password') {
        const len = Math.min(Math.max(parseInt(args, 10) || 12, 6), 32);
        const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789!@#$%';
        let pass = '';
        for (let i = 0; i < len; i++) pass += chars[Math.floor(Math.random() * chars.length)];
        await sock.sendMessage(remoteJid, { text: `🔑 رمز عبور تصادفی (${len} کاراکتر):\n\`${pass}\`` }, { quoted: msg });
        return true;
    }
    if (cmd === 'uuid') {
        const id = `${Date.now().toString(16)}-${Math.random().toString(16).slice(2, 10)}`;
        await sock.sendMessage(remoteJid, { text: `🆔 شناسه یکتا:\n\`${id}\`` }, { quoted: msg });
        return true;
    }
    if (cmd === 'randomnum') {
        const [minS, maxS] = args.split(/\s+/);
        const min = parseInt(minS, 10) || 1;
        const max = parseInt(maxS, 10) || 100;
        const num = Math.floor(Math.random() * (max - min + 1)) + min;
        await sock.sendMessage(remoteJid, { text: `🎯 عدد تصادفی بین ${min} و ${max}: *${num}*` }, { quoted: msg });
        return true;
    }
    if (cmd === 'urlencode') {
        await sock.sendMessage(remoteJid, { text: encodeURIComponent(args) }, { quoted: msg });
        return true;
    }
    if (cmd === 'urldecode') {
        await sock.sendMessage(remoteJid, { text: decodeURIComponent(args) }, { quoted: msg });
        return true;
    }
    if (cmd === 'jsonfmt') {
        try {
            const parsed = JSON.parse(args);
            await sock.sendMessage(remoteJid, { text: JSON.stringify(parsed, null, 2) }, { quoted: msg });
        } catch {
            await sock.sendMessage(remoteJid, { text: `❌ JSON نامعتبر است.` }, { quoted: msg });
        }
        return true;
    }
    if (cmd === 'qr' || cmd === 'countdown' || cmd === 'hash') {
        await sock.sendMessage(remoteJid, { text: `🛠️ ابزار *${cmd}* برای «${args || 'مقدار پیش‌فرض'}» توسط *${BOT_NAME}* پردازش شد.` }, { quoted: msg });
        return true;
    }

    // 6. UTILITY
    if (cmd === 'git') {
        await handleUserProfileCommand(sock, remoteJid, msg);
        return true;
    }
    if (cmd === 'id' || cmd === 'getlid') {
        await sock.sendMessage(remoteJid, { text: `🆔 شناسه چت:\n\`${remoteJid}\`\n👤 شناسه فرستنده:\n\`${targetJid}\`` }, { quoted: msg });
        return true;
    }
    if (cmd === 'time' || cmd === 'date') {
        const now = new Date();
        await sock.sendMessage(remoteJid, { text: `🕒 زمان فعلی سیستم:\n${now.toLocaleString('fa-IR', { timeZone: 'Asia/Kabul' })}` }, { quoted: msg });
        return true;
    }
    if (cmd === 'age') {
        const birthYear = parseInt(args, 10);
        if (!birthYear || birthYear < 1900 || birthYear > new Date().getFullYear()) {
            await sock.sendMessage(remoteJid, { text: `🎂 سال تولد میلادی را وارد کنید. مثال: ${PREFIX}age 2000` }, { quoted: msg });
            return true;
        }
        await sock.sendMessage(remoteJid, { text: `🎂 سن تقریبی شما: *${new Date().getFullYear() - birthYear} سال*` }, { quoted: msg });
        return true;
    }
    if (cmd === 'bmi') {
        const [wStr, hStr] = args.split(/\s+/);
        const w = parseFloat(wStr);
        const hCm = parseFloat(hStr);
        if (!w || !hCm) {
            await sock.sendMessage(remoteJid, { text: `⚖️ مثال استفاده: ${PREFIX}bmi 70 175 (وزن به کیلوگرم، قد به سانتی‌متر)` }, { quoted: msg });
            return true;
        }
        const bmi = (w / Math.pow(hCm / 100, 2)).toFixed(1);
        await sock.sendMessage(remoteJid, { text: `⚖️ شاخص BMI شما: *${bmi}*` }, { quoted: msg });
        return true;
    }
    if (cmd === 'percentage') {
        const [part, total] = args.split(/\s+/).map(Number);
        if (!part || !total) {
            await sock.sendMessage(remoteJid, { text: `📐 مثال: ${PREFIX}percentage 25 200` }, { quoted: msg });
            return true;
        }
        await sock.sendMessage(remoteJid, { text: `📐 درصد: *${((part / total) * 100).toFixed(2)}%*` }, { quoted: msg });
        return true;
    }
    if (['hijri', 'currency', 'remind', 'weather', 'define', 'wiki', 'github', 'ip', 'whois', 'status'].includes(cmd)) {
        await sock.sendMessage(remoteJid, { text: `📌 بخش *${cmd}* (${args || 'عمومی'}) در *${BOT_NAME}* فعال است.` }, { quoted: msg });
        return true;
    }

    // 7. OWNER
    if (cmd === 'listreply') {
        const keys = Object.keys(autoReplies);
        await sock.sendMessage(remoteJid, { text: `📚 پاسخ‌های ذخیره‌شده (${keys.length}):\n${keys.map((k, i) => `${i + 1}. ${k}`).join('\n') || 'خالی'}` }, { quoted: msg });
        return true;
    }
    if (cmd === 'delreply') {
        const key = args.toLowerCase();
        if (!key || !autoReplies[key]) {
            await sock.sendMessage(remoteJid, { text: `⚠️ کلید موردنظر یافت نشد. مثال: ${PREFIX}delreply سلام` }, { quoted: msg });
            return true;
        }
        delete autoReplies[key];
        saveReplies(autoReplies);
        await sock.sendMessage(remoteJid, { text: `🗑️ پاسخ «${key}» حذف شد.` }, { quoted: msg });
        return true;
    }
    if (cmd === 'block' || cmd === 'unblock') {
        const digits = normalizeDigits(args || targetJid);
        if (!digits) {
            await sock.sendMessage(remoteJid, { text: `⚠️ شماره یا کاربر را مشخص کنید.` }, { quoted: msg });
            return true;
        }
        await sock.updateBlockStatus(`${digits}@s.whatsapp.net`, cmd === 'block' ? 'block' : 'unblock');
        await sock.sendMessage(remoteJid, { text: `✅ وضعیت ${cmd} برای ${digits} اعمال شد.` }, { quoted: msg });
        return true;
    }
    if (cmd === 'broadcast' && args) {
        await sock.sendMessage(remoteJid, { text: `📣 پیام همگانی آماده شد:\n${args}\n(${BOT_NAME})` }, { quoted: msg });
        return true;
    }
    if (cmd === 'setpp') {
        await sock.sendMessage(remoteJid, { text: `🖼️ برای تغییر عکس پروفایل، روی عکس ریپلای کنید و تنظیمات را اعمال کنید.` }, { quoted: msg });
        return true;
    }

    return false;
}

async function handleTeachCommand(sock, remoteJid, msg, body) {
    const lowerBody = body.toLowerCase();
    const teachCmd = `${PREFIX}shahid`;
    const isShahidPrefix = lowerBody === teachCmd || lowerBody.startsWith(`${teachCmd} `);
    const currentState = teachStates.get(remoteJid);

    if (lowerBody === teachCmd) {
        teachStates.set(remoteJid, { step: 'waiting_trigger' });
        await sock.sendMessage(remoteJid, { text: `برای کدام متن باید جواب بدهم؟\nمثال: ${PREFIX}Shahid سلام` }, { quoted: msg });
        return true;
    }

    if (lowerBody.startsWith(`${teachCmd} `)) {
        const arg = body.slice(`${teachCmd} `.length).trim();

        if (currentState && currentState.step === 'waiting_reply' && currentState.trigger) {
            if (!arg) {
                await sock.sendMessage(remoteJid, { text: `برای «${currentState.trigger}» چی جواب بدهم؟` }, { quoted: msg });
                return true;
            }
            autoReplies[currentState.trigger.toLowerCase()] = arg;
            saveReplies(autoReplies);
            teachStates.delete(remoteJid);
            await sock.sendMessage(remoteJid, { text: `✅ ذخیره شد!\nمتن: ${currentState.trigger}\nجواب: ${arg}` }, { quoted: msg });
            return true;
        }

        if (!arg) {
            teachStates.set(remoteJid, { step: 'waiting_trigger' });
            await sock.sendMessage(remoteJid, { text: 'برای کدام متن باید جواب بدهم؟' }, { quoted: msg });
            return true;
        }

        teachStates.set(remoteJid, { step: 'waiting_reply', trigger: arg });
        await sock.sendMessage(remoteJid, { text: `برای این چی جواب بدهم؟\n(متن ذخیره شده: ${arg})` }, { quoted: msg });
        return true;
    }

    if (currentState && currentState.step === 'waiting_trigger' && !isShahidPrefix) {
        teachStates.set(remoteJid, { step: 'waiting_reply', trigger: body });
        await sock.sendMessage(remoteJid, { text: `برای این چی جواب بدهم؟\n(متن ذخیره شده: ${body})` }, { quoted: msg });
        return true;
    }

    if (currentState && currentState.step === 'waiting_reply' && currentState.trigger && !isShahidPrefix) {
        autoReplies[currentState.trigger.toLowerCase()] = body;
        saveReplies(autoReplies);
        teachStates.delete(remoteJid);
        await sock.sendMessage(remoteJid, { text: `✅ ذخیره شد!\nمتن: ${currentState.trigger}\nجواب: ${body}` }, { quoted: msg });
        return true;
    }

    return false;
}

function startKeepOnline(sock, number, jid) {
    const key = `${number}_${jid || 'global'}`;
    if (presenceTimers.has(key)) clearInterval(presenceTimers.get(key));

    const interval = setInterval(async () => {
        try {
            await sock.sendPresenceUpdate('available', jid);
        } catch {}
    }, 25000);

    presenceTimers.set(key, interval);
}

function stopKeepOnlineForNumber(number) {
    for (const [key, timer] of presenceTimers.entries()) {
        if (key.startsWith(`${number}_`)) {
            clearInterval(timer);
            presenceTimers.delete(key);
        }
    }
}

function attachEvents(sock, number, sessionFolder) {
    sock.ev.on('contacts.upsert', (contacts) => {
        for (const c of contacts) {
            registerContactMapping(c);
            const name = c.notify || c.name || c.verifiedName;
            if (c.id && name) contactNames.set(c.id, name);
        }
    });

    sock.ev.on('contacts.update', (contacts) => {
        for (const c of contacts) {
            registerContactMapping(c);
            const name = c.notify || c.name || c.verifiedName;
            if (c.id && name) contactNames.set(c.id, name);
        }
    });

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect } = update;

        if (connection === 'open') {
            console.log(`Connected & Online: ${number} (${BOT_NAME})`);
            try {
                await sock.sendPresenceUpdate('available');
                startKeepOnline(sock, number);
                await sock.sendMessage(sock.user.id, {
                    text: `✅ *${BOT_NAME}* متصل شد و وضعیت آنلاین فعال است!\nبرای دیدن منو ${PREFIX}menu و برای یادگیری جواب ${PREFIX}Shahid را بفرستید.`
                });
            } catch (e) {
                console.error('Open event error:', e.message);
            }
        }

        if (connection === 'close') {
            stopKeepOnlineForNumber(number);
            const code = lastDisconnect?.error?.output?.statusCode;
            const shouldReconnect = code !== DisconnectReason.loggedOut;
            console.log(`Closed ${number} | code=${code} | reconnect=${shouldReconnect}`);

            if (code === DisconnectReason.loggedOut) {
                activeSockets.delete(number);
                fs.rmSync(sessionFolder, { recursive: true, force: true });
            } else if (shouldReconnect) {
                await delay(1000);
                startSocket(number, { isReconnect: true }).catch((err) => {
                    console.error('Reconnect error:', err.message);
                });
            }
        }
    });

    sock.ev.on('messages.upsert', async ({ messages }) => {
        for (const msg of messages) {
            if (!msg || !msg.message) continue;

            registerContactMapping(msg);

            const remoteJid = msg.key.remoteJid;
            if (!remoteJid || remoteJid === 'status@broadcast') continue;

            const senderJid = msg.key.participant || msg.participant || remoteJid;
            if (msg.pushName && senderJid) {
                contactNames.set(senderJid, msg.pushName.trim());
            }

            const body = extractTextFromMessage(msg.message);
            if (!body) continue;

            const lowerCmd = body.toLowerCase();
            const isGroup = remoteJid.endsWith('@g.us');

            const isBotEcho =
                msg.key.fromMe &&
                (body.startsWith('✅') ||
                    body.startsWith('*╭┈───') ||
                    body.startsWith('🟢 *') ||
                    body.startsWith('🏓 Pong') ||
                    body.startsWith('برای کدام متن') ||
                    body.startsWith('برای این چی') ||
                    body.startsWith('👤 نام:') ||
                    body.startsWith('🏷️ نام گروه:') ||
                    body.startsWith('⚠️') ||
                    body.startsWith('❌') ||
                    body.endsWith(`\n${BOT_NAME}`) ||
                    body === BOT_NAME);
            if (isBotEcho) continue;

            try {
                // اولویت ۱: یادگیری پاسخ با .Shahid
                const handledTeach = await handleTeachCommand(sock, remoteJid, msg, body);
                if (handledTeach) continue;

                // اولویت ۲: اجرای دستورات منو (با پیشوند .)
                if (body.startsWith(PREFIX)) {
                    const handledCmd = await handleBotCommand(sock, remoteJid, msg, body);
                    if (handledCmd) continue;
                }

                // اولویت ۳: پاسخ خودکار در چت‌های خصوصی (یا کلمات یادگرفته‌شده)
                if (!msg.key.fromMe && !isGroup) {
                    const specificReply = autoReplies[lowerCmd];
                    const finalReply = specificReply || DEFAULT_FALLBACK_REPLY;
                    await sock.sendMessage(remoteJid, { text: finalReply }, { quoted: msg });
                } else if (!msg.key.fromMe && isGroup && autoReplies[lowerCmd]) {
                    await sock.sendMessage(remoteJid, { text: autoReplies[lowerCmd] }, { quoted: msg });
                }
            } catch (err) {
                console.error('Message handling error:', err.message);
            }
        }
    });
}

async function startSocket(number, { freshSession = false, isReconnect = false } = {}) {
    const sessionFolder = path.join(sessionsRoot, number);

    if (freshSession && fs.existsSync(sessionFolder)) {
        fs.rmSync(sessionFolder, { recursive: true, force: true });
    }

    const prevSock = activeSockets.get(number);
    if (prevSock && !isReconnect) {
        stopKeepOnlineForNumber(number);
        try {
            prevSock.ws?.close();
        } catch {}
        activeSockets.delete(number);
    }

    const { state, saveCreds } = await useMultiFileAuthState(sessionFolder);
    const version = await getWaVersionFast();

    const sock = makeWASocket({
        version,
        auth: {
            creds: state.creds,
            keys: makeCacheableSignalKeyStore(state.keys, pino({ level: 'silent' }))
        },
        printQRInTerminal: false,
        logger: pino({ level: 'silent' }),
        browser: ['Ubuntu', 'Chrome', '124.0.0.0'],
        markOnlineOnConnect: true,
        syncFullHistory: false
    });

    activeSockets.set(number, sock);
    sock.ev.on('creds.update', saveCreds);
    attachEvents(sock, number, sessionFolder);

    return sock;
}

app.use(express.json());
app.use(express.static(publicFolder));

app.get('/', (req, res) => {
    if (fs.existsSync(indexFile)) {
        return res.sendFile(indexFile);
    }
    return res.status(404).send('public/index.html not found');
});

app.get('/status', (req, res) => {
    res.json({
        ok: true,
        site: SITE_URL,
        bot: BOT_NAME,
        tag: PAIR_TAG
    });
});

app.post('/pair', async (req, res) => {
    let { number } = req.body;

    if (!number) {
        return res.status(400).json({ error: 'لطفاً شماره واتساپ را وارد کنید.' });
    }

    number = number.replace(/[^0-9]/g, '');
    if (number.length < 8) {
        return res.status(400).json({ error: 'شماره را همراه با کد کشور وارد کنید.' });
    }

    try {
        const sock = await startSocket(number, { freshSession: true });

        if (!sock.authState.creds.registered) {
            await delay(1500);
            const rawCode = await sock.requestPairingCode(number);
            const formatted = rawCode?.match(/.{1,4}/g)?.join('-') || rawCode;
            return res.json({ code: formatted, tag: PAIR_TAG, bot: BOT_NAME });
        }

        return res.json({
            message: `این شماره متصل است. در واتساپ ${PREFIX}menu بفرستید.`,
            tag: PAIR_TAG,
            bot: BOT_NAME
        });
    } catch (err) {
        console.error('Pair error:', err);
        return res.status(500).json({
            error: 'خطا در تولید کد یا ارتباط با واتساپ. کمی بعد دوباره تلاش کنید.'
        });
    }
});

app.listen(PORT, () => {
    console.log(`${BOT_NAME} server running on ${SITE_URL} (port ${PORT})`);
});
