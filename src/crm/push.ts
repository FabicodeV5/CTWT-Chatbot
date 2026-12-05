import crypto from 'crypto';
import { supabase } from '../db/supabase.js';

interface VapidConfig {
  publicKey: string;
  privateKey: string;
  subject: string;
}

export interface PushPayload {
  title: string;
  body: string;
  conversationId?: string;
  url?: string;
  tag?: string;
}

let cachedVapid: VapidConfig | null = null;

async function getVapidConfig(): Promise<VapidConfig> {
  if (cachedVapid) return cachedVapid;

  const envPub = process.env.VAPID_PUBLIC_KEY?.trim();
  const envPriv = process.env.VAPID_PRIVATE_KEY?.trim();
  const envSub = process.env.VAPID_SUBJECT?.trim() || 'mailto:support@ctwtech.com';

  if (envPub && envPriv) {
    cachedVapid = { publicKey: envPub, privateKey: envPriv, subject: envSub };
    return cachedVapid;
  }

  const { data: existing } = await supabase
    .from('push_vapid_keys')
    .select('public_key, private_key, subject')
    .eq('id', 'default')
    .maybeSingle();

  if (existing?.public_key && existing?.private_key) {
    cachedVapid = {
      publicKey: existing.public_key,
      privateKey: existing.private_key,
      subject: existing.subject || envSub,
    };
    return cachedVapid;
  }

  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = privateKey.export({ format: 'jwk' }) as { x: string; y: string; d: string };
  const pubUncompressed = Buffer.concat([
    Buffer.from([0x04]),
    Buffer.from(jwk.x, 'base64url'),
    Buffer.from(jwk.y, 'base64url'),
  ]);

  const generated: VapidConfig = {
    publicKey: pubUncompressed.toString('base64url'),
    privateKey: jwk.d,
    subject: envSub,
  };

  await supabase.from('push_vapid_keys').upsert(
    {
      id: 'default',
      public_key: generated.publicKey,
      private_key: generated.privateKey,
      subject: generated.subject,
    },
    { onConflict: 'id' }
  );

  cachedVapid = generated;
  return cachedVapid;
}

export async function getVapidPublicKey(): Promise<string> {
  const cfg = await getVapidConfig();
  return cfg.publicKey;
}

function createVapidAuthHeader(endpoint: string, vapid: VapidConfig): string {
  const origin = new URL(endpoint).origin;
  const headerB64 = Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })).toString('base64url');
  const payloadB64 = Buffer.from(
    JSON.stringify({
      aud: origin,
      exp: Math.floor(Date.now() / 1000) + 12 * 3600,
      sub: vapid.subject,
    })
  ).toString('base64url');

  const unsignedToken = `${headerB64}.${payloadB64}`;
  const pubBuf = Buffer.from(vapid.publicKey, 'base64url');
  const x = pubBuf.subarray(1, 33).toString('base64url');
  const y = pubBuf.subarray(33, 65).toString('base64url');

  const privKeyObj = crypto.createPrivateKey({
    key: { kty: 'EC', crv: 'P-256', x, y, d: vapid.privateKey },
    format: 'jwk',
  });

  const signature = crypto.sign('sha256', Buffer.from(unsignedToken), {
    key: privKeyObj,
    dsaEncoding: 'ieee-p1363',
  });

  const jwt = `${unsignedToken}.${signature.toString('base64url')}`;
  return `vapid t=${jwt}, k=${vapid.publicKey}`;
}

function encryptWebPushPayload(payloadText: string, p256dhB64: string, authB64: string): Buffer {
  const uaPublic = Buffer.from(p256dhB64, 'base64url');
  const authSecret = Buffer.from(authB64, 'base64url');

  const ecdh = crypto.createECDH('prime256v1');
  const asPublic = ecdh.generateKeys();
  const sharedSecret = ecdh.computeSecret(uaPublic);

  const keyInfo = Buffer.concat([
    Buffer.from('WebPush: info\0', 'utf8'),
    uaPublic,
    asPublic,
  ]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', sharedSecret, authSecret, keyInfo, 32));

  const salt = crypto.randomBytes(16);
  const cekInfo = Buffer.from('Content-Encoding: aes128gcm\0', 'utf8');
  const nonceInfo = Buffer.from('Content-Encoding: nonce\0', 'utf8');

  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, cekInfo, 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, nonceInfo, 12));

  const record = Buffer.concat([Buffer.from(payloadText, 'utf8'), Buffer.from([0x02])]);
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const encrypted = Buffer.concat([cipher.update(record), cipher.final()]);
  const authTag = cipher.getAuthTag();

  const rsBuf = Buffer.alloc(4);
  rsBuf.writeUInt32BE(4096, 0);
  const idLenBuf = Buffer.from([asPublic.length]);

  return Buffer.concat([salt, rsBuf, idLenBuf, asPublic, encrypted, authTag]);
}

