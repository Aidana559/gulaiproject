BEGIN;
ALTER TABLE public.conversation_members ADD COLUMN IF NOT EXISTS typing_until timestamptz;
COMMIT;
