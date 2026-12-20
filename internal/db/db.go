package db

import (
	"database/sql"
	"embed"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/jmoiron/sqlx"
	_ "modernc.org/sqlite"
)

//go:embed migrations/*.sql
var migrationsFS embed.FS

// DB 包装 sqlx.DB
type DB struct {
	*sqlx.DB
}

// New 创建数据库连接并执行迁移
func New(dbPath string) (*DB, error) {
	// 确保目录存在
	dir := filepath.Dir(dbPath)
	if err := os.MkdirAll(dir, 0755); err != nil {
		return nil, fmt.Errorf("failed to create db directory: %w", err)
	}

	// 打开数据库：DSN 级 _pragma 对连接池中的每个连接生效；
	// MaxOpenConns(1) 串行化进程内写事务，彻底避免 SQLITE_BUSY 静默丢写
	//
	// temp_store(MEMORY)：SQLite 的排序/临时 b-tree 不进磁盘临时文件。
	// 少了它，ORDER BY ... LIMIT ? OFFSET ? 在保留行数超过 ~150 时会溢出到
	// %TEMP% 写临时文件；宿主进程的临时目录不可写（沙箱/权限）时 SQLite 报
	// 「unable to open database file (14)」——实测 page_size=100 的第 2 页即挂，
	// 前端 loadNodes 循环拉全量分页直接抛错 → 节点面板空白。
	dsn := dbPath + "?_fk=1&_pragma=busy_timeout(5000)&_pragma=temp_store(MEMORY)"
	if !strings.Contains(dbPath, ":memory:") {
		dsn += "&_pragma=journal_mode(WAL)"
	}
	db, err := sqlx.Open("sqlite", dsn)
	if err != nil {
		return nil, fmt.Errorf("failed to open database: %w", err)
	}
	db.SetMaxOpenConns(1)

	// 启用外键
	if _, err := db.Exec("PRAGMA foreign_keys = ON"); err != nil {
		return nil, fmt.Errorf("failed to enable foreign keys: %w", err)
	}

	// 文件型数据库启用 WAL 和 busy timeout，以支持多进程并发访问
	if !strings.Contains(dbPath, ":memory:") {
		if _, err := db.Exec("PRAGMA busy_timeout=5000"); err != nil {
			return nil, fmt.Errorf("failed to set busy timeout: %w", err)
		}
		var journalMode string
		if err := db.Get(&journalMode, "PRAGMA journal_mode"); err != nil {
			return nil, fmt.Errorf("failed to query journal_mode: %w", err)
		}
		if !strings.EqualFold(journalMode, "wal") {
			if _, err := db.Exec("PRAGMA journal_mode=WAL"); err != nil {
				return nil, fmt.Errorf("failed to enable WAL mode: %w", err)
			}
		}
	}

	// 执行迁移
	if err := runMigrations(db); err != nil {
		return nil, fmt.Errorf("failed to run migrations: %w", err)
	}

	return &DB{db}, nil
}

func runMigrations(db *sqlx.DB) error {
	// 建表重建类迁移（如 011 节点多版本）需要 DROP TABLE，
	// 期间关闭外键强制检查；PRAGMA foreign_keys 在事务内无效，故在事务外设置。
	// 进程内单连接（MaxOpenConns(1)），迁移结束后恢复。
	if _, err := db.Exec("PRAGMA foreign_keys = OFF"); err != nil {
		return err
	}
	defer db.Exec("PRAGMA foreign_keys = ON") //nolint:errcheck

	// 创建迁移记录表
	if _, err := db.Exec(`
		CREATE TABLE IF NOT EXISTS schema_migrations (
			version     INTEGER PRIMARY KEY,
			applied_at  DATETIME DEFAULT CURRENT_TIMESTAMP
		)
	`); err != nil {
		return err
	}

	// 读取迁移文件
	entries, err := migrationsFS.ReadDir("migrations")
	if err != nil {
		return err
	}

	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".sql") {
			continue
		}

		// 解析版本号，格式: 001_init.sql
		versionStr := strings.Split(entry.Name(), "_")[0]
		version, err := strconv.Atoi(versionStr)
		if err != nil {
			continue
		}

		// 检查是否已应用
		var applied int
		err = db.Get(&applied, "SELECT COUNT(*) FROM schema_migrations WHERE version = ?", version)
		if err != nil {
			return err
		}
		if applied > 0 {
			continue
		}

		// 读取并执行迁移
		f, err := migrationsFS.Open("migrations/" + entry.Name())
		if err != nil {
			return err
		}
		content, err := io.ReadAll(f)
		f.Close()
		if err != nil {
			return err
		}

		// 在事务中执行
		tx, err := db.Beginx()
		if err != nil {
			return err
		}

		if _, err := tx.Exec(string(content)); err != nil {
			tx.Rollback()
			return fmt.Errorf("migration %s failed: %w", entry.Name(), err)
		}

		if _, err := tx.Exec("INSERT INTO schema_migrations (version) VALUES (?)", version); err != nil {
			tx.Rollback()
			return err
		}

		if err := tx.Commit(); err != nil {
			return err
		}
	}

	return nil
}

// Close 关闭数据库连接
func (db *DB) Close() error {
	return db.DB.Close()
}

// Beginx 开始事务
func (db *DB) Beginx() (*sqlx.Tx, error) {
	return db.DB.Beginx()
}

// QueryRowx 查询单行
func (db *DB) QueryRowx(query string, args ...interface{}) *sqlx.Row {
	return db.DB.QueryRowx(query, args...)
}

// Queryx 查询多行
func (db *DB) Queryx(query string, args ...interface{}) (*sqlx.Rows, error) {
	return db.DB.Queryx(query, args...)
}

// Exec 执行 SQL
func (db *DB) Exec(query string, args ...interface{}) (sql.Result, error) {
	return db.DB.Exec(query, args...)
}

// Get 查询单行到结构体
func (db *DB) Get(dest interface{}, query string, args ...interface{}) error {
	return db.DB.Get(dest, query, args...)
}

// Select 查询多行到切片
func (db *DB) Select(dest interface{}, query string, args ...interface{}) error {
	return db.DB.Select(dest, query, args...)
}
