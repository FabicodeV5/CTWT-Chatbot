import path from 'path';
import express, { type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { env } from './config/env.js';
import { supabase } from './db/supabase.js';
import { whatsappRouter } from './whatsapp/webhook.js';
import { crmRouter } from './crm/routes.js';
import { requireCrmOrStaffAuth } from './crm/auth.js';
import { authRouter } from './crm/auth-routes.js';

const app = express();
app.set('trust proxy', 1);
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      "media-src": ["'self'", "blob:"],
      "object-src": ["'self'", "blob:"],
      "frame-src": ["'self'", "blob:"],
      "worker-src": ["'self'"],
      "manifest-src": ["'self'"],
      "img-src": ["'self'", "data:", "blob:"],
    },
  },
}));

const webhookLimiter = rateLimit({
windowMs: 60 * 1000,
max: 120,
standardHeaders: true,
legacyHeaders: false,
});

const crmLimiter = rateLimit({
windowMs: 15 * 60 * 1000,
max: 120,
standardHeaders: true,
legacyHeaders: false,
});
app.use(
  express.json({
    verify: (req, _res, buf) => {
      (req as Request & { rawBody?: Buffer }).rawBody = buf;
    },
  })
);

app.get('/health', async (_req, res) => {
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
});

app.use('/webhook/whatsapp', webhookLimiter, whatsappRouter);
app.use('/auth', crmLimiter, authRouter);
app.use('/dashboard', express.static(path.join(process.cwd(), 'public', 'dashboard')));
app.use('/crm', crmLimiter, requireCrmOrStaffAuth, crmRouter);

app.listen(env.PORT, () => {
  console.log(`🚀 CTW WhatsApp Bot listening on http://localhost:${env.PORT}`);
});
