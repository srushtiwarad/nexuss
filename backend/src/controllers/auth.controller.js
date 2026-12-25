// ============================================================
// nexus/backend/src/controllers/auth.controller.js
// PostgreSQL-compatible authentication controller
// ============================================================

const bcrypt = require('bcryptjs');
const { v4: uuidv4 } = require('uuid');
const crypto = require('crypto');
const { body, validationResult } = require('express-validator');
const { query } = require('../config/database');
const {
  signAccessToken,
  signRefreshToken,
  blacklistToken
} = require('../middleware/auth.middleware');
const { AppError } = require('../middleware/errorHandler');
const emailService = require('../services/email.service');
const { processPendingInvitations } = require('../services/team.service');
const logger = require('../utils/logger');

const SALT_ROUNDS = 12;
const CLIENT_URL = process.env.FRONTEND_URL || 'http://localhost:5173';

function normalizeEmailValue(email) {
  return String(email || '').trim().toLowerCase();
}

function formatValidationError(errors) {
  const msgs = errors.array().map((e) => e.msg);
  return msgs.length > 0 ? msgs[0] : 'Validation failed';
}

// ── Validators ───────────────────────────────────────────────
const registerValidators = [
  body('email').trim().toLowerCase().isEmail().withMessage('Please enter a valid email address'),
  body('password')
    .isLength({ min: 8 }).withMessage('Password must be at least 8 characters long')
    .matches(/[A-Z]/).withMessage('Password must include at least one uppercase letter')
    .matches(/[0-9]/).withMessage('Password must include at least one number'),
  body('fullName').trim().isLength({ min: 2, max: 100 }).withMessage('Full name must be between 2 and 100 characters'),
];

const loginValidators = [
  body('email').trim().toLowerCase().isEmail().withMessage('Please enter a valid email address'),
  body('password').notEmpty().withMessage('Password is required'),
];

const resetPasswordValidators = [
  body('token').notEmpty().withMessage('Reset token is required'),
  body('password')
    .isLength({ min: 8 }).withMessage('Password must be at least 8 characters long')
    .matches(/[A-Z]/).withMessage('Password must include at least one uppercase letter')
    .matches(/[0-9]/).withMessage('Password must include at least one number'),
];

// ── Helper: Create Session + Tokens ──────────────────────────
async function createSessionAndTokens(req, user) {
  const jti = uuidv4();

  const payload = {
    sub: user.id,
    role: user.role || 'user',
    jti
  };

  const accessToken = signAccessToken(payload);
  const refreshToken = signRefreshToken(payload);

  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

  await query(
    `INSERT INTO sessions
     (id, user_id, refresh_token, jti, ip_address, user_agent, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      uuidv4(),
      user.id,
      refreshToken,
      jti,
      req.ip || null,
      req.headers?.['user-agent']?.slice(0, 500) || null,
      expiresAt
    ]
  );

  return { accessToken, refreshToken };
}

function serializeUser(user) {
  return {
    id: user.id,
    email: user.email,
    fullName: user.full_name,
    role: user.role,
    avatarUrl: user.avatar_url || undefined,
    bio: user.bio || undefined,
    emailVerified: !!user.email_verified,
  };
}

// ── REGISTER ────────────────────────────────────────────────
async function register(req, res, next) {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw new AppError(formatValidationError(errors), 422);

    const email = normalizeEmailValue(req.body.email);
    const { password, fullName } = req.body;

    const existing = await query('SELECT id FROM users WHERE LOWER(email) = $1', [email]);
    if (existing.rows.length > 0) {
      throw new AppError('Email already registered', 409);
    }

    const hash = await bcrypt.hash(password, SALT_ROUNDS);
    const userId = uuidv4();
    const verifyToken = crypto.randomBytes(32).toString('hex');
    const verifyExpires = new Date(Date.now() + 24 * 60 * 60 * 1000);

    await query(
      `INSERT INTO users
       (id, email, password_hash, full_name, email_verify_token, email_verify_expires)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [userId, email, hash, fullName.trim(), verifyToken, verifyExpires]
    );

    try {
      await emailService.sendVerificationEmail({ to: email, fullName: fullName.trim(), verifyToken });
    } catch (err) {
      // Avoid leaving an unverified orphan row if email delivery fails so the user can retry
      await query('DELETE FROM users WHERE id = $1', [userId]).catch(() => {});
      logger.error(`Registration email failed for ${email}: ${err.message}`);
      throw new AppError('Could not send verification email. Please try again later.', 500);
    }

    await processPendingInvitations(userId, email);

    res.status(201).json({
      message: 'Registration successful. Please verify your email before signing in.'
    });
  } catch (err) { next(err); }
}

