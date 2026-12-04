import { Router, type Response } from 'express';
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
        'id, conversation_id, wa_message_id, direction, sender, body, staff_user_id, staff_name, delivery_status, created_at'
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
