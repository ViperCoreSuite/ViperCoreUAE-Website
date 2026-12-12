/**
 * Email the activation and download keys after a signup.
 *
 * Two free transports, tried in this order:
 *
 *  1. Gmail SMTP (secrets GMAIL_USER + GMAIL_APP_PASSWORD). Sends from
 *     onboarding@vipercore.in to the buyer, with the owner on BCC. The Gmail
 *     account must have that address under "Send mail as", or Gmail rewrites
 *     the From line. Gmail allows about 500 messages a day.
 *  2. Cloudflare Email Sending (binding EMAIL). On the Workers Free plan it
 *     only delivers to verified destination addresses, so the buyer is tried
 *     and, when refused, the owner (secret OWNER_EMAIL) still gets a copy
 *     with the buyer's details. On the Workers Paid plan it reaches the buyer.
 *
 * Sending never blocks or fails a signup: the keys are always shown on the
 * page as well. Every failure is logged and swallowed.
 */

export interface MailBinding {
  send(message: Record<string, unknown>): Promise<{ messageId: string }>;
}

export interface MailEnv {
  EMAIL?: MailBinding;
  GMAIL_USER?: string;
  GMAIL_APP_PASSWORD?: string;
  /** Where a copy of every signup goes (the owner's own inbox). */
  OWNER_EMAIL?: string;
  MAIL_FROM?: string;
  MAIL_REPLY_TO?: string;
}

export interface KeysMail {
  to: string;
  name?: string | null;
  businessName?: string | null;
  phone?: string | null;
  activationKey: string;
  downloadKey: string;
  /** "7-day plan", "Monthly plan"… */
  planLabel: string;
  /** One sentence on what happens with payment, e.g. the trial or expiry. */
  planNote: string;
}

export interface SmtpMessage {
  host: string;
  port: number;
  user: string;
  pass: string;
  from: string;
  recipients: string[];
  raw: string;
}

export type SmtpSend = (message: SmtpMessage) => Promise<void>;

const DEFAULT_FROM = "onboarding@vipercore.in";
const DEFAULT_REPLY_TO = "support@vipercore.in";
/** The name buyers see in their inbox. */
const FROM_NAME = "ViperCore POS Onboarding";
const SITE = "https://vipercore.in";

