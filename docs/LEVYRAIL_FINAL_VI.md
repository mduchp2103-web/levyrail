# Levyrail — Blueprint final và quy trình triển khai portfolio

**Phiên bản 3.0 · Chốt ngày** 24/11/2026 · **Người sử dụng:** Đức, Claude và ChatGPT/Codex

**Mục tiêu:** Đưa Levyrail lên một URL công khai để người xem có thể mở receipt của một lần đăng WordPress thật, xem ai duyệt, hệ thống đã xác minh gì và chi phí được tính từ đâu. Tiếp tục trên repo TypeScript hiện tại với khoảng 10 giờ làm việc của founder mỗi tuần.

**Dùng file này trong cả hai tab.** Trong repo, đặt bản này tại `docs/LEVYRAIL_FINAL_VI.md` và dùng cùng đường dẫn trong các issue. Bắt đầu bằng **Codex · LEV-001** ở §6. Luồng sản phẩm nằm ở §3, cách xử lý lỗi ở §4–5, phân công và bàn giao ở §6, tiêu chí phát hành ở §7–8.

**Trạng thái tại thời điểm chốt.** Các quyết định dưới đây đã được chốt ở cấp đặc tả. Hai ảnh mô tả repo TypeScript đã có hơn 40 PR, tenant, API key, ledger, idempotency, outbox, webhook và CI. Bằng chứng triển khai cho mỗi mục là đường dẫn code, kết quả test và commit cụ thể do LEV-001 ghi nhận.

## 1. Quyết định triển khai

- **Repo và stack.** Dùng repo TypeScript hiện tại, package manager, API framework, ORM/migration và CI đang có. Dùng PostgreSQL thật. Rà soát và mở rộng primitives hiện có cho tenant, idempotency, append-only ledger và outbox. Bỏ đề xuất tạo repo mới và viết lại bằng Python/FastAPI.
- **Một workflow.** Agent chuẩn bị nội dung và đề xuất đăng lên một WordPress demo do Đức quản lý. Người có quyền duyệt qua web. Worker đăng đúng bản được duyệt. Verifier đọc lại WordPress và thử URL công khai. Receipt nối các bước và chi phí theo ID.
- **Mốc portfolio.** Hoàn thành khi đủ năm điều kiện ở §8. Phỏng vấn, số pilot và khách trả tiền là hoạt động tùy chọn cho giai đoạn thương mại. Loại các cổng đó khỏi tiêu chí hoàn thành portfolio.
- **Phạm vi tính năng.** Ưu tiên action API, một trang duyệt, một receipt, một WordPress adapter và metering cho một model. Telegram là thông báo tùy chọn có link về dashboard. CSV, SDK, client portal đầy đủ, pricing SaaS, accounting integrations, token và thanh toán để sau.
- **Phần thuế cũ.** Chuyển phần tax engine cũ đã được tách khỏi runtime sang `archive/` qua PR riêng. Kiểm tra dependencies, route và job trước khi di chuyển. Giữ lịch sử Git, migrations đã chạy và dữ liệu đang tồn tại. README tiếng Anh ghi lý do pivot từ tax tooling sang action control và link đến archive. Portfolio hiển thị usage/cost receipt.

## 2. Tám điểm đã chốt cách sửa và bằng chứng cần có trong repo

