import crypto from 'crypto';
import { supabase } from '../db/supabase.js';
import { Router, Request, Response, NextFunction } from 'express';
import { env } from '../config/env.js';
import {
  getOrCreateConversation,
  isDuplicateInboundMessage,
  saveMessage,
  getRecentMessages,
} from '../agent/memory.js';
import { generateAgentReply } from '../agent/brain.js';
import { transcribeWhatsAppAudio, analyzeWhatsAppImage } from '../agent/media-ai.js';
import { sendWhatsAppText } from './client.js';
import { syncCustomerOnMessage } from '../crm/customers.js';

export const whatsappRouter = Router();

let warnedMissingAppSecret = false;

function verifyMetaSignature(req: Request, res: Response, next: NextFunction) {
  if (!env.WHATSAPP_APP_SECRET) {
    if (!warnedMissingAppSecret) {
      warnedMissingAppSecret = true;
      console.warn('⚠️ WHATSAPP_APP_SECRET is not set — skipping X-Hub-Signature-256 verification.');
    }
    next();
    return;
  }

  const signature = req.headers['x-hub-signature-256'];
  const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;

  if (typeof signature !== 'string' || !rawBody) {
    res.status(401).json({ error: 'Missing webhook signature' });
    return;
  }

  const expected =
    'sha256=' +
    crypto.createHmac('sha256', env.WHATSAPP_APP_SECRET).update(rawBody).digest('hex');

  const a = Buffer.from(signature);
  const b = Buffer.from(expected);

  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    console.warn('⚠️ Invalid X-Hub-Signature-256 on WhatsApp webhook');
    res.status(401).json({ error: 'Invalid webhook signature' });
    return;
  }

  next();
}

function requireAdminAuth(req: Request, res: Response, next: NextFunction) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';

  const a = Buffer.from(token);
  const b = Buffer.from(env.CRM_API_KEY);

  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  next();
}

// Verificación del webhook de Meta (GET)
whatsappRouter.get('/', (req: Request, res: Response) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && token === env.WHATSAPP_VERIFY_TOKEN) {
    console.log('✅ WhatsApp webhook verified');
    res.status(200).send(challenge);
    return;
  }

  res.sendStatus(403);
});

