/**
 * Definisi tool untuk PostgreSQL. Dipakai oleh audit-scemas.ts saat DB_DRIVER=postgres.
 * Hanya membaca katalog pg_* dan information_schema.
 * Tidak ada padanan schema `sys` atau `performance_schema` di PostgreSQL, sehingga
 * redundant_indexes dan auto_increment_usage tidak tersedia (dicatat sebagai batasan).
 */
export type PgQuery = (sql: string, params?: unknown[]) => Promise<any>;
export type PgEnv = "dev" | "staging" | "production";
export type PgDefFn = (
  name: string,
  description: string,
  envs: PgEnv[],
  fn: (args: any) => Promise<unknown>,
  parameters?: Record<string, unknown>,
) => void;

export const PG_ALL: PgEnv[] = ["dev", "staging", "production"];
export const PG_PROD: PgEnv[] = ["staging", "production"];

/** Mendaftarkan tool dasar PostgreSQL lewat callback `def`. */
export function registerPgBaseTools(q: PgQuery, schema: string, def: PgDefFn): void {
  def(
    "table_overview",
    "30 tabel terbesar: ukuran data/index, perkiraan jumlah baris, dead tuple, waktu autovacuum/autoanalyze terakhir. Jumlah baris hanya perkiraan.",
    PG_ALL,
    () =>
      q(
        `SELECT c.relname AS table_name, s.n_live_tup AS table_rows_est,
                ROUND(pg_relation_size(c.oid)/1048576.0,1) AS data_mb,
                ROUND(pg_indexes_size(c.oid)/1048576.0,1)  AS index_mb,
                s.n_dead_tup AS dead_tuples,
                ROUND(s.n_dead_tup::numeric/NULLIF(s.n_live_tup+s.n_dead_tup,0)*100,1) AS dead_pct,
                s.last_autovacuum, s.last_autoanalyze
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         LEFT JOIN pg_stat_user_tables s ON s.relid = c.oid
         WHERE n.nspname = $1 AND c.relkind IN ('r','p')
         ORDER BY pg_total_relation_size(c.oid) DESC LIMIT 30`,
        [schema],
      ),
  );

  def(
    "tables_without_pk",
    "Tabel tanpa PRIMARY KEY",
    PG_ALL,
    () =>
      q(
        `SELECT c.relname AS table_name, c.reltuples::bigint AS table_rows_est
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = $1 AND c.relkind IN ('r','p')
           AND NOT EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.oid AND i.indisprimary)`,
        [schema],
      ),
  );

  def(
    "unused_indexes",
    "Index non-unik yang tidak pernah dipindai (idx_scan = 0) sejak statistik direset. Hanya bermakna jika uptime panjang dan beban nyata sudah berjalan.",
    PG_ALL,
    () =>
      q(
        `SELECT s.relname AS table_name, s.indexrelname AS index_name, s.idx_scan
         FROM pg_stat_user_indexes s
         JOIN pg_index i ON i.indexrelid = s.indexrelid
         WHERE s.schemaname = $1 AND s.idx_scan = 0
           AND NOT i.indisunique AND NOT i.indisprimary`,
        [schema],
      ),
  );

  def(
    "index_summary",
    "Tabel dengan 6 index atau lebih (beban tulis dan ruang)",
    PG_ALL,
    () =>
      q(
        `SELECT tablename AS table_name, COUNT(*) AS index_count,
                STRING_AGG(indexname, ', ' ORDER BY indexname) AS indexes
         FROM pg_indexes WHERE schemaname = $1
         GROUP BY tablename HAVING COUNT(*) >= 6
         ORDER BY index_count DESC`,
        [schema],
      ),
  );
}