const isEmail = (v: unknown): v is string => typeof v === "string" && /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(v);
const esc = (v: unknown) => String(v ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
/** Header values must never carry a line break (header injection). */
const oneLine = (v: unknown, max = 200) => String(v ?? "").replace(/[\r\n]+/g, " ").trim().slice(0, max);

export function keysEmailContent(mail: KeysMail) {
  const who = oneLine(mail.name) || "there";
  const business = oneLine(mail.businessName);
  const subject = `Your ViperCore keys${business ? ` for ${business}` : ""}`;
  const text = [
    `Hi ${who},`,
    "",
    `Thank you for choosing ViperCore. Here are your two keys (${mail.planLabel}).`,
    "",
    `Download key:   ${mail.downloadKey}`,
    `  Use it at ${SITE}/download to get the installer.`,
    "",
    `Activation key: ${mail.activationKey}`,
    "  Enter it when ViperCore starts for the first time.",
    "",
    mail.planNote,
    "",
    "Keep this email. If you ever move to a new computer you will need the activation key again.",
    "",
    `Questions? Reply to this email or write to ${DEFAULT_REPLY_TO}.`,
    "",
    "ViperCore",
  ].join("\n");
  const html = `<!doctype html><html><body style="margin:0;padding:24px;background:#f3ede3;font-family:Arial,Helvetica,sans-serif;color:#1f1d1a;">
<div style="max-width:520px;margin:0 auto;">
<p style="font-size:18px;font-weight:bold;margin:0 0 16px;">ViperCore</p>
<p>Hi ${esc(who)},</p>
<p>Thank you for choosing ViperCore. Here are your two keys (${esc(mail.planLabel)}).</p>
<p style="margin:20px 0 4px;font-size:13px;color:#5c574f;">Download key</p>
<p style="margin:0;font-family:Consolas,Menlo,monospace;font-size:17px;border:1px solid #1f1d1a;padding:10px 12px;">${esc(mail.downloadKey)}</p>
<p style="margin:6px 0 0;font-size:13px;">Use it at <a href="${SITE}/download" style="color:#1f1d1a;">vipercore.in/download</a> to get the installer.</p>
<p style="margin:20px 0 4px;font-size:13px;color:#5c574f;">Activation key</p>
<p style="margin:0;font-family:Consolas,Menlo,monospace;font-size:17px;border:1px solid #1f1d1a;padding:10px 12px;">${esc(mail.activationKey)}</p>
<p style="margin:6px 0 0;font-size:13px;">Enter it when ViperCore starts for the first time.</p>
<p style="margin-top:20px;">${esc(mail.planNote)}</p>
<p>Keep this email. If you ever move to a new computer you will need the activation key again.</p>
<p style="font-size:13px;color:#5c574f;">Questions? Reply to this email or write to <a href="mailto:${DEFAULT_REPLY_TO}" style="color:#1f1d1a;">${DEFAULT_REPLY_TO}</a>.</p>
</div></body></html>`;
  return { subject, text, html };
}

function ownerCopyContent(mail: KeysMail, reachedBuyer: boolean) {
  const subject = `New ViperCore signup: ${oneLine(mail.businessName) || oneLine(mail.name) || mail.to}`;
  const text = [
    `Plan: ${mail.planLabel}`,
    `Business: ${oneLine(mail.businessName) || "-"}`,
    `Name: ${oneLine(mail.name) || "-"}`,
    `Email: ${mail.to || "-"}`,
    `Phone: ${oneLine(mail.phone) || "-"}`,
    "",
    `Download key:   ${mail.downloadKey}`,
    `Activation key: ${mail.activationKey}`,
    "",
    reachedBuyer
      ? "The customer was emailed these keys."
      : "The customer was NOT emailed (they saw the keys on the page). Forward this if they ask.",
  ].join("\n");
  return { subject, text, html: `<pre style="font-family:Consolas,Menlo,monospace;font-size:14px;">${esc(text)}</pre>` };
}

const b64 = (s: string) => {
  const bytes = new TextEncoder().encode(s);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
};
const wrap76 = (s: string) => s.replace(/(.{76})/g, "$1\r\n");

/** A complete RFC 5322 message: multipart/alternative, both parts base64. */
export function buildMime(opts: { from: string; fromName: string; to: string; replyTo: string; subject: string; text: string; html: string; messageId: string; date: Date }) {
  const boundary = `vc_${opts.messageId.replace(/[^a-z0-9]/gi, "").slice(0, 24)}`;
  const headers = [
    `From: ${oneLine(opts.fromName)} <${opts.from}>`,
    `To: <${opts.to}>`,
    `Reply-To: <${opts.replyTo}>`,
    `Subject: =?UTF-8?B?${b64(oneLine(opts.subject))}?=`,
    `Date: ${opts.date.toUTCString().replace("GMT", "+0000")}`,
    `Message-ID: <${opts.messageId}@vipercore.in>`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
  ];
  const part = (type: string, body: string) =>
    [`--${boundary}`, `Content-Type: ${type}; charset=UTF-8`, "Content-Transfer-Encoding: base64", "", wrap76(b64(body))].join("\r\n");
  return [...headers, "", part("text/plain", opts.text), part("text/html", opts.html), `--${boundary}--`, ""].join("\r\n");
}

/** The SMTP conversation over any duplex byte stream (Workers TCP socket). */
export async function smtpDialogue(
  io: { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> },
  message: SmtpMessage
): Promise<void> {
  const reader = io.readable.getReader();
  const writer = io.writable.getWriter();
  const dec = new TextDecoder();
  const enc = new TextEncoder();
  let buffer = "";
  // A reply ends with a line "NNN <text>"; "NNN-<text>" lines continue it.
  const reply = async (): Promise<{ code: number; text: string }> => {
    for (;;) {
      const lines = buffer.split("\r\n");
      for (let i = 0; i < lines.length - 1; i++) {
        if (/^\d{3} /.test(lines[i])) {
          const text = lines.slice(0, i + 1).join("\n");
          buffer = lines.slice(i + 1).join("\r\n");
          return { code: Number(lines[i].slice(0, 3)), text };
        }
      }
      const { value, done } = await reader.read();
      if (done) throw new Error("SMTP connection closed early.");
      buffer += dec.decode(value, { stream: true });
    }
  };
  const expect = async (code: number, step: string) => {
    const r = await reply();
    // Never echo the server text for the auth steps into logs verbatim beyond the code.
    if (r.code !== code) throw new Error(`SMTP ${step} failed (${r.code}).`);
  };
  const send = async (line: string) => writer.write(enc.encode(`${line}\r\n`));
  try {
    await expect(220, "greeting");
    await send("EHLO vipercore.in");
    await expect(250, "EHLO");
    await send("AUTH LOGIN");
    await expect(334, "AUTH");
    await send(b64(message.user));
    await expect(334, "username");
    await send(b64(message.pass));
    await expect(235, "sign-in");
    await send(`MAIL FROM:<${message.from}>`);
    await expect(250, "MAIL FROM");
    for (const rcpt of message.recipients) {
      await send(`RCPT TO:<${rcpt}>`);
      await expect(250, "RCPT TO");
    }
    await send("DATA");
    await expect(354, "DATA");
    // Dot-stuffing: a line starting with "." would end the message early.
    await writer.write(enc.encode(`${message.raw.replace(/\r\n\./g, "\r\n..")}\r\n.\r\n`));
    await expect(250, "message");
    await send("QUIT");
  } finally {
    try { reader.releaseLock(); } catch { /* already released */ }
    try { await writer.close(); } catch { /* already closed */ }
  }
}

/** Real transport: implicit TLS to the SMTP host through Workers TCP sockets. */
export const workerSmtpSend: SmtpSend = async (message) => {
  // Resolved at run time so the module still loads under Node (tests).
  const sockets = (await import(/* @vite-ignore */ "cloudflare:sockets" as string)) as {
    connect: (addr: { hostname: string; port: number }, opts: { secureTransport: string }) => { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array>; close(): Promise<void> };
  };
  const socket = sockets.connect({ hostname: message.host, port: message.port }, { secureTransport: "on" });
  try {
    await smtpDialogue(socket, message);
  } finally {
    try { await socket.close(); } catch { /* closed */ }
  }
};

/**
 * Email the keys. Resolves to what happened; never throws.
 */
export async function sendKeysEmail(env: MailEnv, mail: KeysMail, smtp: SmtpSend = workerSmtpSend): Promise<{ buyer: boolean; owner: boolean; via: string }> {
  const from = isEmail(env.MAIL_FROM) ? env.MAIL_FROM : DEFAULT_FROM;
  const replyTo = isEmail(env.MAIL_REPLY_TO) ? env.MAIL_REPLY_TO : DEFAULT_REPLY_TO;
  const owner = isEmail(env.OWNER_EMAIL) ? env.OWNER_EMAIL : null;
  const buyer = isEmail(mail.to) ? mail.to : null;
  const result = { buyer: false, owner: false, via: "none" };
  const content = keysEmailContent(mail);

  if (buyer && env.GMAIL_USER && env.GMAIL_APP_PASSWORD) {
    try {
      const raw = buildMime({ from, fromName: FROM_NAME, to: buyer, replyTo, ...content, messageId: crypto.randomUUID(), date: new Date() });
      const recipients = owner && owner.toLowerCase() !== buyer.toLowerCase() ? [buyer, owner] : [buyer];
      await smtp({ host: "smtp.gmail.com", port: 465, user: env.GMAIL_USER, pass: env.GMAIL_APP_PASSWORD.replace(/\s+/g, ""), from, recipients, raw });
      return { buyer: true, owner: recipients.length > 1, via: "gmail" };
    } catch (err) {
      console.error("keys email (gmail) failed:", err instanceof Error ? err.message : String(err));
    }
  }

  if (env.EMAIL) {
    const base = { from: { email: from, name: FROM_NAME }, replyTo };
    if (buyer) {
      try {
        await env.EMAIL.send({ ...base, to: buyer, ...content });
        result.buyer = true;
        result.via = "cloudflare";
      } catch (err) {
        // Workers Free: only verified destinations. Expected; the owner copy below still goes.
        console.warn("keys email to buyer not sent:", (err as { code?: string })?.code || (err instanceof Error ? err.message : String(err)));
      }
    }
    if (owner) {
      try {
        await env.EMAIL.send({ ...base, to: owner, ...ownerCopyContent(mail, result.buyer) });
        result.owner = true;
        if (result.via === "none") result.via = "cloudflare";
      } catch (err) {
        console.error("signup copy to owner failed:", (err as { code?: string })?.code || (err instanceof Error ? err.message : String(err)));
      }
    }
  }
  return result;
}
