import express from 'express'
import cors from 'cors'
import multer from 'multer'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import pg from 'pg'
import crypto from 'crypto'
import { v2 as cloudinary } from 'cloudinary'
import helmet from 'helmet'
import rateLimit from 'express-rate-limit'
import { sendResendEmail } from './lib/resend.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/)
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eqIdx = trimmed.indexOf('=')
    if (eqIdx === -1) continue
    const key = trimmed.slice(0, eqIdx).trim()
    const value = trimmed.slice(eqIdx + 1).trim()
    if (!process.env[key]) process.env[key] = value
  }
}

loadEnvFile(path.join(__dirname, '.env'))

const PORT = Number(process.env.PORT || 3001)
const CORS_ORIGIN = process.env.CORS_ORIGIN || '*'
const ADMIN_API_KEY = process.env.ADMIN_API_KEY || ''
const DATABASE_URL = process.env.DATABASE_URL
const CLOUDINARY_URL = process.env.CLOUDINARY_URL
const CLOUDINARY_VIDEO_FOLDER = process.env.CLOUDINARY_VIDEO_FOLDER || 'qmg/videos'
let CLOUDINARY_CLOUD_NAME = process.env.CLOUDINARY_CLOUD_NAME
let CLOUDINARY_API_KEY = process.env.CLOUDINARY_API_KEY
let CLOUDINARY_API_SECRET = process.env.CLOUDINARY_API_SECRET
const CLOUDINARY_FOLDER = process.env.CLOUDINARY_FOLDER || 'qmg/products'
const UPLOAD_RATE_LIMIT_WINDOW_MS = Number(process.env.UPLOAD_RATE_LIMIT_WINDOW_MS || 60_000)
const UPLOAD_RATE_LIMIT_MAX = Number(process.env.UPLOAD_RATE_LIMIT_MAX || 10)
const API_RATE_LIMIT_WINDOW_MS = Number(process.env.API_RATE_LIMIT_WINDOW_MS || 60_000)
const API_RATE_LIMIT_MAX = Number(process.env.API_RATE_LIMIT_MAX || 120)

if ((!CLOUDINARY_CLOUD_NAME || !CLOUDINARY_API_KEY || !CLOUDINARY_API_SECRET) && CLOUDINARY_URL) {
  try {
    const parsed = new URL(CLOUDINARY_URL)
    CLOUDINARY_CLOUD_NAME = parsed.hostname
    CLOUDINARY_API_KEY = decodeURIComponent(parsed.username)
    CLOUDINARY_API_SECRET = decodeURIComponent(parsed.password)
  } catch {
    throw new Error('Invalid CLOUDINARY_URL format')
  }
}

if (!DATABASE_URL) throw new Error('Missing DATABASE_URL in server/.env')
if (!CLOUDINARY_CLOUD_NAME || !CLOUDINARY_API_KEY || !CLOUDINARY_API_SECRET) {
  throw new Error('Missing Cloudinary envs. Set CLOUDINARY_URL or CLOUDINARY_CLOUD_NAME/CLOUDINARY_API_KEY/CLOUDINARY_API_SECRET')
}

const { Pool } = pg
const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: process.env.DB_SSL === 'false' ? false : { rejectUnauthorized: false },
})

