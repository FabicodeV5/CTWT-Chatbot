import { env } from '../config/env.js';

export async function sendWhatsAppText(to: string, body: string) {
  if (!env.WHATSAPP_ACCESS_TOKEN || !env.WHATSAPP_PHONE_NUMBER_ID) {
    console.log(`📤 [DRY-RUN WhatsApp -> ${to}]:\n${body}\n`);
    return { dryRun: true };
  }

  const url = `https://graph.facebook.com/${env.WHATSAPP_API_VERSION}/${env.WHATSAPP_PHONE_NUMBER_ID}/messages`;

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.WHATSAPP_ACCESS_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
      type: 'text',
      text: { preview_url: true, body },
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`WhatsApp Cloud API error (${res.status}): ${errText}`);
  }

  return res.json();
}

export async function sendWhatsAppDirectUtility(to: string, body: string) {
  if (!env.WHATSAPP_ACCESS_TOKEN || !env.WHATSAPP_PHONE_NUMBER_ID) {
    console.log(`📤 [DRY-RUN Direct Send -> ${to}]:\n${body}\n`);
    return { dryRun: true };
  }

  const url = `https://graph.facebook.com/${env.WHATSAPP_API_VERSION}/${env.WHATSAPP_PHONE_NUMBER_ID}/messages`;

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.WHATSAPP_ACCESS_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
      type: 'text',
      category: 'utility',
      text: { preview_url: false, body },
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`WhatsApp Direct Send error (${res.status}): ${errText}`);
  }

  return res.json();
}

export async function sendWhatsAppDocument(params: {
  to: string;
  pdfBuffer: Buffer;
  filename: string;
  caption?: string;
}): Promise<{ waMessageId?: string; mediaId: string }> {
  const token = env.WHATSAPP_ACCESS_TOKEN;
  const phoneNumberId = env.WHATSAPP_PHONE_NUMBER_ID;
  const apiVersion = env.WHATSAPP_API_VERSION || 'v21.0';

  if (!token || !phoneNumberId) {
    throw new Error('WhatsApp credentials are not configured');
  }

  const form = new FormData();
  form.append('messaging_product', 'whatsapp');
  form.append('type', 'application/pdf');
  form.append(
    'file',
    new Blob([new Uint8Array(params.pdfBuffer)], { type: 'application/pdf' }),
    params.filename
  );

  const uploadRes = await fetch(
    `https://graph.facebook.com/${apiVersion}/${encodeURIComponent(phoneNumberId)}/media`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    }
  );

  const uploadJson: any = await uploadRes.json().catch(() => ({}));
  if (!uploadRes.ok || !uploadJson?.id) {
    throw new Error(uploadJson?.error?.message || 'Failed to upload PDF to WhatsApp Cloud API');
  }

  const mediaId: string = uploadJson.id;

  const sendRes = await fetch(
    `https://graph.facebook.com/${apiVersion}/${encodeURIComponent(phoneNumberId)}/messages`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: params.to,
        type: 'document',
        document: {
          id: mediaId,
          filename: params.filename,
          ...(params.caption ? { caption: params.caption } : {}),
        },
      }),
    }
  );

  const sendJson: any = await sendRes.json().catch(() => ({}));
  if (!sendRes.ok) {
    throw new Error(sendJson?.error?.message || 'Failed to send PDF document on WhatsApp');
  }

  return {
    waMessageId: sendJson?.messages?.[0]?.id ?? undefined,
    mediaId,
  };
}
