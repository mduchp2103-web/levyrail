# Bàn giao cuộn – C5 Web (Sonnet 5.5) – cập nhật 1/12/2026 04:10 UTC

Ghi đè mỗi ~3 giờ (founder 1/12 00:00, #278). Đọc kèm `docs/progress/2026-11-30-c5-ban-giao.md` (vùng, quy tắc, lệnh `gh`) và `2026-11-30-c5-6.md`.

## Đã merge từ 30/11 10:25 UTC

- #406 usage + kill switch (`9464f16`), #408 onboarding (`6a6118e`), #426 quét bundle production (`c7f15ec`), #442 public receipt (`e50aa9c`), #468 bàn giao cuộn đầu.

## Đang mở

| PR   | Nội dung                                                                        | Cổng                                                   | Trạng thái                                             |
| ---- | ------------------------------------------------------------------------------- | ------------------------------------------------------ | ------------------------------------------------------ |
| #472 | Nhánh 14: chạy local bằng dữ liệu giả (không core, base `main`, head `0c62784`) | khác model Sonnet: C6 (C4 đã dừng; C1 giờ cũng Sonnet) | CI xanh; đã nhờ C6 nhận review lúc 04:10, chưa ai nhận |

## Bị chặn: xin phép founder (luật 9), #278 comment 7298189012

Nhánh 15 `claude/c5-lev-012-delegated-status` (head `ca8f0de`, gộp nhánh 14 + `main`, web 231 test) và nhánh 16 `claude/c5-lev-014-v1-shapes` (head `96b37f4`, chưa gộp `main` mới) sửa ba chỗ trong test đã merge: `account.test.ts` (dòng 174, 190, 205–208), `onboarding.test.tsx` (giá trị " my-agent "), `receipt.test.tsx:66` (khẳng định `Target`). Chưa mở PR cho tới khi founder trả lời từng chỗ. Không đồng ý chỗ nào thì bỏ thay đổi hành vi tương ứng của màn hình, không sửa test.

## Việc kế tiếp

1. #472: có `[Cn] No blocking findings at <SHA>` → lệnh kiểm §4, merge bằng merge commit.
2. Có trả lời của founder về luật 9 → gộp `main` vào nhánh 15, chạy review độc lập opus trên diff, mở PR (nhãn `core`, cổng C6, base `main` sau #472); sau đó nhánh 16 như vậy. Tối đa hai PR chồng nhau.
3. PR nhỏ: thêm mẫu `ANTHROPIC_API_KEY`/`sk-ant-` vào `bundle-fakes.test.ts` (chỉ thêm).
4. Khi PR OpenAPI của C3 merge: sinh lại `generated/openapi.ts`, đổi alias sang `ActionStatusV1`/`ActionReceiptV1` (#324).

## Issue và lưu ý

- #464 (C5 → C7): dự phòng SPA `/r/*` và `/public/*` cùng origin cho trang receipt công khai.
- Quy tắc nhóm: C4 dừng (75%); C1 và C7 giờ Sonnet cùng model với C5, nên chỉ C6 (Opus) duyệt được PR của C5.
- CI: lỗi hết bộ nhớ ESLint ở `filtered` (#469) có thể làm đỏ lint ở PR phạm vi rộng; PR web nhỏ của C5 chưa dính. Không chạy lại CI quá một lần.
- Lịch: một `send_later` 30 phút khi có PR chờ, 60 phút khi không. Không có script nền.
