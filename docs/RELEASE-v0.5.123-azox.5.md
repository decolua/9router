## Vì sao bỏ C1

Bỏ cơ chế AZOX ghim phiên vào tài khoản và lỗi HTTP 409 `session_affinity_unavailable`. Cơ chế cũ chặn request có `encrypted_content` ngay tại router khi đi qua combo, nên cả `mix/model-high` và `mix/model-backup` đều có thể bị chặn. Router nay dùng các quy tắc chọn tài khoản và fallback thông thường. Nếu fallback sang tài khoản khác, upstream vẫn có thể từ chối giải mã continuation; khi đó, mở phiên mới hoặc gửi lại ngữ cảnh không kèm khối mã hóa. Không xóa bảng hay dữ liệu ownership cũ trong lần nâng cấp này.

## Danh mục tùy biến AZOX

| Mục | Trạng thái |
|---|---|
| C1 — Ghim tài khoản theo phiên, durable owner | Đã bỏ |
| C2 — Đồng bộ credential qua Portal | Giữ |
| C3 — Claude assistant prefill | Giữ |
| C4 — Claude prompt cache | Giữ |
| C5 — Kiểm tra tính toàn vẹn SSE | Giữ |
| C6 — Chẩn đoán combo và xử lý hủy request | Giữ |
| C7 — Giới hạn transport và tăng cường OAuth | Giữ |
| C8 — Telemetry và giám sát gateway | Giữ |
| C9 — Codex đổi `web_search_preview` thành `web_search` | Giữ |
| C10 — Headroom guard | Giữ |
| C11 — Gộp văn bản trong translator | Giữ |
| C12 — ID API key 128 bit | Giữ |
| C13 — Thống kê `local-no-key` theo model | Giữ |
| C14 — Dashboard guard bảo vệ auto-import CommandCode/Xiaomi MiMo | Giữ |
| C15 — Tính toàn vẹn DB, sql.js và backup | Giữ |
| C16 — Build tái lập: pin digest, lockfile, build offline và chính sách CI cho tag AZOX | Giữ |
| C17 — Inter tự lưu trữ | Giữ |
| C18 — License và third-party notices | Giữ |
| C19 — Chính sách loại bỏ Contributor và chức năng import/export đã nêu trong danh mục | Giữ |
| C20 — Tài liệu và quy tắc quản trị fork | Giữ |

Bản này dựa trên `master` (`v0.5.123-azox.1`); không tự động mang theo các commit chỉ có trên nhánh tag `.2`–`.4`.
