import { describe, it, expect } from 'vitest';
import { buildMime, keysEmailContent, sendKeysEmail, smtpDialogue, type SmtpMessage } from '../src/mailer';

const MAIL = {
  to: 'asha@example.in', name: 'Asha', businessName: 'Chai Point', phone: '+91 98765 43210',
  activationKey: 'AAAAA-BBBBB-CCCCC-DDDDD-EEEEE', downloadKey: 'DLAAA-BBBBB-CCCCC-DDDDD-EEEEE',
  planLabel: '7-day plan', planNote: 'Your 7 days start when you activate ViperCore.',
};

describe('keys email', () => {
  it('carries both keys, the download link and the plan note, in text and HTML', () => {
    const c = keysEmailContent(MAIL);
    expect(c.subject).toBe('Your ViperCore keys for Chai Point');
    for (const body of [c.text, c.html]) {
      expect(body).toContain(MAIL.activationKey);
      expect(body).toContain(MAIL.downloadKey);
      expect(body).toContain('vipercore.in/download');
      expect(body).toContain('Your 7 days start');
    }
  });

  it('escapes what the customer typed, and keeps line breaks out of the subject', () => {
    const c = keysEmailContent({ ...MAIL, name: '<b>x</b>', businessName: 'Cafe\r\nBcc: evil@example.com' });
    expect(c.html).toContain('&lt;b&gt;x&lt;/b&gt;');
    expect(c.subject).not.toMatch(/[\r\n]/);
  });
});

describe('sendKeysEmail', () => {
  const binding = (refuseBuyer = false) => {
    const sent: any[] = [];
    return {
      sent,
      EMAIL: {
        send: async (m: any) => {
          if (refuseBuyer && m.to === MAIL.to) throw Object.assign(new Error('plan'), { code: 'E_RECIPIENT_PLAN_RESTRICTED' });
          sent.push(m);
          return { messageId: 'x' };
        },
      },
    };
  };

  it('Gmail first: buyer on To, owner on the envelope only (BCC)', async () => {
    const out: SmtpMessage[] = [];
    const b = binding();
    const r = await sendKeysEmail({ GMAIL_USER: 'me@gmail.com', GMAIL_APP_PASSWORD: 'abcd efgh ijkl mnop', OWNER_EMAIL: 'owner@example.in', EMAIL: b.EMAIL }, MAIL, async (m) => { out.push(m); });
    expect(r).toEqual({ buyer: true, owner: true, via: 'gmail' });
    expect(out[0]).toMatchObject({ host: 'smtp.gmail.com', port: 465, user: 'me@gmail.com', pass: 'abcdefghijklmnop', from: 'onboarding@vipercore.in', recipients: ['asha@example.in', 'owner@example.in'] });
    expect(out[0].raw).toContain('From: ViperCore POS Onboarding <onboarding@vipercore.in>');
    expect(out[0].raw).toContain('To: <asha@example.in>');
    expect(out[0].raw).toContain('Reply-To: <support@vipercore.in>');
    expect(out[0].raw).not.toContain('owner@example.in');
    expect(b.sent).toHaveLength(0);
  });

  it('falls back to Cloudflare when Gmail fails', async () => {
    const b = binding();
    const r = await sendKeysEmail({ GMAIL_USER: 'me@gmail.com', GMAIL_APP_PASSWORD: 'x', OWNER_EMAIL: 'owner@example.in', EMAIL: b.EMAIL }, MAIL, async () => { throw new Error('SMTP sign-in failed (535).'); });
    expect(r).toEqual({ buyer: true, owner: true, via: 'cloudflare', gmailError: 'SMTP sign-in failed (535).' });
    expect(b.sent.map((m) => m.to)).toEqual(['asha@example.in', 'owner@example.in']);
  });

  it('free Cloudflare plan: the buyer is refused, the owner still gets the keys and is told so', async () => {
    const b = binding(true);
    const r = await sendKeysEmail({ OWNER_EMAIL: 'owner@example.in', EMAIL: b.EMAIL }, MAIL);
    expect(r).toEqual({ buyer: false, owner: true, via: 'cloudflare' });
    expect(b.sent).toHaveLength(1);
    expect(b.sent[0].to).toBe('owner@example.in');
    expect(b.sent[0].text).toContain(MAIL.activationKey);
    expect(b.sent[0].text).toContain('NOT emailed');
    expect(b.sent[0].text).toContain('asha@example.in');
  });

  it('does nothing, and does not throw, with no transport or a bad address', async () => {
    expect(await sendKeysEmail({}, MAIL)).toEqual({ buyer: false, owner: false, via: 'none' });
    const b = binding();
    expect(await sendKeysEmail({ EMAIL: b.EMAIL }, { ...MAIL, to: 'not-an-email' })).toEqual({ buyer: false, owner: false, via: 'none' });
    expect(b.sent).toHaveLength(0);
  });
});

