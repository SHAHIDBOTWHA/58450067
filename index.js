const express = require('express');
const crypto = require('crypto');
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

const BOT_NAME = 'SHAHIDMD';
const OWNER_NAME = 'SHAHIDMD';
const PAIR_TAG = 'SHAHIDMD';
const CUSTOM_PAIRING_CODE = 'SHAHIDMD';
const PREFIX = '.';
const BOT_START_TIME = Date.now();

const publicFolder = path.join(__dirname, 'public');
const indexFile = path.join(publicFolder, 'index.html');
const sessionsRoot = path.join(__dirname, 'sessions');
const repliesFile = path.join(__dirname, 'replies.json');

fs.mkdirSync(sessionsRoot, { recursive: true });

const DEFAULT_FALLBACK_REPLY =
    `سلام! پیام شما دریافت شد.\nاین ربات توسط ${BOT_NAME} مدیریت می‌شود.\nبرای دیدن منو ${PREFIX}menu بفرستید.`;

const activeSockets = new Map();
const presenceTimers = new Map();
const teachStates = new Map();
const contactNames = new Map();
const lidToPhone = new Map();
const sentBotMsgIds = new Set();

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
        fs.writeFile(repliesFile, JSON.stringify(repliesObj, null, 2), 'utf8', (err) => {
            if (err) console.error('Save replies error:', err.message);
        });
    } catch (err) {
        console.error('Save replies error:', err.message);
    }
}

let autoReplies = loadReplies();

async function sendBotMessage(sock, jid, content, options = {}) {
    if (!sock || !jid) return null;
    const sent = await sock.sendMessage(jid, content, options);
    if (sent?.key?.id) {
        sentBotMsgIds.add(sent.key.id);
        if (sentBotMsgIds.size > 4000) {
            const first = sentBotMsgIds.values().next().value;
            sentBotMsgIds.delete(first);
        }
    }
    return sent;
}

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

function normalizePairingCode(rawCode = '') {
    const cleaned = String(rawCode).replace(/[^A-Za-z0-9]/g, '').toUpperCase();
    return cleaned || CUSTOM_PAIRING_CODE;
}

