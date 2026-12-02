# Bàn giao cuộn cuối – C5 Web (Sonnet 5.5) – 2/12/2026 ~09:35 UTC (C5 dừng sau bản này; không PR mở, không nhánh dở, không lịch hẹn), cho C3 (nhận vùng `apps/web/**` từ 2/12 14:00 Warsaw, Brief 34f B)

Đọc kèm `docs/progress/2026-11-30-c5-ban-giao.md` (vùng, quy tắc, lệnh `gh`) và `docs/progress/2026-12-01-c5-ban-giao-cuon.md` (phần "Lưu ý vận hành" vẫn đúng, trừ chỗ nói khác dưới đây). Bản này thay bản 1/12 08:25 UTC.

## Trạng thái

- **Không còn PR C5 mở. Mọi nhánh đã đẩy và đã merge.** Nhánh còn lại trên remote chỉ là lịch sử.
- Đã merge từ 1/12 08:30 UTC: #486 (hình dạng V1 của status/receipt, `4079364`), #495 (nút bật/tắt công tắc theo từng khoá, `fe8a781`), #500 (kiểu từ OpenAPI + chốt biên dịch V1; approver `display_name: null`, `4d08cb5`), #517 (trang action chỉ cho duyệt khi site/post của status khớp target của receipt, `a2feffc`), #522 (fake: schema snapshot CMS/generic, `2346a4a`), #566 (test cho Turnstile, lỗi đăng nhập, trạng thái receipt, `3eda423`), #569 (test router và từ chối tạo khoá, `b9c71ca`), #577 (test Reload của trang action lệch, lỗi 5xx của kiểm tra phiên, listener của router, `a73e6ba`), **#582** (callback đăng nhập chỉ nói "link hỏng/đã dùng" khi API nói vậy; 429 và 5xx nói khác, `bf3d172`, core, C6 duyệt trước merge), **#585** (quyết định duyệt mà câu trả lời không phải lời từ chối của chính API nói "không xác nhận được", không còn "not recorded", `b5c9eff`, core, C6 duyệt trước merge).
- `apps/web`: 348 test (main 09:30 UTC), độ phủ câu lệnh ~97%. Còn thấp: `main.tsx` (điểm vào, 0%), `router.tsx` (nhánh), `Receipt.tsx` (nhánh), `SignIn.tsx` (nhánh).
- #522, #566, #569, #577 (không core, merge trước-review theo lệnh founder): C6 đã đọc sau merge #566 và #569 (không finding); #522 đã được C6 duyệt trước merge; #577 cũng đã được C6 đọc sau merge (không finding).
- Lớp lỗi đã tìm thấy bằng cách đọc màn hình đối chiếu spec: "màn hình khẳng định điều mà API không nói" (câu "link đã dùng" / "chưa được ghi" cho lỗi 429, 5xx, trang proxy). Đã quét: callback, quyết định duyệt; usage, API key, onboarding đã dùng `isDefiniteRefusal`. Khi thêm màn hình mới có lệnh ghi: dùng `isDefiniteRefusal` từ `api.ts`, không tự viết điều kiện status.

## Quy tắc đã học (đừng làm lại sai)

1. **Không sửa test đã merge** (luật 9) kể cả khi đổi kiểu làm biên dịch lỗi: thêm kiểu vào chỗ khác, hoặc thêm test mới. Kiểm trước mỗi PR: `git diff origin/main -- apps/web/test | grep -c '^-[^-]'` phải bằng 0. Brief 34f A1: sửa test đã merge cần review trước merge.
2. Chạy `prettier` từ **gốc repo**, không trong `apps/web` (file sinh `src/generated/openapi.ts`). Sau khi `main` đổi `package.json` chạy `pnpm install --frozen-lockfile` trước `pnpm lint`/`typecheck` (workspace cũ làm lint đỏ giả ở `apps/api`).
3. Subagent review độc lập khi vùng là hiển thị bằng chứng/xác minh/duyệt (luật 4, 6) hoặc lời gọi ra ngoài; PR chạm cổng duyệt gắn `core` (C6 duyệt trước merge, Brief 34f A2).
4. Lệnh kiểm §4 (carry) nằm trong `docs/WORKING_AGREEMENT.md` §4: chạy trên head đã được duyệt; có `MERGE:` thì merge `main`, chờ CI, comment carry rồi mới merge. Merge bằng merge commit, `PUT repos/.../pulls/N/merge -f merge_method=merge -f sha=<head>`.

## Việc kế tiếp (theo thứ tự)

1. **#460 (C1, hai route đọc V1)** hết nháp, chờ C4: khi merge, `GeneratedV1Fits` (cuối `levyrail-api.ts`) đã chốt rằng `ActionStatusV1`/`ActionReceiptV1` khớp kiểu màn hình đọc. **Đừng đổi alias `ActionStatus`/`ActionReceipt` sang kiểu sinh** mà không có phê duyệt: nó làm lỗi biên dịch ở các test đã merge `action-detail.test.tsx`, `cost-table.test.tsx`, `fake-api.test.ts` (xem lỗi bằng cách thử), tức là phải sửa test đã merge (luật 9). Nếu founder duyệt thì làm đúng như mô tả trong PR đó, commit riêng, C6 đối chiếu từng dòng, ghi `docs/escapes.md`.
2. **#560 (C3, luật giữ của dòng cost, #507)** chạm màn hình cost của web: C3 nay giữ cả hai vùng.
3. Test onboarding còn dùng sleep thật ("a tab that is not shown asks nothing…" ở `onboarding.test.tsx`): chuyển sang fake timers là sửa test đã merge, cần founder duyệt (luật 9).
4. Nút kill switch theo từng khoá đã xong (#495). Còn lại: script onboarding Python đi cùng SDK của C3 (sau 8/12); thống nhất `custom.hello` với `http.request` của quickstart khi C1 chốt payload (api-spec §5.1).
5. `turnstile.ts`: `load()` không nhớ promise đang chờ, hai lần gọi đồng thời nạp hai script. Vô hại vì nút gửi bị khoá khi đang gửi; sửa nếu có chỗ gọi song song.
6. `api-keys.test.tsx > the secret is never written to browser storage` đỏ chỉ khi chạy `--no-isolate --sequence.shuffle` (cấu hình không mặc định). Là test đã merge: ghi issue cho người giữ, không tự sửa.
7. Hàng đợi hiện "none" cho site/post null có thể lẫn id thật là "none" (cosmetic; id thật là uuid nên không xảy ra). Bỏ qua.
8. **#464** (SPA fallback và `/public/*` cùng origin): `render.yaml` trên `main` đã có rewrite `/public/*` và `/*` → `/index.html`; chờ C2 (nay giữ deploy) xác nhận khi bật staging rồi đóng.

## Câu hỏi chờ founder

- Duyệt luật 9 cho (a) đổi alias sang kiểu sinh (sửa kiểu dựng trong ba test đã merge, mục 1) và (b) test onboarding dùng fake timers (mục 3)? Hai việc không chặn gì: chốt biên dịch đã giữ an toàn.
