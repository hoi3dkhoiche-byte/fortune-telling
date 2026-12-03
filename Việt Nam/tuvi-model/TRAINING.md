# Hướng Dẫn Đánh Giá Baseline, Chưng Cất Teacher & Huấn Luyện Model (`@tuvi/model`)

Tài liệu này được thiết kế sát thực tế phần cứng máy cá nhân (**GPU 4 GB VRAM như RTX 3050 Ti Laptop + 16 GB RAM**) kết hợp Cloud GPU khi cần fine-tune.

---

## Lưu ý quan trọng về Giấy phép Model & Dữ liệu (Chốt trước khi chọn Model nền)

- **Kho 1.848 câu giảng Thiên Kỷ (`docs tiếng việt/`)**: Giấy phép **CC BY-NC-SA 4.0 (Phi thương mại)**. Mọi mô hình huấn luyện trên dữ liệu chứa trích dẫn nguyên văn từ kho này chỉ phục vụ **nghiên cứu học thuật / cá nhân phi thương mại**.
- **Giấy phép dòng `Qwen2.5` (đã xác minh trên Hugging Face)**:
  - **`Qwen2.5-3B-Instruct` và `Qwen2.5-72B-Instruct`**: Dùng **`Qwen Research License` (Phi thương mại)**. Phù hợp cho nhánh nghiên cứu phi thương mại trên máy cá nhân 4 GB VRAM.
  - **`Qwen2.5-1.5B-Instruct`, `Qwen2.5-7B-Instruct`, `Qwen2.5-14B-Instruct`, `Qwen2.5-32B-Instruct`**: Dùng **`Apache-2.0` (Cho phép thương mại)**.
- **Nguyên tắc chọn nhánh**:
  1. **Nhánh Nghiên cứu / Phi thương mại**: Có thể dùng `Qwen2.5-3B-Instruct` (vừa 4 GB VRAM) + chưng cất từ kho giảng Thiên Kỷ.
  2. **Nhánh Thương mại**: Bắt buộc chọn model nền & Teacher đều thuộc **`Apache-2.0`** (ví dụ `Qwen2.5-1.5B-Instruct` cho 4 GB VRAM hoặc `Qwen2.5-7B-Instruct` với chia tải VRAM+RAM; Teacher dùng `Qwen2.5-32B-Instruct` thay vì `72B`) **VÀ không đưa kho giảng CC BY-NC-SA 4.0 vào tập huấn luyện**.

---

## Bước 0 (Bắt buộc trước khi Train): Đo Baseline Model gốc với `--structured=1`

Với JSON Schema động khóa cứng `factIds` / `quoteIds` và đặt `reasoningSteps` làm trường đầu tiên trong JSON, một model gốc nhỏ chạy cục bộ có thể đã đạt tỉ lệ qua Validator rất cao mà chưa cần tốn công train ngay.

1. Khởi chạy Ollama với cửa sổ ngữ cảnh `8192` (do endpoint `/v1` của Ollama đọc `OLLAMA_CONTEXT_LENGTH` hoặc `PARAMETER num_ctx` trong `Modelfile`):
   ```powershell
   $env:OLLAMA_CONTEXT_LENGTH="8192"
   ollama pull qwen2.5:3b-instruct
   ```
   *(Trên 4 GB VRAM + 16 GB RAM: `qwen2.5:3b-instruct` Q4 chiếm ~2.1 GB nên nằm gọn trong VRAM và phản hồi nhanh; `7b` Q4 ~4.7 GB sẽ tràn một phần sang RAM nên chậm hơn; **không nên chạy 14B cục bộ** trên 4 GB VRAM).*

2. Chạy đánh giá Baseline & Đối chiếu trực tiếp với Model lớn (cùng bộ 10 ca chuẩn + Đánh giá mù A/B):
   ```powershell
   cd "Việt Nam/tuvi-model"
   # Chạy model gốc 3B cục bộ
   npm run eval -- --mode=local --model=qwen2.5:3b-instruct --structured=1 --save-report=./eval/reports/baseline-3b.json

   # (Tùy chọn) Chạy model lớn (ví dụ Qwen2.5-32B-Instruct) trên đúng 10 ca chuẩn này để làm mốc trần
   npm run eval -- --mode=local --base-url=https://your-vllm-or-api/v1 --model=Qwen/Qwen2.5-32B-Instruct --api-key=YOUR_KEY --allow-remote=1 --structured=1 --save-report=./eval/reports/teacher-32b.json

   # Gộp đối chiếu định lượng Pass@1 / Latency / Lỗi VÀ xuất phiếu chấm mù (Blind A/B) ẩn tên model
   npm run compare:eval -- --a=./eval/reports/baseline-3b.json --b=./eval/reports/teacher-32b.json --out=./eval/reports/diff-3b-vs-32b.json --blind-out=./eval/reports/blind-ab.md --key-out=./eval/reports/blind-ab.key.json

   # Sau khi đánh dấu [x] vào phiếu blind-ab.md, kiểm phiếu tự động để quyết định có cần fine-tune không:
   npm run compare:eval -- --tally=./eval/reports/blind-ab.md --key=./eval/reports/blind-ab.key.json
   ```
   Nếu `baseline-3b` đã đạt `smokePassRate` cao và chất lượng chấm mù sát model lớn thì có thể dùng ngay chưa cần train; nếu cần nâng chất lượng luận giải Thiên Kỷ và tăng `passAt1Rate`, chuyển sang Bước 1–3.