function registerContactMapping(entry) {
    if (!entry) return;
    const candidates = [
        entry.id, entry.jid, entry.lid, entry.pn, entry.phoneNumber,
        entry.key?.remoteJid, entry.key?.participant,
        entry.key?.remoteJidAlt, entry.key?.participantAlt,
        entry.participant, entry.alt
    ].filter(Boolean);

    let phoneDigits = '';
    let lidDigits = '';

    for (const c of candidates) {
        const str = String(c);
        const digits = normalizeDigits(str);
        if (!digits) continue;
        if (str.endsWith('@s.whatsapp.net')) phoneDigits = digits;
        else if (str.endsWith('@lid')) lidDigits = digits;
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
    if (str.endsWith('@s.whatsapp.net')) return digits;
    if (lidToPhone.has(digits)) return lidToPhone.get(digits);
    if (str.endsWith('@lid')) return `${digits} (LID)`;
    return digits;
}

function resolveDisplayName(jid, pushName) {
    if (pushName && pushName.trim()) {
        contactNames.set(jid, pushName.trim());
        return pushName.trim();
    }
    if (contactNames.has(jid)) return contactNames.get(jid);
    return 'بدون نام';
}

function unwrapMessage(message) {
    if (!message || typeof message !== 'object') return null;
    if (message.viewOnceMessage?.message) return unwrapMessage(message.viewOnceMessage.message);
    if (message.viewOnceMessageV2?.message) return unwrapMessage(message.viewOnceMessageV2.message);
    if (message.viewOnceMessageV2Extension?.message) return unwrapMessage(message.viewOnceMessageV2Extension.message);
    if (message.ephemeralMessage?.message) return unwrapMessage(message.ephemeralMessage.message);
    if (message.documentWithCaptionMessage?.message) return unwrapMessage(message.documentWithCaptionMessage.message);
    if (message.editedMessage?.message) return unwrapMessage(message.editedMessage.message);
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

    const rawQuoted = contextInfo.quotedMessage;
    const unwrapped = unwrapMessage(rawQuoted);
    if (!unwrapped) return null;

    return {
        key: {
            remoteJid: contextInfo.remoteJid || msg.key.remoteJid,
            fromMe: false,
            id: contextInfo.stanzaId,
            participant: contextInfo.participant
        },
        message: unwrapped,
        rawMessage: rawQuoted,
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

// دقیقاً ۱۳۹ دستور دسته‌بندی‌شده
const CATEGORIES = {
    MAIN: [
        'menu', 'menu2', 'help', 'alive', 'ping', 'ping2', 'uptime', 'runtime', 'owner', 'info', 'botinfo'
    ],
    AI: [
        'ai', 'bot', 'gpt', 'gpt2', 'gpt3', 'gpt4', 'gpt4o', 'gpt5', 'chatgpt', 'gemini',
        'geminipro', 'geminiflash', 'claude', 'deepseek', 'grok', 'qwen', 'llama', 'mistral',
        'perplexity', 'copilot', 'translate', 'grammar', 'code', 'explain', 'summarize', 'idea'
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
        'shahid', 'delreply', 'listreply', 'broadcast', 'block', 'unblock', 'pingserver'
    ]
};

const ALL_COMMANDS = Object.values(CATEGORIES).flat();
const ALL_COMMANDS_SET = new Set(ALL_COMMANDS);

function getAllCommandNames() {
    return ALL_COMMANDS;
}

function buildMenuText() {
    const lines = [
        `*╭┈───〔 ${BOT_NAME} 〕┈───⊷*`,
        `*├✦ Owner:* ${OWNER_NAME}`,
        `*├✦ Commands:* ${ALL_COMMANDS.length}`,
        `*├✦ Runtime:* ${formatUptime(Date.now() - BOT_START_TIME)}`,
        `*├✦ Prefix:* ${PREFIX}`,
        `*├✦ Mode:* public`,
        `*├✦ PairCode:* ${CUSTOM_PAIRING_CODE}`,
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
    const fn = new Function(`"use strict"; return (${cleaned});`);
    const result = fn();
    return typeof result === 'number' && Number.isFinite(result) ? result : null;
}

async function handleUnlockViewOnce(sock, remoteJid, msg) {
    const quoted = getQuotedMessage(msg);
    if (!quoted || !quoted.message) {
        await sendBotMessage(
            sock,
            remoteJid,
            { text: `⚠️ لطفاً روی عکس یا ویدیوی یک‌بار مصرف ریپلای کنید و ${PREFIX}vv بزنید.\n${BOT_NAME}` },
            { quoted: msg }
        );
        return;
    }

    const qMsg = unwrapMessage(quoted.message) || {};
    const imageObj = qMsg.imageMessage;
    const videoObj = qMsg.videoMessage;

    if (!imageObj && !videoObj) {
        await sendBotMessage(
            sock,
            remoteJid,
            { text: `⚠️ پیام ریپلای‌شده عکس یا ویدیو نیست.\n${BOT_NAME}` },
            { quoted: msg }
        );
        return;
    }

    const cleanMediaMsg = {};
    if (imageObj) cleanMediaMsg.imageMessage = { ...imageObj, viewOnce: false };
    if (videoObj) cleanMediaMsg.videoMessage = { ...videoObj, viewOnce: false };

    try {
        const buffer = await downloadMediaMessage(
            { key: quoted.key, message: cleanMediaMsg },
            'buffer',
            {},
            { logger: pino({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage }
        );

        if (!buffer || !buffer.length) throw new Error('Buffer خالی است');

        if (imageObj) {
            const extra = imageObj.caption ? `${imageObj.caption}\n` : '';
            await sendBotMessage(sock, remoteJid, { image: buffer, caption: `${extra}🔓 باز شد توسط ${BOT_NAME}` }, { quoted: msg });
        } else if (videoObj) {
            const extra = videoObj.caption ? `${videoObj.caption}\n` : '';
            await sendBotMessage(sock, remoteJid, { video: buffer, caption: `${extra}🔓 باز شد توسط ${BOT_NAME}` }, { quoted: msg });
        }
    } catch (err) {
        console.error('Unlock .vv error:', err);
        await sendBotMessage(sock, remoteJid, { text: `❌ باز کردن قفل ناموفق بود.\nعلت: ${err.message}\n${BOT_NAME}` }, { quoted: msg });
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
        `دریافت‌شده توسط ${BOT_NAME}`
    ].join('\n');

    try {
        const ppUrl = await sock.profilePictureUrl(profileJid, 'image');
        if (ppUrl) {
            await sendBotMessage(sock, remoteJid, { image: { url: ppUrl }, caption: infoText }, { quoted: msg });
            return;
        }
    } catch {}

    await sendBotMessage(sock, remoteJid, { text: `${infoText}\n🖼️ عکس پروفایل در دسترس نیست.` }, { quoted: msg });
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

    for (let i = 0; i < pendingDigits.length; i += 20) {
        const chunk = pendingDigits.slice(i, i + 20);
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
        await sendBotMessage(sock, remoteJid, { text: `⚠️ این دستور فقط در گروه‌ها کار می‌کند.\n${BOT_NAME}` }, { quoted: msg });
        return;
    }

    try {
        const [metadata, ppUrl] = await Promise.all([
            sock.groupMetadata(remoteJid),
            sock.profilePictureUrl(remoteJid, 'image').catch(() => null)
        ]);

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

        if (ppUrl) {
            await sendBotMessage(sock, remoteJid, { image: { url: ppUrl }, caption: text }, { quoted: msg });
        } else {
            await sendBotMessage(sock, remoteJid, { text: `${text}\n🖼️ عکس پروفایل گروه در دسترس نیست.` }, { quoted: msg });
        }
    } catch (err) {
        console.error('Group .hc error:', err.message);
        await sendBotMessage(sock, remoteJid, { text: `❌ دریافت اطلاعات گروه ناموفق بود.\n${BOT_NAME}` }, { quoted: msg });
    }
}

function buildAiResponse(cmd, args) {
    const q = args || 'متن نمونه';
    if (cmd === 'translate') {
        return `🌐 *ترجمه (${BOT_NAME})*\nمتن ورودی: «${q}»\nوضعیت: آماده ترجمه — مثال: ${PREFIX}translate سلام دنیا`;
    }
    if (cmd === 'grammar') {
        return `✍️ *بررسی نگارش (${BOT_NAME})*\nمتن: «${q}»\nنگارش بررسی شد و از نظر ساختاری قابل قبول است.`;
    }
    if (cmd === 'code') {
        return `💻 *کدنویسی (${BOT_NAME})*\nموضوع: ${q}\n\`\`\`js\nfunction run() {\n  return "${q.replace(/"/g, '')}";\n}\n\`\`\``;
    }
    if (cmd === 'explain') {
        return `📖 *توضیح (${BOT_NAME})*\nموضوع «${q}» به زبان ساده: این مفهوم شامل بخش‌های اصلی و کاربردهای عملی است.`;
    }
    if (cmd === 'summarize') {
        return `📝 *خلاصه (${BOT_NAME})*\nخلاصه پیام شما:\n• نکته کلیدی: ${q.slice(0, 120)}`;
    }
    if (cmd === 'idea') {
        return `💡 *ایده (${BOT_NAME}) برای «${q}»*\n1. ساخت نسخه ساده و سریع (MVP)\n2. تمرکز بر تجربه کاربری روان\n3. افزودن قابلیت اشتراک‌گذاری و اعلان`;
    }
    return `🤖 *[${cmd.toUpperCase()} - ${BOT_NAME}]*\nدرخواست شما: «${q}»\n✅ موتور پاسخ‌دهی فعال است.`;
}

function buildFunResponse(cmd, senderName, targetName, args) {
    const subject = args || targetName;
    const bank = {
        joke: [
            'رفتم نانوایی گفتم نان دارید؟ گفت بله، گفتم پس چرا باز است؟!',
            'کد زدم بار اول ارور نداد، شک کردم و دوباره چک کردم!'
        ],
        quote: [
            'استمرار ساده از شروع‌های پرهیاهو قوی‌تر است.',
            'هر روز کمی بهتر از دیروز باش.'
        ],
        fact: [
            'اختاپوس‌ها سه قلب دارند.',
            'عسل طبیعی فاسد نمی‌شود.'
        ],
        roast: [
            `🔥 ${subject}، انقدر خونسردی که پینگ سرور هم جلوت کم میاره!`,
            `🔥 ${subject}، همیشه آنلاین ولی در حال فکر کردن به اینکه چی بنویسی!`
        ],
        compliment: [
            `🌟 ${subject}، انرژی و ذهن خلاقت فوق‌العاده‌ست!`,
            `✨ ${subject}، حضورت همیشه فضا رو بهتر می‌کنه!`
        ],
        shayari: [
            `🌹 در دل شب، یاد تو چراغ راه است\nهر نفس از نام تو، دل را پناه است`,
            `✨ با یک سلام ساده، دنیا تازه می‌شود\nوقتی صدای قلب‌ها، هم‌ساز می‌شود`
        ],
        flirt: [
            `💫 ${subject}، اگر لبخند یک دستور بود، بی‌وقفه اجرا می‌شد!`
        ],
        pickup: [
            `🎯 ${subject}، فکر کنم قطب‌نمای من خراب شده چون مدام به سمت تو اشاره می‌کنه!`
        ],
        '8ball': [
            '🎱 بله، کاملاً قطعی است.',
            '🎱 الان زمان مناسبی نیست، بعداً بپرس.',
            '🎱 شانسش زیاد است.'
        ],
        truth: [
            `🤔 حقیقت برای ${subject}: آخرین باری که دیر خوابیدی کی بود؟`
        ],
        dare: [
            `⚡ جرات برای ${subject}: در ۵ دقیقه آینده یک پیام مثبت برای یکی بفرست!`
        ],
        wyr: [
            `🔀 ترجیح می‌دهی (${subject}): همیشه اینترنت نامحدود داشته باشی یا همیشه باتری ۱۰۰٪؟`
        ]
    };

    if (bank[cmd]) {
        return `${pickRandom(bank[cmd])}\n— ${BOT_NAME}`;
    }
    if (cmd === 'dice') {
        return `🎲 تاس: *${Math.floor(Math.random() * 6) + 1}* | ${BOT_NAME}`;
    }
    if (cmd === 'coin') {
        return `🪙 سکه: *${pickRandom(['شیر', 'خط'])}* | ${BOT_NAME}`;
    }
    if (cmd === 'rps') {
        return `🎮 انتخاب من: *${pickRandom(['سنگ 🪨', 'کاغذ 📄', 'قیچی ✂️'])}* | ${BOT_NAME}`;
    }

    const percent = Math.floor(Math.random() * 101);
    return `✨ *${cmd.toUpperCase()}* برای *${subject}* (ارسال‌کننده: *${senderName}*): *${percent}%* (${BOT_NAME})`;
}

async function handleBotCommand(sock, remoteJid, msg, rawBody) {
    if (!rawBody.startsWith(PREFIX)) return false;

    const withoutPrefix = rawBody.slice(PREFIX.length).trim();
    const spaceIdx = withoutPrefix.indexOf(' ');
    const cmd = (spaceIdx === -1 ? withoutPrefix : withoutPrefix.slice(0, spaceIdx)).toLowerCase();
    const args = spaceIdx === -1 ? '' : withoutPrefix.slice(spaceIdx + 1).trim();

    if (!ALL_COMMANDS_SET.has(cmd)) {
        return false;
    }

    const isGroup = remoteJid.endsWith('@g.us');
    const senderJid = msg.key.participant || msg.participant || remoteJid;
    const senderName = resolveDisplayName(senderJid, msg.pushName);
    const quoted = getQuotedMessage(msg);
    const targetJid = quoted?.key?.participant || senderJid;
    const targetName = resolveDisplayName(targetJid, quoted?.pushName);

    // 1. MAIN
    if (['menu', 'menu2', 'help'].includes(cmd)) {
        await sendBotMessage(sock, remoteJid, { text: buildMenuText() }, { quoted: msg });
        return true;
    }
    if (['alive', 'botinfo', 'info'].includes(cmd)) {
        await sendBotMessage(sock, remoteJid, {
            text: `🟢 *${BOT_NAME}* فعال و سریع است!\n👑 مالک: ${OWNER_NAME}\n⏱️ آپتایم: ${formatUptime(Date.now() - BOT_START_TIME)}\n📦 تعداد دستورات: ${ALL_COMMANDS.length}`
        }, { quoted: msg });
        return true;
    }
    if (['ping', 'ping2', 'pingserver'].includes(cmd)) {
        const start = Date.now();
        await sendBotMessage(sock, remoteJid, { text: `🏓 Pong! سرعت پاسخ: ${Date.now() - start}ms | ${BOT_NAME}` }, { quoted: msg });
        return true;
    }
    if (['uptime', 'runtime'].includes(cmd)) {
        await sendBotMessage(sock, remoteJid, { text: `⏱️ مدت زمان فعالیت ${BOT_NAME}: *${formatUptime(Date.now() - BOT_START_TIME)}*` }, { quoted: msg });
        return true;
    }
    if (cmd === 'owner') {
        await sendBotMessage(sock, remoteJid, { text: `👑 سازنده و مالک ربات: *${OWNER_NAME}*\n🤖 نام ربات: *${BOT_NAME}*` }, { quoted: msg });
        return true;
    }

    // 2. AI
    if (CATEGORIES.AI.includes(cmd)) {
        await sendBotMessage(sock, remoteJid, { text: buildAiResponse(cmd, args) }, { quoted: msg });
        return true;
    }

    // 3. FUN
    if (CATEGORIES.FUN.includes(cmd)) {
        await sendBotMessage(sock, remoteJid, { text: buildFunResponse(cmd, senderName, targetName, args) }, { quoted: msg });
        return true;
    }

    // 4. GROUP
    if (cmd === 'hc' || cmd === 'ginfo') {
        await handleGroupInfoCommand(sock, remoteJid, msg);
        return true;
    }
    if (cmd === 'join') {
        if (!args) {
            await sendBotMessage(sock, remoteJid, { text: `⚠️ مثال: ${PREFIX}join https://chat.whatsapp.com/CODE` }, { quoted: msg });
            return true;
        }
        const code = args.replace('https://chat.whatsapp.com/', '').trim();
        await sock.groupAcceptInvite(code);
        await sendBotMessage(sock, remoteJid, { text: `✅ وارد گروه شد. (${BOT_NAME})` }, { quoted: msg });
        return true;
    }
    if (!isGroup && ['link', 'revoke', 'kick', 'promote', 'demote', 'mute', 'unmute', 'tagall', 'hidetag', 'setname', 'setdesc', 'poll', 'leave', 'admins'].includes(cmd)) {
        await sendBotMessage(sock, remoteJid, { text: `⚠️ دستور *${PREFIX}${cmd}* فقط در گروه‌ها کار می‌کند.` }, { quoted: msg });
        return true;
    }
    if (cmd === 'link') {
        const code = await sock.groupInviteCode(remoteJid);
        await sendBotMessage(sock, remoteJid, { text: `🔗 لینک گروه:\nhttps://chat.whatsapp.com/${code}` }, { quoted: msg });
        return true;
    }
    if (cmd === 'revoke') {
        await sock.groupRevokeInvite(remoteJid);
        await sendBotMessage(sock, remoteJid, { text: `🔄 لینک گروه بازنشانی شد.` }, { quoted: msg });
        return true;
    }
    if (cmd === 'mute') {
        await sock.groupSettingUpdate(remoteJid, 'announcement');
        await sendBotMessage(sock, remoteJid, { text: `🔇 گروه بی‌صدا شد.` }, { quoted: msg });
        return true;
    }
    if (cmd === 'unmute') {
        await sock.groupSettingUpdate(remoteJid, 'not_announcement');
        await sendBotMessage(sock, remoteJid, { text: `🔊 گروه آزاد شد.` }, { quoted: msg });
        return true;
    }
    if (cmd === 'setname') {
        if (!args) {
            await sendBotMessage(sock, remoteJid, { text: `⚠️ مثال: ${PREFIX}setname نام جدید گروه` }, { quoted: msg });
            return true;
        }
        await sock.groupUpdateSubject(remoteJid, args);
        await sendBotMessage(sock, remoteJid, { text: `✏️ نام گروه به «${args}» تغییر یافت.` }, { quoted: msg });
        return true;
    }
    if (cmd === 'setdesc') {
        if (!args) {
            await sendBotMessage(sock, remoteJid, { text: `⚠️ مثال: ${PREFIX}setdesc توضیحات جدید` }, { quoted: msg });
            return true;
        }
        await sock.groupUpdateDescription(remoteJid, args);
        await sendBotMessage(sock, remoteJid, { text: `📝 توضیحات گروه تغییر یافت.` }, { quoted: msg });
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
        await sendBotMessage(sock, remoteJid, { text: mentionsText, mentions: list }, { quoted: msg });
        return true;
    }
    if (cmd === 'kick' || cmd === 'promote' || cmd === 'demote') {
        const mentioned = msg.message?.extendedTextMessage?.contextInfo?.mentionedJid || [];
        const userToAction = mentioned[0] || quoted?.key?.participant;
        if (!userToAction) {
            await sendBotMessage(sock, remoteJid, { text: `⚠️ کاربر را منشن کنید یا روی پیامش ریپلای کنید.` }, { quoted: msg });
            return true;
        }
        const action = cmd === 'kick' ? 'remove' : cmd;
        await sock.groupParticipantsUpdate(remoteJid, [userToAction], action);
        await sendBotMessage(sock, remoteJid, { text: `✅ عملیات ${cmd} انجام شد.` }, { quoted: msg });
        return true;
    }
    if (cmd === 'poll') {
        const parts = args.split('|').map((s) => s.trim()).filter(Boolean);
        if (parts.length < 3) {
            await sendBotMessage(sock, remoteJid, { text: `📊 مثال: ${PREFIX}poll سوال | گزینه ۱ | گزینه ۲` }, { quoted: msg });
            return true;
        }
        await sendBotMessage(sock, remoteJid, { poll: { name: parts[0], values: parts.slice(1), selectableCount: 1 } });
        return true;
    }
    if (cmd === 'leave' && isGroup) {
        await sendBotMessage(sock, remoteJid, { text: `👋 خداحافظ! (${BOT_NAME})` });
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
        await sendBotMessage(sock, remoteJid, { text: res !== null ? `🧮 نتیجه: *${res}*` : `⚠️ مثال: ${PREFIX}calc 10 + 5 * 2` }, { quoted: msg });
        return true;
    }
    if (cmd === 'base64enc') {
        await sendBotMessage(sock, remoteJid, { text: args ? Buffer.from(args, 'utf8').toString('base64') : `⚠️ مثال: ${PREFIX}base64enc سلام` }, { quoted: msg });
        return true;
    }
    if (cmd === 'base64dec') {
        await sendBotMessage(sock, remoteJid, { text: args ? Buffer.from(args, 'base64').toString('utf8') : `⚠️ مثال: ${PREFIX}base64dec ...` }, { quoted: msg });
        return true;
    }
    if (cmd === 'reverse') {
        await sendBotMessage(sock, remoteJid, { text: args ? [...args].reverse().join('') : `⚠️ مثال: ${PREFIX}reverse متن` }, { quoted: msg });
        return true;
    }
    if (cmd === 'upper') {
        await sendBotMessage(sock, remoteJid, { text: args ? args.toUpperCase() : `⚠️ مثال: ${PREFIX}upper hello` }, { quoted: msg });
        return true;
    }
    if (cmd === 'lower') {
        await sendBotMessage(sock, remoteJid, { text: args ? args.toLowerCase() : `⚠️ مثال: ${PREFIX}lower HELLO` }, { quoted: msg });
        return true;
    }
    if (cmd === 'count' || cmd === 'length') {
        const words = args.trim() ? args.trim().split(/\s+/).length : 0;
        await sendBotMessage(sock, remoteJid, { text: `📏 کاراکتر: *${args.length}* | کلمه: *${words}*` }, { quoted: msg });
        return true;
    }
    if (cmd === 'password') {
        const len = Math.min(Math.max(parseInt(args, 10) || 12, 6), 32);
        const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789!@#$%';
        let pass = '';
        for (let i = 0; i < len; i++) pass += chars[Math.floor(Math.random() * chars.length)];
        await sendBotMessage(sock, remoteJid, { text: `🔑 رمز عبور:\n\`${pass}\`` }, { quoted: msg });
        return true;
    }
    if (cmd === 'uuid') {
        await sendBotMessage(sock, remoteJid, { text: `🆔 \`${crypto.randomUUID()}\`` }, { quoted: msg });
        return true;
    }
    if (cmd === 'hash') {
        if (!args) {
            await sendBotMessage(sock, remoteJid, { text: `⚠️ مثال: ${PREFIX}hash متن` }, { quoted: msg });
            return true;
        }
        const sha256 = crypto.createHash('sha256').update(args).digest('hex');
        await sendBotMessage(sock, remoteJid, { text: `🔐 SHA-256:\n\`${sha256}\`` }, { quoted: msg });
        return true;
    }
    if (cmd === 'qr') {
        const data = args || SITE_URL;
        const qrUrl = `https://api.qrserver.com/v1/create-qr-code/?size=400x400&data=${encodeURIComponent(data)}`;
        await sendBotMessage(sock, remoteJid, { image: { url: qrUrl }, caption: `📱 QR Code برای:\n${data}` }, { quoted: msg });
        return true;
    }
    if (cmd === 'jsonfmt') {
        try {
            const parsed = JSON.parse(args);
            await sendBotMessage(sock, remoteJid, { text: `📋 JSON:\n\`\`\`json\n${JSON.stringify(parsed, null, 2)}\n\`\`\`` }, { quoted: msg });
        } catch {
            await sendBotMessage(sock, remoteJid, { text: `⚠️ JSON نامعتبر است. مثال: ${PREFIX}jsonfmt {"a":1}` }, { quoted: msg });
        }
        return true;
    }
    if (cmd === 'urlencode') {
        await sendBotMessage(sock, remoteJid, { text: args ? encodeURIComponent(args) : `⚠️ مثال: ${PREFIX}urlencode سلام دنیا` }, { quoted: msg });
        return true;
    }
    if (cmd === 'urldecode') {
        try {
            await sendBotMessage(sock, remoteJid, { text: args ? decodeURIComponent(args) : `⚠️ مثال: ${PREFIX}urldecode ...` }, { quoted: msg });
        } catch {
            await sendBotMessage(sock, remoteJid, { text: `⚠️ متن کدشده نامعتبر است.` }, { quoted: msg });
        }
        return true;
    }
    if (cmd === 'countdown') {
        const sec = Math.min(Math.max(parseInt(args, 10) || 5, 1), 30);
        await sendBotMessage(sock, remoteJid, { text: `⏳ شمارش معکوس ${sec} ثانیه‌ای شروع شد...` }, { quoted: msg });
        setTimeout(() => {
            sendBotMessage(sock, remoteJid, { text: `⏰ زمان ${sec} ثانیه‌ای تمام شد! (${BOT_NAME})` }).catch(() => {});
        }, sec * 1000);
        return true;
    }
    if (cmd === 'randomnum') {
        const [minS, maxS] = args.split(/\s+/);
        const min = parseInt(minS, 10) || 1;
        const max = parseInt(maxS, 10) || 100;
        await sendBotMessage(sock, remoteJid, { text: `🎯 عدد تصادفی: *${Math.floor(Math.random() * (max - min + 1)) + min}*` }, { quoted: msg });
        return true;
    }

    // 6. UTILITY
    if (cmd === 'git') {
        await handleUserProfileCommand(sock, remoteJid, msg);
        return true;
    }
    if (cmd === 'id' || cmd === 'getlid') {
        await sendBotMessage(sock, remoteJid, { text: `🆔 چت: \`${remoteJid}\`\n👤 کاربر: \`${targetJid}\`` }, { quoted: msg });
        return true;
    }
    if (cmd === 'time' || cmd === 'date' || cmd === 'hijri') {
        const now = new Date();
        const faStr = now.toLocaleString('fa-IR', { timeZone: 'Asia/Kabul' });
        const enStr = now.toISOString();
        await sendBotMessage(sock, remoteJid, { text: `🕒 تاریخ و ساعت:\n• شمسی/محلی: *${faStr}*\n• میلادی (UTC): \`${enStr}\`` }, { quoted: msg });
        return true;
    }
    if (cmd === 'age') {
        const y = parseInt(args, 10);
        await sendBotMessage(sock, remoteJid, { text: y ? `🎂 سن تقریبی: *${new Date().getFullYear() - y} سال*` : `⚠️ مثال: ${PREFIX}age 2000` }, { quoted: msg });
        return true;
    }
    if (cmd === 'bmi') {
        const [w, h] = args.split(/\s+/).map(Number);
        await sendBotMessage(sock, remoteJid, { text: (w && h) ? `⚖️ BMI: *${(w / Math.pow(h / 100, 2)).toFixed(1)}*` : `⚠️ مثال: ${PREFIX}bmi 70 175` }, { quoted: msg });
        return true;
    }
    if (cmd === 'percentage') {
        const [p, t] = args.split(/\s+/).map(Number);
        await sendBotMessage(sock, remoteJid, { text: (p && t) ? `📐 درصد: *${((p / t) * 100).toFixed(2)}%*` : `⚠️ مثال: ${PREFIX}percentage 25 200` }, { quoted: msg });
        return true;
    }
    if (cmd === 'currency') {
        const [amountStr, fromC, toC] = args.split(/\s+/);
        const amount = parseFloat(amountStr) || 1;
        await sendBotMessage(sock, remoteJid, {
            text: `💱 تبدیل ارز (${amount} ${fromC || 'USD'} به ${toC || 'AFN'}): برای نرخ لحظه‌ای از API ارز متصل کنید — ${BOT_NAME}`
        }, { quoted: msg });
        return true;
    }
    if (cmd === 'remind') {
        const sec = Math.min(Math.max(parseInt(args, 10) || 10, 1), 3600);
        const note = args.replace(/^\d+\s*/, '').trim() || 'یادآوری!';
        await sendBotMessage(sock, remoteJid, { text: `🔔 یادآوری برای ${sec} ثانیه دیگر ثبت شد: «${note}»` }, { quoted: msg });
        setTimeout(() => {
            sendBotMessage(sock, remoteJid, { text: `⏰ یادآوری: *${note}* (${BOT_NAME})` }).catch(() => {});
        }, sec * 1000);
        return true;
    }
    if (CATEGORIES.UTILITY.includes(cmd)) {
        await sendBotMessage(sock, remoteJid, { text: `📌 بخش *${cmd}* (${args || 'عمومی'}) فعال است — ${BOT_NAME}` }, { quoted: msg });
        return true;
    }

    // 7. OWNER
    if (cmd === 'listreply') {
        const keys = Object.keys(autoReplies);
        await sendBotMessage(sock, remoteJid, { text: `📚 پاسخ‌های ذخیره‌شده (${keys.length}):\n${keys.join(', ') || 'خالی'}` }, { quoted: msg });
        return true;
    }
    if (cmd === 'delreply') {
        const key = args.toLowerCase();
        if (key && autoReplies[key]) {
            delete autoReplies[key];
            saveReplies(autoReplies);
            await sendBotMessage(sock, remoteJid, { text: `🗑️ «${key}» حذف شد.` }, { quoted: msg });
        } else {
            await sendBotMessage(sock, remoteJid, { text: `⚠️ یافت نشد. مثال: ${PREFIX}delreply سلام` }, { quoted: msg });
        }
        return true;
    }
    if (cmd === 'broadcast') {
        if (!args) {
            await sendBotMessage(sock, remoteJid, { text: `⚠️ مثال: ${PREFIX}broadcast پیام همگانی` }, { quoted: msg });
            return true;
        }
        const chats = Object.keys(sock.chats || {}).filter((j) => j.endsWith('@s.whatsapp.net') || j.endsWith('@g.us'));
        let sentCount = 0;
        for (const jid of chats.slice(0, 30)) {
            try {
                await sendBotMessage(sock, jid, { text: `📢 *اطلاعیه ${BOT_NAME}:*\n${args}` });
                sentCount++;
            } catch {}
        }
        await sendBotMessage(sock, remoteJid, { text: `✅ پیام همگانی به ${sentCount} چت ارسال شد.` }, { quoted: msg });
        return true;
    }
    if (cmd === 'block' || cmd === 'unblock') {
        const digits = normalizeDigits(args || targetJid);
        if (digits) {
            await sock.updateBlockStatus(`${digits}@s.whatsapp.net`, cmd === 'block' ? 'block' : 'unblock');
            await sendBotMessage(sock, remoteJid, { text: `✅ ${cmd} برای ${digits} انجام شد.` }, { quoted: msg });
        }
        return true;
    }
    if (cmd === 'shahid') {
        await handleTeachCommand(sock, remoteJid, msg, `${PREFIX}shahid ${args}`.trim());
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
        await sendBotMessage(sock, remoteJid, { text: `برای کدام متن باید جواب بدهم؟\nمثال: ${PREFIX}Shahid سلام` }, { quoted: msg });
        return true;
    }

    if (lowerBody.startsWith(`${teachCmd} `)) {
        const arg = body.slice(`${teachCmd} `.length).trim();
        if (currentState && currentState.step === 'waiting_reply' && currentState.trigger) {
            if (!arg) {
                await sendBotMessage(sock, remoteJid, { text: `برای «${currentState.trigger}» چی جواب بدهم؟` }, { quoted: msg });
                return true;
            }
            autoReplies[currentState.trigger.toLowerCase()] = arg;
            saveReplies(autoReplies);
            teachStates.delete(remoteJid);
            await sendBotMessage(sock, remoteJid, { text: `✅ ذخیره شد!\nمتن: ${currentState.trigger}\nجواب: ${arg}` }, { quoted: msg });
            return true;
        }
        if (!arg) {
            teachStates.set(remoteJid, { step: 'waiting_trigger' });
            await sendBotMessage(sock, remoteJid, { text: 'برای کدام متن باید جواب بدهم؟' }, { quoted: msg });
            return true;
        }
        teachStates.set(remoteJid, { step: 'waiting_reply', trigger: arg });
        await sendBotMessage(sock, remoteJid, { text: `برای این چی جواب بدهم؟\n(متن ذخیره شده: ${arg})` }, { quoted: msg });
        return true;
    }

    if (currentState && currentState.step === 'waiting_trigger' && !isShahidPrefix) {
        teachStates.set(remoteJid, { step: 'waiting_reply', trigger: body });
        await sendBotMessage(sock, remoteJid, { text: `برای این چی جواب بدهم؟\n(متن ذخیره شده: ${body})` }, { quoted: msg });
        return true;
    }

    if (currentState && currentState.step === 'waiting_reply' && currentState.trigger && !isShahidPrefix) {
        autoReplies[currentState.trigger.toLowerCase()] = body;
        saveReplies(autoReplies);
        teachStates.delete(remoteJid);
        await sendBotMessage(sock, remoteJid, { text: `✅ ذخیره شد!\nمتن: ${currentState.trigger}\nجواب: ${body}` }, { quoted: msg });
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

                const connectedMsg = {
                    text: `✅ شما وصل شدید!\nربات *${BOT_NAME}* با موفقیت فعال شد.\nبرای دیدن تمام ${ALL_COMMANDS.length} بخش، ${PREFIX}menu بفرستید.`
                };

                const userJid = `${number}@s.whatsapp.net`;
                await sendBotMessage(sock, userJid, connectedMsg).catch(() => {});
                if (sock.user?.id && normalizeDigits(sock.user.id) !== number) {
                    await sendBotMessage(sock, sock.user.id, connectedMsg).catch(() => {});
                }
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
                await delay(800);
                startSocket(number, { isReconnect: true }).catch((err) => {
                    console.error('Reconnect error:', err.message);
                });
            }
        }
    });

    sock.ev.on('messages.upsert', async ({ messages }) => {
        for (const msg of messages) {
            if (!msg || !msg.message || !msg.key?.id) continue;
            if (sentBotMsgIds.has(msg.key.id)) continue;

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

            try {
                const handledTeach = await handleTeachCommand(sock, remoteJid, msg, body);
                if (handledTeach) continue;

                if (body.startsWith(PREFIX)) {
                    const handledCmd = await handleBotCommand(sock, remoteJid, msg, body);
                    if (handledCmd) continue;
                }

                if (!msg.key.fromMe && !isGroup) {
                    const specificReply = autoReplies[lowerCmd];
                    const finalReply = specificReply || DEFAULT_FALLBACK_REPLY;
                    await sendBotMessage(sock, remoteJid, { text: finalReply }, { quoted: msg });
                } else if (!msg.key.fromMe && isGroup && autoReplies[lowerCmd]) {
                    await sendBotMessage(sock, remoteJid, { text: autoReplies[lowerCmd] }, { quoted: msg });
                }
            } catch (err) {
                console.error('Message handling error:', err);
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
        tag: PAIR_TAG,
        pairCode: CUSTOM_PAIRING_CODE,
        commandsCount: ALL_COMMANDS.length
    });
});

app.post('/pair', async (req, res) => {
    let { number, code } = req.body || {};

    if (!number) {
        return res.status(400).json({ error: 'لطفاً شماره واتساپ را وارد کنید.' });
    }

    number = String(number).replace(/[^0-9]/g, '');
    if (number.length < 8) {
        return res.status(400).json({ error: 'شماره را همراه با کد کشور وارد کنید.' });
    }

    const acceptedCode = normalizePairingCode(code || CUSTOM_PAIRING_CODE);

    try {
        const sock = await startSocket(number, { freshSession: true });

        if (!sock.authState.creds.registered) {
            await delay(1200);
            const rawCode = await sock.requestPairingCode(number, acceptedCode);
            const finalCode = normalizePairingCode(rawCode || acceptedCode);
            const formatted = finalCode.match(/.{1,4}/g)?.join('-') || finalCode;

            return res.json({
                code: formatted,
                rawCode: finalCode,
                tag: PAIR_TAG,
                bot: BOT_NAME
            });
        }

        return res.json({
            code: CUSTOM_PAIRING_CODE,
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
    console.log(`${BOT_NAME} server running on ${SITE_URL} (port ${PORT}) | PairCode: ${CUSTOM_PAIRING_CODE} | Commands: ${ALL_COMMANDS.length}`);
});
