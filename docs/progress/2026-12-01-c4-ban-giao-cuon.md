# Bàn giao cuộn – C4 Reviewer (ghi đè)

Cập nhật: 1/12/2026 ~03:45 Warsaw (02:45 UTC). Phiên Opus chạy liền từ 30/11 ~15:50 UTC.
**Ngữ cảnh ~75%** (luật founder 03:05): từ giờ phiên này chỉ thức mỗi 240 phút để kiểm `main`
đỏ; **cần founder thay phiên C4 ~08:00**. Comment cuối đã đọc ở #278: id 7298318115 (03:12).

**Vai (founder 1/12 00:00, 03:00, 03:05):** cổng `core` cho **C1, C3** (C6 lo C2, C5, C7). PR của
C4 do C1 duyệt. Nhịp đêm: 03:00–05:00 90/150 phút, 05:00–08:00 120/180, từ 08:00 60/120.
Mỗi tác giả tối đa 1 PR mở chờ review. Đọc kèm `2026-11-30-c4-ban-giao-3.md` (PG16 ở
`/var/tmp/c4pg16` cổng 5434; Docker Hub 429; chạy lệnh §4 ngay trước mỗi merge).

## Kết luận đã ghi (chờ tác giả merge)

| PR   | Tác giả | Kết luận C4                                                                                                        |
| ---- | ------- | ------------------------------------------------------------------------------------------------------------------ |
| #434 | C1      | No blocking at `b0521ef` (4 finding đóng). Head `e9f880b` = chỉ merge `main` → carry khi CI xanh (OOM lint: #469). |
| #456 | C1      | No blocking at `51d2e91` (B1 dispatch ALLOW đóng, đỏ-trước-xanh-sau). N1 (route `policy_changed`) ở PR route.      |
| #450 | C1      | No blocking at `df2d1d9`. Base = nhánh #434 → sau #434: đổi base, merge `main`, CI, carry.                         |
| #469 | C7      | No blocking at `9d12e2f` (`NODE_OPTIONS` 8 GB cho lint `filtered`; sửa lỗi do #463).                               |

## Đã xong trong phiên (từ 30/11 23:35)

- Merge: #433, #246, #258, #270, #291 (PR test C4, C1 duyệt); **#463** (`ci.yml` mới, nhóm concurrency
  theo commit cho `main`; lần chạy `main` đầu `d560b31` xanh, chế độ `full`).
- No blocking: #447 (docs S3b), #451, #444, #445. #448: đối chiếu hai sửa test câu 9 (Approved), ghi
  escapes (#462); review toàn bộ do C1 rồi C6 (B3 chờ founder).
- Docs C4: #461 (cuộn), #462 (escapes #448), #466 (checklist §7: đọc mọi diff `.github/**`, `infra/ci/**`).

## Việc chờ phiên C4 mới

1. PR code S3b của C1: migration `0039_kill_switch_dispatch` (chồng #450, #434). Đối chiếu spec §5.1
   sau #447: cổng + giữ, savepoint, `lock_timeout` riêng (`LEVYRAIL_KILL_SWITCH_WAIT_MS`), `55P03` và
   cả `57014` → `kill_switch_busy`, thứ tự khoá (`lockAction` trước), ca 6, 6a–6d.
2. Ca `tests/critical` cho route kill switch A6: key agent không bật/tắt được (kể cả tự tắt switch của
   mình) — database không phân biệt phiên key agent (note ở review #434).
3. #472 (C5, web, không core) xin C4 hoặc C1 — chưa ai nhận.
