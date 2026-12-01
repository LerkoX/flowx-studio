-- YAML 快照历史：workflow 模板与 execution 运行时快照的 append-only 版本链。
-- object_type='workflow'  → object_id = workflows.id，yaml_content = 全量模板 yaml_config；
-- object_type='execution' → object_id = executions.id，yaml_content = 剥离 runtime 段后的快照。
-- object_id 多态指向两张表，不建外键；workflow 删除由服务层显式清理。
CREATE TABLE workflow_yaml_snapshots (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    object_type  TEXT    NOT NULL CHECK (object_type IN ('workflow', 'execution')),
    object_id    INTEGER NOT NULL,
    revision     INTEGER NOT NULL,              -- 对象内单调递增，从 1 开始；剪枝后允许出现空洞
    yaml_content TEXT    NOT NULL,
    yaml_sha256  TEXT    NOT NULL,              -- yaml_content 的 hex sha256（64 字符），去重键
    source       TEXT    NOT NULL DEFAULT 'edit', -- create|edit|restore|run|finish|continue|reset
    note         TEXT,                            -- 用户/系统备注（restore 自动写 "restored from rev N"）
    size_bytes   INTEGER NOT NULL DEFAULT 0,
    created_at   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_wys_object_revision
    ON workflow_yaml_snapshots (object_type, object_id, revision);
CREATE INDEX IF NOT EXISTS idx_wys_object_recency
    ON workflow_yaml_snapshots (object_type, object_id, id DESC);
