import { withPrismAuth } from "./prism-auth.js";

/**
 * Cloudflare Worker: Telegram 协议全兼容通知中转网关 (Notice Gateway)
 * 支持渠道: wxpusher (微信测试号模板消息) / clawbot (原WxPusher) / tg / discord / coral / coral2
 * 配置优先级: URL参数 / 请求头 > 独立环境变量 > CONFIG_JSON > DEFAULT_CONFIG
 */

const DEFAULT_CONFIG = {
    DEFAULT_CHANNELS: "wxpusher",
    FALLBACK_CHANNELS: "tg",
    APPEND_FALLBACK_NOTICE: true,

    // 微信测试号 (wxpusher)
    WX_APPID: "wx3996104e71d615dd",
    WX_SECRET: "334280ad7e733a6f6a9dbcfada0f33d9",
    WX_USERID: "obUh_240je1ag1rtXULHIJixGAKg", // 支持多个 OpenID，英文逗号或 | 分隔
    WX_TEMPLATE_ID: "yFqIfFDJGh4WtS5z18bEkb5UA-9-V51wPU5Lkr4nwl0",

    // PushPlus ClawBot 通知 (原 WxPusher 服务，保留原变量名自适应旧配置)
    WXPUSHER_APP_TOKEN: "",
    WXPUSHER_UIDS: "",
    WXPUSHER_TOPIC_IDS: "",

    // Coral / Coral 2 (支持直连、多节点逗号分隔、或 RegCenter 地址)
    CORAL_WEBHOOK_URL: "",
    CORAL_API_KEY: "",
    CORAL_DEFAULT_TITLE: "通知提醒",
    CORAL_IMMEDIATE: false,
    CORAL2_WEBHOOK_URL: "",
    CORAL2_API_KEY: "",
    CORAL2_DEFAULT_TITLE: "通知提醒",
    CORAL2_IMMEDIATE: false,

    // Telegram & 接口鉴权
    TG_BOT_TOKEN: "",
    TG_CHAT_ID: "",
    TG_API_HOST: "api.telegram.org",

    // Discord
    DISCORD_WEBHOOK_URL: "",
};

const CHANNEL_ALIASES = {
    tg: "tg", telegram: "tg",
    discord: "discord",
    wxpusher: "wxpusher", wxpush: "wxpusher",
    clawbot: "clawbot",
    coral: "coral", coralapi: "coral",
    coral2: "coral2", coral2api: "coral2",
};

const prismAuthHandler = withPrismAuth(handleBusiness, {
    isPublic(url, request) {
        if (url.pathname === "/auth/callback" || url.pathname === "/__logout") return false;
        if (request.method === "OPTIONS" || url.pathname === "/favicon.ico") return true;
        const p = url.pathname.toLowerCase();
        return request.method === "POST" || p.endsWith("/sendmessage") || p.endsWith("/sendphoto") || p.includes("/bot");
    },
});

export default {
    async fetch(request, env, ctx) {
        resolveConfig(env);
        return prismAuthHandler(request, env, ctx);
    },
};

async function handleBusiness(request, env, ctx, user) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return handleCors();

    try {
        if (request.method === "GET" && (url.pathname === "/" || url.pathname === "")) {
            return renderDashboard(request, env, user);
        }
        const p = url.pathname.toLowerCase();
        if (request.method === "POST" || p.endsWith("/sendmessage") || p.endsWith("/sendphoto") || p.includes("/bot")) {
            return await handleSendMessage(request, env, url, ctx);
        }
        return jsonResponse({ ok: false, error_code: 404, description: "Not Found" }, 404);
    } catch (err) {
        return jsonResponse({ ok: false, error_code: 500, description: `Gateway Internal Error: ${err.message || String(err)}` }, 500);
    }
}

