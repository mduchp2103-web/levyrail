# Mẫu lỗi đã bắt trong review

Mục 24 của bảng cũ trong `docs/escapes.md` (chuyển nguyên văn, 03/12/2026).

| Cột       | Nội dung                                                                                                                                                                       |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Mẫu       | Schema của một tài liệu nhiều trục (receipt) chỉ kiểm trạng thái cuối, không kiểm từng bước chuyển → nhận một dòng thời gian gửi lại sau UNKNOWN, thực thi trước khi duyệt     |
| Ở đâu     | LEV-014 #394 (30/11, C4)                                                                                                                                                       |
| Cách kiểm | Phát lại các trục theo `seq`, kiểm mỗi bước chuyển với đồ thị của migration (nguồn, actor) và với trạng thái của các trục kia lúc đó; số attempt khớp số lần vào `DISPATCHING` |
