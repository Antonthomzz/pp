import got from "got";
import Pino from "pino";
import {
    makeWASocket,
    Browsers,
    DisconnectReason,
    useMultiFileAuthState,
    fetchLatestBaileysVersion
} from "@whiskeysockets/baileys";

let m_cache = new Map();

async function main() {
    const { state, saveCreds } = await useMultiFileAuthState("./tmp");
    const { version } = await fetchLatestBaileysVersion();

    const sock = makeWASocket({
        version,
        auth: state,
        logger: Pino({ level: "silent" }),
        browser: Browsers.macOS("Chrome"),
        keepAliveIntervalMs: 30_000,
        markOnlineOnConnect: false,
        generateHighQualityLinkPreview: false,
        defaultQueryTimeoutMs: undefined
    });

    if (!state.creds.registered) {
        await new Promise(resolve => setTimeout(resolve, 3000));
        const code = await sock.requestPairingCode("6283122054460".replace(/\D/g, ""));
        console.log(`Code: ${code.match(/.{1,4}/g)?.join("-")}`);
    }

    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("connection.update", async ({ connection, lastDisconnect }) => {
        if (connection === "close") {
            const disconnectCode = lastDisconnect?.error?.output?.statusCode;
            const shouldReconnect = disconnectCode !== DisconnectReason.loggedOut;
            if (shouldReconnect) {
                setTimeout(() => {
                    main();
                }, 2000);
            }
        }
    });

    sock.ev.on("messages.upsert", async ({ messages }) => {
        for (const m of messages) {
            if (!m.message) continue;

            m.body = [
                m.message?.conversation,
                m.message?.extendedTextMessage?.text,
                m.message?.imageMessage?.caption,
                m.message?.videoMessage?.caption,
                m.message?.documentMessage?.caption,
            ].find(v => typeof v === "string" && v.trim())?.trim() || "";

            m.reply_m = media => sock.sendMessage(
                m.key.remoteJid,
                media,
                { quoted: m }
            );

            if (!m.key.fromMe && !m.key.remoteJid.endsWith("@g.us")) {
                m_cache.set(m.key.id, {
                    body: m.body,
                    msg: m
                })
            }

            for (const [url] of m.body.matchAll(/https?:\/\/(?:vt|vm|www)?\.?tiktok\.com\/[^\s]+/gi)) {
                try {
                    const { data } = await got
                        .get(`https://tikwm.com/api/?url=${url}&hd=1`)
                        .json();

                    if (Array.isArray(data?.images) && data.images.length) {
                        for (const image of data.images) {
                            await m.reply_m({
                                image: {
                                    url: image
                                }
                            });
                        }

                        continue;
                    }

                    const video_url = data?.hdplay || data?.play;

                    if (video_url) {
                        await m.reply_m({
                            video: {
                                url: video_url
                            }
                        });
                    }
                } catch { }
            }
        }
    });

    sock.ev.on("messages.update", async updates => {
        await Promise.all(updates
            .filter(u => u.update.message === null)
            .map(async u => {
                const c = m_cache.get(u.key.id);
                if (!c) return;
                if (c.body) {
                    await sock.sendMessage(u.key.remoteJid,{ text: c.body }, { quoted: c.msg });
                }
            })
        );
    });
}

main();