async function handleSendMessage(request, env, url, ctx) {
    const cfg = resolveConfig(env);
    const payload = await parseRequestBody(request);
    const q = url.searchParams;

    // 1. 提取 Token
    const pathMatch = url.pathname.match(/\/bot([^/]+)/i);
    let pathToken = pathMatch ? safeDecode(pathMatch[1]) : null;
    const authHeader = request.headers.get("authorization") || "";
    let clientToken = pathToken
        || (authHeader.toLowerCase().startsWith("bearer ") ? authHeader.slice(7).trim() : "")
        || request.headers.get("token")
        || request.headers.get("x-token")
        || request.headers.get("x-bot-token")
        || q.get("token")
        || q.get("bot_token")
        || payload.token
        || payload.bot_token
        || "";
    clientToken = safeDecode(String(clientToken)).trim();

    // 2. 提取核心字段
    const rawText = payload.caption || payload.text || payload.message || payload.content || q.get("caption") || q.get("text") || "";
    const text = decodeHtmlEntities(rawText);
    const parseMode = payload.parse_mode || q.get("parse_mode") || "Markdown";
    const photo = payload.photo || payload.image || payload.image_url || payload.file || q.get("photo") || q.get("image") || null;

    let incomingChatId = payload.chat_id !== undefined && payload.chat_id !== null ? String(payload.chat_id).trim() : "";
    if (!incomingChatId) incomingChatId = (q.get("chat_id") || request.headers.get("x-chat-id") || "").trim();
    incomingChatId = safeDecode(incomingChatId).trim();

    // 3. 简单比对鉴权
    if (cfg.TG_BOT_TOKEN && clientToken !== String(cfg.TG_BOT_TOKEN).trim()) {
        return jsonResponse({ ok: false, error_code: 401, description: "Unauthorized: Invalid or missing bot token" }, 401);
    }
    if (cfg.TG_CHAT_ID && incomingChatId !== String(cfg.TG_CHAT_ID).trim()) {
        return jsonResponse({ ok: false, error_code: 401, description: "Unauthorized: Invalid or missing chat_id" }, 401);
    }
    if (!text && !photo) {
        return jsonResponse({ ok: false, error_code: 400, description: "Bad Request: message text and photo are both empty" }, 400);
    }

    // 4. 路由解析
    let primaryStr = q.get("channel") || q.get("channels") || request.headers.get("x-channel") || request.headers.get("x-channels") || "";
    let fallbackStr = q.get("fallback") || q.get("fallback_channel") || request.headers.get("x-fallback") || request.headers.get("x-fallback-channel") || "";

    if (incomingChatId.startsWith("channel:")) {
        for (const part of incomingChatId.split("|")) {
            if (part.startsWith("channel:")) primaryStr = part.slice(8).trim();
            else if (part.startsWith("fallback:")) fallbackStr = part.slice(9).trim();
        }
    } else if (CHANNEL_ALIASES[incomingChatId.toLowerCase()]) {
        primaryStr = incomingChatId.toLowerCase();
    }

    const primaryChannels = parseChannelList(primaryStr || cfg.DEFAULT_CHANNELS);
    const fallbackChannels = parseChannelList(fallbackStr || cfg.FALLBACK_CHANNELS);

    const msgContext = {
        title: payload.title || "",
        text,
        photo,
        parseMode,
        chatId: incomingChatId,
        pathToken,
        rawPayload: payload,
        cfg,
        requestUrl: url,
        immediate: payload.immediate,
        env,
        ctx,
    };

    // 5. 发送与降级
    const primaryResults = await dispatchToChannels(primaryChannels, msgContext, false);
    const isPrimaryAllFailed = primaryResults.length > 0 && primaryResults.every(r => !r.success);

    let fallbackResults = [];
    let fallbackTriggered = false;
    if (isPrimaryAllFailed && fallbackChannels.length > 0) {
        fallbackTriggered = true;
        const errorsSummary = primaryResults.map(r => `[${r.channel}] ${r.error}`).join("; ");
        const fallbackCtx = cfg.APPEND_FALLBACK_NOTICE
            ? { ...msgContext, text: `⚠️【通知网关降级告警】\n主渠道 [${primaryChannels.join(", ")}] 发送失败：${errorsSummary}\n\n---\n以下为原消息内容：\n${text}` }
            : msgContext;
        fallbackResults = await dispatchToChannels(fallbackChannels, fallbackCtx, true);
    }

    const anySuccess = primaryResults.some(r => r.success) || fallbackResults.some(r => r.success);
    if (anySuccess) {
        const nowSec = Math.floor(Date.now() / 1000);
        return jsonResponse({
            ok: true,
            result: {
                message_id: nowSec,
                date: nowSec,
                chat: {
                    id: incomingChatId !== "" && !isNaN(Number(incomingChatId)) ? Number(incomingChatId) : (incomingChatId || 0),
                    type: "private",
                },
                text,
                caption: text,
                gateway_report: {
                    primary_channels: primaryChannels,
                    primary_results: primaryResults,
                    fallback_triggered: fallbackTriggered,
                    fallback_channels: fallbackChannels,
                    fallback_results: fallbackResults,
                },
            },
        });
    }

    const allErrors = [...primaryResults, ...fallbackResults]
        .map(r => `[${r.channel}${r.isFallback ? " (fallback)" : ""}]: ${r.error}`)
        .join(" | ");
    return jsonResponse({
        ok: false,
        error_code: 502,
        description: `All dispatch channels failed: ${allErrors}`,
        gateway_report: { primary_results: primaryResults, fallback_results: fallbackResults },
    }, 502);
}

async function dispatchToChannels(channels, context, isFallback) {
    const list = channels.map(c => c.trim().toLowerCase()).filter(Boolean);
    if (list.length === 0) return [];
    const run = async (ch) => {
        const res = { channel: ch, isFallback, success: false, error: null, data: null };
        try {
            switch (CHANNEL_ALIASES[ch]) {
                case "tg": res.data = await sendTelegram(context); break;
                case "discord": res.data = await sendDiscord(context); break;
                case "wxpusher": res.data = await sendWxPusher(context); break;
                case "clawbot": res.data = await sendClawBot(context); break;
                case "coral": res.data = await sendCoral(context, 1); break;
                case "coral2": res.data = await sendCoral(context, 2); break;
                default: throw new Error(`Unsupported channel: '${ch}'`);
            }
            res.success = true;
        } catch (err) {
            res.error = err.message || String(err);
        }
        return res;
    };
    return list.length === 1 ? [await run(list[0])] : await Promise.all(list.map(run));
}

// ==============================================================================
// 渠道适配器 (Adapters)
// ==============================================================================

async function parseSafeJson(response, serviceName) {
    const rawText = await response.text();
    try {
        return JSON.parse(rawText);
    } catch {
        const hintMap = { 522: "Cloudflare 522 源站超时", 502: "Bad Gateway", 504: "Gateway Timeout" };
        const hint = hintMap[response.status] ? `HTTP ${response.status} (${hintMap[response.status]})` : `HTTP ${response.status}`;
        const snippet = rawText.trim().replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 120);
        throw new Error(`${serviceName} 响应异常 [${hint}]: ${snippet || "非 JSON 响应"}`);
    }
}

/**
 * 1. 微信测试号适配器 (渠道名: wxpusher / wxpush)
 * 模板格式: {{title.DATA}} {{content.DATA}} {{time.DATA}}
 * AccessToken 缓存: 内存 Map + KV (若绑定) + Cloudflare Cache API (caches.default)
 */
const wxTokenMemCache = new Map();

function getWxKvBinding(env) {
    return env && (env.WX_KV || env.KV || env.NOTICE_KV) || null;
}

async function getCachedWxToken(appId, env) {
    const now = Date.now();
    const mem = wxTokenMemCache.get(appId);
    if (mem && mem.expiresAt > now) return mem.token;

    // L2: KV 缓存 (跨节点全局共享)
    const kv = getWxKvBinding(env);
    if (kv && typeof kv.get === "function") {
        try {
            const val = await kv.get(`wx_ak_${appId}`, "json");
            if (val && val.token && val.expiresAt > now) {
                wxTokenMemCache.set(appId, val);
                return val.token;
            }
        } catch (_) { }
    }

    // L3: Cloudflare Edge Cache API (无需绑定 KV，边缘节点持久化缓存)
    if (typeof caches !== "undefined" && caches.default) {
        try {
            const hit = await caches.default.match(`https://wx-ak-cache.internal/${encodeURIComponent(appId)}`);
            if (hit) {
                const val = await hit.json();
                if (val && val.token && val.expiresAt > now) {
                    wxTokenMemCache.set(appId, val);
                    return val.token;
                }
            }
        } catch (_) { }
    }
    return null;
}

