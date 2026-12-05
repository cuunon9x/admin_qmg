// ── Chặn IP quét (scan blocker) ──
// 12/2026 — sau đợt quét tự động dò /.env, phpinfo.php, service-account.json
// và các file chứng chỉ (83 yêu cầu trong ~3 phút, tất cả 404). API không
// phục vụ file nên các lần dò đó vô hại, nhưng chặn IP sẽ dừng hẳn đợt quét
// và hết làm đầy log. Người dùng thật không bao giờ chạm ngưỡng này —
// storefront chỉ gọi các endpoint hợp lệ, một lượt tải trang đầy đủ cũng
// không sinh 404 — nên không sợ chặn nhầm. In-memory: 1 instance
// (max-instances 1), redeploy sẽ xóa danh sách chặn.

export const SCAN_404_THRESHOLD = Number(process.env.SCAN_BLOCK_404_THRESHOLD || 20)
export const SCAN_404_WINDOW_MS = Number(process.env.SCAN_BLOCK_404_WINDOW_MS || 60_000)
export const SCAN_BLOCK_MS = Number(process.env.SCAN_BLOCK_MS || 60 * 60 * 1000)

const scanMisses = new Map() // ip → { count, windowStart, blockedUntil }

function clientIp(req) {
  return req.headers['x-forwarded-for']?.toString().split(',')[0].trim() || req.ip || ''
}

// Chặn ngay các IP đang bị khóa — đặt trước mọi route (trừ /api/health,
// uptime check không bao giờ bị chặn) để IP đã chặn không tốn lượt rate
// limit và không chạm tới handler nào.
export function scanBlock(req, res, next) {
  const rec = scanMisses.get(clientIp(req))
  if (rec?.blockedUntil && Date.now() < rec.blockedUntil) {
    res.set('Retry-After', String(Math.ceil((rec.blockedUntil - Date.now()) / 1000)))
    return res.status(429).json({ error: 'Too many requests, please try again later.' })
  }
  next()
}

// Đếm mọi phản hồi 404 theo IP — kể cả route không tồn tại (Express trả 404
// mặc định) lẫn 404 trả từ trong handler (vd. đơn hàng không tồn tại). Đủ
// ngưỡng trong cửa sổ thời gian → khóa IP. Nghe sự kiện 'finish' nên chỉ
// đếm các phản hồi đã gửi đi thật.
export function track404(req, res, next) {
  res.on('finish', () => {
    if (res.statusCode !== 404) return
    const ip = clientIp(req)
    if (!ip) return
    const now = Date.now()
    const prev = scanMisses.get(ip)
    if (prev?.blockedUntil && now < prev.blockedUntil) return // đã bị khóa
    let count = 1
    let windowStart = now
    if (prev && now - prev.windowStart < SCAN_404_WINDOW_MS) {
      count = prev.count + 1
      windowStart = prev.windowStart
    }
    if (count >= SCAN_404_THRESHOLD) {
      scanMisses.set(ip, { count: 0, windowStart: now, blockedUntil: now + SCAN_BLOCK_MS })
      console.warn(`[scan-block] Blocked ${ip} for ${Math.round(SCAN_BLOCK_MS / 60000)} min after ${count} 404s in ${Math.round((now - windowStart) / 1000)}s (${req.method} ${req.originalUrl})`)
    } else {
      scanMisses.set(ip, { count, windowStart, blockedUntil: 0 })
    }
    // Giữ map có giới hạn: dọn các mục cũ khi map phình to.
    if (scanMisses.size > 500) {
      for (const [key, rec] of scanMisses) {
        if ((!rec.blockedUntil || rec.blockedUntil < now) && now - rec.windowStart > 60 * 60 * 1000) scanMisses.delete(key)
      }
    }
  })
  next()
}
