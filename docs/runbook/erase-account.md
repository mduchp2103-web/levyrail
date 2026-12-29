# Runbook: xoá tài khoản của một khách theo yêu cầu (LEV-010)

Trạng thái: bản nháp của C2, 8/12/2026. Maintainer (hoặc người maintainer chỉ định) chạy trên máy của mình. Nền: `docs/lev-010/spec-erasure.md`
(§6 lệnh, §7 sao lưu), ADR-010, hàm `erase_account()` (migration 0068). Không phải tư vấn pháp lý; chữ trên trang công khai là việc của maintainer.

Lệnh: `infra/ops/erase-account.sh`. Cần `MIGRATION_DATABASE_URL` (địa chỉ của **chủ** database) trong môi trường của lệnh đó, cùng dạng với
`infra/ops/account-lock.sh`. Không dán địa chỉ này vào chat hay vào dòng lệnh.

## Cam kết với khách

Trả lời trong **30 ngày** kể từ khi nhận yêu cầu (GDPR Điều 12(3)). Không hứa con số ngắn hơn trong văn bản công khai.

## Các bước

1. **Xác minh người hỏi.** Chỉ nhận yêu cầu từ **địa chỉ e-mail đã đăng ký** của tài khoản. Từ địa chỉ khác: gửi một liên kết xác nhận
   tới địa chỉ đã đăng ký và chỉ xử lý sau khi khách bấm liên kết đó. Không hỏi giấy tờ hay ảnh (quyết định D2 của maintainer).
2. **Ghi yêu cầu** vào sổ yêu cầu của maintainer (ngoài database): ngày nhận, người hỏi, `person id` (bước 3). Sổ này còn dùng sau khi **khôi phục**
   database từ bản sao lưu (bước 8).
3. **Tìm người.** Địa chỉ không nằm trên dòng lệnh: đưa qua đầu vào chuẩn.

   ```bash
   printf '%s\n' "địa-chỉ-e-mail-của-khách" | infra/ops/erase-account.sh --find-email -
   ```

   Lệnh in một dòng `person=<id> orgs=<id,...>` và không in gì khác. `orgs` là các **gốc** của tập bị xoá: org có user của người đó và, với người đã tự đăng ký, cả **org tài khoản** ở trên workspace của họ (từ migration 0108). "no such person" nghĩa là địa chỉ không có (hoặc đã xoá).

4. **Khoá tài khoản** (khách không dùng được nữa; hàm xoá từ chối tài khoản chưa khoá). Dùng `orgs` ở bước 3, **gồm cả org tài khoản** (mỗi org một lần; khoá một gốc là khoá luôn các org con của nó). **Chạy lại `--find-email` ngay trước khi khoá**: giữa bước 3 và 4 có thể cách nhau nhiều ngày, và nếu có người khác vừa vào tài khoản đó thì danh sách `orgs` đã đổi. **Trước khi khoá, chạy thử bước 5 một lần**: nếu nó báo `refused_shared_account` thì **đừng khoá** (tài khoản có người khác dùng chung; khoá sẽ khoá luôn họ); ghi vào sổ và hỏi C1:

   ```bash
   infra/ops/account-lock.sh lock <ORG_ID> "<tên-người-làm>" "yêu cầu xoá, sổ yêu cầu <số>"
   ```

5. **Chạy thử** (không đổi gì):

   ```bash
   infra/ops/erase-account.sh --person <PERSON_ID> --by "<tên-người-làm>" --reason "yêu cầu xoá <số>"
   ```

   Lệnh in số dòng sẽ đổi theo từng loại dữ liệu và `dry run: nothing changed.` Đọc kết quả cho maintainer xem trước khi làm tiếp.

   `--by` và `--reason` được lưu vĩnh viễn cùng yêu cầu và nhật ký, việc xoá không xoá chúng: không viết địa chỉ e-mail vào đó (cả hai lệnh này và `account-lock.sh` ở bước 4 từ chối dấu `@`); ở `--reason` chỉ ghi số yêu cầu.

