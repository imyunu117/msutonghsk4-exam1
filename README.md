# Hệ thống Thi & Chấm bài Khẩu ngữ Tiếng Trung

Ứng dụng web thi nói tiếng Trung (Khóa Tích hợp Trung cấp – chuẩn HSK 4 Khẩu ngữ), gồm:
- **Trang học viên (`/`):** Nhập Tên + Lớp, cấp quyền Micro, rồi nghe một file xuyên suốt. Web tự đổi phần/câu theo mốc âm thanh, hiện giải thích hướng dẫn bằng tiếng Việt, đếm ngược, tự ghi âm và tự nộp bài sau Câu 5. Nội dung đề không dịch.
- **Trang tra cứu kết quả (`/results`):** Tra cứu trạng thái bài nộp, điểm số, nhận xét của giáo viên và nghe lại bài nói.
- **Trang giáo viên (`/teacher`):** Nghe bài ghi âm từng câu, đối chiếu đáp án gốc, chấm điểm, trả kết quả và xuất bảng điểm CSV.

## Chạy cục bộ (Local)

Yêu cầu: Python 3.9 trở lên (không cần cài thư viện ngoài).

```bash
python3 server.py
```

Sau đó mở trình duyệt:
- Học viên: `http://localhost:8765/`
- Tra cứu kết quả: `http://localhost:8765/results`
- Giáo viên: `http://localhost:8765/teacher` (Mã PIN mặc định: `123456`, đổi qua biến môi trường `TEACHER_PIN`)

## Lưu ý khi đưa lên Internet (Deploy)
- Trình duyệt chỉ cho phép bật Micro (`getUserMedia`) khi truy cập qua **HTTPS** hoặc `localhost`.
- Nếu deploy lên Render / Railway / VPS, hãy gắn ổ đĩa lưu trữ cố định (Persistent Disk) vào thư mục `data/` để giữ lại cơ sở dữ liệu `exam.db` và các file ghi âm của học viên.