describe('SMTP conversation', () => {
  function fakeServer(replies: string[]) {
    const received: string[] = [];
    let push!: (s: string) => void;
    const enc = new TextEncoder();
    const dec = new TextDecoder();
    const readable = new ReadableStream<Uint8Array>({
      start(controller) {
        push = (s) => controller.enqueue(enc.encode(s));
        push(replies.shift()!);
      },
    });
    const writable = new WritableStream<Uint8Array>({
      write(chunk) {
        received.push(dec.decode(chunk));
        const next = replies.shift();
        if (next) push(next);
      },
    });
    return { io: { readable, writable }, received };
  }
  const message: SmtpMessage = { host: 'h', port: 465, user: 'me@gmail.com', pass: 'secretpass', from: 'onboarding@vipercore.in', recipients: ['a@example.in', 'b@example.in'], raw: 'Subject: hi\r\n\r\nline one\r\n.starts with a dot\r\n' };

  it('signs in, names every recipient, dot-stuffs the body and quits', async () => {
    const { io, received } = fakeServer(['220 ready\r\n', '250-smtp.gmail.com\r\n250 AUTH LOGIN\r\n', '334 VXNlcm5hbWU6\r\n', '334 UGFzc3dvcmQ6\r\n', '235 ok\r\n', '250 ok\r\n', '250 ok\r\n', '250 ok\r\n', '354 go\r\n', '250 queued\r\n']);
    await smtpDialogue(io, message);
    expect(received[0]).toBe('EHLO vipercore.in\r\n');
    expect(received[1]).toBe('AUTH LOGIN\r\n');
    expect(received[2]).toBe(`${btoa('me@gmail.com')}\r\n`);
    expect(received[3]).toBe(`${btoa('secretpass')}\r\n`);
    expect(received.slice(4, 8)).toEqual(['MAIL FROM:<onboarding@vipercore.in>\r\n', 'RCPT TO:<a@example.in>\r\n', 'RCPT TO:<b@example.in>\r\n', 'DATA\r\n']);
    expect(received[8]).toContain('\r\n..starts with a dot\r\n');
    expect(received[8].endsWith('\r\n.\r\n')).toBe(true);
    expect(received[9]).toBe('QUIT\r\n');
  });

  it('stops at a refused sign-in without sending the message, and does not leak the password', async () => {
    const { io, received } = fakeServer(['220 ready\r\n', '250 ok\r\n', '334 u\r\n', '334 p\r\n', '535 bad credentials\r\n']);
    const err = await smtpDialogue(io, message).catch((e) => e as Error);
    expect(err.message).toBe('SMTP sign-in failed (535).');
    expect(err.message).not.toContain('secretpass');
    expect(received.some((r) => r.startsWith('MAIL FROM'))).toBe(false);
  });
});

describe('buildMime', () => {
  it('is a two-part message with an encoded subject', () => {
    const raw = buildMime({ from: 'onboarding@vipercore.in', fromName: 'ViperCore', to: 'a@example.in', replyTo: 'support@vipercore.in', subject: 'Your keys ₹', text: 'plain', html: '<p>html</p>', messageId: 'abc-123', date: new Date('2026-12-12T10:00:00Z') });
    expect(raw).toContain('Subject: =?UTF-8?B?');
    expect(raw).toContain('Content-Type: multipart/alternative; boundary="vc_abc123"');
    expect(raw.split('--vc_abc123').length).toBe(4);
    expect(raw).toContain(btoa('plain'));
    expect(raw).toContain('Message-ID: <abc-123@vipercore.in>');
  });
});
