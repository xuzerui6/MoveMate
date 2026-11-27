import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { createHmac, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { isAllowedEmail, createCode, verifyCode, SEND_COOLDOWN_MS } from '../services/verify-code.service';
import { sendVerificationCode } from '../services/email.service';
import { config } from '../config';
import { pool, withTransaction, PoolClient } from '../db/pool';

const router = Router();
const codeLifetime = 5 * 60_000;
const pendingRegistrations = new Set<string>();
const activeRegistrations = new Map<string, number>();
const emailSchema = z.string().email();

export async function withRegistrationCode<T>(email: string, operation: () => Promise<T>): Promise<T> {
  if (usesDatabaseCodes()) return operation();
  const key = email.trim().toLowerCase();
  if (pendingRegistrations.has(key)) throw new EmailCooldownError();
  activeRegistrations.set(key, (activeRegistrations.get(key) ?? 0) + 1);
  try {
    return await operation();
  } finally {
    const remaining = (activeRegistrations.get(key) ?? 1) - 1;
    if (remaining) activeRegistrations.set(key, remaining);
    else activeRegistrations.delete(key);
  }
}

export class EmailCooldownError extends Error {}

export function emailConfigured(): boolean {
  return process.env.CLOUDFLARE === '1'
    ? Boolean(process.env.RESEND_API_KEY?.trim())
    : Boolean(config.smtp.user && config.smtp.pass);
}

function usesDatabaseCodes(): boolean {
  return process.env.CLOUDFLARE === '1' || Boolean(process.env.TURSO_DATABASE_URL);
}

export async function ensureEmailCodesTable(): Promise<void> {
  if (!usesDatabaseCodes()) {
    await pool.query(`CREATE TABLE IF NOT EXISTS email_codes (
      email TEXT PRIMARY KEY, code_hash TEXT NOT NULL, expires_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0, last_sent_at INTEGER NOT NULL
    )`);
  }
}

function hashCode(key: string, code: string): string {
  return createHmac('sha256', config.jwt.secret).update(key + '\0' + code).digest('hex');
}

export async function sendEmailCode(email: string, purpose: 'registration' | 'reset'): Promise<void> {
  if (purpose === 'registration' && !usesDatabaseCodes()) {
    // Local AuthService and the legacy verification endpoint share the in-memory store.
    if (pendingRegistrations.has(email) || activeRegistrations.has(email)) throw new EmailCooldownError();
    pendingRegistrations.add(email);
    let code: string | undefined;
    try {
      try {
        code = await createCode(email);
      } catch (error) {
        if (error instanceof Error && error.message.includes('发送过于频繁')) throw new EmailCooldownError();
        throw error;
      }
      await sendVerificationCode(email, code);
    } catch (error) {
      if (code) await verifyCode(email, code);
      throw error;
    } finally {
      pendingRegistrations.delete(email);
    }
    return;
  }

  const key = purpose === 'registration' ? email : `reset:${email}`;
  const pendingKey = `pending:${key}`;
  const reservation = randomUUID();
  const code = String(randomInt(100000, 1000000));

  await ensureEmailCodesTable();
  await withTransaction(async db => {
    const now = Date.now();
    await db.query('DELETE FROM email_codes WHERE expires_at < $1', [now]);
    const { rows } = await db.query(
      'SELECT email FROM email_codes WHERE (email=$1 AND last_sent_at>$3) OR email=$2',
      [key, pendingKey, now - SEND_COOLDOWN_MS],
    );
    if (rows.length) throw new EmailCooldownError();
    await db.query(
      'INSERT INTO email_codes(email,code_hash,expires_at,attempts,last_sent_at) VALUES($1,$2,$3,0,$4)',
      [pendingKey, reservation, now + codeLifetime, now],
    );
  });

  try {
    await sendVerificationCode(email, code);
    await withTransaction(async db => {
      const removed = await db.query('DELETE FROM email_codes WHERE email=$1 AND code_hash=$2', [pendingKey, reservation]);
      if (!removed.rowCount) throw new Error('验证码发送已超时');
      const now = Date.now();
      await db.query(
        `INSERT INTO email_codes(email,code_hash,expires_at,attempts,last_sent_at) VALUES($1,$2,$3,0,$4)
         ON CONFLICT(email) DO UPDATE SET code_hash=$2,expires_at=$3,attempts=0,last_sent_at=$4`,
        [key, hashCode(key, code), now + codeLifetime, now],
      );
    });
  } catch (error) {
    await pool.query('DELETE FROM email_codes WHERE email=$1 AND code_hash=$2', [pendingKey, reservation]);
    throw error;
  }
}

export function registrationCodePending(email: string): boolean {
  return pendingRegistrations.has(email.trim().toLowerCase());
}

export async function consumeResetCode(db: PoolClient, email: string, code: string): Promise<boolean> {
  const key = `reset:${email}`;
  const { rows } = await db.query('SELECT * FROM email_codes WHERE email=$1', [key]);
  const entry = rows[0];
  if (!entry || Number(entry.expires_at) <= Date.now() || Number(entry.attempts) >= 5) return false;

  const actual = Buffer.from(hashCode(key, code), 'hex');
  const expected = Buffer.from(entry.code_hash, 'hex');
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    await db.query('UPDATE email_codes SET attempts=attempts+1 WHERE email=$1', [key]);
    return false;
  }
  const consumed = await db.query('DELETE FROM email_codes WHERE email=$1 AND code_hash=$2', [key, entry.code_hash]);
  return consumed.rowCount === 1;
}

const sendRateLimit = rateLimit({
  windowMs: 60_000,
  max: 3,
  standardHeaders: true,
  legacyHeaders: false,
  message: { code: 42900, message: '验证码发送太频繁，请一分钟后再试', data: null },
});

router.post('/send', sendRateLimit, async (req, res) => {
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  if (!emailSchema.safeParse(email).success) {
    res.status(400).json({ code: 40001, message: '请提供邮箱地址', data: null });
    return;
  }
  if (!isAllowedEmail(email)) {
    res.status(400).json({ code: 40002, message: '仅支持校园邮箱注册（@mails.jlu.edu.cn 或 @jlu.edu.cn）', data: null });
    return;
  }
  if (!emailConfigured()) {
    res.status(500).json({ code: 50002, message: '邮件服务未配置，请联系管理员', data: null });
    return;
  }
  try {
    await sendEmailCode(email, 'registration');
    res.json({ code: 0, message: '验证码已发送', data: { email } });
  } catch (error) {
    if (error instanceof EmailCooldownError) {
      res.status(429).json({ code: 42901, message: '验证码发送太频繁，请稍后重试', data: null });
      return;
    }
    res.status(500).json({ code: 50001, message: '发送失败，请稍后重试', data: null });
  }
});

router.post('/check', async (req, res, next) => {
  const { email, code } = req.body ?? {};
  if (typeof email !== 'string' || typeof code !== 'string' || !/^\d{6}$/.test(code)) {
    res.status(400).json({ code: 40001, message: '请提供邮箱和验证码', data: null });
    return;
  }
  try {
    const key = email.trim().toLowerCase();
    if (!emailSchema.safeParse(key).success || !isAllowedEmail(key) || registrationCodePending(key) || !await verifyCode(key, code)) {
      res.status(400).json({ code: 40003, message: '验证码错误或已过期', data: null });
      return;
    }
    res.json({ code: 0, message: '验证通过', data: { email } });
  } catch (error) {
    next(error);
  }
});

export default router;
