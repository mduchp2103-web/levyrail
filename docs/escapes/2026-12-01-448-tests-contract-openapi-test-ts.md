# Sửa test đã có, được phép (luật 9)

Mục 13 của bảng cũ trong `docs/escapes.md` (chuyển nguyên văn, 03/12/2026).

| Cột                | Nội dung                                                                                                                                                                                                                                            |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ngày               | 1/12/2026                                                                                                                                                                                                                                           |
| PR, commit         | #448, `5129542`                                                                                                                                                                                                                                     |
| Cho phép           | #278 1/12 09:20 mục 2 (C3)                                                                                                                                                                                                                          |
| Test               | `tests/contract/openapi.test.ts` › "holds every amount as an integer string, never a JSON number"                                                                                                                                                   |
| Thay đổi           | `*_micros`: đúng một pattern `^-?[0-9]+$` → `type` vẫn phải là `string` và pattern thuộc bốn chuỗi xin ở 7298005540 (ba pattern chặt của biên lai v1 + pattern cũ); tên-giống-tiền miễn đúng `UsageResponse.remaining` (số action, không phải tiền) |
| Đối chiếu của cổng | C4: 1 file, +15/−3; cả bốn pattern chỉ nhận số nguyên, thiếu `pattern` → đỏ (chặt hơn trước); nhánh cấm `number`/`integer` giữ nguyên ✅                                                                                                            |
