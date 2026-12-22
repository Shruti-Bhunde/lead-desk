-- Indexes for leads list ordering, team/owner scoping, and note counts/lookups.
CREATE INDEX IF NOT EXISTS idx_leads_created_at ON leads (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_notes_lead_id ON notes (lead_id);
CREATE INDEX IF NOT EXISTS idx_leads_team_owner ON leads (team, owner_id);