| ID | Mức | Vị trí V1 | Việc cần sửa | Bằng chứng hoàn thành |
|---|---|---|---|---|
| F01 | Nghiêm trọng | §3, §6–7 | Tách quyết định duyệt, quá trình thực thi, kết quả xác minh và đối soát chi phí. Định nghĩa nhánh timeout, hủy, từ chối, hết hạn và xác minh lại sau khi kết thúc luồng chính. | Một action có thể đã đăng, URL chưa xác minh và phí đang chờ. Cả ba trạng thái còn nguyên trong receipt. |
| F02 | Nghiêm trọng | §3–4, §9 | Dispatch lên post ID đã có. Ghi attempt trước khi gọi CMS. Nếu mất phản hồi sau khi gọi, đối soát chính post đó và dừng mọi publish retry tự động cho attempt chưa rõ. | Test CMS đã ghi nhưng mất phản hồi. Worker khởi động lại, đọc được bài và không gửi lần publish thứ hai. |
| F03 | Nghiêm trọng | §3, §6–8 | Server tính trần chi phí cho thao tác model được kiểm soát. Giữ chỗ atomically, ghi usage đúng một lần, phân biệt số tính từ usage với số provider đã đối soát. Quy định vòng đời giữ chỗ. | Các request đồng thời với ngân sách chỉ đủ một call có tối đa một call được cấp. Một reservation đang chờ approval được giải phóng đúng một lần khi hết hạn nếu chưa phát sinh chi phí. |
| F04 | Cao | §3–4, §7 | Duyệt snapshot của đúng site, post và nội dung. Kiểm snapshot và bản nháp ngay trước dispatch. Verifier ghi bằng chứng cho reachability và lần đọc lại nội dung. | Sửa draft hoặc target sau duyệt thì action cũ dừng. Receipt chỉ hiện mức xác minh mà bằng chứng hỗ trợ. |
| F05 | Cao | §5–7, §15 | Chốt tenant scope, ràng buộc DB, phạm vi idempotency và transaction ledger/outbox từ LEV-001. | Fixture hai tenant bị cô lập ở action, approval và receipt. Cùng key khác payload trả conflict. Rollback không để lại job hoặc event mồ côi. |
| F06 | Vừa | §2 và §4 | Thống nhất dashboard là nơi xác thực và ra quyết định. Telegram chỉ gửi link khi triển khai kênh này. | Luồng chính hoàn chỉnh trên web và mỗi decision có approver identity trong ledger. |
| F07 | Cao | §10–11 | Tách mốc chạy end-to-end trên staging khỏi mốc portfolio công khai. Để closed beta và bán hàng ngoài lịch phát hành này. | Public demo, WordPress thật, README/video, test và CI là năm đầu ra được kiểm tra. |
| F08 | Cao | §5, §12–13, §16 | Thay hướng dẫn greenfield bằng kiểm kê và tái sử dụng repo TypeScript. Chia Claude viết implementation và Codex review/test độc lập. | Ticket đầu có commit SHA, lệnh CI, sơ đồ module thực có, bản đồ phần tái sử dụng và owner cho từng nhóm file. |

Phần cạnh tranh của V1 vẫn là giả thuyết thương mại. Case study portfolio chỉ mô tả những gì chứng minh được qua bản chạy và receipt.

## 3. Workflow chuẩn từ yêu cầu đến receipt

**Chuẩn bị môi trường một lần.** Đức cấu hình một site WordPress dành riêng cho demo, một tài khoản kỹ thuật có quyền publish và một nhóm bản nháp trống có post ID đã biết. Mỗi lần chạy nhận riêng một draft. Chỉ adapter có quyền sửa các draft đã cấp trong lúc workflow hoạt động. Cách này giữ được cùng một ID khi CMS mất phản hồi và bỏ bước tạo bài thủ công giữa buổi demo.

| Bước | Ai thực hiện | Điều kiện và kết quả |
|---|---|---|
| 1. Mở lần chạy | Agent → API | Xác thực key và scope. Với một idempotency key mới, tạo một `workflow_id` và cấp một draft thuộc đúng site/client. Replay hợp lệ trả lại lần chạy đã có. Hết draft thì dừng trước khi gọi model. |
| 2. Tạo nội dung | Model gateway | Ghi operation tạo nội dung, giữ ngân sách theo cận trên do server tính, rồi gọi model. Lưu tiêu đề, nội dung, request ID và usage theo operation. Nếu chưa rõ provider đã xử lý chưa, đánh dấu chờ đối soát và giữ phần ngân sách còn rủi ro. |
| 3. Đề xuất đăng | Agent → API | Tạo action `cms.publish_post`. Server đọc post đích còn ở trạng thái draft, ghi dấu phiên bản hiện tại của draft và khóa snapshot của **nội dung sắp đăng**. Gắn cả hai với site, post ID, người yêu cầu và thời hạn. |
| 4. Duyệt | Client approver trên dashboard | Xem đúng snapshot, site và post ID. Approve hợp lệ tạo event và job trong cùng transaction. Reject/hết hạn sẽ dừng publish. Chi phí tạo nội dung ở bước 2 vẫn có trên receipt. |
| 5. Đăng | Worker → WordPress | Kiểm lại quyền, approval, digest snapshot và dấu phiên bản của draft gốc. Nếu còn hợp lệ, claim đúng một attempt rồi update post ID đó với chính nội dung đã duyệt và trạng thái publish. Tắt retry tự động cho request ghi ở cả HTTP client và worker. |
| 6. Xác minh | Verifier | Qua một lần đọc mới, kiểm site, post ID, trạng thái publish và nội dung CMS với snapshot. Truy cập permalink khi chưa đăng nhập và kiểm dấu nhận diện đúng bài. Lưu từng kết quả cùng thời điểm. Mất phản hồi ở bước 5 sẽ đi qua nhánh đối soát chỉ đọc ở §4. |
| 7. Xuất receipt | API → dashboard | Liên kết quyết định duyệt, execution, evidence và từng dòng phí theo `workflow_id`. Người có quyền xem lịch sử đầy đủ. Public demo dùng bản rút gọn của một lần chạy có thật. |

