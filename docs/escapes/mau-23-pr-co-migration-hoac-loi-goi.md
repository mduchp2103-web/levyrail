# Mẫu lỗi đã bắt trong review

Mục 23 của bảng cũ trong `docs/escapes.md` (chuyển nguyên văn, 03/12/2026).

| Cột       | Nội dung                                                                                                                                                      |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Mẫu       | PR có migration hoặc lời gọi ghi ra ngoài mà thiếu nhãn `core`, nên thiếu subagent R1 và đi nhầm cổng                                                         |
| Ở đâu     | #334, #344, #347, #352 (30/11, C4 gắn nhãn)                                                                                                                   |
| Cách kiểm | Checklist §0: nhãn `core` khi diff chạm migration, `packages/db`, worker, tiền, auth/tenant hoặc **bất kỳ lời gọi ra ngoài nào** (kể cả adapter gọi qua port) |
