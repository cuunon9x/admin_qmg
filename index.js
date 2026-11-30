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
  await pool.query(`
    CREATE TABLE IF NOT EXISTS articles (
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

const articlesApi = siteContentRoutes('articles')
app.get('/api/articles', articlesApi.list)
app.put('/api/articles', articlesApi.replaceAll)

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
