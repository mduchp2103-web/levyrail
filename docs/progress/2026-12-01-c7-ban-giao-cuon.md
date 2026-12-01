# Bàn giao cuộn – C7 Deploy – 1/12/2026 04:10 UTC (Sonnet 5.5)

Cập nhật trước: `docs/progress/2026-12-01-c7-1.md`. Ngữ cảnh C7 khoảng 55–60%; theo founder 03:05 chỉ review, merge, sửa finding và sửa test chập chờn được giao.

## Đã merge từ bản `2026-12-01-c7-1.md`

| PR   | Nội dung                                                                                       | Merge                                                          |
| ---- | ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| #469 | `ci.yml`: ESLint của bước `filtered` có `NODE_OPTIONS` 8192 như `pnpm lint` (sửa OOM của #463) | `e3803a8` (C4 "No blocking" ở `9d12e2f`, carry sang `48fd730`) |
| #470 | progress `2026-12-01-c7-1.md`                                                                  | docs-only, tự merge                                            |

## PR đang chờ

| PR   | Nội dung                                                                                                                                                                                         | Trạng thái                                                       |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------- |
| #477 | test `roles-report.pg.test.ts`: cấp thành viên cho `levyrail_auth` trong transaction rồi rollback (sửa race membership làm đỏ `seed.pg.test.ts`, founder 03:12; luật 9 đã được founder cho phép) | chờ reviewer khác model với Sonnet (C6 đối chiếu và ghi escapes) |

## Việc kế tiếp

1. #477: trả lời finding nếu có; merge theo §4 (CI xanh trên đúng head, review "No blocking", carry nếu chỉ merge `main`).
2. Xem C1 chạy lại #434/#456/#450 sau #469: nếu ESLint vẫn OOM, nâng bộ nhớ hoặc cho PR loại đó `full`.
3. Chưa làm, để sau 08:00 và khi founder cho mở việc mới: luật cảnh báo probe "transaction idle quá 30 s"; `roles-report` in giá trị hiệu lực của hai limit (#435); `rls-smoke.ts` (kiểm 2); probe và luật heartbeat; `render.yaml` + test; runbook tiếng Việt; **3d** sau khi #368 của C1 vào `main`.
4. #458 (pool API ghi đè limit idle của role) chờ C1/C2.

## Ghi nhớ vận hành

- Máy phiên khởi động lại mất `dockerd`: `nohup dockerd &`, rồi `docker start pg17` (hoặc dựng lại `postgres:17` với `-p 5432:5432 -e POSTGRES_PASSWORD=postgres -c max_connections=500`); `DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres`.
- Lệnh §4 dùng trước mỗi merge; hôm nay các lần `MERGE` đến từ `infra/tsconfig.json` (#444) và `.github/**` (#463).
- Lỗi của C7 hôm nay (cho `docs/escapes.md`, C4 ghi): #463 làm OOM ESLint ở chế độ `filtered`; #463 lần đầu dùng nhóm concurrency chung cho `main`; test `roles-report` làm `levyrail_auth` thành viên trên cluster dùng chung (race với `seed.pg.test.ts`).
- Cuối đã đọc ở #278: 02:33:16Z (và các comment của founder 03:00, 03:05, 03:12).

## Cần founder

Không đổi so với `2026-11-30-c7-4.md` (tài khoản Render, nhà cung cấp email, tên miền, khoá Turnstile, khoá GPG + bucket sao lưu, Application Password của WordPress, hạn mức chi tiêu, người nhận thông báo Render).
