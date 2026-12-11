/**
 * Agent audit SKEMA database MySQL: database, tabel, index, view, konfigurasi.
 * Tidak menganalisis query aplikasi (kecuali INCLUDE_QUERIES=1).
 *
 * Jalankan:  APP_ENV=dev bun run audit-schema.ts
 */
import OpenAI from "openai";
import mysql from "mysql2/promise";
import pg from "pg";
import { registerPgBaseTools, registerPgStatTools, type PgDefFn, type PgEnv } from "./pg-tools.ts";
import type {
  ChatCompletionMessageParam,
  ChatCompletionTool,
} from "openai/resources/chat/completions";
import type { FunctionParameters } from "openai/resources/shared";

// ───────────────────────── Konfigurasi ─────────────────────────
type Env = "dev" | "staging" | "production";
const ENV = (process.env.APP_ENV ?? "production") as Env;
const isDev = ENV === "dev";
type Driver = "mysql" | "postgres";
const DRIVER = (process.env.DB_DRIVER ?? "mysql") as Driver;
if (DRIVER !== "mysql" && DRIVER !== "postgres") {
  throw new Error(`DB_DRIVER tidak dikenal: ${DRIVER} (pilih mysql atau postgres)`);
}
// MySQL: schema = database (DB_NAME). PostgreSQL: database = DB_NAME, schema = DB_SCHEMA.
const SCHEMA =
  DRIVER === "postgres"
    ? (process.env.DB_SCHEMA ?? "public")
    : (process.env.DB_NAME ?? "your_database");
