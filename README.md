# bun-database-audit

Agen audit skema database MySQL/MariaDB dan Postgres berbasis LLM. Agen memanggil sejumlah tool
yang membaca `information_schema`, `sys`, dan variabel server, lalu menyusun laporan
Markdown berisi temuan, bukti, dan rekomendasi.

Ruang lingkup audit: database, tabel, index, view, dan konfigurasi server.
Query aplikasi dan kode program **tidak** dianalisis (kecuali `INCLUDE_QUERIES=1`).

Agen **hanya membaca**. Semua rekomendasi DDL/SQL adalah saran untuk ditinjau manusia,
tidak dieksekusi otomatis.

## Prasyarat

- [Bun](https://bun.com)
- Akses ke database MySQL/MariaDB atau PostgreSQL dengan user auditor (lihat bagian Hak akses)
- Endpoint LLM yang kompatibel dengan OpenAI Chat Completions

## Instalasi

```bash
bun install
```

Jika file `.env` belum ada, salin dari contoh lalu isi nilainya:

```bash
cp .env.example .env
```

`.env` berisi kredensial, sehingga tidak boleh di-commit (sudah masuk `.gitignore`).

## Konfigurasi

### Variabel wajib

| Variabel | Keterangan |
| --- | --- |
| `LLM_MODEL` | Nama model LLM yang dipakai |
| `LLM_BASE_URL` | Base URL API LLM |
| `LLM_API_KEY` | API key LLM |
| `DB_HOST` | Host database |
| `DB_USER` | User database (user auditor) |
| `DB_PASSWORD` | Password user database |
| `SYSTEM` | System prompt agen, dengan placeholder `{{ENV_NOTE}}`, `{{SERVER_RAM_NOTE}}`, dan `{{VERDICT_RULE}}` |
| `ENV_NOTE_DEV` | Catatan konteks untuk lingkungan dev |
| `ENV_NOTE_STAGING` | Catatan konteks untuk lingkungan staging |
| `ENV_NOTE_PRODUCTION` | Catatan konteks untuk lingkungan production |

`VERDICT_RULE` wajib hanya jika `CI_GATE=1`.

### Variabel opsional

| Variabel | Default | Keterangan |
| --- | --- | --- |
| `APP_ENV` | `production` | Lingkungan: `dev`, `staging`, atau `production` |
| `DB_NAME` | `your_database` (mysql) | MySQL: nama schema yang diaudit. PostgreSQL: nama database (wajib diisi) |
| `DB_DRIVER` | `mysql` | Jenis database: `mysql` (MySQL/MariaDB) atau `postgres` (PostgreSQL) |
| `DB_PORT` | `3306` (mysql) / `5432` (postgres) | Port database |
| `DB_SCHEMA` | `public` | Hanya postgres: schema di dalam database yang diaudit |
| `MAX_STEPS` | `14` | Batas jumlah langkah (pemanggilan LLM) |
| `SERVER_RAM_GB` | (kosong) | RAM server dalam GB, untuk membantu menilai buffer pool |
| `ENABLE_EXPLAIN` | `0` | Mengaktifkan tool `explain_view`. Selalu aktif jika `APP_ENV=dev` |
| `INCLUDE_QUERIES` | `0` | Set `1` untuk menambahkan tool `slow_queries` dari `performance_schema` |
| `CI_GATE` | `0` | Set `1` agar proses keluar dengan kode 1 jika laporan memuat `VERDICT: FAIL` |
| `VERDICT_RULE` | (kosong) | Aturan penentuan verdict, wajib jika `CI_GATE=1` |

## Menjalankan audit

Jalankan salah satu perintah berikut (keduanya menjalankan audit yang sama):

```bash
APP_ENV=production bun run index.ts
```

```bash
APP_ENV=dev bun run audit-scemas.ts
```

Saat berjalan, log tool ditampilkan di stderr. Laporan ditampilkan di stdout, lalu
disimpan ke folder riwayat (lihat bagian berikut).

## Hasil audit (`audit-history/`)

Setiap audit disimpan di folder sesuai tanggal:

```
audit-history/
└── 2026-12-11/
    ├── audit-schema-production-2026-12-11_10-20-30.md
    ├── audit-schema-production-2026-12-11_14-05-02.md
    └── audit-schema-dev-2026-12-11_16-40-11.md
```

- Folder dibuat otomatis dengan format `YYYY-MM-DD` (tanggal WIB).
- Satu tanggal dapat berisi lebih dari satu audit.
- Nama file: `audit-schema-<lingkungan>-<tanggal>_<jam-menit-detik>.md` (jam dalam WIB, zona `Asia/Jakarta`).
- Waktu dalam nama file adalah saat audit **dimulai**.
- Jika dua audit dimulai pada detik yang sama, file berikutnya diberi sufiks `-2`, `-3`, dan seterusnya, sehingga tidak ada yang tertimpa.
- Folder `audit-history/` diabaikan oleh git.

## Tool yang tersedia

Tool yang aktif bergantung pada `APP_ENV`:

| Tool | dev | staging | production | Fungsi |
| --- | :---: | :---: | :---: | --- |
| `table_overview` | ✓ | ✓ | ✓ | 30 tabel terbesar: engine, charset, ukuran, fragmentasi, auto_increment |
| `tables_without_pk` | ✓ | ✓ | ✓ | Tabel tanpa PRIMARY KEY |
| `redundant_indexes` | ✓ | ✓ | ✓ | Index redundan beserta saran DROP (butuh schema `sys`) |
| `unused_indexes` | ✓ | ✓ | ✓ | Index yang tidak terpakai sejak server start (butuh schema `sys`) |
| `index_summary` | ✓ | ✓ | ✓ | Tabel dengan 6 index atau lebih |
| `auto_increment_usage` | ✓ | ✓ | ✓ | Rasio pemakaian rentang tipe AUTO_INCREMENT (butuh schema `sys`) |
| `column_issues` | ✓ | ✓ | ✓ | Collation tidak sesuai, charset lama, kolom float/double, kolom BLOB/TEXT besar |
| `list_views` | ✓ | ✓ | ✓ | Daftar dan definisi view |
| `hot_tables` | | ✓ | ✓ | Tabel paling sibuk (butuh schema `sys`) |
| `full_scan_tables` | | ✓ | ✓ | Tabel yang sering di-full-scan (butuh schema `sys`) |
| `server_config` | | ✓ | ✓ | Variabel konfigurasi server yang relevan |
| `status_counters` | | ✓ | ✓ | Counter status server sejak start |
| `explain_view` | opsional | opsional | opsional | `EXPLAIN` sebuah view (aktif di dev atau jika `ENABLE_EXPLAIN=1`) |
| `slow_queries` | opsional | opsional | opsional | Query digest teratas (hanya jika `INCLUDE_QUERIES=1`) |

Tool yang membutuhkan schema `sys` otomatis dilewati jika schema tersebut tidak ada.

### Tool PostgreSQL

Jika `DB_DRIVER=postgres`, set tool berikut yang dipakai (tool MySQL di atas tidak aktif):

| Tool | dev | staging | production | Fungsi |
| --- | :---: | :---: | :---: | --- |
| `table_overview` | ✓ | ✓ | ✓ | 30 tabel terbesar: ukuran data/index, perkiraan baris, dead tuple, waktu autovacuum/autoanalyze |
| `tables_without_pk` | ✓ | ✓ | ✓ | Tabel tanpa PRIMARY KEY |
| `unused_indexes` | ✓ | ✓ | ✓ | Index non-unik dengan `idx_scan = 0` (sejak statistik direset) |
| `index_summary` | ✓ | ✓ | ✓ | Tabel dengan 6 index atau lebih |
| `sequence_usage` | ✓ | ✓ | ✓ | Sequence dan rasio pemakaian terhadap nilai maksimum (padanan `auto_increment_usage`) |
| `column_issues` | ✓ | ✓ | ✓ | Kolom `real`/`double precision`, kolom `text`/`bytea`, encoding database |
| `list_views` | ✓ | ✓ | ✓ | Daftar dan definisi view |
| `hot_tables` | | ✓ | ✓ | Tabel dengan pembacaan dan penulisan terbanyak |
| `full_scan_tables` | | ✓ | ✓ | Tabel yang paling sering sequential scan |
| `server_config` | | ✓ | ✓ | Parameter konfigurasi server yang relevan |
| `status_counters` | | ✓ | ✓ | Counter database: koneksi, cache hit, temp file, deadlock, uptime |
| `explain_view` | opsional | opsional | opsional | `EXPLAIN` view (tanpa ANALYZE), aktif jika `ENABLE_EXPLAIN=1` atau di dev |
| `slow_queries` | opsional | opsional | opsional | 10 query teratas dari `pg_stat_statements` (hanya jika `INCLUDE_QUERIES=1`) |

Tool `redundant_indexes` dan `auto_increment_usage` tidak tersedia di PostgreSQL, karena tidak ada padanan schema `sys`. Catat keterbatasan ini saat menilai laporan.

Catatan PostgreSQL:

- `table_rows_est` bernilai `-1` jika tabel belum pernah dianalisis (`ANALYZE`).
- `last_value` pada `sequence_usage` bernilai `null` jika sequence belum pernah dipakai.
- `slow_queries` membutuhkan extension `pg_stat_statements` yang sudah aktif di database.
- Sesi audit dibuat read-only di sisi server (`default_transaction_read_only=on`), dengan batas waktu query 5 detik.

Catatan interpretasi:

- `table_rows` (MySQL) dan `table_rows_est` (PostgreSQL) hanya perkiraan.
- Counter status dan `unused_indexes` dihitung sejak server start. Periksa `Uptime` sebelum menarik kesimpulan.
- Di lingkungan `dev`, data bersifat dummy. Ukuran tabel, fragmentasi, konfigurasi server, dan hot tables **tidak** valid untuk disimpulkan.

## Hak akses user auditor

User database cukup memiliki hak baca. Contoh grant (sesuaikan nama schema dan host):

```sql
CREATE USER 'auditor'@'%' IDENTIFIED BY '<password>';
GRANT SELECT ON performance_schema.* TO 'auditor'@'%';
GRANT SELECT ON sys.* TO 'auditor'@'%';
-- REFERENCES membuat tabel terlihat di information_schema tanpa bisa membaca isinya.
-- SHOW VIEW diperlukan untuk membaca definisi view.
GRANT REFERENCES, SHOW VIEW ON your_database.* TO 'auditor'@'%';
```

Untuk `explain_view`, user perlu `SELECT` pada tabel-tabel yang dipakai view tersebut (di dev, misalnya `GRANT SELECT ON your_database_dev.* TO 'auditor'@'%';`).

### Hak akses user auditor (PostgreSQL)

Berikan hak baca pada schema yang diaudit. Contoh (ganti `appdb`, `app`, dan password):

```sql
CREATE USER auditor WITH PASSWORD '<password>';
GRANT CONNECT ON DATABASE appdb TO auditor;
GRANT USAGE ON SCHEMA app TO auditor;
GRANT SELECT ON ALL TABLES IN SCHEMA app TO auditor;
GRANT SELECT ON ALL SEQUENCES IN SCHEMA app TO auditor;
```

Untuk `slow_queries` (opsional), extension `pg_stat_statements` harus sudah dipasang oleh admin di database yang diaudit.

## Type check

```bash
bun run typecheck
```

## Keterbatasan

- Kualitas laporan bergantung pada model LLM yang dipakai.
- Jika tool gagal (misalnya timeout atau schema `sys` tidak tersedia), agen melaporkannya sebagai batasan audit, bukan menebak hasilnya.
- Batas waktu query per sesi: 5 detik (`max_execution_time` atau `max_statement_time`, tergantung versi server).
