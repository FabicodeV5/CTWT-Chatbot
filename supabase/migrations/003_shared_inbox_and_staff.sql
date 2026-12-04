-- 003_shared_inbox_and_staff.sql
-- Shared WhatsApp Team Inbox: Staff profiles, message attribution, inbox state, and Realtime RLS.

CREATE OR REPLACE FUNCTION public.set_updated_at()
RETURNS trigger
LANGUAGE plpgsql
AS $$ BEGIN NEW.updated_at = now(); RETURN NEW; END; $$;

-- 1. Staff users linked to Supabase Auth
CREATE TABLE IF NOT EXISTS public.staff_users (
  id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  email text NOT NULL UNIQUE,
  full_name text NOT NULL,
  role text NOT NULL DEFAULT 'agent' CHECK (role IN ('admin', 'agent')),
  branch text NOT NULL DEFAULT 'All' CHECK (branch IN ('Mandela Ave', 'Giftland Mall', 'All')),
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

DROP TRIGGER IF EXISTS trg_staff_users_updated_at ON public.staff_users;
CREATE TRIGGER trg_staff_users_updated_at
  BEFORE UPDATE ON public.staff_users
  FOR EACH ROW
  EXECUTE FUNCTION public.set_updated_at();

-- 2. Attribution columns on messages
ALTER TABLE public.messages
  ADD COLUMN IF NOT EXISTS staff_user_id uuid REFERENCES public.staff_users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS staff_name text,
  ADD COLUMN IF NOT EXISTS delivery_status text DEFAULT 'sent';

CREATE INDEX IF NOT EXISTS idx_messages_staff_user_id
  ON public.messages (staff_user_id)
  WHERE staff_user_id IS NOT NULL;

-- 3. Inbox state & assignment columns on conversations
ALTER TABLE public.conversations
  ADD COLUMN IF NOT EXISTS assigned_staff_id uuid REFERENCES public.staff_users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS assigned_staff_name text,
  ADD COLUMN IF NOT EXISTS unread_count integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_message_preview text,
  ADD COLUMN IF NOT EXISTS last_message_sender text;

CREATE INDEX IF NOT EXISTS idx_conversations_last_message_at
  ON public.conversations (last_message_at DESC);

-- 4. Link customer_sales optionally to staff_user_id
ALTER TABLE public.customer_sales
  ADD COLUMN IF NOT EXISTS staff_user_id uuid REFERENCES public.staff_users(id) ON DELETE SET NULL;

-- 5. Atomic trigger to keep conversation preview and unread_count updated on every message
CREATE OR REPLACE FUNCTION public.sync_conversation_on_message()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$ BEGIN UPDATE public.conversations SET last_message_at = COALESCE(NEW.created_at, now()), last_message_preview = LEFT(NEW.body, 240), last_message_sender = CASE WHEN NEW.sender = 'staff' THEN COALESCE(NEW.staff_name, 'staff') ELSE NEW.sender END, unread_count = CASE WHEN NEW.sender = 'customer' THEN COALESCE(unread_count, 0) + 1 WHEN NEW.sender = 'staff' THEN 0 ELSE COALESCE(unread_count, 0) END WHERE id = NEW.conversation_id;    RETURN NEW; END; $$;

DROP TRIGGER IF EXISTS trg_messages_sync_conversation ON public.messages;
CREATE TRIGGER trg_messages_sync_conversation
  AFTER INSERT ON public.messages
  FOR EACH ROW
  EXECUTE FUNCTION public.sync_conversation_on_message();

-- 6. Backfill conversation previews from latest existing message
UPDATE public.conversations c
SET
  last_message_preview = LEFT(sub.body, 240),
  last_message_sender = COALESCE(sub.staff_name, sub.sender)
FROM (
  SELECT DISTINCT ON (conversation_id)
    conversation_id,
    body,
    sender,
    staff_name
  FROM public.messages
  ORDER BY conversation_id, created_at DESC
) sub
WHERE c.id = sub.conversation_id
  AND c.last_message_preview IS NULL;

-- 7. Helper & RLS policies for Supabase Realtime dashboard access
CREATE OR REPLACE FUNCTION public.is_active_staff()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$SELECT EXISTS ( SELECT 1 FROM public.staff_users su WHERE su.id = auth.uid() AND su.is_active = true );$$;

ALTER TABLE public.staff_users ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "service_role_all_staff_users" ON public.staff_users;
CREATE POLICY "service_role_all_staff_users"
  ON public.staff_users
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

DROP POLICY IF EXISTS "active_staff_read_staff_users" ON public.staff_users;
CREATE POLICY "active_staff_read_staff_users"
  ON public.staff_users
  FOR SELECT
  TO authenticated
  USING (public.is_active_staff());

DROP POLICY IF EXISTS "active_staff_read_conversations" ON public.conversations;
CREATE POLICY "active_staff_read_conversations"
  ON public.conversations
  FOR SELECT
  TO authenticated
  USING (public.is_active_staff());

DROP POLICY IF EXISTS "active_staff_read_messages" ON public.messages;
CREATE POLICY "active_staff_read_messages"
  ON public.messages
  FOR SELECT
  TO authenticated
  USING (public.is_active_staff());

-- 8. Enable Supabase Realtime on conversations and messages
DO $$ BEGIN IF NOT EXISTS ( SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'conversations' ) THEN ALTER PUBLICATION supabase_realtime ADD TABLE public.conversations; END IF;    IF NOT EXISTS ( SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'messages' ) THEN ALTER PUBLICATION supabase_realtime ADD TABLE public.messages; END IF; END $$;