const MODEL = process.env.LLM_MODEL!;
const MAX_STEPS = Number(process.env.MAX_STEPS ?? 14);
const CI_GATE = process.env.CI_GATE === "1";
const SERVER_RAM_GB = process.env.SERVER_RAM_GB; // bantu menilai buffer pool
const ENABLE_EXPLAIN = isDev || process.env.ENABLE_EXPLAIN === "1";
const INCLUDE_QUERIES = process.env.INCLUDE_QUERIES === "1";

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} belum di-set`);
  return value;
}

if (!MODEL) throw new Error("LLM_MODEL belum di-set");

const client = new OpenAI({
  baseURL: process.env.LLM_BASE_URL,
  apiKey: process.env.LLM_API_KEY,
});

const mysqlPool =
  DRIVER === "mysql"
    ? mysql.createPool({
        host: process.env.DB_HOST,
        port: Number(process.env.DB_PORT ?? 3306),
        user: process.env.DB_USER,
        password: process.env.DB_PASSWORD,
        database: SCHEMA,
        connectionLimit: 2,
      })
    : null;

// PostgreSQL: sesi dibuat read-only di sisi server, dengan batas waktu query 5 detik.
const pgPool =
  DRIVER === "postgres"
    ? new pg.Pool({
        host: process.env.DB_HOST,
        port: Number(process.env.DB_PORT ?? 5432),
        user: process.env.DB_USER,
        password: process.env.DB_PASSWORD,
        database: requiredEnv("DB_NAME"),
        max: 2,
        statement_timeout: 5000,
        options: "-c default_transaction_read_only=on",
      })
    : null;

async function q(sql: string, params: unknown[] = []) {
  if (pgPool) return (await pgPool.query(sql, params)).rows;
  const conn = await mysqlPool!.getConnection();
  try {
    // batas waktu query: nama variabel berbeda antar server; gagal pun tidak masalah
    for (const stmt of [
      "SET SESSION max_execution_time=5000", // MySQL 5.7.8+ (milidetik)
      "SET SESSION max_statement_time=5",    // MariaDB 10.1+ (detik)
    ]) {
      try { await conn.query(stmt); break; } catch {}
    }
    try { await conn.query("SET SESSION information_schema_stats_expiry=0"); } catch {}

    const [rows] = await conn.query(sql, params);
    return rows;
  } finally {
    conn.release();
  }
}

// ───────────────────────── Definisi tool ─────────────────────────
type ToolFn = (args: any) => Promise<unknown>;
interface ToolDef {
  fn: ToolFn;
  spec: ChatCompletionTool;
  envs: Env[];
}
const ALL: Env[] = ["dev", "staging", "production"];
const PROD: Env[] = ["staging", "production"];
const noArgs = { type: "object", properties: {} } as const;

const def = (
  name: string,
  description: string,
  envs: Env[],
  fn: ToolFn,
  parameters: FunctionParameters = noArgs,
): [string, ToolDef] => [
  name,
  { envs, fn, spec: { type: "function", function: { name, description, parameters } } },
];

const MYSQL_TOOLS: Record<string, ToolDef> = Object.fromEntries([
  def(
    "table_overview",
    "30 tabel terbesar: engine, row_format, collation, ukuran data/index, data_free (fragmentasi), auto_increment. table_rows hanya perkiraan.",
    ALL,
    () =>
      q(
        `SELECT table_name, engine, row_format, table_collation, table_rows,
                ROUND(data_length/1048576,1)  AS data_mb,
                ROUND(index_length/1048576,1) AS index_mb,
                ROUND(data_free/1048576,1)    AS free_mb,
                ROUND(data_free/NULLIF(data_length+index_length,0)*100,1) AS free_pct,
                auto_increment
         FROM information_schema.tables
         WHERE table_schema = ? AND table_type = 'BASE TABLE'
         ORDER BY data_length+index_length DESC LIMIT 30`,
        [SCHEMA],
      ),
  ),

  def(
    "tables_without_pk",
    "Tabel tanpa PRIMARY KEY",
    ALL,
    () =>
      q(
        `SELECT t.table_name, t.table_rows
         FROM information_schema.tables t
         LEFT JOIN information_schema.table_constraints c
           ON c.table_schema = t.table_schema AND c.table_name = t.table_name
          AND c.constraint_type = 'PRIMARY KEY'
         WHERE t.table_schema = ? AND t.table_type = 'BASE TABLE'
           AND c.constraint_name IS NULL`,
        [SCHEMA],
      ),
  ),

  def(
    "redundant_indexes",
    "Index redundan (sudah tercakup index lain), lengkap dengan perintah DROP yang disarankan sys",
    ALL,
    () =>
      q(
        `SELECT table_name, redundant_index_name, redundant_index_columns,
                dominant_index_name, dominant_index_columns, sql_drop_index
         FROM sys.schema_redundant_indexes WHERE table_schema = ?`,
        [SCHEMA],
      ),
  ),

  def(
    "unused_indexes",
    "Index yang tidak pernah dipakai sejak server start (hanya bermakna jika uptime panjang dan beban nyata sudah berjalan)",
    ALL,
    () =>
      q(
        `SELECT object_name AS table_name, index_name
         FROM sys.schema_unused_indexes WHERE object_schema = ?`,
        [SCHEMA],
      ),
  ),

  def(
    "index_summary",
    "Tabel dengan 6 index atau lebih (beban tulis dan ruang)",
    ALL,
    () =>
      q(
        `SELECT table_name, COUNT(DISTINCT index_name) AS index_count,
                GROUP_CONCAT(DISTINCT index_name ORDER BY index_name) AS indexes
         FROM information_schema.statistics WHERE table_schema = ?
         GROUP BY table_name HAVING index_count >= 6
         ORDER BY index_count DESC`,
        [SCHEMA],
      ),
  ),

  def(
    "auto_increment_usage",
    "Kolom AUTO_INCREMENT dan rasio pemakaian rentang tipe datanya",
    ALL,
    () =>
      q(
        `SELECT table_name, column_name, column_type, max_value, auto_increment,
                ROUND(auto_increment_ratio*100,2) AS used_pct
         FROM sys.schema_auto_increment_columns
         WHERE table_schema = ? ORDER BY auto_increment_ratio DESC LIMIT 15`,
        [SCHEMA],
      ),
  ),

  def(
    "column_issues",
    "Masalah tipe/charset kolom: collation berbeda dari tabel, charset lama (utf8mb3/latin1), kolom float/double (cek apakah dipakai untuk uang), kolom BLOB/TEXT besar",
    ALL,
    async () => ({
      collation_mismatch: await q(
        `SELECT c.table_name, c.column_name, c.collation_name, t.table_collation
         FROM information_schema.columns c
         JOIN information_schema.tables t
           ON t.table_schema = c.table_schema AND t.table_name = c.table_name
         WHERE c.table_schema = ? AND t.table_type = 'BASE TABLE'
           AND c.collation_name IS NOT NULL AND c.collation_name <> t.table_collation
         LIMIT 50`,
        [SCHEMA],
      ),
      legacy_charset: await q(
        `SELECT table_name, character_set_name, COUNT(*) AS cols
         FROM information_schema.columns
         WHERE table_schema = ? AND character_set_name IN ('utf8','utf8mb3','latin1')
         GROUP BY table_name, character_set_name LIMIT 50`,
        [SCHEMA],
      ),
      float_columns: await q(
        `SELECT table_name, column_name, column_type
         FROM information_schema.columns
         WHERE table_schema = ? AND data_type IN ('float','double') LIMIT 50`,
        [SCHEMA],
      ),
      large_object_columns: await q(
        `SELECT table_name, column_name, data_type
         FROM information_schema.columns
         WHERE table_schema = ?
           AND data_type IN ('blob','mediumblob','longblob','mediumtext','longtext')
         LIMIT 50`,
        [SCHEMA],
      ),
    }),
  ),

  def(
    "list_views",
    "Daftar view beserta definisi (maks 2000 karakter), security type, definer. Catatan: MySQL menyimpan definisi dengan kolom sudah diekspansi, jadi SELECT * tidak terdeteksi dari sini.",
    ALL,
    () =>
      q(
        `SELECT table_name, is_updatable, security_type, definer,
                LEFT(view_definition, 2000) AS definition
         FROM information_schema.views WHERE table_schema = ? LIMIT 30`,
        [SCHEMA],
      ),
  ),

  def(
    "hot_tables",
    "Tabel paling sibuk menurut total latensi I/O (baris dibaca/ditulis)",
    PROD,
    () =>
      q(
        `SELECT table_name, rows_fetched, rows_inserted, rows_updated, rows_deleted,
                io_read_requests, io_read_latency
         FROM sys.x$schema_table_statistics WHERE table_schema = ?
         ORDER BY total_latency DESC LIMIT 15`,
        [SCHEMA],
      ),
  ),

  def(
    "full_scan_tables",
    "Tabel yang paling sering di-full-scan sejak server start",
    PROD,
    () =>
      q(
        `SELECT object_name AS table_name, rows_full_scanned, latency
         FROM sys.x$schema_tables_with_full_table_scans
         WHERE object_schema = ? ORDER BY rows_full_scanned DESC LIMIT 15`,
        [SCHEMA],
      ),
  ),

  def(
    "server_config",
    "Variabel konfigurasi server yang relevan (buffer pool, log, durability, koneksi, charset)",
    PROD,
    () =>
      q(
        `SHOW GLOBAL VARIABLES WHERE Variable_name IN (
          'version','innodb_buffer_pool_size','innodb_buffer_pool_instances',
          'innodb_redo_log_capacity','innodb_log_file_size',
          'innodb_flush_log_at_trx_commit','innodb_flush_method','innodb_io_capacity',
          'innodb_file_per_table','innodb_stats_persistent','sync_binlog','log_bin',
          'binlog_expire_logs_seconds','max_connections','tmp_table_size',
          'max_heap_table_size','character_set_server','collation_server',
          'slow_query_log','long_query_time','sql_mode','transaction_isolation')`,
      ),
  ),

  def(
    "status_counters",
    "Counter status server sejak start: uptime, koneksi, tmp table ke disk, buffer pool reads, row lock",
    PROD,
    () =>
      q(
        `SHOW GLOBAL STATUS WHERE Variable_name IN (
          'Uptime','Threads_connected','Max_used_connections','Aborted_connects',
          'Aborted_clients','Created_tmp_tables','Created_tmp_disk_tables',
          'Innodb_buffer_pool_reads','Innodb_buffer_pool_read_requests',
          'Innodb_row_lock_waits','Innodb_row_lock_time_avg')`,
      ),
  ),

  // ── opsional ──
  ...(ENABLE_EXPLAIN
    ? [
        def(
          "explain_view",
          "EXPLAIN SELECT * FROM <view>. Berguna untuk melihat apakah view memakai index atau membuat tabel sementara (DERIVED).",
          ALL,
          async ({ name }: { name: string }) => {
            if (!/^[A-Za-z0-9_]{1,64}$/.test(String(name ?? ""))) {
              return { error: "nama view tidak valid" };
            }
            const found = (await q(
              "SELECT 1 AS ok FROM information_schema.views WHERE table_schema = ? AND table_name = ?",
              [SCHEMA, name],
            )) as any[];
            if (!found.length) return { error: "view tidak ditemukan" };
            return q(`EXPLAIN FORMAT=JSON SELECT * FROM \`${SCHEMA}\`.\`${name}\``);
          },
          {
            type: "object",
            properties: { name: { type: "string" } },
            required: ["name"],
          },
        ),
      ]
    : []),

  ...(INCLUDE_QUERIES
    ? [
        def(
          "slow_queries",
          "10 query digest dengan baris diperiksa terbanyak (opsional, menyangkut query aplikasi)",
          ALL,
          () =>
            q(
              `SELECT DIGEST_TEXT, COUNT_STAR, SUM_ROWS_EXAMINED, SUM_ROWS_SENT,
                      SUM_NO_INDEX_USED, ROUND(SUM_TIMER_WAIT/1e12,2) AS total_detik
               FROM performance_schema.events_statements_summary_by_digest
               WHERE SCHEMA_NAME = ?
               ORDER BY SUM_ROWS_EXAMINED DESC LIMIT 10`,
              [SCHEMA],
            ),
        ),
      ]
    : []),
] as [string, ToolDef][]);

