import { Router, type Request, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { supabase } from '../db/supabase.js';

export const authRouter = Router();

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 40,
  standardHeaders: true,
  legacyHeaders: false,
  validate: false,
  keyGenerator: (req) => {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    return `login:${req.ip || 'unknown'}:${email}`;
  },
  message: { error: 'Too many login attempts for this account. Please try again in 15 minutes.' },
});



const loginSchema = z.object({
  email: z.string().email('Valid email is required'),
  password: z.string().min(1, 'Password is required'),
});

const refreshSchema = z.object({
  refreshToken: z.string().min(10, 'refreshToken is required'),
});

let warnedServiceKeyFallback = false;

function getSupabaseAuthConfig() {
  const url = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
  const anonKey = process.env.SUPABASE_ANON_KEY || '';
  if (!anonKey && !warnedServiceKeyFallback && process.env.NODE_ENV !== 'test') {
    warnedServiceKeyFallback = true;
    console.warn('⚠️ [auth] SUPABASE_ANON_KEY not set — falling back to service key for /auth/v1/token.');
  }
  const apiKey =
    anonKey ||
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.SUPABASE_SERVICE_KEY ||
    '';
  return { url, apiKey };
}

authRouter.post('/login', loginLimiter, async (req: Request, res: Response) => {
  const parsed = loginSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Valid email and password are required' });
    return;
  }

  const { url, apiKey } = getSupabaseAuthConfig();
  if (!url || !apiKey) {
    res.status(500).json({ error: 'Supabase auth configuration is missing' });
    return;
  }

  try {
    const authRes = await fetch(`${url}/auth/v1/token?grant_type=password`, {
      method: 'POST',
      headers: {
        apikey: apiKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        email: parsed.data.email.trim(),
        password: parsed.data.password,
      }),
    });

    const authJson: any = await authRes.json().catch(() => ({}));
    if (!authRes.ok || !authJson?.access_token || !authJson?.user?.id) {
      res.status(401).json({
        error: authJson?.error_description || authJson?.msg || 'Invalid email or password',
      });
      return;
    }

    const { data: staffRow, error: staffError } = await supabase
      .from('staff_users')
      .select('id, email, full_name, role, branch, is_active')
      .eq('id', authJson.user.id)
      .maybeSingle();

    if (staffError || !staffRow || !staffRow.is_active) {
      res.status(403).json({ error: 'Your account is not active in staff_users' });
      return;
    }

    res.json({
      accessToken: authJson.access_token,
      refreshToken: authJson.refresh_token,
      expiresAt: authJson.expires_at ?? null,
      staff: {
        id: staffRow.id,
        email: staffRow.email,
        fullName: staffRow.full_name,
        role: staffRow.role,
        branch: staffRow.branch || 'All',
      },
    });
  } catch (err) {
    console.error('❌ [POST /auth/login] Error:', err);
    res.status(500).json({ error: 'Login failed' });
  }
});

authRouter.post('/refresh', async (req: Request, res: Response) => {
  const parsed = refreshSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'refreshToken is required' });
    return;
  }

  const { url, apiKey } = getSupabaseAuthConfig();
  if (!url || !apiKey) {
    res.status(500).json({ error: 'Supabase auth configuration is missing' });
    return;
  }

  try {
    const authRes = await fetch(`${url}/auth/v1/token?grant_type=refresh_token`, {
      method: 'POST',
      headers: {
        apikey: apiKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ refresh_token: parsed.data.refreshToken }),
    });

    const authJson: any = await authRes.json().catch(() => ({}));
    if (!authRes.ok || !authJson?.access_token) {
      res.status(401).json({ error: 'Session expired, please sign in again' });
      return;
    }

    res.json({
      accessToken: authJson.access_token,
      refreshToken: authJson.refresh_token,
      expiresAt: authJson.expires_at ?? null,
    });
  } catch (err) {
    console.error('❌ [POST /auth/refresh] Error:', err);
    res.status(500).json({ error: 'Token refresh failed' });
  }
});
