import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import rateLimit from 'express-rate-limit';
import { AuthService } from '../services/auth.service';
import { validate } from '../middleware/validate';
import { authRequired } from '../middleware/auth';
import { pool, withTransaction } from '../db/pool';
import bcrypt from 'bcrypt';
import { consumeResetCode, EmailCooldownError, emailConfigured, ensureEmailCodesTable, registrationCodePending, sendEmailCode, withRegistrationCode } from './verify.routes';
import { verifyToken } from '../utils/jwt';
import { verifyCode } from '../services/verify-code.service';
import { ValidationError } from '../utils/errors';

// 登录/注册/验证码防暴力破解：每 IP 每分钟最多 10 次
const authRateLimit = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { code: 42900, message: '操作太频繁，请一分钟后再试', data: null },
});

const router = Router();

// ----------------------------------------------------------------
// Zod 校验 Schema
// ----------------------------------------------------------------

/** 注册请求体校验 */
const registerSchema = z.object({
  verify_code: z.string().regex(/^\d{6}$/, '验证码必须为6位数字'),
  nickname: z.string().min(1, '昵称不能为空').max(20, '昵称不能超过20个字符'),
  email: z.string().email('邮箱格式不正确'),
  password: z.string().min(6, '密码不能少于6个字符').max(32, '密码不能超过32个字符'),
  student_id: z.string().optional(),
  campus_id: z.coerce.number().int().positive('请选择所属校区'),
  department: z.string().max(100, '院系名称过长').optional(),
  qq_email: z.string().email('QQ邮箱格式不正确').optional().or(z.literal('')),
});

/** 登录请求体校验 */
const loginSchema = z.object({
  email: z.union([z.literal('admin'), z.string().email('账号或邮箱格式不正确')]),
  password: z.string().min(1, '密码不能为空').max(128, '密码过长'),
});

/** 邮箱验证请求体校验 */
const verifyEmailSchema = z.object({
  code: z.string().length(6, '验证码必须为6位'),
});

// ----------------------------------------------------------------
// 路由处理函数
// ----------------------------------------------------------------

/**
 * GET /auth/bootstrap — 吉林大学版初始化配置
 * 权限：无需登录
 */
router.get(
  '/bootstrap',
  async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const schoolResult = await pool.query(
        `SELECT id, code, name
         FROM schools
         WHERE is_active = 1
         ORDER BY id ASC
         LIMIT 1`
      );
      const school = schoolResult.rows[0] || null;

      // 全部学校（含只挂列表、暂不开放注册的），供注册页学校选择器展示状态。
      // 是否开放注册只看 schools.registration_open：校区启用与否只决定组局能不能用，
      // 吉林体育学院的校区是启用的（给内测账号组局），但注册开关仍关着。
      const schoolsResult = await pool.query(
        `SELECT s.id, s.code, s.name, s.registration_open AS registration_open
         FROM schools s
         WHERE s.is_active = 1
         ORDER BY s.id ASC`
      );
      const schools = schoolsResult.rows.map((row: any) => ({
        id: Number(row.id),
        code: row.code,
        name: row.name,
        registration_open: Number(row.registration_open ?? 0) !== 0,
      }));

      const campusesResult = await pool.query(
        `SELECT id, school_id, code, name
         FROM campuses
         WHERE is_active = 1
         ORDER BY id ASC`
      );

      const venuesResult = await pool.query(
        `SELECT id, school_id, campus_id, name, sport_types
         FROM venues
         WHERE is_active = 1
         ORDER BY campus_id ASC, id ASC`
      );

      res.json({
        code: 0,
        message: 'success',
        data: {
          school,
          schools,
          campuses: campusesResult.rows,
          venues: venuesResult.rows,
        },
      });
    } catch (err) {
      next(err);
    }
  }
);

/**
 * POST /auth/register — 用户注册
 * 权限：无需登录
 */
router.post(
  '/register',
  authRateLimit,
  validate(registerSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const result = await withRegistrationCode(req.body.email, () => AuthService.register(req.body));
      res.status(201).json({
        code: 0,
        message: '注册成功',
        data: result,
      });
    } catch (err) {
      if (err instanceof EmailCooldownError) {
        res.status(429).json({ code: 42901, message: '验证码尚未生效，请稍后重试', data: null });
        return;
      }
      next(err);
    }
  }
);

/**
 * POST /auth/login — 用户登录
 * 权限：无需登录
 */
router.post(
  '/login',
  authRateLimit,
  validate(loginSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const result = await AuthService.login(req.body);
      res.json({
        code: 0,
        message: '登录成功',
        data: result,
      });
    } catch (err) {
      next(err);
    }
  }
);

