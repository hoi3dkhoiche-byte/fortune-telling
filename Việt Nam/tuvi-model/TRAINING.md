# Hướng Dẫn Đánh Giá Baseline, Chưng Cất Teacher & Huấn Luyện Model (`@tuvi/model`)

Tài liệu này được thiết kế sát thực tế phần cứng máy cá nhân (**GPU 4 GB VRAM như RTX 3050 Ti Laptop + 16 GB RAM**) kết hợp Cloud GPU khi cần fine-tune.

---

## Bước 0 (Bắt buộc trước khi Train): Đo Baseline Model gốc với `--structured=1`

Với JSON Schema động khóa cứng `factIds` / `quoteIds` và đặt `reasoningSteps` làm trường đầu tiên trong JSON, một model gốc nhỏ chạy cục bộ có thể đã đạt tỉ lệ qua Validator rất cao mà chưa cần tốn công train ngay.

1. Khởi chạy Ollama với cửa sổ ngữ cảnh `8192` (do endpoint `/v1` của Ollama đọc `OLLAMA_CONTEXT_LENGTH` hoặc `PARAMETER num_ctx` trong `Modelfile`):
   ```powershell
   $env:OLLAMA_CONTEXT_LENGTH="8192"
   ollama pull qwen2.5:3b-instruct
   ```
   *(Trên 4 GB VRAM + 16 GB RAM: `qwen2.5:3b-instruct` Q4 chiếm ~2.1 GB nên nằm gọn trong VRAM và phản hồi nhanh; `7b` Q4 ~4.7 GB sẽ tràn một phần sang RAM nên chậm hơn; **không nên chạy 14B cục bộ** trên 4 GB VRAM).*

2. Chạy đánh giá Baseline:
   ```powershell
   cd "Việt Nam/tuvi-model"
   npm run eval -- --mode=local --model=qwen2.5:3b-instruct --structured=1 --save-report=./eval/reports/baseline-3b.json
   ```
   Kiểm tra `passAt1Rate`, `smokePassRate`, `avgLatencyMs` và `errorHistogram`. Nếu `smokePassRate` đã đạt yêu cầu, bạn có thể dùng ngay mà chưa cần fine-tune; nếu cần nâng chất giọng văn Thiên Kỷ và tăng `passAt1Rate`, chuyển sang Bước 1–3.

---

## Bước 1: Sinh bộ Prompt Phân Tầng 48 Nhóm (Train / Val tách biệt, 0% trùng Eval)

```powershell
cd "Việt Nam/tuvi-model"
npm run build:dataset -- --count=1000 --val-ratio=0.1 --profile=thienky-candidate --out-dir=./dataset-out
```

Đặc điểm kỹ thuật của bộ dữ liệu sinh ra:
- **Phân tầng cân bằng 48 ô (`12 chi cung Mệnh × 4 nhóm Dương Nam / Âm Nam / Dương Nữ / Âm Nữ`)**: Đảm bảo cả đại hạn thuận (Dương Nam, Âm Nữ) lẫn đại hạn nghịch (Âm Nam, Dương Nữ) và toàn bộ 12 chi Mệnh đều phân bố đồng đều (~25%/nhóm, ~8,3%/chi), phủ đủ **14 chính tinh**, **10 Thiên Can Tứ Hóa**, **5 Ngũ Hành Cục** và các ca biên.
- **Loại trừ tuyệt đối tập Eval (`BENCHMARK_CASES`)**: Không có bất kỳ lá số hay ngày sinh nào của `eval` lọt vào `train` hoặc `val`.
- **Đồng nhất 100% định dạng Huấn luyện & Suy luận (`--structured=1`)**: Phần `assistant` là **JSON thuần túy gọn nhẹ** (trung vị đo thực tế trên 1.000 mẫu là `3.353` ký tự ≈ **`1.242` token**, giảm hơn một nửa so với `7.061` ký tự trước đây), đặt `"reasoningSteps"` ngay đầu JSON để mô hình suy luận từng bước ngay bên trong chế độ khóa `json_schema` (không dùng thẻ `<think>` bên ngoài gây xung đột với `--structured=1`).
- **Trích dẫn `quoteIds` theo độ liên quan thực sự**: Chỉ gắn `quoteId` khi trích dẫn khớp thực thể sao/cung/Tứ Hóa của claim (không gán bừa `quotes[0]` khi không khớp).

Các tệp xuất ra trong `./dataset-out`:
- `distill_prompts_train.jsonl` & `distill_prompts_val.jsonl`: Bộ prompt sạch + `responseJsonSchema` + `metadata.chartSpec` dùng để chưng cất từ Teacher LLM (**khuyến nghị chính để train văn phong tự nhiên**).
- `sft_train.jsonl` & `sft_val.jsonl`, `dpo_train.jsonl` & `dpo_val.jsonl`: Bộ nhãn `bootstrap-structural` tổng hợp bằng luật dùng để kiểm thử đường ống huấn luyện hoặc khởi động cấu trúc (không thay thế sự đa dạng ngôn ngữ của Teacher LLM).

---

## Bước 2: Chưng cất nhãn tự nhiên từ Teacher LLM & Kiểm định lại từ Lá Số Gốc

Vì dữ liệu tổng hợp bằng luật có cấu trúc câu lặp lại, để huấn luyện mô hình có văn phong luận giải tự nhiên, sắc bén mà vẫn **khớp 100% dữ kiện**, hãy chưng cất qua Teacher LLM lớn (ví dụ `Qwen2.5-32B/72B-Instruct` chạy trên máy chủ vLLM hoặc API đám mây — lưu ý `distill_prompts_*.jsonl` chỉ chứa lá số giả lập ngẫu nhiên, không chứa dữ liệu người dùng thật):

```powershell
# Gọi Teacher LLM sinh SFT + tự động thu thập luôn các cặp DPO on-policy (lần 1 Teacher sai vs lần 2 Teacher tự sửa đúng!)
npm run distill:dataset -- --input=./dataset-out/distill_prompts_train.jsonl --output=./dataset-out/teacher_sft_train.jsonl --dpo-output=./dataset-out/teacher_dpo_train.jsonl --base-url=https://your-vllm-or-api/v1 --model=Qwen/Qwen2.5-72B-Instruct --api-key=YOUR_KEY --allow-remote=1

# Hoặc nếu bạn tự chạy batch Teacher bên ngoài, kiểm định lại độc lập đối chiếu trực tiếp với @tuvi/core:
npm run verify:dataset -- --input=./dataset-out/external_teacher.jsonl --output=./dataset-out/teacher_clean.jsonl
```

Khác với kiểm tra tự nhất quán thông thường, `verify:dataset` đọc `metadata.chartSpec`, **gọi `@tuvi/core` tính lại lá số thật + SHA-256 hash**, kiểm tra mọi `quoteId` có tồn tại trong kho 1.848 câu giảng gốc, kiểm tra mọi `factId` có nằm trong prompt, và quét chặn PII.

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

# 2. Chấm điểm so sánh với Baseline Bước 0
npm run eval -- --mode=local --model=tuvi-thienky:3b --structured=1 --save-report=./eval/reports/finetuned-3b.json

# 3. Khởi chạy ứng dụng Web
cd "../tuvi-web"
$env:TUVI_LLM_MODEL="tuvi-thienky:3b"
$env:TUVI_LLM_STRUCTURED="1"
$env:TUVI_LLM_TIMEOUT_MS="180000"
npm start
```
