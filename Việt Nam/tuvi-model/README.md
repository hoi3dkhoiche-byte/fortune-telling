# @tuvi/model

Lớp model kiểm định sự thật (Fact-Checking) và truy xuất bài giảng Thiên Kỷ cho hệ thống Tử Vi Đẩu Số, tách rời hoàn toàn khỏi lõi tính toán xác định `@tuvi/core`.

## Kiến trúc chính

1. **Claim có cấu trúc (`src/schema.js`, `src/validator.js`)**
   - Mỗi nhận định trong `claims[]` bắt buộc khai báo cả `factIds` lẫn mảng `assertions` dạng `{ subjectId, predicate, objectId?, value? }`.
   - Bộ kiểm định đối chiếu từng `assertion` trực tiếp với `facts` do `@tuvi/core` tính lại từ `natal`, từ chối mọi `factId` gắn thừa không có `assertion`, từ chối `quoteId` ngoài danh sách `retrievedQuotes` (kể cả khi danh sách rỗng).
   - Chuẩn hóa Unicode `NFC` và chính tả tiếng Việt (`hoá/hóa`, `kị/kỵ`, `toạ/tọa`) trước khi quét mâu thuẫn vị trí sao–cung, Tứ Hóa, trạng thái Mệnh vô chính diệu, câu phán đoán định mệnh vô căn cứ và khuyến nghị mê tín/cúng bái.
2. **Quyền riêng tư & Thu gọn ngữ cảnh (`src/context-builder.js`)**
   - Gỡ toàn bộ định danh sinh trực tiếp (`birthInfo`, `lunarInfo`, `normalization.input/chart/audit`, `tz`, `place`, `userName`) và chỉ quét mẫu ngày giờ tự do (`5/3/1990`, `lúc 6h sáng`) trên văn bản người dùng nhập (`question`) để tránh chặn nhầm trích dẫn bài giảng nói về khung giờ Tý/Hợi, đồng thời giữ đối chiếu giá trị sinh cụ thể trên toàn bộ payload gửi đi.
   - **Giới hạn trung thực**: tổ hợp cấu trúc sao, Ngũ Hành Cục, Âm/Dương Nam/Nữ và vị trí Mệnh/Thân vẫn có khả năng thu hẹp khoảng thời gian sinh (`structuralReidentificationRisk: 'non-zero'`). Vì vậy mặc định adapter chỉ cho phép kết nối loopback cục bộ (`localhost` / `127.0.0.1`).
   - Tự động chọn lọc `promptFacts` theo cung trọng tâm (Mệnh, Thân, Phúc Đức, Tứ Hóa, `focusPalace`, độ sáng chính tinh `HAS_BRIGHTNESS_AT_PALACE` và tam phương tứ chính `HAS_SANFANGSIZHENG_MEMBER`) kèm thông tin `profile` (`status`, `brightnessSchool`) và `warnings`.
   - Hỗ trợ ngân sách token cấu hình được qua `maxPromptTokens` / `TUVI_PROMPT_MAX_TOKENS` (mặc định `4096` token, ước lượng `~2,7 ký tự/token` tiếng Việt, tương đương `~9,5–11,0 KB` khi đính kèm trích dẫn RAG). Lưu ý: với endpoint `/v1` của Ollama, cần đặt `PARAMETER num_ctx 8192` trong `Modelfile` hoặc biến môi trường `OLLAMA_CONTEXT_LENGTH=8192` để tránh cắt ngữ cảnh mặc định.
3. **Kho trích dẫn RAG Thiên Kỷ nâng cao (`src/rag.js`)**
   - Đánh chỉ mục BM25 toàn bộ **16 bài giảng** (**1.848 câu nguyên văn** có mã `TK.*` duy nhất và mốc thời gian), kết hợp nhận diện tổ hợp cách cục Tam Phương Tứ Chính (`Sát Phá Tham`, `Tử Phủ Vũ Tướng`, `Cơ Nguyệt Đồng Lương`, `Cự Nhật`, `Nhật Nguyệt`, `Lộc Mã giao trì`, `Lộc/Khoa phùng Kỵ`).
4. **Constrained Decoding, Tự sửa lỗi & Đánh giá (`src/schema.js`, `src/pipeline.js`, `eval/run-eval.js`)**
   - `buildResponseJsonSchema(context, retrievedQuotes)` sinh JSON Schema động khóa cứng `enum` của `factIds` và `quoteIds` theo từng lá số, đặt `reasoningSteps` làm trường đầu tiên trong JSON để suy luận chuỗi tư duy đồng nhất 100% giữa lúc train và lúc bật `--structured=1`.
   - Vòng retry bao phủ cả lỗi cú pháp JSON (`JSON_PARSE_ERROR`) lẫn lỗi kiểm định sự thật. Khi hết lượt thử mà chưa hợp lệ, `interpretation` trả về `null` (không bao giờ phát tán nhận định sai ra giao diện).
   - `npm run eval` đo `adversarialRecall`, `falsePositiveRate`, `passAt1Rate`, `avgLatencyMs`, `p95LatencyMs` và hỗ trợ lưu báo cáo `--save-report=...`.
5. **Pipeline Dữ liệu Phân Tầng 48 Nhóm, Chưng Cất Teacher & Kiểm Định Lá Số Gốc (`src/training.js`, `scripts/`, `TRAINING.md`)**
   - `npm run build:dataset` lấy mẫu cân bằng 48 nhóm (`12 chi Mệnh × 4 nhóm Dương/Âm × Nam/Nữ`), loại trừ tuyệt đối tập `eval`, tách `train`/`val` và xuất bộ prompt chưng cất + nhãn cấu trúc gọn nhẹ (~780 token/mẫu).
   - `npm run distill:dataset` gọi Teacher LLM sinh lời luận đa dạng kèm thu thập cặp DPO on-policy; `npm run verify:dataset` tính lại lá số thật từ `@tuvi/core` (`metadata.chartSpec`) để kiểm định độc lập. Xem chi tiết tại [TRAINING.md](./TRAINING.md).

## Lệnh chạy

```powershell
npm run typecheck
npm test
npm run eval
npm run build:dataset -- --count=200 --out-dir=./dataset-out
```
