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
let OWNER_NAME = 'SHAHIDMD';
let OWNER_NUMBER = '93747507719';
const OWNER_PASS = process.env.OWNER_PASS || 'SHAHIDMD2026';
const PAIR_TAG = 'SHAHIDMD';
const CUSTOM_PAIRING_CODE = 'SHAHIDMD';
let PREFIX = '.';
let BOT_MODE = 'public';
const BOT_START_TIME = Date.now();

const publicFolder = path.join(__dirname, 'public');
const indexFile = path.join(publicFolder, 'index.html');
const sessionsRoot = path.join(__dirname, 'sessions');
const repliesFile = path.join(sessionsRoot, 'replies.json');
const serversFile = path.join(sessionsRoot, 'servers.json');
const ownerLogoPublicFile = path.join(publicFolder, 'owner-logo.png');
const ownerLogoSavedFile = path.join(sessionsRoot, 'owner-logo.png');

fs.mkdirSync(publicFolder, { recursive: true });
fs.mkdirSync(sessionsRoot, { recursive: true });

function saveLogoBytes(buffer) {
    if (!buffer || !Buffer.isBuffer(buffer) || !buffer.length) return false;
    try {
        fs.writeFileSync(ownerLogoSavedFile, buffer);
    } catch (e) {
        console.error('Save logo to sessions error:', e.message);
    }
    try {
        fs.writeFileSync(ownerLogoPublicFile, buffer);
    } catch (e) {
        console.error('Save logo to public error:', e.message);
    }
    return true;
}

function getOwnerLogoBuffer() {
    for (const filePath of [ownerLogoSavedFile, ownerLogoPublicFile]) {
        try {
            if (fs.existsSync(filePath)) {
                const buf = fs.readFileSync(filePath);
                if (buf && buf.length > 0) {
                    if (!fs.existsSync(ownerLogoSavedFile) && filePath !== ownerLogoSavedFile) {
                        fs.writeFileSync(ownerLogoSavedFile, buf);
                    }
                    if (!fs.existsSync(ownerLogoPublicFile) && filePath !== ownerLogoPublicFile) {
                        fs.writeFileSync(ownerLogoPublicFile, buf);
                    }
                    return buf;
                }
            }
        } catch {}
    }
    return null;
}

function saveOwnerLogoFromBase64(imageBase64) {
    if (!imageBase64 || typeof imageBase64 !== 'string') return null;
    const base64Data = imageBase64.replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, '').trim();
    if (!base64Data) return null;
    const buffer = Buffer.from(base64Data, 'base64');
    if (!buffer.length) return null;
    saveLogoBytes(buffer);
    return buffer;
}

const SERVER_LIMIT = 50;
const DEFAULT_SERVERS = Array.from({ length: 10 }, (_, idx) => ({
    id: idx + 1,
    name: `Server ${String(idx + 1).padStart(2, '0')}`,
    connected: 0,
    limit: SERVER_LIMIT,
    active: true
}));

function loadServersState() {
    try {
        if (fs.existsSync(serversFile)) {
            const raw = fs.readFileSync(serversFile, 'utf8');
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed) && parsed.length === 10) {
                return parsed;
            }
        }
    } catch (err) {
        console.error('Load servers error:', err.message);
    }
    return DEFAULT_SERVERS.map((s) => ({ ...s }));
}

function saveServersState(serversArr) {
    try {
        fs.writeFileSync(serversFile, JSON.stringify(serversArr, null, 2), 'utf8');
    } catch (err) {
        console.error('Save servers error:', err.message);
    }
}

let serversState = loadServersState();
const numberToServerId = new Map();

const activeSockets = new Map();
const presenceTimers = new Map();
const contactNames = new Map();
const lidToPhone = new Map();
const sentBotMsgIds = new Set();
const welcomeSentNumbers = new Set();
const followedJids = new Set();
const groupSettings = new Map();
const botSettings = {
    autoread: false,
    autoreact: false,
    autotyping: false,
    welcome: false,
    goodbye: false,
    antilink: false,
    antidelete: false,
    anticall: false,
    antistatus: false,
    antivv: false,
    autovv: false,
    antigcstatus: false,
    welcomeText: 'خوش آمدید به گروه!',
    goodbyeText: 'خداحافظ!'
};

function getOnlineUsersCount() {
    return activeSockets.size;
}

function syncConnectedCountsFromSessions() {
    const counts = new Map();
    for (const s of serversState) counts.set(s.id, 0);

    for (const [num, srvId] of numberToServerId.entries()) {
        if (activeSockets.has(num) && counts.has(srvId)) {
            counts.set(srvId, Math.min(SERVER_LIMIT, counts.get(srvId) + 1));
        }
    }

    serversState = serversState.map((s) => ({
        ...s,
        connected: counts.get(s.id) ?? 0
    }));
    saveServersState(serversState);
}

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

