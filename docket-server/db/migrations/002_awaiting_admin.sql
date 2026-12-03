-- When the ticket started waiting for an admin to route it, for the admin
-- console's Incoming tab (GET /api/tickets/incoming):
-- - set on creation, and whenever the ticket goes back to Unassigned
--   (PATCH /:id/assign with no agent, or its agent being removed);
-- - set when an agent escalates it;
-- - cleared when an admin assigns it, or when it leaves Escalated.
-- An escalated ticket keeps its old assignee until an admin acts, so this
-- column, not assigned_agent_id, is what says it still needs routing.
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS awaiting_admin_since TIMESTAMPTZ;

-- Existing tickets: unassigned ones have waited since they were created.
-- An escalated ticket's last change was most likely the escalation; any an
-- admin already re-routed leave Incoming once they're assigned again.
UPDATE tickets SET awaiting_admin_since = created_at
WHERE status = 'Created' AND assigned_agent_id IS NULL AND awaiting_admin_since IS NULL;
UPDATE tickets SET awaiting_admin_since = updated_at
WHERE status = 'Escalated' AND awaiting_admin_since IS NULL;
