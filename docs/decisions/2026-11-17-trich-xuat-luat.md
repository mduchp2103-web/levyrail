# 2026-11-17 – Trích xuất luật thành câu trả lời có trích dẫn

## Quyết định

1. **Chỉ trích dẫn bản chụp đã pin.** `pnpm knowledge:pin <source-id>` chép bản văn bản của bản chụp mới nhất vào `knowledge/snapshots/<source-id>/<text_sha256>.txt` và commit vào repo, để mọi phiên đều thấy cùng một văn bản. File đã pin không bao giờ bị ghi đè.
2. **Trích dẫn phải nguyên văn và máy kiểm được.** `knowledge:verify-run` tìm từng `quote` (tối đa 300 ký tự) trong đúng bản chụp đã pin của đúng nguồn. Chỉ chuẩn hoá khoảng trắng; chữ hoa thường, dấu câu và dấu tiếng Ba Lan phải khớp.
3. **Hai lần trích xuất độc lập cho mỗi nước** (lần A, lần B, ở hai phiên khác nhau, lần sau không được đọc file của lần trước). `knowledge:compare` so từng câu theo kiểu: số so chính xác bằng phân số; enum, boolean, ngày so đúng từng ký tự; danh sách so như tập hợp; văn bản chỉ `agree` khi giống hệt sau khi chuẩn hoá khoảng trắng, còn lại là `needs_adjudication`.
4. **Lệch thì phân xử bằng lần thứ ba** (`knowledge:pack-adjudicate`), đọc lại đúng các đoạn được trích. Phân xử được phép kết luận `unresolved` để người duyệt.
5. **Hồ sơ luôn sinh ra ở trạng thái `draft`.** Chỉ `knowledge:activate` mới chuyển sang `active`, sau khi kiểm: đủ câu áp dụng, mỗi câu có hai lần trích xuất, không câu nào chỉ dựa vào nguồn bậc 4, mọi trích dẫn đều kiểm được.
6. **Cùng một định dạng cho người làm và máy làm.** Hiện chưa có credit API, nên lần trích xuất do chính một phiên Claude Code làm theo "gói công việc" (`SessionExtractor`). Từ tháng 12 sẽ dùng `ApiExtractor` (Anthropic SDK, model `claude-opus-5-5`, giới hạn chi phí mỗi lần chạy trong `knowledge/extractor.yaml`, khoá `ANTHROPIC_API_KEY` từ biến môi trường). Hai cách ghi ra cùng một định dạng file lần chạy. `ApiExtractor` không chạy trong CI.
7. **Hướng dẫn trích xuất có số phiên bản** (`knowledge/prompts/extract.md`, `extract-v1`; `adjudicate.md`, `adjudicate-v1`). Mỗi file lần chạy ghi lại phiên bản đã dùng.

## Lý do

Một câu trả lời thuế sai còn tệ hơn không có câu trả lời. Trích dẫn nguyên văn và kiểm được bằng máy, cộng với hai lần trích xuất độc lập, giúp bắt cả lỗi "bịa" lẫn lỗi đọc nhầm, trước khi hồ sơ được dùng cho máy thuế.
