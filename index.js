import express from 'express'
import cors from 'cors'
import multer from 'multer'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import crypto from 'crypto'
import { Firestore } from '@google-cloud/firestore'
import { v2 as cloudinary } from 'cloudinary'
import helmet from 'helmet'
import rateLimit from 'express-rate-limit'
import { sendResendEmail } from './lib/resend.js'
import { scanBlock, track404, SCAN_404_THRESHOLD, SCAN_404_WINDOW_MS, SCAN_BLOCK_MS } from './lib/scanBlock.js'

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
// Fail-closed default: if CORS_ORIGIN is ever unset, only the shop domain
// may call the API (security hardening, 12/2026 — never default to '*').
const CORS_ORIGIN = process.env.CORS_ORIGIN || 'https://dienmayqmg.com'
const ADMIN_API_KEY = process.env.ADMIN_API_KEY || ''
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

if (!CLOUDINARY_CLOUD_NAME || !CLOUDINARY_API_KEY || !CLOUDINARY_API_SECRET) {
  throw new Error('Missing Cloudinary envs. Set CLOUDINARY_URL or CLOUDINARY_CLOUD_NAME/CLOUDINARY_API_KEY/CLOUDINARY_API_SECRET')
}

// Firestore (Native mode) is the only datastore. Credentials come from
// Application Default Credentials on Cloud Run; a base64 service-account
// JSON key in FIRESTORE_KEY_JSON is accepted too (used by the Render
// fallback, which has no ADC).
const FIRESTORE_PROJECT_ID = process.env.FIRESTORE_PROJECT_ID || undefined
const FIRESTORE_DATABASE_ID = process.env.FIRESTORE_DATABASE_ID || '(default)'
const firestoreOptions = { databaseId: FIRESTORE_DATABASE_ID }
if (FIRESTORE_PROJECT_ID) firestoreOptions.projectId = FIRESTORE_PROJECT_ID
if (process.env.FIRESTORE_KEY_JSON) {
  const keyJson = JSON.parse(Buffer.from(process.env.FIRESTORE_KEY_JSON, 'base64').toString('utf8'))
  firestoreOptions.credentials = { client_email: keyJson.client_email, private_key: keyJson.private_key }
  if (keyJson.project_id && !firestoreOptions.projectId) firestoreOptions.projectId = keyJson.project_id
}
const db = new Firestore(firestoreOptions)
const coll = (name) => db.collection(name)
const nowIso = () => new Date().toISOString()
// Firestore rejects undefined values; a JSON round-trip drops them (and
// normalises NaN/Infinity to null) so admin payloads always store cleanly.
const clean = (value) => JSON.parse(JSON.stringify(value))
const byIdAsc = (a, b) => (Number(a?.id) || 0) - (Number(b?.id) || 0)
const byOrderThenSlug = (a, b) => {
  const oa = Number(a?.order), ob = Number(b?.order)
  const na = Number.isFinite(oa) ? oa : Infinity, nb = Number.isFinite(ob) ? ob : Infinity
  if (na !== nb) return na - nb
  return String(a?.slug ?? a?.id ?? '').localeCompare(String(b?.slug ?? b?.id ?? ''))
}

// Product slug auto-generation (12/2026): staff no longer have to type
// slugs by hand — a mistyped slug (spaces, slashes, uppercase, diacritics)
// used to be stored verbatim and break the product URL. The admin form
// auto-fills the slug from the name, and this server-side step is the
// authority: any slug that is missing or not already in canonical form is
// (re)generated from the product name, so no invalid slug can ever be
// stored. A slug that is already canonical is kept exactly as-is — even if
// it differs from the name-derived slug (staff sometimes shorten or
// customise it, e.g. '...-new2026', and changing it would break the live
// URL). Uniqueness is enforced by appending -2, -3, ... .
// Same rules as the frontend slugify in gif_qmg/src/components/AdminShared.jsx.
function slugifyProductName(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/đ/g, 'd').replace(/Đ/g, 'd')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
}
const VALID_PRODUCT_SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/
function isValidProductSlug(slug) {
  return VALID_PRODUCT_SLUG_RE.test(String(slug || ''))
}
// Claim a slug for one product id, appending -2, -3, ... on collision.
// `taken` maps slug -> product id.
function claimProductSlug(base, id, taken) {
  if (!taken.has(base) || taken.get(base) === id) {
    taken.set(base, id)
    return base
  }
  let n = 2
  while (taken.has(`${base}-${n}`) && taken.get(`${base}-${n}`) !== id) n++
  const final = `${base}-${n}`
  taken.set(final, id)
  return final
}

cloudinary.config({
  cloud_name: CLOUDINARY_CLOUD_NAME,
  api_key: CLOUDINARY_API_KEY,
  api_secret: CLOUDINARY_API_SECRET,
})

async function initDb() {
  // Firestore creates collections implicitly on first write; there is no
  // schema to create. Seed the admin-managed site content when empty.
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
  { id: 'giao-hang-xe-may-1', src: 'https://res.cloudinary.com/dflar7nvn/image/upload/v1796114303/qmg/products/buzduni98vahcccstwap.jpg', caption: 'Giao máy tận nơi bằng xe máy', date: '28/11/2026', order: 1 },
  { id: 'bao-duong-may-lanh', src: 'https://res.cloudinary.com/dflar7nvn/image/upload/v1796114326/qmg/products/iecbjnu6noaonqoz9t0u.jpg', caption: 'Bảo dưỡng, vệ sinh máy lạnh định kỳ', date: '26/11/2026', order: 2 },
  { id: 'kho-hang-junger', src: 'https://res.cloudinary.com/dflar7nvn/image/upload/v1796114342/qmg/products/cvhizccrqnwtfnognsxg.jpg', caption: 'Hàng về kho: máy hút mùi Junger HRJ-701', date: '28/11/2026', order: 3 },
]