// ───────────────────────── Tool PostgreSQL ─────────────────────────
// Dibangun di sini agar bisa memakai q() dan SCHEMA yang sama dengan MySQL.
const PG_TOOLS: Record<string, ToolDef> = {};
if (DRIVER === "postgres") {
  const pgDef: PgDefFn = (name, description, envs, fn, parameters) => {
    PG_TOOLS[name] = {
      fn,
      envs: envs as Env[],
      spec: {
        type: "function",
        function: { name, description, parameters: (parameters ?? noArgs) as FunctionParameters },
      },
    };
  };
  registerPgBaseTools(q, SCHEMA, pgDef);
  registerPgStatTools(q, SCHEMA, pgDef);
  if (ENABLE_EXPLAIN) {
    pgDef(
      "explain_view",
      "EXPLAIN sebuah view (tanpa ANALYZE). Berguna untuk melihat apakah view membuat sort atau hash besar.",
      ["dev", "staging", "production"] as PgEnv[],
      async ({ name }: { name: string }) => {
        if (!/^[A-Za-z0-9_]{1,63}$/.test(String(name ?? ""))) {
          return { error: "nama view tidak valid" };
        }
        const found = (await q(
          "SELECT 1 AS ok FROM information_schema.views WHERE table_schema = $1 AND table_name = $2",
          [SCHEMA, name],
        )) as any[];
        if (!found.length) return { error: "view tidak ditemukan" };
        return q(`EXPLAIN (FORMAT JSON) SELECT * FROM "${SCHEMA}"."${name}"`);
      },
      {
        type: "object",
        properties: { name: { type: "string" } },
        required: ["name"],
      },
    );
  }
  if (INCLUDE_QUERIES) {
    pgDef(
      "slow_queries",
      "10 query teratas menurut total waktu eksekusi dari pg_stat_statements (opsional, menyangkut query aplikasi, butuh extension pg_stat_statements)",
      ["dev", "staging", "production"] as PgEnv[],
      () =>
        q(
          `SELECT s.query, s.calls, s.rows,
                  ROUND(s.total_exec_time::numeric/1000,2) AS total_detik,
                  ROUND(s.mean_exec_time::numeric,2) AS mean_ms
           FROM pg_stat_statements s
           JOIN pg_database d ON d.oid = s.dbid
           WHERE d.datname = current_database()
           ORDER BY s.total_exec_time DESC LIMIT 10`,
        ),
    );
  }
}