// ── LOGIN ───────────────────────────────────────────────────
const DUMMY_PASSWORD_HASH = '$2a$12$GUekbcP3LxTuDd1wPi7pEecinWMS9IhTgmdTA2rZvM5HGYJ0EDpbC';

async function login(req, res, next) {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw new AppError(formatValidationError(errors), 422);

    const email = normalizeEmailValue(req.body.email);
    const { password } = req.body;

    const users = await query(
      `SELECT * FROM users WHERE LOWER(email) = $1 LIMIT 1`,
      [email]
    );

    if (!users || !users.rows || users.rows.length === 0) {
      await bcrypt.compare(password, DUMMY_PASSWORD_HASH);
      throw new AppError('Invalid credentials', 401);
    }

    const user = users.rows[0];

    if (!user || !user.password_hash) {
      await bcrypt.compare(password, DUMMY_PASSWORD_HASH);
      throw new AppError('Invalid credentials', 401);
    }

    const valid = await bcrypt.compare(password, user.password_hash);
    if (!valid) throw new AppError('Invalid credentials', 401);

    if (user.is_suspended) {
      throw new AppError('Account suspended', 403);
    }

    if (user.email_verified === false) {
      throw new AppError('Verify your email first', 403);
    }

    await query(
      'UPDATE users SET last_login_at = NOW() WHERE id = $1',
      [user.id]
    );

    const tokens = await createSessionAndTokens(req, user);

    res.json({
      user: serializeUser(user),
      ...tokens
    });
  } catch (err) {
    if (!err.isOperational) {
      logger.error(`LOGIN ERROR: ${err.message}`);
    }
    next(err);
  }
}

// ── OAUTH USER HELPER ───────────────────────────────────────
async function findOrCreateOAuthUser({ provider, providerId, email, fullName, avatarUrl }) {
  const idColumn = provider === 'google' ? 'google_id' : 'github_id';
  const normalizedEmail = normalizeEmailValue(email);

  let result = await query(`SELECT * FROM users WHERE ${idColumn} = $1 LIMIT 1`, [providerId]);
  let user = result.rows[0];

  if (!user && normalizedEmail) {
    result = await query('SELECT * FROM users WHERE LOWER(email) = $1 LIMIT 1', [normalizedEmail]);
    user = result.rows[0];
  }

  if (user) {
    if (user.is_suspended) {
      throw new AppError('Account suspended', 403);
    }
    const updated = await query(
      `UPDATE users
       SET ${idColumn} = COALESCE(${idColumn}, $1),
           avatar_url = COALESCE(avatar_url, $2),
           email_verified = TRUE,
           last_login_at = NOW()
       WHERE id = $3
       RETURNING *`,
      [providerId, avatarUrl || null, user.id]
    );
    return updated.rows[0];
  }

  const userId = uuidv4();
  const randomPassword = crypto.randomBytes(24).toString('hex');
  const hashedPassword = await bcrypt.hash(randomPassword, SALT_ROUNDS);

  const created = await query(
    `INSERT INTO users (id, email, password_hash, full_name, avatar_url, email_verified, ${idColumn}, last_login_at)
     VALUES ($1, $2, $3, $4, $5, TRUE, $6, NOW())
     RETURNING *`,
    [userId, normalizedEmail, hashedPassword, fullName || normalizedEmail, avatarUrl || null, providerId]
  );

  return created.rows[0];
}