// Recepción de mensajes entrantes de Meta (POST)
whatsappRouter.post('/', verifyMetaSignature, async (req: Request, res: Response) => {
  // Responder 200 de inmediato para evitar reintentos de Meta
  res.sendStatus(200);

  try {
    const entry = req.body?.entry?.[0];
    const change = entry?.changes?.[0];
    const value = change?.value;
    const message = value?.messages?.[0];

    if (!message) {
      return;
    }

    const from: string = message.from;
    const waMessageId: string = message.id;
    const profileName: string | undefined = value?.contacts?.[0]?.profile?.name;

    if (await isDuplicateInboundMessage(waMessageId)) {
      return;
    }

    // Extraer texto si es mensaje normal o respuesta de botón/lista interactiva
    let textBody = '';
    if (message.type === 'text') {
      textBody = message.text?.body ?? '';
    } else if (message.type === 'interactive') {
      textBody =
        message.interactive?.button_reply?.title ??
        message.interactive?.list_reply?.title ??
        '';
    } else if (['image', 'audio', 'video', 'document', 'voice'].includes(message.type)) {
      const conversation = await getOrCreateConversation(from, profileName);
      const history = await getRecentMessages(conversation.id, 12);

      const isAudio = message.type === 'audio' || message.type === 'voice';
      const isImage = message.type === 'image';
      const isDocument = message.type === 'document';
      const audioMedia = (message as any).audio ?? (message as any).voice;
      const imageMedia = (message as any).image;
      const docMedia = (message as any).document;
      const imageCaption = typeof imageMedia?.caption === 'string' ? imageMedia.caption.trim() : '';

      let content = `[${message.type} attachment]`;
      let metadata: Record<string, unknown> | undefined = undefined;
      let aiPromptForBrain: string | null = null;

      if (isAudio && audioMedia?.id) {
        // Si el bot está activo, transcribimos la nota de voz con Whisper en Groq
        const transcript =
          conversation.mode !== 'human' ? await transcribeWhatsAppAudio(audioMedia.id) : null;

        content = transcript ? `[Voice note]: ${transcript}` : '[Voice note]';
        metadata = {
          mediaType: 'audio',
          mediaId: audioMedia.id,
          mimeType: audioMedia.mime_type || 'audio/ogg',
          ...(transcript ? { transcript } : {}),
        };
        if (transcript) {
          aiPromptForBrain = transcript;
        }
      } else if (isImage && imageMedia?.id) {
        // Si el bot está activo, analizamos la imagen con Llama 4 Vision en Groq
        const visionSummary =
          conversation.mode !== 'human'
            ? await analyzeWhatsAppImage(imageMedia.id, imageCaption || undefined)
            : null;

        content = imageCaption ? `[Image] ${imageCaption}` : '[Image]';
        metadata = {
          mediaType: 'image',
          mediaId: imageMedia.id,
          mimeType: imageMedia.mime_type || 'image/jpeg',
          caption: imageCaption || undefined,
          ...(visionSummary ? { visionSummary } : {}),
        };
        if (visionSummary) {
          aiPromptForBrain = imageCaption
            ? `Customer sent an image with message: "${imageCaption}".
[Image visual analysis]:
${visionSummary}

Respond naturally based on what is shown in the image (search products if they are looking for this item or a compatible product, or escalate to a human advisor if it is a payment receipt, warranty claim, or installation site photo).`
            : `Customer sent an image without text.
[Image visual analysis]:
${visionSummary}

Briefly acknowledge what you see in the photo and help them right away (search our catalog if it is a product/part they likely want, or escalate to a human advisor if it is a payment receipt or warranty/support issue).`;
        }
      } else if (isDocument && docMedia?.id) {
        const docFilename =
          typeof docMedia?.filename === 'string' && docMedia.filename.trim()
            ? docMedia.filename.trim()
            : 'Document.pdf';
        const docCaption = typeof docMedia?.caption === 'string' ? docMedia.caption.trim() : '';
        content = docCaption ? `[PDF: ${docFilename}] ${docCaption}` : `[PDF: ${docFilename}]`;
        metadata = {
          mediaType: 'document',
          mediaId: docMedia.id,
          mimeType: docMedia.mime_type || 'application/pdf',
          filename: docFilename,
          caption: docCaption || undefined,
        };
      }

      await saveMessage({
        conversationId: conversation.id,
        role: 'user',
        content,
        whatsappMessageId: waMessageId,
        metadata,
      });

      syncCustomerOnMessage({
        waUserId: from,
        customerName: profileName,
        sender: 'customer',
        messageBody: content,
        mode: conversation.mode as 'bot' | 'human',
      }).catch(() => {});

      if (conversation.mode === 'human') return;

      // Si pudimos escuchar el audio o analizar la imagen, responder con el agente IA completo
      if (aiPromptForBrain) {
        const reply = await generateAgentReply({
          conversationId: conversation.id,
          history,
          userMessage: aiPromptForBrain,
        });

        await saveMessage({
          conversationId: conversation.id,
          role: 'assistant',
          content: reply,
        });

        syncCustomerOnMessage({
          waUserId: from,
          customerName: profileName,
          sender: 'bot',
          messageBody: reply,
          mode: 'bot',
        }).catch(() => {});

        await sendWhatsAppText(from, reply);
        return;
      }

      // Fallback limpio para PDFs, videos o cuando un audio llega vacío/inaudible
      const todayGuyana = new Date(Date.now() - 4 * 60 * 60 * 1000).toISOString().slice(0, 10);
      const alreadyGreeted = history.some((m: any) => {
        if (m.role !== 'assistant' || !m.createdAt) return false;
        const ts = new Date(m.createdAt).getTime();
        if (!Number.isFinite(ts)) return false;
        return new Date(ts - 4 * 60 * 60 * 1000).toISOString().slice(0, 10) === todayGuyana;
      });

      const mediaNotice = alreadyGreeted
        ? 'Thanks for sharing! I could not process that file automatically — please type a quick note about what you need, or reply *advisor* so our team at C.T. Williams Technologies Inc. can review it directly.'
        : 'Welcome to C.T. Williams Technologies Inc.! I could not process that file automatically — please type how we can assist you today, or reply *advisor* so our team can review it directly.';
      await saveMessage({
        conversationId: conversation.id,
        role: 'assistant',
        content: mediaNotice,
      });
      await sendWhatsAppText(from, mediaNotice);
      return;
    } else {
      return;
    }

    if (!textBody.trim()) return;

    const conversation = await getOrCreateConversation(from, profileName);
    const history = await getRecentMessages(conversation.id, 12);

    await saveMessage({
      conversationId: conversation.id,
      role: 'user',
      content: textBody,
      whatsappMessageId: waMessageId,
    });

    // Track customer activity in CRM (non-blocking)
    syncCustomerOnMessage({
      waUserId: from,
      customerName: profileName,
      sender: 'customer',
      messageBody: textBody,
      mode: conversation.mode as 'bot' | 'human',
    }).catch(() => {});

    // Si la conversación fue escalada a un humano, guardar el mensaje pero no responder con IA
    if (conversation.mode === 'human') {
      return;
    }

    const reply = await generateAgentReply({
      conversationId: conversation.id,
      history,
      userMessage: textBody,
    });

    await saveMessage({
      conversationId: conversation.id,
      role: 'assistant',
      content: reply,
    });

    // Track bot reply in CRM (non-blocking)
    syncCustomerOnMessage({
      waUserId: from,
      customerName: profileName,
      sender: 'bot',
      messageBody: reply,
      mode: 'bot',
    }).catch(() => {});

    await sendWhatsAppText(from, reply);
  } catch (err) {
    console.error('❌ Error processing WhatsApp webhook:', err);
  }
});

