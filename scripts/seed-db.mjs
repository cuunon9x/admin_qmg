/**
 * seed-db.mjs  — Migrate database to parent/child category structure
 * Usage: node scripts/seed-db.mjs
 */
import pg from 'pg'
import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import path from 'path'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

// Load .env
const envPath = path.join(__dirname, '..', '.env')
try {
  const lines = readFileSync(envPath, 'utf8').split(/\r?\n/)
  for (const line of lines) {
    const t = line.trim()
    if (!t || t.startsWith('#')) continue
    const eq = t.indexOf('=')
    if (eq === -1) continue
    const key = t.slice(0, eq).trim()
    const val = t.slice(eq + 1).trim().replace(/^["']|["']$/g, '')
    if (!process.env[key]) process.env[key] = val
  }
} catch {}

const DB = process.env.DATABASE_URL
if (!DB) { console.error('Missing DATABASE_URL'); process.exit(1) }

const pool = new pg.Pool({ connectionString: DB, ssl: { rejectUnauthorized: false } })

// ── Data ────────────────────────────────────────────────────────────────────

const PARENT_CATEGORIES = [
  { slug: 'may-lanh', label: 'Máy Lạnh',  order: 1, isService: false, icon: '❄️', description: 'Máy lạnh điều hòa không khí – đầy đủ các thương hiệu đầu ngành.' },
  { slug: 'tu-lanh',  label: 'Tủ Lạnh',   order: 2, isService: false, icon: '🧊', description: 'Tủ lạnh gia đình và thương mại chính hãng.' },
  { slug: 'may-giat', label: 'Máy Giặt',  order: 3, isService: false, icon: '🫧', description: 'Máy giặt cửa ngang, cửa trên – tiết kiệm điện, bền bỉ.' },
  { slug: 'tivi',     label: 'Tivi',       order: 4, isService: false, icon: '📺', description: 'Smart TV 4K, OLED, QLED các thương hiệu hàng đầu.' },
  { slug: 'gia-dung', label: 'Gia Dụng',  order: 5, isService: false, icon: '🏠', description: 'Điện máy gia dụng đa dạng, phục vụ mọi nhu cầu.' },
  { slug: 'dich-vu',  label: 'Dịch Vụ',   order: 6, isService: true,  icon: '🔧', description: 'Thi công lắp đặt, bảo trì, vệ sinh máy lạnh và hệ thống HVAC toàn diện.' },
]

const SUBCATEGORIES = [
  // Máy lạnh brands
  { slug: 'daikin',     label: 'Daikin',     parentSlug: 'may-lanh', order: 1 },
  { slug: 'mitsubishi', label: 'Mitsubishi', parentSlug: 'may-lanh', order: 2 },
  { slug: 'panasonic',  label: 'Panasonic',  parentSlug: 'may-lanh', order: 3 },
  { slug: 'toshiba',    label: 'Toshiba',    parentSlug: 'may-lanh', order: 4 },
  { slug: 'lg',         label: 'LG',         parentSlug: 'may-lanh', order: 5 },
  { slug: 'samsung',    label: 'Samsung',    parentSlug: 'may-lanh', order: 6 },
  { slug: 'casper',     label: 'Casper',     parentSlug: 'may-lanh', order: 7 },
  { slug: 'funiki',     label: 'Funiki',     parentSlug: 'may-lanh', order: 8 },
  { slug: 'nagakawa',   label: 'Nagakawa',   parentSlug: 'may-lanh', order: 9 },
  { slug: 'midea',      label: 'Midea',      parentSlug: 'may-lanh', order: 10 },
  { slug: 'aqua',       label: 'Aqua',       parentSlug: 'may-lanh', order: 11 },
  { slug: 'sharp',      label: 'Sharp',      parentSlug: 'may-lanh', order: 12 },
  { slug: 'hisense',    label: 'Hisense',    parentSlug: 'may-lanh', order: 13 },
  // Tủ lạnh brands
  { slug: 'tu-lanh-samsung',   label: 'Samsung',   parentSlug: 'tu-lanh', order: 1 },
  { slug: 'tu-lanh-lg',        label: 'LG',        parentSlug: 'tu-lanh', order: 2 },
  { slug: 'tu-lanh-panasonic', label: 'Panasonic', parentSlug: 'tu-lanh', order: 3 },
  { slug: 'tu-lanh-toshiba',   label: 'Toshiba',   parentSlug: 'tu-lanh', order: 4 },
  { slug: 'tu-lanh-aqua',      label: 'Aqua',      parentSlug: 'tu-lanh', order: 5 },
  // Máy giặt brands
  { slug: 'may-giat-samsung',   label: 'Samsung',   parentSlug: 'may-giat', order: 1 },
  { slug: 'may-giat-lg',        label: 'LG',        parentSlug: 'may-giat', order: 2 },
  { slug: 'may-giat-panasonic', label: 'Panasonic', parentSlug: 'may-giat', order: 3 },
  { slug: 'may-giat-aqua',      label: 'Aqua',      parentSlug: 'may-giat', order: 4 },
  { slug: 'may-giat-toshiba',   label: 'Toshiba',   parentSlug: 'may-giat', order: 5 },
  // Tivi brands
  { slug: 'tivi-samsung', label: 'Samsung', parentSlug: 'tivi', order: 1 },
  { slug: 'tivi-lg',      label: 'LG',      parentSlug: 'tivi', order: 2 },
  { slug: 'tivi-sony',    label: 'Sony',    parentSlug: 'tivi', order: 3 },
  { slug: 'tivi-tcl',     label: 'TCL',     parentSlug: 'tivi', order: 4 },
  { slug: 'tivi-xiaomi',  label: 'Xiaomi',  parentSlug: 'tivi', order: 5 },
  { slug: 'tivi-hisense', label: 'Hisense', parentSlug: 'tivi', order: 6 },
  // Gia dụng brands
  { slug: 'gia-dung-samsung',   label: 'Samsung',   parentSlug: 'gia-dung', order: 1 },
  { slug: 'gia-dung-lg',        label: 'LG',        parentSlug: 'gia-dung', order: 2 },
  { slug: 'gia-dung-panasonic', label: 'Panasonic', parentSlug: 'gia-dung', order: 3 },
]

// ── Run ─────────────────────────────────────────────────────────────────────

const client = await pool.connect()
try {
  await client.query('BEGIN')

  // 1. Create subcategories table if not exists
  await client.query(`
    CREATE TABLE IF NOT EXISTS subcategories (
      slug TEXT PRIMARY KEY,
      data JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `)
  console.log('✓ subcategories table ready')

  // 2. Overwrite categories with parent categories
  await client.query('DELETE FROM categories')
  for (const cat of PARENT_CATEGORIES) {
    await client.query(
      `INSERT INTO categories (slug, data, updated_at) VALUES ($1, $2::jsonb, NOW())`,
      [cat.slug, JSON.stringify(cat)]
    )
  }
  console.log(`✓ categories seeded (${PARENT_CATEGORIES.length} parent categories)`)

  // 3. Overwrite subcategories
  await client.query('DELETE FROM subcategories')
  for (const sub of SUBCATEGORIES) {
    await client.query(
      `INSERT INTO subcategories (slug, data, updated_at) VALUES ($1, $2::jsonb, NOW())`,
      [sub.slug, JSON.stringify(sub)]
    )
  }
  console.log(`✓ subcategories seeded (${SUBCATEGORIES.length} brand subcategories)`)

  await client.query('COMMIT')
  console.log('\n✅ Migration complete!\n')

  // 4. Print summary
  const cats = await pool.query("SELECT data FROM categories ORDER BY (data->>'order')::int ASC")
  console.log('Parent categories in DB:')
  cats.rows.forEach(r => console.log(`  [${r.data.order}] ${r.data.slug.padEnd(12)} | ${r.data.label}`))

  const subs = await pool.query("SELECT data->>'parentSlug' as p, COUNT(*) as n FROM subcategories GROUP BY 1 ORDER BY 1")
  console.log('\nSubcategories per parent:')
  subs.rows.forEach(r => console.log(`  ${r.p.padEnd(12)} → ${r.n} brands`))

} catch (e) {
  await client.query('ROLLBACK')
  console.error('❌ Migration failed:', e.message)
} finally {
  client.release()
  await pool.end()
}