**Quy ước so nội dung.** Demo dùng tiêu đề và thân bài văn bản đơn giản. Adapter phiên bản đầu chuẩn hóa Unicode NFC và xuống dòng LF cho cả snapshot lẫn dữ liệu CMS trước khi băm. Đối chiếu trường nội dung nguồn của WordPress bằng quyền đọc phù hợp. HTML giao diện có kiểm tra nhận diện bài riêng. Nếu dữ liệu đọc lại không đủ để so thì đánh dấu `UNKNOWN`. Khi có bằng chứng sai bài hoặc sai nội dung thì đánh dấu `FAILED`. Chỉ ghi `VERIFIED` khi cả hai phép kiểm đạt.

**Ví dụ nghiệm thu.** Agent đã tạo nội dung và có usage. Người duyệt bấm đăng, WordPress ghi bài nhưng phản hồi bị mất. Lúc này receipt phải hiển thị execution `UNKNOWN` và cost `METERED` cho lần tạo nội dung. Worker phục hồi bằng cách đọc đúng post ID. Nếu bài và permalink khớp, receipt được bổ sung execution `SUCCEEDED` và verification `VERIFIED`. Nhật ký có một lần gửi publish và một dòng phí model.

Tài liệu WordPress REST API quy định thao tác cập nhật và đọc một bài theo post ID. Tài liệu repo cần ghi đúng chuẩn hóa đã dùng để so nội dung WordPress. [WordPress REST API — Posts](https://developer.wordpress.org/rest-api/reference/posts/)

## 4. Hợp đồng trạng thái và phục hồi

### 4.1 Trạng thái cần lưu

| Trục | Giá trị cho bản demo |
|---|---|
| `authorization_status` | `PENDING`, `AUTHORIZED`, `DENIED`, `REJECTED`, `EXPIRED`, `CANCELLED`, `INVALIDATED` |
| `execution_status` | `NOT_STARTED`, `QUEUED`, `DISPATCHING`, `SUCCEEDED`, `FAILED`, `UNKNOWN` |
| `verification_status` | `NOT_CHECKED`, `VERIFIED`, `FAILED`, `UNKNOWN` |
| `cost_status` | `NOT_APPLICABLE`, `RESERVED`, `PENDING`, `METERED`, `RECONCILED`, `RELEASED` |

Ba trục đầu mô tả action publish. Trục chi phí áp dụng cho từng operation, để phí generation và phí publish có thể khác trạng thái. `UNKNOWN` sau dispatch tiếp tục giữ quyền đối soát trên đúng site/post. Các nhánh bị chặn trước dispatch kết thúc với execution `NOT_STARTED` hoặc chuyển từ `QUEUED` về `NOT_STARTED` cùng lý do trong ledger. Chỉ ghi `closed_at` khi execution đã có kết luận cuối hoặc action đã kết thúc trước dispatch. Nếu repo đã có enum hoặc API công khai tương đương, LEV-001 ghi mapping và chiến lược tương thích. Receipt đã đóng vẫn nhận event xác minh hoặc đối soát có thời điểm và nguồn riêng. Dashboard hiển thị trạng thái mới nhất cùng lịch sử.

### 4.2 Quy tắc chuyển trạng thái

| Sự kiện | Kết quả bắt buộc |
|---|---|
| Policy deny, approver reject, hết hạn, hoặc hủy thắng race với worker | Dừng dispatch. Giải phóng phần giữ chỗ chưa tiêu đúng một lần. Giữ usage thực tế đã phát sinh ở bước khác. Khi hủy, chỉ chấp nhận trước lúc claim dispatch. |
| Approve hợp lệ | Cập nhật authorization và ghi event/job bền vững trong một giao dịch. Worker kiểm lại scope, chính sách áp dụng, expiry và intent trước điểm commit dispatch. |
| Snapshot, target hoặc phiên bản draft khác với dữ liệu đã duyệt | Đánh dấu `INVALIDATED`, lưu lý do, dừng publish. Tạo proposal và approval mới nếu muốn tiếp tục. |
| CMS trả kết quả thành công rõ ràng | `execution_status=SUCCEEDED`. Chạy verifier độc lập để quyết định `verification_status`. |
| CMS trả lỗi chắc chắn chưa ghi | `execution_status=FAILED`, ghi phân loại lỗi. Bản demo đưa tác vụ thực thi lại qua một quyết định vận hành có ghi nhận. |
| Timeout, phản hồi mơ hồ hoặc worker mất giữa dispatch | `execution_status=UNKNOWN` khi attempt quá hạn hoặc phát hiện mất kết quả. Lần recovery chỉ đọc lại WordPress. Nếu đã publish đúng target/snapshot thì ghi đối soát và tiếp tục verify. Nếu còn mơ hồ thì giữ `UNKNOWN` và hiển thị việc cần kiểm tra thủ công. |
| Verifier chạy lại hoặc usage đến muộn | Append event và cập nhật phần liên quan. Verify retry chỉ đọc. Ledger giữ dấu thời điểm, nguồn dữ liệu và khoản điều chỉnh. |

Mỗi attempt publish có ID bền vững. Outbox delivery lặp lại có thể chạy read/reconciliation, còn state transition và giới hạn duy nhất trên attempt phải chặn lần gửi lặp. Mỗi site/post chỉ có một publish action đang hoạt động. Nếu timeout sau lúc đã claim, bản demo chấp nhận phải kiểm tra thủ công khi không thể kết luận. Không tự xóa bài hoặc tự gửi publish lại. Đây là quy tắc phục hồi từ góc độ Levyrail, với các hiệu ứng plugin WordPress nằm ngoài transaction DB của ứng dụng. [AWS Prescriptive Guidance — Transactional outbox](https://docs.aws.amazon.com/prescriptive-guidance/latest/cloud-design-patterns/transactional-outbox.html)

## 5. Hợp đồng dữ liệu, quyền và chi phí

### 5.1 Tenant, approval và API

- Xác định `org_id`, `client_id` và agent từ credential và quyền đã cấp. Giá trị gửi trong request chỉ là mục tiêu để đối chiếu quyền. Kiểm tài nguyên con và tài nguyên cha cùng phạm vi ở cả read, write, worker và evidence. Dùng foreign key nhiều cột hoặc ràng buộc tương đương theo schema hiện có. [PostgreSQL — Constraints](https://www.postgresql.org/docs/current/ddl-constraints.html)
- Hash nội dung chuẩn hóa theo schema có version. Bao gồm action type, org/client/agent, site ID, post ID, dấu phiên bản draft gốc, tiêu đề, nội dung sắp đăng và expiry. Dashboard render từ snapshot mà worker sẽ dùng. Nếu tạo receipt public, xuất projection của một action đã chọn với trường cho phép công khai.
- Ràng buộc idempotency theo principal đã xác thực và operation trong tenant. Cùng key/cùng payload chuẩn hóa trả lại cùng resource. Cùng key/khác payload trả lỗi conflict. Fingerprint theo input ổn định, bỏ ID/expiry do server tự sinh. Việc đổi scope lưu key cần xem xét hợp đồng hiện có và migration.
- Ledger ghi event append-only. Chuyển trạng thái, event và bản ghi outbox tương ứng phải cùng commit. Tránh gửi lại request model có kết quả chưa rõ sau khi worker restart. Đối soát theo request ID nếu có và chuyển xử lý thủ công nếu bằng chứng còn thiếu. Dùng unique constraint phù hợp để chống quyết định duyệt lặp, xử lý job lặp và usage lặp. Ghi actor, timestamp, action ID và sequence cho audit.
- Dùng route và chuẩn lỗi hiện có. Đặc tả tối thiểu bao gồm propose action, đọc trạng thái/receipt, duyệt/từ chối, hủy trước dispatch và yêu cầu re-verify có quyền. Ghi phiên bản OpenAPI hoặc cập nhật hợp đồng hiện có trước khi đổi client.

### 5.2 Quy tắc ngân sách và hiển thị chi phí

- **Phạm vi:** Một model, một biểu giá, một đồng tiền và một ngân sách theo client cho bản demo. Backend thông qua budget gate trước khi gọi model. Giới hạn loại request, lượng input và output để có cận trên theo bảng giá và các hạng mục bật trong demo. Bất kỳ mức ước tính từ agent chỉ dùng để tham khảo.
- **Giữ chỗ:** Cùng một giao dịch, áp dụng điều kiện chi phí đã ghi cộng tổng giữ chỗ còn hiệu lực cộng reservation mới không vượt limit. Dùng đơn vị nguyên đủ nhỏ để lưu chi phí dưới một cent. Làm tròn lên khi tính trần và chỉ làm tròn theo quy tắc hiển thị ở UI. Nếu không tính được cận trên đáng tin, chặn lượt phát sinh phí theo chế độ hard cap.
- **Chốt phí:** Sử dụng usage do provider trả về, request ID và phiên bản bảng giá. Ghi usage và settlement idempotent. Kết quả metering hiển thị là “tính từ usage provider”. Chỉ dùng nhãn “đã đối soát” khi có nguồn billing phù hợp và nói rõ cấp đối soát, chẳng hạn theo project/kỳ. Nếu phí theo action chưa xác định được thì hiển thị “đang chờ”, không quy về 0. [OpenAI — Reviewing API usage and costs](https://help.openai.com/en/articles/10478918-reviewing-api-usage-and-costs)
- **Giải phóng và ngoại lệ:** Khi deny, reject, cancel hoặc expire, release đúng một lần phần chắc chắn chưa tiêu. Nếu request có thể đã phát sinh phí, giữ trạng thái chờ đối soát và giữ phần dự phòng cho tới khi xử lý được. Ghi mọi khoản đã phát sinh dù action publish thất bại. Nếu phí thực tế vượt cận trên, ghi đủ, đánh dấu vượt dự toán và chặn lượt phát sinh phí mới trong phạm vi ảnh hưởng cho tới khi xử lý.
- **Thời điểm giữ chỗ:** Generation giữ chỗ trước khi gọi model. Một action có phí cần approval giữ chỗ trước khi chờ duyệt theo cùng hợp đồng. Với publish demo không có phí theo lượt, kiểm nhánh hết hạn giữ chỗ dương bằng adapter có phí cố định trong fixture. Receipt công khai vẫn dùng dữ liệu thật.
- **Nội dung receipt:** Dòng phí AI generation liên kết với publish qua `workflow_id`. Nếu WordPress demo không có phí biên riêng cho lần publish, ghi “không tính phí theo lần đăng”; hosting là chi phí ngoài phạm vi receipt theo action. Receipt ghi rõ các chi phí nằm trong phạm vi báo cáo.

## 6. Workflow chuẩn cho Đức, Claude và Codex

| Thứ tự | Chủ việc | Hành động và điểm bàn giao |
|---|---|---|
| 1 · Kiểm kê một lần | Codex | Mở repo hiện tại, đọc hướng dẫn repo, ghi branch/base SHA và lệnh test thật. Với F01–F08 đánh dấu “đã có / thiếu / chưa kiểm chứng”, dẫn file, test hoặc CI. Trả báo cáo LEV-001 để Claude dùng. |
| 2 · Nhận ticket | Claude | Đọc báo cáo và issue, chốt phần tái sử dụng, phạm vi file và test nghiệm thu. Với LEV-001, viết ADR mô tả hợp đồng đã ánh xạ vào repo. Với ticket tiếp theo, triển khai thay đổi trên nhánh riêng. |
| 3 · Bàn giao PR | Claude → Codex | Ghi ID ticket, base/head SHA, file đã đổi, migration nếu có, lệnh và kết quả test, ca còn thiếu. Gắn từng thay đổi với F-ID tương ứng. |
| 4 · Review và sửa | Codex → Claude | Codex đọc diff, chạy test và bổ sung regression tests trong file đã phân công. Mỗi finding có mức độ, vị trí và kết quả mong đợi. Claude sửa source, cập nhật head SHA. Codex kiểm lại finding trên head mới. |
| 5 · Merge và triển khai | Đức | Merge khi các test thuộc ticket đạt và finding chặn merge đã xử lý. Sau LEV-005, deploy đúng release SHA, chạy smoke thật và ghi bằng chứng §8. |

Sau LEV-001, hai AI làm việc trên cùng hợp đồng đã chốt. Khi có thay đổi API, schema hoặc ý nghĩa receipt, ghi quyết định vào ADR của repo và cập nhật ticket trước khi bàn giao.

### Backlog theo thứ tự thực hiện

| Ticket | Claude triển khai | Codex review và kiểm thử | Kết quả |
|---|---|---|---|
| LEV-001 | Từ báo cáo kiểm kê của Codex, viết ADR và mapping vào schema/API đang có. | Mở ticket bằng kiểm kê repo, baseline và ma trận test. Sau đó review ADR của Claude. | Có quyết định cho F01/F05, có baseline CI và biết chính xác phần cần sửa. |
| LEV-002 | Trạng thái action, snapshot, approval, audit và outbox. | Test intent thay đổi, hủy cạnh tranh với worker, approval hết hạn và tenant scope bằng fixture. | Kết thúc phần approval/scope của F01/F04/F05/F06. |
| LEV-003 | WordPress adapter, attempt recovery, verifier và UI cho kết quả. | Fake CMS theo hợp đồng, test mất phản hồi và test verify độc lập. Chạy smoke trên site demo được cấp quyền. | Hoàn thành F02 và bằng chứng verification của F04. |
| LEV-004 | Budget gate cho model, reservation/settlement và cost trên receipt. | Test giao dịch đồng thời, budget exceeded, usage lặp/trễ và chi phí đã phát sinh trước khi hủy publish. | Hoàn thành F03. |
| LEV-005 | Kết nối dashboard, public receipt và cấu hình deploy. Chuyển phần thuế đã tách runtime vào archive trong PR riêng. | Review PR, chạy hồi quy/smoke, đối chiếu năm điều kiện phát hành. | Demo live và release evidence cho F07/F08. |

**Quy tắc giao việc.** Claude sở hữu source implementation và unit tests gắn với module. Codex review từ SHA được pin và chỉ sửa file test/fixture độc lập được giao trong issue. Một module có một người sửa tại một thời điểm. Nếu test cần thay đổi source hoặc trùng file, Codex ghi finding và test case vào PR handoff, Claude sửa source. Founder giữ quyền duyệt merge, deploy và quản lý credentials. Mỗi PR ghi phạm vi, lệnh test, kết quả, ảnh hưởng schema và rủi ro còn mở.

### Prompt cho Claude

```text
Read docs/LEVYRAIL_FINAL_VI.md and the LEV-001 repository inventory from Codex.
For LEV-001, turn the inventory into an ADR that maps the state, tenant,
idempotency and outbox contracts to the existing code. For later tickets,
confirm the base commit and implement only the assigned scope. Use one scoped
PR for the assigned implementation and report its tests. Preserve compatibility
with existing callers and stored data. Keep archive changes in a separate PR.
```

### Prompt cho Codex

```text
For LEV-001, inspect the current TypeScript repository first. Report the base SHA,
CI evidence, reusable code, and gaps for F01 to F08. Hand the inventory to Claude.
For subsequent tickets, review the assigned PR against the final blueprint at the pinned
base and head commits. Confirm tenant scope, approval binding, WordPress timeout
recovery and budget semantics where applicable. Write regression tests with
controlled fixtures in the assigned test files. Return severity, file reference,
expected versus observed behavior, and test results. Route source changes to
Claude through the PR handoff.
```

## 7. Ma trận nghiệm thu kỹ thuật

| Ca kiểm thử | Kỳ vọng |
|---|---|
| Luồng chính trên WordPress demo | Agent đề xuất, người có quyền duyệt, một bài đúng post ID lên public, receipt có bằng chứng và usage của request thật. |
| Hai request mở cùng một workflow | Replay nhận lại cùng workflow, draft và operation generation. Một lượt model hợp lệ và một dòng phí. |
| Payload, draft hoặc target đổi sau duyệt | Worker không publish theo approval cũ. Receipt giải thích vì sao phải duyệt lại. |
| Hai request đồng thời tại ngưỡng budget | Chỉ request có reservation hợp lệ vào model gateway. Số giữ chỗ và phí đã ghi trong giới hạn cho bài test. |
| Cùng idempotency key | Cùng payload trả cùng action. Khác payload trả conflict. Job delivery lặp không tạo attempt publish thứ hai. |
| CMS đã publish nhưng timeout hoặc worker khởi động lại | Worker đọc lại post ID, ghi evidence và hoàn tất xác minh khi đủ bằng chứng. Bộ đếm mutating publish của fixture vẫn là một. |
| Approval hết hạn khi còn giữ chỗ | Không dispatch sau khi hết hạn. Release đúng một lần phần chưa tiêu. Nếu model đã tính phí ở bước trước thì usage vẫn có trong receipt. |
| Tenant A có ID tài nguyên của tenant B | Action, approval, receipt và evidence chỉ được truy cập trong đúng scope. Test cả đường đọc API và worker có fixture hai tenant. |
| Publication response thành công, verifier thấy trang lỗi hoặc nội dung khác | Execution và verification vẫn hiển thị độc lập. Verify retry không gửi publish. |
| Usage đến muộn, trùng, hoặc phí cao hơn reservation | Kết quả pending được cập nhật từ nguồn thật, không cộng trùng. Overage được ghi nhận và áp dụng quy tắc tại §5.2. |
| Rollback sau chuyển trạng thái giữa giao dịch | Không có state, event hoặc outbox record tồn tại riêng lẻ từ giao dịch đã rollback. |

CI chạy các case có fixture cục bộ và PostgreSQL test. Smoke trên WordPress thật dùng site demo, nội dung tổng hợp và tài khoản riêng. Ghi ngày, commit SHA, lệnh test, trạng thái CI và URL làm bằng chứng. Dùng allowlist host của WordPress, kiểm redirect và bảo vệ credentials của account demo ở server.

## 8. Mốc portfolio và lịch thực hiện

### Năm điều kiện phát hành

- [ ] **URL demo công khai.** API và dashboard deploy thật, dùng PostgreSQL thật. Người xem mở được public receipt và link bài mẫu. Tài khoản vận hành mới được publish.
- [ ] **Một luồng WordPress thật.** Có agent proposal, người duyệt trên dashboard, bài live, xác minh URL và receipt có chi phí truy về nguồn usage.
- [ ] **README tiếng Anh, sơ đồ và video khoảng hai phút.** README ghi run/test commands, kiến trúc, link demo, giới hạn xác minh và lý do phần thuế nằm trong archive. Video mở bằng luồng thành công, đi qua receipt, rồi minh họa một ca lỗi và đường dẫn CI.
- [ ] **Test lỗi chạy được.** Tối thiểu có sửa nội dung sau duyệt, vượt ngân sách, gửi trùng và đọc chéo tenant. Thêm timeout sau khi CMS đã ghi và expiry khi còn reservation theo §7.
- [ ] **CI xanh và PR rõ ràng.** Chốt đúng release SHA, link CI và các PR tạo nên workflow để người xem lần lại thay đổi.

### Lịch mục tiêu với 10 giờ mỗi tuần

| Mốc | Cửa sổ dự kiến | Điều kiện nghiệm thu |
|---|---|---|
| Kiểm kê và chốt hợp đồng | Tuần 1 | LEV-001 có SHA, baseline CI, sơ đồ repo, phạm vi file và ADR. |
| Staging end-to-end | Tuần 2–8 | Approval, WordPress thật, verifier và metering chạy nối tiếp trên môi trường staging. Các ca lỗi chính có test. |
| Portfolio công khai | Tuần 9–12 | Đủ năm điều kiện trên. Nếu thiếu thời gian, lùi CSV, Telegram và portal mở rộng. |
| Closed beta thương mại | Mốc riêng nếu mở lại mục tiêu kinh doanh | Xác định yêu cầu vận hành theo khách thật và kiểm chứng nhu cầu ở thời điểm đó. |

**Việc tuần đầu.** Pin commit hiện tại. Chạy CI baseline. Chỉ ra file và test đã có cho tenant, ledger, idempotency và outbox. Chốt cách tái sử dụng chúng cùng approval snapshot, state machine và test ownership. Xác định một site WordPress demo do Đức kiểm soát. Giao LEV-002 sau khi có hợp đồng dữ liệu và các ca nghiệm thu tương ứng.

## 9. Nguồn và cách ghi bằng chứng phát hành

Blueprint V1, bản V2 đã cập nhật và hai ảnh đính kèm là nguồn cho quyết định portfolio, repo TypeScript, phân vai và archive. Các nguồn kỹ thuật tại §3–5 giải thích hành vi WordPress, PostgreSQL, outbox và cách đọc usage. Lịch trên là ước lượng với giả định các nền tảng trong repo hoạt động như mô tả. Cập nhật lịch sau khi kiểm kê LEV-001 và dùng link CI, PR, demo và WordPress làm bằng chứng phát hành.
