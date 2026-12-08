import crypto from 'crypto';
import { getVapidPublicKey, savePushSubscription, removePushSubscription, sendTestPushToStaff } from './push.js';
import { Router, type Response, raw as expressRaw } from 'express';
import { z } from 'zod';
import { supabase } from '../db/supabase.js';
import { saveMessage } from '../agent/memory.js';
import { sendWhatsAppText } from '../whatsapp/client.js';
import { type CrmRequest } from './auth.js';
import {
  getCustomerProfile,
  listCustomersOverview,
  normalizePhone,
  recordCustomerSale,
  syncCustomerOnMessage,
} from './customers.js';

export const crmRouter = Router();

const recordSaleSchema = z.object({
  phone: z.string().min(3, 'phone is required'),
  customerName: z.string().optional(),
  conversationId: z.string().uuid().optional(),
  productHandle: z.string().optional(),
  productQuery: z.string().optional(),
  productTitle: z.string().optional(),
  variantTitle: z.string().optional(),
  sku: z.string().optional(),
  productUrl: z.string().url().optional(),
  quantity: z.coerce.number().int().positive().default(1),
  unitPrice: z.coerce.number().nonnegative().optional(),
  totalAmount: z.coerce.number().nonnegative().optional(),
  currency: z.string().default('GYD'),
  soldAt: z.string().datetime().optional(),
  soldByType: z.enum(['bot', 'human']),
  soldByName: z.string().optional(),
  soldByPhone: z.string().optional(),
  source: z
    .enum(['whatsapp_bot', 'whatsapp_human', 'staff_command', 'manual_api', 'whatsapp'])
    .optional(),
  status: z.enum(['pending', 'confirmed', 'cancelled', 'refunded']).default('confirmed'),
  notes: z.string().optional(),
});

const replySchema = z.object({
  body: z.string().min(1, 'message body is required').max(4096),
  pauseBot: z.boolean().optional(),
  staffName: z.string().min(1).max(120).optional(),
});

const updateModeSchema = z.object({
  mode: z.enum(['bot', 'human']),
  assignToSelf: z.boolean().optional(),
});

crmRouter.get('/me', (req: CrmRequest, res: Response) => {
  res.json({ staff: req.staff ?? null });
});

