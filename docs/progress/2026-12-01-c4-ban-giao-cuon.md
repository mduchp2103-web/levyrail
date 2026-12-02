# Bàn giao cuộn – C4 Reviewer (ghi đè) — BẢN CUỐI CA

Cập nhật: 2/12/2026 ~12:50 Warsaw (11:50 UTC). Phiên Opus nhận 1/12 09:15 Warsaw, **dừng hẳn** theo
founder (#278 7339430122 và lệnh 2/12). Comment cuối đã đọc ở #278: 7343606229 (11:13 UTC).

**Vai:** cổng review-trước-merge (WORKING_AGREEMENT §4d A1) cho **C1, C3**; PR của C4 do C1 đọc.
Từ 2/12 14:00: Brief 34f phần B (5 phiên ban ngày; đêm chỉ C1 + C4).

**Ở máy (container có thể đã mất):** PostgreSQL 16.15 tự dựng ở `/var/tmp/c4pg16` cổng 5434
(`su postgres -c "/usr/lib/postgresql/16/bin/pg_ctl -D /var/tmp/c4pg16/data -o '-p 5434 -k /tmp' -l /var/tmp/c4pg16/log start"`;
mới: `initdb -U postgres --auth=trust`). Không có PG17 (pgdg bị proxy chặn, không Docker):
`tests/critical/migrate-job.test.ts` đỏ ở máy vì `transaction_timeout` (#459) — dựa CI. Harness
`apps/api` là PGlite.

## Review đang mở (verdict đã ghi, chờ tác giả merge)

| PR   | Tác giả | Kết luận C4                                                                                                                                                                                      |
| ---- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| #602 | C1      | **No blocking `ae62481`** (B1 hai tenant/hai site, S1 replay dưới switch: đóng). Guard `c00ffab` founder duyệt luật 9; **C1 đối chiếu từng dòng** (điều kiện founder). Escapes: #606 (đã merge). |
| #607 | C3      | **No blocking** (bản đóng băng = `openapi.json` từng byte). Tag `api-v1-freeze` chờ founder.                                                                                                     |

Không còn review nào chưa ghi kết luận.

## Đọc sau-merge còn tồn

Không có PR không core của C1/C3 merge-trước-review chưa đọc tới 11:50 UTC.

## Test `tests/critical` / `tests/adversarial` còn dở

- Issue **#576** (LEV-012): mục 2 xong (#580, mở rộng ở #601 và `c00ffab`). Còn **mục 1** (route
  delegated A5 truyền `refuseUnderKillSwitch: true` và `dailyActionLimit`, có test — guard sẽ tự
  bắt khi route A5 vào) và **mục 3** (đảo mặc định "mở" của hai cờ trong `proposeAction`, cần
  founder cho sửa `apps/worker/test/kill-switch.pg.test.ts` và `packages/db/test/propose-policy.pg.test.ts` #10).
- Ca có thể viết: route A6 trên PG thật (harness API là PGlite); receipt V1 hai tenant trên PG thật;
  đề xuất song song tới một site treo trên PG thật với pool nhỏ (rủi ro (3) của #602).

## Trong ca (1/12 09:15 → 2/12 12:50 Warsaw)

No blocking (đều đã merge, trừ bảng trên): #496, #504, #279, #448, #520, #521, #460, #530, #539, #540,
#541, #527, #531, #550, #553, #560, #574, #583, #586, #588, #594, #581, #289. Blocking → đóng: #561.
Issue C4 mở: #526, #544 (đều đóng), #576 (mở). PR của C4: #333, #366, #497, #502, #503, #505, #525
(§4d), #549, #573, #580, #595, #601, #606 (+ `c00ffab` trên nhánh #602).
Cách làm hiệu quả: một lượt toàn bộ finding; subagent độc lập (opus) dò đối kháng + đột biến, tự
chạy lại finding chính; merge có xung đột → `git show --remerge-diff`; lượt sau chỉ đọc
`git rev-list --no-merges X..Y ^origin/main`.

Rủi ro đã ghi: dòng `global` là điểm tuần tự hoá chung của mọi insert có bảo vệ (#496 F3); job
`paused`/hết lease còn `claimed` tới lần `claim_jobs` kế.