const SEED_ARTICLES = [
  {
    "id": "5-luu-y-khi-chon-may-lanh-cho-van-phong-va-nha-xuong",
    "slug": "5-luu-y-khi-chon-may-lanh-cho-van-phong-va-nha-xuong",
    "title": "5 Lưu Ý Khi Chọn Máy Lạnh Cho Văn Phòng Và Nhà Xưởng",
    "category": "Máy Lạnh",
    "date": "20/07/2026",
    "excerpt": "Chọn máy lạnh đúng công suất và thương hiệu là yếu tố quyết định hiệu quả làm lạnh và tiết kiệm điện. QMG HVAC chia sẻ những tiêu chí quan trọng giúp bạn quyết định đúng.",
    "image": "https://images.unsplash.com/photo-1616486338812-3dadae4b4ace?fm=jpg&q=80&w=1200&auto=format&fit=crop",
    "order": 1,
    "body": "Chọn máy lạnh cho văn phòng hay nhà xưởng khác hẳn chọn máy cho phòng ngủ: không gian lớn hơn, nhiều người hơn, máy móc tỏa nhiệt nhiều hơn, và máy phải chạy liên tục nhiều giờ mỗi ngày. Chọn sai thì vừa tốn điện, vừa nhanh hỏng, vừa không đủ mát. Dưới đây là 5 lưu ý quan trọng nhất mà đội ngũ QMG HVAC rút ra từ thực tế thi công.\n\n## 1. Tính đúng công suất, đừng chọn theo cảm tính\nCông suất là yếu tố đầu tiên và quan trọng nhất. Phòng văn phòng 30m² có 10 người ngồi làm việc cùng máy tính, máy in sẽ cần công suất lớn hơn nhiều so với phòng ngủ cùng diện tích.\n- Công thức tham khảo: 600 BTU cho mỗi m² diện tích, cộng thêm 400–600 BTU cho mỗi người thường xuyên có mặt và thiết bị tỏa nhiệt lớn.\n- Với nhà xưởng có mái tôn, vách kính hướng tây hoặc trần cao trên 3,5m, nên cộng thêm 20–30% công suất.\n- Chọn thiếu công suất: máy chạy hết tải liên tục, không đủ lạnh, nhanh hỏng block. Chọn thừa quá nhiều: tốn tiền mua máy, máy chạy ngắt quãng, độ ẩm trong phòng cao gây khó chịu.\n\n## 2. Chọn đúng loại máy cho từng không gian\nKhông phải chỗ nào cũng hợp máy treo tường.\n- Văn phòng dưới 40m²: máy treo tường 1–2 HP là đủ, lắp nhanh, chi phí thấp.\n- Văn phòng lớn, showroom, nhà hàng: máy âm trần cassette thổi 4 hướng, gió đều, thẩm mỹ cao.\n- Nhà xưởng, kho, không gian mở lớn: máy tủ đứng công suất lớn hoặc hệ thống multi/VRF, làm lạnh được diện tích hàng trăm m².\n- Nếu cần làm lạnh nhiều phòng bằng một dàn nóng, hệ multi hoặc VRF sẽ gọn và tiết kiệm hơn nhiều máy rời.\n\n## 3. Ưu tiên máy Inverter và chỉ số CSPF cao\nMáy Inverter điều chỉnh tốc độ block theo nhu cầu thực tế thay vì bật/tắt liên tục như máy thường, nên tiết kiệm điện 30–50% khi chạy dài và giữ nhiệt độ ổn định hơn.\n- Xem chỉ số CSPF trên nhãn năng lượng: CSPF càng cao càng tiết kiệm. Máy 5 sao (CSPF từ 5.0 trở lên) là lựa chọn tốt cho nơi chạy 8–12 tiếng mỗi ngày.\n- Với văn phòng, tiền điện tiết kiệm được trong 2–3 năm thường đã đủ bù phần chênh lệch giá máy Inverter.\n\n## 4. Thương hiệu, bảo hành và linh kiện thay thế\nVăn phòng và nhà xưởng không thể để máy lạnh \"nằm\" chờ sửa nhiều ngày. Hãy chọn thương hiệu có trạm bảo hành gần, linh kiện sẵn, và chính sách bảo hành rõ ràng cho block.\n- Ưu tiên các hãng có đại lý chính hãng tại địa phương, tránh hàng trôi nổi không rõ nguồn gốc.\n- Hỏi rõ thời gian bảo hành block (thường 5–10 năm với hãng lớn) và điều kiện bảo hành khi lắp đặt cho công trình.\n- QMG HVAC là đại lý phân phối của nhiều thương hiệu như Panasonic, Daikin, Funiki, Midea, LG, Casper, Toshiba — máy chính hãng, bảo hành đầy đủ.\n\n## 5. Khảo sát vị trí lắp đặt trước khi chốt\nVị trí dàn lạnh, dàn nóng, đường ống đồng và đường thoát nước quyết định một nửa độ bền và hiệu quả của hệ thống.\n- Dàn lạnh nên đặt ở vị trí gió thổi đều khắp phòng, tránh thổi trực tiếp vào chỗ ngồi cố định.\n- Dàn nóng cần nơi thoáng, tránh nắng gắt trực tiếp và tránh đặt quá xa dàn lạnh (ống đồng càng dài càng hao gas, giảm hiệu suất).\n- Với nhà xưởng, cần tính trước tải điện: nhiều máy công suất lớn chạy cùng lúc có thể cần nâng cấp nguồn điện 3 pha.\n- Đội ngũ QMG HVAC khảo sát miễn phí trước khi báo giá, để phương án lắp đặt vừa đúng kỹ thuật vừa tối ưu chi phí. Liên hệ hotline 0938 777 888 để được tư vấn."
  },
  {
    "id": "tan-suat-ve-sinh-may-lanh-ly-tuong",
    "slug": "tan-suat-ve-sinh-may-lanh-ly-tuong",
    "title": "Tần Suất Vệ Sinh Máy Lạnh Lý Tưởng – Giữ Hiệu Suất, Tiết Kiệm Chi Phí",
    "category": "Bảo Trì",
    "date": "15/07/2026",
    "excerpt": "Máy lạnh cần vệ sinh định kỳ theo tần suất sử dụng và môi trường. QMG HVAC hướng dẫn chi tiết giúp thiết bị vận hành tốt hơn và tiết kiệm 15–30% điện năng.",
    "image": "https://images.unsplash.com/photo-1621905251189-08b45d6a269e?fm=jpg&q=80&w=1200&auto=format&fit=crop",
    "order": 2,
    "body": "Máy lạnh bẩn là nguyên nhân phổ biến nhất khiến máy kém lạnh, hao điện và nhanh hỏng — nhưng lại là nguyên nhân dễ phòng tránh nhất. Chỉ cần vệ sinh đúng tần suất, máy chạy êm, mát sâu và bền hơn nhiều năm. Vậy bao lâu vệ sinh một lần là hợp lý?\n\n## Tần suất vệ sinh theo từng trường hợp\nKhông có một con số chung cho mọi nhà. Tần suất phụ thuộc vào mức độ sử dụng và môi trường xung quanh.\n- Hộ gia đình dùng 6–8 tiếng/ngày: vệ sinh 6 tháng một lần.\n- Hộ gia đình dùng thường xuyên, nhà gần đường lớn hoặc khu vực nhiều bụi: 3–4 tháng một lần.\n- Văn phòng, cửa hàng, quán ăn: 3 tháng một lần.\n- Nhà xưởng, khu vực nhiều bụi công nghiệp: 1–2 tháng một lần.\n- Máy mới lắp trong 3 tháng đầu nên kiểm tra một lần để đảm bảo dàn nóng, dàn lạnh và đường thoát nước hoạt động tốt.\n\n## Dấu hiệu máy đang \"kêu cứu\" vì bẩn\nĐừng đợi đến lịch hẹn mới vệ sinh. Nếu máy có những dấu hiệu sau, hãy vệ sinh ngay:\n- Gió thổi ra yếu, phòng lâu mát dù đã chỉnh nhiệt độ thấp.\n- Máy chạy ồn hơn bình thường, có mùi hôi hoặc mùi ẩm mốc khi bật.\n- Dàn lạnh rỉ nước, đóng tuyết hoặc có bụi bám dày ở cửa gió.\n- Tiền điện tăng bất thường trong khi thói quen sử dụng không đổi.\n\n## Máy bẩn tốn điện như thế nào?\nBụi bám trên lưới lọc và dàn lạnh cản luồng gió, khiến máy phải chạy lâu hơn và tải cao hơn mới đạt nhiệt độ cài đặt. Thực tế cho thấy máy bẩn có thể tốn thêm 15–30% điện năng so với máy sạch, chưa kể block phải làm việc quá tải sẽ giảm tuổi thọ.\n- Vệ sinh định kỳ là khoản chi nhỏ nhưng giúp tiết kiệm tiền điện mỗi tháng và tránh những lần sửa chữa tốn kém về sau.\n- Lưới lọc là phần người dùng có thể tự vệ sinh: tháo ra, rửa bằng nước sạch, phơi khô rồi lắp lại, khoảng 2 tuần một lần.\n\n## Vệ sinh chuyên nghiệp gồm những gì?\nVệ sinh tại nhà chỉ làm sạch được lưới lọc. Vệ sinh chuyên nghiệp của QMG HVAC sẽ làm sạch toàn bộ hệ thống: xịt rửa dàn lạnh, dàn nóng, kiểm tra gas, vệ sinh máng nước và đường ống thoát, kiểm tra quạt và block.\n- Toàn bộ quy trình mất khoảng 45–60 phút cho một máy treo tường.\n- Sau vệ sinh, kỹ thuật viên sẽ chạy thử, đo nhiệt độ gió ra và báo tình trạng máy cho khách.\n- Hiện QMG HVAC đang có chương trình tặng vệ sinh máy lạnh trị giá 250.000đ/máy khi mua máy mới. Liên hệ hotline 0938 777 888 để đặt lịch."
  },
  {
    "id": "hvac-trung-tam-khac-gi-may-lanh-dan-dung",
    "slug": "hvac-trung-tam-khac-gi-may-lanh-dan-dung",
    "title": "HVAC Trung Tâm Khác Gì So Với Máy Lạnh Dân Dụng?",
    "category": "HVAC",
    "date": "10/07/2026",
    "excerpt": "Hệ thống điều hòa trung tâm phù hợp với khách sạn, tòa nhà văn phòng và thương mại. QMG HVAC phân tích rõ ưu điểm, chi phí và điều kiện nên chọn.",
    "image": "https://images.unsplash.com/photo-1504328345606-18bbc8c9d7d1?fm=jpg&q=80&w=1200&auto=format&fit=crop",
    "order": 3,
    "body": "Máy lạnh dân dụng (treo tường, tủ đứng) thì ai cũng quen. Nhưng với khách sạn, tòa nhà văn phòng, trung tâm thương mại, người ta lại dùng hệ thống HVAC trung tâm. Hai loại này khác nhau ở đâu, và khi nào nên chọn loại nào?\n\n## Hệ thống HVAC trung tâm là gì?\nHVAC là viết tắt của Heating, Ventilation and Air Conditioning — hệ thống điều hòa không khí trung tâm, dùng một hoặc vài tổ máy lớn (chiller, VRF/VRV) để cấp lạnh cho toàn bộ tòa nhà qua đường ống gió hoặc ống nước lạnh.\n- Mỗi phòng vẫn điều chỉnh được nhiệt độ riêng qua bộ điều khiển, nhưng \"trái tim\" của hệ thống chỉ có một.\n- Hệ thống còn tích hợp thông gió, cấp khí tươi và lọc không khí — điều mà máy lạnh dân dụng không làm được.\n\n## So sánh nhanh hai hệ thống\n- Quy mô: máy dân dụng phù hợp từng phòng dưới 60m²; HVAC trung tâm phù hợp tòa nhà, diện tích từ vài trăm đến hàng chục nghìn m².\n- Thẩm mỹ: HVAC trung tâm chỉ lộ miệng gió âm trần, không có dàn nóng treo lủng lẳng ngoài mặt tiền.\n- Tiện nghi: HVAC trung tâm cấp khí tươi liên tục, độ ẩm ổn định, không khí trong lành hơn trong không gian đông người.\n- Chi phí đầu tư: HVAC trung tâm cao hơn nhiều lúc ban đầu, nhưng hiệu quả theo quy mô lớn.\n- Bảo trì: HVAC trung tâm cần đội ngũ kỹ thuật chuyên nghiệp và lịch bảo trì định kỳ nghiêm ngặt; máy dân dụng thì đơn giản hơn.\n\n## Khi nào nên chọn HVAC trung tâm?\n- Khách sạn, resort, tòa nhà văn phòng, trung tâm thương mại, bệnh viện, trường học.\n- Công trình có yêu cầu cao về thẩm mỹ mặt đứng và chất lượng không khí.\n- Chủ đầu tư chấp nhận chi phí ban đầu cao để đổi lấy hiệu quả vận hành lâu dài và giá trị công trình.\n\n## Khi nào máy dân dụng là lựa chọn đúng?\n- Nhà ở, văn phòng nhỏ, cửa hàng, quán ăn dưới 200m².\n- Ngân sách hạn chế, cần lắp nhanh và thay thế từng máy độc lập khi hỏng.\n- Nhu cầu sử dụng không đồng đều giữa các phòng — máy dân dụng cho phép bật/tắt từng phòng riêng, không lãng phí.\n\n## Lời khuyên từ QMG HVAC\nKhông có hệ thống nào \"tốt nhất\" cho mọi công trình — chỉ có hệ thống phù hợp nhất với quy mô, ngân sách và nhu cầu sử dụng. Với công trình lớn, hãy để đơn vị thi công khảo sát và tính toán tải lạnh trước khi quyết định, vì chọn sai hệ thống sẽ tốn kém gấp nhiều lần khi sửa chữa về sau.\n- QMG HVAC thi công cả hai dòng: máy lạnh dân dụng cho nhà ở, văn phòng và hệ thống âm trần, VRF cho showroom, khách sạn, nhà xưởng. Liên hệ hotline 0938 777 888 để được khảo sát và tư vấn miễn phí."
  },
  {
    "id": "may-lanh-inverter-co-thuc-su-tiet-kiem-dien",
    "slug": "may-lanh-inverter-co-thuc-su-tiet-kiem-dien",
    "title": "Máy Lạnh Inverter Có Thực Sự Tiết Kiệm Điện?",
    "category": "Tiết Kiệm Điện",
    "date": "05/07/2026",
    "excerpt": "Máy Inverter tiết kiệm 30–50% điện khi dùng đúng cách, nhưng có những trường hợp nó không tiết kiệm hơn máy thường là bao. QMG HVAC giải thích rõ khi nào nên mua Inverter.",
    "image": "https://images.unsplash.com/photo-1600607687939-ce8a6c25118c?fm=jpg&q=80&w=1200&auto=format&fit=crop",
    "order": 4,
    "body": "Máy lạnh Inverter được quảng cáo là tiết kiệm điện 30–60%. Nhiều khách hàng của QMG HVAC vẫn thắc mắc: con số đó có thật không, và tại sao nhà mình dùng Inverter mà tiền điện vẫn cao? Câu trả lời là: Inverter tiết kiệm thật — nhưng chỉ khi dùng đúng cách.\n\n## Inverter hoạt động khác gì máy thường?\nMáy thường (non-Inverter) chỉ có hai trạng thái: chạy hết công suất hoặc tắt hẳn. Mỗi lần khởi động lại, block phải \"gồng\" lên rất tốn điện, nhiệt độ phòng cũng lên xuống thất thường.\n- Máy Inverter dùng biến tần để điều chỉnh tốc độ block theo nhu cầu: lúc mới bật chạy nhanh để làm lạnh, khi đủ lạnh thì chạy chậm rì rì để duy trì nhiệt độ.\n- Nhờ không phải bật/tắt liên tục, máy Inverter vừa êm hơn, vừa giữ nhiệt độ ổn định hơn, vừa tốn ít điện hơn — đặc biệt khi chạy dài.\n\n## Khi nào Inverter tiết kiệm rõ rệt?\n- Dùng liên tục 6–8 tiếng trở lên mỗi ngày: tiết kiệm 30–50% so với máy thường cùng công suất.\n- Phòng kín, ít thất thoát hơi lạnh: cửa đóng kín, ít người ra vào, tường không bị nắng chiếu trực tiếp.\n- Máy đúng công suất hoặc dư nhẹ: block không phải chạy hết tải liên tục.\n\n## Khi nào Inverter gần như không tiết kiệm?\n- Chỉ bật 1–2 tiếng rồi tắt: máy chưa kịp vào chế độ duy trì thì đã tắt, gần như không phát huy được ưu điểm biến tần.\n- Phòng hở, nhiều người ra vào, mái tôn nóng: máy phải chạy hết tải liên tục, lúc này Inverter cũng tốn điện như máy thường.\n- Chọn thiếu công suất: block chạy tối đa suốt ngày, vừa tốn điện vừa nhanh hỏng.\n\n## Cách dùng Inverter đúng để tiết kiệm điện thật\n- Đặt nhiệt độ 26–27°C, dùng thêm quạt để tăng cảm giác mát thay vì hạ xuống 20–22°C.\n- Hạn chế tắt/bật liên tục: ra ngoài dưới 30 phút thì cứ để máy chạy, tốn ít hơn khởi động lại.\n- Vệ sinh định kỳ 3–6 tháng một lần: dàn bẩn khiến máy chạy tải cao, \"ăn\" hết phần điện tiết kiệm được.\n- Xem chỉ số CSPF trên nhãn năng lượng: CSPF từ 5.0 trở lên (5 sao) là nhóm tiết kiệm nhất.\n\n## Có nên trả thêm tiền mua Inverter?\nNếu nhà bạn dùng máy lạnh mỗi ngày, dùng nhiều giờ và phòng tương đối kín — Inverter gần như luôn đáng tiền, phần chênh lệch thường thu hồi trong 2–3 năm tiền điện. Nếu chỉ dùng thỉnh thoảng vào mùa nóng, máy thường vẫn là lựa chọn hợp lý và tiết kiệm chi phí ban đầu.\n- Cần tư vấn chọn máy theo đúng nhu cầu và ngân sách? Liên hệ QMG HVAC qua hotline 0938 777 888."
  },
  {
    "id": "cach-tinh-cong-suat-may-lanh-theo-dien-tich-phong",
    "slug": "cach-tinh-cong-suat-may-lanh-theo-dien-tich-phong",
    "title": "Cách Tính Công Suất Máy Lạnh Theo Diện Tích Phòng",
    "category": "Hướng Dẫn",
    "date": "28/06/2026",
    "excerpt": "Chọn sai công suất là lỗi phổ biến nhất khi mua máy lạnh: thiếu thì không mát, thừa thì tốn tiền và ẩm. Hướng dẫn tính BTU/HP đúng cho từng loại phòng.",
    "image": "https://images.unsplash.com/photo-1615874959474-d609969a20ed?fm=jpg&q=80&w=1200&auto=format&fit=crop",
    "order": 5,
    "body": "Mua máy lạnh mà chọn sai công suất thì dù máy có tốt đến đâu cũng không mát đúng ý: thiếu công suất thì máy gồng hết sức vẫn nóng, thừa công suất thì tốn tiền mua máy, tốn điện, lại còn ẩm khó chịu. Cách tính thì không khó — chỉ cần diện tích phòng và vài điều chỉnh nhỏ.\n\n## Công thức cơ bản: 600 BTU cho mỗi m²\nĐây là công thức được dùng phổ biến nhất tại Việt Nam cho phòng ở thông thường (trần cao khoảng 3m, tường gạch, không quá nắng).\n- Diện tích (m²) × 600 = số BTU cần thiết.\n- 1 HP ≈ 9.000 BTU, 1.5 HP ≈ 12.000 BTU, 2 HP ≈ 18.000 BTU, 2.5 HP ≈ 24.000 BTU.\n- Ví dụ: phòng 15m² cần khoảng 9.000 BTU → máy 1 HP. Phòng 20m² cần 12.000 BTU → máy 1.5 HP. Phòng 30m² cần 18.000 BTU → máy 2 HP.\n\n## Bảng chọn nhanh theo diện tích\n- Dưới 15m² (phòng ngủ nhỏ): 1 HP — 9.000 BTU.\n- 15–20m² (phòng ngủ lớn, phòng làm việc): 1.5 HP — 12.000 BTU.\n- 20–30m² (phòng khách vừa): 2 HP — 18.000 BTU.\n- 30–40m² (phòng khách lớn, văn phòng nhỏ): 2.5 HP — 24.000 BTU.\n- Trên 40m²: nên dùng máy 2.5 HP trở lên, máy âm trần hoặc tủ đứng.\n\n## Cộng thêm khi phòng có yếu tố đặc biệt\nCông thức 600 BTU/m² là mức cơ bản. Hãy cộng thêm trong các trường hợp sau:\n- Phòng hướng tây, mái tôn, vách kính nhiều: cộng 10–20%.\n- Trần cao trên 3,5m: tính theo thể tích (m³ × 200 BTU) thay vì diện tích.\n- Phòng thường xuyên có trên 4 người: cộng 400–600 BTU cho mỗi người thêm.\n- Phòng có nhiều thiết bị tỏa nhiệt (máy tính, bếp, tủ lạnh lớn): cộng 10–15%.\n- Văn phòng, quán ăn, cửa hàng: nhu cầu làm lạnh cao hơn nhà ở, nên cộng 20–30% so với công thức cơ bản.\n\n## Chọn thừa hay thiếu, cái nào tệ hơn?\n- Thiếu công suất tệ hơn: máy chạy hết tải liên tục, không đủ lạnh, tiền điện tăng, block nhanh hỏng.\n- Thừa nhẹ (khoảng nửa cấp HP) thì chấp nhận được, đặc biệt nếu sau này có thêm người hoặc thiết bị trong phòng.\n- Thừa quá nhiều: máy chạy ngắt quãng, không hút ẩm đủ nên phòng lạnh mà vẫn ẩm ướt, khó chịu; tiền mua máy cũng cao hơn vô ích.\n- Nguyên tắc của QMG HVAC: tính đúng, cộng đủ yếu tố, và khi phân vân giữa hai mức thì chọn mức lớn hơn — nhưng không vượt quá một cấp HP.\n\n## Khi nào cần khảo sát thực tế?\nVới phòng có hình dạng đặc biệt, nhiều vách kính, mái tôn hoặc nhà xưởng, công thức trên chỉ mang tính tham khảo. Kỹ thuật viên cần đến tận nơi để đo đạc, tính tải lạnh chính xác và tư vấn loại máy phù hợp.\n- QMG HVAC khảo sát và tư vấn miễn phí trước khi báo giá. Liên hệ hotline 0938 777 888."
  },
  {
    "id": "dau-hieu-may-lanh-can-nap-gas-va-bao-duong",
    "slug": "dau-hieu-may-lanh-can-nap-gas-va-bao-duong",
    "title": "Dấu Hiệu Máy Lạnh Cần Nạp Gas Và Bảo Dưỡng",
    "category": "Bảo Trì",
    "date": "22/06/2026",
    "excerpt": "Máy kém lạnh chưa chắc đã hết gas — nhiều trường hợp chỉ cần vệ sinh là mát lại. Nhận biết đúng dấu hiệu để tránh nạp gas oan và tốn tiền.",
    "image": "https://images.unsplash.com/photo-1581092160562-40aa08e78837?fm=jpg&q=80&w=1200&auto=format&fit=crop",
    "order": 6,
    "body": "Máy lạnh đang chạy bình thường bỗng kém lạnh, nhiều người nghĩ ngay đến chuyện \"hết gas\" và gọi thợ nạp gas. Nhưng thực tế, máy kém lạnh có rất nhiều nguyên nhân — và nạp gas khi không cần thiết vừa tốn tiền, vừa có thể làm hỏng máy. Hãy nhận biết đúng dấu hiệu trước khi gọi thợ.\n\n## Dấu hiệu máy có thể thiếu gas\n- Gió thổi ra không lạnh hoặc chỉ hơi mát dù đã chỉnh nhiệt độ thấp và chạy lâu.\n- Dàn lạnh đóng tuyết, bám đá ở ống đồng hoặc đầu dàn lạnh.\n- Dàn nóng chạy nhưng quạt yếu, block ngắt liên tục hoặc chạy rất nóng.\n- Máy chạy lâu mà phòng không mát, tiền điện tăng cao bất thường.\n\n## Nhưng khoan đã — chưa chắc đã hết gas\nGas lạnh chạy trong hệ thống kín, bình thường không tự hao hụt. Nếu máy thiếu gas thì gần như chắc chắn hệ thống đang bị rò rỉ ở đâu đó. Và nhiều trường hợp máy kém lạnh không liên quan gì đến gas:\n- Lưới lọc và dàn lạnh bám bụi dày: gió không qua được, phòng lâu mát — vệ sinh là hết.\n- Dàn nóng bám bụi, đặt nơi bí gió: block quá nhiệt, tự ngắt để bảo vệ.\n- Hỏng tụ, hỏng quạt hoặc cảm biến nhiệt độ: máy chạy chập chờn, lúc lạnh lúc không.\n- Thiếu công suất so với phòng (đặc biệt khi mới cơi nới thêm diện tích): máy chạy hết sức vẫn không đủ lạnh.\n\n## Quy trình xử lý đúng khi máy kém lạnh\n- Bước 1: vệ sinh lưới lọc và kiểm tra dàn nóng có bị che chắn không. Nhiều máy mát lại ngay sau bước này.\n- Bước 2: gọi kỹ thuật viên kiểm tra áp suất gas bằng đồng hồ đo chuyên dụng — không đoán bằng cảm giác.\n- Bước 3: nếu thiếu gas, phải tìm và xử lý điểm rò rỉ trước (mối hàn, rắc co, ống đồng bị gập) rồi mới nạp gas bổ sung.\n- Bước 4: nạp đúng loại gas của máy (R32, R410A, R22) và đúng lượng theo thông số nhà sản xuất. Nạp thừa gas cũng hại như thiếu gas.\n- Tuyệt đối không tự ý nạp gas khi không có dụng cụ đo và không biết loại gas của máy.\n\n## Bảo dưỡng định kỳ giúp tránh hết gas\n- Vệ sinh 3–6 tháng một lần giúp phát hiện sớm các mối nối lỏng, ống đồng rò rỉ trước khi gas hao hụt nhiều.\n- Trong mỗi lần bảo dưỡng, kỹ thuật viên QMG HVAC đều kiểm tra áp suất gas, độ kín đường ống và tình trạng block.\n- Chi phí một lần bảo dưỡng thấp hơn nhiều so với chi phí nạp gas + sửa rò rỉ khi máy đã hỏng nặng.\n- Đặt lịch bảo dưỡng hoặc kiểm tra máy kém lạnh qua hotline 0938 777 888 — QMG HVAC phục vụ tận nơi."
  }
]