---

## Bước 1: Sinh bộ Prompt Phân Tầng 48 Nhóm (Train / Val tách biệt, 0% trùng Eval)

```powershell
cd "Việt Nam/tuvi-model"
npm run build:dataset -- --count=1000 --val-ratio=0.1 --profile=thienky-candidate --out-dir=./dataset-out
```

Đặc điểm kỹ thuật của bộ dữ liệu sinh ra:
- **Phân tầng cân bằng 48 ô ở cả `train` lẫn `val` (`12 chi cung Mệnh × 4 nhóm Dương Nam / Âm Nam / Dương Nữ / Âm Nữ`)**: Chia tập `val` theo từng ô phân tầng (sắp xếp theo `structuralHash` độc lập với thứ tự sinh) và đánh chỉ số DPO riêng cho từng tập nên cả `train` lẫn `val` đều cân bằng đủ 4 nhóm Âm/Dương Nam/Nữ (~25%/nhóm), đủ 12 chi Mệnh và đủ cả 5 kiểu lỗi DPO (20%/kiểu).
- **Loại trừ tuyệt đối tập Eval (`BENCHMARK_CASES`), kể cả lá số song sinh chu kỳ 60 năm**: `structuralHash` (`tuvi.structural.v2`) loại bỏ `birthInfo` dương lịch và `lunarYear`/`fourPillars`, chỉ băm dấu vân tay can chi (`yearStem`, `yearBranch`, `lunarMonth`, `lunarDay`, `isLeapMonth`, `hourBranch`, `gender`) cùng cấu trúc 12 cung – sao – Tứ Hóa – đại hạn – `profile`. Hai ngày cách nhau 60 năm có cùng lá số (ví dụ `1990-08-15` và `2050-08-12`) cho ra cùng một `structuralHash` nên bộ khử trùng lặp và `zeroOverlapWithEvalBenchmarks` chặn triệt để cả trùng lặp chéo chu kỳ.
- **Đồng nhất 100% định dạng Huấn luyện & Suy luận (`--structured=1`)**: Phần `assistant` là **JSON thuần túy gọn nhẹ** (trung vị đo thực tế trên 1.000 mẫu là `3.692` ký tự ≈ **`1.368` token**), đặt `"reasoningSteps"` ngay đầu JSON để mô hình suy luận từng bước ngay bên trong chế độ khóa `json_schema` (không dùng thẻ `<think>` bên ngoài gây xung đột với `--structured=1`).
- **Trích dẫn `quoteIds` khớp chặt thực thể ngay trên văn bản trích dẫn hiển thị**: Chỉ gắn `quoteId` khi phần `text` hiển thị trong `userPrompt.retrievedQuotes` chứa chính xác tên sao/cặp sao–Tứ Hóa/Cục của claim (không khớp ngầm qua tiêu đề chương `section`, không gán bừa `quotes[0]`).

Các tệp xuất ra trong `./dataset-out`:
- `distill_prompts_train.jsonl` & `distill_prompts_val.jsonl`: Bộ prompt sạch + `responseJsonSchema` + `metadata.chartSpec` dùng để chưng cất từ Teacher LLM (**khuyến nghị chính để train văn phong tự nhiên**).
- `sft_train.jsonl` & `sft_val.jsonl`, `dpo_train.jsonl` & `dpo_val.jsonl`: Bộ nhãn `bootstrap-structural` tổng hợp bằng luật dùng để kiểm thử đường ống huấn luyện hoặc khởi động cấu trúc (không thay thế sự đa dạng ngôn ngữ của Teacher LLM).

---

## Bước 2: Chưng cất nhãn tự nhiên từ Teacher LLM & Kiểm định lại từ Lá Số Gốc

Vì dữ liệu tổng hợp bằng luật có cấu trúc câu lặp lại, để huấn luyện mô hình có văn phong luận giải tự nhiên, sắc bén mà vẫn **khớp 100% dữ kiện**, hãy chưng cất qua Teacher LLM lớn (ví dụ `Qwen2.5-32B/72B-Instruct` chạy trên máy chủ vLLM hoặc API đám mây — lưu ý `distill_prompts_*.jsonl` chỉ chứa lá số giả lập ngẫu nhiên, không chứa dữ liệu người dùng thật):