async function deliverToSubscription(
  sub: { endpoint: string; p256dh: string; auth: string },
  payload: PushPayload,
  vapid: VapidConfig
): Promise<boolean> {
  try {
    const encryptedBody = encryptWebPushPayload(JSON.stringify(payload), sub.p256dh, sub.auth);
    const authHeader = createVapidAuthHeader(sub.endpoint, vapid);

    const res = await fetch(sub.endpoint, {
      method: 'POST',
      headers: {
        Authorization: authHeader,
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(encryptedBody.length),
        TTL: '86400',
        Urgency: 'high',
      },
      body: Uint8Array.from(encryptedBody),
    });

    if (res.status === 404 || res.status === 410) {
      await supabase.from('push_subscriptions').delete().eq('endpoint', sub.endpoint);
      return false;
    }

    return res.ok;
  } catch (err) {
    console.error('⚠️ [Push] Delivery error:', err);
    return false;
  }
}

export async function savePushSubscription(params: {
  staffUserId?: string;
  staffEmail?: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  userAgent?: string;
}): Promise<void> {
  await supabase.from('push_subscriptions').upsert(
    {
      staff_user_id: params.staffUserId || null,
      staff_email: params.staffEmail || null,
      endpoint: params.endpoint,
      p256dh: params.p256dh,
      auth: params.auth,
      user_agent: params.userAgent?.slice(0, 250) || null,
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'endpoint' }
  );
}

export async function removePushSubscription(endpoint: string): Promise<void> {
  await supabase.from('push_subscriptions').delete().eq('endpoint', endpoint);
}

export async function sendTestPushToStaff(staffUserId?: string, endpoint?: string): Promise<number> {
  const vapid = await getVapidConfig();
  let query = supabase.from('push_subscriptions').select('endpoint, p256dh, auth');
  if (endpoint) {
    query = query.eq('endpoint', endpoint);
  } else if (staffUserId) {
    query = query.eq('staff_user_id', staffUserId);
  }

  const { data: subs } = await query;
  if (!subs?.length) return 0;

  const payload: PushPayload = {
    title: 'CTWT Inbox — Push Activo',
    body: 'Las notificaciones en segundo plano están funcionando en este dispositivo.',
    url: '/dashboard/',
    tag: 'ctwt-push-test',
  };

  const results = await Promise.all(subs.map((s) => deliverToSubscription(s, payload, vapid)));
  return results.filter(Boolean).length;
}

export async function notifyInboundMessagePush(
  conversationId: string,
  messageBody: string
): Promise<void> {
  const { data: conv } = await supabase
    .from('conversations')
    .select('id, wa_user_id, customer_name, mode')
    .eq('id', conversationId)
    .maybeSingle();

  const { data: activeStaff } = await supabase
    .from('staff_users')
    .select('id')
    .eq('is_active', true);

  const activeIds = new Set((activeStaff ?? []).map((s: any) => s.id));

  const { data: subs } = await supabase
    .from('push_subscriptions')
    .select('endpoint, p256dh, auth, staff_user_id');

  const validSubs = (subs ?? []).filter(
    (s: any) => !s.staff_user_id || activeIds.has(s.staff_user_id)
  );
  if (!validSubs.length) return;

  const vapid = await getVapidConfig();
  const senderLabel = conv?.customer_name || conv?.wa_user_id || 'Cliente de WhatsApp';
  const modePrefix = conv?.mode === 'human' ? '👤 [Atención Humana] ' : '💬 ';

  const payload: PushPayload = {
    title: `${modePrefix}${senderLabel}`,
    body: (messageBody || 'Nuevo mensaje recibido').slice(0, 180),
    conversationId,
    url: `/dashboard/?conv=${encodeURIComponent(conversationId)}`,
    tag: `conv-${conversationId}`,
  };

  await Promise.allSettled(validSubs.map((s: any) => deliverToSubscription(s, payload, vapid)));
}