async function seedSiteContent() {
  const seeds = [
    ['projects', SEED_PROJECTS],
    ['reels', SEED_REELS],
    ['project_photos', SEED_PROJECT_PHOTOS],
    ['articles', SEED_ARTICLES],
  ]
  for (const [table, rows] of seeds) {
    const existing = await coll(table).limit(1).get()
    if (!existing.empty) continue
    const batch = db.batch()
    for (const row of rows) {
      batch.set(coll(table).doc(row.id), clean({ ...row, updatedAt: nowIso() }))
    }
    await batch.commit()
    console.log(`Seeded ${table}: ${rows.length} rows`)
  }
}

const app = express()
app.set('trust proxy', 1)

app.use(helmet())
app.use(cors({
  origin: CORS_ORIGIN === '*' ? true : CORS_ORIGIN,
  credentials: CORS_ORIGIN !== '*',
}))
app.use(express.json({ limit: '2mb' }))

const apiLimiter = rateLimit({
  windowMs: API_RATE_LIMIT_WINDOW_MS,
  max: API_RATE_LIMIT_MAX,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests, please try again later.' },
})

// ── Layer 1 bot protection: per-endpoint rate limits + read cache ──
// Public GETs are the Firestore-cost risk: one full catalog load reads
// ~63 docs and the free tier allows 50k reads/day. A 60s in-memory cache
// means a bot hammering a GET endpoint costs ~1 Firestore read per minute
// instead of one read per request. The cache is cleared on every write.
const readCache = new Map()
const READ_CACHE_TTL_MS = 60_000
const READ_CACHE_MAX_ENTRIES = 500

function cacheGet(req, res, next) {
  const key = req.originalUrl
  const hit = readCache.get(key)
  if (hit && hit.expiresAt > Date.now()) {
    res.set('X-Cache', 'HIT')
    return res.json(hit.body)
  }
  const origJson = res.json.bind(res)
  res.json = (body) => {
    if (res.statusCode === 200 && readCache.size < READ_CACHE_MAX_ENTRIES) {
      readCache.set(key, { body, expiresAt: Date.now() + READ_CACHE_TTL_MS })
    }
    res.set('X-Cache', 'MISS')
    return origJson(body)
  }
  next()
}

function bustCache() {
  readCache.clear()
}

// Stricter limits for the abuse-prone endpoints (on top of the general
// apiLimiter): reads 60/min/IP, checkout 5/min/IP, contact email 5/hour/IP.
// A normal page load makes ~7 GETs, so 60/min still allows several full
// loads per minute per IP.
const readLimiter = rateLimit({
  windowMs: 60_000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests, please try again later.' },
})

const checkoutLimiter = rateLimit({
  windowMs: 60_000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many orders, please try again later.' },
})

const emailLimiter = rateLimit({
  windowMs: 60 * 60_000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many messages, please try again later.' },
})

// ── Cloudflare Turnstile (bot check for public forms) ──
// TURNSTILE_SECRET_KEY must be set on Cloud Run for enforcement. Until it
// is set, verification is skipped (fail-open) so checkout/contact keep
// working; the server logs a warning at startup in that case.
const TURNSTILE_SECRET_KEY = process.env.TURNSTILE_SECRET_KEY || ''
if (!TURNSTILE_SECRET_KEY) {
  console.warn('[turnstile] TURNSTILE_SECRET_KEY is not set - form bot check is OFF')
}

async function verifyTurnstile(token, remoteIp) {
  if (!TURNSTILE_SECRET_KEY) return true
  if (!token || typeof token !== 'string') return false
  try {
    const params = new URLSearchParams({ secret: TURNSTILE_SECRET_KEY, response: token })
    if (remoteIp) params.set('remoteip', remoteIp)
    const resp = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      body: params,
    })
    const data = await resp.json()
    return data?.success === true
  } catch (err) {
    console.error('[turnstile] siteverify failed:', err.message)
    return false
  }
}

async function requireTurnstile(req, res, next) {
  const token = req.body?.turnstileToken || req.body?.['cf-turnstile-response'] || ''
  const remoteIp = req.headers['x-forwarded-for']?.toString().split(',')[0].trim() || req.ip || ''
  const ok = await verifyTurnstile(token, remoteIp)
  if (!ok) return res.status(403).json({ error: 'Bot check failed, please try again.' })
  next()
}