// Endpoint de simulación local (POST /webhook/whatsapp/simulate)
whatsappRouter.post('/simulate', requireAdminAuth, async (req: Request, res: Response) => {
  try {
    const phone = String(req.body?.phone || '5920000000');
    const text = String(req.body?.message || '').trim();

    if (!text) {
      res.status(400).json({ error: 'message is required' });
      return;
    }

    const conversation = await getOrCreateConversation(phone, 'Local Tester');
    const history = await getRecentMessages(conversation.id, 12);

    await saveMessage({
      conversationId: conversation.id,
      role: 'user',
      content: text,
    });

    // Track customer in CRM (non-blocking)
    syncCustomerOnMessage({
      waUserId: phone,
      customerName: 'Local Tester',
      sender: 'customer',
      messageBody: text,
      mode: conversation.mode as 'bot' | 'human',
    }).catch(() => {});

    if (conversation.mode === 'human') {
      res.json({
        conversationId: conversation.id,
        mode: conversation.mode,
        reply: '[Human takeover active — bot paused]',
      });
      return;
    }

    const reply = await generateAgentReply({
      conversationId: conversation.id,
      history,
      userMessage: text,
    });

    await saveMessage({
      conversationId: conversation.id,
      role: 'assistant',
      content: reply,
    });

    // Track bot reply in CRM (non-blocking)
    syncCustomerOnMessage({
      waUserId: phone,
      customerName: 'Local Tester',
      sender: 'bot',
      messageBody: reply,
      mode: 'bot',
    }).catch(() => {});

    res.json({
      conversationId: conversation.id,
      status: conversation.status,
      reply,
    });
  } catch (err) {
    console.error('❌ [/simulate] Error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Reactivar el bot en una conversación en modo humano (POST /webhook/whatsapp/resume-bot)
whatsappRouter.post('/resume-bot', requireAdminAuth, async (req: Request, res: Response) => {
  try {
    const phone = req.body?.phone ? String(req.body.phone).replace(/[^0-9]/g, "") : "";
    const conversationId = req.body?.conversationId ? String(req.body.conversationId).trim() : "";

    if (!phone && !conversationId) {
      res.status(400).json({ error: "Provide either phone or conversationId" });
      return;
    }

    let query = supabase
      .from("conversations")
      .update({
        mode: "bot",
        last_message_at: new Date().toISOString(),
      });

    if (conversationId) {
      query = query.eq("id", conversationId);
    } else {
      query = query.eq("wa_user_id", phone);
    }

    const { data, error } = await query.select("id, wa_user_id, mode");

    if (error) {
      console.error('❌ [/resume-bot] Supabase error:', error.message);
      res.status(500).json({ error: 'Internal server error' });
      return;
    }

    if (!data || data.length === 0) {
      res.status(404).json({ error: "Conversation not found" });
      return;
    }

    console.log("🤖 [resume-bot] Reactivated bot for:", data);
    res.json({ resumed: true, conversations: data });
  } catch (err) {
    console.error('❌ [/resume-bot] Error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});