function setCachedWxToken(appId, token, expiresInSec, env, ctx) {
    const ttl = Math.max(60, (Number(expiresInSec) || 7200) - 300);
    const entry = { token, expiresAt: Date.now() + ttl * 1000 };
    wxTokenMemCache.set(appId, entry);

    const tasks = [];
    const kv = getWxKvBinding(env);
    if (kv && typeof kv.put === "function") {
        tasks.push(kv.put(`wx_ak_${appId}`, JSON.stringify(entry), { expirationTtl: ttl }).catch(() => { }));
    }
    if (typeof caches !== "undefined" && caches.default) {
        const res = new Response(JSON.stringify(entry), {
            headers: { "Content-Type": "application/json", "Cache-Control": `public, max-age=${ttl}` },
        });
        tasks.push(caches.default.put(`https://wx-ak-cache.internal/${encodeURIComponent(appId)}`, res).catch(() => { }));
    }
    if (tasks.length) {
        const p = Promise.all(tasks);
        if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(p);
    }
}

async function clearCachedWxToken(appId, env) {
    wxTokenMemCache.delete(appId);
    const kv = getWxKvBinding(env);
    if (kv && typeof kv.delete === "function") await kv.delete(`wx_ak_${appId}`).catch(() => { });
    if (typeof caches !== "undefined" && caches.default) {
        await caches.default.delete(`https://wx-ak-cache.internal/${encodeURIComponent(appId)}`).catch(() => { });
    }
}

async function getWeChatAccessToken({ appId, secret, env, ctx, forceRefresh = false }) {
    if (!forceRefresh) {
        const cached = await getCachedWxToken(appId, env);
        if (cached) return cached;
    } else {
        await clearCachedWxToken(appId, env);
    }

    // 优先使用微信稳定版 stable_token，避免多边缘节点并发刷新导致互相顶掉旧 token
    let res = await fetch("https://api.weixin.qq.com/cgi-bin/stable_token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ grant_type: "client_credential", appid: appId, secret, force_refresh: forceRefresh }),
    });
    let data = await parseSafeJson(res, "WeChat Token");

    // 若测试号环境不支持 stable_token，回退到标准 cgi-bin/token
    if (!data.access_token && (res.status === 404 || data.errcode === 48001)) {
        const url = `https://api.weixin.qq.com/cgi-bin/token?grant_type=client_credential&appid=${encodeURIComponent(appId)}&secret=${encodeURIComponent(secret)}`;
        res = await fetch(url);
        data = await parseSafeJson(res, "WeChat Token");
    }

    if (!data.access_token) {
        throw new Error(`获取微信 AccessToken 失败 [${data.errcode || res.status}]: ${data.errmsg || "unknown error"}`);
    }

    setCachedWxToken(appId, data.access_token, data.expires_in, env, ctx);
    return data.access_token;
}