// ── Server-side admin auth (proposal 2) ──
// The admin password / API key used to be baked into the public JS bundle,
// so anyone could call the write endpoints. Now mutations (and order reads,
// which contain customer PII) require a session cookie issued by
// POST /api/admin/login. Catalog GETs are public (that data is on the site
// already). The cookie is SameSite=None; Secure; the API runs on
// api.dienmayqmg.com, a same-site subdomain of the site, so browsers send
// the cookie even with third-party cookies blocked. The frontend must send
// credentials: 'include' on admin requests.
// Sessions live in Firestore (collection 'sessions'), so they survive
// deploys and new revisions. A session doc id is the random sid; it holds
// createdAt/expiresAt in ms. Expired docs are deleted lazily on read; a
// Firestore TTL policy on `expiresAt` can be enabled for cleanup.
const ADMIN_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000
const ADMIN_SESSION_COOKIE = 'qmg_admin_session'
const sessionsColl = () => coll('sessions')
const ADMIN_SESSION_PASSWORD = process.env.ADMIN_PASSWORD || ADMIN_API_KEY || ''
if (!process.env.ADMIN_PASSWORD) {
  console.warn('[admin-auth] ADMIN_PASSWORD is not set - session password falls back to ADMIN_API_KEY')
}

function hashSecret(value) {
  return crypto.createHash('sha256').update(String(value || '')).digest()
}

function sessionIdFromReq(req) {
  const header = req.headers.cookie || ''
  for (const part of header.split(';')) {
    const [k, ...rest] = part.trim().split('=')
    if (k === ADMIN_SESSION_COOKIE) return decodeURIComponent(rest.join('='))
  }
  return ''
}

async function isValidSession(req) {
  const sid = sessionIdFromReq(req)
  if (!sid) return false
  try {
    const snap = await sessionsColl().doc(sid).get()
    if (!snap.exists) return false
    const createdAt = Number(snap.data()?.createdAt) || 0
    if (Date.now() - createdAt > ADMIN_SESSION_TTL_MS) {
      await sessionsColl().doc(sid).delete().catch(() => {})
      return false
    }
    return true
  } catch {
    return false
  }
}

// Public catalog GETs (data already on the public site). Order reads are
// NOT public: they contain customer names, emails, phones and addresses.
const PUBLIC_GETS = new Set([
  '/api/products',
  '/api/categories',
  '/api/subcategories',
  '/api/projects',
  '/api/reels',
  '/api/project-photos',
  '/api/articles',
  '/api/sale-banner',
  '/api/health',
])

async function requireAuthForWrites(req, res, next) {
  if (
    req.originalUrl.startsWith('/api/admin/login') ||
    req.originalUrl.startsWith('/api/admin/logout') ||
    req.originalUrl.startsWith('/api/admin/session') ||
    req.originalUrl.startsWith('/api/send-email') ||
    req.originalUrl.startsWith('/api/checkout')
  ) return next()
  if (req.method === 'GET') {
    const path = req.originalUrl.split('?')[0]
    if (PUBLIC_GETS.has(path)) return next()
    // Single-product GET (/api/products/:slug) is public too — same data
    // as an item of the public list. Single segment only, so deeper
    // /api/products/... paths stay auth-gated.
    if (/^\/api\/products\/[^/]+$/.test(path)) return next()
    // Single-subcategory GET (/api/subcategories/:key, int id or slug)
    // is public too — same data as an item of the public list.
    if (/^\/api\/subcategories\/[^/]+$/.test(path)) return next()
  }
  if (await isValidSession(req)) return next()
  return res.status(401).json({ error: 'Unauthorized' })
}

const loginLimiter = rateLimit({
  windowMs: 60_000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many login attempts, please try again later.' },
})

// ── Admin login lockout: 5 wrong passwords from one IP → 15-minute block ──
// (security hardening, 12/2026 — the 5/min rate limit alone still allows
// 300 guesses/hour/IP; the lockout caps it at 5 per 15 minutes. Per-IP, not
// per-account, so an attacker cannot lock the admin out by guessing wrong.
// In-memory: single instance (max-instances 1), so a redeploy clears it.)
const LOGIN_LOCKOUT_MAX_FAILS = 5
const LOGIN_LOCKOUT_MS = 15 * 60 * 1000
const loginFailures = new Map() // ip → { count, firstFailAt, lockedUntil }

function clientIp(req) {
  return req.headers['x-forwarded-for']?.toString().split(',')[0].trim() || req.ip || ''
}

function loginLockout(req, res, next) {
  const rec = loginFailures.get(clientIp(req))
  if (rec?.lockedUntil && Date.now() < rec.lockedUntil) {
    const mins = Math.ceil((rec.lockedUntil - Date.now()) / 60000)
    return res.status(429).json({ error: `Too many failed login attempts, please try again in ${mins} minute(s).` })
  }
  next()
}

