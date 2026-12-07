import { notifyInboundMessagePush } from '../crm/push.js';
import { supabase } from '../db/supabase.js';

export async function getOrCreateConversation(waUserId: string, profileName?: string) {
  const { data: existing } = await supabase
    .from('conversations')
    .select('*')
    .eq('wa_user_id', waUserId)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (existing) {
    await supabase
      .from('conversations')
      .update({
        last_message_at: new Date().toISOString(),
        ...(profileName && !existing.customer_name ? { customer_name: profileName } : {}),
      })
      .eq('id', existing.id);

    return existing;
  }

  const { data: created, error } = await supabase
    .from('conversations')
    .insert({
      wa_user_id: waUserId,
      customer_name: profileName ?? null,
      last_message_at: new Date().toISOString(),
    })
    .select('*')
    .single();

  if (error) {
    throw new Error(`Failed to create conversation: ${error.message}`);
  }

  return created;
}

export async function isDuplicateInboundMessage(waMessageId: string): Promise<boolean> {
  if (!waMessageId) return false;
  const { data } = await supabase
    .from('messages')
    .select('id')
    .eq('wa_message_id', waMessageId)
    .maybeSingle();

  return Boolean(data);
}

async function _saveMessageInternal(params: {
  conversationId: string;
  role: 'user' | 'assistant' | 'system' | 'staff';
  content: string;
  whatsappMessageId?: string | null;
  metadata?: Record<string, unknown>;
  staffUserId?: string | null;
  staffName?: string | null;
  deliveryStatus?: string;
}) {
  const isUser = params.role === 'user';
  const sender =
    params.role === 'user'
      ? 'customer'
      : params.role === 'assistant'
        ? 'bot'
        : 'staff';

  const { error } = await supabase.from('messages').insert({
    conversation_id: params.conversationId,
    wa_message_id: params.whatsappMessageId ?? null,
    direction: isUser ? 'in' : 'out',
    sender,
    body: params.content,
    tool_calls: params.metadata ?? null,
    staff_user_id: sender === 'staff' ? params.staffUserId ?? null : null,
    staff_name: sender === 'staff' ? params.staffName ?? null : null,
    delivery_status: isUser ? 'received' : params.deliveryStatus ?? 'sent',
  });

  if (error) {
    console.error('Failed to save message:', error.message);
  }

  const { error: rpcError } = await supabase.rpc('bump_conversation_on_message', {
    p_conversation_id: params.conversationId,
    p_sender: sender,
    p_preview: params.content,
    p_staff_user_id: sender === 'staff' ? params.staffUserId ?? null : null,
    p_staff_name: sender === 'staff' ? params.staffName ?? null : null,
  });

  if (rpcError) {
    await supabase
      .from('conversations')
      .update({
        last_message_at: new Date().toISOString(),
        last_message_preview: params.content.slice(0, 240),
        last_message_sender: sender,
      })
      .eq('id', params.conversationId);
  }
}

export async function getRecentMessages(conversationId: string, limit = 12) {
  const { data, error } = await supabase
    .from('messages')
    .select('sender, body, staff_name, created_at')
    .eq('conversation_id', conversationId)
    .in('sender', ['customer', 'bot', 'staff'])
    .order('created_at', { ascending: false })
    .limit(limit);

  if (error || !data) return [];

  return data.reverse().map((row: any) => ({
    role: (row.sender === 'customer' ? 'user' : 'assistant') as 'user' | 'assistant',
    content: row.sender === 'staff' && row.staff_name
      ? `[Advisor ${row.staff_name}]: ${row.body}`
      : row.body,
    createdAt: row.created_at,
  }));
}

export async function saveMessage(
  ...args: Parameters<typeof _saveMessageInternal>
): ReturnType<typeof _saveMessageInternal> {
  const result = await _saveMessageInternal(...args);
  const first = args[0] as { conversationId?: string; role?: string; content?: string } | undefined;
  if (first?.role === 'user' && first.conversationId) {
    notifyInboundMessagePush(first.conversationId, first.content || 'New message').catch((err) => {
      console.error('⚠️ [Push] Inbound notification error:', err);
    });
  }
  return result;
}