async function sendWxPusher({ text, photo, title, chatId, cfg, requestUrl, rawPayload, env, ctx }) {
    const q = requestUrl.searchParams;
    const appId = (rawPayload?.appid || q.get("wx_appid") || q.get("appid") || cfg.WX_APPID || "").trim();
    const secret = (rawPayload?.secret || q.get("wx_secret") || q.get("secret") || cfg.WX_SECRET || "").trim();
    const templateId = (rawPayload?.template_id || q.get("wx_template_id") || q.get("template_id") || cfg.WX_TEMPLATE_ID || "").trim();

    if (!appId || !secret) throw new Error("WX_APPID or WX_SECRET is not configured");
    if (!templateId) throw new Error("WX_TEMPLATE_ID is not configured");

    let rawUsers = rawPayload?.userid || rawPayload?.touser || q.get("wx_userid") || q.get("userid") || "";
    if (!rawUsers && chatId && !CHANNEL_ALIASES[chatId.toLowerCase()] && isNaN(Number(chatId)) && !chatId.startsWith("UID_") && !chatId.startsWith("channel:")) {
        rawUsers = chatId;
    }
    if (!rawUsers) rawUsers = cfg.WX_USERID || "";

    const userIds = (Array.isArray(rawUsers) ? rawUsers : String(rawUsers).split(/[,|]/))
        .map(s => String(s).trim())
        .filter(Boolean);
    if (userIds.length === 0) throw new Error("WX_USERID (OpenID) is not configured");

    const extracted = extractTitleAndBody(text, title || rawPayload?.title || q.get("title"), "通知提醒");
    const msgTitle = extracted.title.slice(0, 100);
    const bodyWithPhoto = appendPhotoToText(extracted.body, photo);
    const msgContent = bodyWithPhoto.length > 1500 ? bodyWithPhoto.slice(0, 1500) + "\n...(truncated)" : bodyWithPhoto;
    const timeStr = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 19).replace("T", " ");

    const sendToUser = async (touser, accessToken) => {
        const res = await fetch(`https://api.weixin.qq.com/cgi-bin/message/template/send?access_token=${encodeURIComponent(accessToken)}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                touser,
                template_id: templateId,
                data: {
                    title: { value: msgTitle },
                    content: { value: msgContent },
                    time: { value: timeStr },
                },
            }),
        });
        return await parseSafeJson(res, "WeChat Template");
    };

    let accessToken = await getWeChatAccessToken({ appId, secret, env, ctx });
    const results = [];
    for (const uid of userIds) {
        let resJson = await sendToUser(uid, accessToken);
        // 遇到 40001/40014/42001 (Token 失效/过期) 时强制刷新并重试一次
        if (resJson.errcode === 40001 || resJson.errcode === 40014 || resJson.errcode === 42001) {
            accessToken = await getWeChatAccessToken({ appId, secret, env, ctx, forceRefresh: true });
            resJson = await sendToUser(uid, accessToken);
        }
        if (resJson.errcode !== 0) {
            throw new Error(`微信模板消息发送失败 [${resJson.errcode}]: ${resJson.errmsg || "unknown error"}`);
        }
        results.push(resJson);
    }
    return userIds.length === 1 ? results[0] : results;
}

/**
 * 2. ClawBot 适配器 (原 WxPusher 推送通道，保留 WXPUSHER_* 配置键自适应)
 */
async function sendClawBot({ text, photo, parseMode, chatId, cfg, requestUrl, title, immediate, rawPayload }) {
    const q = requestUrl.searchParams;
    const appToken = q.get("clawbot_token") || q.get("wxpusher_token") || cfg.WXPUSHER_APP_TOKEN;
    if (!appToken) throw new Error("WXPUSHER_APP_TOKEN is not configured");

    let uids = [];
    if (chatId && typeof chatId === "string" && chatId.startsWith("UID_")) {
        uids = [chatId.trim()];
    } else if (rawPayload?.uids || rawPayload?.uid) {
        const u = rawPayload.uids || rawPayload.uid;
        uids = (Array.isArray(u) ? u : String(u).split(",")).map(s => String(s).trim()).filter(Boolean);
    } else {
        const rawUids = q.get("clawbot_uids") || q.get("wxpusher_uids") || cfg.WXPUSHER_UIDS;
        if (Array.isArray(rawUids)) uids = rawUids.map(u => String(u).trim()).filter(Boolean);
        else if (typeof rawUids === "string" && rawUids.trim()) uids = rawUids.split(",").map(u => u.trim()).filter(Boolean);
    }

    let topicIds = [];
    const rawTopicInput = rawPayload?.topicIds || rawPayload?.topic_ids || rawPayload?.topicId
        || q.get("clawbot_topics") || q.get("wxpusher_topics") || cfg.WXPUSHER_TOPIC_IDS;
    if (Array.isArray(rawTopicInput)) {
        topicIds = rawTopicInput.map(Number).filter(n => !isNaN(n));
    } else if (typeof rawTopicInput === "string" && rawTopicInput.trim()) {
        topicIds = rawTopicInput.split(",").map(t => Number(t.trim())).filter(n => !isNaN(n));
    } else if (typeof rawTopicInput === "number" && !isNaN(rawTopicInput)) {
        topicIds = [rawTopicInput];
    }

    if (uids.length === 0 && topicIds.length === 0) {
        throw new Error("ClawBot (WxPusher) Error: Neither 'uids' nor 'topicIds' is provided");
    }

    const pMode = (parseMode || "").toLowerCase();
    let contentType = pMode.includes("markdown") ? 3 : (pMode.includes("html") ? 2 : 1);
    let contentText = text || "";

    if (typeof photo === "string" && /^https?:\/\//i.test(photo)) {
        if (contentType === 2) {
            contentText = `<img src="${photo}" style="max-width:100%;border-radius:6px;" /><br/>${contentText}`;
        } else {
            contentType = 3;
            contentText = `![image](${photo})\n\n${contentText}`;
        }
    } else if (photo && typeof photo === "object") {
        contentText = `[图片附件: ${photo.name || "image"}]\n\n${contentText}`;
    }

    const baseSummary = (title && typeof title === "string" && title.trim() ? title : (text || "图片通知"))
        .replace(/<[^>]+>/g, "").replace(/[*_#`]/g, "").replace(/\s+/g, " ").trim().slice(0, 80);

    const finalSummary = immediate === false
        ? (baseSummary || "通知消息")
        : (baseSummary ? `${baseSummary} 🔥即时回复` : "🔥即时回复");

    const payload = { appToken, content: contentText, summary: finalSummary, contentType, uids, topicIds };

    let response;
    for (let attempt = 1; attempt <= 2; attempt++) {
        try {
            response = await fetch("https://wxpusher.zjiecode.com/api/send/message", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(payload),
            });
            if (response.status >= 500 && attempt === 1) {
                await new Promise(r => setTimeout(r, 500));
                continue;
            }
            break;
        } catch (err) {
            if (attempt === 1) {
                await new Promise(r => setTimeout(r, 500));
                continue;
            }
            throw new Error(`ClawBot (WxPusher) 网络请求失败: ${err.message}`);
        }
    }

    const resJson = await parseSafeJson(response, "ClawBot");
    if (!response.ok || resJson.code !== 1000) {
        throw new Error(`ClawBot API Error [code ${resJson.code}]: ${resJson.msg || "unknown error"}`);
    }
    return resJson;
}

/**
 * 3. Telegram 适配器 (支持纯文本与图文一体，含 Markdown 解析失败自动纯文本重试)
 */
async function postTelegramWithRetry(tgUrl, buildInit) {
    let response = await fetch(tgUrl, buildInit(true));
    let resJson = await parseSafeJson(response, "Telegram");
    if (!response.ok && resJson?.description?.toLowerCase().includes("can't parse entities")) {
        response = await fetch(tgUrl, buildInit(false));
        resJson = await parseSafeJson(response, "Telegram");
    }
    return { response, resJson };
}

