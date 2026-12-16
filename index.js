
import got from "got";
import Pino from "pino";
import { spawn } from "node:child_process";
import {
    makeWASocket,
    Browsers,
    DisconnectReason,
    useMultiFileAuthState,
    fetchLatestBaileysVersion
} from "@whiskeysockets/baileys";

let m_cache = new Map();

class Cmail {
    constructor(sock) {
        this.sock = sock;
        this.interval = 3000;
        this.sessions = new Map();

        this.headers = [
            "accept: */*",
            "accept-language: id,en-US;q=0.9,en;q=0.8,su;q=0.7",
            "origin: https://temp-mail.org",
            "referer: https://temp-mail.org/",
            "user-agent: Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36"
        ];
    }

    request(url, method, token) {
        return new Promise((resolve, reject) => {
            const args = [
                "--silent",
                "--show-error",
                "--url", url,
                "-X", method,
                ...this.headers.flatMap(header => ["-H", header]),
                "-H", `authorization: Bearer ${token}`
            ];

            if (method === "POST") {
                args.push("-H", "content-length: 0");
                args.push("-H", "content-type: application/json");
            }

            const process = spawn("curl", args);

            let output = "";
            let errorOutput = "";

            process.stdout.on("data", chunk => output += chunk);
            process.stderr.on("data", chunk => errorOutput += chunk);

            process.on("error", reject);

            process.on("close", code => {
                if (code !== 0) {
                    return reject(new Error(errorOutput || `curl exited: ${code}`));
                }

                try {
                    resolve(JSON.parse(output));
                } catch {
                    reject(new Error(output || "Invalid JSON response"));
                }
            });
        });
    }

    async create() {
        const data = await this.request("https://web2.temp-mail.org/mailbox", "POST");

        if (!data.token || !data.mailbox) {
            throw new Error("Mailbox generation failed: " + JSON.stringify(data));
        }

        return {
            email: data.mailbox,
            token: data.token,
            seen: new Set(),
            timer: null,
            polling: false
        };
    }

    getMessages(data) {
        if (Array.isArray(data)) return data;
        if (!data || typeof data !== "object") return [];

        for (const key of ["messages", "data", "result"]) {
            if (Array.isArray(data[key])) return data[key];

            if (data[key] && typeof data[key] === "object") {
                const result = this.getMessages(data[key]);
                if (result.length) return result;
            }
        }

        return [];
    }

    extractOTP(message) {
        const content = [
            message.subject,
            message.bodyPreview,
            message.body,
            message.text,
            message.html
        ].filter(Boolean).join("\n");

        const patterns = [
            /(?:one[-\s]?time code|verification code|security code|sign[-\s]?in code|otp|kode verifikasi|kode login)[^\d]{0,40}(\d{4,8})/i,
            /\b(\d{6,8})\b/
        ];

        for (const pattern of patterns) {
            const match = content.match(pattern);
            if (match)
                return match[1];
        }

        return null;
    }

    async start(jid, replace = false) {
        const current = this.sessions.get(jid);

        if (current && !replace) {
            return this.sock.sendMessage(jid, {
                text:
                    `⚠️ CMail sudah aktif.\n\n` +
                    `📧 Email: ${current.email}\n\n` +
                    `Gunakan *.cmail-new* untuk mengganti email.`
            });
        }

        if (current?.timer) clearTimeout(current.timer);
        this.sessions.delete(jid);

        try {
            const session = await this.create();

            this.sessions.set(jid, session);

            await this.sock.sendMessage(jid, {
                text:
                    `✅ *CMail Berhasil Dibuat*\n\n` +
                    `📧 Email: ${session.email}\n\n` +
                    `📨 Inbox sedang dipantau otomatis.\n` +
                    `Setiap email baru akan langsung diteruskan ke sini.\n\n` +
                    `Gunakan *.cmail-new* untuk mengganti email.\n` +
                    `Gunakan *.cmail-stop* untuk berhenti.`
            });

            this.poll(jid, session);
        } catch (error) {
            await this.sock.sendMessage(jid, {
                text: `❌ Gagal membuat email.\n\n${error.message}`
            });
        }
    }

    async poll(jid, session) {
        if (this.sessions.get(jid) !== session || session.polling) return;

        session.polling = true;

        try {
            const response = await this.request("https://web2.temp-mail.org/messages", "GET", session.token);

            if (this.sessions.get(jid) !== session)
                return;

            const messages = this.getMessages(response);

            for (const message of messages) {
                if (this.sessions.get(jid) !== session) return;

                const id = message._id ||
                    message.id ||
                    message.messageId ||
                    JSON.stringify(message);

                if (session.seen.has(id)) continue;

                session.seen.add(id);

                const otp = this.extractOTP(message);

                const receivedAt = message.receivedAt
                    ? new Date(message.receivedAt * 1000).toLocaleString("id-ID")
                    : "-";

                await this.sock.sendMessage(jid, {
                    text:
                        `📩 *PESAN BARU*\n\n` +
                        `👤 From: ${message.from || "-"}\n` +
                        `📝 Subject: ${message.subject || "-"}\n` +
                        `🕒 Received: ${receivedAt}\n\n` +
                        `${otp ? `🔐 *OTP: ${otp}*\n\n` : ""}` +
                        `📨 Preview:\n${message.bodyPreview || "-"}`
                });
            }
        } catch (error) {
            console.error("[CMAIL] Poll error:", error.message);
        } finally {
            session.polling = false;

            if (this.sessions.get(jid) === session) {
                session.timer = setTimeout(
                    () => this.poll(jid, session),
                    this.interval
                );
            }
        }
    }

    async stop(jid) {
        const session = this.sessions.get(jid);

        if (!session) {
            return this.sock.sendMessage(jid, {
                text: "⚠️ CMail belum aktif."
            });
        }

        if (session.timer) clearTimeout(session.timer);

        this.sessions.delete(jid);

        return this.sock.sendMessage(jid, {
            text:
                `🛑 *CMail Dihentikan*\n\n` +
                `📧 Email: ${session.email}\n\n` +
                `Pemantauan inbox sudah dihentikan.`
        });
    }
}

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

    const cmail = new Cmail(sock);

    if (!state.creds.registered) {
        await new Promise(resolve => setTimeout(resolve, 3000));
        const code = await sock.requestPairingCode("6283122054460".replace(/\D/g, ""), "AAAAAAAA");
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
                });
            }

            if (!m.key.remoteJid.endsWith("@g.us")) {
                const jid = m.key.remoteJid;

                if (m.body === ".cmail-start") {
                    await cmail.start(jid);
                    continue;
                }

                if (m.body === ".cmail-stop") {
                    await cmail.stop(jid);
                    continue;
                }

                if (m.body === ".cmail-new") {
                    await cmail.start(jid, true);
                    continue;
                }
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