// ── GOOGLE CALLBACK ─────────────────────────────────────────
async function googleCallback(req, res) {
  try {
    const profile = req.user;
    if (!profile) return res.redirect(`${CLIENT_URL}/login?error=auth_failed`);

    const email = profile.emails?.[0]?.value;
    if (!email) return res.redirect(`${CLIENT_URL}/login?error=no_email`);

    const user = await findOrCreateOAuthUser({
      provider: 'google',
      providerId: String(profile.id),
      email,
      fullName: profile.displayName || email.split('@')[0],
      avatarUrl: profile.photos?.[0]?.value || null,
    });

    await processPendingInvitations(user.id, user.email);
    const tokens = await createSessionAndTokens(req, user);

    return res.redirect(`${CLIENT_URL}/oauth-success?access=${encodeURIComponent(tokens.accessToken)}&refresh=${encodeURIComponent(tokens.refreshToken)}`);
  } catch (err) {
    logger.error('Google Callback Error:', err.message);
    if (err.statusCode === 403) return res.redirect(`${CLIENT_URL}/login?error=suspended`);
    return res.redirect(`${CLIENT_URL}/login?error=server_error`);
  }
}

// ── GITHUB CALLBACK ─────────────────────────────────────────
async function githubCallback(req, res) {
  try {
    const profile = req.user;
    if (!profile) return res.redirect(`${CLIENT_URL}/login?error=auth_failed`);

    const email = profile.emails?.[0]?.value || `${profile.username || profile.id}@github.com`;

    const user = await findOrCreateOAuthUser({
      provider: 'github',
      providerId: String(profile.id),
      email,
      fullName: profile.displayName || profile.username || email.split('@')[0],
      avatarUrl: profile.photos?.[0]?.value || null,
    });

    await processPendingInvitations(user.id, user.email);
    const tokens = await createSessionAndTokens(req, user);

    return res.redirect(`${CLIENT_URL}/oauth-success?access=${encodeURIComponent(tokens.accessToken)}&refresh=${encodeURIComponent(tokens.refreshToken)}`);
  } catch (err) {
    logger.error('GitHub Callback Error:', err.message);
    if (err.statusCode === 403) return res.redirect(`${CLIENT_URL}/login?error=suspended`);
    return res.redirect(`${CLIENT_URL}/login?error=server_error`);
  }
}

// ── LOGOUT ──────────────────────────────────────────────────
async function logout(req, res, next) {
  try {
    if (req.tokenJTI) {
      await blacklistToken(req.tokenJTI, 900);
      await query('UPDATE sessions SET is_revoked = TRUE WHERE jti = $1', [req.tokenJTI]);
    }
    res.json({ message: 'Logged out' });
  } catch (err) { next(err); }
}

// ── LOGOUT ALL ──────────────────────────────────────────────
async function logoutAll(req, res, next) {
  try {
    const userId = req.user?.id;
    if (!userId) throw new AppError('Unauthorized', 401);

    await query('UPDATE sessions SET is_revoked = TRUE WHERE user_id = $1', [userId]);

    if (req.tokenJTI) {
      await blacklistToken(req.tokenJTI, 900);
    }

    res.json({ message: 'All sessions revoked' });
  } catch (err) {
    next(err);
  }
}

// ── SESSIONS ────────────────────────────────────────────────
async function getSessions(req, res, next) {
  try {
    const result = await query(
      `SELECT id, ip_address, user_agent, jti, created_at, expires_at
       FROM sessions
       WHERE user_id = $1 AND is_revoked = FALSE AND expires_at > NOW()
       ORDER BY created_at DESC`,
      [req.user.id]
    );
    res.json(result.rows.map((s) => ({
      id: s.id,
      ip_address: s.ip_address,
      user_agent: s.user_agent,
      created_at: s.created_at,
      expires_at: s.expires_at,
      current: s.jti === req.tokenJTI,
    })));
  } catch (err) { next(err); }
}

async function revokeSession(req, res, next) {
  try {
    const { id } = req.params;
    const result = await query(
      `UPDATE sessions SET is_revoked = TRUE
       WHERE id = $1 AND user_id = $2
       RETURNING jti`,
      [id, req.user.id]
    );
    if (result.rows.length === 0) throw new AppError('Session not found', 404);
    await blacklistToken(result.rows[0].jti, 900);
    res.json({ message: 'Session revoked' });
  } catch (err) { next(err); }
}

// ── ME ──────────────────────────────────────────────────────
async function me(req, res) {
  res.json(req.user);
}

