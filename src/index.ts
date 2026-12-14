import path from 'path';
import express, { type Request, type Response } from 'express';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { env } from './config/env.js';
import { supabase } from './db/supabase.js';
import { whatsappRouter } from './whatsapp/webhook.js';
import { crmRouter } from './crm/routes.js';
import { requireCrmOrStaffAuth } from './crm/auth.js';
import { authRouter } from './crm/auth-routes.js';

export const app = express();
app.set('trust proxy', 1);
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        'media-src': ["'self'", 'blob:'],
        'object-src': ["'self'", 'blob:'],
        'frame-src': ["'self'", 'blob:'],
        'worker-src': ["'self'"],
        'manifest-src': ["'self'"],
        'img-src': ["'self'", 'data:', 'blob:'],
      },
    },
  })
);

const webhookLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 240,
  standardHeaders: true,
  legacyHeaders: false,
  validate: false,
});

// Strict IP-based rate limiter for /auth (immune to unverified Authorization header spoofing)
const authRouteLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  validate: false,
});

// Pre-auth IP burst guard for /crm (generous for shared store Wi-Fi, blocks unauthenticated floods)
const crmPreAuthLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 1200,
  standardHeaders: true,
  legacyHeaders: false,
  validate: false,
});

// Post-auth per-session bucket (only reached after requireCrmOrStaffAuth verifies token)
const crmSessionLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 600,
  standardHeaders: true,
  legacyHeaders: false,
  validate: false,
  keyGenerator: (req) => {
    const authHeader = String(req.headers.authorization || '').trim();
    if (authHeader.length > 24) {
      return `tok:${authHeader.slice(-32)}`;
    }
    return `ip:${req.ip || 'unknown'}`;
  },
});

app.use(
  express.json({
    verify: (req, _res, buf) => {
      (req as Request & { rawBody?: Buffer }).rawBody = buf;
    },
  })
);

function redirectToDashboard(req: Request, res: Response) {
  const qIndex = req.originalUrl.indexOf('?');
  const query = qIndex >= 0 ? req.originalUrl.slice(qIndex) : '';
  res.redirect(302, `/dashboard/${query}`);
}

app.get('/', redirectToDashboard);
app.get('/login', redirectToDashboard);

app.get('/health', async (_req, res) => {
  try {
    const { count, error } = await supabase
      .from('bot_settings')
      .select('*', { count: 'exact', head: true });

    if (error) {
      console.error('❌ [/health] Supabase error:', error.message);
      res.status(500).json({ status: 'error', message: 'Internal server error' });
      return;
    }

    res.json({
      status: 'ok',
      service: 'ctw-whatsapp-bot',
      settingsLoaded: count ?? 0,
    });
  } catch (err) {
    console.error('❌ [/health] Unexpected error:', err);
    res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

const dashboardDir = path.join(process.cwd(), 'public', 'dashboard');

app.use('/webhook/whatsapp', webhookLimiter, whatsappRouter);
app.use('/auth', authRouteLimiter, authRouter);
app.use(
  '/dashboard',
  express.static(dashboardDir, {
    setHeaders: (res, filePath) => {
      const base = path.basename(filePath).toLowerCase();
      if (base.endsWith('.html') || base === 'sw.js' || base === 'manifest.json') {
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      } else {
        res.setHeader('Cache-Control', 'public, max-age=3600');
      }
    },
  })
);
app.use('/crm', crmPreAuthLimiter, requireCrmOrStaffAuth, crmSessionLimiter, crmRouter);

if (process.env.NODE_ENV !== 'test') {
  app.listen(env.PORT, () => {
    console.log(`🚀 CTW WhatsApp Bot listening on http://localhost:${env.PORT}`);
  });
}
