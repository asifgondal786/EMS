CREATE TABLE IF NOT EXISTS mutation_receipts (
  id TEXT NOT NULL,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  response TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (id, user_id)
);
ALTER TABLE public.mutation_receipts ENABLE ROW LEVEL SECURITY;