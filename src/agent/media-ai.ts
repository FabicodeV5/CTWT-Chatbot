import OpenAI, { toFile } from 'openai';
import { env } from '../config/env.js';

const MAX_MEDIA_BYTES = 15 * 1024 * 1024; // 15 MB safety cap

let groqMediaClient: OpenAI | null = null;

function getGroqClient(): OpenAI | null {
  if (!env.GROQ_API_KEY) return null;
  if (!groqMediaClient) {
    groqMediaClient = new OpenAI({
      baseURL: 'https://api.groq.com/openai/v1',
      apiKey: env.GROQ_API_KEY,
    });
  }
  return groqMediaClient;
}

export async function downloadWhatsAppMediaBuffer(
  mediaId: string
): Promise<{ buffer: Buffer; mimeType: string } | null> {
  if (!env.WHATSAPP_ACCESS_TOKEN || !mediaId) return null;

  const metaUrl = `https://graph.facebook.com/${env.WHATSAPP_API_VERSION}/${encodeURIComponent(mediaId)}`;
  const metaRes = await fetch(metaUrl, {
    headers: { Authorization: `Bearer ${env.WHATSAPP_ACCESS_TOKEN}` },
  });

  if (!metaRes.ok) {
    console.error(`❌ [media-ai] Meta media lookup failed (${metaRes.status})`);
    return null;
  }

  const metaJson = (await metaRes.json()) as {
    url?: string;
    mime_type?: string;
    file_size?: number;
  };

  if (!metaJson.url) return null;
  if (metaJson.file_size && metaJson.file_size > MAX_MEDIA_BYTES) {
    console.warn(`⚠️ [media-ai] Media ${mediaId} exceeds 15MB (${metaJson.file_size} bytes)`);
    return null;
  }

  const binRes = await fetch(metaJson.url, {
    headers: { Authorization: `Bearer ${env.WHATSAPP_ACCESS_TOKEN}` },
  });

  if (!binRes.ok) {
    console.error(`❌ [media-ai] Binary download failed (${binRes.status})`);
    return null;
  }

  const arrayBuf = await binRes.arrayBuffer();
  if (arrayBuf.byteLength === 0 || arrayBuf.byteLength > MAX_MEDIA_BYTES) {
    return null;
  }

  const cleanMime = (
    metaJson.mime_type ||
    binRes.headers.get('content-type') ||
    'application/octet-stream'
  )
    .split(';')[0]
    .trim();

  return {
    buffer: Buffer.from(arrayBuf),
    mimeType: cleanMime,
  };
}

function audioExtensionFromMime(mimeType: string): string {
  const m = mimeType.toLowerCase();
  if (m.includes('ogg') || m.includes('opus')) return 'ogg';
  if (m.includes('mp4') || m.includes('m4a') || m.includes('aac')) return 'm4a';
  if (m.includes('mpeg') || m.includes('mp3')) return 'mp3';
  if (m.includes('wav')) return 'wav';
  if (m.includes('webm')) return 'webm';
  return 'ogg';
}

export async function transcribeWhatsAppAudio(mediaId: string): Promise<string | null> {
  const client = getGroqClient();
  if (!client) return null;

  try {
    const media = await downloadWhatsAppMediaBuffer(mediaId);
    if (!media) return null;

    const ext = audioExtensionFromMime(media.mimeType);
    const file = await toFile(media.buffer, `voice-note.${ext}`, { type: media.mimeType });

    const transcription = await client.audio.transcriptions.create({
      file,
      model: env.GROQ_AUDIO_MODEL,
      temperature: 0,
    });

    const text = transcription.text?.trim() || '';
    return text.length > 0 ? text : null;
  } catch (err) {
    console.error('❌ [media-ai] Audio transcription failed:', err);
    return null;
  }
}

export async function analyzeWhatsAppImage(
  mediaId: string,
  caption?: string
): Promise<string | null> {
  const client = getGroqClient();
  if (!client) return null;

  try {
    const media = await downloadWhatsAppMediaBuffer(mediaId);
    if (!media) return null;

    const supportedImageMimes = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp'];
    const mime = supportedImageMimes.includes(media.mimeType.toLowerCase())
      ? media.mimeType.toLowerCase()
      : 'image/jpeg';

    const dataUrl = `data:${mime};base64,${media.buffer.toString('base64')}`;

    const prompt = [
      'Analyze this WhatsApp image sent by a customer to C.T. Williams Technologies Inc. (an electronics, CCTV, networking, solar, computer, and tech store in Guyana).',
      caption ? `Customer caption: "${caption}"` : '',
      'Provide a concise factual breakdown in 2-4 short bullet points:',
      '1. Exact product type, brand, model number, or SKU/part number if visible.',
      '2. Any visible label text, specs, ports, error messages, physical damage, or whether it is a payment receipt / invoice / quotation.',
      '3. Likely search keywords to look up this item in our store catalog.',
      'Be strictly factual — do not guess model numbers that are not legible.',
    ]
      .filter(Boolean)
      .join('\n');

    const completion = await client.chat.completions.create({
      model: env.GROQ_VISION_MODEL,
      temperature: 0.2,
      max_tokens: 300,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: prompt },
            { type: 'image_url', image_url: { url: dataUrl } },
          ],
        },
      ],
    });

    const description = completion.choices[0]?.message?.content?.trim() || '';
    return description.length > 0 ? description : null;
  } catch (err) {
    console.error('❌ [media-ai] Image vision analysis failed:', err);
    return null;
  }
}