```powershell
# Gọi Teacher LLM sinh SFT + DPO on-policy (--model bắt buộc; --resume để chạy tiếp không mất dữ liệu cũ; tự retry có backoff khi lỗi mạng/HTTP)
npm run distill:dataset -- --input=./dataset-out/distill_prompts_train.jsonl --output=./dataset-out/teacher_sft_train.jsonl --dpo-output=./dataset-out/teacher_dpo_train.jsonl --base-url=https://your-vllm-or-api/v1 --model=Qwen/Qwen2.5-32B-Instruct --api-key=YOUR_KEY --allow-remote=1 --resume

# Kiểm định độc lập đối chiếu bắt buộc với lá số gốc tính lại từ @tuvi/core (--require-engine từ chối mọi bản ghi thiếu chartSpec):
npm run verify:dataset -- --input=./dataset-out/external_teacher.jsonl --output=./dataset-out/teacher_clean.jsonl --require-engine
```

`distill:dataset` dừng ngay lập tức khi gặp lỗi cấu hình/xác thực vĩnh viễn (`HTTP 400/401/403/404/422`, sai API key, sai tên model, vi phạm PII hoặc bị chặn remote), tích hợp cầu dao ngắt mạch sớm sau `N` mẫu lỗi liên tiếp (`--max-consecutive-failures=5`), trả mã thoát `exit 1` nếu không thu được mẫu hợp lệ nào (`accepted === 0`), đồng thời tự động retry có exponential backoff khi gặp lỗi mạng/HTTP `5xx` tạm thời và nối tiếp an toàn qua `--resume`. Khác với kiểm tra tự nhất quán thông thường, `verify:dataset -- --require-engine` bắt buộc bản ghi phải có `metadata.chartSpec`, **gọi `@tuvi/core` tính lại lá số thật** và so khớp `structuralHash` (mã băm cấu trúc độc lập với phiên bản `package-lock.json` và ngày dương lịch `birthInfo`), kiểm tra mọi `quoteId` trong kho 1.848 câu giảng gốc, kiểm tra `factId` nằm trong prompt và quét chặn PII.

---

## Bước 3: Huấn luyện QLoRA trên Cloud GPU (Phù hợp khi máy local chỉ có 4 GB VRAM)

> **Lưu ý phần cứng**: GPU 4 GB VRAM **không đủ bộ nhớ** để train QLoRA 3B/7B/14B ở ngữ cảnh `6k–8k` token. Hãy đẩy `teacher_sft_train.jsonl` + `teacher_sft_val.jsonl` lên Cloud GPU:
> - **Colab T4 (16 GB VRAM) / Kaggle (2×T4)**: Huấn luyện tốt **`Qwen/Qwen2.5-3B-Instruct`** hoặc **`Qwen/Qwen2.5-7B-Instruct`** (4-bit Unsloth, `cutoff_len = 6144`, `batch_size = 1`, `gradient_accumulation_steps = 8`).
> - **Cloud L4 / A10G / A100 (24–40 GB VRAM)**: Phù hợp nếu muốn train `Qwen2.5-7B-Instruct` hoặc `Qwen2.5-14B-Instruct` với `cutoff_len = 8192`.

Tham số khuyến nghị (Unsloth / LLaMA-Factory):
- **SFT**: `lora_rank = 32`, `lora_alpha = 64`, `learning_rate = 1.5e-4`, `num_train_epochs = 2.0`, bật `train_on_prompt = false` (chỉ tính loss trên lượt `assistant`), theo dõi `eval_loss` trên `sft_val.jsonl` để tránh học vẹt.
- **DPO**: Chạy `1 epoch` trên `teacher_dpo_train.jsonl` (hoặc kết hợp `dpo_train.jsonl`), `learning_rate = 5e-6`, `beta = 0.1`.
- Xuất GGUF lượng tử hóa `Q4_K_M` (`~2.1 GB` với bản 3B) tải về máy cá nhân.

---

## Bước 4: Đóng gói vào Ollama & Chạy trên `tuvi-web`

```powershell
# 1. Đóng gói GGUF vào Ollama (Modelfile.example đã đặt sẵn PARAMETER num_ctx 8192)
ollama create tuvi-thienky:3b -f Modelfile.example

# 2. Chấm điểm sau Fine-tune & đối chiếu trực tiếp (kèm chấm mù A/B) với Baseline Bước 0
npm run eval -- --mode=local --model=tuvi-thienky:3b --structured=1 --save-report=./eval/reports/finetuned-3b.json
npm run compare:eval -- --a=./eval/reports/baseline-3b.json --b=./eval/reports/finetuned-3b.json --blind-out=./eval/reports/blind-base-vs-ft.md --key-out=./eval/reports/blind-base-vs-ft.key.json

# 3. Khởi chạy ứng dụng Web
cd "../tuvi-web"
$env:TUVI_LLM_MODEL="tuvi-thienky:3b"
$env:TUVI_LLM_STRUCTURED="1"
$env:TUVI_LLM_TIMEOUT_MS="180000"
npm start
```
