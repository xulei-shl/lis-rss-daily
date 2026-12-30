/**
 * Database migration script
 *
 * Run this script to initialize the database:
 *   pnpm run db:migrate
 */

import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { config } from '../src/config.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

type TableInfo = { name: string };

function hasColumn(db: Database.Database, table: string, column: string): boolean {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as TableInfo[];
  return columns.some((item) => item.name === column);
}

function hasTable(db: Database.Database, table: string): boolean {
  const result = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = ?")
    .get(table) as { name: string } | undefined;
  return Boolean(result);
}

async function runMigrations() {
  console.log('🔧 Starting database migration...\n');

  // Ensure data directory exists
  const dbDir = path.dirname(config.databasePath);
  if (!fs.existsSync(dbDir)) {
    fs.mkdirSync(dbDir, { recursive: true });
    console.log(`📁 Created data directory: ${dbDir}`);
  }

  // Auto-backup database before migration
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, -5);
  const backupPath = config.databasePath.replace('.db', `.backup-${timestamp}.db`);
  if (fs.existsSync(config.databasePath)) {
    fs.copyFileSync(config.databasePath, backupPath);
    console.log(`💾 Database backed up to: ${backupPath}\n`);
  }

  // Connect to database
  const db = new Database(config.databasePath);
  console.log(`📦 Connected to database: ${config.databasePath}\n`);

  try {
    // Read all migration files
    const sqlDir = path.join(__dirname, '..', 'sql');
    const migrationFiles = fs
      .readdirSync(sqlDir)
      .filter((file) => /^\d+_.*\.sql$/.test(file))
      .sort((a, b) => a.localeCompare(b, 'en'));

    // 迁移台账：每个迁移文件成功执行后记录，后续运行不再重复执行
    db.exec(`
CREATE TABLE IF NOT EXISTS schema_migrations (
  name TEXT PRIMARY KEY,
  applied_at DATETIME DEFAULT CURRENT_TIMESTAMP
);`);
    const isMigrationApplied = db.prepare('SELECT 1 AS applied FROM schema_migrations WHERE name = ?');
    const markMigrationApplied = db.prepare('INSERT OR IGNORE INTO schema_migrations (name) VALUES (?)');

    // Execute migrations
    console.log('📜 Executing migration scripts...');
    for (const file of migrationFiles) {
      const fullPath = path.join(sqlDir, file);
      if (isMigrationApplied.get(file)) {
        console.log(`   - ${file}`);
        console.log('      → Skipped (already applied)');
        continue;
      }
      console.log(`   - ${file}`);
      let failed = false;
      try {

      // ============================================================
      // 001: 初始化脚本（新数据库时执行）
      // ============================================================
      if (file === '001_init.sql') {
        const hasUsers = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='users'").get();
        if (!hasUsers) {
          const sql = fs.readFileSync(fullPath, 'utf-8');
          db.exec(sql);
          console.log('      → Initialized database');
        } else {
          console.log('      → Skipped (already initialized)');
        }
        continue;
      }

      // ============================================================
      // 009: 添加 summary_type 字段
      // ============================================================
      // if (file === '009_add_summary_type.sql') {
      //   const hasSummaryType = hasColumn(db, 'daily_summaries', 'summary_type');
      //   if (!hasSummaryType) {
      //     db.exec('ALTER TABLE daily_summaries ADD COLUMN summary_type TEXT DEFAULT \'all\';');
      //     console.log('      → Added summary_type column');
      //   }
      //   db.exec('UPDATE daily_summaries SET summary_type = \'all\' WHERE summary_type IS NULL;');
      //   db.exec('DROP INDEX IF EXISTS idx_daily_summaries_user_date;');
      //   db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_daily_summaries_user_date_type ON daily_summaries(user_id, summary_date, summary_type);');
      //   db.exec('CREATE INDEX IF NOT EXISTS idx_daily_summaries_type ON daily_summaries(summary_type);');
      //   console.log('      → Migration completed');
      //   continue;
      // }

      // ============================================================
      // 010: 修复 daily_summaries 表的唯一约束
      // ============================================================
      // if (file === '010_fix_daily_summary_unique.sql') {
      //   const tableInfo = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='daily_summaries'").get() as { sql: string } | undefined;
      //   const needsFix = tableInfo?.sql.includes('UNIQUE(user_id, summary_date)') && !tableInfo?.sql.includes('UNIQUE(user_id, summary_date, summary_type)');

      //   if (needsFix) {
      //     const sql = fs.readFileSync(fullPath, 'utf-8');
      //     db.exec(sql);
      //     console.log('      → Fixed unique constraint');
      //   } else {
      //     console.log('      → Skipped (already correct)');
      //   }
      //   continue;
      // }

      // ============================================================
      // 011: 将历史数据中拒绝的文章标记为已读
      // ============================================================
      if (file === '011_mark_rejected_as_read.sql') {
        const hasIsReadColumn = hasColumn(db, 'articles', 'is_read');
        if (!hasIsReadColumn) {
          console.log('      → Skipped (is_read column not found, run 008_add_is_read.sql first)');
        } else {
          const sql = fs.readFileSync(fullPath, 'utf-8');
          db.exec(sql);
          const changes = db.prepare('SELECT changes() as count').get() as { count: number };
          console.log(`      → Marked ${changes.count} rejected articles as read`);
        }
        continue;
      }

      // ============================================================
      // 012: 添加期刊表和相关字段
      // ============================================================
      if (file === '012_add_journals.sql') {
        // 检查 journals 表是否已存在
        const hasJournalsTable = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='journals'").get();

        if (!hasJournalsTable) {
          // 1. 创建 journals 表
          db.exec(`
CREATE TABLE IF NOT EXISTS journals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  source_type TEXT NOT NULL CHECK(source_type IN ('cnki', 'rdfybk', 'lis')),
  source_url TEXT,
  journal_code TEXT,
  publication_cycle TEXT NOT NULL,
  issues_per_year INTEGER NOT NULL,
  volume_offset INTEGER DEFAULT 1956,
  last_year INTEGER,
  last_issue INTEGER,
  last_volume INTEGER,
  status TEXT DEFAULT 'active' CHECK(status IN ('active', 'inactive')),
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);`);
          db.exec('CREATE INDEX IF NOT EXISTS idx_journals_user_id ON journals(user_id);');
          db.exec('CREATE INDEX IF NOT EXISTS idx_journals_status ON journals(status);');
          db.exec('CREATE INDEX IF NOT EXISTS idx_journals_source_type ON journals(source_type);');
          console.log('      → Created journals table');

          // 2. 创建 journal_crawl_logs 表
          db.exec(`
CREATE TABLE IF NOT EXISTS journal_crawl_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  journal_id INTEGER NOT NULL,
  crawl_year INTEGER NOT NULL,
  crawl_issue INTEGER NOT NULL,
  crawl_volume INTEGER,
  articles_count INTEGER DEFAULT 0,
  new_articles_count INTEGER DEFAULT 0,
  status TEXT NOT NULL CHECK(status IN ('success', 'failed', 'partial')),
  error_message TEXT,
  duration_ms INTEGER,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (journal_id) REFERENCES journals(id) ON DELETE CASCADE
);`);
          db.exec('CREATE INDEX IF NOT EXISTS idx_journal_crawl_logs_journal_id ON journal_crawl_logs(journal_id);');
          db.exec('CREATE INDEX IF NOT EXISTS idx_journal_crawl_logs_created_at ON journal_crawl_logs(created_at);');
          console.log('      → Created journal_crawl_logs table');

          // 3. 检查并添加 articles 表的新字段
          const hasSourceOrigin = hasColumn(db, 'articles', 'source_origin');
          if (!hasSourceOrigin) {
            db.exec("ALTER TABLE articles ADD COLUMN source_origin TEXT DEFAULT 'rss' CHECK(source_origin IN ('rss', 'journal'));");
            console.log('      → Added source_origin column to articles');
          }

          const hasJournalId = hasColumn(db, 'articles', 'journal_id');
          if (!hasJournalId) {
            db.exec('ALTER TABLE articles ADD COLUMN journal_id INTEGER REFERENCES journals(id);');
            console.log('      → Added journal_id column to articles');
          }

          // 创建索引
          db.exec('CREATE INDEX IF NOT EXISTS idx_articles_source_origin ON articles(source_origin);');
          db.exec('CREATE INDEX IF NOT EXISTS idx_articles_journal_id ON articles(journal_id);');
          console.log('      → Created indexes for new columns');

          // 4. 初始化期刊数据
          // CNKI 期刊
          const cnkiJournals = [
            ['中国图书馆学报', 'cnki', 'https://navi.cnki.net/knavi/journals/ZGTS/detail', 'bimonthly', 6, 2025, 6],
            ['图书情报知识', 'cnki', 'https://navi.cnki.net/knavi/journals/TSQC/detail', 'bimonthly', 6, 2025, 6],
            ['信息资源管理学报', 'cnki', 'https://navi.cnki.net/knavi/journals/XNZY/detail', 'bimonthly', 6, 2025, 4],
            ['图书馆论坛', 'cnki', 'https://navi.cnki.net/knavi/journals/TSGL/detail', 'monthly', 12, 2025, 12],
            ['大学图书馆学报', 'cnki', 'https://navi.cnki.net/knavi/journals/DXTS/detail', 'bimonthly', 6, 2025, 6],
            ['图书馆建设', 'cnki', 'https://navi.cnki.net/knavi/journals/TSGJ/detail', 'bimonthly', 6, 2025, 6],
            ['国家图书馆学刊', 'cnki', 'https://navi.cnki.net/knavi/journals/BJJG/detail', 'bimonthly', 6, 2025, 6],
            ['图书与情报', 'cnki', 'https://navi.cnki.net/knavi/journals/BOOK/detail', 'bimonthly', 6, 2025, 5],
            ['图书馆杂志', 'cnki', 'https://navi.cnki.net/knavi/journals/TNGZ/detail', 'monthly', 12, 2025, 12],
            ['图书馆学研究', 'cnki', 'https://navi.cnki.net/knavi/journals/TSSS/detail', 'monthly', 12, 2025, 12],
            ['图书馆工作与研究', 'cnki', 'https://navi.cnki.net/knavi/journals/TSGG/detail', 'monthly', 12, 2025, 12],
            ['图书馆', 'cnki', 'https://navi.cnki.net/knavi/journals/TSGT/detail', 'monthly', 12, null, null],
            ['图书馆理论与实践', 'cnki', 'https://navi.cnki.net/knavi/journals/LSGL/detail', 'monthly', 12, 2025, 12],
            ['文献与数据学报', 'cnki', 'https://navi.cnki.net/knavi/journals/BXJW/detail', 'quarterly', 4, 2025, 4],
            ['农业图书情报学报', 'cnki', 'https://navi.cnki.net/knavi/journals/LYTS/detail', 'monthly', 12, 2025, 12],
          ];

          const insertJournal = db.prepare(`
            INSERT OR IGNORE INTO journals (user_id, name, source_type, source_url, publication_cycle, issues_per_year, last_year, last_issue)
            VALUES (1, ?, ?, ?, ?, ?, ?, ?)
          `);

          for (const journal of cnkiJournals) {
            insertJournal.run(...journal);
          }
          console.log(`      → Initialized ${cnkiJournals.length} CNKI journals`);

          // 人大报刊期刊
          const rdfybkJournals = [
            ['图书馆学情报学', 'rdfybk', null, 'G9', 'monthly', 12, 2025, 12],
            ['档案学', 'rdfybk', null, 'G7', 'bimonthly', 6, null, null],
            ['出版业', 'rdfybk', null, 'Z1', 'monthly', 12, null, null],
          ];

          const insertRdfybkJournal = db.prepare(`
            INSERT OR IGNORE INTO journals (user_id, name, source_type, source_url, journal_code, publication_cycle, issues_per_year, last_year, last_issue)
            VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)
          `);

          for (const journal of rdfybkJournals) {
            insertRdfybkJournal.run(...journal);
          }
          console.log(`      → Initialized ${rdfybkJournals.length} RDFYBK journals`);

          // 独立网站期刊
          const lisJournals = [
            ['图书情报工作', 'lis', 'https://www.lis.ac.cn', 'semimonthly', 24, 1956, 2026, 4, 70],
          ];

          const insertLisJournal = db.prepare(`
            INSERT OR IGNORE INTO journals (user_id, name, source_type, source_url, publication_cycle, issues_per_year, volume_offset, last_year, last_issue, last_volume)
            VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `);

          for (const journal of lisJournals) {
            insertLisJournal.run(...journal);
          }
          console.log(`      → Initialized ${lisJournals.length} LIS journals`);

          // 5. 为所有现有文章设置 source_origin = 'rss'
          const updateResult = db.prepare("UPDATE articles SET source_origin = 'rss' WHERE source_origin IS NULL").run();
          console.log(`      → Set source_origin='rss' for ${updateResult.changes} existing articles`);

          console.log('      → Migration 012 completed');
        } else {
          console.log('      → Skipped (journals table already exists)');
        }
        continue;
      }

      // ============================================================
      // 013: 添加期刊年卷期字段
      // ============================================================
      if (file === '013_add_journal_issue_fields.sql') {
        const hasPublishedYear = hasColumn(db, 'articles', 'published_year');
        const hasPublishedIssue = hasColumn(db, 'articles', 'published_issue');
        const hasPublishedVolume = hasColumn(db, 'articles', 'published_volume');

        if (!hasPublishedYear) {
          db.exec('ALTER TABLE articles ADD COLUMN published_year INTEGER;');
          console.log('      → Added published_year column');
        }
        if (!hasPublishedIssue) {
          db.exec('ALTER TABLE articles ADD COLUMN published_issue INTEGER;');
          console.log('      → Added published_issue column');
        }
        if (!hasPublishedVolume) {
          db.exec('ALTER TABLE articles ADD COLUMN published_volume INTEGER;');
          console.log('      → Added published_volume column');
        }

        // 创建索引
        db.exec('CREATE INDEX IF NOT EXISTS idx_articles_published_year ON articles(published_year);');
        db.exec('CREATE INDEX IF NOT EXISTS idx_articles_published_issue ON articles(published_issue);');

        if (!hasPublishedYear || !hasPublishedIssue || !hasPublishedVolume) {
          console.log('      → Migration 013 completed');
        } else {
          console.log('      → Skipped (columns already exist)');
        }
        continue;
      }

      // ============================================================
      // 014: 添加 wanfang 来源类型支持
      // ============================================================
      if (file === '014_add_wanfang_source_type.sql') {
        // 检查 journals 表的 source_type 约束是否包含 wanfang
        const tableInfo = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='journals'").get() as { sql: string } | undefined;
        const needsWanfang = tableInfo?.sql.includes("CHECK(source_type IN") && !tableInfo?.sql.includes("'wanfang'");

        if (needsWanfang) {
          const sql = fs.readFileSync(fullPath, 'utf-8');
          db.exec(sql);
          console.log('      → Added wanfang to source_type check constraint');
        } else {
          console.log('      → Skipped (wanfang already supported)');
        }
        continue;
      }

      // ============================================================
      // 015: 添加 title_normalized 字段用于标题去重
      // ============================================================
      if (file === '015_add_title_normalized.sql') {
        const hasTitleNormalized = hasColumn(db, 'articles', 'title_normalized');
        if (!hasTitleNormalized) {
          const sql = fs.readFileSync(fullPath, 'utf-8');
          db.exec(sql);
          console.log('      → Added title_normalized column and unique index');
        } else {
          console.log('      → Skipped (already exists)');
        }
        continue;
      }

      // ============================================================
      // 016: 添加统一流程日志表
      // ============================================================
      if (file === '016_add_unified_logs.sql') {
        const hasRssFetchLogs = hasTable(db, 'rss_fetch_logs');
        const hasProcessLogs = hasTable(db, 'article_process_logs');

        if (!hasRssFetchLogs || !hasProcessLogs) {
          const sql = fs.readFileSync(fullPath, 'utf-8');
          db.exec(sql);
          console.log(
            `      → Created ${
              !hasRssFetchLogs && !hasProcessLogs
                ? 'rss_fetch_logs & article_process_logs'
                : !hasRssFetchLogs
                  ? 'rss_fetch_logs'
                  : 'article_process_logs'
            } tables`
          );
        } else {
          console.log('      → Skipped (unified log tables already exist)');
        }
        continue;
      }

      // ============================================================
      // 017: 回填 title_normalized 并删除重复数据
      // ============================================================
      if (file === '017_backfill_title_normalized_and_dedup.sql') {
        // 此迁移需要通过单独的脚本运行
        console.log('      → Requires manual execution: pnpm run db:backfill-title-normalized');
        continue;
      }

      // ============================================================
      // 018: 添加用户角色字段 (role)
      // ============================================================
      if (file === '018_add_user_role.sql') {
        // 1. 检查是否需要添加 role 字段
        const hasRoleColumn = hasColumn(db, 'users', 'role');
        if (!hasRoleColumn) {
          db.exec("ALTER TABLE users ADD COLUMN role TEXT DEFAULT 'admin' CHECK(role IN ('admin', 'guest'));");
          console.log('      → Added role column to users table');
        } else {
          console.log('      → role column already exists');
        }

        // 2. 确保现有 admin 用户有 role
        const adminHasRole = db.prepare("SELECT role FROM users WHERE username = 'admin'").get() as { role: string } | undefined;
        if (!adminHasRole || !adminHasRole.role) {
          db.exec("UPDATE users SET role = 'admin' WHERE username = 'admin';");
          console.log('      → Updated admin user role');
        } else {
          console.log('      → admin user role already set');
        }

        // 3. 创建 guest 用户（如果不存在）
        // 密码哈希使用 SHA256 格式（兼容 bcryptjs ESM 加载问题）
        const guestExists = db.prepare("SELECT id FROM users WHERE username = 'guest'").get() as { id: number } | undefined;
        if (!guestExists) {
          db.exec(
            "INSERT INTO users (username, password_hash, role) VALUES ('guest', '369a85abf5be438e8d598ede77a8efabff97669c483efaa2ca0a29f749d83f22', 'guest');"
          );
          console.log('      → Created guest user (password: cc@7007)');
        } else {
          console.log('      → guest user already exists');
        }

        // 4. 为 guest 用户创建默认设置（如果不存在）
        const guestUser = db.prepare("SELECT id FROM users WHERE username = 'guest'").get() as { id: number } | undefined;
        if (guestUser) {
          const guestSettings = [
            ['rss_fetch_schedule', '0 9 * * *'],
            ['rss_fetch_enabled', 'true'],
            ['llm_filter_enabled', 'true'],
            ['max_concurrent_fetch', '5'],
            ['timezone', 'Asia/Shanghai'],
            ['language', 'zh-CN'],
            ['chroma_host', '127.0.0.1'],
            ['chroma_port', '8000'],
            ['chroma_collection', 'articles'],
            ['chroma_distance_metric', 'cosine'],
          ];

          const insertSetting = db.prepare('INSERT OR IGNORE INTO settings (user_id, key, value) VALUES (?, ?, ?)');
          for (const [key, value] of guestSettings) {
            insertSetting.run(guestUser.id, key, value);
          }
          console.log('      → Created guest user settings');
        }

        console.log('      → Migration 018 completed');
        continue;
      }

      // ============================================================
      // 019: 添加文章评级字段
      // ============================================================
      if (file === '019_add_article_rating.sql') {
        const hasRating = hasColumn(db, 'articles', 'rating');
        if (!hasRating) {
          db.exec('ALTER TABLE articles ADD COLUMN rating INTEGER CHECK(rating IS NULL OR (rating >= 1 AND rating <= 5));');
          db.exec('CREATE INDEX IF NOT EXISTS idx_articles_rating ON articles(rating) WHERE rating IS NOT NULL;');
          console.log('      → Added rating column to articles table');
        } else {
          console.log('      → Skipped (rating column already exists)');
        }
        continue;
      }

      // ============================================================
      // 020: 添加关键词订阅配置表
      // ============================================================
      if (file === '020_add_keyword_subscriptions.sql') {
        const hasKeywordSubscriptions = hasTable(db, 'keyword_subscriptions');
        if (!hasKeywordSubscriptions) {
          const sql = fs.readFileSync(fullPath, 'utf-8');
          db.exec(sql);
          console.log('      → Created keyword_subscriptions table');
        } else {
          console.log('      → Skipped (keyword_subscriptions table already exists)');
        }
        continue;
      }

      // ============================================================
      // 021: 添加关键词爬取日志表
      // ============================================================
      if (file === '021_add_keyword_crawl_logs.sql') {
        const hasKeywordCrawlLogs = hasTable(db, 'keyword_crawl_logs');
        if (!hasKeywordCrawlLogs) {
          const sql = fs.readFileSync(fullPath, 'utf-8');
          db.exec(sql);
          console.log('      → Created keyword_crawl_logs table');
        } else {
          console.log('      → Skipped (keyword_crawl_logs table already exists)');
        }
        continue;
      }

      // ============================================================
      // 022: 为 articles 表添加 keyword_id 字段
      // ============================================================
      if (file === '022_add_keyword_id_to_articles.sql') {
        const hasKeywordId = hasColumn(db, 'articles', 'keyword_id');
        if (!hasKeywordId) {
          const sql = fs.readFileSync(fullPath, 'utf-8');
          db.exec(sql);
          console.log('      → Added keyword_id column to articles table');
        } else {
          console.log('      → Skipped (keyword_id column already exists)');
        }
        continue;
      }

      // ============================================================
      // 023: 修复 articles 表的 source_origin 约束和 keyword_id 外键
      // ============================================================
      if (file === '023_fix_source_origin_constraint.sql') {
        // 检查 articles 表的 source_origin 约束是否包含 'keyword'
        const tableInfo = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='articles'").get() as { sql: string } | undefined;
        const needsFix = tableInfo?.sql.includes("CHECK(source_origin IN") && !tableInfo?.sql.includes("'keyword'");

        if (needsFix) {
          const sql = fs.readFileSync(fullPath, 'utf-8');
          db.exec(sql);

          // 验证数据完整性
          const countBefore = db.prepare('SELECT COUNT(*) as count FROM articles').get() as { count: number };
          console.log(`      → Rebuilt articles table with updated constraints (${countBefore.count} rows preserved)`);
          console.log('      → source_origin constraint now includes: rss, journal, keyword');
          console.log('      → keyword_id foreign key constraint created');
        } else {
          console.log('      → Skipped (constraints already updated)');
        }
        continue;
      }

      // ============================================================
      // 024: 添加 telegram_chats 表（多用户权限支持）
      // ============================================================
      if (file === '024_telegram_chats.sql') {
        const hasTelegramChats = hasTable(db, 'telegram_chats');

        if (!hasTelegramChats) {
          // 1. 创建 telegram_chats 表
          db.exec(`
CREATE TABLE IF NOT EXISTS telegram_chats (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  chat_id TEXT NOT NULL,
  chat_name TEXT,
  role TEXT DEFAULT 'viewer' CHECK(role IN ('admin', 'viewer')),
  daily_summary INTEGER DEFAULT 1,
  new_articles INTEGER DEFAULT 1,
  is_active INTEGER DEFAULT 1,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  UNIQUE(user_id, chat_id)
);`);
          db.exec('CREATE INDEX IF NOT EXISTS idx_telegram_chats_user_id ON telegram_chats(user_id);');
          db.exec('CREATE INDEX IF NOT EXISTS idx_telegram_chats_is_active ON telegram_chats(is_active);');
          db.exec('CREATE INDEX IF NOT EXISTS idx_telegram_chats_role ON telegram_chats(role);');
          console.log('      → Created telegram_chats table');

          // 2. 迁移现有 telegram_chat_id 到新表
          const existingChats = db.prepare(`
            SELECT s.user_id, s.value AS chat_id,
              (SELECT value FROM settings WHERE user_id = s.user_id AND key = 'telegram_daily_summary') AS daily_summary,
              (SELECT value FROM settings WHERE user_id = s.user_id AND key = 'telegram_new_articles') AS new_articles
            FROM settings s
            WHERE s.key = 'telegram_chat_id'
              AND s.value IS NOT NULL
              AND s.value != ''
          `).all() as Array<{ user_id: number; chat_id: string; daily_summary: string | null; new_articles: string | null }>;

          if (existingChats.length > 0) {
            const insertChat = db.prepare(`
              INSERT INTO telegram_chats (user_id, chat_id, role, daily_summary, new_articles, is_active)
              VALUES (?, ?, 'admin', ?, ?, 1)
            `);

            for (const chat of existingChats) {
              const dailySummary = chat.daily_summary === 'true' ? 1 : 0;
              const newArticles = chat.new_articles === 'true' ? 1 : 0;
              insertChat.run(chat.user_id, chat.chat_id, dailySummary, newArticles);
            }
            console.log(`      → Migrated ${existingChats.length} existing Telegram chat(s) to new table`);
          } else {
            console.log('      → No existing Telegram chats to migrate');
          }

          console.log('      → Migration 024 completed');
        } else {
          console.log('      → Skipped (telegram_chats table already exists)');
        }
        continue;
      }

      // ============================================================
      // 025: 添加 ai_summary 字段（AI 生成的文章总结）
      // ============================================================
      if (file === '025_add_ai_summary.sql') {
        const hasAiSummary = hasColumn(db, 'articles', 'ai_summary');
        if (!hasAiSummary) {
          db.exec('ALTER TABLE articles ADD COLUMN ai_summary TEXT;');
          console.log('      → Added ai_summary column to articles table');
        } else {
          console.log('      → Skipped (ai_summary column already exists)');
        }
        continue;
      }

      // ============================================================
      // 026: 添加 journal_all 字段到 telegram_chats 表
      // ============================================================
      if (file === '026_telegram_journal_all.sql') {
        const hasJournalAll = hasColumn(db, 'telegram_chats', 'journal_all');
        if (!hasJournalAll) {
          db.exec('ALTER TABLE telegram_chats ADD COLUMN journal_all INTEGER DEFAULT 0;');
          console.log('      → Added journal_all column to telegram_chats table');
        } else {
          console.log('      → Skipped (journal_all column already exists)');
        }
        continue;
      }

      // ============================================================
      // 027: 添加 insights 字段到 telegram_chats 表
      // ============================================================
      if (file === '027_telegram_insights.sql') {
        const hasInsights = hasColumn(db, 'telegram_chats', 'insights');
        if (!hasInsights) {
          db.exec('ALTER TABLE telegram_chats ADD COLUMN insights INTEGER DEFAULT 1;');
          console.log('      → Added insights column to telegram_chats table');
        } else {
          console.log('      → Skipped (insights column already exists)');
        }
        continue;
      }

      // ============================================================
      // 030: 添加 pdf_summary 字段到 telegram_chats 表
      // ============================================================
      if (file === '030_telegram_pdf_summary.sql') {
        const hasPdfSummary = hasColumn(db, 'telegram_chats', 'pdf_summary');
        if (!hasPdfSummary) {
          db.exec('ALTER TABLE telegram_chats ADD COLUMN pdf_summary INTEGER DEFAULT 1;');
          console.log('      → Added pdf_summary column to telegram_chats table');
        } else {
          console.log('      → Skipped (pdf_summary column already exists)');
        }
        continue;
      }

      // ============================================================
      // 031: 拆分 Telegram 每日总结推送配置
      // ============================================================
      if (file === '031_split_daily_summary_push.sql') {
        const hasDailySummaryJournal = hasColumn(db, 'telegram_chats', 'daily_summary_journal');
        const hasDailySummaryBlogNews = hasColumn(db, 'telegram_chats', 'daily_summary_blog_news');
        const hasLegacyDailySummary = hasColumn(db, 'telegram_chats', 'daily_summary');

        if (!hasDailySummaryJournal) {
          db.exec('ALTER TABLE telegram_chats ADD COLUMN daily_summary_journal INTEGER DEFAULT 1;');
          console.log('      → Added daily_summary_journal column to telegram_chats table');
        }

        if (!hasDailySummaryBlogNews) {
          db.exec('ALTER TABLE telegram_chats ADD COLUMN daily_summary_blog_news INTEGER DEFAULT 1;');
          console.log('      → Added daily_summary_blog_news column to telegram_chats table');
        }

        if (hasLegacyDailySummary) {
          db.exec(`
            UPDATE telegram_chats
            SET
              daily_summary_journal = COALESCE(daily_summary_journal, daily_summary, 1),
              daily_summary_blog_news = COALESCE(daily_summary_blog_news, daily_summary, 1)
          `);
          console.log('      → Migrated legacy daily_summary values to split columns');
        } else {
          db.exec(`
            UPDATE telegram_chats
            SET
              daily_summary_journal = COALESCE(daily_summary_journal, 1),
              daily_summary_blog_news = COALESCE(daily_summary_blog_news, 1)
          `);
          console.log('      → Initialized split daily summary columns');
        }
        continue;
      }

      // ============================================================
      // 046: 添加 health_alert 字段到 telegram_chats 表
      // ============================================================
      if (file === '046_telegram_health_alert.sql') {
        const hasHealthAlert = hasColumn(db, 'telegram_chats', 'health_alert');
        if (!hasHealthAlert) {
          db.exec('ALTER TABLE telegram_chats ADD COLUMN health_alert INTEGER DEFAULT 0;');
          db.exec('UPDATE telegram_chats SET health_alert = pdf_summary;');
          console.log('      → Added health_alert column and backfilled from pdf_summary');
        } else {
          console.log('      → Skipped (health_alert column already exists)');
        }
        continue;
      }

      // ============================================================
      // 028: 添加 deepsearch_tasks 表
      // ============================================================
      if (file === '028_add_deepsearch_tasks.sql') {
        const hasDeepSearchTasks = hasTable(db, 'deepsearch_tasks');
        if (!hasDeepSearchTasks) {
          const migrationSql = fs.readFileSync(fullPath, 'utf-8');
          db.exec(migrationSql);
          console.log('      → Created deepsearch_tasks table');
        } else {
          console.log('      → Skipped (deepsearch_tasks table already exists)');
        }
        continue;
      }

      // ============================================================
      // 029: deepsearch_tasks 增加运行态持久化字段
      // ============================================================
      if (file === '029_add_deepsearch_task_persisted_runtime.sql') {
        if (!hasTable(db, 'deepsearch_tasks')) {
          const bootstrapPath = path.join(sqlDir, '028_add_deepsearch_tasks.sql');
          if (fs.existsSync(bootstrapPath)) {
            const bootstrapSql = fs.readFileSync(bootstrapPath, 'utf-8');
            db.exec(bootstrapSql);
            console.log('      → deepsearch_tasks table missing, created from 028');
          } else {
            throw new Error('deepsearch_tasks table missing and 028_add_deepsearch_tasks.sql not found');
          }
        }

        const hasSearchStatsJson = hasColumn(db, 'deepsearch_tasks', 'search_stats_json');
        const hasExecutionLogsJson = hasColumn(db, 'deepsearch_tasks', 'execution_logs_json');

        if (!hasSearchStatsJson) {
          db.exec('ALTER TABLE deepsearch_tasks ADD COLUMN search_stats_json TEXT;');
          console.log('      → Added search_stats_json column to deepsearch_tasks');
        } else {
          console.log('      → search_stats_json column already exists');
        }

        if (!hasExecutionLogsJson) {
          db.exec('ALTER TABLE deepsearch_tasks ADD COLUMN execution_logs_json TEXT;');
          console.log('      → Added execution_logs_json column to deepsearch_tasks');
        } else {
          console.log('      → execution_logs_json column already exists');
        }

        continue;
      }

      // ============================================================
      // 032: deepsearch_tasks 增加 skip_pdf_summary 字段
      // ============================================================
      if (file === '032_add_deepsearch_skip_pdf_summary.sql') {
        if (!hasTable(db, 'deepsearch_tasks')) {
          const bootstrapPath = path.join(sqlDir, '028_add_deepsearch_tasks.sql');
          if (fs.existsSync(bootstrapPath)) {
            const bootstrapSql = fs.readFileSync(bootstrapPath, 'utf-8');
            db.exec(bootstrapSql);
            console.log('      → deepsearch_tasks table missing, created from 028');
          } else {
            throw new Error('deepsearch_tasks table missing and 028_add_deepsearch_tasks.sql not found');
          }
        }

        const hasSkipPdfSummary = hasColumn(db, 'deepsearch_tasks', 'skip_pdf_summary');

        if (!hasSkipPdfSummary) {
          db.exec('ALTER TABLE deepsearch_tasks ADD COLUMN skip_pdf_summary INTEGER DEFAULT 0;');
          console.log('      → Added skip_pdf_summary column to deepsearch_tasks');
        } else {
          console.log('      → skip_pdf_summary column already exists');
        }

        continue;
      }

      // ============================================================
      // 034: 添加 Gmail 邮件订阅源支持（email_sources + email_fetch_logs + articles 扩展）
      // ============================================================
      if (file === '034_add_email_sources.sql') {
        const hasEmailSourceId = hasColumn(db, 'articles', 'email_source_id');
        const hasEmailSources = hasTable(db, 'email_sources');

        // 如果 articles 已有 email_source_id 列，说明 schema 已更新（新 001_init 或已执行过本迁移）
        if (!hasEmailSourceId) {
          // 需要重建 articles 表
          const sql = fs.readFileSync(fullPath, 'utf-8');
          db.exec(sql);

          const count = db.prepare('SELECT COUNT(*) as count FROM articles').get() as { count: number };
          console.log(`      → Rebuilt articles table with email support (${count.count} rows preserved)`);
          console.log('      → source_origin constraint now includes: rss, journal, keyword, email');
        } else {
          // schema 已包含 email_source_id，仅需确保 email_sources / email_fetch_logs 表存在
          console.log('      → articles table already has email_source_id column');
          if (!hasEmailSources) {
            // 如果 email_sources 表不存在，创建它们
            db.exec(`
CREATE TABLE IF NOT EXISTS email_sources (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  email_address TEXT NOT NULL,
  imap_password_encrypted TEXT NOT NULL,
  target_senders TEXT NOT NULL DEFAULT '[]',
  status TEXT DEFAULT 'active' CHECK(status IN ('active', 'inactive')),
  last_fetched_at DATETIME,
  last_error TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_email_sources_user_id ON email_sources(user_id);
CREATE INDEX IF NOT EXISTS idx_email_sources_status ON email_sources(status);

CREATE TABLE IF NOT EXISTS email_fetch_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email_source_id INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('success', 'failed')),
  emails_found INTEGER DEFAULT 0,
  emails_new INTEGER DEFAULT 0,
  error_message TEXT,
  duration_ms INTEGER,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (email_source_id) REFERENCES email_sources(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_email_fetch_logs_email_source_id ON email_fetch_logs(email_source_id);
CREATE INDEX IF NOT EXISTS idx_email_fetch_logs_created_at ON email_fetch_logs(created_at);
            `);
            console.log('      → Created email_sources and email_fetch_logs tables');
          } else {
            console.log('      → email_sources table already exists');
          }
        }
        continue;
      }

      // ============================================================
      // 035: 修复 rss_sources 表的 UNIQUE 约束（url → user_id+url 复合约束）
      // ============================================================
      if (file === '035_fix_rss_sources_url_unique.sql') {
        const tableInfo = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='rss_sources'").get() as { sql: string } | undefined;
        const hasGlobalUnique = tableInfo?.sql.includes('url TEXT NOT NULL UNIQUE');
        if (hasGlobalUnique) {
          const sql = fs.readFileSync(fullPath, 'utf-8');
          db.exec(sql);
          const count = db.prepare('SELECT COUNT(*) as count FROM rss_sources').get() as { count: number };
          console.log(`      → Rebuilt rss_sources table (${count.count} rows preserved)`);
          console.log('      → UNIQUE(url) → UNIQUE(user_id, url)');
        } else {
          console.log('      → Skipped (already UNIQUE(user_id, url))');
        }
        continue;
      }

      // ============================================================
      // 037: 为所有源表添加 domain_id 字段（关联 topic_domains）
      // ============================================================
      if (file === '037_add_domain_id_to_sources.sql') {
        const hasDomainId = hasColumn(db, 'rss_sources', 'domain_id');

        if (!hasDomainId) {
          const sql = fs.readFileSync(fullPath, 'utf-8');
          db.exec(sql);
          console.log('      → Added domain_id to rss_sources, journals, keyword_subscriptions, email_sources');
          console.log('      → Backfilled existing rows with user\'s highest-priority active domain');
        } else {
          console.log('      → Skipped (domain_id already exists)');
        }
        continue;
      }

      // ============================================================
      // 038: 添加自动清理拒绝文章的字段和归档表
      // ============================================================
      if (file === '038_add_auto_cleanup_rejected.sql') {
        const hasAutoCleanup = hasColumn(db, 'rss_sources', 'auto_cleanup_rejected');
        if (!hasAutoCleanup) {
          const sql = fs.readFileSync(fullPath, 'utf-8');
          db.exec(sql);
          console.log('      → Added auto_cleanup_rejected to rss_sources, journals, keyword_subscriptions, email_sources');
          console.log('      → Created rejected_articles archive table');
        } else {
          console.log('      → Skipped (auto_cleanup_rejected already exists)');
        }
        continue;
      }

      // ============================================================
      // 039: 添加拒绝文章清理统计缓存表
      // ============================================================
      if (file === '039_add_rejected_cleanup_stats.sql') {
        const hasCacheTable = hasTable(db, 'rejected_cleanup_stats');
        if (!hasCacheTable) {
          const sql = fs.readFileSync(fullPath, 'utf-8');
          db.exec(sql);
          console.log('      → Created rejected_cleanup_stats cache table');
        } else {
          console.log('      → Skipped (rejected_cleanup_stats already exists)');
        }
        continue;
      }

      // ============================================================
      // 040: 拒绝清理统计缓存增加已完成数量追踪
      // ============================================================
      if (file === '040_add_rejected_cleanup_completed_count.sql') {
        const hasCompletedCount = hasColumn(db, 'rejected_cleanup_stats', 'completed_rejected_count');
        if (!hasCompletedCount) {
          const sql = fs.readFileSync(fullPath, 'utf-8');
          db.exec(sql);
          console.log('      → Added completed_rejected_count column to rejected_cleanup_stats');
        } else {
          console.log('      → Skipped (completed_rejected_count already exists)');
        }
        continue;
      }

      // ============================================================
      // 042: 添加拒绝文章清理日志表
      // ============================================================
      if (file === '042_add_rejected_cleanup_logs.sql') {
        const hasRejectedCleanupLogs = hasTable(db, 'rejected_cleanup_logs');
        if (!hasRejectedCleanupLogs) {
          const sql = fs.readFileSync(fullPath, 'utf-8');
          db.exec(sql);
          console.log('      → Created rejected_cleanup_logs table');
        } else {
          console.log('      → Skipped (rejected_cleanup_logs already exists)');
        }
        continue;
      }

      // ============================================================
      // 041: 添加 Web 爬虫来源支持（web_sources + web_fetch_logs + articles/web_source_id）
      // ============================================================
      if (file === '041_add_web_sources.sql') {
        const hasWebSources = hasTable(db, 'web_sources');
        const hasWebSourceId = hasColumn(db, 'articles', 'web_source_id');

        if (!hasWebSources || !hasWebSourceId) {
          // web_sources 表不存在或 articles 缺少 web_source_id，执行完整迁移
          const sql = fs.readFileSync(fullPath, 'utf-8');
          db.exec(sql);
          console.log('      → Created web_sources table');
          console.log('      → Added web_source_id to articles (source_origin now includes: rss, journal, keyword, email, web)');
          console.log('      → Created web_fetch_logs table');
          console.log('      → Added web_source_id to rejected_articles');
        } else {
          console.log('      → Skipped (web sources already exist)');
        }
        continue;
      }

      // ============================================================
      // 043: 拆分每日总结提示词类型（daily_summary_journal / daily_summary_blog_news）
      // 使用 src/config/default-prompts 下的定稿模板（内容源自 docs/提示词/）
      // ============================================================
      if (file === '043_split_daily_summary_prompts.sql') {
        if (hasTable(db, 'system_prompts')) {
          const newTypes = [
            { type: 'daily_summary_journal', fileName: 'daily_summary_journal.md', name: '默认期刊类每日总结提示词' },
            { type: 'daily_summary_blog_news', fileName: 'daily_summary_blog_news.md', name: '默认资讯类每日总结提示词' },
          ];
          const defaultPromptsDir = path.join(__dirname, '..', 'src', 'config', 'default-prompts');

          const users = db.prepare('SELECT id FROM users').all() as Array<{ id: number }>;
          const findExisting = db.prepare('SELECT id FROM system_prompts WHERE user_id = ? AND type = ?');
          const insertPrompt = db.prepare(
            `INSERT INTO system_prompts (user_id, type, name, template, variables, is_active, updated_at)
             VALUES (?, ?, ?, ?, ?, 1, ?)`
          );

          let created = 0;
          let skipped = 0;

          for (const user of users) {
            for (const entry of newTypes) {
              if (findExisting.get(user.id, entry.type)) {
                skipped += 1;
                continue;
              }

              // 始终使用定稿默认模板（不再复制旧的 daily_summary 模板）
              const template = fs.readFileSync(path.join(defaultPromptsDir, entry.fileName), 'utf-8');
              insertPrompt.run(user.id, entry.type, entry.name, template, null, new Date().toISOString());
              created += 1;
            }
          }

          console.log(`      → Created ${created} split daily summary prompts (daily_summary_journal / daily_summary_blog_news), skipped ${skipped}`);
        } else {
          console.log('      → Skipped (system_prompts table not found)');
        }
        continue;
      }

      // ============================================================
      // 044: 添加 user 角色支持 + 用户每日评分表
      // ============================================================
      if (file === '044_add_user_role_and_daily_scores.sql') {
        const hasUserDailyScores = hasTable(db, 'user_daily_scores');
        const usersTableInfo = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='users'").get() as { sql: string } | undefined;
        const needsUserRole = usersTableInfo?.sql.includes("CHECK(role IN ('admin', 'guest'))");

        if (needsUserRole || !hasUserDailyScores) {
          const sql = fs.readFileSync(fullPath, 'utf-8');
          db.exec(sql);
          console.log('      → Executed 044 migration: updated users role & created user_daily_scores table');
        } else {
          console.log('      → Skipped (user role and user_daily_scores already present)');
        }
        continue;
      }

      // ============================================================
      // 045: 主题聚类与多维分析模块（9 张新表，不改既有表）
      // ============================================================
      if (file === '045_add_topic_cluster.sql') {
        const hasClusterTopics = hasTable(db, 'cluster_topics');

        if (!hasClusterTopics) {
          const sql = fs.readFileSync(fullPath, 'utf-8');
          db.exec(sql);
          console.log(
            '      → Created cluster tables (sets/topics/facets/links/remap/threads/metrics/analysis)'
          );
        } else {
          console.log('      → Skipped (cluster tables already exist)');
        }
        continue;
      }

      // ============================================================
      // 047: 主题聚类 v2（脉络类型 + 学术角色，纯加法列）
      // ============================================================
      if (file === '047_topic_cluster_v2.sql') {
        if (!hasTable(db, 'topic_threads') || !hasTable(db, 'thread_articles')) {
          console.log('      → Skipped (topic cluster tables not found)');
          continue;
        }

        const statements = fs
          .readFileSync(fullPath, 'utf-8')
          .split(';')
          .map((statement) => statement.trim())
          .filter(Boolean);

        let applied = 0;
        for (const statement of statements) {
          const match = statement.match(/ALTER\s+TABLE\s+(\w+)\s+ADD\s+COLUMN\s+(\w+)/i);
          if (match && hasColumn(db, match[1], match[2])) continue;
          db.exec(`${statement};`);
          applied += 1;
        }

        console.log(
          applied > 0
            ? `      → Added ${applied} cluster v2 column(s)`
            : '      → Skipped (cluster v2 columns already present)'
        );
        continue;
      }

      // ============================================================
      // 048: 两阶段分析 partial 状态（重建 CHECK）
      // ============================================================
      if (file === '048_analysis_partial_status.sql') {
        const table = db
          .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='cluster_topic_analysis'")
          .get() as { sql: string } | undefined;

        if (!table) {
          console.log('      → Skipped (cluster_topic_analysis not found)');
        } else if (table.sql.includes("'partial'")) {
          console.log('      → Skipped (partial status already supported)');
        } else {
          db.exec(fs.readFileSync(fullPath, 'utf-8'));
          console.log('      → Rebuilt cluster_topic_analysis with partial status');
        }
        continue;
      }

      // ============================================================
      // 049: 微主题整合重定向（同版本合并，旧 URL 不失效）
      // ============================================================
      if (file === '049_topic_merge_remap.sql') {
        if (hasTable(db, 'cluster_topic_merge_remap')) {
          console.log('      → Skipped (cluster_topic_merge_remap already exists)');
        } else {
          db.exec(fs.readFileSync(fullPath, 'utf-8'));
          console.log('      → Created cluster_topic_merge_remap');
        }
        continue;
      }

      // ============================================================
      // 050: 主题聚类执行日志
      // ============================================================
      if (file === '050_add_cluster_run_logs.sql') {
        if (hasTable(db, 'cluster_run_logs')) {
          console.log('      → Skipped (cluster_run_logs already exists)');
        } else {
          db.exec(fs.readFileSync(fullPath, 'utf-8'));
          console.log('      → Created cluster_run_logs');
        }
        continue;
      }	  // ============================================================
	  // 051: 深度综述、空白物化与跨主题洞察
	  // ============================================================
	  if (file === '051_add_cluster_reviews_insights.sql') {
	    const schemaReady =
	      hasTable(db, 'cluster_topic_reviews') &&
	      hasTable(db, 'cluster_topic_gaps') &&
	      hasTable(db, 'cluster_insight_reports') &&
	      hasColumn(db, 'cluster_topics', 'review_dirty') &&
	      hasColumn(db, 'cluster_topics', 'review_analyzed_at') &&
	      hasColumn(db, 'cluster_run_logs', 'reviewed_topics') &&
	      hasColumn(db, 'cluster_run_logs', 'new_reviews') &&
	      hasColumn(db, 'cluster_run_logs', 'insight_reports') &&
	      hasColumn(db, 'cluster_run_logs', 'review_deltas');

	    if (schemaReady) {
	      console.log('      → Skipped (review/insight schema already present)');
	      continue;
	    }

	    const statements = fs
	      .readFileSync(fullPath, 'utf-8')
	      .split(';')
	      .map((statement) => statement.trim())
	      .filter(Boolean);

	    let applied = 0;
	    for (const statement of statements) {
	      const alter = statement.match(/ALTER\s+TABLE\s+(\w+)\s+ADD\s+COLUMN\s+(\w+)/i);
	      if (alter && hasColumn(db, alter[1], alter[2])) continue;
	      db.exec(`${statement};`);
	      applied += 1;
	    }

	    console.log(
	      applied > 0
	        ? `      → Applied ${applied} review/insight migration statement(s)`
	        : '      → Skipped (review/insight schema already present)'
	    );
	    continue;
	  }

	  // ============================================================
	  // 052: 洞察报告收口到单个主题
	  // ============================================================
	  if (file === '052_scope_insights_to_topic.sql') {
	    if (hasColumn(db, 'cluster_insight_reports', 'topic_id')) {
	      console.log('      → Skipped (insight topic scope already present)');
	    } else {
	      db.exec(fs.readFileSync(fullPath, 'utf-8'));
	      console.log('      → Applied insight topic scope');
	    }
	    continue;
	  }

	  // ============================================================
	  // 053: 物化研究空白挂载子课题归属
	  // ============================================================
	  if (file === '053_add_gap_subtopic_key.sql') {
	    if (hasColumn(db, 'cluster_topic_gaps', 'subtopic_key')) {
	      console.log('      → Skipped (gap subtopic_key already present)');
	    } else {
	      db.exec(fs.readFileSync(fullPath, 'utf-8'));
	      console.log('      → Applied gap subtopic_key column');
	    }
	    continue;
	  }

	  // ============================================================
	  // 054: 研究空白增加来源范围 scope 区分
	  // ============================================================
	  if (file === '054_add_gap_scope.sql') {
	    if (hasColumn(db, 'cluster_topic_gaps', 'scope')) {
	      console.log('      → Skipped (gap scope already present)');
	    } else {
	      db.exec(fs.readFileSync(fullPath, 'utf-8'));
	      console.log('      → Applied gap scope column');
	    }
	    continue;
	  }

	  // ============================================================
	  // 055: 主题洞察版本文件（HTML 快照）
	  // ============================================================
	  if (file === '055_add_cluster_topic_documents.sql') {
	    if (hasTable(db, 'cluster_topic_documents')) {
	      console.log('      → Skipped (cluster_topic_documents already exists)');
	    } else {
	      db.exec(fs.readFileSync(fullPath, 'utf-8'));
	      console.log('      → Created cluster_topic_documents table');
	    }
	    continue;
	  }

	  // ============================================================
	  // 056: 执行日志补充再平衡与切面积压计数
	  // ============================================================
	  if (file === '056_add_cluster_rebalance_counters.sql') {
	    if (hasColumn(db, 'cluster_run_logs', 'rebalanced_articles')) {
	      console.log('      → Skipped (rebalance counters already present)');
	    } else {
	      db.exec(fs.readFileSync(fullPath, 'utf-8'));
	      console.log('      → Added rebalance counters to cluster_run_logs');
	    }
	    continue;
	  }

	  // ============================================================
	  // 057: 执行日志记录按主题的再平衡增量
	  // ============================================================
	  if (file === '057_add_cluster_rebalance_deltas.sql') {
	    if (hasColumn(db, 'cluster_run_logs', 'rebalance_deltas')) {
	      console.log('      → Skipped (rebalance_deltas already present)');
	    } else {
	      db.exec(fs.readFileSync(fullPath, 'utf-8'));
	      console.log('      → Added rebalance_deltas to cluster_run_logs');
	    }
	    continue;
	  }

	  // ============================================================
	  // 058: 执行日志补充阶段标记与周分析的再平衡溯源
	  // ============================================================
	  if (file === '058_add_run_log_stage_provenance.sql') {
	    if (hasColumn(db, 'cluster_run_logs', 'rebalance_executed')) {
	      console.log('      → Skipped (stage flags already present)');
	    } else {
	      db.exec(fs.readFileSync(fullPath, 'utf-8'));
	      console.log('      → Added stage flags and rebalance provenance');
	    }
	    continue;
	  }

	  // ============================================================
	  // 059: 深度综述记录子课题空白缓存指纹
	  // ============================================================
	  if (file === '059_add_review_gaps_hash.sql') {
	    if (hasColumn(db, 'cluster_topic_reviews', 'gaps_input_hash')) {
	      console.log('      → Skipped (review gaps_input_hash already present)');
	    } else {
	      db.exec(fs.readFileSync(fullPath, 'utf-8'));
	      console.log('      → Added gaps_input_hash to cluster_topic_reviews');
	    }
	    continue;
	  }

	  // ============================================================
	  // 060: 研究空白账本补充证据范围与跨主题关联字段
	  // ============================================================
	  if (file === '060_add_gap_relation_fields.sql') {
	    if (hasColumn(db, 'cluster_topic_gaps', 'evidence_scope')) {
	      console.log('      → Skipped (gap relation fields already present)');
	    } else {
	      db.exec(fs.readFileSync(fullPath, 'utf-8'));
	      console.log('      → Added evidence_scope / adjacent topic fields to cluster_topic_gaps');
	    }
	    continue;
	  }

	  // ============================================================
	  // 061: 系统提示词记录默认模板指纹
	  // ============================================================
	  if (file === '061_system_prompt_default_hash.sql') {
	    if (hasColumn(db, 'system_prompts', 'default_hash')) {
	      console.log('      → Skipped (system_prompts default_hash already present)');
	    } else {
	      db.exec(fs.readFileSync(fullPath, 'utf-8'));
	      console.log('      → Added default_hash to system_prompts');
	    }
	    continue;
	  }

	  // ============================================================
	  // 062: 研究空白账本记录成熟度回写
	  // ============================================================
	  if (file === '062_add_gap_maturity.sql') {
	    if (hasColumn(db, 'cluster_topic_gaps', 'maturity_state')) {
	      console.log('      → Skipped (gap maturity columns already present)');
	    } else {
	      db.exec(fs.readFileSync(fullPath, 'utf-8'));
	      console.log('      → Added maturity columns to cluster_topic_gaps');
	    }
	    continue;
	  }

	  // ============================================================
	  // 063: LIS-WIKI 概念层只读投影表
	  // ============================================================
	  if (file === '063_add_cluster_wiki_projection.sql') {
	    const projectionTables = [
	      'cluster_wiki_concepts',
	      'cluster_wiki_mentions',
	      'cluster_wiki_relations',
	      'cluster_wiki_relation_evidences',
	      'cluster_wiki_sync_meta',
	    ];
	    if (projectionTables.every((table) => hasTable(db, table))) {
	      let upgraded = false;
	      if (!hasColumn(db, 'cluster_wiki_sync_meta', 'last_attempt_at')) {
	        db.exec('ALTER TABLE cluster_wiki_sync_meta ADD COLUMN last_attempt_at TEXT');
	        upgraded = true;
	      }
	      if (!hasColumn(db, 'cluster_wiki_sync_meta', 'last_error')) {
	        db.exec('ALTER TABLE cluster_wiki_sync_meta ADD COLUMN last_error TEXT');
	        upgraded = true;
	      }
	      console.log(
	        upgraded
	          ? '      → Upgraded cluster_wiki_sync_meta failure observability columns'
	          : '      → Skipped (cluster_wiki_* projection tables already present)'
	      );
	    } else {
	      db.exec(fs.readFileSync(fullPath, 'utf-8'));
	      console.log('      → Added cluster_wiki_* projection tables');
	    }
	    continue;
	  }

	  // ============================================================
	  // 064: 主题洞察页最小阅读埋点事件表
	  // ============================================================
	  if (file === '064_add_cluster_ui_events.sql') {
	    if (hasTable(db, 'cluster_ui_events')) {
	      console.log('      → Skipped (cluster_ui_events already exists)');
	    } else {
	      db.exec(fs.readFileSync(fullPath, 'utf-8'));
	      console.log('      → Created cluster_ui_events table');
	    }
	    continue;
	  }

	  // ============================================================
	    // 065: 主题权威子主题分区（分类学单一事实源）
  // ============================================================
  if (file === '065_add_cluster_subtopics.sql') {
    const needsTables = !hasTable(db, 'cluster_topic_partitions') || !hasTable(db, 'cluster_topic_subtopics');
    const needsReviewCols =
      !hasColumn(db, 'cluster_topic_reviews', 'partition_id') ||
      !hasColumn(db, 'cluster_topic_reviews', 'subtopic_key');
    if (!needsTables && !needsReviewCols) {
      console.log('      → Skipped (cluster_topic_partitions/subtopics already present)');
    } else {
      // 先去注释，再按分号切分，避免注释中的分号截断语句
      const statements = fs
        .readFileSync(fullPath, 'utf-8')
        .replace(/--[^\n]*/g, '')
        .split(';')
        .map((item) => item.trim())
        .filter(Boolean);
      for (const statement of statements) {
        // ALTER TABLE ... ADD COLUMN 按列是否存在逐条跳过，其余语句本身带 IF NOT EXISTS
        const alterMatch = statement.match(/^ALTER\s+TABLE\s+(\w+)\s+ADD\s+COLUMN\s+(\w+)/i);
        if (alterMatch && hasColumn(db, alterMatch[1], alterMatch[2])) continue;
        db.exec(statement + ';');
      }
      console.log('      → Added cluster_topic_partitions/subtopics and review partition columns');
    }
    continue;
  }

  // ============================================================
  // 066: 每日总结语音版（口播稿与音频元数据）
  // ============================================================
  if (file === '066_add_daily_summary_audio.sql') {
    const statements = fs
      .readFileSync(fullPath, 'utf-8')
      .replace(/--[^\n]*/g, '')
      .split(';')
      .map((item) => item.trim())
      .filter(Boolean);
    for (const statement of statements) {
      const alterMatch = statement.match(/^ALTER\s+TABLE\s+(\w+)\s+ADD\s+COLUMN\s+(\w+)/i);
      if (alterMatch && hasColumn(db, alterMatch[1], alterMatch[2])) continue;
      db.exec(statement + ';');
    }
    console.log('      → Added daily summary audio columns');
    continue;
  }

  // ============================================================
  // 067: rejected_articles.title_normalized 索引（标题去重查询）
  // ============================================================
  if (file === '067_add_rejected_title_normalized_index.sql') {
    db.exec(fs.readFileSync(fullPath, 'utf-8'));
    console.log('      → Added rejected_articles.title_normalized index');
    continue;
  }

	  // 其他迁移脚本已包含在 001_init.sql 中
	  console.log('      → Skipped (included in 001_init.sql)');
      } catch (error) {
        failed = true;
        throw error;
      } finally {
        if (!failed) markMigrationApplied.run(file);
      }
    }

    console.log('\n✅ Migration completed successfully!\n');

    // Show table info
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
      .all() as Array<{ name: string }>;

    console.log('📊 Database tables:');
    for (const table of tables) {
      const count = db.prepare(`SELECT COUNT(*) as count FROM ${table.name}`).get() as { count: number };
      console.log(`   - ${table.name} (${count.count} rows)`);
    }
  } catch (error) {
    console.error('\n❌ Migration failed:', error);
    console.error(`💾 Backup available at: ${backupPath}`);
    process.exit(1);
  } finally {
    db.close();
  }

  await syncDefaultPromptsAfterMigration();
}

/**
 * 表结构迁移完成后同步默认提示词模板：
 * 默认 md 模板变更时只升级未修改的默认行，保留用户自定义模板。
 */
async function syncDefaultPromptsAfterMigration(): Promise<void> {
  try {
    const { upgradeAllDefaultSystemPrompts } = await import('../src/api/system-prompts.js');
    const { closeDb } = await import('../src/db.js');
    const result = await upgradeAllDefaultSystemPrompts();
    await closeDb();
    console.log(
      `\n📝 默认提示词模板已同步：用户 ${result.users}，新增 ${result.created}，升级 ${result.upgraded}，回填指纹 ${result.backfilled}，跳过 ${result.skipped}\n`
    );
  } catch (error) {
    console.error('\n⚠️ 默认提示词模板同步失败（表结构迁移已完成）:', error);
    process.exitCode = 1;
  }
}

runMigrations().catch(console.error);