cloudinary.config({
  cloud_name: CLOUDINARY_CLOUD_NAME,
  api_key: CLOUDINARY_API_KEY,
  api_secret: CLOUDINARY_API_SECRET,
})

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS products (
      id INTEGER PRIMARY KEY,
      data JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS categories (
      slug TEXT PRIMARY KEY,
      data JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS subcategories (
      slug TEXT PRIMARY KEY,
      data JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY,
      data JSONB NOT NULL,
      email_status TEXT NOT NULL DEFAULT 'created',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `)
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'new'`)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      data JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS reels (
      id TEXT PRIMARY KEY,
      data JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS project_photos (
      id TEXT PRIMARY KEY,
      data JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `)
  await seedSiteContent()
}

// Seed projects / reels / project photos from the Facebook content that is
// currently hardcoded on the website, so the admin starts with the same
// content the site already shows. Runs only when a table is empty.
const SEED_PROJECTS = [
  { id: 'vinfast-minh-quan', title: 'Lắp máy lạnh Funiki 1.5HP tại xưởng sửa chữa VinFast Minh Quân', date: '12/09/2026', reelUrl: 'https://www.facebook.com/reel/28106749032349974', desc: 'Một công trình thực tế được Điện lạnh Quang Minh trực tiếp thi công và lắp đặt. Từ khâu lựa chọn máy đến hoàn thiện, đội ngũ kỹ thuật chú trọng lắp đặt đúng kỹ thuật, gọn gàng và phù hợp với không gian thực tế.', order: 1 },
  { id: 'may-lanh-am-tran', title: 'Giải pháp máy lạnh âm trần cho showroom, nhà hàng, khách sạn, văn phòng', date: '23/10/2026', reelUrl: 'https://www.facebook.com/reel/2495183597630707', desc: 'Luồng gió phân phối nhiều hướng, mang lại cảm giác dễ chịu. Thiết kế âm trần gọn gàng, tiết kiệm diện tích, giữ không gian kinh doanh thông thoáng và hiện đại.', order: 2 },
  { id: 'tcl-65-inch', title: 'Giao và lắp đặt TV TCL 65 inch tại nhà khách', date: '24/11/2026', reelUrl: 'https://www.facebook.com/reel/1848614049613393', desc: 'Đội ngũ kỹ thuật cẩn thận trong từng khâu: tư vấn kích thước màn hình phù hợp, vận chuyển an toàn, đến lắp đặt gọn gàng, thẩm mỹ tại nhà khách.', order: 3 },
  { id: 'thi-cong-lap-dat', title: 'Thi công lắp đặt máy lạnh: từ tư vấn đến hoàn thiện', date: '29/11/2026', reelUrl: 'https://www.facebook.com/reel/1722414412723141', desc: 'Từ tư vấn chọn máy đến thi công lắp đặt, đội ngũ kỹ thuật thực hiện cẩn thận, gọn gàng, giúp máy lạnh sớm đi vào hoạt động.', order: 4 },
]

const SEED_REELS = [
  { id: '2325349384888127', title: 'Midea 1.5HP cho phòng trọ, tặng vệ sinh máy 250K', views: '11K lượt xem', reelUrl: 'https://www.facebook.com/reel/2325349384888127', order: 1 },
  { id: '1386941446298322', title: 'Chốt đơn máy lạnh Midea 2.5HP cho khách', views: '5,8K lượt xem', reelUrl: 'https://www.facebook.com/reel/1386941446298322', order: 2 },
  { id: '1173648982272391', title: 'Tìm máy lạnh giá tốt: Funiki, Midea, Nagakawa, AUX', views: '419 lượt xem', reelUrl: 'https://www.facebook.com/reel/1173648982272391', order: 3 },
  { id: '1750330402873184', title: 'Kho máy lạnh Funiki tại cửa hàng', views: '397 lượt xem', reelUrl: 'https://www.facebook.com/reel/1750330402873184', order: 4 },
  { id: '1536158891573657', title: 'Máy lạnh âm trần LG & Toshiba mới về', views: '321 lượt xem', reelUrl: 'https://www.facebook.com/reel/1536158891573657', order: 5 },
  { id: '2476349786186368', title: 'Máy lạnh giá tốt cho nhà ở xã hội, phòng trọ', views: '308 lượt xem', reelUrl: 'https://www.facebook.com/reel/2476349786186368', order: 6 },
  { id: '1609006074017220', title: 'Nhận lắp, sửa, bảo trì & vệ sinh máy lạnh', views: '278 lượt xem', reelUrl: 'https://www.facebook.com/reel/1609006074017220', order: 7 },
  { id: '2862329284139717', title: 'Ai cần lắp máy lạnh? Liên hệ Quang Minh ngay', views: '238 lượt xem', reelUrl: 'https://www.facebook.com/reel/2862329284139717', order: 8 },
]

const SEED_PROJECT_PHOTOS = [
  { id: 'giao-hang-xe-may-1', src: '/projects/giao-hang-xe-may-1.jpg', caption: 'Giao máy tận nơi bằng xe máy', date: '28/11/2026', order: 1 },
  { id: 'bao-duong-may-lanh', src: '/projects/bao-duong-may-lanh.jpg', caption: 'Bảo dưỡng, vệ sinh máy lạnh định kỳ', date: '26/11/2026', order: 2 },
  { id: 'kho-hang-junger', src: '/projects/kho-hang-junger.jpg', caption: 'Hàng về kho: máy hút mùi Junger HRJ-701', date: '28/11/2026', order: 3 },
]

async function seedSiteContent() {
  const seeds = [
    ['projects', SEED_PROJECTS],
    ['reels', SEED_REELS],
    ['project_photos', SEED_PROJECT_PHOTOS],
  ]
  for (const [table, rows] of seeds) {
    const { rows: existing } = await pool.query(`SELECT COUNT(*)::int AS n FROM ${table}`)
    if (existing[0]?.n > 0) continue
    for (const row of rows) {
      await pool.query(
        `INSERT INTO ${table} (id, data, updated_at) VALUES ($1, $2::jsonb, NOW()) ON CONFLICT (id) DO NOTHING`,
        [row.id, JSON.stringify(row)],
      )
    }
    console.log(`Seeded ${table}: ${rows.length} rows`)
  }
}

const app = express()
app.set('trust proxy', 1)

app.use(helmet())
app.use(cors({
  origin: CORS_ORIGIN === '*' ? true : CORS_ORIGIN,
}))
app.use(express.json({ limit: '2mb' }))

const apiLimiter = rateLimit({
  windowMs: API_RATE_LIMIT_WINDOW_MS,
  max: API_RATE_LIMIT_MAX,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests, please try again later.' },
})

function requireAdminApiKey(req, res, next) {
  // Public endpoints (no admin key)
  if (req.originalUrl && (req.originalUrl.startsWith('/api/send-email') || req.originalUrl.startsWith('/api/checkout'))) return next()
  if (!ADMIN_API_KEY) return next()
  const incomingKey = req.headers['x-admin-api-key']
  if (incomingKey !== ADMIN_API_KEY) return res.status(401).json({ error: 'Unauthorized' })
  next()
}

function getVariantStock(v) {
  const n = Number(v?.stock)
  if (!Number.isFinite(n)) return null
  return Math.max(0, Math.floor(n))
}

function normalizeVariants(product) {
  if (!product || typeof product !== 'object') return product
  if (!Array.isArray(product.variants)) return product
  return {
    ...product,
    variants: product.variants
      .map((v) => {
        const id = String(v?.id || '').trim()
        const label = String(v?.label || '').trim()
        if (!id || !label) return null
        const priceNum = Number(v?.priceNum) || 0
        const stock = getVariantStock(v)
        return {
          ...v,
          id,
          label,
          priceNum,
          price: typeof v?.price === 'string' ? v.price : (priceNum > 0 ? `${Math.round(priceNum).toLocaleString('vi-VN')} ₫` : null),
          stock,
        }
      })
      .filter(Boolean),
  }
}

async function getProductBySlugForUpdate(client, slug) {
  const { rows } = await client.query(
    `SELECT id, data FROM products WHERE data->>'slug' = $1 FOR UPDATE`,
    [slug],
  )
  if (!rows.length) return null
  return { id: rows[0].id, data: rows[0].data }
}

function applyStockDecrement(productData, line) {
  const next = normalizeVariants(productData)
  const variants = Array.isArray(next?.variants) ? next.variants : []
  if (!line?.variantId) return { ok: true, product: next } // no variant chosen → don't manage stock
  const idx = variants.findIndex((v) => v?.id === line.variantId)
  if (idx === -1) return { ok: false, code: 'VARIANT_NOT_FOUND', message: 'Variant not found' }
  const stock = getVariantStock(variants[idx])
  if (stock === null) return { ok: true, product: next } // stock not managed
  const qty = Math.max(1, Math.floor(Number(line.qty) || 1))
  if (stock < qty) return { ok: false, code: 'OUT_OF_STOCK', message: 'Out of stock', stock }
  const updatedVariant = { ...variants[idx], stock: stock - qty }
  const updatedVariants = variants.slice()
  updatedVariants[idx] = updatedVariant
  return { ok: true, product: { ...next, variants: updatedVariants } }
}

function applyStockRestore(productData, line) {
  const next = normalizeVariants(productData)
  const variants = Array.isArray(next?.variants) ? next.variants : []
  if (!line?.variantId) return { ok: true, product: next }
  const idx = variants.findIndex((v) => v?.id === line.variantId)
  if (idx === -1) return { ok: true, product: next }
  const stock = getVariantStock(variants[idx])
  if (stock === null) return { ok: true, product: next }
  const qty = Math.max(1, Math.floor(Number(line.qty) || 1))
  const updatedVariant = { ...variants[idx], stock: stock + qty }
  const updatedVariants = variants.slice()
  updatedVariants[idx] = updatedVariant
  return { ok: true, product: { ...next, variants: updatedVariants } }
}

// ── Image upload ──────────────────────────────────────────────
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 }, // 5 MB
  fileFilter: (_, file, cb) => {
    if (file.mimetype.startsWith('image/')) cb(null, true)
    else cb(new Error('Chỉ chấp nhận file ảnh'))
  },
})

// ── Video upload ──────────────────────────────────────────────
const uploadVideo = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: Number(process.env.VIDEO_UPLOAD_MAX_MB || 25) * 1024 * 1024 }, // default 25MB
  fileFilter: (_, file, cb) => {
    if (file.mimetype.startsWith('video/')) cb(null, true)
    else cb(new Error('Chỉ chấp nhận file video'))
  },
})

function uploadToCloudinary(fileBuffer, originalName) {
  const ext = path.extname(originalName).replace('.', '') || 'jpg'
  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      {
        folder: CLOUDINARY_FOLDER,
        resource_type: 'image',
        format: ext,
      },
      (err, result) => {
        if (err) reject(err)
        else resolve(result)
      },
    )
    stream.end(fileBuffer)
  })
}

function uploadVideoToCloudinary(fileBuffer, originalName) {
  const ext = path.extname(originalName).replace('.', '') || 'mp4'
  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      {
        folder: CLOUDINARY_VIDEO_FOLDER,
        resource_type: 'video',
        format: ext,
      },
      (err, result) => {
        if (err) reject(err)
        else resolve(result)
      },
    )
    stream.end(fileBuffer)
  })
}

const uploadRateBucket = new Map()

function uploadRateLimit(req, res, next) {
  const now = Date.now()
  const ip = req.headers['x-forwarded-for']?.toString().split(',')[0].trim() || req.ip || 'unknown'
  const bucket = uploadRateBucket.get(ip) || []
  const windowStart = now - UPLOAD_RATE_LIMIT_WINDOW_MS
  const recent = bucket.filter((ts) => ts > windowStart)

  if (recent.length >= UPLOAD_RATE_LIMIT_MAX) {
    const retryAfterSec = Math.ceil((recent[0] + UPLOAD_RATE_LIMIT_WINDOW_MS - now) / 1000)
    res.setHeader('Retry-After', String(Math.max(retryAfterSec, 1)))
    return res.status(429).json({ error: 'Too many uploads, please try again later.' })
  }

  recent.push(now)
  uploadRateBucket.set(ip, recent)
  next()
}

// ── Routes ────────────────────────────────────────────────────

app.get('/api/health', async (_req, res, next) => {
  try {
    await pool.query('SELECT 1')
    res.json({
      ok: true,
      service: 'qmg-admin-api',
      db: 'up',
      timestamp: new Date().toISOString(),
    })
  } catch (err) {
    next(err)
  }
})

app.use('/api', apiLimiter)
app.use('/api', requireAdminApiKey)

// ── Public send email (Resend) ─────────────────────────────
// Used by frontend contact/checkout forms.
app.post('/api/send-email', async (req, res, next) => {
  try {
    const { subject, fields } = req.body || {}
    const result = await sendResendEmail({ subject, fields })
    res.json({ ok: true, id: result?.id || null })
  } catch (err) {
    next(err)
  }
})

// ── Public checkout: verify stock + decrement in DB + email ──
app.post('/api/checkout', async (req, res, next) => {
  const { form, items } = req.body || {}
  if (!Array.isArray(items) || items.length === 0) return res.status(400).json({ error: 'Expected items array' })

  const safeItems = items
    .map((i) => ({
      slug: String(i?.slug || '').trim(),
      variantId: String(i?.variantId || '').trim(),
      qty: Math.max(1, Math.floor(Number(i?.qty) || 1)),
    }))
    .filter((i) => i.slug)

  if (!safeItems.length) return res.status(400).json({ error: 'No valid items' })

  const orderId = crypto.randomUUID()
  const client = await pool.connect()
  try {
    await client.query('BEGIN')

    // Lock & update each product row (by slug)
    const updatedProducts = new Map()
    for (const line of safeItems) {
      const key = line.slug
      let row = updatedProducts.get(key)
      if (!row) {
        row = await getProductBySlugForUpdate(client, line.slug)
        if (!row) {
          await client.query('ROLLBACK')
          return res.status(400).json({ error: `Không tìm thấy sản phẩm: ${line.slug}` })
        }
      }

      const applied = applyStockDecrement(row.data, line)
      if (!applied.ok) {
        await client.query('ROLLBACK')
        return res.status(409).json({
          error: applied.code || 'OUT_OF_STOCK',
          message: 'Sản phẩm/biến thể không đủ tồn kho',
          slug: line.slug,
          variantId: line.variantId,
          stock: applied.stock ?? null,
        })
      }

      row = { ...row, data: applied.product }
      updatedProducts.set(key, row)
    }

    // Persist updated products
    for (const row of updatedProducts.values()) {
      await client.query(
        `UPDATE products SET data = $2::jsonb, updated_at = NOW() WHERE id = $1`,
        [row.id, JSON.stringify(row.data)],
      )
    }

    // Snapshot name / variant label / unit price at order time (from the loaded product rows)
    const snapshotItems = safeItems.map((line) => {
      const row = updatedProducts.get(line.slug)
      const product = row?.data || {}
      const variant = Array.isArray(product.variants) ? product.variants.find((v) => v?.id === line.variantId) : null
      return {
        ...line,
        name: product.name || line.slug,
        variantLabel: variant?.label || null,
        priceNum: Number(variant?.priceNum) || Number(product.priceNum) || 0,
      }
    })
    // Create order record
    const orderData = {
      id: orderId,
      form: form || {},
      items: snapshotItems,
    }
    await client.query(
      `INSERT INTO orders (id, data, email_status, created_at) VALUES ($1, $2::jsonb, 'created', NOW())`,
      [orderId, JSON.stringify(orderData)],
    )

    await client.query('COMMIT')

    // Send email after commit, then update status
    try {
      const subject = `Đơn hàng mới – ${String(form?.name || '').trim()} (${String(form?.phone || '').trim()})`
      await sendResendEmail({
        subject,
        fields: {
          ...(form || {}),
          order_id: orderId,
          order_items: safeItems.map((l) => `${l.slug}${l.variantId ? ` (${l.variantId})` : ''} x${l.qty}`).join('\n'),
        },
      })
      await pool.query(`UPDATE orders SET email_status = 'emailed' WHERE id = $1`, [orderId])
    } catch (err) {
      await pool.query(`UPDATE orders SET email_status = 'email_failed' WHERE id = $1`, [orderId])
      return res.status(502).json({ error: 'EMAIL_FAILED', message: 'Đã giữ tồn kho nhưng gửi email thất bại', orderId })
    }

    res.json({ ok: true, orderId })
  } catch (err) {
    try { await client.query('ROLLBACK') } catch {}
    next(err)
  } finally {
    client.release()
  }
})

const ORDER_STATUSES = ['new', 'confirmed', 'shipping', 'delivered', 'cancelled']

function orderRow(row) {
  return { id: row.id, data: row.data, status: row.status || 'new', email_status: row.email_status, created_at: row.created_at }
}

// GET orders (newest first; ?status= exact match, ?search= ILIKE on id / customer name / phone / email)
app.get('/api/orders', async (req, res, next) => {
  try {
    const status = String(req.query.status || '').trim()
    const search = String(req.query.search || '').trim()
    const limit = Math.min(Math.max(Number(req.query.limit) || 200, 1), 500)
    const params = []
    const conditions = []
    if (status) { params.push(status); conditions.push(`status = $${params.length}`) }
    if (search) {
      params.push(`%${search}%`)
      const p = `$${params.length}`
      conditions.push(`(id ILIKE ${p} OR data->'form'->>'name' ILIKE ${p} OR data->'form'->>'phone' ILIKE ${p} OR data->'form'->>'email' ILIKE ${p})`)
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
    params.push(limit)
    const { rows } = await pool.query(`SELECT id, data, status, email_status, created_at FROM orders ${where} ORDER BY created_at DESC LIMIT $${params.length}`, params)
    res.json(rows.map(orderRow))
  } catch (err) {
    next(err)
  }
})

// GET one order
app.get('/api/orders/:id', async (req, res, next) => {
  try {
    const { rows } = await pool.query(`SELECT id, data, status, email_status, created_at FROM orders WHERE id = $1`, [req.params.id])
    if (!rows.length) return res.status(404).json({ error: 'Order not found' })
    res.json(orderRow(rows[0]))
  } catch (err) {
    next(err)
  }
})

// PATCH order status; cancelling restores stock, moving out of cancelled does not re-decrement
app.patch('/api/orders/:id', async (req, res, next) => {
  const status = String(req.body?.status || '').trim()
  if (!ORDER_STATUSES.includes(status)) return res.status(400).json({ error: 'Invalid status' })
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const { rows } = await client.query(`SELECT id, data, status, email_status, created_at FROM orders WHERE id = $1 FOR UPDATE`, [req.params.id])
    if (!rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Order not found' }) }
    const current = rows[0]
    if (status === 'cancelled' && current.status !== 'cancelled') {
      const items = Array.isArray(current.data?.items) ? current.data.items : []
      const updatedProducts = new Map()
      for (const line of items) {
        const slug = String(line?.slug || '').trim()
        if (!slug) continue
        let row = updatedProducts.get(slug)
        if (!row) {
          row = await getProductBySlugForUpdate(client, slug)
          if (!row) continue
        }
        const restored = applyStockRestore(row.data, line)
        row = { ...row, data: restored.product }
        updatedProducts.set(slug, row)
      }
      for (const row of updatedProducts.values()) {
        await client.query(`UPDATE products SET data = $2::jsonb, updated_at = NOW() WHERE id = $1`, [row.id, JSON.stringify(row.data)])
      }
    }
    const updated = await client.query(`UPDATE orders SET status = $2 WHERE id = $1 RETURNING id, data, status, email_status, created_at`, [req.params.id, status])
    await client.query('COMMIT')
    res.json(orderRow(updated.rows[0]))
  } catch (err) {
    try { await client.query('ROLLBACK') } catch {}
    next(err)
  } finally {
    client.release()
  }
})

// GET products (optionally paginated/search by query params)
app.get('/api/products', async (req, res, next) => {
  try {
    const { rows } = await pool.query('SELECT data FROM products ORDER BY id ASC')
    const products = rows.map(r => r.data)

    const page = Number(req.query.page || 1)
    const pageSize = Number(req.query.pageSize || 20)
    const search = String(req.query.search || '').trim().toLowerCase()
    const category = String(req.query.category || '').trim()

    const hasQuery =
      Number.isFinite(page) && Number.isFinite(pageSize) &&
      (Boolean(search) || Boolean(category) || req.query.page !== undefined || req.query.pageSize !== undefined)

    if (!hasQuery) return res.json(products)

    let filtered = products
    if (category && category !== 'all') {
      filtered = filtered.filter((p) => p?.category === category)
    }
    if (search) {
      filtered = filtered.filter((p) => {
        const tags = Array.isArray(p?.tags) ? p.tags.join(' ') : (p?.tags || '')
        const bucket = [
          p?.name,
          p?.slug,
          p?.badge,
          p?.subcatLabel,
          p?.subcat,
          tags,
        ].filter(Boolean).join(' ').toLowerCase()
        return bucket.includes(search)
      })
    }

    const safePageSize = Math.min(Math.max(pageSize || 20, 1), 100)
    const total = filtered.length
    const totalPages = Math.max(1, Math.ceil(total / safePageSize))
    const safePage = Math.min(Math.max(page || 1, 1), totalPages)
    const start = (safePage - 1) * safePageSize
    const items = filtered.slice(start, start + safePageSize)

    res.json({
      items,
      total,
      page: safePage,
      pageSize: safePageSize,
      totalPages,
    })
  } catch (err) {
    next(err)
  }
})

// PUT overwrite all products (admin saves)
app.put('/api/products', async (req, res, next) => {
  if (!Array.isArray(req.body)) return res.status(400).json({ error: 'Expected array' })

  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await client.query('DELETE FROM products')

    let nextId = 1
    for (const item of req.body) {
      const productId = Number(item?.id) || nextId
      nextId = Math.max(nextId, productId + 1)
      const productData = { ...item, id: productId }
      await client.query(
        `INSERT INTO products (id, data, updated_at) VALUES ($1, $2::jsonb, NOW())`,
        [productId, JSON.stringify(productData)],
      )
    }

    await client.query('COMMIT')
    res.json({ ok: true, count: req.body.length })
  } catch (err) {
    await client.query('ROLLBACK')
    next(err)
  } finally {
    client.release()
  }
})

// POST upload image → Cloudinary
app.post('/api/upload', uploadRateLimit, upload.single('image'), async (req, res, next) => {
  if (!req.file) return res.status(400).json({ error: 'Không có file' })
  try {
    const result = await uploadToCloudinary(req.file.buffer, req.file.originalname)
    res.json({ url: result.secure_url, publicId: result.public_id })
  } catch (err) {
    next(err)
  }
})

// POST upload video → Cloudinary
app.post('/api/upload-video', uploadRateLimit, uploadVideo.single('video'), async (req, res, next) => {
  if (!req.file) return res.status(400).json({ error: 'Không có file' })
  try {
    const result = await uploadVideoToCloudinary(req.file.buffer, req.file.originalname)
    res.json({ url: result.secure_url, publicId: result.public_id })
  } catch (err) {
    next(err)
  }
})

// GET all categories
app.get('/api/categories', async (_req, res, next) => {
  try {
    const { rows } = await pool.query('SELECT data FROM categories ORDER BY (data->>\'order\')::int ASC, slug ASC')
    res.json(rows.map(r => r.data))
  } catch (err) {
    next(err)
  }
})

// PUT overwrite all categories
app.put('/api/categories', async (req, res, next) => {
  if (!Array.isArray(req.body)) return res.status(400).json({ error: 'Expected array' })

  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await client.query('DELETE FROM categories')

    for (const item of req.body) {
      const slug = String(item?.slug || '').trim()
      if (!slug) continue
      await client.query(
        `INSERT INTO categories (slug, data, updated_at) VALUES ($1, $2::jsonb, NOW())`,
        [slug, JSON.stringify(item)],
      )
    }

    await client.query('COMMIT')
    res.json({ ok: true, count: req.body.length })
  } catch (err) {
    await client.query('ROLLBACK')
    next(err)
  } finally {
    client.release()
  }
})

// GET all subcategories (optionally filter by parentSlug)
app.get('/api/subcategories', async (req, res, next) => {
  try {
    const parentSlug = String(req.query.parentSlug || '').trim()
    let query = `SELECT data FROM subcategories`
    const params = []
    if (parentSlug) {
      query += ` WHERE data->>'parentSlug' = $1`
      params.push(parentSlug)
    }
    query += ` ORDER BY (data->>'order')::int ASC, slug ASC`
    const { rows } = await pool.query(query, params)
    res.json(rows.map(r => r.data))
  } catch (err) {
    next(err)
  }
})

// PUT overwrite all subcategories
app.put('/api/subcategories', async (req, res, next) => {
  if (!Array.isArray(req.body)) return res.status(400).json({ error: 'Expected array' })

  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await client.query('DELETE FROM subcategories')

    for (const item of req.body) {
      const slug = String(item?.slug || '').trim()
      if (!slug) continue
      await client.query(
        `INSERT INTO subcategories (slug, data, updated_at) VALUES ($1, $2::jsonb, NOW())`,
        [slug, JSON.stringify(item)],
      )
    }

    await client.query('COMMIT')
    res.json({ ok: true, count: req.body.length })
  } catch (err) {
    await client.query('ROLLBACK')
    next(err)
  } finally {
    client.release()
  }
})

// POST single subcategory upsert
app.post('/api/subcategories', async (req, res, next) => {
  const slug = String(req.body?.slug || '').trim()
  if (!slug) return res.status(400).json({ error: 'slug required' })

  try {
    await pool.query(
      `INSERT INTO subcategories (slug, data, updated_at)
       VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT (slug) DO UPDATE SET data = $2::jsonb, updated_at = NOW()`,
      [slug, JSON.stringify(req.body)],
    )
    res.json({ ok: true, slug })
  } catch (err) {
    next(err)
  }
})

// PUT single subcategory upsert (used by admin edit form)
app.put('/api/subcategories/:slug', async (req, res, next) => {
  const slug = String(req.params.slug || '').trim()
  const newSlug = String(req.body?.slug || '').trim()
  if (!slug || !newSlug) return res.status(400).json({ error: 'slug required' })
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    if (newSlug !== slug) await client.query('DELETE FROM subcategories WHERE slug = $1', [slug])
    await client.query(
      `INSERT INTO subcategories (slug, data, updated_at)
       VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT (slug) DO UPDATE SET data = $2::jsonb, updated_at = NOW()`,
      [newSlug, JSON.stringify(req.body)],
    )
    await client.query('COMMIT')
    res.json(req.body)
  } catch (err) {
    await client.query('ROLLBACK')
    next(err)
  } finally {
    client.release()
  }
})

// DELETE single subcategory
app.delete('/api/subcategories/:slug', async (req, res, next) => {
  const slug = String(req.params.slug || '').trim()
  if (!slug) return res.status(400).json({ error: 'slug required' })
  try {
    await pool.query('DELETE FROM subcategories WHERE slug = $1', [slug])
    res.json({ ok: true, slug })
  } catch (err) {
    next(err)
  }
})

// ── Projects / Reels / Project photos (site content, admin-managed) ──
// GET returns the whole list as an array, ordered by the `order` field.
// PUT overwrites the whole list in one transaction (same pattern as products).
function siteContentRoutes(table) {
  return {
    list: async (_req, res, next) => {
      try {
        const { rows } = await pool.query(
          `SELECT data FROM ${table} ORDER BY (data->>'order')::int ASC NULLS LAST, id ASC`,
        )
        res.json(rows.map((r) => r.data))
      } catch (err) {
        next(err)
      }
    },
    replaceAll: async (req, res, next) => {
      if (!Array.isArray(req.body)) return res.status(400).json({ error: 'Expected array' })
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        await client.query(`DELETE FROM ${table}`)
        let n = 0
        for (const item of req.body) {
          const id = String(item?.id || '').trim() || `${table.slice(0, 4)}-${Date.now()}-${n}`
          n += 1
          const data = { ...item, id, order: Number(item?.order) || n }
          await client.query(
            `INSERT INTO ${table} (id, data, updated_at) VALUES ($1, $2::jsonb, NOW())`,
            [id, JSON.stringify(data)],
          )
        }
        await client.query('COMMIT')
        res.json({ ok: true, count: req.body.length })
      } catch (err) {
        await client.query('ROLLBACK')
        next(err)
      } finally {
        client.release()
      }
    },
  }
}

const projectsApi = siteContentRoutes('projects')
app.get('/api/projects', projectsApi.list)
app.put('/api/projects', projectsApi.replaceAll)

const reelsApi = siteContentRoutes('reels')
app.get('/api/reels', reelsApi.list)
app.put('/api/reels', reelsApi.replaceAll)

const projectPhotosApi = siteContentRoutes('project_photos')
app.get('/api/project-photos', projectPhotosApi.list)
app.put('/api/project-photos', projectPhotosApi.replaceAll)

// Error handler
app.use((err, _req, res, _next) => {
  console.error(err)
  res.status(500).json({ error: err.message || 'Server error' })
})

initDb()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`\n✅  QMG Admin API  →  http://localhost:${PORT}`)
      console.log(`   CORS origin     →  ${CORS_ORIGIN}`)
      console.log(`   API key guard   →  ${ADMIN_API_KEY ? 'enabled' : 'disabled'}`)
      console.log(`   Upload limit    →  ${UPLOAD_RATE_LIMIT_MAX}/${UPLOAD_RATE_LIMIT_WINDOW_MS}ms`)
      console.log(`   API limit       →  ${API_RATE_LIMIT_MAX}/${API_RATE_LIMIT_WINDOW_MS}ms`)
      console.log('   Storage         →  Postgres + Cloudinary\n')
    })
  })
  .catch((err) => {
    console.error('Failed to init DB:', err)
    process.exit(1)
  })
