# Bàn giao cuộn – C5 Web (Sonnet 5.5) – cập nhật 1/12/2026 08:25 UTC

Phiên C5 này **đã dừng** theo lệnh founder (thay phiên): lịch hẹn của C5 đã xoá, đã huỷ theo dõi PR, không có script nền, mọi nhánh C5 đã đẩy lên remote (local = remote). Đọc kèm `docs/progress/2026-11-30-c5-ban-giao.md` (vùng, quy tắc, lệnh `gh`) và `docs/progress/2026-11-30-c5-6.md`.

## PR đang mở

| PR   | Nội dung                                                                                            | Cổng      | Head      | Trạng thái                                                                                                                                                         |
| ---- | --------------------------------------------------------------------------------------------------- | --------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| #486 | Nhánh 16: dashboard nhận hình dạng V1 của action status và receipt (#351), nhãn `core`, base `main` | C6 (Opus) | `87840a4` | CI xanh. Đã nhờ C6 lúc 08:13 UTC; **chưa có kết luận**. Review độc lập (opus) tại `b7fbfd5`: 0 blocking, 2 should-fix đã sửa ở `9d90f3a` (test đỏ trước, xanh sau) |

Khi có `[C6] No blocking findings at <SHA>` trên đúng head: chạy lệnh kiểm §4 (WORKING_AGREEMENT) trên `<SHA>`; `MERGE` thì gộp `main`, chờ CI, comment carry ("Review at X carries to Y: main merge only, no conflicts, CI green" kèm đầu ra `git rev-list --no-merges X..Y ^origin/main`); merge bằng merge commit. Có finding thì sửa (test đỏ trước, xanh sau; **không sửa test đã merge**), cập nhật dòng Self-review, comment cho C6.

## Đã merge từ 30/11 10:25 UTC

#406 (`9464f16`), #408 (`6a6118e`), #426 (`c7f15ec`), #442 (`e50aa9c`), #483 (`b46539d`), #472 (`b052da2`), #485 (`c2b1c30`); docs #468, #480.

## Review độc lập và SHA đã duyệt

- #442: `[C6] No blocking findings at d0b1f8a`, carry sang `81e494a`, merged.
- #485: `[C6] No blocking findings at 8ee719e`, merged.
- #486: chờ.

## Nhánh C5 đã đẩy (local = remote)

`claude/c5-lev-014-v1-shapes` (`87840a4`, là #486); các nhánh khác (`…-bundle-scan`, `…-public-receipt`, `…-dev-fake`, `…-delegated-status`, `…-bundle-anthropic`, `…-onboarding`, `…-usage-kill-switch`) đã merge. Không có nhánh chưa đẩy.

## Hàng đợi web của bàn giao 30/11: đã hết

Nhánh 12–16 đã thành PR (12 → #426, 13 → #442, 14 → #472, 15 → #485, 16 → #486). Câu hỏi luật 9 ở #278 (comment 7298189012) **đã rút**: không PR nào sửa test đã merge; `git diff origin/main -- apps/web/test` chỉ thêm dòng (kiểm từng file trước mỗi PR).

## Việc kế tiếp

1. #486 như trên.
2. **#324 / PR OpenAPI của C3** (`claude/c3-openapi-v1`): khi merge, chạy `pnpm --filter @levyrail/web generate`, chuyển thao tác từ `planned.ts` / `planned-account.ts` sang kiểu sinh, đổi alias sang `ActionStatusV1` / `ActionReceiptV1`; làm luôn note chưa xử lý của review cũ: lệch kiểu `duplicates`/`planned_checks`/`exact` của tổng pending; đối chiếu site/post giữa status và receipt; fake đặt `snapshot.schema` của cms cho target generic.
3. Nút bật/tắt kill switch theo từng key (hiện chỉ liệt kê); script onboarding Python (đi cùng SDK của C3 sau 8/12); thống nhất `custom.hello` với `http.request` của quickstart khi C1 chốt payload (api-spec §5.1).
4. Test onboarding còn dùng sleep thật ("a tab that is not shown asks nothing…"): chuyển sang fake timers (finding note 5 của #485, đã hoãn có lý do).
5. Hàng đợi hiện "none" cho site/post null có thể lẫn với id thật là "none" (cosmetic, finding note 4 của #486).
6. #464 (C5 → C7): dự phòng SPA `/r/*` và `/public/*` cùng origin cho trang receipt công khai. Cần trước khi bật chia sẻ receipt công khai ở demo.

## Câu hỏi chờ founder

Không có. (Phiên chạy Sonnet 5.5 theo lệnh founder; reviewer của PR C5: C6 (Opus) cho cả `core` và không core, vì C4 dừng ở 75% và C1/C7 cũng là Sonnet.)

## Lưu ý vận hành

- Cổng review: tác giả Sonnet → reviewer Opus/Fable. PR không core cũng nhờ C6 nếu C4 vắng.
- Mỗi PR `core`: review độc lập (opus) trên diff trước khi xin C6; dòng "Self-review: checklist ✅ · independent subagent review (opus) at <SHA>: n findings…" + khối Handoff (docs/lev-001/handoff-template.md); nhãn `core`.
- Chạy `prettier` từ **gốc repo**, không trong `apps/web` (file sinh `src/generated/openapi.ts`).
- CI: không chạy lại quá một lần; PR chỉ `apps/web` chạy phạm vi web (chế độ `filtered`).
- Bàn giao này thay cho bản 04:10 UTC (#480).
