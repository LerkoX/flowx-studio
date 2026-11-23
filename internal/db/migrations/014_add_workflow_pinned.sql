-- 流水线置顶：pinned=1 排在列表最前；同置顶按 pinned_at 倒序（后置顶的在前）
ALTER TABLE workflows ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;
ALTER TABLE workflows ADD COLUMN pinned_at DATETIME;
CREATE INDEX IF NOT EXISTS idx_workflows_pinned ON workflows(pinned, pinned_at);