6. **Xoá thật**, cùng lệnh thêm `--execute`:

   ```bash
   infra/ops/erase-account.sh --person <PERSON_ID> --by "<tên-người-làm>" --reason "yêu cầu xoá <số>" --execute
   ```

   Lệnh khoá tài khoản trước (nếu chưa), xoá, rồi in số dòng theo loại và `erasure_requests id`. Ghi id đó vào sổ yêu cầu.

7. **Trả lời khách** trong 30 ngày: đã xoá tài khoản và dữ liệu của tài khoản đó trong database; **không** hứa về bản sao lưu (hết hạn
   theo thời hạn của gói database, xem bước 8) hay về bản sao ở bên thứ ba (nhà cung cấp mô hình, WordPress của khách).
8. **Sau mỗi lần khôi phục database từ bản sao lưu**: trước khi mở lại dịch vụ, chạy lại bước 6 cho **mọi** yêu cầu trong sổ có ngày sau thời
   điểm của bản sao lưu (bảng `erasure_requests` chỉ còn nếu nó có trong bản sao lưu).

## Khi lệnh từ chối (mã thoát 3)

Một dòng `erase-account: refused: <mã>`; hàm không đổi gì. Ghi dòng đó vào sổ yêu cầu (hàm không tự ghi được điều nó đã huỷ).

| Mã                       | Nghĩa                                                                                          | Việc làm                                                                                                                         |
| ------------------------ | ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `no_such_person`         | không có người đó                                                                              | kiểm lại `person id` ở bước 3                                                                                                    |
| `account_not_locked`     | tài khoản chưa khoá (chạy thử không tự khoá)                                                   | khoá các gốc mà `--find-email` in ra, kể cả org tài khoản; làm bước 4                                                            |
| `refused_shared_account` | một người khác cũng có user trong các org này                                                  | không xoá; hỏi C1, xử lý tay                                                                                                     |
| `refused_legal_hold`     | có lệnh giữ pháp lý đang hiệu lực                                                              | không xoá; trả lời khách bằng lý do Điều 17(3), hỏi maintainer                                                                   |
| `refused_active_actions` | còn việc đang chạy (job hoặc lượt đọc xác minh `queued`/`claimed`, hành động đang gửi/chưa rõ) | chờ worker xong (job hết hạn token chạy khi token hết hạn; lượt đọc xác minh tự xong, chậm nhất khoảng 30 phút), chạy lại bước 5 |

Mã thoát 2 là lỗi dùng lệnh (tham số sai, thiếu địa chỉ database); mã 1 là lỗi khác (dòng đầu của lỗi được in ra). `--execute` đã khoá
tài khoản trước khi bị từ chối, trừ `refused_shared_account`: mã này được kiểm trước khi lệnh tự khoá, nên lệnh không khoá org nào (R6PD-1). Nhưng nếu bạn đã khoá tay ở bước 4, hoặc với các mã khác: nếu quyết định không xoá nữa thì mở lại bằng `infra/ops/account-lock.sh unlock <ORG_ID> ...` cho **từng** org mà `--find-email` đã in (mở org tài khoản là mở luôn các org con của nó).

## Chưa làm

Nhật ký ứng dụng và bản sao lưu hết hạn theo LEV-009; thời hạn thật phải ghi vào trang Privacy **sau khi** đã xác nhận (spec §7).

## Đặt chỗ gói (ADR-022)

Nếu khách cũng đã đặt chỗ một gói (e-mail nằm trong bảng `plan_reservations`, bảng riêng, không thuộc tài khoản), một yêu cầu xoá về một người phải chạy **cả hai** lệnh: `erase-account.sh` và `erase-reservation.sh` (`docs/runbook/erase-reservation.md`). `erase_account()` không chạm bảng đó.