function recordLoginFailure(ip) {
  const now = Date.now()
  const prev = loginFailures.get(ip)
  const count = (prev?.count || 0) + 1
  if (count >= LOGIN_LOCKOUT_MAX_FAILS) {
    loginFailures.set(ip, { count: 0, firstFailAt: now, lockedUntil: now + LOGIN_LOCKOUT_MS })
  } else {
    loginFailures.set(ip, { count, firstFailAt: prev?.firstFailAt || now, lockedUntil: 0 })
  }
  // Keep the map bounded: drop stale entries once it grows.
  if (loginFailures.size > 500) {
    for (const [key, rec] of loginFailures) {
      if ((!rec.lockedUntil || rec.lockedUntil < now) && now - rec.firstFailAt > 60 * 60 * 1000) loginFailures.delete(key)
    }
  }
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

// Inside a Firestore transaction: find a product by its slug. Returns
// { ref, data } or null.
async function getProductBySlug(tx, slug) {
  const snap = await tx.get(coll('products').where('slug', '==', slug).limit(1))
  if (snap.empty) return null
  const doc = snap.docs[0]
  return { ref: doc.ref, data: doc.data() }
}

function applyStockDecrement(productData, line) {
  const next = normalizeVariants(productData)
  const variants = Array.isArray(next?.variants) ? next.variants : []
  if (!line?.variantId) return { ok: true, product: next } // no variant chosen → don't manage stock
  const idx = variants.findIndex((v) => v?.id === line.variantId)
  if (idx === -1) return { ok: false, code: 'VARIANT_NOT_FOUND', message: 'Variant not found' }
  // TẠM TẮT TỒN KHO (12/2026): không kiểm tra và không trừ tồn kho nữa —
  // sản phẩm lên web luôn có hàng. Số tồn kho cũ trong Firestore được giữ
  // nguyên (không trừ), để sau này bật lại chỉ cần bỏ đoạn bypass này.
  return { ok: true, product: next }
}

function applyStockRestore(productData, line) {
  const next = normalizeVariants(productData)
  const variants = Array.isArray(next?.variants) ? next.variants : []
  if (!line?.variantId) return { ok: true, product: next }
  const idx = variants.findIndex((v) => v?.id === line.variantId)
  if (idx === -1) return { ok: true, product: next }
  // TẠM TẮT TỒN KHO (12/2026): checkout không trừ tồn kho nữa nên hủy đơn
  // cũng không hoàn tồn kho. Xem applyStockDecrement.
  return { ok: true, product: next }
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
    await coll('products').limit(1).get()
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

// ── Chặn IP quét: quá nhiều 404 trong thời gian ngắn → chặn tạm ──
// (12/2026 — đợt quét dò file nhạy cảm). Đặt sau /api/health để uptime
// check không bao giờ bị chặn; trước apiLimiter để IP đã chặn không tốn
// lượt rate limit. track404 đếm mọi 404 — cả route không tồn tại lẫn 404
// trả từ trong handler.
app.use(scanBlock)
app.use(track404)

app.use('/api', apiLimiter)
app.use('/api', requireAuthForWrites)

// ── Admin session login ──
app.post('/api/admin/login', loginLimiter, loginLockout, requireTurnstile, async (req, res) => {
  const password = String(req.body?.password || '')
  const ha = hashSecret(password)
  const hb = hashSecret(ADMIN_SESSION_PASSWORD)
  const ok = ADMIN_SESSION_PASSWORD !== '' && ha.length === hb.length && crypto.timingSafeEqual(ha, hb)
  if (!ok) {
    recordLoginFailure(clientIp(req))
    return res.status(401).json({ error: 'Invalid password' })
  }
  loginFailures.delete(clientIp(req))
  const sid = crypto.randomBytes(32).toString('hex')
  try {
    await sessionsColl().doc(sid).set({ createdAt: Date.now(), expiresAt: Date.now() + ADMIN_SESSION_TTL_MS })
  } catch (e) {
    console.error('[admin-auth] failed to store session', e?.message || e)
    return res.status(500).json({ error: 'Login failed - try again' })
  }
  res.cookie('qmg_admin_session', sid, {
    httpOnly: true,
    secure: true,
    sameSite: 'none',
    path: '/',
    maxAge: ADMIN_SESSION_TTL_MS,
  })
  res.json({ ok: true })
})

app.post('/api/admin/logout', async (req, res) => {
  const sid = sessionIdFromReq(req)
  if (sid) await sessionsColl().doc(sid).delete().catch(() => {})
  res.clearCookie('qmg_admin_session', { httpOnly: true, secure: true, sameSite: 'none', path: '/' })
  res.json({ ok: true })
})

app.get('/api/admin/session', async (req, res) => {
  res.json({ authenticated: await isValidSession(req) })
})

// ── Public send email (Resend) ─────────────────────────────
// Used by frontend contact/checkout forms.
app.post('/api/send-email', emailLimiter, requireTurnstile, async (req, res, next) => {
  try {
    const { subject, fields } = req.body || {}
    const result = await sendResendEmail({ subject, fields })
    res.json({ ok: true, id: result?.id || null })
  } catch (err) {
    next(err)
  }
})

// ── Public checkout: create the order + email ──
// (TẠM TẮT TỒN KHO 12/2026: checkout không kiểm tra/trừ tồn kho nữa.)
// Shipping policy (mirrors src/lib/shipping.js on the frontend):
// free delivery inside TP. Hồ Chí Minh; everywhere else the fee follows
// the carrier and is quoted when the order is confirmed.
function normProvince(value) {
  return String(value || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .trim()
}
const HCMC_ALIASES = new Set([
  'tp. ho chi minh', 'ho chi minh', 'thanh pho ho chi minh', 'tphcm', 'hcm',
  'sai gon', 'saigon', 'tp hcm', 'thanh pho hcm',
])
function isFreeShipProvince(province) {
  return HCMC_ALIASES.has(normProvince(province))
}

app.post('/api/checkout', checkoutLimiter, requireTurnstile, async (req, res, next) => {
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
  // Shipping is computed server-side from the delivery province so the
  // client cannot claim free shipping.
  const province = String(form?.province || '').trim()
  const freeShip = isFreeShipProvince(province)
  try {
    // Atomically create the order in a Firestore transaction. Business
    // errors carry a statusCode for the handler.
    await db.runTransaction(async (tx) => {
      const updatedProducts = new Map()
      for (const line of safeItems) {
        const key = line.slug
        let entry = updatedProducts.get(key)
        if (!entry) {
          entry = await getProductBySlug(tx, line.slug)
          if (!entry) {
            const err = new Error(`Không tìm thấy sản phẩm: ${line.slug}`)
            err.statusCode = 400
            throw err
          }
          // Soft delete (12/2026): a deactivated product must not be
          // orderable anymore (the shop hides it, but a stale cart or a
          // direct API call could still try).
          if (entry.data?.deactivated) {
            const err = new Error(`Sản phẩm này hiện không còn bán: ${line.slug}`)
            err.statusCode = 400
            throw err
          }
          entry = { ...entry, changed: false }
        }
        const origData = entry.data
        const applied = applyStockDecrement(entry.data, line)
        if (!applied.ok) {
          const err = new Error(applied.code || 'OUT_OF_STOCK')
          err.statusCode = 409
          err.stock = applied.stock ?? null
          err.slug = line.slug
          err.variantId = line.variantId
          throw err
        }
        if (!deepEqual(stripTracking(applied.product), stripTracking(origData))) entry.changed = true
        entry = { ...entry, data: applied.product }
        updatedProducts.set(key, entry)
      }

      // Write the product back ONLY when its content actually changed
      // (a real stock decrement). With stock off, the old code rewrote
      // every ordered product with a fresh updatedAt on each order, which
      // would now pollute the audit trail (an order is not an edit).
      for (const entry of updatedProducts.values()) {
        if (entry.changed) tx.set(entry.ref, clean({ ...entry.data, updatedAt: nowIso() }))
      }

      // Snapshot name / variant label / unit price at order time (from the loaded product rows)
      const snapshotItems = safeItems.map((line) => {
        const entry = updatedProducts.get(line.slug)
        const product = entry?.data || {}
        const variant = Array.isArray(product.variants) ? product.variants.find((v) => v?.id === line.variantId) : null
        return {
          ...line,
          name: product.name || line.slug,
          variantLabel: variant?.label || null,
          priceNum: Number(variant?.priceNum) || Number(product.priceNum) || 0,
        }
      })
      const orderData = {
        id: orderId,
        form: form || {},
        items: snapshotItems,
        shipping: {
          province,
          freeShip,
          fee: null,
          note: freeShip
            ? 'Miễn phí vận chuyển khu vực TP. Hồ Chí Minh'
            : 'Phí vận chuyển theo đơn vị giao hàng, nhân viên sẽ báo lại khi xác nhận đơn',
        },
      }
      tx.set(coll('orders').doc(orderId), clean({ ...orderData, status: 'new', email_status: 'created', created_at: nowIso() }))
    })

    // Send email after commit, then update status
    try {
      const subject = `Đơn hàng mới – ${String(form?.name || '').trim()} (${String(form?.phone || '').trim()})`
      await sendResendEmail({
        subject,
        fields: {
          ...(form || {}),
          shipping: freeShip ? 'Miễn phí (TP. Hồ Chí Minh)' : `Báo sau – phí theo đơn vị giao hàng (tỉnh/thành: ${province || '—'})`,
          order_id: orderId,
          order_items: safeItems.map((l) => `${l.slug}${l.variantId ? ` (${l.variantId})` : ''} x${l.qty}`).join('\n'),
        },
      })
      await coll('orders').doc(orderId).update({ email_status: 'emailed' })
    } catch (err) {
      await coll('orders').doc(orderId).update({ email_status: 'email_failed' })
      bustCache()
      return res.status(502).json({ error: 'EMAIL_FAILED', message: 'Đã tạo đơn nhưng gửi email thất bại', orderId })
    }

    bustCache()
    res.json({ ok: true, orderId })
  } catch (err) {
    if (err.statusCode) {
      return res.status(err.statusCode).json({
        error: err.statusCode === 409 ? (err.message || 'VARIANT_NOT_FOUND') : err.message,
        // TẠM TẮT TỒN KHO (12/2026): lỗi 409 giờ chỉ còn là VARIANT_NOT_FOUND
        // (loại sản phẩm đã bị xóa/đổi sau khi khách mở trang).
        message: err.statusCode === 409 ? 'Loại sản phẩm đã chọn không còn tồn tại, vui lòng chọn lại.' : err.message,
        slug: err.slug,
        variantId: err.variantId,
        stock: err.stock ?? null,
      })
    }
    next(err)
  }
})

const ORDER_STATUSES = ['new', 'confirmed', 'shipping', 'delivered', 'cancelled']

function orderFromDoc(doc) {
  const f = doc.data()
  return {
    id: doc.id,
    data: { id: doc.id, form: f.form || {}, items: Array.isArray(f.items) ? f.items : [] },
    shipping: f.shipping || null,
    status: f.status || 'new',
    email_status: f.email_status,
    created_at: f.created_at,
  }
}

// GET orders (newest first; ?status= exact match, ?search= ILIKE on id / customer name / phone / email)
app.get('/api/orders', readLimiter, cacheGet, async (req, res, next) => {
  try {
    const status = String(req.query.status || '').trim()
    const search = String(req.query.search || '').trim().toLowerCase()
    const limit = Math.min(Math.max(Number(req.query.limit) || 200, 1), 500)
    const snap = await coll('orders').get()
    let orders = snap.docs.map(orderFromDoc)
    if (status) orders = orders.filter((o) => o.status === status)
    if (search) {
      orders = orders.filter((o) => {
        const hay = [o.id, o.data?.form?.name, o.data?.form?.phone, o.data?.form?.email]
          .filter(Boolean).join(' ').toLowerCase()
        return hay.includes(search)
      })
    }
    orders.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')))
    res.json(orders.slice(0, limit))
  } catch (err) {
    next(err)
  }
})

// GET one order
app.get('/api/orders/:id', readLimiter, cacheGet, async (req, res, next) => {
  try {
    const doc = await coll('orders').doc(req.params.id).get()
    if (!doc.exists) return res.status(404).json({ error: 'Order not found' })
    res.json(orderFromDoc(doc))
  } catch (err) {
    next(err)
  }
})

// PATCH order status (TẠM TẮT TỒN KHO 12/2026: hủy đơn không hoàn tồn kho nữa)
app.patch('/api/orders/:id', async (req, res, next) => {
  const status = String(req.body?.status || '').trim()
  if (!ORDER_STATUSES.includes(status)) return res.status(400).json({ error: 'Invalid status' })
  try {
    const updated = await db.runTransaction(async (tx) => {
      const ref = coll('orders').doc(req.params.id)
      const snap = await tx.get(ref)
      if (!snap.exists) {
        const err = new Error('Order not found')
        err.statusCode = 404
        throw err
      }
      const current = orderFromDoc(snap)
      if (status === 'cancelled' && current.status !== 'cancelled') {
        const items = Array.isArray(current.data?.items) ? current.data.items : []
        const updatedProducts = new Map()
        for (const line of items) {
          const slug = String(line?.slug || '').trim()
          if (!slug) continue
          let entry = updatedProducts.get(slug)
          if (!entry) {
            entry = await getProductBySlug(tx, slug)
            if (!entry) continue
          }
          const restored = applyStockRestore(entry.data, line)
          entry = { ...entry, data: restored.product }
          updatedProducts.set(slug, entry)
        }
        for (const entry of updatedProducts.values()) {
          tx.set(entry.ref, clean({ ...entry.data, updatedAt: nowIso() }))
        }
      }
      tx.update(ref, { status })
      return { ...current, status }
    })
    bustCache()
    res.json(updated)
  } catch (err) {
    if (err.statusCode === 404) return res.status(404).json({ error: 'Order not found' })
    next(err)
  }
})

// ── Audit tracking for ALL admin-managed collections (12/2026) ──
// One admin account is shared by several machines, so every item records
// WHICH machine (IP) created/edited it and WHEN — that is also what powers
// the "Mới nhất" sorts. Rules (same for products, categories,
// subcategories, projects, reels, project photos, articles, sale banner):
// - Server is authoritative: client-supplied tracking fields are ignored.
// - createdAt/createdByIp are set once, on first sight of a new key, and
//   never changed afterwards. Items created BEFORE tracking shipped have no
//   creation record (there is no reliable source: the bulk PUTs used to
//   delete and re-create every doc, so Firestore createTime is just the
//   last save) — they keep createdAt null ("unknown") and sort as oldest,
//   with id/key order as the tie-break.
// - updatedAt/updatedByIp change only when an item's CONTENT actually
//   changed (deep diff vs the stored doc). A bulk PUT rewrites every item
//   on each single-item save, so without the diff every item would look
//   "just edited by this IP".
// - IPs are admin-only: public GETs strip them (see stripAuditIps);
//   the full record is served only by /api/admin/audit/:collection, which
//   requires a session and is never cached (a cached audit response could
//   leak to an anonymous request for the same URL).
// - SOFT DELETE (12/2026): nothing is ever hard-deleted anymore. Bulk
//   PUTs are upserts (items missing from the payload are kept, not
//   deleted); "deleting" an item sets deactivated=true, and the public
//   GETs hide deactivated items while the admin list keeps showing them
//   (dimmed, with a restore button).
function stripAuditIps(p) {
  if (!p || typeof p !== 'object') return p
  const { createdByIp: _c, updatedByIp: _u, ...rest } = p
  return rest
}

// Public view of a collection: deactivated items hidden from the
// storefront, admin IPs stripped (createdAt/updatedAt stay public — the
// storefront "Mới nhất" sort needs createdAt).
function publicDocs(docs) {
  return docs.filter((d) => !d?.deactivated).map((d) => stripAuditIps(d))
}

function stripTracking(p) {
  if (!p || typeof p !== 'object') return p
  const { createdAt: _a, createdByIp: _b, updatedAt: _c, updatedByIp: _d, ...rest } = p
  return rest
}

function deepEqual(a, b) {
  if (a === b) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false
    return a.every((v, i) => deepEqual(v, b[i]))
  }
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  return keysA.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k]))
}

// Stamp audit fields onto a list of items (server-side, upsert semantics).
// prevByKey maps each item's key to its stored doc; keyFn extracts the key.
// New key → all four fields stamped now + client IP; existing key →
// creation kept, edit stamped only on real content change (see note above).
function stampItems(items, prevByKey, keyFn, ip, now) {
  return items.map((item) => {
    const key = keyFn(item)
    const prev = key != null ? prevByKey.get(key) : undefined
    let createdAt = null
    let createdByIp = null
    let updatedAt = now
    let updatedByIp = ip
    if (prev) {
      createdAt = prev.createdAt || null
      createdByIp = prev.createdByIp || null
      if (deepEqual(stripTracking(item), stripTracking(prev))) {
        updatedAt = prev.updatedAt || now
        updatedByIp = prev.updatedByIp || null
      }
    } else {
      createdAt = now
      createdByIp = ip
    }
    return { ...item, createdAt, createdByIp, updatedAt, updatedByIp }
  })
}

// ── Product list query helpers (server-side filtering/pagination, 12/2026)
// These mirror the frontend filtering semantics in
// gif_qmg/src/lib/search.js and src/lib/categoryFilters.js EXACTLY, so the
// paginated API returns the same products the client-side filter would.
// Keep them in sync with the frontend if either side changes.

