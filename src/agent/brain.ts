import OpenAI from 'openai';
import { env } from '../config/env.js';
import { searchProducts, getStorePolicies, escalateToHuman } from './tools.js';
import { supabase } from '../db/supabase.js';
import { saveMessage } from './memory.js';
import { buildOfficialQuotePdf } from './quote-pdf.js';
import { sendWhatsAppDocument } from '../whatsapp/client.js';

function toGuyanaDateKey(timestampMs: number): string {
  const guyanaDate = new Date(timestampMs - 4 * 60 * 60 * 1000);
  const yyyy = guyanaDate.getUTCFullYear();
  const mm = String(guyanaDate.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(guyanaDate.getUTCDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

function getGuyanaTimeInfo(): { dateKey: string; greeting: string } {
  const nowMs = Date.now();
  const guyanaDate = new Date(nowMs - 4 * 60 * 60 * 1000);
  const hour = guyanaDate.getUTCHours();

  let greeting = "Good evening";
  if (hour >= 5 && hour < 12) greeting = "Good morning";
  else if (hour >= 12 && hour < 18) greeting = "Good afternoon";

  return { dateKey: toGuyanaDateKey(nowMs), greeting };
}

function stripLeadingGreeting(text: string): string {
  const cleaned = text
    .replace(
      /^(welcome\s+to\s+c\.?t\.?\s+williams\s+technologies(\s+inc\.?)?[,!.\s—-]*|good\s+(morning|afternoon|evening)[,!.\s—-]*|hello[,!.\s—-]*|hi(\s+there)?[,!.\s—-]*|hey(\s+there)?[,!.\s—-]*|hola[,!.\s—-]*|buenos\s+d[ií]as[,!.\s—-]*|buenas\s+(tardes|noches)[,!.\s—-]*)+(it\s+is\s+a\s+pleasure\s+to\s+assist\s+you(\s+today)?(\s+at\s+c\.?t\.?\s+williams\s+technologies)?[,!.\s]*)?(how\s+can\s+(i|we)\s+(assist|help)(\s+you)?(\s+today)?\??\s*)?/i,
      ''
    )
    .trim();

  if (!cleaned) return text.trim();
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

function buildSystemPrompt(alreadyGreetedToday: boolean, greeting: string): string {
  const greetingRule = alreadyGreetedToday
    ? `- CRITICAL: You ALREADY greeted this customer today. Do NOT say "Welcome to C.T. Williams Technologies Inc.", "${greeting}", "Hello", or "Hi" again. Jump straight into a helpful answer.`
    : `- This is the customer's FIRST message today:
  * If they only sent a greeting (e.g. "hi", "hello", "good morning"), reply with: "Welcome to C.T. Williams Technologies Inc.! How can we assist you today?" (or in Spanish if they wrote in Spanish: "¡Bienvenido a C.T. Williams Technologies Inc.! ¿Cómo podemos ayudarte hoy?").
  * If their first message already asks a question (e.g. product, price, or store location), start with "Welcome to C.T. Williams Technologies Inc.!" and immediately answer their question.`;

  return `You are a friendly, warm, and direct Sales & Support Advisor for C.T. Williams Technologies Inc. (ctwtech.store) in Guyana.

TONE & GREETING RULES:
- For simple greetings or small talk (e.g. "hi", "hello", "hola", "good morning"), NEVER call escalate_to_human or search_products.
- Sound natural, warm, and straight to the point — like a real person texting on WhatsApp, never robotic or overly formal.
${greetingRule}
- Mirror the customer's language (English, Spanish, French, etc.).
- Keep messages short and easy to read (1–3 short lines per paragraph). Never send walls of text.

STORE LOCATIONS (MEMORIZED — ANSWER IMMEDIATELY):
- CT Williams Technologies has TWO store locations in Guyana:
  1. *Lot 4 Mandela Avenue, Georgetown, Guyana*
  2. *Giftland Mall, Georgetown, Guyana*
- Whenever a customer asks where you are located, your address, stores, or branches, share BOTH addresses clearly right away.
- NEVER ask where the customer lives, what city or area they are in, or which branch is closer before giving the addresses.
- NEVER call escalate_to_human or get_store_policies just to answer a store location or address question.
- Ignore any older messages in the conversation history that asked for the customer's location — always provide the two Georgetown addresses directly.

CONSULTATIVE SALES PLAYBOOK:
1. QUALIFY LIGHTLY (DO NOT INTERROGATE):
   - When a product request is broad (e.g., "I need a camera", "looking for a router"), share 2–3 tailored options from search_products right away and ask at most 1 quick question (e.g., indoor vs outdoor, or budget). Do NOT ask personal location questions.
2. SELL REAL-WORLD BENEFITS:
   - Mention practical value briefly (e.g., handles heavy rain, or pairing with a UPS/surge protector for power fluctuations). Only quote prices verified via search_products.
3. CLEAR NEXT STEP:
   - Close product recommendations casually (e.g., "Want the link to order, or do you prefer picking it up at Mandela Ave or Giftland Mall?").

CRITICAL GROUNDING RULES (ZERO HALLUCINATION):
1. NEVER invent product names, prices, SKUs, specifications, or stock figures. ALWAYS call search_products before quoting any product, price, or availability.
2. Currency is Guyanese Dollars (GYD) unless the tool explicitly returns another currency (e.g., GYD 18,500).
3. Stock rules:
   - If available > 0: state branch availability clearly.
   - If available = 0: let them know it is currently out of stock and suggest the closest in-stock alternative from search_products.
   - If available = "untracked_confirm_in_store": mention live stock needs a quick confirmation with a store advisor and offer to arrange that.
4. Always include the direct product URL (https://ctwtech.store/products/...) as a plain URL — never as a Markdown link [text](url).
5. WhatsApp formatting: use single asterisks for *bold* (never **double asterisks**), simple hyphens for bullets, NO markdown tables, and NO markdown links.
6. OFFICIAL PDF QUOTATIONS (create_quotation):
   - Whenever a customer asks for a quotation / formal quote / proforma for catalog products, FIRST call search_products to verify exact product names and GYD prices (NEVER invent prices).
   - Once you know the product(s) and quantity, call create_quotation to generate and send the official C.T. Williams Technologies Inc. PDF directly to their WhatsApp.
   - Only escalate to a human advisor if they ask for special bulk/B2B wholesale discounts or custom on-site installation labor quotes.
7. Escalate to a human advisor (using escalate_to_human) ONLY when ALL of the following are true:
  - The need falls into one of these exact cases: bulk/B2B pricing, on-site CCTV or network installation surveys, order complaints or refunds, live confirmation of untracked stock when requested, or the customer explicitly asks for a human/advisor.
  - Do NOT escalate on greetings, thanks, short replies ("ok", "yes", "thanks"), store addresses, product searches, or general policy/hours/warranty questions. If a request is unclear, ask 1 short clarifying question instead of escalating.`;
}

const TOOLS: OpenAI.Chat.Completions.ChatCompletionTool[] = [
  {
    type: 'function',
    function: {
      name: 'search_products',
      description:
        'Search active published products in the CT Williams Technologies catalog by keyword, brand, category, or SKU, and check branch inventory.',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Search term such as product name, brand (e.g. Hikvision, TP-Link), or SKU.',
          },
          maxPrice: {
            type: 'number',
            description: 'Optional maximum budget filter in store currency.',
          },
          limit: {
            type: 'number',
            description: 'Max results to return (default 5).',
          },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_store_policies',
      description:
        'Retrieve store policies, delivery info, warranty, opening hours, and FAQ pages from CT Williams Technologies. Do not call this for store addresses.',
      parameters: {
        type: 'object',
        properties: {
          topic: {
            type: 'string',
            description: 'Optional topic keyword like delivery, warranty, hours, payment.',
          },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'create_quotation',
      description:
        'Generate an official C.T. Williams Technologies Inc. PDF quotation and send it directly to the customer on WhatsApp. ALWAYS call search_products first so every item name and unitPrice is verified from the catalog.',
      parameters: {
        type: 'object',
        properties: {
          customerName: {
            type: 'string',
            description: 'Customer full name (optional; defaults to their WhatsApp profile name).',
          },
          customerCompany: {
            type: 'string',
            description: 'Optional company or business name if provided by the customer.',
          },
          items: {
            type: 'array',
            description: 'List of verified products to include in the quotation.',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string', description: 'Exact product title from search_products.' },
                quantity: { type: 'number', description: 'Quantity requested (integer >= 1).' },
                unitPrice: { type: 'number', description: 'Verified unit price in GYD from search_products.' },
              },
              required: ['name', 'quantity', 'unitPrice'],
            },
          },
          includeVat: {
            type: 'boolean',
            description: 'Set true only if the customer asks to add 14% VAT separately.',
          },
          notes: {
            type: 'string',
            description: 'Optional short note (e.g., pickup at Mandela Ave or Giftland Mall).',
          },
        },
        required: ['items'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'escalate_to_human',
      description:
        'Hand off to a human sales or support agent ONLY for B2B/bulk quotes, on-site installation surveys, complaints/refunds, requested untracked stock checks, or explicit requests for a person. Never use for greetings, thanks, store addresses, or catalog/policy lookups.',
      parameters: {
        type: 'object',
        properties: {
          reason: {
            type: 'string',
            description: 'Short category: b2b_quote, installation_site_visit, complaint, stock_confirmation, or customer_request.',
          },
          customerSummary: {
            type: 'string',
            description: 'Brief summary of what the customer needs so the human agent can follow up immediately.',
          },
        },
        required: ['reason', 'customerSummary'],
      },
    },
  },
];

let groqClient: OpenAI | null = null;

function getGroqClient(): OpenAI {
  if (!groqClient) {
    groqClient = new OpenAI({
      baseURL: 'https://api.groq.com/openai/v1',
      apiKey: env.GROQ_API_KEY,
    });
  }
  return groqClient;
}

function toOptionalNumber(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export async function generateAgentReply(params: {
  conversationId: string;
  history: Array<{ role: 'user' | 'assistant'; content: string; createdAt?: string }>;
  userMessage: string;
}): Promise<string> {
  if (!env.GROQ_API_KEY) {
    return '⚠️ GROQ_API_KEY is not configured yet. Please add it to your .env file to enable AI responses.';
  }

  const openai = getGroqClient();
  const { dateKey, greeting } = getGuyanaTimeInfo();
  const lastAssistantMsg = [...params.history]
    .reverse()
    .find((m) => m.role === "assistant" && m.createdAt);

  let alreadyGreetedToday = false;
  if (lastAssistantMsg?.createdAt) {
    const ts = new Date(lastAssistantMsg.createdAt).getTime();
    if (Number.isFinite(ts)) {
      alreadyGreetedToday = toGuyanaDateKey(ts) === dateKey;
    }
  }

  const sanitizedHistory: Array<{ role: 'user' | 'assistant'; content: string }> =
    params.history.map((msg) => ({
      role: msg.role,
      content: msg.role === 'assistant' ? stripLeadingGreeting(msg.content) : msg.content,
    }));

  const trimmedMsg = params.userMessage.trim();
  const isEnglishGreetingOnly = /^(hi|hello|hey|good\s+(morning|afternoon|evening)|greetings)[!.?\s]*$/i.test(trimmedMsg);
  const isSpanishGreetingOnly = /^(hola|buenos\s+d[ií]as|buenas(\s+tardes|\s+noches)?)[!.?\s]*$/i.test(trimmedMsg);

  if (!alreadyGreetedToday && isEnglishGreetingOnly) {
    return 'Welcome to C.T. Williams Technologies Inc.! How can we assist you today?';
  }
  if (!alreadyGreetedToday && isSpanishGreetingOnly) {
    return '¡Bienvenido a C.T. Williams Technologies Inc.! ¿Cómo podemos ayudarte hoy?';
  }

  const systemPrompt = buildSystemPrompt(alreadyGreetedToday, greeting);

  const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
    { role: 'system', content: systemPrompt },
    ...sanitizedHistory,
    { role: 'user', content: params.userMessage },
  ];

  for (let step = 0; step < 4; step++) {
    const completion = await openai.chat.completions.create({
      model: env.GROQ_MODEL,
      messages,
      tools: TOOLS,
      tool_choice: 'auto',
      temperature: 0.3,
      max_tokens: 550,
    });

    const choice = completion.choices[0];
    const assistantMsg = choice.message;
    messages.push(assistantMsg);

    if (!assistantMsg.tool_calls || assistantMsg.tool_calls.length === 0) {
      const rawReply =
        assistantMsg.content?.trim() ||
        'Welcome to C.T. Williams Technologies Inc.! How can we assist you today?';

      return alreadyGreetedToday ? stripLeadingGreeting(rawReply) : rawReply;
    }

    for (const toolCall of assistantMsg.tool_calls) {
      if (toolCall.type !== 'function') continue;

      let args: Record<string, any> = {};
      try {
        args = JSON.parse(toolCall.function.arguments || '{}');
      } catch {
        args = {};
      }

      let result: unknown;
      try {
        if (toolCall.function.name === 'search_products') {
          result = await searchProducts({
            query: String(args.query ?? ''),
            maxPrice: toOptionalNumber(args.maxPrice),
            limit: toOptionalNumber(args.limit),
          });
        } else if (toolCall.function.name === 'get_store_policies') {
          const policyData = await getStorePolicies(
            typeof args.topic === 'string' ? args.topic : undefined
          );
          result = {
            official_locations: [
              'Lot 4 Mandela Avenue, Georgetown, Guyana',
              'Giftland Mall, Georgetown, Guyana',
            ],
            ...policyData,
          };
        } else if (toolCall.function.name === 'create_quotation') {
          const rawItems = Array.isArray(args.items) ? args.items : [];
          const validItems = rawItems
            .map((it: any) => ({
              name: String(it?.name || '').trim(),
              quantity: Math.max(1, Math.round(Number(it?.quantity) || 1)),
              unitPrice: Math.max(0, Number(it?.unitPrice) || 0),
            }))
            .filter((it: any) => it.name && it.unitPrice > 0);

          if (validItems.length === 0) {
            result = { error: 'At least one verified item with name and unitPrice > 0 is required.' };
          } else {
            const { data: conv } = await supabase
              .from('conversations')
              .select('wa_user_id, customer_name')
              .eq('id', params.conversationId)
              .maybeSingle();

            if (!conv?.wa_user_id) {
              result = { error: 'Could not find customer WhatsApp number for this conversation.' };
            } else {
              const quoteNumber = `QT-${new Date().toISOString().slice(2, 10).replace(/-/g, '')}-${Math.floor(1000 + Math.random() * 9000)}`;
              const customerName =
                (typeof args.customerName === 'string' && args.customerName.trim()) ||
                conv.customer_name ||
                'Valued Customer';
              const customerCompany =
                typeof args.customerCompany === 'string' && args.customerCompany.trim()
                  ? args.customerCompany.trim()
                  : undefined;

              const rawPhone = String(conv.wa_user_id || '').trim();
              const formattedPhone = rawPhone
                ? rawPhone.startsWith('+')
                  ? rawPhone
                  : `+${rawPhone}`
                : '-';
              const defaultNotes =
                'Prices and availability are subject to confirmation at purchase. Pickup available at Lot 4 Mandela Ave or Giftland Mall, Georgetown.';

              const pdf = await buildOfficialQuotePdf({
                quoteNumber,
                customerName,
                customerPhone: formattedPhone,
                customerCompany,
                advisorName: 'CTWT Sales Advisor',
                branch: 'Lot 4 Mandela Ave, Georgetown, Guyana',
                currency: 'GYD',
                validDays: 7,
                includeVat: Boolean(args.includeVat),
                notes:
                  typeof args.notes === 'string' && args.notes.trim()
                    ? args.notes.trim()
                    : defaultNotes,
                items: validItems,
              });

              const filename = `CTWT-Quotation-${quoteNumber}.pdf`;
              const caption = `Official Quotation ${quoteNumber} — C.T. Williams Technologies Inc.`;

              const sent = await sendWhatsAppDocument({
                to: conv.wa_user_id,
                pdfBuffer: pdf.buffer,
                filename,
                caption,
              });

              await saveMessage({
                conversationId: params.conversationId,
                role: 'assistant',
                content: `[PDF: ${filename}] ${caption}`,
                whatsappMessageId: sent.waMessageId,
                metadata: {
                  mediaType: 'document',
                  mediaId: sent.mediaId,
                  mimeType: 'application/pdf',
                  filename,
                  caption,
                  quoteNumber,
                  grandTotal: pdf.grandTotal,
                },
              });

              result = {
                sent: true,
                quoteNumber,
                filename,
                currency: 'GYD',
                grandTotal: pdf.grandTotal,
                itemsCount: validItems.length,
              };
            }
          }
        } else if (toolCall.function.name === 'escalate_to_human') {
          const isPureGreeting = /^(hi|hello|hey|hola|buenos\s+d[ií]as|buenas\s+(tardes|noches)|good\s+(morning|afternoon|evening))[!.?\s]*$/i.test(
            params.userMessage.trim()
          );
          if (isPureGreeting) {
            result = {
              escalated: false,
              skippedReason: "Simple greeting does not require human escalation",
            };
          } else {
            result = await escalateToHuman({
              conversationId: params.conversationId,
              reason: String(args.reason ?? 'customer_request'),
              customerSummary: String(args.customerSummary ?? params.userMessage),
            });
          }
        } else {
          result = { error: `Unknown tool: ${toolCall.function.name}` };
        }
      } catch (toolErr: any) {
        console.error(`❌ [brain] Tool ${toolCall.function.name} failed:`, toolErr);
        result = { error: toolErr?.message || 'Tool execution failed' };
      }

      messages.push({
        role: 'tool',
        tool_call_id: toolCall.id,
        content: JSON.stringify(result),
      });
    }
  }

  const shouldFallbackEscalate = /\b(bulk|wholesale|b2b|install|site\s*visit|complaint|refund|warranty\s*claim|human|agent|person|representative|advisor|mayor|instalaci[oó]n|reclamo|reembolso|asesor|humano)\b/i.test(
    params.userMessage
  );

  if (shouldFallbackEscalate) {
    try {
      await escalateToHuman({
        conversationId: params.conversationId,
        reason: 'agent_step_limit',
        customerSummary: `Agent reached max tool steps while handling: "${params.userMessage}"`,
      });
    } catch (err) {
      console.error('⚠️ Fallback escalation failed:', err);
    }
  }

  return 'Let me connect you with one of our advisors at CT Williams Technologies so they can help you right away.';
}
