# Đăng nhập cơ sở dữ liệu riêng cho worker (ADR-015)

Dành cho Đức. Làm **một lần**, khi đợt deploy có migration B của ADR-015 (nhóm `levyrail_worker`) sắp lên. Trước đợt đó,
bước 1 và 2 vô hại: không đổi gì. Lý do: chỉ worker được ghi kết quả kiểm chứng (hard rule 6); API không được. Hai bên
phải dùng hai login khác nhau (docs/adr/ADR-015-who-writes-verification-evidence.md §2.4).

Không dùng Blueprint Sync. Mọi biến nhập tay, _Save only_, rồi _Deploy a specific commit_ đúng commit Điều phối nêu (dịch vụ web và worker; cron job như `levyrail-migrate` đặt _Branch_ = `release-<8 ký tự đầu>` rồi _Deploy latest commit_).

## Trước đợt deploy có migration B

- [ ] **1.** Sinh một mật khẩu mới, một dòng, chữ và số, 24 đến 256 ký tự, **khác** mật khẩu runtime, mật khẩu auth và mật khẩu
      owner: `openssl rand -hex 24`. Cất vào trình quản lý mật khẩu.
- [ ] **2.** Render → `levyrail-migrate` → _Environment_ → thêm **hai** biến, rồi _Save only_:
  - `LEVYRAIL_WORKER_RUNTIME_ROLE_PASSWORD` = mật khẩu đó;
  - `LEVYRAIL_WORKER_RUNTIME_ROLE` = `levyrail_worker_runtime` (đúng chữ này). Không có Blueprint Sync nên biến này có thể **chưa có**: kiểm trong _Environment_, chưa có thì thêm.
    Thiếu nó:
    migration vẫn chạy (tên mặc định giống hệt), nhưng `roles-report` ở cuối job báo "worker login not configured" và
    hai dòng FAIL, job thoát mã 1.

  Thiếu biến mật khẩu thì job migrate **dừng** ở lần chạy có migration B, nên bước này phải xong trước.

## Trong đợt deploy (làm liền nhau, hai bước cách nhau vài phút)

- [ ] **3.** `levyrail-migrate` → _Trigger Run_ với commit của đợt. Log phải có một dòng
      `… worker role levyrail_worker_runtime ok` và kết thúc bằng `roles-report: ok`, dòng cuối cho biết không ai khác nằm trong nhóm mới.
- [ ] **4.** Render → `levyrail-worker` → _Environment_ → sửa `DATABASE_URL`: giữ nguyên máy chủ và tên cơ sở dữ liệu, đổi tên
      người dùng thành `levyrail_worker_runtime` và mật khẩu thành mật khẩu của bước 1. _Save only_, rồi _Deploy a specific
      commit_ (cùng commit với bước 3).
- [ ] **5.** Kiểm: `https://levyrail-api.onrender.com/ready` → 200 và `heartbeat_age_ms` nhỏ (worker sống). Rồi chạy một action
      có kiểm chứng và xem biên nhận ra **VERIFIED**.

## Nếu có gì sai

- **Worker không khởi động, log nói login không thuộc `levyrail_worker`:** `DATABASE_URL` của worker vẫn là login cũ. Làm lại
  bước 4.
- **API không khởi động, log nói login của API thuộc `levyrail_worker`:** `DATABASE_URL` của API bị dán nhầm login worker. Trả về
  login runtime (`levyrail_runtime`).
- **Giữa bước 3 và 4** worker còn dùng login cũ nên không ghi được kết quả kiểm chứng: các verify job tự thử lại, không gửi lại
  lệnh nào ra ngoài. Xong bước 4 là hết.
- **Job migrate dừng với "LEVYRAIL_WORKER_RUNTIME_ROLE_PASSWORD is required":** chưa làm bước 2.
- **Job migrate xong phần migrate nhưng cuối log có hai dòng `FAIL` về `levyrail_worker members` và `levyrail_app members`, kèm
  `worker login not configured`, rồi `roles-report: 2 finding(s)`:** biến `LEVYRAIL_WORKER_RUNTIME_ROLE` chưa có trên
  `levyrail-migrate`. Cơ sở dữ liệu đúng, không sửa role nào bằng tay. Thêm biến (bước 2), _Save only_, _Trigger Run_ lại cùng
  commit: log phải kết thúc bằng `roles-report: ok`. Chỉ sau đó mới làm bước 4 (và deploy các dịch vụ khác của đợt, nếu Điều phối nêu).