const recoveryEmail = z.string().trim().email('邮箱格式不正确').transform(email => email.toLowerCase());
const forgotPasswordSchema = z.object({ email: recoveryEmail });
const resetPasswordSchema = z.object({
  email: recoveryEmail,
  code: z.string().regex(/^\d{6}$/, '验证码必须为6位数字'),
  password: registerSchema.shape.password,
});

router.post('/forgot-password', authRateLimit, validate(forgotPasswordSchema), async (req, res, next) => {
  try {
    if (!emailConfigured()) {
      res.status(503).json({ code: 50002, message: '邮件服务未配置，请联系管理员', data: null });
      return;
    }
    const { email } = req.body;
    const { rows } = await pool.query('SELECT id FROM users WHERE email=$1 AND email_verified=1', [email]);
    if (rows.length) {
      try {
        await sendEmailCode(email, 'reset');
      } catch {
        // A provider failure or account-specific cooldown must not reveal account existence.
      }
    }
    res.status(202).json({ code: 0, message: '如果该邮箱已验证，你将收到重置验证码', data: null });
  } catch (error) {
    next(error);
  }
});

router.post('/reset-password', authRateLimit, validate(resetPasswordSchema), async (req, res, next) => {
  try {
    const { email, code, password } = req.body;
    await ensureEmailCodesTable();
    const passwordHash = await bcrypt.hash(password, 10);
    const changed = await withTransaction(async db => {
      const { rows } = await db.query('SELECT id FROM users WHERE email=$1 AND email_verified=1', [email]);
      if (!rows.length || !await consumeResetCode(db, email, code)) return false;
      const { id } = rows[0];
      await db.query("UPDATE users SET password_hash=$1, updated_at=datetime('now') WHERE id=$2", [passwordHash, id]);
      const cutoff = Date.now();
      await db.query(
        `INSERT INTO email_codes(email,code_hash,expires_at,attempts,last_sent_at) VALUES($1,'',$2,0,$3)
         ON CONFLICT(email) DO UPDATE SET expires_at=$2,last_sent_at=$3`,
        [`session-cutoff:${id}`, Number.MAX_SAFE_INTEGER, cutoff],
      );
      return true;
    });
    if (!changed) throw new ValidationError('验证码错误或已过期');
    res.json({ code: 0, message: '密码已重置，请重新登录', data: null });
  } catch (error) {
    next(error);
  }
});

const checkSessionCutoff = async (req: Request, res: Response, next: NextFunction) => {
  try {
    await ensureEmailCodesTable();
    const { rows } = await pool.query('SELECT last_sent_at FROM email_codes WHERE email=$1', [`session-cutoff:${req.user!.id}`]);
    const { iat } = verifyToken(req.headers.authorization!.slice(7));
    if (rows.length && (iat ?? 0) <= Math.floor(Number(rows[0].last_sent_at) / 1000)) {
      res.status(401).json({ code: 40103, message: '会话已失效，请重新登录', data: null });
      return;
    }
    next();
  } catch (error) {
    next(error);
  }
};

/**
 * POST /auth/verify-email — 验证校园邮箱
 * 权限：需登录
 * 校验通过 verify-code.service 发送到该用户邮箱的验证码
 */
router.post(
  '/verify-email',
  authRequired,
  checkSessionCutoff,
  validate(verifyEmailSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!req.user) {
        res.status(401).json({ code: 40101, message: '未登录', data: null });
        return;
      }
      // 真正校验验证码：code 以用户邮箱为 key 存储在 verify-code.service
      const valid = !registrationCodePending(req.user.email) && await verifyCode(req.user.email, req.body.code);
      if (!valid) {
        throw new ValidationError('验证码错误或已过期');
      }
      const session = await AuthService.verifyEmail(req.user.id);
      res.json({
        code: 0,
        message: '邮箱验证成功',
        data: { verified: true, ...session },
      });
    } catch (err) {
      next(err);
    }
  }
);

/**
 * POST /refresh-token — 刷新 Token
 * 权限：需登录
 */
router.post(
  '/refresh-token',
  authRequired,
  checkSessionCutoff,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!req.user) {
        res.status(401).json({ code: 40101, message: '未登录', data: null });
        return;
      }
      const token = await AuthService.refreshToken(req.user.id);
      res.json({
        code: 0,
        message: 'Token 刷新成功',
        data: { token },
      });
    } catch (err) {
      next(err);
    }
  }
);

export default router;