async function sendTelegramTextMessage({ text, parseMode, targetChatId, token, cfg }) {
    const safeText = text && text.length > 4000 ? text.slice(0, 4000) + "\n...(truncated)" : (text || "");
    const tgUrl = `https://${cfg.TG_API_HOST}/bot${token}/sendMessage`;
    const { response, resJson } = await postTelegramWithRetry(tgUrl, (withMode) => {
        const body = { chat_id: targetChatId, text: safeText, disable_web_page_preview: false };
        if (withMode) body.parse_mode = parseMode || "Markdown";
        return { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
    });
    if (!response.ok || !resJson.ok) throw new Error(`Telegram API Error: ${resJson.description || response.statusText}`);
    return resJson;
}

async function sendTelegram({ text, photo, parseMode, chatId, pathToken, cfg }) {
    const token = pathToken || cfg.TG_BOT_TOKEN;
    const isTgChatId = chatId && (!isNaN(Number(chatId)) || (typeof chatId === "string" && chatId.startsWith("@")));
    const targetChatId = isTgChatId ? chatId : cfg.TG_CHAT_ID;

    if (!token) throw new Error("TG_BOT_TOKEN is not configured");
    if (!targetChatId) throw new Error("TG_CHAT_ID is not provided");

    if (!photo) return await sendTelegramTextMessage({ text, parseMode, targetChatId, token, cfg });

    const tgUrl = `https://${cfg.TG_API_HOST}/bot${token}/sendPhoto`;
    const safeCaption = text && text.length > 1000 ? text.slice(0, 1000) + "\n...(truncated)" : (text || "");
    let sendFile = photo;
    let isFileObject = typeof photo === "object" && photo !== null && typeof photo.arrayBuffer === "function";
    let mimeType = "";

    // 预拉取网络图片转为二进制上传，规避图床防盗链与网页重定向问题
    if (!isFileObject && typeof photo === "string" && /^https?:\/\//i.test(photo)) {
        try {
            const imgRes = await fetch(photo, {
                headers: { "User-Agent": "Mozilla/5.0 Chrome/122.0.0.0", "Accept": "image/*,*/*;q=0.8" },
                signal: AbortSignal.timeout(8000),
            });
            if (imgRes.ok) {
                const cType = (imgRes.headers.get("content-type") || "").toLowerCase();
                const cLen = parseInt(imgRes.headers.get("content-length") || "0", 10);
                if ((cType.startsWith("image/") || cType.includes("octet-stream")) && (!cLen || cLen <= 15 * 1024 * 1024)) {
                    const blob = await imgRes.blob();
                    if (blob && blob.size > 0 && blob.size <= 15 * 1024 * 1024) {
                        sendFile = blob;
                        isFileObject = true;
                        mimeType = cType;
                    }
                }
            }
        } catch (_) { }
    }

    if (isFileObject) {
        const extName = mimeType.includes("png") ? "photo.png" : (mimeType.includes("webp") ? "photo.webp" : "photo.jpg");
        const fileName = sendFile?.name || extName;
        const { response, resJson } = await postTelegramWithRetry(tgUrl, (withMode) => {
            const fd = new FormData();
            fd.append("chat_id", targetChatId);
            fd.append("photo", sendFile, fileName);
            if (safeCaption) {
                fd.append("caption", safeCaption);
                if (withMode && parseMode) fd.append("parse_mode", parseMode);
            }
            return { method: "POST", body: fd };
        });
        if (!response.ok || !resJson.ok) throw new Error(`Telegram API Error: ${resJson.description || response.statusText}`);
        return resJson;
    }

    const { response, resJson } = await postTelegramWithRetry(tgUrl, (withMode) => {
        const body = { chat_id: targetChatId, photo: String(photo).trim(), caption: safeCaption };
        if (withMode) body.parse_mode = parseMode || "Markdown";
        return { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
    });

    if (!response.ok && resJson?.description?.toLowerCase().includes("wrong type of the web page content")) {
        const fallbackText = safeCaption ? `${safeCaption}\n\n🔗 ${photo}` : `🔗 ${photo}`;
        return await sendTelegramTextMessage({ text: fallbackText, parseMode: "Markdown", targetChatId, token, cfg });
    }
    if (!response.ok || !resJson.ok) throw new Error(`Telegram API Error: ${resJson.description || response.statusText}`);
    return resJson;
}

/**
 * 4. Discord 适配器
 */
async function sendDiscord({ text, photo, cfg, requestUrl }) {
    const webhookUrl = requestUrl.searchParams.get("discord_webhook") || cfg.DISCORD_WEBHOOK_URL;
    if (!webhookUrl) throw new Error("DISCORD_WEBHOOK_URL is not configured");

    const safeText = text && text.length > 1950 ? text.slice(0, 1950) + "\n...(truncated)" : (text || "");
    const isFile = typeof photo === "object" && photo !== null && typeof photo.arrayBuffer === "function";

    let init;
    if (isFile) {
        const fd = new FormData();
        fd.append("payload_json", JSON.stringify({ content: safeText, username: "NoticeGateway" }));
        fd.append("files[0]", photo, photo.name || "image.png");
        init = { method: "POST", body: fd };
    } else {
        const body = { content: safeText, username: "NoticeGateway" };
        if (typeof photo === "string" && /^https?:\/\//i.test(photo)) body.embeds = [{ image: { url: photo } }];
        init = { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
    }

    const response = await fetch(webhookUrl, init);
    if (!response.ok) throw new Error(`Discord Webhook Error [HTTP ${response.status}]: ${await response.text()}`);
    return { status: response.status, statusText: response.statusText };
}

/**
 * 5. Coral / Coral 2 通用适配器 (支持 RegCenter 动态节点发现与多机故障转移)
 */
let coralRegistryNodesCache = null;
let lastCoralRegistryFetchTime = 0;

async function fetchCoralCandidatesFromRegistry(registryUrl, env) {
    if (!registryUrl) return [];
    const now = Date.now();
    if (coralRegistryNodesCache && now - lastCoralRegistryFetchTime < 30000) return coralRegistryNodesCache;

    try {
        let endpoint = registryUrl.trim().replace(/\/+$/, "");
        if (!endpoint.includes("/api/registry") && !endpoint.includes("/redis/get/")) {
            endpoint = `${endpoint}/coral/api/registry/nodes`;
        }
        const fetcher = env?.REG_SERVICE?.fetch ? (u, opt) => env.REG_SERVICE.fetch(u, opt) : fetch;
        const res = await fetcher(endpoint, { signal: AbortSignal.timeout(4000) });
        if (res.ok) {
            const data = await res.json();
            let rawList = Array.isArray(data) ? data : (Array.isArray(data.nodes) ? data.nodes : []);
            if (!rawList.length && data.value) {
                let parsed = typeof data.value === "string" ? JSON.parse(data.value) : data.value;
                if (typeof parsed === "string") { try { parsed = JSON.parse(parsed); } catch { } }
                if (Array.isArray(parsed)) rawList = parsed;
            }
            if (rawList.length > 0) {
                const alive = rawList.filter(n => n?.url && (now - (n.lastSeen || 0) < 180000));
                const candidates = (alive.length > 0 ? alive : rawList.filter(n => n?.url)).sort((a, b) => {
                    const diff = (b.role === "master" ? 1 : 0) - (a.role === "master" ? 1 : 0);
                    return diff !== 0 ? diff : (b.priority || 0) - (a.priority || 0);
                });
                coralRegistryNodesCache = candidates.map(n => n.url);
                lastCoralRegistryFetchTime = now;
                return coralRegistryNodesCache;
            }
        }
    } catch (err) {
        console.warn(`[Coral Registry] 拉取节点池告警: ${err.message}`);
    }
    return coralRegistryNodesCache || [];
}

async function resolveCoralEndpoints(rawUrl, env) {
    if (!rawUrl) return [];
    const trimmed = rawUrl.trim();
    const formatUrl = u => (u.includes("/coral/api/send") || u.includes("/api/send")) ? u : `${u.replace(/\/+$/, "")}/coral/api/send`;

    if (trimmed.includes("/registry") || trimmed.includes("/nodes") || trimmed.includes("/redis/get/")) {
        const dynamicNodes = await fetchCoralCandidatesFromRegistry(trimmed, env);
        if (dynamicNodes.length > 0) return dynamicNodes.map(formatUrl);
    }
    return trimmed.split(",").map(u => u.trim()).filter(Boolean).map(formatUrl);
}

async function sendCoral({ text, photo, cfg, requestUrl, rawPayload, env }, slot = 1) {
    const q = requestUrl.searchParams;
    const prefix = slot === 2 ? "CORAL2" : "CORAL";
    const qPrefix = slot === 2 ? "coral2" : "coral";
    const serviceName = slot === 2 ? "Coral 2" : "Coral";

    const webhookUrl = q.get(`${qPrefix}_url`) || q.get(`${qPrefix}_webhook`) || cfg[`${prefix}_WEBHOOK_URL`];
    const apiKey = q.get(`${qPrefix}_key`) || q.get(`${qPrefix}_api_key`) || cfg[`${prefix}_API_KEY`];
    if (!webhookUrl) throw new Error(`${prefix}_WEBHOOK_URL is not configured`);

    const candidateUrls = await resolveCoralEndpoints(webhookUrl, env);
    if (candidateUrls.length === 0) throw new Error(`${prefix}_WEBHOOK_URL 未配置有效地址`);

    const { title, body } = extractTitleAndBody(text, rawPayload?.title || q.get("title"), cfg[`${prefix}_DEFAULT_TITLE`] || "通知网关提醒");
    const cleanText = appendPhotoToText(body, photo);

    let immediate = false;
    if (rawPayload?.immediate !== undefined && rawPayload?.immediate !== null) {
        immediate = String(rawPayload.immediate).toLowerCase() === "true";
    } else if (q.has("immediate")) {
        immediate = q.get("immediate") === "true";
    } else {
        immediate = String(cfg[`${prefix}_IMMEDIATE`]).toLowerCase() === "true";
    }

    const headers = { "Content-Type": "application/json" };
    if (apiKey) headers["x-api-key"] = apiKey;

    const payload = { title, text: cleanText, immediate };
    if (photo && typeof photo === "string") {
        payload.image = payload.image_url = payload.photo = payload.url = photo;
    }

    let lastError = null;
    for (let i = 0; i < candidateUrls.length; i++) {
        const targetUrl = candidateUrls[i];
        try {
            const useService = env?.REG_SERVICE?.fetch && targetUrl.includes("coral.cc.cd");
            const response = await (useService ? env.REG_SERVICE.fetch : fetch)(targetUrl, {
                method: "POST",
                headers,
                body: JSON.stringify(payload),
                signal: AbortSignal.timeout(6000),
            });
            if (response.ok) return await parseSafeJson(response, serviceName);
            const errJson = await parseSafeJson(response, serviceName).catch(() => ({}));
            lastError = new Error(`${serviceName} [${targetUrl}] 异常: ${errJson.error || errJson.message || `HTTP ${response.status}`}`);
        } catch (err) {
            lastError = new Error(`${serviceName} [${targetUrl}] 连接失败: ${err.message}`);
        }
    }
    throw lastError || new Error(`${serviceName} 所有节点发送失败`);
}

// ==============================================================================
// 请求解析、配置合并与通用辅助函数
// ==============================================================================

function extractTitleAndBody(text, explicitTitle, defaultTitle) {
    let title = (explicitTitle || "").trim();
    let body = text || "";
    if (!title && body) {
        const bracketMatch = body.match(/^\s*【([^】\n]+)】\s*([\s\S]*)$/);
        if (bracketMatch) {
            title = bracketMatch[1].trim();
            body = bracketMatch[2].trim() || title;
        } else {
            const nl = body.indexOf("\n");
            if (nl > 0 && nl <= 60) {
                title = body.slice(0, nl).trim().replace(/^[#*`\s]+|[#*`\s]+$/g, "");
                body = body.slice(nl + 1).trim() || body;
            }
        }
    }
    return { title: title || defaultTitle || "通知提醒", body };
}

function appendPhotoToText(text, photo) {
    if (typeof photo === "string" && /^https?:\/\//i.test(photo)) {
        return text ? `${text}\n\n图片链接: ${photo}` : `图片链接: ${photo}`;
    }
    if (photo && typeof photo === "object") {
        const tag = `[图片附件: ${photo.name || "image"}]`;
        return text ? `${text}\n\n${tag}` : tag;
    }
    return text || "";
}

function safeDecode(str) {
    if (!str || !str.includes("%")) return str;
    try { return decodeURIComponent(str); } catch { return str; }
}

async function parseRequestBody(request) {
    if (request.method === "GET" || request.method === "HEAD") return {};
    const ct = request.headers.get("content-type") || "";
    if (ct.includes("application/json")) {
        try { return (await request.json()) || {}; } catch { return {}; }
    }
    if (ct.includes("application/x-www-form-urlencoded") || ct.includes("multipart/form-data")) {
        try {
            const fd = await request.formData();
            const out = {};
            for (const [k, v] of fd.entries()) {
                out[k] = (v && typeof v === "object" && typeof v.arrayBuffer === "function") ? v : String(v);
            }
            return out;
        } catch { return {}; }
    }
    try {
        const text = await request.text();
        if (text) {
            try { return JSON.parse(text); } catch { return { text }; }
        }
    } catch { }
    return {};
}

function resolveConfig(env) {
    if (!env) return { ...DEFAULT_CONFIG };
    if (env._resolvedConfig) return env._resolvedConfig;

    const cfg = { ...DEFAULT_CONFIG };
    const toVal = (k, v) => typeof DEFAULT_CONFIG[k] === "boolean" ? String(v).toLowerCase() === "true" : v;

    const rawJson = env.CONFIG_JSON || env.CONFIG;
    if (rawJson) {
        try {
            const parsed = typeof rawJson === "string" ? JSON.parse(rawJson) : rawJson;
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                for (const [k, v] of Object.entries(parsed)) {
                    if (v !== undefined && v !== null) {
                        cfg[k] = toVal(k, v);
                        if (env[k] === undefined) env[k] = v;
                    }
                }
            }
        } catch (e) {
            console.error("Failed to parse CONFIG_JSON:", e.message);
        }
    }

    for (const k of Object.keys(DEFAULT_CONFIG)) {
        if (env[k] !== undefined && env[k] !== null && env[k] !== "") cfg[k] = toVal(k, env[k]);
    }
    if (!cfg.CORAL_API_KEY && (env.CORAL_API_KEY || env.API_KEY)) {
        cfg.CORAL_API_KEY = env.CORAL_API_KEY || env.API_KEY;
    }

    env._resolvedConfig = cfg;
    return cfg;
}

function parseChannelList(input) {
    if (!input) return [];
    const arr = Array.isArray(input) ? input : String(input).split(",");
    return arr.map(s => String(s).trim().toLowerCase()).filter(Boolean);
}

function decodeHtmlEntities(str) {
    if (!str || typeof str !== "string" || !str.includes("&")) return str;
    const named = { amp: "&", quot: '"', apos: "'", nbsp: " " };
    return str
        .replace(/&#x([0-9a-fA-F]+);?/g, (_, h) => { try { return String.fromCodePoint(parseInt(h, 16)); } catch { return _; } })
        .replace(/&#([0-9]+);?/g, (_, d) => { try { return String.fromCodePoint(parseInt(d, 10)); } catch { return _; } })
        .replace(/&(amp|quot|apos|nbsp);/g, (_, k) => named[k]);
}

const CORS_HEADERS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "*",
};

function jsonResponse(body, status = 200) {
    return new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json; charset=utf-8", ...CORS_HEADERS },
    });
}

function handleCors() {
    return new Response(null, { status: 204, headers: { ...CORS_HEADERS, "Access-Control-Max-Age": "86400" } });
}

// ==============================================================================
// Web 测试控制台 (Dashboard)
// ==============================================================================

function renderDashboard(request, env, user) {
    const cfg = resolveConfig(env);
    const baseUrl = `${request.headers.get("x-forwarded-proto") || "https"}://${request.headers.get("host") || "your-worker.workers.dev"}`;

    const authMode = (cfg.TG_BOT_TOKEN && cfg.TG_CHAT_ID)
        ? "Token + Chat ID 双重鉴权"
        : (cfg.TG_BOT_TOKEN ? "仅 Token 鉴权" : (cfg.TG_CHAT_ID ? "仅 Chat ID 鉴权" : "未开启 (公开)"));

    const tag = (ok, yes = "已配置", no = "未配置") =>
        `<span class="tag ${ok ? "tag-ok" : "tag-empty"}">${ok ? yes : no}</span>`;

    const statusRows = [
        ["网页控制台防护", tag(true, "🔒 Prism OAuth")],
        ["配置读取模式", tag(true, env?.CONFIG_JSON || env?.CONFIG ? "CONFIG_JSON" : "单变量 / 默认")],
        ["接口鉴权状态", tag(cfg.TG_BOT_TOKEN || cfg.TG_CHAT_ID, authMode, authMode)],
        ["默认主渠道", `<strong style="color:#60a5fa">${cfg.DEFAULT_CHANNELS || "未设置"}</strong>`],
        ["默认降级渠道", `<strong style="color:#f59e0b">${cfg.FALLBACK_CHANNELS || "未设置"}</strong>`],
        ["WxPusher (微信测试号)", tag(cfg.WX_APPID && cfg.WX_SECRET && cfg.WX_USERID)],
        ["ClawBot (原 WxPusher)", tag(cfg.WXPUSHER_APP_TOKEN)],
        ["Telegram", tag(cfg.TG_BOT_TOKEN)],
        ["Discord Webhook", tag(cfg.DISCORD_WEBHOOK_URL)],
        ["Coral / Coral 2", `${tag(cfg.CORAL_WEBHOOK_URL, "C1 已配置", "C1 未配置")} ${tag(cfg.CORAL2_WEBHOOK_URL, "C2 已配置", "C2 未配置")}`],
    ].map(([k, v]) => `<tr><td>${k}</td><td>${v}</td></tr>`).join("");

    const userName = user ? (user.name || user.email || user.username || user.preferred_username || user.sub || "已登录") : "";

    const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>通知中转网关 (Notice Gateway)</title>
  <style>
    :root{--bg:#0f172a;--card:#1e293b;--bd:#334155;--txt:#f8fafc;--muted:#94a3b8;--pri:#3b82f6;--code:#090d16}
    *{box-sizing:border-box;margin:0;padding:0}
    body{background:var(--bg);color:var(--txt);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;padding:28px 18px;line-height:1.5}
    .wrap{max-width:960px;margin:0 auto}
    header{margin-bottom:20px;border-bottom:1px solid var(--bd);padding-bottom:14px;display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px}
    h1{font-size:22px;display:flex;align-items:center;gap:8px}
    .badge{font-size:12px;padding:2px 8px;background:rgba(59,130,246,.2);border:1px solid var(--pri);border-radius:999px;color:#93c5fd}
    .grid{display:grid;grid-template-columns:1fr 1fr;gap:18px;margin-bottom:20px}
    @media(max-width:768px){.grid{grid-template-columns:1fr}}
    .card{background:var(--card);border:1px solid var(--bd);border-radius:12px;padding:18px}
    .title{font-size:15px;font-weight:600;margin-bottom:12px}
    .fg{margin-bottom:12px}
    label{display:block;font-size:12px;color:var(--muted);margin-bottom:4px}
    input,textarea{width:100%;background:var(--code);border:1px solid var(--bd);color:var(--txt);padding:8px 10px;border-radius:6px;font-size:13px;outline:none}
    input:focus,textarea:focus{border-color:var(--pri)}
    button{width:100%;background:var(--pri);color:#fff;border:none;padding:10px;border-radius:6px;font-weight:500;cursor:pointer;font-size:14px}
    button:hover{background:#2563eb}
    table{width:100%;border-collapse:collapse;font-size:13px}
    td{padding:7px 4px;border-bottom:1px solid rgba(255,255,255,.06)}
    td:first-child{color:var(--muted);width:145px}
    .tag{font-size:11px;padding:2px 6px;border-radius:4px;font-weight:500}
    .tag-ok{background:rgba(16,185,129,.2);color:#6ee7b7;border:1px solid rgba(16,185,129,.3)}
    .tag-empty{background:rgba(148,163,184,.2);color:#cbd5e1}
    pre{background:var(--code);border:1px solid var(--bd);padding:12px;border-radius:8px;font-size:12px;overflow-x:auto;color:#e2e8f0;font-family:Consolas,Monaco,monospace}
  </style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <h1>🔔 通知中转网关 <span class="badge">TG API 全兼容</span></h1>
      <p style="color:var(--muted);font-size:13px;margin-top:4px">支持 wxpusher(微信测试号)、clawbot(原WxPusher)、tg、discord、coral、coral2，支持多发与自动降级</p>
    </div>
    ${user ? `<div style="display:flex;align-items:center;gap:8px;font-size:12px">
      <span style="color:#93c5fd;background:rgba(59,130,246,.15);padding:4px 10px;border-radius:6px;border:1px solid rgba(59,130,246,.3)">👤 ${userName}</span>
      <a href="/__logout" style="color:#f87171;text-decoration:none;padding:4px 10px;border:1px solid rgba(239,68,68,.4);border-radius:6px">退出</a>
    </div>` : ""}
  </header>

  <div class="grid">
    <div class="card">
      <div class="title">🧪 在线推送测试</div>
      <form id="testForm">
        <div class="fg"><label>主推送渠道 (逗号分隔):</label><input id="channel" value="${cfg.DEFAULT_CHANNELS}" placeholder="wxpusher / clawbot / tg / discord / coral / coral2"/></div>
        <div class="fg"><label>失败降级渠道:</label><input id="fallback" value="${cfg.FALLBACK_CHANNELS}" placeholder="例如: tg 或 clawbot"/></div>
        <div class="fg"><label>消息标题 (title，可选):</label><input id="title" value="测试告警" placeholder="wxpusher / coral / clawbot 优先使用"/></div>
        <div class="fg"><label>消息内容 (text / caption):</label><textarea id="text" rows="3">通知网关测试消息 🚀</textarea></div>
        <div class="fg"><label>图片直链 (photo，可选):</label><input id="photo" placeholder="https://.../pic.png"/></div>
        <div class="fg" style="display:flex;align-items:center;gap:8px">
          <input type="checkbox" id="immediate" style="width:auto"/><label for="immediate" style="margin:0;cursor:pointer">即时加急 (immediate)</label>
        </div>
        <div class="fg"><label>鉴权 Token / Chat ID (可选):</label>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
            <input id="token" placeholder="TG_BOT_TOKEN"/><input id="chat_id" placeholder="chat_id / UID / OpenID"/>
          </div>
        </div>
        <button type="submit" id="btn">立即发送测试</button>
      </form>
      <div id="resBox" style="display:none;margin-top:12px"><pre id="resContent"></pre></div>
    </div>

    <div class="card">
      <div class="title">⚙️ 渠道与鉴权状态</div>
      <table>${statusRows}</table>
      <p style="margin-top:12px;font-size:12px;color:var(--muted)">💡 推荐在 Worker「设置 → 变量」配置单个 <strong>CONFIG_JSON</strong> 整体覆盖；微信测试号可绑定 KV (WX_KV) 或直接复用边缘 Cache。</p>
    </div>
  </div>

  <div class="card">
    <div class="title">📖 调用示例</div>
    <pre><code># 1. 推送至微信测试号 (wxpusher)，失败降级至 tg
curl -X POST "${baseUrl}/sendMessage?channel=wxpusher&fallback=tg" \\
  -H "Authorization: Bearer &lt;BOT_TOKEN&gt;" -H "Content-Type: application/json" \\
  -d '{"chat_id":"&lt;CHAT_ID&gt;","title":"服务告警","text":"CPU 负载过高！"}'

# 2. 推送至 ClawBot (原 WxPusher 通道)
curl -X POST "${baseUrl}/sendMessage?channel=clawbot" \\
  -H "Content-Type: application/json" \\
  -d '{"chat_id":"&lt;CHAT_ID&gt;","text":"ClawBot 测试消息"}'

# 3. 标准 Telegram 协议兼容调用
curl -X POST "${baseUrl}/bot&lt;BOT_TOKEN&gt;/sendMessage" \\
  -H "Content-Type: application/json" \\
  -d '{"chat_id":"&lt;CHAT_ID&gt;","text":"Hello NoticeGateway"}'</code></pre>
  </div>
</div>
<script>
  document.getElementById('testForm').onsubmit = async (e) => {
    e.preventDefault();
    const btn = document.getElementById('btn'), box = document.getElementById('resBox'), out = document.getElementById('resContent');
    btn.disabled = true; btn.innerText = '发送中...'; box.style.display = 'block'; out.innerText = '请求中...';
    const v = id => document.getElementById(id).value.trim();
    const token = v('token'), chatId = v('chat_id'), photo = v('photo'), ch = v('channel'), fb = v('fallback'), title = v('title');
    const q = [];
    if (ch) q.push('channel=' + encodeURIComponent(ch));
    if (fb) q.push('fallback=' + encodeURIComponent(fb));
    if (chatId) q.push('chat_id=' + encodeURIComponent(chatId));
    const url = (token ? '/bot' + token : '') + (photo ? '/sendPhoto' : '/sendMessage') + (q.length ? '?' + q.join('&') : '');
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers['Authorization'] = 'Bearer ' + token;
    if (chatId) headers['x-chat-id'] = chatId;
    const body = { text: document.getElementById('text').value };
    if (photo) { body.photo = photo; body.caption = body.text; }
    if (title) body.title = title;
    if (document.getElementById('immediate').checked) body.immediate = true;
    if (chatId) body.chat_id = chatId;
    try {
      const r = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
      out.innerText = JSON.stringify(await r.json(), null, 2);
    } catch (err) {
      out.innerText = '请求失败: ' + err.message;
    } finally {
      btn.disabled = false; btn.innerText = '立即发送测试';
    }
  };
</script>
</body>
</html>`;
    return new Response(html, { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } });
}