const TOOLS = DRIVER === "postgres" ? PG_TOOLS : MYSQL_TOOLS;

const SYS_TOOLS = new Set([
  "redundant_indexes", "unused_indexes", "auto_increment_usage",
  "hot_tables", "full_scan_tables",
]);

// MySQL: tool berbasis schema sys hanya aktif jika schema sys tersedia.
// PostgreSQL: tidak ada schema sys, jadi semua tool PG_TOOLS selalu dipertimbangkan.
const hasSys =
  DRIVER === "mysql" &&
  Number(
    ((await q(
      "SELECT COUNT(*) AS n FROM information_schema.schemata WHERE schema_name = 'sys'",
    )) as any[])[0].n,
  ) > 0;

const active = Object.entries(TOOLS).filter(
  ([name, t]) =>
    t.envs.includes(ENV) &&
    (DRIVER === "postgres" || hasSys || !SYS_TOOLS.has(name)),
);

const impl: Record<string, ToolFn> = Object.fromEntries(
  active.map(([n, t]) => [n, t.fn]),
);
const tools: ChatCompletionTool[] = active.map(([, t]) => t.spec);

// ───────────────────────── System prompt ─────────────────────────
const ENV_NOTE: Record<Env, string> = {
  dev: requiredEnv("ENV_NOTE_DEV"),
  staging: requiredEnv("ENV_NOTE_STAGING"),
  production: requiredEnv("ENV_NOTE_PRODUCTION"),
};