// ── VERIFY EMAIL ────────────────────────────────────────────
async function verifyEmail(req, res, next) {
  try {
    const { token } = req.query;
    if (!token) throw new AppError('Verification token required', 400);

    const result = await query(
      `SELECT * FROM users WHERE email_verify_token = $1 AND email_verify_expires > NOW()`,
      [token]
    );

    if (!result.rows || result.rows.length === 0) {
      throw new AppError('Invalid or expired verification token', 400);
    }

    const user = result.rows[0];

    await query(
      `UPDATE users SET email_verified = TRUE, email_verify_token = NULL, email_verify_expires = NULL WHERE id = $1`,
      [user.id]
    );

    res.json({ message: 'Email verified successfully' });
  } catch (err) {
    next(err);
  }
}

// ── RESEND VERIFICATION ─────────────────────────────────────
async function resendVerification(req, res, next) {
  try {
    const email = normalizeEmailValue(req.body.email);
    if (!email) throw new AppError('Email required', 400);

    const result = await query('SELECT * FROM users WHERE LOWER(email) = $1 LIMIT 1', [email]);
    if (!result.rows || result.rows.length === 0) {
      throw new AppError('User not found', 404);
    }

    const user = result.rows[0];
    if (user.email_verified === true) {
      throw new AppError('Email already verified', 400);
    }

    const verifyToken = crypto.randomBytes(32).toString('hex');
    const verifyExpires = new Date(Date.now() + 24 * 60 * 60 * 1000);

    await query(
      `UPDATE users SET email_verify_token = $1, email_verify_expires = $2 WHERE id = $3`,
      [verifyToken, verifyExpires, user.id]
    );

    try {
      await emailService.sendVerificationEmail({ to: user.email, fullName: user.full_name, verifyToken });
    } catch (err) {
      logger.error(`Resend verification failed for ${user.email}: ${err.message}`);
      throw new AppError('Could not resend verification email. Please try again later.', 500);
    }

    res.json({ message: 'Verification email sent' });
  } catch (err) {
    next(err);
  }
}

// ── FORGOT PASSWORD ─────────────────────────────────────────
async function forgotPassword(req, res, next) {
  try {
    const email = normalizeEmailValue(req.body.email);
    if (!email) throw new AppError('Email required', 400);

    const result = await query('SELECT id, email, full_name, is_suspended FROM users WHERE LOWER(email) = $1 LIMIT 1', [email]);
    if (result.rows.length > 0 && !result.rows[0].is_suspended) {
      const user = result.rows[0];
      const resetToken = crypto.randomBytes(32).toString('hex');
      const resetExpires = new Date(Date.now() + 60 * 60 * 1000);

      await query(
        `UPDATE users SET password_reset_token = $1, password_reset_expires = $2 WHERE id = $3`,
        [resetToken, resetExpires, user.id]
      );

      try {
        await emailService.sendPasswordResetEmail({ to: user.email, fullName: user.full_name, resetToken });
      } catch (err) {
        logger.error(`Password reset email failed for ${user.email}: ${err.message}`);
      }
    }

    // Always return 200 to prevent account enumeration
    res.json({ message: 'If that email is registered, a password reset link has been sent.' });
  } catch (err) {
    next(err);
  }
}

// ── RESET PASSWORD ──────────────────────────────────────────
async function resetPassword(req, res, next) {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw new AppError(formatValidationError(errors), 422);

    const { token, password } = req.body;
    const result = await query(
      `SELECT id FROM users WHERE password_reset_token = $1 AND password_reset_expires > NOW() LIMIT 1`,
      [token]
    );

    if (result.rows.length === 0) {
      throw new AppError('Invalid or expired password reset token', 400);
    }

    const userId = result.rows[0].id;
    const hash = await bcrypt.hash(password, SALT_ROUNDS);

    await query(
      `UPDATE users
       SET password_hash = $1, password_reset_token = NULL, password_reset_expires = NULL
       WHERE id = $2`,
      [hash, userId]
    );

    // Revoke existing sessions after password reset
    await query('UPDATE sessions SET is_revoked = TRUE WHERE user_id = $1', [userId]);

    res.json({ message: 'Password reset successfully. You can now sign in.' });
  } catch (err) {
    next(err);
  }
}

// ── EXPORTS ─────────────────────────────────────────────────
module.exports = {
  register,
  login,
  logout,
  logoutAll,
  getSessions,
  revokeSession,
  me,
  verifyEmail,
  resendVerification,
  forgotPassword,
  resetPassword,
  googleCallback,
  githubCallback,
  registerValidators,
  loginValidators,
  resetPasswordValidators,
};