/** Tool PostgreSQL yang membaca statistik dan konfigurasi (sebagian hanya di staging/production). */
export function registerPgStatTools(q: PgQuery, schema: string, def: PgDefFn): void {
  def(
    "sequence_usage",
    "Sequence beserta rasio pemakaian terhadap nilai maksimumnya (setara auto_increment_usage di MySQL)",
    PG_ALL,
    () =>
      q(
        `SELECT sequencename, data_type::text AS data_type, max_value, last_value,
                ROUND(last_value::numeric/NULLIF(max_value,0)*100,2) AS used_pct
         FROM pg_sequences WHERE schemaname = $1
         ORDER BY used_pct DESC NULLS LAST LIMIT 15`,
        [schema],
      ),
  );

  def(
    "column_issues",
    "Masalah tipe kolom: real/double precision (cek apakah dipakai untuk uang), kolom bytea/text, dan encoding database",
    PG_ALL,
    async () => ({
      float_columns: await q(
        `SELECT table_name, column_name, data_type
         FROM information_schema.columns
         WHERE table_schema = $1 AND data_type IN ('real','double precision') LIMIT 50`,
        [schema],
      ),
      large_object_columns: await q(
        `SELECT table_name, column_name, data_type
         FROM information_schema.columns
         WHERE table_schema = $1 AND data_type IN ('bytea','text') LIMIT 50`,
        [schema],
      ),
      database_encoding: await q(
        `SELECT pg_encoding_to_char(encoding) AS encoding, datcollate, datctype
         FROM pg_database WHERE datname = current_database()`,
      ),
    }),
  );

  def(
    "list_views",
    "Daftar view beserta definisi (maks 2000 karakter) dan pemilik. Definisi PostgreSQL sudah diekspansi, jadi SELECT * tidak terdeteksi dari sini.",
    PG_ALL,
    () =>
      q(
        `SELECT viewname AS table_name, viewowner AS definer,
                LEFT(definition, 2000) AS definition
         FROM pg_views WHERE schemaname = $1 LIMIT 30`,
        [schema],
      ),
  );

  def(
    "hot_tables",
    "Tabel paling sibuk menurut jumlah baris yang dibaca dan ditulis",
    PG_PROD,
    () =>
      q(
        `SELECT relname AS table_name, seq_scan, seq_tup_read, idx_scan, idx_tup_fetch,
                n_tup_ins, n_tup_upd, n_tup_del
         FROM pg_stat_user_tables WHERE schemaname = $1
         ORDER BY COALESCE(seq_tup_read,0) + COALESCE(idx_tup_fetch,0)
                  + n_tup_ins + n_tup_upd + n_tup_del DESC LIMIT 15`,
        [schema],
      ),
  );

  def(
    "full_scan_tables",
    "Tabel yang paling sering di-sequential-scan sejak statistik direset",
    PG_PROD,
    () =>
      q(
        `SELECT relname AS table_name, seq_scan, seq_tup_read
         FROM pg_stat_user_tables WHERE schemaname = $1
         ORDER BY seq_tup_read DESC LIMIT 15`,
        [schema],
      ),
  );

  def(
    "server_config",
    "Parameter konfigurasi server yang relevan (memori, WAL, autovacuum, timeout, locale)",
    PG_PROD,
    () =>
      q(
        `SELECT name, setting, unit FROM pg_settings WHERE name IN (
           'server_version','shared_buffers','work_mem','maintenance_work_mem',
           'effective_cache_size','max_connections','wal_level','synchronous_commit',
           'fsync','full_page_writes','random_page_cost','autovacuum',
           'log_min_duration_statement','statement_timeout',
           'default_transaction_read_only','TimeZone','server_encoding','lc_collate')`,
      ),
  );

  def(
    "status_counters",
    "Counter database sejak statistik direset: uptime server, koneksi, rasio cache hit, temp file, deadlock",
    PG_PROD,
    () =>
      q(
        `SELECT d.numbackends AS connections, d.xact_commit, d.xact_rollback,
                d.blks_read, d.blks_hit,
                ROUND(d.blks_hit::numeric/NULLIF(d.blks_hit+d.blks_read,0)*100,2) AS cache_hit_pct,
                d.temp_files, d.temp_bytes, d.deadlocks, d.stats_reset,
                EXTRACT(EPOCH FROM now() - pg_postmaster_start_time())::int AS uptime_seconds
         FROM pg_stat_database d WHERE d.datname = current_database()`,
      ),
  );
}