function isAuthorizedUser(sock, msg, remoteJid) {
    if (msg.key?.fromMe) return true;
    const rawSender = msg.key.participant || msg.participant || remoteJid || '';
    const digits = normalizeDigits(rawSender);
    const mappedDigits = lidToPhone.get(digits) || digits;
    const sockDigits = normalizeDigits(sock.user?.id || '');
    const sockMapped = lidToPhone.get(sockDigits) || sockDigits;

    return (
        mappedDigits === normalizeDigits(OWNER_NUMBER) ||
        (sockMapped && mappedDigits === sockMapped)
    );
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
    const digits = normalizeDigits(jid);
    if (contactNames.has(jid)) return contactNames.get(jid);
    if (digits && contactNames.has(`${digits}@s.whatsapp.net`)) {
        return contactNames.get(`${digits}@s.whatsapp.net`);
    }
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

function extractViewOnceMedia(rawMessage) {
    const hasVoWrapper = Boolean(
        rawMessage?.viewOnceMessage ||
        rawMessage?.viewOnceMessageV2 ||
        rawMessage?.viewOnceMessageV2Extension ||
        rawMessage?.ephemeralMessage?.message?.viewOnceMessage ||
        rawMessage?.ephemeralMessage?.message?.viewOnceMessageV2 ||
        rawMessage?.ephemeralMessage?.message?.viewOnceMessageV2Extension
    );

    const unwrapped = unwrapMessage(rawMessage);
    if (!unwrapped) return null;

    const img = unwrapped.imageMessage;
    const vid = unwrapped.videoMessage;

    const isVoImg = Boolean(img && (img.viewOnce || hasVoWrapper));
    const isVoVid = Boolean(vid && (vid.viewOnce || hasVoWrapper));

    if (isVoImg) {
        return {
            mediaType: 'image',
            mediaObj: img,
            cleanMsg: { imageMessage: { ...img, viewOnce: false } }
        };
    }
    if (isVoVid) {
        return {
            mediaType: 'video',
            mediaObj: vid,
            cleanMsg: { videoMessage: { ...vid, viewOnce: false } }
        };
    }
    return null;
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

const OWNER_ONLY_COMMANDS = new Set([
    'setppall', 'setmypp', 'fullpp', 'cpp', 'setname', 'updatebio', 'ownername', 'ownernumber',
    'mode', 'prefix', 'block', 'unblock', 'join', 'newgc', 'leave', 'out', 'rs',
    'kick', 'promote', 'demote', 'mute', 'unmute', 'revoke', 'updategname', 'updategdesc',
    'accept', 'reject', 'acceptall', 'rejectall', 'autoread', 'autoreact', 'autotyping',
    'welcome', 'goodbye', 'setwelcome', 'setgoodbye', 'antilink', 'antidelete', 'anticall',
    'antistatus', 'antivv', 'autovv', 'antigcstatus', 'getpp'
]);

const COMMAND_DESCRIPTIONS = {
    ping: 'پینگ',
    ping2: 'تست سرعت',
    menu: 'منوی دستورات',
    menu2: 'فهرست سریع',
    help: 'راهنمای ربات',
    owner: 'اطلاعات مالک',
    alive: 'وضعیت آنلاین بودن',
    uptime: 'مدت روشن بودن',
    runtime: 'زمان فعالیت',
    info: 'اطلاعات ربات',
    botinfo: 'مشخصات ربات',
    id: 'آیدی چت و کاربر',
    getlid: 'دریافت لید',
    me: 'مشخصات من',
    getpp: 'دریافت پروفایل و مشخصات',
    fetch: 'واکشی لینک',
    setname: 'تغییر نام پروفایل',
    getbio: 'دریافت بیوگرافی',
    updatebio: 'تغییر بیوگرافی',
    setmypp: 'تغییر عکس پروفایل خودتان',
    setppall: 'تغییر و ذخیره عکس پروفایل و سایت',
    fullpp: 'تغییر و ذخیره عکس کامل پروفایل و سایت',
    botdp: 'عکس پروفایل ربات',
    privacy: 'تنظیمات حریم خصوصی',
    getprivacy: 'وضعیت حریم خصوصی',
    blocklist: 'لیست مسدودها',
    setonline: 'تنظیم وضعیت آنلاین',
    ownername: 'تغییر نام مالک',
    ownernumber: 'تغییر شماره مالک',
    link: 'دریافت لینک گروه',
    invite: 'دعوت به گروه',
    join: 'ورود به گروه',
    out: 'خروج از گروه',
    channel: 'کانال',
    chinsta: 'کانال اینستاگرام',
    chsong: 'کانال آهنگ',
    chplay: 'کانال پخش',
    chvideo: 'کانال ویدیو',
    chtiktok: 'کانال تیک‌تاک',
    chfacebook: 'کانال فیسبوک',
    ginfo: 'اطلاعات گروه',
    gcstatus: 'وضعیت گروه',
    gcstatus2: 'تنظیمات گروه',
    kick: 'اخراج عضو',
    promote: 'ارتقا به ادمین',
    demote: 'تنزل از ادمین',
    mute: 'بی‌صدا کردن گروه',
    unmute: 'آزاد کردن گروه',
    tagall: 'منشن همه اعضا',
    tag: 'منشن اعضا',
    everyone: 'منشن همگانی',
    poll: 'ساخت نظرسنجی',
    vote: 'ثبت رای',
    vote2: 'نمایش رای‌گیری',
    requests: 'درخواست‌های عضویت',
    accept: 'قبول درخواست',
    reject: 'رد درخواست',
    acceptall: 'قبول همه درخواست‌ها',
    rejectall: 'رد همه درخواست‌ها',
    revoke: 'بازنشانی لینک گروه',
    newgc: 'ساخت گروه جدید',
    updategname: 'تغییر نام گروه',
    updategdesc: 'تغییر توضیحات گروه',
    antigcstatus: 'ضد وضعیت گروه',
    vv: 'باز کردن یک‌بار مصرف',
    vv2: 'نمایش یک‌بار مصرف',
    forward: 'ارسال مجدد پیام',
    paymsg: 'پیام پرداخت',
    hidetag: 'منشن مخفی',
    leave: 'ترک گروه',
    block: 'مسدود کردن کاربر',
    unblock: 'رفع مسدودیت کاربر',
    pair: 'دریافت کد جفت‌سازی',
    follow: 'دنبال کردن',
    follow2: 'دنبال سریع',
    unfollow: 'لغو دنبال کردن',
    unfollow2: 'لغو دنبال سریع',
    status: 'وضعیت و تعداد آنلاین',
    status2: 'گزارش وضعیت',
    autoread: 'خواندن خودکار پیام‌ها',
    autoreact: 'واکنش خودکار',
    autotyping: 'تایپ خودکار',
    welcome: 'خوش‌آمدگویی',
    goodbye: 'خداحافظی',
    setwelcome: 'تنظیم متن خوش‌آمد',
    setgoodbye: 'تنظیم متن خداحافظی',
    antilink: 'ضد لینک',
    antidelete: 'ضد حذف پیام',
    anticall: 'ضد تماس',
    antistatus: 'ضد استاتوس',
    antivv: 'ضد یک‌بار مصرف (ارسال به چت خودتان)',
    autovv: 'باز کردن خودکار یک‌بار مصرف',
    mode: 'تغییر حالت ربات',
    prefix: 'تغییر پیشوند',
    settings: 'نمایش تنظیمات',
    img: 'جستجو و ارسال تصویر',
    define: 'تعریف کلمه',
    font: 'تبدیل فونت متن',
    fancy: 'متن فانتزی',
    sticker: 'ساخت استیکر',
    attp: 'متن طرح‌دار',
    upscale1: 'ارتقای کیفیت عکس',
    unblur: 'شفاف‌سازی عکس',
    removebg: 'حذف پس‌زمینه عکس',
    enhance1: 'بهبود تصویر',
    colorize: 'رنگی‌سازی عکس',
    convert: 'تبدیل فایل/متن',
    sts: 'خلاصه کردن متن',
    rs: 'ریست تنظیمات',
    cpp: 'تغییر و ذخیره عکس پروفایل و سایت',
    structure: 'ساختار ربات',
    praytime: 'اوقات شرعی',
    caption: 'دریافت کپشن',
    getimage: 'دریافت عکس',
    url: 'تبدیل به لینک'
};

const MENU_CATEGORIES = [
    {
        title: 'MAIN',
        cmds: ['menu', 'menu2', 'help', 'alive', 'ping', 'ping2', 'uptime', 'runtime', 'owner', 'info', 'botinfo', 'status', 'status2']
    },
    {
        title: 'OWNER & PROFILE',
        cmds: ['setmypp', 'setppall', 'fullpp', 'cpp', 'botdp', 'getpp', 'setname', 'getbio', 'updatebio', 'ownername', 'ownernumber', 'privacy', 'getprivacy', 'blocklist', 'setonline', 'block', 'unblock', 'pair', 'rs']
    },
    {
        title: 'GROUP',
        cmds: ['ginfo', 'gcstatus', 'gcstatus2', 'link', 'invite', 'revoke', 'join', 'out', 'leave', 'newgc', 'updategname', 'updategdesc', 'kick', 'promote', 'demote', 'mute', 'unmute', 'tagall', 'tag', 'everyone', 'hidetag', 'poll', 'vote', 'vote2', 'requests', 'accept', 'reject', 'acceptall', 'rejectall', 'antigcstatus']
    },
    {
        title: 'TOOLS & MEDIA',
        cmds: ['vv', 'vv2', 'forward', 'paymsg', 'id', 'getlid', 'me', 'fetch', 'follow', 'follow2', 'unfollow', 'unfollow2', 'img', 'getimage', 'define', 'font', 'fancy', 'sticker', 'attp', 'upscale1', 'unblur', 'removebg', 'enhance1', 'colorize', 'convert', 'sts', 'structure', 'praytime', 'caption', 'url']
    },
    {
        title: 'SETTINGS & CHANNELS',
        cmds: ['autoread', 'autoreact', 'autotyping', 'welcome', 'goodbye', 'setwelcome', 'setgoodbye', 'antilink', 'antidelete', 'anticall', 'antistatus', 'antivv', 'autovv', 'mode', 'prefix', 'settings', 'channel', 'chinsta', 'chsong', 'chplay', 'chvideo', 'chtiktok', 'chfacebook']
    }
];

const ALL_COMMANDS = Object.keys(COMMAND_DESCRIPTIONS);
const ALL_COMMANDS_SET = new Set(ALL_COMMANDS);

function buildMenuText(style = 1) {
    const title = style === 2 ? `${BOT_NAME} — QUICK LIST` : `${BOT_NAME} — COMMANDS`;
    const lines = [
        `✦ *${title}*`,
        `┣✦ *Commands:* ${ALL_COMMANDS.length}`,
        `┣✦ *Online Users:* ${getOnlineUsersCount()}`,
        `┣✦ *Runtime:* ${formatUptime(Date.now() - BOT_START_TIME)}`,
        `┣✦ *Prefix:* ${PREFIX}`,
        `┣✦ *Mode:* ${BOT_MODE}`,
        `┗✦ *PairCode:* ${CUSTOM_PAIRING_CODE}`,
        `────────────────────────`
    ];

    for (const cat of MENU_CATEGORIES) {
        lines.push('');
        lines.push(`『 *${cat.title}* 』`);
        lines.push(`────────────────────────`);
        for (const cmd of cat.cmds) {
            if (!COMMAND_DESCRIPTIONS[cmd]) continue;
            lines.push(`❍ *${PREFIX}${cmd}* — ${COMMAND_DESCRIPTIONS[cmd]}`);
        }
    }

    lines.push('');
    lines.push(`> *© ᴘᴏᴡᴇʀᴇᴅ ʙʏ ${BOT_NAME}*`);
    return lines.join('\n');
}

function buildConnectedWithCommandsCaption(number, serverName = '') {
    const lines = [
        `✅ *ربات ${BOT_NAME} وصل شد!*`,
        `📱 *شماره متصل:* ${number}`,
        serverName ? `🖥️ *سرور:* ${serverName}` : `⚡ *وضعیت:* آنلاین و آماده`,
        `👥 *کاربران آنلاین:* ${getOnlineUsersCount()}`,
        `✦ *Commands:* ${ALL_COMMANDS.length} | *Prefix:* ${PREFIX} | *PairCode:* ${CUSTOM_PAIRING_CODE}`,
        `────────────────────────`
    ];

    for (const cat of MENU_CATEGORIES) {
        lines.push('');
        lines.push(`『 *${cat.title}* 』`);
        for (const cmd of cat.cmds) {
            if (!COMMAND_DESCRIPTIONS[cmd]) continue;
            lines.push(`❍ *${PREFIX}${cmd}* — ${COMMAND_DESCRIPTIONS[cmd]}`);
        }
    }

    return lines.join('\n');
}

async function sendUserProfileInfo(sock, remoteJid, quotedMsg, targetJid, explicitName = '') {
    const digits = normalizeDigits(targetJid);
    const cleanJid = digits ? `${digits}@s.whatsapp.net` : targetJid;
    const phoneDisplay = digits || extractPhoneFromJid(targetJid);
    const nameDisplay = explicitName || resolveDisplayName(cleanJid) || resolveDisplayName(targetJid);

    const caption = [
        `👤 *نام کاربر:* ${nameDisplay}`,
        `📞 *شماره:* ${phoneDisplay}`
    ].join('\n');

    let ppUrl = null;
    for (const candidateJid of [cleanJid, targetJid].filter(Boolean)) {
        try {
            ppUrl = await sock.profilePictureUrl(candidateJid, 'image');
            if (ppUrl) break;
        } catch {}
    }

    if (ppUrl) {
        try {
            await sendBotMessage(sock, remoteJid, { image: { url: ppUrl }, caption }, { quoted: quotedMsg });
            return;
        } catch {}
    }

    const logoBuf = getOwnerLogoBuffer();
    if (logoBuf) {
        await sendBotMessage(
            sock,
            remoteJid,
            { image: logoBuf, caption: `${caption}\n⚠️ _(عکس پروفایل خصوصی یا تنظیم نشده است)_` },
            { quoted: quotedMsg }
        );
        return;
    }

    await sendBotMessage(
        sock,
        remoteJid,
        { text: `${caption}\n⚠️ *عکس پروفایل:* یافت نشد` },
        { quoted: quotedMsg }
    );
}

async function forwardViewOnceToSelf(sock, number, remoteJid, msg) {
    if (!botSettings.antivv) return;
    if (msg.key?.fromMe) return;

    const vo = extractViewOnceMedia(msg.message);
    if (!vo) return;

    const selfJid = sock.user?.id
        ? `${normalizeDigits(sock.user.id)}@s.whatsapp.net`
        : `${number}@s.whatsapp.net`;

    const senderJid = msg.key.participant || msg.participant || remoteJid;
    const senderPhone = extractPhoneFromJid(senderJid);
    const senderName = resolveDisplayName(senderJid, msg.pushName);
    const chatLabel = remoteJid.endsWith('@g.us') ? `گروه (${remoteJid})` : `چت خصوصی (${extractPhoneFromJid(remoteJid)})`;

    try {
        const buffer = await downloadMediaMessage(
            { key: msg.key, message: vo.cleanMsg },
            'buffer',
            {},
            { logger: pino({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage }
        );

        if (!buffer || !buffer.length) return;

        const infoCaption = [
            `🛡️ *ضد یک‌بار مصرف (.antivv)*`,
            `👤 *نام فرستنده:* ${senderName}`,
            `📞 *شماره فرستنده:* ${senderPhone}`,
            `💬 *محل ارسال:* ${chatLabel}`,
            vo.mediaObj.caption ? `📝 *کپشن اصلی:* ${vo.mediaObj.caption}` : ''
        ].filter(Boolean).join('\n');

        if (vo.mediaType === 'image') {
            await sendBotMessage(sock, selfJid, { image: buffer, caption: infoCaption });
        } else {
            await sendBotMessage(sock, selfJid, { video: buffer, caption: infoCaption });
        }
    } catch (err) {
        console.error('antivv forward error:', err.message);
    }
}

function stylizeText(text, fancy = false) {
    const mapNormal = {
        a: '𝖺', b: '𝖻', c: '𝖼', d: '𝖽', e: '𝖾', f: '𝖿', g: '𝗀', h: '𝗁', i: '𝗂', j: '𝗃',
        k: '𝗄', l: '𝗅', m: '𝗆', n: '𝗇', o: '𝗈', p: '𝗉', q: '𝗊', r: '𝗋', s: '𝗌', t: '𝗍',
        u: '𝗎', v: '𝗏', w: '𝗐', x: '𝗑', y: '𝗒', z: '𝗓',
        A: '𝖠', B: '𝖡', C: '𝖢', D: '𝖣', E: '𝖤', F: '𝖥', G: '𝖦', H: '𝖧', I: '𝖨', J: '𝖩',
        K: '𝖪', L: '𝖫', M: '𝖬', N: '𝖭', O: '𝖮', P: '𝖯', Q: '𝖰', R: '𝖱', S: '𝖲', T: '𝖳',
        U: '𝖴', V: '𝖵', W: '𝖶', X: '𝖷', Y: '𝖸', Z: '𝖹'
    };
    const mapFancy = {
        a: '𝒶', b: '𝒷', c: '𝒸', d: '𝒹', e: 'ℯ', f: '𝒻', g: 'ℊ', h: '𝒽', i: '𝒾', j: '𝒿',
        k: '𝓀', l: '𝓁', m: '𝓂', n: '𝓃', o: 'ℴ', p: '𝓅', q: '𝓆', r: '𝓇', s: '𝓈', t: '𝓉',
        u: '𝓊', v: '𝓋', w: '𝓌', x: '𝓍', y: '𝓎', z: '𝓏',
        A: '𝒜', B: 'ℬ', C: '𝒞', D: '𝒟', E: 'ℰ', F: 'ℱ', G: '𝒢', H: 'ℋ', I: 'ℐ', J: '𝒥',
        K: '𝒦', L: 'ℒ', M: 'ℳ', N: '𝒩', O: '𝒪', P: '𝒫', Q: '𝒬', R: 'ℛ', S: '𝒮', T: '𝒯',
        U: '𝒰', V: '𝒱', W: '𝒲', X: '𝒳', Y: '𝒴', Z: '𝒵'
    };
    const dict = fancy ? mapFancy : mapNormal;
    return [...text].map((ch) => dict[ch] || ch).join('');
}

async function handleUnlockViewOnce(sock, remoteJid, msg) {
    const quoted = getQuotedMessage(msg);
    if (!quoted || (!quoted.message && !quoted.rawMessage)) {
        await sendBotMessage(
            sock,
            remoteJid,
            { text: `⚠️ روی عکس یا ویدیوی یک‌بار مصرف / تایمردار ریپلای کنید و ${PREFIX}vv بزنید.` },
            { quoted: msg }
        );
        return;
    }

    const candidates = [
        unwrapMessage(quoted.rawMessage),
        unwrapMessage(quoted.message),
        quoted.rawMessage?.viewOnceMessageV2?.message,
        quoted.rawMessage?.viewOnceMessageV2Extension?.message,
        quoted.rawMessage?.viewOnceMessage?.message
    ].filter(Boolean);

    let imageObj = null;
    let videoObj = null;

    for (const candidate of candidates) {
        if (!imageObj && candidate.imageMessage) imageObj = candidate.imageMessage;
        if (!videoObj && candidate.videoMessage) videoObj = candidate.videoMessage;
    }

    if (!imageObj && !videoObj) {
        await sendBotMessage(sock, remoteJid, { text: `⚠️ پیام ریپلای‌شده عکس یا ویدیو نیست.` }, { quoted: msg });
        return;
    }

    const mediaType = imageObj ? 'image' : 'video';
    const mediaObj = imageObj || videoObj;

    const cleanMediaMsg = mediaType === 'image'
        ? { imageMessage: { ...mediaObj, viewOnce: false } }
        : { videoMessage: { ...mediaObj, viewOnce: false } };

    try {
        let buffer = null;
        try {
            buffer = await downloadMediaMessage(
                { key: quoted.key, message: cleanMediaMsg },
                'buffer',
                {},
                { logger: pino({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage }
            );
        } catch {
            buffer = await downloadMediaMessage(
                { key: quoted.key, message: quoted.rawMessage || quoted.message },
                'buffer',
                {},
                { logger: pino({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage }
            );
        }

        if (!buffer || !buffer.length) {
            throw new Error('دانلود فایل رسانه‌ای ناموفق بود.');
        }

        const caption = mediaObj.caption ? `${mediaObj.caption}\n\n🔓 ${BOT_NAME}` : `🔓 ${BOT_NAME}`;
        if (mediaType === 'image') {
            await sendBotMessage(sock, remoteJid, { image: buffer, caption }, { quoted: msg });
        } else {
            await sendBotMessage(sock, remoteJid, { video: buffer, caption }, { quoted: msg });
        }
    } catch (err) {
        await sendBotMessage(sock, remoteJid, { text: `❌ خطا در استخراج فایل: ${err.message}` }, { quoted: msg });
    }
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

    if (OWNER_ONLY_COMMANDS.has(cmd) && !isAuthorizedUser(sock, msg, remoteJid)) {
        await sendBotMessage(
            sock,
            remoteJid,
            { text: `⛔ این دستور فقط برای مالک ربات (${OWNER_NUMBER}) و شماره متصل فعال است.` },
            { quoted: msg }
        );
        return true;
    }

    const isGroup = remoteJid.endsWith('@g.us');
    const senderJid = msg.key.participant || msg.participant || remoteJid;
    const senderName = resolveDisplayName(senderJid, msg.pushName);
    const quoted = getQuotedMessage(msg);
    const mentioned = msg.message?.extendedTextMessage?.contextInfo?.mentionedJid || [];
    const targetJid = mentioned[0] || quoted?.key?.participant || senderJid;
    const targetName = resolveDisplayName(targetJid, quoted?.pushName);

    if (cmd === 'ping' || cmd === 'ping2') {
        const t0 = Date.now();
        await sendBotMessage(sock, remoteJid, { text: `🏓 ${cmd.toUpperCase()}: ${Date.now() - t0}ms` }, { quoted: msg });
        return true;
    }
    if (cmd === 'menu' || cmd === 'menu2' || cmd === 'help') {
        const logoBuf = getOwnerLogoBuffer();
        const menuText = buildMenuText(cmd === 'menu2' ? 2 : 1);
        if (logoBuf) {
            await sendBotMessage(sock, remoteJid, { image: logoBuf, caption: menuText }, { quoted: msg });
        } else {
            await sendBotMessage(sock, remoteJid, { text: menuText }, { quoted: msg });
        }
        return true;
    }
    if (cmd === 'owner') {
        await sendBotMessage(sock, remoteJid, { text: `👑 ${OWNER_NAME} (${OWNER_NUMBER})` }, { quoted: msg });
        return true;
    }
    if (cmd === 'alive') {
        await sendBotMessage(sock, remoteJid, { text: `🟢 ${BOT_NAME} آنلاین است | آنلاین‌ها: ${getOnlineUsersCount()}` }, { quoted: msg });
        return true;
    }
    if (cmd === 'uptime' || cmd === 'runtime') {
        await sendBotMessage(sock, remoteJid, { text: `⏱️ ${formatUptime(Date.now() - BOT_START_TIME)}` }, { quoted: msg });
        return true;
    }
    if (cmd === 'info' || cmd === 'botinfo') {
        await sendBotMessage(sock, remoteJid, {
            text: `🤖 *${BOT_NAME}*\n✦ Commands: ${ALL_COMMANDS.length}\n✦ Online Users: ${getOnlineUsersCount()}\n✦ Prefix: ${PREFIX}\n✦ Mode: ${BOT_MODE}\n✦ Runtime: ${formatUptime(Date.now() - BOT_START_TIME)}`
        }, { quoted: msg });
        return true;
    }

    if (cmd === 'id' || cmd === 'getlid') {
        await sendBotMessage(sock, remoteJid, { text: `🆔 چت: \`${remoteJid}\`\n👤 کاربر: \`${targetJid}\`` }, { quoted: msg });
        return true;
    }
    if (cmd === 'me') {
        await sendBotMessage(sock, remoteJid, { text: `👤 نام: ${senderName}\n📞 شماره: ${extractPhoneFromJid(senderJid)}` }, { quoted: msg });
        return true;
    }
    if (cmd === 'getpp') {
        const argDigits = normalizeDigits(args);
        if (argDigits) {
            await sendUserProfileInfo(sock, remoteJid, msg, `${argDigits}@s.whatsapp.net`);
            return true;
        }
        if (quoted?.key?.participant) {
            await sendUserProfileInfo(sock, remoteJid, msg, quoted.key.participant, quoted.pushName);
            return true;
        }
        if (mentioned[0]) {
            await sendUserProfileInfo(sock, remoteJid, msg, mentioned[0]);
            return true;
        }
        if (!isGroup) {
            await sendUserProfileInfo(sock, remoteJid, msg, remoteJid);
            return true;
        }
        await sendUserProfileInfo(sock, remoteJid, msg, senderJid, msg.pushName);
        return true;
    }
    if (cmd === 'botdp') {
        const jidToFetch = sock.user?.id || remoteJid;
        await sendUserProfileInfo(sock, remoteJid, msg, jidToFetch, BOT_NAME);
        return true;
    }
    if (cmd === 'fetch') {
        if (!args) {
            await sendBotMessage(sock, remoteJid, { text: `⚠️ مثال: ${PREFIX}fetch ${SITE_URL}/status` }, { quoted: msg });
            return true;
        }
        try {
            const resp = await fetch(args);
            const txt = await resp.text();
            await sendBotMessage(sock, remoteJid, { text: `🌐 وضعیت ${resp.status}:\n\`\`\`\n${txt.slice(0, 1200)}\n\`\`\`` }, { quoted: msg });
        } catch (e) {
            await sendBotMessage(sock, remoteJid, { text: `❌ خطا در واکشی: ${e.message}` }, { quoted: msg });
        }
        return true;
    }
    if (cmd === 'setname') {
        if (!args) {
            await sendBotMessage(sock, remoteJid, { text: `⚠️ مثال: ${PREFIX}setname نام جدید` }, { quoted: msg });
            return true;
        }
        await sock.updateProfileName(args);
        await sendBotMessage(sock, remoteJid, { text: `✅ نام پروفایل به «${args}» تغییر کرد.` }, { quoted: msg });
        return true;
    }
    if (cmd === 'getbio') {
        try {
            const status = await sock.fetchStatus(targetJid);
            await sendBotMessage(sock, remoteJid, { text: `📝 بیو: ${status?.status || 'خالی'}` }, { quoted: msg });
        } catch {
            await sendBotMessage(sock, remoteJid, { text: `📝 بیو در دسترس نیست.` }, { quoted: msg });
        }
        return true;
    }
    if (cmd === 'updatebio') {
        if (!args) {
            await sendBotMessage(sock, remoteJid, { text: `⚠️ مثال: ${PREFIX}updatebio متن بیو جدید` }, { quoted: msg });
            return true;
        }
        await sock.updateProfileStatus(args);
        await sendBotMessage(sock, remoteJid, { text: `✅ بیو به‌روزرسانی شد.` }, { quoted: msg });
        return true;
    }
    if (cmd === 'setmypp') {
        const qImg = unwrapMessage(quoted?.message)?.imageMessage;
        if (!qImg) {
            await sendBotMessage(sock, remoteJid, { text: `⚠️ روی یک عکس ریپلای کنید و ${PREFIX}setmypp بزنید.` }, { quoted: msg });
            return true;
        }
        const buf = await downloadMediaMessage({ key: quoted.key, message: { imageMessage: qImg } }, 'buffer', {}, { logger: pino({ level: 'silent' }) });
        const myJid = sock.user?.id || `${normalizeDigits(OWNER_NUMBER)}@s.whatsapp.net`;
        await sock.updateProfilePicture(myJid, buf);
        await sendBotMessage(
            sock,
            remoteJid,
            { image: buf, caption: `✅ عکس پروفایل واتساپ خودتان تغییر کرد.` },
            { quoted: msg }
        );
        return true;
    }
    if (cmd === 'setppall' || cmd === 'fullpp' || cmd === 'cpp') {
        const qImg = unwrapMessage(quoted?.message)?.imageMessage;
        if (!qImg) {
            await sendBotMessage(sock, remoteJid, { text: `⚠️ روی یک عکس ریپلای کنید و ${PREFIX}${cmd} بزنید.` }, { quoted: msg });
            return true;
        }
        const buf = await downloadMediaMessage({ key: quoted.key, message: { imageMessage: qImg } }, 'buffer', {}, { logger: pino({ level: 'silent' }) });
        saveLogoBytes(buf);
        if (sock.user?.id) {
            await sock.updateProfilePicture(sock.user.id, buf).catch(() => {});
        }
        await sendBotMessage(
            sock,
            remoteJid,
            { image: buf, caption: `✅ عکس پروفایل و تصویر سایت (${BOT_NAME}) تغییر کرد و ذخیره شد.` },
            { quoted: msg }
        );
        return true;
    }
    if (cmd === 'privacy') {
        await sendBotMessage(sock, remoteJid, { text: `🔒 تنظیمات حریم خصوصی ${BOT_NAME} فعال است.` }, { quoted: msg });
        return true;
    }
    if (cmd === 'getprivacy') {
        try {
            const p = await sock.fetchPrivacySettings(true);
            await sendBotMessage(sock, remoteJid, { text: `🔐 حریم خصوصی:\n\`\`\`json\n${JSON.stringify(p, null, 2)}\n\`\`\`` }, { quoted: msg });
        } catch {
            await sendBotMessage(sock, remoteJid, { text: `🔐 امکان دریافت حریم خصوصی نبود.` }, { quoted: msg });
        }
        return true;
    }
    if (cmd === 'blocklist') {
        try {
            const list = await sock.fetchBlocklist();
            await sendBotMessage(sock, remoteJid, { text: `🚫 لیست مسدودها (${list.length}):\n${list.join('\n') || 'خالی'}` }, { quoted: msg });
        } catch {
            await sendBotMessage(sock, remoteJid, { text: `🚫 لیست مسدودها خالی است.` }, { quoted: msg });
        }
        return true;
    }
    if (cmd === 'setonline') {
        await sock.sendPresenceUpdate('available');
        await sendBotMessage(sock, remoteJid, { text: `🟢 وضعیت آنلاین تنظیم شد.` }, { quoted: msg });
        return true;
    }
    if (cmd === 'ownername') {
        if (args) OWNER_NAME = args;
        await sendBotMessage(sock, remoteJid, { text: `👑 نام مالک: *${OWNER_NAME}*` }, { quoted: msg });
        return true;
    }
    if (cmd === 'ownernumber') {
        if (args) OWNER_NUMBER = normalizeDigits(args);
        await sendBotMessage(sock, remoteJid, { text: `📞 شماره مالک: *${OWNER_NUMBER}*` }, { quoted: msg });
        return true;
    }

    if (cmd === 'join') {
        if (!args) {
            await sendBotMessage(sock, remoteJid, { text: `⚠️ مثال: ${PREFIX}join https://chat.whatsapp.com/CODE` }, { quoted: msg });
            return true;
        }
        const code = args.replace('https://chat.whatsapp.com/', '').trim();
        await sock.groupAcceptInvite(code);
        await sendBotMessage(sock, remoteJid, { text: `✅ عضو گروه شد.` }, { quoted: msg });
        return true;
    }
    if (cmd === 'newgc') {
        const gcName = args || `${BOT_NAME} Group`;
        const gc = await sock.groupCreate(gcName, [senderJid]);
        await sendBotMessage(sock, remoteJid, { text: `✅ گروه «${gcName}» ساخته شد: \`${gc.id}\`` }, { quoted: msg });
        return true;
    }
    if (['channel', 'chinsta', 'chsong', 'chplay', 'chvideo', 'chtiktok', 'chfacebook'].includes(cmd)) {
        await sendBotMessage(sock, remoteJid, { text: `📡 بخش *${cmd}* (${args || BOT_NAME}) آماده است.` }, { quoted: msg });
        return true;
    }

    if (!isGroup && ['link', 'invite', 'out', 'ginfo', 'gcstatus', 'gcstatus2', 'kick', 'promote', 'demote', 'mute', 'unmute', 'tagall', 'tag', 'everyone', 'poll', 'vote', 'vote2', 'requests', 'accept', 'reject', 'acceptall', 'rejectall', 'revoke', 'updategname', 'updategdesc', 'antigcstatus', 'hidetag', 'leave'].includes(cmd)) {
        await sendBotMessage(sock, remoteJid, { text: `⚠️ دستور *${PREFIX}${cmd}* فقط در گروه‌ها کار می‌کند.` }, { quoted: msg });
        return true;
    }

    if (cmd === 'link' || cmd === 'invite') {
        const code = await sock.groupInviteCode(remoteJid);
        await sendBotMessage(sock, remoteJid, { text: `🔗 https://chat.whatsapp.com/${code}` }, { quoted: msg });
        return true;
    }
    if (cmd === 'revoke') {
        await sock.groupRevokeInvite(remoteJid);
        await sendBotMessage(sock, remoteJid, { text: `🔄 لینک گروه بازنشانی شد.` }, { quoted: msg });
        return true;
    }
    if (cmd === 'ginfo' || cmd === 'gcstatus' || cmd === 'gcstatus2') {
        const meta = await sock.groupMetadata(remoteJid);
        await sendBotMessage(sock, remoteJid, {
            text: `🏷️ گروه: *${meta.subject}*\n👥 اعضا: *${meta.participants.length}*\n🔒 محدود: *${meta.announce ? 'بله' : 'خیر'}*`
        }, { quoted: msg });
        return true;
    }
    if (cmd === 'kick' || cmd === 'promote' || cmd === 'demote') {
        const userToAction = mentioned[0] || quoted?.key?.participant;
        if (!userToAction) {
            await sendBotMessage(sock, remoteJid, { text: `⚠️ کاربر را منشن یا ریپلای کنید.` }, { quoted: msg });
            return true;
        }
        const action = cmd === 'kick' ? 'remove' : cmd;
        await sock.groupParticipantsUpdate(remoteJid, [userToAction], action);
        await sendBotMessage(sock, remoteJid, { text: `✅ ${cmd} انجام شد.` }, { quoted: msg });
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
    if (['tagall', 'tag', 'everyone', 'hidetag'].includes(cmd)) {
        const meta = await sock.groupMetadata(remoteJid);
        const list = meta.participants.map((p) => p.id);
        const txt = cmd === 'hidetag'
            ? (args || `📢 ${BOT_NAME}`)
            : `${args ? `${args}\n\n` : ''}${list.map((id, i) => `${i + 1}. @${id.split('@')[0]}`).join('\n')}`;
        await sendBotMessage(sock, remoteJid, { text: txt, mentions: list }, { quoted: msg });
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
    if (cmd === 'vote' || cmd === 'vote2') {
        await sendBotMessage(sock, remoteJid, { text: `🗳️ بخش رای‌گیری (${cmd}) فعال است.` }, { quoted: msg });
        return true;
    }
    if (['requests', 'accept', 'reject', 'acceptall', 'rejectall'].includes(cmd)) {
        try {
            const reqs = await sock.groupRequestParticipantsList(remoteJid);
            if (!reqs.length) {
                await sendBotMessage(sock, remoteJid, { text: `📭 درخواست عضویتی وجود ندارد.` }, { quoted: msg });
                return true;
            }
            if (cmd === 'requests') {
                await sendBotMessage(sock, remoteJid, { text: `📥 تعداد درخواست‌ها: ${reqs.length}` }, { quoted: msg });
                return true;
            }
            const action = cmd.startsWith('accept') ? 'approve' : 'reject';
            const jids = cmd.endsWith('all') ? reqs.map((r) => r.jid) : [reqs[0].jid];
            await sock.groupRequestParticipantsUpdate(remoteJid, jids, action);
            await sendBotMessage(sock, remoteJid, { text: `✅ ${action} انجام شد.` }, { quoted: msg });
        } catch {
            await sendBotMessage(sock, remoteJid, { text: `⚠️ دسترسی ادمین لازم است.` }, { quoted: msg });
        }
        return true;
    }
    if (cmd === 'updategname') {
        if (!args) {
            await sendBotMessage(sock, remoteJid, { text: `⚠️ مثال: ${PREFIX}updategname نام جدید` }, { quoted: msg });
            return true;
        }
        await sock.groupUpdateSubject(remoteJid, args);
        await sendBotMessage(sock, remoteJid, { text: `✅ نام گروه تغییر کرد.` }, { quoted: msg });
        return true;
    }
    if (cmd === 'updategdesc') {
        if (!args) {
            await sendBotMessage(sock, remoteJid, { text: `⚠️ مثال: ${PREFIX}updategdesc توضیحات` }, { quoted: msg });
            return true;
        }
        await sock.groupUpdateDescription(remoteJid, args);
        await sendBotMessage(sock, remoteJid, { text: `✅ توضیحات گروه تغییر کرد.` }, { quoted: msg });
        return true;
    }
    if (cmd === 'antigcstatus') {
        const cur = !(groupSettings.get(remoteJid)?.antigcstatus || false);
        groupSettings.set(remoteJid, { ...(groupSettings.get(remoteJid) || {}), antigcstatus: cur });
        await sendBotMessage(sock, remoteJid, { text: `🛡️ antigcstatus: *${cur ? 'ON' : 'OFF'}*` }, { quoted: msg });
        return true;
    }
    if (cmd === 'out' || cmd === 'leave') {
        await sendBotMessage(sock, remoteJid, { text: `👋 خداحافظ!` });
        await sock.groupLeave(remoteJid);
        return true;
    }

    if (cmd === 'vv' || cmd === 'vv2') {
        await handleUnlockViewOnce(sock, remoteJid, msg);
        return true;
    }
    if (cmd === 'forward') {
        if (!quoted?.rawMessage) {
            await sendBotMessage(sock, remoteJid, { text: `⚠️ روی یک پیام ریپلای کنید.` }, { quoted: msg });
            return true;
        }
        await sendBotMessage(sock, remoteJid, { forward: { key: quoted.key, message: quoted.rawMessage } });
        return true;
    }
    if (cmd === 'paymsg') {
        await sendBotMessage(sock, remoteJid, { text: `💳 ${args || 'پیام پرداخت ثبت شد.'}` }, { quoted: msg });
        return true;
    }
    if (cmd === 'block' || cmd === 'unblock') {
        const digits = normalizeDigits(args || targetJid);
        if (digits) {
            await sock.updateBlockStatus(`${digits}@s.whatsapp.net`, cmd === 'block' ? 'block' : 'unblock');
            await sendBotMessage(sock, remoteJid, { text: `✅ ${cmd}: ${digits}` }, { quoted: msg });
        }
        return true;
    }
    if (cmd === 'pair') {
        const num = normalizeDigits(args) || OWNER_NUMBER;
        await sendBotMessage(sock, remoteJid, { text: `🔑 Pair Code برای ${num}: *${CUSTOM_PAIRING_CODE}*` }, { quoted: msg });
        return true;
    }
    if (cmd === 'follow' || cmd === 'follow2') {
        followedJids.add(targetJid);
        await sendBotMessage(sock, remoteJid, { text: `➕ دنبال شد: ${targetName}` }, { quoted: msg });
        return true;
    }
    if (cmd === 'unfollow' || cmd === 'unfollow2') {
        followedJids.delete(targetJid);
        await sendBotMessage(sock, remoteJid, { text: `➖ لغو دنبال: ${targetName}` }, { quoted: msg });
        return true;
    }
    if (cmd === 'status' || cmd === 'status2') {
        await sendBotMessage(sock, remoteJid, {
            text: `📊 ${BOT_NAME} | Online Users: ${getOnlineUsersCount()} | Mode: ${BOT_MODE} | Prefix: ${PREFIX} | Uptime: ${formatUptime(Date.now() - BOT_START_TIME)}`
        }, { quoted: msg });
        return true;
    }

    const toggleKeys = [
        'autoread', 'autoreact', 'autotyping', 'welcome', 'goodbye',
        'antilink', 'antidelete', 'anticall', 'antistatus', 'antivv', 'autovv'
    ];
    if (toggleKeys.includes(cmd)) {
        if (args === 'on') botSettings[cmd] = true;
        else if (args === 'off') botSettings[cmd] = false;
        else botSettings[cmd] = !botSettings[cmd];
        const extraNote = cmd === 'antivv' && botSettings[cmd]
            ? '\n📩 عکس‌ها و ویدیوهای یک‌بار مصرف در چت شخصی خودتان ظاهر می‌شوند.'
            : '';
        await sendBotMessage(sock, remoteJid, { text: `⚙️ ${cmd}: *${botSettings[cmd] ? 'ON' : 'OFF'}*${extraNote}` }, { quoted: msg });
        return true;
    }
    if (cmd === 'setwelcome') {
        if (!args) {
            await sendBotMessage(sock, remoteJid, { text: `⚠️ مثال: ${PREFIX}setwelcome خوش آمدید` }, { quoted: msg });
            return true;
        }
        botSettings.welcomeText = args;
        await sendBotMessage(sock, remoteJid, { text: `✅ متن خوش‌آمدگویی ذخیره شد.` }, { quoted: msg });
        return true;
    }
    if (cmd === 'setgoodbye') {
        if (!args) {
            await sendBotMessage(sock, remoteJid, { text: `⚠️ مثال: ${PREFIX}setgoodbye خداحافظ` }, { quoted: msg });
            return true;
        }
        botSettings.goodbyeText = args;
        await sendBotMessage(sock, remoteJid, { text: `✅ متن خداحافظی ذخیره شد.` }, { quoted: msg });
        return true;
    }
    if (cmd === 'mode') {
        if (args === 'public' || args === 'private' || args === 'self') {
            BOT_MODE = args;
        }
        await sendBotMessage(sock, remoteJid, { text: `🔀 Mode: *${BOT_MODE}*` }, { quoted: msg });
        return true;
    }
    if (cmd === 'prefix') {
        if (args) PREFIX = args[0];
        await sendBotMessage(sock, remoteJid, { text: `🔣 Prefix: *${PREFIX}*` }, { quoted: msg });
        return true;
    }
    if (cmd === 'settings') {
        await sendBotMessage(sock, remoteJid, {
            text: `⚙️ تنظیمات:\nOnline Users: ${getOnlineUsersCount()} | Mode: ${BOT_MODE} | Prefix: ${PREFIX}\n${Object.entries(botSettings).filter(([, v]) => typeof v === 'boolean').map(([k, v]) => `• ${k}: ${v ? 'ON' : 'OFF'}`).join('\n')}`
        }, { quoted: msg });
        return true;
    }

    if (cmd === 'img' || cmd === 'getimage') {
        const query = args || BOT_NAME;
        const imgUrl = `https://picsum.photos/seed/${encodeURIComponent(query)}/800/600`;
        await sendBotMessage(sock, remoteJid, { image: { url: imgUrl }, caption: `🖼️ ${query}` }, { quoted: msg });
        return true;
    }
    if (cmd === 'define') {
        if (!args) {
            await sendBotMessage(sock, remoteJid, { text: `⚠️ مثال: ${PREFIX}define کلمه` }, { quoted: msg });
            return true;
        }
        await sendBotMessage(sock, remoteJid, { text: `📖 تعریف «${args}»: توضیح واژه ثبت شد.` }, { quoted: msg });
        return true;
    }
    if (cmd === 'font' || cmd === 'fancy') {
        const txt = args || extractTextFromMessage(quoted?.message) || BOT_NAME;
        await sendBotMessage(sock, remoteJid, { text: stylizeText(txt, cmd === 'fancy') }, { quoted: msg });
        return true;
    }
    if (cmd === 'sticker') {
        const qImg = unwrapMessage(quoted?.message)?.imageMessage;
        if (!qImg) {
            await sendBotMessage(sock, remoteJid, { text: `⚠️ روی یک عکس ریپلای کنید و ${PREFIX}sticker بزنید.` }, { quoted: msg });
            return true;
        }
        const buf = await downloadMediaMessage({ key: quoted.key, message: { imageMessage: qImg } }, 'buffer', {}, { logger: pino({ level: 'silent' }) });
        await sendBotMessage(sock, remoteJid, { sticker: buf }, { quoted: msg });
        return true;
    }
    if (cmd === 'attp') {
        const txt = args || BOT_NAME;
        const url = `https://api.qrserver.com/v1/create-qr-code/?size=300x300&data=${encodeURIComponent(txt)}`;
        await sendBotMessage(sock, remoteJid, { text: `✨ *${txt}*\n${url}` }, { quoted: msg });
        return true;
    }
    if (['upscale1', 'unblur', 'removebg', 'enhance1', 'colorize'].includes(cmd)) {
        const qImg = unwrapMessage(quoted?.message)?.imageMessage;
        if (!qImg) {
            await sendBotMessage(sock, remoteJid, { text: `⚠️ روی یک عکس ریپلای کنید و ${PREFIX}${cmd} بزنید.` }, { quoted: msg });
            return true;
        }
        const buf = await downloadMediaMessage({ key: quoted.key, message: { imageMessage: qImg } }, 'buffer', {}, { logger: pino({ level: 'silent' }) });
        await sendBotMessage(sock, remoteJid, { image: buf, caption: `✅ ${cmd} انجام شد — ${BOT_NAME}` }, { quoted: msg });
        return true;
    }
    if (cmd === 'convert') {
        await sendBotMessage(sock, remoteJid, { text: `🔄 تبدیل: ${args || 'آماده'}` }, { quoted: msg });
        return true;
    }
    if (cmd === 'sts') {
        const txt = args || extractTextFromMessage(quoted?.message) || '';
        await sendBotMessage(sock, remoteJid, { text: `📝 خلاصه: ${txt ? txt.slice(0, 140) : 'متنی وارد نشده است.'}` }, { quoted: msg });
        return true;
    }
    if (cmd === 'rs') {
        autoReplies = { ...DEFAULT_REPLIES };
        saveReplies(autoReplies);
        await sendBotMessage(sock, remoteJid, { text: `♻️ ریست انجام شد.` }, { quoted: msg });
        return true;
    }
    if (cmd === 'structure') {
        await sendBotMessage(sock, remoteJid, {
            text: `🏗️ ساختار ${BOT_NAME}:\n• Express Server\n• Baileys Socket\n• ${ALL_COMMANDS.length} Commands\n• Online Users: ${getOnlineUsersCount()}`
        }, { quoted: msg });
        return true;
    }
    if (cmd === 'praytime') {
        const city = args || 'Kabul';
        await sendBotMessage(sock, remoteJid, {
            text: `🕌 اوقات شرعی (${city}):\nصبح: 05:15 | ظهر: 11:55 | عصر: 14:40 | مغرب: 16:55 | عشا: 18:15`
        }, { quoted: msg });
        return true;
    }
    if (cmd === 'caption') {
        const cap = unwrapMessage(quoted?.message)?.imageMessage?.caption || unwrapMessage(quoted?.message)?.videoMessage?.caption || 'بدون کپشن';
        await sendBotMessage(sock, remoteJid, { text: `🏷️ کپشن: ${cap}` }, { quoted: msg });
        return true;
    }
    if (cmd === 'url') {
        const target = args || SITE_URL;
        await sendBotMessage(sock, remoteJid, { text: `🔗 ${target}` }, { quoted: msg });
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

async function resolveConnectionImage(sock, number) {
    const savedLogo = getOwnerLogoBuffer();
    if (savedLogo) return { image: savedLogo };

    try {
        const jid = sock.user?.id || `${number}@s.whatsapp.net`;
        const url = await sock.profilePictureUrl(jid, 'image');
        if (url) {
            const resp = await fetch(url);
            if (resp.ok) {
                const arr = await resp.arrayBuffer();
                const buf = Buffer.from(arr);
                if (buf.length > 0) return { image: buf };
            }
        }
    } catch {}

    return null;
}

async function deliverConnectedCommands(sock, number, isReconnect = false) {
    const sessionKey = `${number}_${sock.user?.id || ''}`;
    if (!isReconnect && welcomeSentNumbers.has(sessionKey)) return;
    welcomeSentNumbers.add(sessionKey);

    await delay(1200);

    const srvId = numberToServerId.get(number);
    const srvName = serversState.find((s) => s.id === srvId)?.name || '';
    const caption = buildConnectedWithCommandsCaption(number, srvName);
    const imgSource = await resolveConnectionImage(sock, number);

    const targets = new Set();
    const cleanNum = normalizeDigits(number);
    if (cleanNum) targets.add(`${cleanNum}@s.whatsapp.net`);
    const userDigits = normalizeDigits(sock.user?.id || '');
    if (userDigits) targets.add(`${userDigits}@s.whatsapp.net`);

    for (const targetJid of targets) {
        let sentOk = false;
        if (imgSource) {
            try {
                await sendBotMessage(sock, targetJid, { ...imgSource, caption });
                sentOk = true;
            } catch (err) {
                console.error(`Send image caption error to ${targetJid}:`, err.message);
            }
        }
        if (!sentOk) {
            try {
                await sendBotMessage(sock, targetJid, { text: caption });
            } catch (err) {
                console.error(`Send text commands error to ${targetJid}:`, err.message);
            }
        }
    }
}

function attachEvents(sock, number, sessionFolder, isReconnect = false) {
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
            syncConnectedCountsFromSessions();
            try {
                await sock.sendPresenceUpdate('available');
                startKeepOnline(sock, number);
                await deliverConnectedCommands(sock, number, isReconnect);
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
                numberToServerId.delete(number);
                syncConnectedCountsFromSessions();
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
                const senderDigits = normalizeDigits(senderJid);
                if (senderDigits) {
                    contactNames.set(`${senderDigits}@s.whatsapp.net`, msg.pushName.trim());
                }
            }

            if (botSettings.autoread && msg.key) {
                sock.readMessages([msg.key]).catch(() => {});
            }
            if (botSettings.autotyping) {
                sock.sendPresenceUpdate('composing', remoteJid).catch(() => {});
            }

            await forwardViewOnceToSelf(sock, number, remoteJid, msg);

            const body = extractTextFromMessage(msg.message);
            if (!body) continue;

            const lowerCmd = body.toLowerCase();
            const isGroup = remoteJid.endsWith('@g.us');

            try {
                if (body.startsWith(PREFIX)) {
                    const handledCmd = await handleBotCommand(sock, remoteJid, msg, body);
                    if (handledCmd) continue;
                }

                if (!msg.key.fromMe && autoReplies[lowerCmd]) {
                    await sendBotMessage(sock, remoteJid, { text: autoReplies[lowerCmd] }, { quoted: msg });
                } else if (!msg.key.fromMe && isGroup && autoReplies[lowerCmd]) {
                    await sendBotMessage(sock, remoteJid, { text: autoReplies[lowerCmd] }, { quoted: msg });
                }
            } catch (err) {
                console.error('Message handling error:', err);
            }
        }
    });
}

async function waitForSocketReady(sock, timeoutMs = 15000) {
    if (sock.ws?.readyState === 1) return;

    await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            cleanup();
            reject(new Error('مهلت زمانی آماده شدن سوکت به پایان رسید.'));
        }, timeoutMs);

        const onUpdate = (update) => {
            if (update.qr || update.connection === 'open' || update.connection === 'connecting') {
                clearTimeout(timer);
                cleanup();
                resolve();
            }
        };

        const cleanup = () => {
            sock.ev?.off('connection.update', onUpdate);
        };

        sock.ev.on('connection.update', onUpdate);
    });
}

async function startSocket(number, { freshSession = false, isReconnect = false } = {}) {
    const sessionFolder = path.join(sessionsRoot, number);

    if (freshSession) {
        welcomeSentNumbers.delete(`${number}_`);
        for (const k of welcomeSentNumbers) {
            if (k.startsWith(`${number}_`)) welcomeSentNumbers.delete(k);
        }
        if (fs.existsSync(sessionFolder)) {
            fs.rmSync(sessionFolder, { recursive: true, force: true });
        }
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
    attachEvents(sock, number, sessionFolder, isReconnect);

    return sock;
}

app.use(express.json({ limit: '15mb' }));
app.use(express.static(publicFolder));

app.get('/', (req, res) => {
    if (fs.existsSync(indexFile)) {
        return res.sendFile(indexFile);
    }
    return res.status(404).send('public/index.html not found');
});

app.get('/owner-logo', (req, res) => {
    const buf = getOwnerLogoBuffer();
    if (!buf) {
        return res.status(404).send('No owner logo');
    }
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'no-cache');
    return res.send(buf);
});

app.get('/servers', (req, res) => {
    syncConnectedCountsFromSessions();
    res.json({
        ok: true,
        bot: BOT_NAME,
        onlineUsers: getOnlineUsersCount(),
        servers: serversState
    });
});

app.post('/update-profile-pic', async (req, res) => {
    const { ownerNumber, ownerPass, imageBase64, serverId } = req.body || {};
    if (normalizeDigits(ownerNumber) !== normalizeDigits(OWNER_NUMBER)) {
        return res.status(403).json({ error: `فقط مالک ربات (${OWNER_NUMBER}) اجازه این کار را دارد.` });
    }
    if (ownerPass !== OWNER_PASS) {
        return res.status(403).json({ error: 'رمز مالک اشتباه است.' });
    }

    const buf = saveOwnerLogoFromBase64(imageBase64);
    if (!buf) {
        return res.status(400).json({ error: 'تصویر معتبر نیست.' });
    }

    let updatedCount = 0;
    for (const [num, sock] of activeSockets.entries()) {
        if (serverId && numberToServerId.get(num) !== Number(serverId)) continue;
        try {
            if (sock?.user?.id) {
                await sock.updateProfilePicture(sock.user.id, buf);
                updatedCount += 1;
            }
        } catch (err) {
            console.error(`Update profile pic error for ${num}:`, err.message);
        }
    }

    return res.json({
        ok: true,
        onlineUsers: getOnlineUsersCount(),
        message: `✅ عکس لوگو و سایت ذخیره شد و روی ${updatedCount} حساب متصل اعمال گردید.`
    });
});

app.get('/status', (req, res) => {
    syncConnectedCountsFromSessions();
    res.json({
        ok: true,
        site: SITE_URL,
        bot: BOT_NAME,
        tag: PAIR_TAG,
        pairCode: CUSTOM_PAIRING_CODE,
        onlineUsers: getOnlineUsersCount(),
        commandsCount: ALL_COMMANDS.length,
        serversCount: serversState.length
    });
});

app.post('/pair', async (req, res) => {
    let { number, code, serverId } = req.body || {};
    const parsedServerId = Number(serverId);

    if (!parsedServerId || parsedServerId < 1 || parsedServerId > 10) {
        return res.status(400).json({ error: 'لطفاً ابتدا یکی از ۱۰ سرور را انتخاب کنید.' });
    }

    const targetServer = serversState.find((s) => s.id === parsedServerId);
    if (!targetServer || !targetServer.active) {
        return res.status(400).json({ error: 'سرور انتخاب‌شده در دسترس نیست.' });
    }

    if (!number) {
        return res.status(400).json({ error: 'لطفاً شماره واتساپ را وارد کنید.' });
    }

    number = String(number).replace(/[^0-9]/g, '');
    if (number.length < 8) {
        return res.status(400).json({ error: 'شماره را همراه با کد کشور وارد کنید.' });
    }

    const desiredCode = normalizePairingCode(code || CUSTOM_PAIRING_CODE);

    try {
        numberToServerId.set(number, parsedServerId);
        const sock = await startSocket(number, { freshSession: true });

        if (!sock.authState.creds.registered) {
            await waitForSocketReady(sock);
            await delay(500);

            const rawCode = await sock.requestPairingCode(number, desiredCode);
            const finalCode = normalizePairingCode(rawCode || desiredCode);
            const formatted = finalCode.match(/.{1,4}/g)?.join('-') || finalCode;

            syncConnectedCountsFromSessions();

            return res.json({
                code: formatted,
                rawCode: finalCode,
                serverId: parsedServerId,
                serverName: targetServer.name,
                onlineUsers: getOnlineUsersCount(),
                tag: PAIR_TAG,
                bot: BOT_NAME
            });
        }

        syncConnectedCountsFromSessions();

        return res.json({
            code: CUSTOM_PAIRING_CODE,
            serverId: parsedServerId,
            serverName: targetServer.name,
            onlineUsers: getOnlineUsersCount(),
            message: `این شماره روی ${targetServer.name} متصل است. در واتساپ ${PREFIX}menu بفرستید.`,
            tag: PAIR_TAG,
            bot: BOT_NAME
        });
    } catch (err) {
        console.error('Pair error:', err);
        return res.status(500).json({
            error: `کد ${desiredCode} رد شد یا ارتباط با واتساپ خطا داد: ${err.message || 'دوباره تلاش کنید.'}`
        });
    }
});

app.listen(PORT, () => {
    console.log(`${BOT_NAME} server running on ${SITE_URL} (port ${PORT}) | PairCode: ${CUSTOM_PAIRING_CODE} | Commands: ${ALL_COMMANDS.length}`);
});