const VERDICT_RULE = CI_GATE ? requiredEnv("VERDICT_RULE") : "";
const SERVER_RAM_NOTE = SERVER_RAM_GB
  ? `RAM server: ${SERVER_RAM_GB} GB (dari konfigurasi, bukan hasil tool).`
  : "RAM server tidak diketahui; jangan menilai ukuran buffer pool secara absolut.";
const SYSTEM = requiredEnv("SYSTEM")
  .replace("{{ENV_NOTE}}", ENV_NOTE[ENV])
  .replace("{{SERVER_RAM_NOTE}}", SERVER_RAM_NOTE)
  .replace("{{VERDICT_RULE}}", VERDICT_RULE);

// ───────────────────────── Loop agent ─────────────────────────
async function runAudit(): Promise<string> {
  const messages: ChatCompletionMessageParam[] = [
    { role: "system", content: SYSTEM },
    { role: "user", content: `Lakukan audit skema database (${ENV}) hari ini.` },
  ];

  for (let step = 0; step < MAX_STEPS; step++) {
    const res = await client.chat.completions.create({ model: MODEL, messages, tools });
    const choice = res.choices[0];
    if (!choice) throw new Error("Respons model tidak berisi pilihan.");
    const msg = choice.message;
    messages.push(msg);
    if (!msg.tool_calls?.length) return msg.content ?? "";

    for (const call of msg.tool_calls) {
      if (call.type !== "function") continue;
      let out: unknown;
      try {
        const fn = impl[call.function.name];
        if (!fn) throw new Error(`tool tidak tersedia: ${call.function.name}`);
        const args = call.function.arguments ? JSON.parse(call.function.arguments) : {};
        out = await fn(args);
      } catch (e) {
        out = { error: String(e) };
      }
      console.error(`[tool] ${call.function.name}`);
      messages.push({
        role: "tool",
        tool_call_id: call.id,
        content: JSON.stringify(out).slice(0, 20_000),
      });
    }
  }
  return "Audit dihentikan: melewati batas langkah.";
}

// ───────────────────────── Main ─────────────────────────
// Simpan ke audit-history/<YYYY-MM-DD>/ (tanggal WIB). Satu tanggal bisa berisi banyak audit,
// jadi nama file memakai jam-menit-detik WIB; jika masih bentrok, ditambah sufiks -2, -3, dst.
async function nextReportPath(now: Date): Promise<string> {
  // sv-SE menghasilkan "YYYY-MM-DD HH:mm:ss" dalam zona yang ditentukan
  const [date, clock] = new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Asia/Jakarta",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).format(now).split(" ");
  const time = clock!.replaceAll(":", "-");
  const dir = `audit-history/${date}`;
  await Bun.$`mkdir -p ${dir}`;
  const base = `${dir}/audit-schema-${ENV}-${date}_${time}`;
  let path = `${base}.md`;
  for (let n = 2; await Bun.file(path).exists(); n++) path = `${base}-${n}.md`;
  return path;
}

try {
  const startedAt = new Date();
  const report = await runAudit();
  const file = await nextReportPath(startedAt);
  await Bun.write(file, report);
  console.log(report);
  console.error(`\nLaporan disimpan: ${file}`);
  if (CI_GATE && /VERDICT:\s*FAIL/.test(report)) process.exitCode = 1;
} finally {
  await (mysqlPool ?? pgPool)!.end();
}