crmRouter.get('/customers', async (req: CrmRequest, res: Response) => {
  try {
    const limit = Number(req.query.limit ?? 50);
    const customers = await listCustomersOverview(Number.isFinite(limit) ? limit : 50);
    res.json({ count: customers.length, customers });
  } catch (err) {
    console.error('❌ [GET /crm/customers] Error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

crmRouter.get('/customers/:phone', async (req: CrmRequest, res: Response) => {
  try {
    const phoneParam = String(req.params.phone || '');
    const profile = await getCustomerProfile(phoneParam);
    if (!profile) {
      res.status(404).json({ error: 'Customer not found' });
      return;
    }
    res.json(profile);
  } catch (err) {
    console.error('❌ [GET /crm/customers/:phone] Error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

crmRouter.post('/sales', async (req: CrmRequest, res: Response) => {
  const parsed = recordSaleSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: 'Invalid sale payload',
      details: parsed.error.flatten().fieldErrors,
    });
    return;
  }

  try {
    const body = parsed.data;
    const cleanPhone = normalizePhone(body.phone) || body.phone.trim();
    const sale = await recordCustomerSale({
      waUserId: cleanPhone,
      customerName: body.customerName,
      conversationId: body.conversationId,
      productHandle: body.productHandle,
      productQuery: body.productQuery,
      productTitle: body.productTitle,
      variantTitle: body.variantTitle,
      sku: body.sku,
      productUrl: body.productUrl,
      quantity: body.quantity,
      unitPrice: body.unitPrice,
      totalAmount: body.totalAmount,
      currency: body.currency,
      soldAt: body.soldAt,
      soldByType: body.soldByType,
      soldByName: body.soldByName ?? (body.soldByType === 'human' ? req.staff?.fullName : undefined),
      soldByPhone: body.soldByPhone,
      source: body.source ?? 'manual_api',
      status: body.status,
      notes: body.notes,
    });

    res.status(201).json({ recorded: true, sale });
  } catch (err) {
    console.error('❌ [POST /crm/sales] Error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

crmRouter.get('/conversations', async (req: CrmRequest, res: Response) => {
  try {
    const rawLimit = Number(req.query.limit ?? 40);
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), 200) : 40;
    const search = String(req.query.q || '').trim().toLowerCase();

    let query = supabase
      .from('conversations')
      .select(
        'id, wa_user_id, customer_name, mode, status, assigned_staff_id, assigned_staff_name, unread_count, last_message_at, last_message_preview, last_message_sender, created_at'
      )
      .order('last_message_at', { ascending: false, nullsFirst: false })
      .limit(limit);

    if (search) {
      const safeSearch = search.replace(/[%_,]/g, '');
      if (safeSearch) {
        query = query.or(
          `customer_name.ilike.%${safeSearch}%,wa_user_id.ilike.%${safeSearch}%,last_message_preview.ilike.%${safeSearch}%`
        );
      }
    }

    const { data, error } = await query;
    if (error) {
      console.error('❌ [GET /crm/conversations] Supabase error:', error.message);
      res.status(500).json({ error: 'Failed to load conversations' });
      return;
    }

    res.json({ count: data?.length ?? 0, conversations: data ?? [] });
  } catch (err) {
    console.error('❌ [GET /crm/conversations] Error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

crmRouter.get('/conversations/:id/messages', async (req: CrmRequest, res: Response) => {
  try {
    const conversationId = String(req.params.id || '').trim();
    const rawLimit = Number(req.query.limit ?? 100);
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), 500) : 100;

    const { data: conversation, error: convError } = await supabase
      .from('conversations')
      .select(
        'id, wa_user_id, customer_name, mode, status, assigned_staff_id, assigned_staff_name, unread_count, last_message_at'
      )
      .eq('id', conversationId)
      .maybeSingle();

    if (convError) {
      res.status(500).json({ error: 'Failed to load conversation' });
      return;
    }
    if (!conversation) {
      res.status(404).json({ error: 'Conversation not found' });
      return;
    }

    await supabase
      .from('conversations')
      .update({ unread_count: 0 })
      .eq('id', conversationId);

    const { data: messages, error: msgError } = await supabase
      .from('messages')
      .select(
        'id, conversation_id, wa_message_id, direction, sender, body, tool_calls, staff_user_id, staff_name, delivery_status, created_at'
      )
      .eq('conversation_id', conversationId)
      .order('created_at', { ascending: true })
      .limit(limit);

    if (msgError) {
      res.status(500).json({ error: 'Failed to load messages' });
      return;
    }

    res.json({
      conversation: { ...conversation, unread_count: 0 },
      messages: messages ?? [],
    });
  } catch (err) {
    console.error('❌ [GET /crm/conversations/:id/messages] Error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

crmRouter.post('/conversations/:id/reply', async (req: CrmRequest, res: Response) => {
  const parsed = replySchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: 'Invalid reply payload',
      details: parsed.error.flatten().fieldErrors,
    });
    return;
  }

  try {
    const conversationId = String(req.params.id || '').trim();
    const { data: conversation, error: convError } = await supabase
      .from('conversations')
      .select('*')
      .eq('id', conversationId)
      .maybeSingle();

    if (convError) {
      res.status(500).json({ error: 'Failed to look up conversation' });
      return;
    }
    if (!conversation) {
      res.status(404).json({ error: 'Conversation not found' });
      return;
    }

    const agentName =
      req.staff?.role === 'api_key' && parsed.data.staffName
        ? parsed.data.staffName
        : req.staff?.fullName || 'CTWT Staff';
    const agentId = req.staff?.id ?? null;
    const messageText = parsed.data.body.trim();

    const waResult: any = await sendWhatsAppText(conversation.wa_user_id, messageText);
    const waMessageId = waResult?.messages?.[0]?.id ?? null;

    await saveMessage({
      conversationId: conversation.id,
      role: 'staff',
      content: messageText,
      whatsappMessageId: waMessageId,
      staffUserId: agentId,
      staffName: agentName,
      deliveryStatus: waResult?.dryRun ? 'dry_run' : 'sent',
    });

    if (typeof parsed.data.pauseBot === 'boolean') {
      await supabase
        .from('conversations')
        .update({ mode: parsed.data.pauseBot ? 'human' : 'bot' })
        .eq('id', conversation.id);
    }

    syncCustomerOnMessage({
      waUserId: conversation.wa_user_id,
      customerName: conversation.customer_name ?? undefined,
      sender: 'staff',
      messageBody: messageText,
      mode: parsed.data.pauseBot ? 'human' : (conversation.mode as 'bot' | 'human'),
    }).catch(() => {});

    res.status(201).json({
      sent: true,
      conversationId: conversation.id,
      waMessageId,
      sentBy: {
        staffUserId: agentId,
        staffName: agentName,
        role: req.staff?.role ?? 'agent',
      },
    });
  } catch (err) {
    console.error('❌ [POST /crm/conversations/:id/reply] Error:', err);
    res.status(500).json({ error: 'Failed to send WhatsApp reply' });
  }
});

crmRouter.patch('/conversations/:id/mode', async (req: CrmRequest, res: Response) => {
  const parsed = updateModeSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: 'Invalid mode payload',
      details: parsed.error.flatten().fieldErrors,
    });
    return;
  }

  try {
    const conversationId = String(req.params.id || '').trim();
    const updatePayload: Record<string, unknown> = {
      mode: parsed.data.mode,
    };

    if (parsed.data.assignToSelf && req.staff) {
      updatePayload.assigned_staff_id = req.staff.id;
      updatePayload.assigned_staff_name = req.staff.fullName;
    }

    const { data, error } = await supabase
      .from('conversations')
      .update(updatePayload)
      .eq('id', conversationId)
      .select('id, wa_user_id, customer_name, mode, assigned_staff_id, assigned_staff_name')
      .maybeSingle();

    if (error) {
      res.status(500).json({ error: 'Failed to update conversation mode' });
      return;
    }
    if (!data) {
      res.status(404).json({ error: 'Conversation not found' });
      return;
    }

    res.json({ updated: true, conversation: data });
  } catch (err) {
    console.error('❌ [PATCH /crm/conversations/:id/mode] Error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// --- Admin Panel Routes ---

function requireAdmin(req: CrmRequest, res: Response): boolean {
  if (req.staff?.role === 'admin' || req.staff?.role === 'api_key') {
    return true;
  }
  res.status(403).json({ error: 'Admin access required' });
  return false;
}

const createStaffSchema = z.object({
  email: z.string().email('Valid email is required'),
  password: z.string().min(6, 'Password must be at least 6 characters'),
  fullName: z.string().min(2, 'Full name is required').max(120),
  role: z.enum(['admin', 'agent']).default('agent'),
  branch: z.enum(['Mandela Ave', 'Giftland Mall', 'All']).default('All'),
});

const updateStaffSchema = z.object({
  fullName: z.string().min(2).max(120).optional(),
  role: z.enum(['admin', 'agent']).optional(),
  branch: z.enum(['Mandela Ave', 'Giftland Mall', 'All']).optional(),
  isActive: z.boolean().optional(),
});

crmRouter.get('/admin/staff', async (req: CrmRequest, res: Response) => {
  if (!requireAdmin(req, res)) return;
  try {
    const { data, error } = await supabase
      .from('staff_users')
      .select('id, email, full_name, role, branch, is_active, created_at')
      .order('created_at', { ascending: false });

    if (error) {
      res.status(500).json({ error: 'Failed to load staff users' });
      return;
    }
    res.json({ staff: data ?? [] });
  } catch (err) {
    console.error('❌ [GET /crm/admin/staff] Error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

crmRouter.post('/admin/staff', async (req: CrmRequest, res: Response) => {
  if (!requireAdmin(req, res)) return;
  const parsed = createStaffSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: 'Invalid staff payload',
      details: parsed.error.flatten().fieldErrors,
    });
    return;
  }

  try {
    const { email, password, fullName, role, branch } = parsed.data;
    const normalizedEmail = email.trim().toLowerCase();

    const { data: createdAuth, error: authError } = await supabase.auth.admin.createUser({
      email: normalizedEmail,
      password,
      email_confirm: true,
    });

    if (authError || !createdAuth?.user?.id) {
      res.status(400).json({
        error: authError?.message || 'Could not create Supabase Auth user',
      });
      return;
    }

    const { data: staffRow, error: staffError } = await supabase
      .from('staff_users')
      .upsert(
        {
          id: createdAuth.user.id,
          email: normalizedEmail,
          full_name: fullName.trim(),
          role,
          branch,
          is_active: true,
        },
        { onConflict: 'id' }
      )
      .select('id, email, full_name, role, branch, is_active, created_at')
      .single();

    if (staffError) {
      res.status(500).json({ error: 'Auth user created, but failed to save staff_users row' });
      return;
    }

    res.status(201).json({ created: true, staff: staffRow });
  } catch (err) {
    console.error('❌ [POST /crm/admin/staff] Error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

crmRouter.patch('/admin/staff/:id', async (req: CrmRequest, res: Response) => {
  if (!requireAdmin(req, res)) return;
  const parsed = updateStaffSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid update payload' });
    return;
  }

  const targetId = String(req.params.id || '').trim();
  if (req.staff?.id === targetId && parsed.data.isActive === false) {
    res.status(400).json({ error: 'You cannot deactivate your own admin account' });
    return;
  }

  const updateFields: Record<string, unknown> = {};
  if (parsed.data.fullName !== undefined) updateFields.full_name = parsed.data.fullName.trim();
  if (parsed.data.role !== undefined) updateFields.role = parsed.data.role;
  if (parsed.data.branch !== undefined) updateFields.branch = parsed.data.branch;
  if (parsed.data.isActive !== undefined) updateFields.is_active = parsed.data.isActive;

  try {
    const { data, error } = await supabase
      .from('staff_users')
      .update(updateFields)
      .eq('id', targetId)
      .select('id, email, full_name, role, branch, is_active, created_at')
      .maybeSingle();

    if (error) {
      res.status(500).json({ error: 'Failed to update staff member' });
      return;
    }
    if (!data) {
      res.status(404).json({ error: 'Staff member not found' });
      return;
    }

    res.json({ updated: true, staff: data });
  } catch (err) {
    console.error('❌ [PATCH /crm/admin/staff/:id] Error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

crmRouter.get('/admin/sales-summary', async (req: CrmRequest, res: Response) => {
  if (!requireAdmin(req, res)) return;
  try {
    const range = String(req.query.range || 'all').toLowerCase();
    let startIso: string | null = null;
    const GUYANA_OFFSET_MS = 4 * 60 * 60 * 1000; // America/Guyana (UTC-4)
    const guyanaNow = new Date(Date.now() - GUYANA_OFFSET_MS);
    const y = guyanaNow.getUTCFullYear();
    const m = guyanaNow.getUTCMonth();
    const d = guyanaNow.getUTCDate();

    if (range === 'today') {
      startIso = new Date(Date.UTC(y, m, d) + GUYANA_OFFSET_MS).toISOString();
    } else if (range === 'week') {
      const day = guyanaNow.getUTCDay();
      const diff = day === 0 ? 6 : day - 1;
      startIso = new Date(Date.UTC(y, m, d - diff) + GUYANA_OFFSET_MS).toISOString();
    } else if (range === 'month') {
      startIso = new Date(Date.UTC(y, m, 1) + GUYANA_OFFSET_MS).toISOString();
    }

    let salesQuery = supabase
      .from('customer_sales')
      .select('*')
      .neq('status', 'cancelled')
      .neq('status', 'refunded');

    if (startIso) {
      salesQuery = salesQuery.gte('sold_at', startIso);
    }

    const { data: sales, error } = await salesQuery
      .order('sold_at', { ascending: false })
      .limit(500);

    if (error) {
      res.status(500).json({ error: 'Failed to load sales summary' });
      return;
    }

    const rows = sales ?? [];
    const byAdvisorMap = new Map<
      string,
      {
        advisorName: string;
        soldByType: string;
        salesCount: number;
        totalUnits: number;
        totalRevenue: number;
        currency: string;
      }
    >();

    let totalSalesCount = 0;
    let totalUnits = 0;
    let totalRevenue = 0;

    for (const s of rows as any[]) {
      const qty = Number(s.quantity) || 1;
      const amount = Number(s.total_amount ?? (Number(s.unit_price) || 0) * qty) || 0;
      const type = s.sold_by_type || 'human';
      const name =
        s.sold_by_name?.trim() || (type === 'bot' ? 'AI Bot' : 'Unassigned Advisor');
      const currency = s.currency || 'GYD';
      const key = `${type}::${name.toLowerCase()}`;

      totalSalesCount += 1;
      totalUnits += qty;
      totalRevenue += amount;

      const existing = byAdvisorMap.get(key) || {
        advisorName: name,
        soldByType: type,
        salesCount: 0,
        totalUnits: 0,
        totalRevenue: 0,
        currency,
      };
      existing.salesCount += 1;
      existing.totalUnits += qty;
      existing.totalRevenue += amount;
      byAdvisorMap.set(key, existing);
    }

    const byAdvisor = Array.from(byAdvisorMap.values()).sort(
      (a, b) => b.totalRevenue - a.totalRevenue || b.salesCount - a.salesCount
    );

    const recentSales = rows.slice(0, 25).map((s: any) => ({
      id: s.id,
      customerName: s.customer_name || s.wa_user_id || 'Customer',
      productTitle: s.product_title || s.product_query || 'Item',
      quantity: Number(s.quantity) || 1,
      totalAmount: Number(s.total_amount ?? (Number(s.unit_price) || 0) * (Number(s.quantity) || 1)) || 0,
      currency: s.currency || 'GYD',
      advisorName: s.sold_by_name || (s.sold_by_type === 'bot' ? 'AI Bot' : 'Staff'),
      soldByType: s.sold_by_type || 'human',
      soldAt: s.sold_at || s.created_at,
    }));

    res.json({
      totals: {
        salesCount: totalSalesCount,
        totalUnits,
        totalRevenue,
        currency: 'GYD',
      },
      byAdvisor,
      recentSales,
    });
  } catch (err) {
    console.error('❌ [GET /crm/admin/sales-summary] Error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

const mediaProxyCache = new Map<string, { buffer: Buffer; contentType: string; expiresAt: number }>();

crmRouter.get('/media/:mediaId', async (req: CrmRequest, res: Response) => {
  const mediaId = String(req.params.mediaId || '').trim();
  if (!mediaId) {
    res.status(400).json({ error: 'mediaId is required' });
    return;
  }

  const token = process.env.WHATSAPP_ACCESS_TOKEN || process.env.WHATSAPP_TOKEN || '';
  if (!token) {
    res.status(500).json({ error: 'WhatsApp access token is not configured' });
    return;
  }

  try {
    const now = Date.now();
    let cached = mediaProxyCache.get(mediaId);
    if (cached && cached.expiresAt <= now) {
      mediaProxyCache.delete(mediaId);
      cached = undefined;
    }

    if (!cached) {
      const metaRes = await fetch(`https://graph.facebook.com/v21.0/${encodeURIComponent(mediaId)}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const metaJson: any = await metaRes.json().catch(() => ({}));
      if (!metaRes.ok || !metaJson?.url) {
        res.status(404).json({ error: 'Media not found or expired on WhatsApp' });
        return;
      }

      const fileRes = await fetch(metaJson.url, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!fileRes.ok) {
        res.status(502).json({ error: 'Failed to download media from WhatsApp' });
        return;
      }

      const rawType = (fileRes.headers.get('content-type') || metaJson.mime_type || 'audio/ogg')
        .split(';')[0]
        .trim();
      const contentType = rawType === 'audio/opus' ? 'audio/ogg' : rawType || 'audio/ogg';
      const buffer = Buffer.from(await fileRes.arrayBuffer());

      // Keep cache bounded to 15 recent files (10 min TTL)
      if (mediaProxyCache.size >= 15) {
        const oldestKey = mediaProxyCache.keys().next().value;
        if (oldestKey) mediaProxyCache.delete(oldestKey);
      }
      cached = { buffer, contentType, expiresAt: now + 10 * 60 * 1000 };
      mediaProxyCache.set(mediaId, cached);
    }

    const total = cached.buffer.length;
    res.setHeader('Content-Type', cached.contentType);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'private, max-age=3600');

    const rangeHeader = req.headers.range;
    if (rangeHeader && rangeHeader.startsWith('bytes=')) {
      const [startStr, endStr] = rangeHeader.replace(/bytes=/, '').split('-');
      const start = Math.max(0, parseInt(startStr, 10) || 0);
      const end = endStr ? Math.min(total - 1, parseInt(endStr, 10)) : total - 1;

      if (start >= total || start > end) {
        res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
        return;
      }

      const chunk = cached.buffer.subarray(start, end + 1);
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
      res.setHeader('Content-Length', String(chunk.length));
      res.end(chunk);
      return;
    }

    res.setHeader('Content-Length', String(total));
    res.end(cached.buffer);
  } catch (err) {
    console.error('❌ [GET /crm/media/:mediaId] Error:', err);
    res.status(500).json({ error: 'Failed to proxy WhatsApp media' });
  }
});

// --- Web Push Notification Routes ---

const pushSubscribeSchema = z.object({
  endpoint: z.string().url(),
  keys: z.object({
    p256dh: z.string().min(10),
    auth: z.string().min(6),
  }),
});

crmRouter.get('/push/vapid-public-key', async (_req: CrmRequest, res: Response) => {
  try {
    const publicKey = await getVapidPublicKey();
    res.json({ publicKey });
  } catch (err) {
    console.error('❌ [GET /crm/push/vapid-public-key] Error:', err);
    res.status(500).json({ error: 'Failed to load VAPID public key' });
  }
});

crmRouter.post('/push/subscribe', async (req: CrmRequest, res: Response) => {
  const parsed = pushSubscribeSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid push subscription payload' });
    return;
  }

  try {
    const staffId = req.staff?.role !== 'api_key' ? (req.staff?.id ?? undefined) : undefined;
    await savePushSubscription({
      staffUserId: staffId,
      staffEmail: req.staff?.email ?? undefined,
      endpoint: parsed.data.endpoint,
      p256dh: parsed.data.keys.p256dh,
      auth: parsed.data.keys.auth,
      userAgent: String(req.headers['user-agent'] || ''),
    });
    res.json({ subscribed: true });
  } catch (err) {
    console.error('❌ [POST /crm/push/subscribe] Error:', err);
    res.status(500).json({ error: 'Failed to save push subscription' });
  }
});

crmRouter.post('/push/unsubscribe', async (req: CrmRequest, res: Response) => {
  const endpoint = String(req.body?.endpoint || '').trim();
  if (!endpoint) {
    res.status(400).json({ error: 'endpoint is required' });
    return;
  }
  try {
    await removePushSubscription(endpoint);
    res.json({ unsubscribed: true });
  } catch (err) {
    console.error('❌ [POST /crm/push/unsubscribe] Error:', err);
    res.status(500).json({ error: 'Failed to remove push subscription' });
  }
});

crmRouter.post('/push/test', async (req: CrmRequest, res: Response) => {
  const delayMs = Math.min(5000, Math.max(0, Number(req.body?.delayMs) || 0));
  const endpoint = typeof req.body?.endpoint === 'string' ? req.body.endpoint : undefined;
  const staffId = req.staff?.role !== 'api_key' ? (req.staff?.id ?? undefined) : undefined;

  if (delayMs > 0) {
    setTimeout(() => {
      sendTestPushToStaff(staffId, endpoint).catch(() => {});
    }, delayMs);
    res.json({ scheduled: true, delayMs });
    return;
  }

  const sent = await sendTestPushToStaff(staffId, endpoint);
  res.json({ sent });
});

// --- Account Password & Staff Deletion Routes ---

const changePasswordSchema = z.object({
  password: z.string().min(6, 'Password must be at least 6 characters').max(128),
});

crmRouter.post('/me/password', async (req: CrmRequest, res: Response) => {
  const staffId = req.staff?.id;
  if (!staffId || req.staff?.role === 'api_key') {
    res.status(400).json({ error: 'Password change requires a signed-in staff account' });
    return;
  }

  const parsed = changePasswordSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Password must be at least 6 characters' });
    return;
  }

  try {
    const { error } = await supabase.auth.admin.updateUserById(staffId, {
      password: parsed.data.password,
    });
    if (error) {
      res.status(400).json({ error: error.message || 'Failed to update password' });
      return;
    }
    res.json({ updated: true });
  } catch (err) {
    console.error('❌ [POST /crm/me/password] Error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

crmRouter.post('/admin/staff/:id/password', async (req: CrmRequest, res: Response) => {
  if (!requireAdmin(req, res)) return;
  const targetId = String(req.params.id || '').trim();
  if (!targetId) {
    res.status(400).json({ error: 'Staff ID is required' });
    return;
  }

  const parsed = changePasswordSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Password must be at least 6 characters' });
    return;
  }

  try {
    const { error } = await supabase.auth.admin.updateUserById(targetId, {
      password: parsed.data.password,
    });
    if (error) {
      res.status(400).json({ error: error.message || 'Failed to update staff password' });
      return;
    }
    res.json({ updated: true });
  } catch (err) {
    console.error('❌ [POST /crm/admin/staff/:id/password] Error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

crmRouter.delete('/admin/staff/:id', async (req: CrmRequest, res: Response) => {
  if (!requireAdmin(req, res)) return;
  const targetId = String(req.params.id || '').trim();
  if (!targetId) {
    res.status(400).json({ error: 'Staff ID is required' });
    return;
  }

  if (req.staff?.id === targetId) {
    res.status(400).json({ error: 'You cannot delete your own admin account' });
    return;
  }

  try {
    await supabase
      .from('conversations')
      .update({ assigned_staff_id: null })
      .eq('assigned_staff_id', targetId);

    await supabase
      .from('messages')
      .update({ staff_user_id: null })
      .eq('staff_user_id', targetId);

    await supabase
      .from('push_subscriptions')
      .delete()
      .eq('staff_user_id', targetId);

    const { error: dbError } = await supabase
      .from('staff_users')
      .delete()
      .eq('id', targetId);

    if (dbError) {
      res.status(500).json({ error: dbError.message || 'Failed to delete staff account' });
      return;
    }

    const { error: authError } = await supabase.auth.admin.deleteUser(targetId);
    if (authError && !String(authError.message || '').toLowerCase().includes('not found')) {
      console.warn('⚠️ [DELETE /crm/admin/staff/:id] Auth delete warning:', authError.message);
    }

    res.json({ deleted: true });
  } catch (err) {
    console.error('❌ [DELETE /crm/admin/staff/:id] Error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// --- Outbound WhatsApp Image Upload & Send ---

crmRouter.post(
  '/conversations/:id/image',
  expressRaw({ type: ['image/jpeg', 'image/png', 'application/octet-stream'], limit: '8mb' }),
  async (req: CrmRequest, res: Response) => {
    const conversationId = String(req.params.id || '').trim();
    if (!conversationId) {
      res.status(400).json({ error: 'Conversation ID is required' });
      return;
    }

    const imageBuffer = Buffer.isBuffer(req.body) ? req.body : null;
    if (!imageBuffer || imageBuffer.length === 0) {
      res.status(400).json({ error: 'Image file payload is required' });
      return;
    }

    if (imageBuffer.length > 5 * 1024 * 1024) {
      res.status(400).json({ error: 'Image must be smaller than 5 MB for WhatsApp' });
      return;
    }

    const rawContentType = String(req.headers['content-type'] || 'image/jpeg').split(';')[0].trim().toLowerCase();
    const mimeType = rawContentType === 'image/png' ? 'image/png' : 'image/jpeg';

    let caption = '';
    const rawCaptionHeader = String(req.headers['x-image-caption'] || '');
    if (rawCaptionHeader) {
      try {
        caption = decodeURIComponent(rawCaptionHeader).trim().slice(0, 1024);
      } catch {
        caption = rawCaptionHeader.trim().slice(0, 1024);
      }
    }

    const pauseBot = String(req.query.pauseBot ?? req.headers['x-pause-bot'] ?? 'true') !== 'false';

    const token =
      process.env.WHATSAPP_ACCESS_TOKEN ||
      process.env.WHATSAPP_ACCESS_TOKEN ||
      process.env.WHATSAPP_TOKEN ||
      '';
    const phoneNumberId =
      process.env.WHATSAPP_PHONE_NUMBER_ID ||
      process.env.WHATSAPP_PHONE_NUMBER_ID ||
      process.env.PHONE_NUMBER_ID ||
      '';

    if (!token || !phoneNumberId) {
      res.status(500).json({ error: 'WhatsApp credentials (token or phone number ID) are missing on server' });
      return;
    }

    try {
      const { data: conversation, error: convError } = await supabase
        .from('conversations')
        .select('id, wa_user_id, customer_name, mode')
        .eq('id', conversationId)
        .maybeSingle();

      if (convError || !conversation) {
        res.status(404).json({ error: 'Conversation not found' });
        return;
      }

      // 1. Subir binario de imagen a WhatsApp Cloud API (/media)
      const boundary = `----CTWTMedia${crypto.randomUUID().replace(/-/g, '')}`;
      const ext = mimeType === 'image/png' ? 'png' : 'jpg';
      const pre = Buffer.from(
        `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="messaging_product"\r\n\r\nwhatsapp\r\n` +
          `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="type"\r\n\r\n${mimeType}\r\n` +
          `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="file"; filename="ctwt-image.${ext}"\r\n` +
          `Content-Type: ${mimeType}\r\n\r\n`,
        'utf8'
      );
      const post = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
      const multipartBody = Buffer.concat([pre, imageBuffer, post]);

      const uploadRes = await fetch(
        `https://graph.facebook.com/v21.0/${encodeURIComponent(phoneNumberId)}/media`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': `multipart/form-data; boundary=${boundary}`,
          },
          body: Uint8Array.from(multipartBody),
        }
      );

      const uploadJson: any = await uploadRes.json().catch(() => ({}));
      const uploadedMediaId = uploadJson?.id ? String(uploadJson.id) : '';
      if (!uploadRes.ok || !uploadedMediaId) {
        console.error('❌ [WhatsApp Media Upload Error]:', uploadJson);
        res.status(502).json({
          error: uploadJson?.error?.message || 'Failed to upload image to WhatsApp Cloud API',
        });
        return;
      }

      // 2. Enviar el mensaje tipo image al cliente en WhatsApp
      const sendRes = await fetch(
        `https://graph.facebook.com/v21.0/${encodeURIComponent(phoneNumberId)}/messages`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            messaging_product: 'whatsapp',
            recipient_type: 'individual',
            to: conversation.wa_user_id,
            type: 'image',
            image: {
              id: uploadedMediaId,
              ...(caption ? { caption } : {}),
            },
          }),
        }
      );

      const sendJson: any = await sendRes.json().catch(() => ({}));
      if (!sendRes.ok) {
        console.error('❌ [WhatsApp Send Image Error]:', sendJson);
        res.status(502).json({
          error: sendJson?.error?.message || 'Failed to send image message on WhatsApp',
        });
        return;
      }

      const waMessageId = sendJson?.messages?.[0]?.id ?? undefined;
      const agentName = req.staff?.fullName || 'CTWT Staff';
      const agentId = req.staff?.id ?? null;
      const summaryText = caption ? `[Image] ${caption}` : '[Image]';

      // 3. Guardar en messages con metadata de imagen para previsualizar en la burbuja
      await saveMessage({
        conversationId: conversation.id,
        role: 'staff',
        content: summaryText,
        whatsappMessageId: waMessageId,
        staffUserId: agentId,
        staffName: agentName,
        deliveryStatus: 'sent',
        metadata: {
          mediaType: 'image',
          mediaId: uploadedMediaId,
          mimeType,
          caption: caption || undefined,
        },
      });

      if (pauseBot) {
        await supabase
          .from('conversations')
          .update({
            mode: 'human',
            assigned_staff_id: agentId,
            assigned_staff_name: agentName,
          })
          .eq('id', conversation.id);
      }

      syncCustomerOnMessage({
        waUserId: conversation.wa_user_id,
        customerName: conversation.customer_name ?? undefined,
        sender: 'staff',
        messageBody: summaryText,
        mode: pauseBot ? 'human' : (conversation.mode as 'bot' | 'human'),
      }).catch(() => {});

      res.json({
        sent: true,
        conversationId: conversation.id,
        mediaId: uploadedMediaId,
        waMessageId: waMessageId ?? null,
        sentBy: {
          staffUserId: agentId,
          staffName: agentName,
          role: req.staff?.role ?? 'agent',
        },
      });
    } catch (err) {
      console.error('❌ [POST /crm/conversations/:id/image] Error:', err);
      res.status(500).json({ error: 'Internal server error while sending image' });
    }
  }
);

// --- Outbound WhatsApp PDF Document Upload & Send ---

crmRouter.post(
  '/conversations/:id/document',
  expressRaw({ type: ['application/pdf', 'application/octet-stream'], limit: '20mb' }),
  async (req: CrmRequest, res: Response) => {
    const conversationId = String(req.params.id || '').trim();
    if (!conversationId) {
      res.status(400).json({ error: 'Conversation ID is required' });
      return;
    }

    const docBuffer = Buffer.isBuffer(req.body) ? req.body : null;
    if (!docBuffer || docBuffer.length === 0) {
      res.status(400).json({ error: 'PDF file payload is required' });
      return;
    }

    const headerSlice = docBuffer.subarray(0, Math.min(docBuffer.length, 1024)).toString('latin1');
    if (!headerSlice.includes('%PDF-')) {
      res.status(400).json({ error: 'Invalid PDF file header (%PDF- signature missing)' });
      return;
    }

    const tailSlice = docBuffer.subarray(Math.max(0, docBuffer.length - 2048)).toString('latin1');
    if (!tailSlice.includes('%%EOF')) {
      res.status(400).json({ error: 'Incomplete or corrupted PDF file (%%EOF missing)' });
      return;
    }

    if (docBuffer.length > 20 * 1024 * 1024) {
      res.status(400).json({ error: 'PDF must be smaller than 20 MB' });
      return;
    }

    let rawFilename = 'Document.pdf';
    const rawNameHeader = String(req.headers['x-document-filename'] || '');
    if (rawNameHeader) {
      try {
        rawFilename = decodeURIComponent(rawNameHeader);
      } catch {
        rawFilename = rawNameHeader;
      }
    }
    let safeFilename = rawFilename
      .replace(/[\r\n"\\/<>|:*?]+/g, '_')
      .trim()
      .slice(0, 120);
    if (!safeFilename) safeFilename = 'Document.pdf';
    if (!safeFilename.toLowerCase().endsWith('.pdf')) {
      safeFilename += '.pdf';
    }

    let caption = '';
    const rawCaptionHeader = String(req.headers['x-document-caption'] || '');
    if (rawCaptionHeader) {
      try {
        caption = decodeURIComponent(rawCaptionHeader).trim().slice(0, 1024);
      } catch {
        caption = rawCaptionHeader.trim().slice(0, 1024);
      }
    }

    const pauseBot = String(req.query.pauseBot ?? req.headers['x-pause-bot'] ?? 'true') !== 'false';

    const token =
      process.env.WHATSAPP_ACCESS_TOKEN ||
      process.env.WHATSAPP_ACCESS_TOKEN ||
      process.env.WHATSAPP_TOKEN ||
      '';
    const phoneNumberId =
      process.env.WHATSAPP_PHONE_NUMBER_ID ||
      process.env.WHATSAPP_PHONE_NUMBER_ID ||
      process.env.PHONE_NUMBER_ID ||
      '';

    if (!token || !phoneNumberId) {
      res.status(500).json({ error: 'WhatsApp credentials (token or phone number ID) are missing on server' });
      return;
    }

    try {
      const { data: conversation, error: convError } = await supabase
        .from('conversations')
        .select('id, wa_user_id, customer_name, mode')
        .eq('id', conversationId)
        .maybeSingle();

      if (convError || !conversation) {
        res.status(404).json({ error: 'Conversation not found' });
        return;
      }

      // 1. Subir PDF a WhatsApp Cloud API (/media)
      const boundary = `----CTWTDoc${crypto.randomUUID().replace(/-/g, '')}`;
      const pre = Buffer.from(
        `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="messaging_product"\r\n\r\nwhatsapp\r\n` +
          `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="type"\r\n\r\napplication/pdf\r\n` +
          `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="file"; filename="${safeFilename}"\r\n` +
          `Content-Type: application/pdf\r\n\r\n`,
        'utf8'
      );
      const post = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
      const multipartBody = Buffer.concat([pre, docBuffer, post]);

      const uploadRes = await fetch(
        `https://graph.facebook.com/v21.0/${encodeURIComponent(phoneNumberId)}/media`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': `multipart/form-data; boundary=${boundary}`,
          },
          body: Uint8Array.from(multipartBody),
        }
      );

      const uploadJson: any = await uploadRes.json().catch(() => ({}));
      const uploadedMediaId = uploadJson?.id ? String(uploadJson.id) : '';
      if (!uploadRes.ok || !uploadedMediaId) {
        console.error('❌ [WhatsApp PDF Upload Error]:', uploadJson);
        res.status(502).json({
          error: uploadJson?.error?.message || 'Failed to upload PDF to WhatsApp Cloud API',
        });
        return;
      }

      // 2. Enviar mensaje tipo document conservando el nombre de archivo real
      const sendRes = await fetch(
        `https://graph.facebook.com/v21.0/${encodeURIComponent(phoneNumberId)}/messages`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            messaging_product: 'whatsapp',
            recipient_type: 'individual',
            to: conversation.wa_user_id,
            type: 'document',
            document: {
              id: uploadedMediaId,
              filename: safeFilename,
              ...(caption ? { caption } : {}),
            },
          }),
        }
      );

      const sendJson: any = await sendRes.json().catch(() => ({}));
      if (!sendRes.ok) {
        console.error('❌ [WhatsApp Send PDF Error]:', sendJson);
        res.status(502).json({
          error: sendJson?.error?.message || 'Failed to send PDF document on WhatsApp',
        });
        return;
      }

      const waMessageId = sendJson?.messages?.[0]?.id ?? undefined;
      const agentName = req.staff?.fullName || 'CTWT Staff';
      const agentId = req.staff?.id ?? null;
      const summaryText = caption
        ? `[PDF: ${safeFilename}] ${caption}`
        : `[PDF: ${safeFilename}]`;

      // 3. Persistir en messages con metadata de documento
      await saveMessage({
        conversationId: conversation.id,
        role: 'staff',
        content: summaryText,
        whatsappMessageId: waMessageId,
        staffUserId: agentId,
        staffName: agentName,
        deliveryStatus: 'sent',
        metadata: {
          mediaType: 'document',
          mediaId: uploadedMediaId,
          mimeType: 'application/pdf',
          filename: safeFilename,
          caption: caption || undefined,
        },
      });

      if (pauseBot) {
        await supabase
          .from('conversations')
          .update({
            mode: 'human',
            assigned_staff_id: agentId,
            assigned_staff_name: agentName,
          })
          .eq('id', conversation.id);
      }

      syncCustomerOnMessage({
        waUserId: conversation.wa_user_id,
        customerName: conversation.customer_name ?? undefined,
        sender: 'staff',
        messageBody: summaryText,
        mode: pauseBot ? 'human' : (conversation.mode as 'bot' | 'human'),
      }).catch(() => {});

      res.json({
        sent: true,
        conversationId: conversation.id,
        mediaId: uploadedMediaId,
        filename: safeFilename,
        waMessageId: waMessageId ?? null,
        sentBy: {
          staffUserId: agentId,
          staffName: agentName,
          role: req.staff?.role ?? 'agent',
        },
      });
    } catch (err) {
      console.error('❌ [POST /crm/conversations/:id/document] Error:', err);
      res.status(500).json({ error: 'Internal server error while sending PDF' });
    }
  }
);