// Diacritic-insensitive normalisation (same as frontend normalizeVi).
function normalizeVi(value) {
  return String(value ?? '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/\s+/g, ' ')
    .trim()
}

// Cheapest variant price (same as frontend minPriceNum).
function prodMinPrice(product) {
  const variants = Array.isArray(product?.variants) ? product.variants : []
  const nums = variants.map((v) => Number(v?.priceNum) || 0).filter((n) => n > 0)
  if (nums.length) return Math.min(...nums)
  return Number(product?.priceNum) || 0
}

function prodDiscountPercent(priceNum, originalPriceNum) {
  const sale = Number(priceNum) || 0
  const orig = Number(originalPriceNum) || 0
  if (sale <= 0 || orig <= sale) return 0
  return Math.floor((1 - sale / orig) * 100)
}

// Same sale resolution as the frontend saleInfo: the cheapest on-sale
// variant wins, otherwise the product-level sale fields.
function prodSaleInfo(product) {
  const variants = Array.isArray(product?.variants) ? product.variants : []
  const saleVariant = variants
    .filter((v) => Number(v?.originalPriceNum) > Number(v?.priceNum) && Number(v?.priceNum) > 0)
    .sort((a, b) => Number(a?.priceNum) - Number(b?.priceNum))[0] || null
  const priceNum = saleVariant ? Number(saleVariant.priceNum) : prodMinPrice(product)
  const originalPriceNum = saleVariant
    ? Number(saleVariant.originalPriceNum)
    : (Number(product?.originalPriceNum) || 0)
  return { priceNum, originalPriceNum, discount: prodDiscountPercent(priceNum, originalPriceNum) }
}

// Capacity (HP) is derived from variant labels like "1HP", "1.5HP" (same
// regex as the frontend hpOptions/matchesHp).
const HP_LABEL_RE = /^(\d+(?:\.\d+)?)\s*HP/i
function prodMatchesHp(product, hpId) {
  return (product?.variants || []).some((v) => {
    const m = String(v?.label || '').match(HP_LABEL_RE)
    return m && String(parseFloat(m[1])) === hpId
  })
}
function prodHpOptions(products) {
  const map = new Map()
  for (const p of products || []) {
    for (const v of p?.variants || []) {
      const m = String(v?.label || '').match(HP_LABEL_RE)
      if (!m) continue
      const num = parseFloat(m[1])
      const id = String(num)
      if (!map.has(id)) map.set(id, { id, label: `${id} HP`, num })
    }
  }
  return [...map.values()].sort((a, b) => a.num - b.num)
}

// Room-area buckets (same boundaries/parsing as the frontend
// bucketOfArea): free-text roomArea is parsed to a representative number —
// midpoint of a range, half of a "Dưới X" ceiling, the number itself for a
// single value — then bucketed.
const AREA_BUCKETS = [
  { id: 'under15', label: 'Dưới 15m²' },
  { id: '15to20', label: '15–20m²' },
  { id: '20to30', label: '20–30m²' },
  { id: 'over30', label: 'Trên 30m²' },
]
function prodBucketOfArea(raw) {
  const s = String(raw || '').toLowerCase().replace(/[–—]/g, '-').replace(/m²|m2/g, 'm')
  const nums = (s.match(/\d+(?:[.,]\d+)?/g) || []).map((n) => parseFloat(n.replace(',', '.')))
  if (!nums.length) return null
  let rep
  if (/dưới|duoi|</.test(s)) rep = nums[0] / 2
  else if (nums.length >= 2) rep = (nums[0] + nums[1]) / 2
  else rep = nums[0]
  if (rep < 15) return 'under15'
  if (rep <= 20) return '15to20'
  if (rep <= 30) return '20to30'
  return 'over30'
}
function prodMatchesArea(product, areaId) {
  return (product?.variants || []).some(
    (v) => prodBucketOfArea(v?.structuredSpecs?.roomArea) === areaId,
  )
}
function prodAreaOptions(products) {
  const seen = new Set()
  for (const p of products || []) {
    for (const v of p?.variants || []) {
      const b = prodBucketOfArea(v?.structuredSpecs?.roomArea)
      if (b) seen.add(b)
    }
  }
  return AREA_BUCKETS.filter((b) => seen.has(b.id)).map((b) => ({ id: b.id, label: b.label }))
}

// Same Inverter detection as the frontend hasInverter: the name says so.
function prodHasInverter(product) {
  return /inverter/i.test(product?.name || '')
}

function prodBandOf(price) {
  if (price < 10000000) return 'under10'
  if (price <= 15000000) return '10to15'
  return 'over15'
}

// Search haystack (same as frontend productHaystack): name/slug/badge/
// subcatLabel/subcat/tags + brand label + parent category label, all
// diacritic-normalised. Pure-number tokens also match price digits.
function prodHaystack(product, subByKey, catBySlug) {
  const brand = subByKey.get(product?.category) || null
  const parent = catBySlug.get(brand?.parentSlug || product?.category) || null
  return normalizeVi(
    [
      product?.name,
      product?.slug,
      product?.badge,
      product?.subcatLabel,
      product?.subcat,
      Array.isArray(product?.tags) ? product.tags.join(' ') : product?.tags,
      brand?.label,
      parent?.label,
    ].filter(Boolean).join(' '),
  )
}
function prodPriceDigits(product) {
  const nums = [Number(product?.priceNum) || 0]
  ;(Array.isArray(product?.variants) ? product.variants : []).forEach((v) => {
    nums.push(Number(v?.priceNum) || 0)
  })
  return nums.filter((n) => n > 0).map(String).join(' ')
}
function prodMatchesQuery(product, subByKey, catBySlug, q) {
  const query = normalizeVi(q)
  if (!query) return true
  const tokens = query.split(' ').filter(Boolean)
  const hay = prodHaystack(product, subByKey, catBySlug)
  const digits = prodPriceDigits(product)
  return tokens.every((t) => {
    if (hay.includes(t)) return true
    if (/^\d+$/.test(t)) return digits.includes(t)
    return false
  })
}

// "Mới nhất" timestamp (same as frontend tsOf): missing createdAt counts
// as epoch 0 (oldest), id order breaks ties.
function prodTsOf(p) {
  const t = Date.parse(p?.createdAt || '')
  return Number.isFinite(t) ? t : 0
}

// Same sort ids as the frontend SORTS (categoryFilters.applySort).
function prodApplySort(list, sort) {
  if (sort === 'newest') return [...list].sort((a, b) => prodTsOf(b) - prodTsOf(a) || (Number(b.id) || 0) - (Number(a.id) || 0))
  if (sort === 'bestseller') return [...list].sort((a, b) => (Number(b.soldCount) || 0) - (Number(a.soldCount) || 0))
  if (sort === 'priceAsc') return [...list].sort((a, b) => prodMinPrice(a) - prodMinPrice(b))
  if (sort === 'priceDesc') return [...list].sort((a, b) => prodMinPrice(b) - prodMinPrice(a))
  if (sort === 'discount') return [...list].sort((a, b) => prodSaleInfo(b).discount - prodSaleInfo(a).discount)
  return list
}

// ── Subcategory int-id resolution (12/2026 migration) ──
// Subcategory document IDs are now integers (stored as string doc IDs,
// exactly like product ids: doc "2" holds { id: 2, slug:
// 'mitsubishi-electric', ... }). The slug is only the URL key. A
// product's `category` is the subcategory int id (number). During the
// transition a product's `category` may still be the old slug string,
// and a subcategory may not have an `id` field yet — so every lookup
// below accepts BOTH forms. Subcategory slugs are never purely numeric,
// so a purely numeric value is unambiguously an id and any other string
// is a slug; canonical comparison uses String(value).

// Int id of a subcategory (number), or null when it has none yet
// (pre-migration doc whose doc ID is the slug).
function subIntId(sub) {
  const n = Number(sub?.id)
  return Number.isFinite(n) && n > 0 ? n : null
}

// Build a lookup map for subcategories, keyed by every form a category
// value can take: the slug string, the int id as a number, and the int
// id as a string. So map.get(product.category) resolves a product
// whether its category is the old slug or the new int id.
function buildSubKeyMap(subcategories) {
  const map = new Map()
  for (const s of subcategories || []) {
    if (!s) continue
    if (s.slug) map.set(String(s.slug), s)
    const id = subIntId(s)
    if (id != null) {
      map.set(id, s)
      map.set(String(id), s)
    }
  }
  return map
}

// Resolve a category param (brand slug, int id as string/number, or a
// parent category slug) to the set of product.category values that match
// it, as canonical strings. A brand resolves to both its int id and its
// slug (so products stored either way match); a parent resolves to the
// union of its children's values; an unknown value resolves to itself
// (so an orphan product category still filters by its literal value,
// preserving current behaviour).
function resolveCategoryValues(category, subcategories) {
  const subs = subcategories || []
  const key = String(category ?? '').trim()
  if (!key) return new Set()
  const out = new Set()
  const addSub = (s) => {
    const id = subIntId(s)
    if (id != null) out.add(String(id))
    if (s.slug) out.add(String(s.slug))
  }
  // Direct brand match (by slug or by int id).
  const direct = subs.find(
    (s) => String(s?.slug) === key || (subIntId(s) != null && String(subIntId(s)) === key),
  )
  if (direct) {
    addSub(direct)
    return out
  }
  // Parent category: all child brands.
  const children = subs.filter((s) => s.parentSlug === key)
  if (children.length) {
    for (const s of children) addSub(s)
    return out
  }
  // Unknown value (e.g. an orphan product category): match literally.
  out.add(key)
  return out
}

// Canonical int id for a product's category value, or null when it does
// not resolve to a subcategory with an int id. Used on save to normalise
// a slug category to its int id; unresolvable values are left unchanged
// by the caller (never guessed).
function categoryIdOf(value, subcategories) {
  const key = String(value ?? '').trim()
  if (!key) return null
  const subs = subcategories || []
  const found = subs.find(
    (s) => String(s?.slug) === key || (subIntId(s) != null && String(subIntId(s)) === key),
  )
  if (!found) return null
  return subIntId(found)
}

// Find a subcategory document by int id (number/string), by slug, or by
// Firestore doc ID. Returns { ref, data, docId } or null. Used by the
// single-subcategory endpoints so they accept both the new int id and
// the old slug during/after the migration.
async function findSubDoc(key) {
  const k = String(key ?? '').trim()
  if (!k) return null
  const snap = await coll('subcategories').get()
  for (const d of snap.docs) {
    const data = d.data()
    if (
      String(d.id) === k ||
      String(data?.slug) === k ||
      (subIntId(data) != null && String(subIntId(data)) === k)
    ) {
      return { ref: d.ref, data, docId: d.id }
    }
  }
  return null
}

// Filter facet options for a listing, computed from the base set (category
// scope / search matches) before the other filters — same as the frontend,
// which derives its filter options from the unfiltered category list or
// search results. priceByHp feeds the AC buying guide's price table.
function prodFacets(baseList, subByKey) {
  const hp = prodHpOptions(baseList)
  const area = prodAreaOptions(baseList)
  const hasInverter = baseList.some((p) => prodHasInverter(p))
  const brandMap = new Map()
  for (const p of baseList) {
    const b = subByKey.get(p?.category)
    if (!b) continue
    // Key by the int id when present, else by slug — so the same brand
    // is never listed twice (old slug category + new int category).
    const key = subIntId(b) != null ? String(subIntId(b)) : String(b.slug)
    if (!brandMap.has(key)) {
      brandMap.set(key, {
        id: subIntId(b),
        slug: b.slug,
        label: b.label || b.slug,
      })
    }
  }
  const priceByHp = hp.map((h) => {
    const prices = baseList
      .filter((p) => prodMatchesHp(p, h.id))
      .map((p) => prodMinPrice(p))
      .filter((n) => n > 0)
    if (!prices.length) return null
    return { id: h.id, label: h.label, min: Math.min(...prices), max: Math.max(...prices) }
  }).filter(Boolean)
  return { hp, area, hasInverter, brands: [...brandMap.values()], priceByHp }
}

// Manual price range: only positive integers count (same as the frontend
// parsePriceParam); anything else is treated as unset.
function parsePriceParam(v) {
  if (v == null || !/^\d+$/.test(String(v))) return null
  const n = Number(v)
  return n > 0 ? n : null
}

// GET products (optionally paginated/filtered by query params)
//
// No query params → the plain array, exactly as before (the prerender
// build and CatalogContext rely on this). With page/limit or any filter
// param → { products, total, page, limit, totalPages, facets } (plus the
// legacy items/pageSize aliases for the pre-existing paginated shape).
//
// Query params (12/2026, server-side listing):
//   page (default 1), limit (alias pageSize; default 20, cap 100), sort
//   (featured|newest|bestseller|priceAsc|priceDesc|discount)
//   category — brand subcategory int id (e.g. "2") or slug, or a parent
//   category slug (covers all its brands); brand — extra brand filter
//   (search page), int id or slug, applied after facets; q —
//   diacritic-insensitive search (frontend matchProducts semantics); search — legacy simple substring search,
//   kept for backward compat; hp (e.g. "1", "1.5"), inverter
//   ("true"/"1"), area (bucket id), band (under10|10to15|over15),
//   min, max (VND, positive integers), featured ("true"/"1" — only
//   products flagged featured, for the homepage featured sections).
app.get('/api/products', readLimiter, cacheGet, async (req, res, next) => {
  try {
    const snap = await coll('products').get()
    const products = publicDocs(snap.docs.map((d) => d.data())).sort(byIdAsc)

    const qRaw = req.query.q !== undefined ? String(req.query.q) : null
    const searchRaw = req.query.search !== undefined ? String(req.query.search) : null
    const category = String(req.query.category || '').trim()
    const brand = String(req.query.brand || '').trim()
    const band = String(req.query.band || '').trim()
    const hp = String(req.query.hp || '').trim()
    const inverterRaw = req.query.inverter !== undefined ? String(req.query.inverter) : null
    const inverter = inverterRaw === 'true' || inverterRaw === '1' || inverterRaw === 'yes'
    const featuredRaw = req.query.featured !== undefined ? String(req.query.featured) : null
    const featured = featuredRaw === 'true' || featuredRaw === '1' || featuredRaw === 'yes'
    const area = String(req.query.area || '').trim()
    const min = parsePriceParam(req.query.min)
    const max = parsePriceParam(req.query.max)
    const sort = String(req.query.sort || 'featured').trim()
    const pageRaw = req.query.page !== undefined ? Number(req.query.page) : null
    const limitRaw = req.query.limit !== undefined ? Number(req.query.limit)
      : (req.query.pageSize !== undefined ? Number(req.query.pageSize) : null)

    const hasQuery =
      pageRaw !== null || limitRaw !== null ||
      Boolean(category && category !== 'all') ||
      Boolean(brand && brand !== 'all') ||
      Boolean(band && band !== 'all') ||
      Boolean(hp && hp !== 'all') ||
      inverter ||
      featured ||
      Boolean(area && area !== 'all') ||
      min !== null || max !== null ||
      (qRaw !== null && qRaw.trim() !== '') ||
      (searchRaw !== null && searchRaw.trim() !== '') ||
      (sort !== '' && sort !== 'featured')

    if (!hasQuery) return res.json(products)

    // Subcategories (parent-category resolution, search haystack, facets)
    // and categories (search haystack parent label). Only fetched when a
    // param needs them, so plain paginated requests stay one collection
    // read.
    const needSubs = Boolean(category && category !== 'all') || (qRaw !== null && qRaw.trim() !== '') || Boolean(brand)
    const needCats = qRaw !== null && qRaw.trim() !== ''
    let subcategories = []
    let categories = []
    if (needSubs) {
      const subSnap = await coll('subcategories').get()
      subcategories = publicDocs(subSnap.docs.map((d) => d.data()))
    }
    if (needCats) {
      const catSnap = await coll('categories').get()
      categories = publicDocs(catSnap.docs.map((d) => d.data()))
    }
    const subByKey = buildSubKeyMap(subcategories)
    const catBySlug = new Map(categories.map((c) => [c.slug, c]))

    // Base set: category scope + text search. Facets are computed from
    // this set (same as the frontend, which derives its filter options
    // from the category list / search matches before the other filters).
    let base = products
    if (category && category !== 'all') {
      const allowed = resolveCategoryValues(category, subcategories)
      base = base.filter((p) => allowed.has(String(p?.category)))
    }
    if (qRaw !== null && qRaw.trim() !== '') {
      base = base.filter((p) => prodMatchesQuery(p, subByKey, catBySlug, qRaw))
    } else if (searchRaw !== null && searchRaw.trim() !== '') {
      const search = searchRaw.trim().toLowerCase()
      base = base.filter((p) => {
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
    const facets = prodFacets(base, subByKey)

    // Remaining filters, applied after facets (like the frontend).
    let filtered = base
    if (brand && brand !== 'all') {
      // Brand may be an int id or a slug (same resolution as category).
      const brandValues = resolveCategoryValues(brand, subcategories)
      filtered = filtered.filter((p) => brandValues.has(String(p?.category)))
    }
    if (band && band !== 'all') filtered = filtered.filter((p) => prodBandOf(prodMinPrice(p)) === band)
    if (hp && hp !== 'all') filtered = filtered.filter((p) => prodMatchesHp(p, hp))
    if (inverter) filtered = filtered.filter((p) => prodHasInverter(p))
    if (featured) filtered = filtered.filter((p) => p?.featured === true || p?.featured === 1 || p?.featured === 'true')
    if (area && area !== 'all') filtered = filtered.filter((p) => prodMatchesArea(p, area))
    if (min !== null) filtered = filtered.filter((p) => prodMinPrice(p) >= min)
    if (max !== null) filtered = filtered.filter((p) => prodMinPrice(p) <= max)

    const sorted = prodApplySort(filtered, sort)

    const safeLimit = Math.min(Math.max(limitRaw || 20, 1), 100)
    const total = sorted.length
    const totalPages = Math.max(1, Math.ceil(total / safeLimit))
    const safePage = Math.min(Math.max(pageRaw || 1, 1), totalPages)
    const start = (safePage - 1) * safeLimit
    const items = sorted.slice(start, start + safeLimit)

    res.json({
      products: items,
      total,
      page: safePage,
      limit: safeLimit,
      totalPages,
      facets,
      // Legacy aliases for the pre-existing paginated shape.
      items,
      pageSize: safeLimit,
    })
  } catch (err) {
    next(err)
  }
})

// GET one product by slug (public, no admin session). Also accepts a
// numeric id in the same param as a fallback. Used by the product detail
// page so it can load a single product instead of the whole catalog.
// Returns the same product shape as an item of GET /api/products;
// 404 JSON when the product does not exist or is deactivated.
app.get('/api/products/:slug', readLimiter, cacheGet, async (req, res, next) => {
  try {
    const key = String(req.params.slug || '').trim()
    if (!key) return res.status(404).json({ error: 'Product not found' })
    let data = null
    if (/^\d+$/.test(key)) {
      const byId = await coll('products').doc(key).get()
      if (byId.exists) data = byId.data()
    }
    if (!data) {
      const snap = await coll('products').where('slug', '==', key).limit(1).get()
      if (!snap.empty) data = snap.docs[0].data()
    }
    if (!data || data.deactivated) return res.status(404).json({ error: 'Product not found' })
    return res.json(stripAuditIps(data))
  } catch (err) {
    next(err)
  }
})

// GET one collection WITH audit tracking (admin only — requires a session,
// NOT a public GET, so requireAuthForWrites rejects anonymous requests; no
// cacheGet on purpose, see the tracking note above). Returns ALL docs,
// including deactivated ones (the admin list must show them to restore them).
const AUDIT_COLLECTIONS = new Set(['products', 'categories', 'subcategories', 'projects', 'reels', 'project_photos', 'articles'])
// The public API names this collection 'project-photos' (hyphen); Firestore
// stores it as 'project_photos' (underscore). Accept both (12/2026: the
// frontend sent the hyphenated name and got 404 'Unknown collection').
const AUDIT_ALIASES = { 'project-photos': 'project_photos' }
app.get('/api/admin/audit/:collection', readLimiter, async (req, res, next) => {
  const table = AUDIT_ALIASES[String(req.params.collection || '')] || String(req.params.collection || '')
  if (!AUDIT_COLLECTIONS.has(table)) return res.status(404).json({ error: 'Unknown collection' })
  try {
    const snap = await coll(table).get()
    const docs = snap.docs.map((d) => d.data())
    res.json(table === 'products' ? docs.sort(byIdAsc) : docs.sort(byOrderThenSlug))
  } catch (err) {
    next(err)
  }
})

// PUT overwrite all products (admin saves) — UPSERT, not replace: items
// missing from the payload are kept (soft delete — nothing is ever
// hard-deleted via PUT anymore; "deleting" sets deactivated=true).
app.put('/api/products', async (req, res, next) => {
  if (!Array.isArray(req.body)) return res.status(400).json({ error: 'Expected array' })
  try {
    const ip = clientIp(req) || null
    const now = nowIso()
    const batch = db.batch()
    const existing = await coll('products').get()
    const prevById = new Map()
    const slugToId = new Map()
    for (const d of existing.docs) {
      const data = d.data()
      if (data && Number(data.id)) {
        prevById.set(Number(data.id), data)
        const s = String(data?.slug || '').trim()
        if (s) slugToId.set(s, Number(data.id))
      }
    }
    let nextId = 1
    const normalized = req.body.map((item) => {
      const productId = Number(item?.id) || nextId
      nextId = Math.max(nextId, productId + 1)
      return { ...item, id: productId }
    })
    // Auto-generate/normalize product slugs (see slugifyProductName).
    // Free the old slugs of every product in this payload first, so a
    // slug a product is moving away from can be reused in the same save.
    // Then claim valid slugs first (ascending id) so they always win over
    // generated ones; then (re)generate slugs for the rest from the name.
    // Deterministic across saves; no live URL changes for products whose
    // slug is already canonical.
    const byIdAsc = [...normalized].sort((a, b) => (Number(a?.id) || 0) - (Number(b?.id) || 0))
    for (const product of byIdAsc) {
      const pid = Number(product.id)
      const prev = prevById.get(pid)
      const prevSlug = String(prev?.slug || '').trim()
      if (prevSlug && slugToId.get(prevSlug) === pid) slugToId.delete(prevSlug)
    }
    for (const product of byIdAsc) {
      const pid = Number(product.id)
      const raw = String(product?.slug || '').trim()
      if (!isValidProductSlug(raw)) continue
      product.slug = claimProductSlug(raw, pid, slugToId)
    }
    for (const product of byIdAsc) {
      const pid = Number(product.id)
      const raw = String(product?.slug || '').trim()
      if (isValidProductSlug(raw)) continue
      let base = slugifyProductName(product?.name)
      if (!base) base = `san-pham-${pid}`
      product.slug = claimProductSlug(base, pid, slugToId)
    }
    // Normalise the brand reference (12/2026 subcategory int-id
    // migration): a product's `category` is the subcategory int id
    // (number). If the payload still carries the old slug (e.g. a stale
    // admin session), resolve it to the int id. Unresolvable values are
    // left exactly as sent — never guessed.
    const subSnapForProducts = await coll('subcategories').get()
    const subListForProducts = subSnapForProducts.docs.map((d) => d.data())
    for (const product of normalized) {
      const cat = product?.category
      if (cat == null || cat === '') continue
      const id = categoryIdOf(cat, subListForProducts)
      if (id != null) product.category = id
    }
    const stamped = stampItems(normalized, prevById, (p) => Number(p.id) || null, ip, now)
    for (const productData of stamped) {
      batch.set(coll('products').doc(String(productData.id)), clean(productData))
    }
    await batch.commit()
    bustCache()
    res.json({ ok: true, count: stamped.length })
  } catch (err) {
    next(err)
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
app.get('/api/categories', readLimiter, cacheGet, async (_req, res, next) => {
  try {
    const snap = await coll('categories').get()
    res.json(publicDocs(snap.docs.map((d) => d.data())).sort(byOrderThenSlug))
  } catch (err) {
    next(err)
  }
})

// PUT overwrite all categories — UPSERT (see products PUT: soft delete,
// items missing from the payload are kept, audit fields stamped server-side).
app.put('/api/categories', async (req, res, next) => {
  if (!Array.isArray(req.body)) return res.status(400).json({ error: 'Expected array' })
  try {
    const ip = clientIp(req) || null
    const now = nowIso()
    const batch = db.batch()
    const existing = await coll('categories').get()
    const prevByKey = new Map()
    for (const d of existing.docs) {
      const data = d.data()
      if (data?.slug) prevByKey.set(String(data.slug), data)
    }
    const normalized = req.body
      .filter((item) => String(item?.slug || '').trim())
      .map((item) => ({ ...item, slug: String(item.slug).trim() }))
    const stamped = stampItems(normalized, prevByKey, (c) => String(c.slug), ip, now)
    for (const data of stamped) batch.set(coll('categories').doc(data.slug), clean(data))
    await batch.commit()
    bustCache()
    res.json({ ok: true, count: stamped.length })
  } catch (err) {
    next(err)
  }
})

// GET all subcategories (optionally filter by parentSlug)
app.get('/api/subcategories', readLimiter, cacheGet, async (req, res, next) => {
  try {
    const parentSlug = String(req.query.parentSlug || '').trim()
    const snap = await coll('subcategories').get()
    let items = publicDocs(snap.docs.map((d) => d.data()))
    if (parentSlug) items = items.filter((i) => i?.parentSlug === parentSlug)
    res.json(items.sort(byOrderThenSlug))
  } catch (err) {
    next(err)
  }
})

// GET one subcategory by int id or slug (public). Accepts both forms
// so old links keep working during/after the int-id migration.
app.get('/api/subcategories/:key', readLimiter, cacheGet, async (req, res, next) => {
  try {
    const key = String(req.params.key || '').trim()
    if (!key) return res.status(404).json({ error: 'Not found' })
    const snap = await coll('subcategories').get()
    const items = publicDocs(snap.docs.map((d) => d.data()))
    const found = items.find(
      (s) => String(s?.slug) === key || (subIntId(s) != null && String(subIntId(s)) === key),
    )
    if (!found) return res.status(404).json({ error: 'Not found' })
    return res.json(found)
  } catch (err) {
    next(err)
  }
})

// PUT overwrite all subcategories — UPSERT (see products PUT: soft delete,
// items missing from the payload are kept, audit fields stamped server-side).
// Keyed by int id (12/2026 migration): each item is stored under
// doc(String(id)) with an `id` field. Items without an id are matched to
// an existing doc by slug when possible, otherwise assigned a fresh id
// (max existing + 1, never reused). A slug change is just a field update
// — the doc never moves.
app.put('/api/subcategories', async (req, res, next) => {
  if (!Array.isArray(req.body)) return res.status(400).json({ error: 'Expected array' })
  try {
    const ip = clientIp(req) || null
    const now = nowIso()
    const batch = db.batch()
    const existing = await coll('subcategories').get()
    const prevById = new Map()
    const bySlug = new Map()
    let maxId = 0
    for (const d of existing.docs) {
      const data = d.data()
      const id = subIntId(data)
      if (id != null) {
        prevById.set(id, data)
        maxId = Math.max(maxId, id)
      }
      if (data?.slug) bySlug.set(String(data.slug), data)
    }
    let nextId = maxId + 1
    const normalized = req.body
      .filter((item) => String(item?.slug || '').trim())
      .map((item) => {
        const slug = String(item.slug).trim()
        let id = Number(item?.id)
        if (!Number.isFinite(id) || id <= 0) {
          // No id yet: reuse the id of the existing doc with this slug
          // (a pre-migration item), else assign a fresh one.
          const prev = bySlug.get(slug)
          const prevId = prev ? subIntId(prev) : null
          if (prevId != null) id = prevId
          else id = nextId++
        }
        return { ...item, id, slug }
      })
    const stamped = stampItems(normalized, prevById, (s) => Number(s.id), ip, now)
    for (const data of stamped) batch.set(coll('subcategories').doc(String(data.id)), clean(data))
    await batch.commit()
    bustCache()
    res.json({ ok: true, count: stamped.length })
  } catch (err) {
    next(err)
  }
})

// POST single subcategory — creates it under a fresh int id and returns
// the stamped doc (the admin form appends the response to its list, so
// it must be the full item). The slug is the URL key and must be unique;
// the id is always auto-assigned (never reused, never taken from the
// request body) so two subcategories can never share an id.
app.post('/api/subcategories', async (req, res, next) => {
  const slug = String(req.body?.slug || '').trim()
  if (!slug) return res.status(400).json({ error: 'slug required' })

  try {
    const ip = clientIp(req) || null
    const now = nowIso()
    const existing = await coll('subcategories').get()
    const docs = existing.docs.map((d) => d.data())
    if (docs.some((d) => String(d?.slug) === slug)) {
      return res.status(400).json({ error: 'slug already exists' })
    }
    let maxId = 0
    for (const d of docs) {
      const n = subIntId(d)
      if (n != null) maxId = Math.max(maxId, n)
    }
    const id = maxId + 1
    const [stamped] = stampItems([{ ...req.body, id, slug }], new Map(), (s) => Number(s.id), ip, now)
    await coll('subcategories').doc(String(id)).set(clean(stamped))
    bustCache()
    res.json(clean(stamped))
  } catch (err) {
    next(err)
  }
})

// PUT single subcategory upsert (used by admin edit form) — returns the
// stamped doc. The key may be the int id or the slug (both accepted).
// Changing the slug is now just a field update: the doc ID is the stable
// int id, so the item never moves and no product reference breaks. (For
// a pre-migration doc whose doc ID is still the old slug, a slug change
// still does the old move — delete + create under the new slug — because
// that doc has no int id to stay under. After the migration runs there
// are no such docs left.)
app.put('/api/subcategories/:key', async (req, res, next) => {
  const key = String(req.params.key || '').trim()
  const newSlug = String(req.body?.slug || '').trim()
  if (!key || !newSlug) return res.status(400).json({ error: 'slug required' })
  try {
    const ip = clientIp(req) || null
    const now = nowIso()
    const target = await findSubDoc(key)
    const allSnap = await coll('subcategories').get()
    const allDocs = allSnap.docs.map((d) => ({ docId: d.id, data: d.data() }))
    // The new slug must be unique — unless it is the target's own slug.
    const clash = allDocs.find(
      (d) => String(d.data?.slug) === newSlug && d.docId !== target?.docId,
    )
    if (clash) return res.status(400).json({ error: 'slug already exists' })
    const prevByKey = new Map()
    if (target) prevByKey.set(subIntId(target.data) != null ? subIntId(target.data) : newSlug, target.data)
    const bodyId = Number(req.body?.id)
    const id = target && subIntId(target.data) != null
      ? subIntId(target.data)
      : (Number.isFinite(bodyId) && bodyId > 0 ? bodyId : null)
    if (target && id != null) {
      // Int-id doc: update in place (slug change is a field update).
      const [stamped] = stampItems([{ ...req.body, id, slug: newSlug }], prevByKey, (s) => Number(s.id), ip, now)
      await coll('subcategories').doc(String(id)).set(clean(stamped))
      bustCache()
      return res.json(clean(stamped))
    }
    if (target) {
      // Pre-migration slug-id doc: keep the old move behaviour.
      const [stamped] = stampItems([{ ...req.body, slug: newSlug }], prevByKey, (s) => String(s.slug), ip, now)
      const batch = db.batch()
      if (newSlug !== String(target.data?.slug)) batch.delete(coll('subcategories').doc(target.docId))
      batch.set(coll('subcategories').doc(newSlug), clean(stamped))
      await batch.commit()
      bustCache()
      return res.json(clean(stamped))
    }
    // No existing doc: create under a fresh int id.
    let maxId = 0
    for (const d of allDocs) {
      const n = subIntId(d.data)
      if (n != null) maxId = Math.max(maxId, n)
    }
    const newId = maxId + 1
    const [stamped] = stampItems([{ ...req.body, id: newId, slug: newSlug }], new Map(), (s) => Number(s.id), ip, now)
    await coll('subcategories').doc(String(newId)).set(clean(stamped))
    bustCache()
    return res.json(clean(stamped))
  } catch (err) {
    next(err)
  }
})

// DELETE single subcategory — SOFT delete (12/2026): never hard-deletes.
// Sets deactivated=true (restorable via PUT with deactivated:false); the
// item stays in Firestore and in the admin list, hidden from the shop.
// The key may be the int id or the slug.
app.delete('/api/subcategories/:key', async (req, res, next) => {
  const key = String(req.params.key || '').trim()
  if (!key) return res.status(400).json({ error: 'slug required' })
  try {
    const ip = clientIp(req) || null
    const target = await findSubDoc(key)
    if (!target) return res.status(404).json({ error: 'Not found' })
    await target.ref.set(clean({ ...target.data, deactivated: true, updatedAt: nowIso(), updatedByIp: ip }))
    bustCache()
    res.json({ ok: true, id: subIntId(target.data), slug: target.data?.slug, deactivated: true })
  } catch (err) {
    next(err)
  }
})

// ── Projects / Reels / Project photos / Articles (site content, admin-managed) ──
// GET returns the whole list as an array, ordered by the `order` field.
// PUT upserts the list in one transaction (soft delete — see the tracking
// note above; items missing from the payload are kept, audit fields are
// stamped server-side).
function siteContentRoutes(table) {
  return {
    list: async (_req, res, next) => {
      try {
        const snap = await coll(table).get()
        res.json(publicDocs(snap.docs.map((d) => d.data())).sort(byOrderThenSlug))
      } catch (err) {
        next(err)
      }
    },
    replaceAll: async (req, res, next) => {
      if (!Array.isArray(req.body)) return res.status(400).json({ error: 'Expected array' })
      try {
        const ip = clientIp(req) || null
        const now = nowIso()
        const batch = db.batch()
        const existing = await coll(table).get()
        const prevByKey = new Map()
        for (const d of existing.docs) {
          const data = d.data()
          if (data?.id) prevByKey.set(String(data.id), data)
        }
        let n = 0
        const normalized = req.body.map((item) => {
          const id = String(item?.id || '').trim() || `${table.slice(0, 4)}-${Date.now()}-${n}`
          n += 1
          return { ...item, id, order: Number(item?.order) || n }
        })
        const stamped = stampItems(normalized, prevByKey, (it) => String(it.id), ip, now)
        for (const data of stamped) batch.set(coll(table).doc(data.id), clean(data))
        await batch.commit()
        bustCache()
        res.json({ ok: true, count: stamped.length })
      } catch (err) {
        next(err)
      }
    },
  }
}

const projectsApi = siteContentRoutes('projects')
app.get('/api/projects', readLimiter, cacheGet, projectsApi.list)
app.put('/api/projects', projectsApi.replaceAll)

const reelsApi = siteContentRoutes('reels')
app.get('/api/reels', readLimiter, cacheGet, reelsApi.list)
app.put('/api/reels', reelsApi.replaceAll)

const projectPhotosApi = siteContentRoutes('project_photos')
app.get('/api/project-photos', readLimiter, cacheGet, projectPhotosApi.list)
app.put('/api/project-photos', projectPhotosApi.replaceAll)

const articlesApi = siteContentRoutes('articles')
app.get('/api/articles', readLimiter, cacheGet, articlesApi.list)
app.put('/api/articles', articlesApi.replaceAll)

// ── Sale banner (one campaign doc: sale_banners/current) ─────────────
// The homepage sale section shows this campaign as a banner frame
// (image + title + subtitle + CTA). Admin edits it from /admin/sale-banner.
// GET is public; PUT needs a session (requireAuthForWrites).
const SALE_BANNER_DEFAULT = { active: false, image: '', title: '', subtitle: '', ctaText: '', ctaLink: '', theme: 'red' }
app.get('/api/sale-banner', readLimiter, cacheGet, async (_req, res, next) => {
  try {
    const snap = await coll('sale_banners').doc('current').get()
    res.json(stripAuditIps(snap.exists ? { ...SALE_BANNER_DEFAULT, ...snap.data() } : SALE_BANNER_DEFAULT))
  } catch (err) {
    next(err)
  }
})
app.put('/api/sale-banner', async (req, res, next) => {
  try {
    const b = req.body || {}
    const ip = clientIp(req) || null
    const now = nowIso()
    const prevSnap = await coll('sale_banners').doc('current').get()
    const prev = prevSnap.exists ? prevSnap.data() : null
    const data = clean({
      active: b.active === true,
      image: String(b.image || '').trim(),
      title: String(b.title || '').trim(),
      subtitle: String(b.subtitle || '').trim(),
      ctaText: String(b.ctaText || '').trim(),
      ctaLink: String(b.ctaLink || '').trim(),
      // Background theme: keep in sync with SALE_BANNER_THEMES in the
      // frontend (src/lib/saleBannerThemes.js); unknown values fall back
      // to red, the original look.
      theme: ['red', 'blue', 'green', 'dark'].includes(b.theme) ? b.theme : 'red',
    })
    // Tracking (same rules as the other collections): creation kept from
    // the previous doc; edit stamped only when the campaign content
    // actually changed.
    let createdAt = null
    let createdByIp = null
    let updatedAt = now
    let updatedByIp = ip
    if (prev) {
      createdAt = prev.createdAt || null
      createdByIp = prev.createdByIp || null
      if (deepEqual(stripTracking(data), stripTracking(prev))) {
        updatedAt = prev.updatedAt || now
        updatedByIp = prev.updatedByIp || null
      }
    } else {
      createdAt = now
      createdByIp = ip
    }
    const stamped = { ...data, createdAt, createdByIp, updatedAt, updatedByIp }
    await coll('sale_banners').doc('current').set(clean(stamped), { merge: true })
    bustCache()
    res.json({ ok: true, ...stripAuditIps(stamped) })
  } catch (err) {
    next(err)
  }
})

// Error handler — never leak internal error details to clients; the real
// error is logged server-side above (security hardening, 12/2026).
app.use((err, _req, res, _next) => {
  console.error(err)
  res.status(500).json({ error: 'Server error' })
})

initDb()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`\n✅  QMG Admin API  →  http://localhost:${PORT}`)
      console.log(`   CORS origin     →  ${CORS_ORIGIN}`)
      console.log(`   API key guard   →  ${ADMIN_API_KEY ? 'enabled' : 'disabled'}`)
      console.log(`   Upload limit    →  ${UPLOAD_RATE_LIMIT_MAX}/${UPLOAD_RATE_LIMIT_WINDOW_MS}ms`)
      console.log(`   API limit       →  ${API_RATE_LIMIT_MAX}/${API_RATE_LIMIT_WINDOW_MS}ms`)
      console.log(`   Scan block      →  ${SCAN_404_THRESHOLD} 404s/${Math.round(SCAN_404_WINDOW_MS / 1000)}s → ${Math.round(SCAN_BLOCK_MS / 60000)} min block`)
      console.log('   Storage         →  Firestore + Cloudinary\n')
    })
  })
  .catch((err) => {
    console.error('Failed to init DB:', err)
    process.exit(1)
  })
