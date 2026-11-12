# nightjar — cybersecurity agent harness (design)

วันที่: 2026-11-09 · สถานะ: รออนุมัติ · โฟลเดอร์: `/home/aponith/borer`

## 1. เจตนา (intent)

สร้าง agent harness ใหม่สำหรับล่าช่องโหว่ (bug bounty / pentest ที่ได้รับอนุญาต) ที่
**ความสามารถหาช่องโหว่มาจากโมเดลล้วน ๆ** ไม่ใช่จาก wrapper ของเครื่องมือ security
ของบุคคลที่สาม harness มีหน้าที่แค่ทำให้โมเดลทำงานได้เต็มศักยภาพ: ให้ primitive
ทั่วไปที่คมกว่าเดิม, ให้ context ที่ไม่สูญหาย, ให้ feedback ที่ครบถ้วน, และให้
เครื่องมือจัดระเบียบข้อมูลที่โมเดลไม่มีใน harness อื่น

หลักการ:
- **ไม่จำกัดโมเดล**: system prompt บอกแค่ว่าเป็นใคร มีเครื่องมืออะไร ทำอะไรได้ และ
  เชื่อฟังผู้ใช้ ไม่มีลำดับขั้นตอนบังคับ ไม่มีคำเตือนซ้ำ ๆ ไม่มี workflow ตายตัว
- **บังคับ scope ที่ชั้นเครื่องมือ ไม่ใช่ที่ชั้น prompt** (deterministic, audit ได้)
- **ไม่ตัดทิ้งข้อมูล**: ของที่ยาวเกิน context ไปอยู่บนดิสก์ เข้าถึงย้อนหลังได้เสมอ
- **ทุกอย่าง reproducible**: เก็บ event, request, ผลลัพธ์ พอสำหรับ replay

## 2. ขอบเขต

ในขอบเขต: harness core, agent loop, tool set, context/compaction engine, scope
enforcement, session/resume, unattended runner, report writer, TUI/CLI

นอกขอบเขต (v1): web UI, multi-tenant, distributed workers, browser automation
(RAM ไม่พอ), การเรียกเครื่องมือ security ของบุคคลที่สาม

## 3. ข้อจำกัดของเครื่อง (ล็อกดีไซน์)

8 cores · RAM 3 GB · ดิสก์ว่าง 33 GB · Node 26 · ไม่มี Rust toolchain · ไม่มี
docker · มี gcc/iptables/unshare (unshare/iptables ต้อง root ถึงจะใช้ได้จริง)

→ process เดียว, zero native dependency (ใช้ `node:sqlite`, `node:http2`,
`node:tls`, `node:net`, `fetch`), concurrency ตายตัว = 1 session, response body
สตรีมลงดิสก์ เป้า RSS < 300 MB

## 4. สถาปัตยกรรม

```
nightjar CLI ──> Runner (queue/budget/watch)
                   └─> Session ──> AgentLoop ──> Provider (OpenAI-compatible SSE)
                                    │              └─ retry, usage accounting
                                    ├─> ToolRegistry ──> tools
                                    ├─> ScopeGate  (ทุก network call ผ่านที่นี่)
                                    ├─> ArtifactStore (ดิสก์ + FTS index)
                                    ├─> NotesDB (structured knowledge, SQLite FTS)
                                    ├─> EventLog (append-only JSONL)
                                    └─> ContextCompiler (assemble/compact)
```

เหตุการณ์ทุกอย่างเขียนลง `runs/<id>/events.jsonl` ก่อน แล้วจึงสะท้อนเข้า context
→ context พังได้โดยไม่กระทบข้อมูล

## 5. System prompt (ขั้นต่ำ, ไม่จำกัด)

ประกอบจาก (เรียงแบบ byte-stable เพื่อ cache):
1. identity + ภารกิจ: "คุณเป็น agent ที่ทำงานด้านความปลอดภัย ผู้ใช้มอบหมายเป้าหมาย
   และขอบเขตให้; ทำตามที่ผู้ใช้สั่ง"
2. scope ปัจจุบัน (inject จาก scope file — เป็น *ข้อมูล* ไม่ใช่คำสั่ง)
3. รายการเครื่องมือ: ชื่อ, ทำอะไร, พารามิเตอร์ (ไม่มี "ต้องเรียก X ก่อน Y")
4. ข้อเท็จจริงเรื่องสภาพแวดล้อม: path ของ workspace, OS, ข้อจำกัด RAM

ไม่มี: ลำดับขั้นบังคับ, checklist บังคับ, คำเตือนให้ระวัง, การห้ามทดสอบ,
prompt trick เพื่อหลบ safety layer ของโมเดล (ข้อนี้ไม่ทำ — เขียนไม่ได้)

## 6. Context engine (ส่วนที่ตัดสินใจว่าดีหรือไม่ดี)

### 6.1 หลักการ
Provider เป็นตัวบอก token ที่ใช้จริง (`usage.prompt_tokens`, `cached_tokens`) —
ไม่ประมาณเอง ทุกอย่างที่ push เข้า context ต้องตอบได้ว่า "ทำไมต้องอยู่"

### 6.2 Working context ประกอบด้วย 4 ชั้น
| ชั้น | เนื้อหา | อายุ |
|---|---|---|
| Pinned head | system prompt + tool schemas | คงที่ตลอด run (cache prefix) |
| Digest | notes ที่โมเดลเขียนเอง + artifact index summary | อัปเดตตอน compact |
| Tail | N turn ล่าสุดแบบคำต่อคำ | เลื่อน |
| Current | tool result รอบล่าสุด | ต่อ turn |

### 6.3 Artifact externalization
tool result ใหญ่เกิน `inline_budget` (default 8 KB) → เขียนเป็น artifact
(`artifacts/<sha>.txt`) แล้วใส่ descriptor สั้น ๆ (id, kind, bytes, preview 1 KB,
บรรทัดแรก/สุดท้าย) ใน context. โมเดลเรียกคืนได้ด้วย `recall` (grep, byte range,
tail) — **ไม่มีข้อมูลไหนหาย**

### 6.4 Compaction
- เรียกเมื่อ `prompt_tokens > 0.80 × context_budget`
- ขั้นตอน: (a) โมเดลเขียน/อัปเดต notes (b) ทิ้ง tail ที่เก่ากว่า K turn ออกจาก
  working view (ยังอยู่บนดิสก์) (c) ตรวจ invariant: tool_call ทุกตัวมี result,
  ไม่มี orphan, ไม่มี descriptor ชี้ artifact ที่ไม่มีจริง
- ทำที่ขอบ turn เท่านั้น → prefix ไม่ขยับ → cache ยังได้
- compact ไม่ใช่ "สรุปข่าว" แต่คือ "ให้โมเดลจัดระเบียบความรู้ของตัวเองลง notes"

### 6.5 Cache discipline
ทุก message ต่อท้ายเท่านั้น (append-only) ห้ามแก้ message เก่า. `cached_tokens`
แสดงใน TUI ทุก turn เพื่อจับ cache miss ทันที

## 7. Scope enforcement

### 7.1 ไฟล์ scope (`scope.yaml`)
```yaml
asserted_at: 2026-11-09T10:00:00Z   # ผู้ใช้ยืนยัน; ถ้าไม่มี = deny all
asserted_by: user
include:
  hosts: ["*.example.com", "api.example.com:8443"]
  cidrs: ["203.0.113.0/28"]
  methods: [GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD]
  ports: [80, 443, 8080, 8443]
exclude:
  hosts: ["payments.example.com", "status.example.com"]
  paths: ["/admin/destructive/*"]
limits:
  rps: 5
  max_requests: 20000
  max_body_bytes: 262144
  no_destructive: true          # กัน DELETE/PUT ต่อ path ที่ระบุ
data:
  max_records_pii: 5            # พอเป็นหลักฐาน ไม่ dump ข้อมูลคนอื่น
  redact: [password, token, ssn]
windows: []                     # ช่วงเวลาที่ยอมให้ยิง
```

### 7.2 ระดับการบังคับ (honest)
- **L1 — in-process tools** (`http`, `net`): เช็คทุก request ก่อนต่อ socket,
  default-deny, resolve DNS แล้วเช็ค IP จริง (กัน DNS rebinding), บังคับ rps +
  max_requests, log ทุก request ลง `http.jsonl`
- **L2 — child process** (`bash`, สคริปต์ที่โมเดลเขียน): `HTTP(S)_PROXY` ชี้
  proxy ในโปรเซส + `LD_PRELOAD` shim ดัก `connect()`/`getaddrinfo()` (gcc มี)
  ปฏิเสธปลายทางนอก scope
- **L3 — ถ้าเครื่อง root**: network namespace + iptables owner-match (ไม่ทำใน v1,
  ออกแบบ interface ไว้)

ข้อจำกัดที่ยอมรับ: L2 กันได้ระดับหนึ่ง (static binary / raw syscall หลุดได้) —
ถ้าโหมด unattended ต้องการการันตี ให้รันเป็น user แยก + L3

### 7.3 ทางออกเมื่อเจอเป้าที่ไม่มีใน scope
`scope` tool คืน `denied` + เหตุผล ให้โมเดลรายงานผู้ใช้ ไม่มี bypass ในโค้ด

## 8. Tool set

### 8.1 primitive พื้นฐาน
`bash`, `read`, `write`, `edit`, `ls`, `glob`, `grep`, `todo`

### 8.2 เครื่องมือเฉพาะทาง (12 ตัว — เกิน 10 ตามที่ต้องการ)
| # | tool | ทำอะไร / ทำไมสำคัญต่อการหาช่องโหว่ |
|---|---|---|
| 1 | `http` | HTTP engine ของตัวเอง: method/header/body อะไรก็ได้, HTTP/1.1 และ /2, ควบคุม redirect/verify TLS/SNI/timeout, คืน status+header+timetable(connect/ttfb/total)+body ลง artifact, replay ได้ |
| 2 | `net` | TCP/UDP ดิบ: ต่อ, ส่งข้อความ/hex, อ่านจน timeout/pattern, ห่อ TLS เอง — ทดสอบ protocol ที่ไม่ใช่ HTTP |
| 3 | `recall` | random access เข้า artifact ทั้งหมด: grep, byte range, head/tail, regex + context |
| 4 | `notes` | knowledge base ที่โมเดลเป็นคนเขียน: `put/get/update/query/link` ชนิด entry = asset/endpoint/param/hypothesis/finding/credential-shape/blocked; รอด compaction |
| 5 | `diff` | เทียบ 2 ผลลัพธ์แบบ structural (status, header set, body normalized, similarity) — ใช้ทำ baseline vs payload |
| 6 | `transform` | encode/decode/transform ในเครื่อง: url, base64, hex, gzip/zlib/brotli, jwt decode, hmac/hash, XOR, charset, unicode normalize, JSON⇄XML⇄YAML, sql/ldap/xpath escaping preview |
| 7 | `mutate` | สร้าง payload variant จาก seed + rule (case, encoding chain, wrapper context, traversal depth, terminator) — generator ไม่ใช่ฐาน exploit ภายนอก |
| 8 | `job` | งานยาวเบื้องหลัง: spawn/tail/poll/kill + อ่าน log — ไม่บล็อก loop |
| 9 | `session` | snapshot/fork/resume: แยกสมมติฐาน A กับ B จากจุดเดียวกัน, กลับมาทำต่อหลังปิดเครื่อง |
| 10 | `verify` | รัน PoC ที่บันทึกไว้ซ้ำ N ครั้ง เทียบ baseline, วัด determinism → pass/fail + variance; ตัด false positive ก่อนเขียน report |
| 11 | `report` | finding schema + CVSS 3.1/4.0 calculator + evidence refs → markdown พร้อมส่ง |
| 12 | `scope` | อ่าน scope/quota ที่เหลือ/ประวัติการถูกปฏิเสธ (read-only) เพื่อให้โมเดลวางแผนได้ |

### 8.3 สัญญาของ tool ทุกตัว
- output ใหญ่ไม่ตัด — เกิน budget ไป artifact + descriptor
- error คืน stderr/exit code/สาเหตุจริง ไม่ย่อ
- ทุก call เขียน event ลง `events.jsonl` (time, args, ผล, bytes, duration)
- tool เป็นอิสระต่อกัน: ไม่มีตัวไหนบังคับให้เรียกตัวอื่น

## 9. Logging & การจัดระเบียบข้อมูล (สิ่งที่ผู้ใช้เน้น)

- **EventLog** `runs/<id>/events.jsonl` — append-only, ทุก message/tool/result/file
  change/denial; replay ได้
- **HTTP log** `http.jsonl` — request ที่ยิงจริง + response meta (body อยู่ artifact)
- **ArtifactStore** — เนื้อดิบทั้งหมด + FTS index (`sqlite`) ค้นด้วยคำได้
- **NotesDB** — ความรู้ที่โมเดลเรียบเรียงเอง, มี id + link ระหว่าง entry, query ด้วย
  FTS/kind/tag
- **Run digest** — ตอน compact harness ให้ "สารบัญที่มีอยู่จริง" (จำนวน artifact,
  notes, endpoint ที่เจอ, hypothesis ที่ยังไม่ปิด) ไม่ใช่สรุปเรื่องเล่า
- **Harvest** — หลัง tool call ทุกครั้ง harness index ผลลัพธ์อัตโนมัติ (endpoint,
  header, token pattern) ให้ `recall` หาเจอโดยไม่ต้องจำ

## 10. Unattended runner

- รับ job list (target + scope) หรือ watcher (recon diff รายวัน)
- budget ต่อ run: tokens, requests, เวลา; เกิน → หยุดพร้อมสรุป
- crash → resume จาก event log + snapshot (ไม่เริ่มใหม่)
- แจ้งเตือน: webhook/Telegram เมื่อเจอ finding, ติด scope, หรือติด budget
- kill switch: ไฟล์ `STOP` / SIGTERM → จบ turn ปัจจุบันแล้วหยุด
- ทุก run มี `summary.md` ให้มนุษย์อ่าน (ทำอะไรไป, เจออะไร, ที่ยังไม่ได้ลอง)

## 11. Provider layer

- หลัก: OpenAI-compatible `chat/completions` (streaming SSE, tool_calls,
  parallel tool calls) — base URL ตั้งได้ ⇒ ใช้ได้กับ OpenAI, Azure, OpenRouter,
  vLLM, Ollama, LM Studio
- รองรับ `responses` API ของ OpenAI ด้วย (reasoning models)
- เก็บ reasoning/thinking content ถ้า provider ส่งมา และ echo กลับตามสัญญาของ
  provider นั้น
- retry + backoff, จับ usage จริง (prompt/cached/completion), ราคาต่อ run
- หลาย profile: model, temperature, top_p, reasoning effort, max_tokens
- ไม่ผูกกับโมเดลเดียว: tool schema แบบ generic ที่สุด, fallback เมื่อ provider
  ไม่รองรับ parallel call

## 12. TUI / CLI

- streaming text, สี, แสดง: turn, token/cache hit, tool ที่กำลังรัน, artifact id
- ไม่มี React/Ink (RAM) — ใช้ ANSI ตรง ๆ, ทำงานใน tmux ได้
- คำสั่ง: `nightjar run`, `nightjar chat`, `nightjar resume <id>`,
  `nightjar fork <id>`, `nightjar report <id>`, `nightjar scope check`

## 13. โครงไฟล์

```
src/
  cli.ts  config.ts
  session/  loop.ts state.ts checkpoint.ts
  context/  compiler.ts artifacts.ts compaction.ts tokenizer.ts
  provider/ openai-chat.ts openai-responses.ts types.ts retry.ts
  scope/    gate.ts resolver.ts budget.ts childguard/ (preload shim)
  log/      events.ts http-log.ts digest.ts
  store/    sqlite.ts notes.ts index.ts
  tools/    bash.ts http.ts net.ts recall.ts notes.ts diff.ts transform.ts
            mutate.ts job.ts session.ts verify.ts report.ts scope.ts
            fs.ts grep.ts todo.ts registry.ts
  runner/   queue.ts watcher.ts notify.ts
  ui/       render.ts
bin/nightjar
tests/
```

## 14. แผนสร้าง (ลำดับ)

1. โครง + provider + agent loop + event log + TUI ขั้นต่ำ (รันได้จริง)
2. Context engine (artifact + recall + compaction + cache discipline)
3. Tool set กลุ่มแรก: bash/fs/grep/http/net/transform
4. Scope gate + child guard + budget + audit
5. กลุ่มข้อมูล: notes/recall/diff/mutate + FTS
6. verify + report + session/fork
7. runner unattended + watcher + notify + resume
8. dogfood กับ lab ที่อนุญาต (local testbed) แล้ววัดผล: cache hit, false positive, จำนวน turn ต่อ finding

## 15. ตัวชี้วัดความสำเร็จ

- cache hit > 70% ใน run ยาว
- 0 request ออกนอก scope ใน dogfood ที่ตั้งใจยั่ว
- finding ที่ `verify` ผ่าน ≥ 80% ไม่ถูกตีกลับว่า false positive
- RAM < 300 MB, resume หลัง kill ได้ 100%
- token ต่อ finding ลดลงเมื่อเทียบกับ agent ทั่วไปในงานเดียวกัน

## 16. ความเสี่ยงที่รู้ตัว

- L2 child guard ไม่ airtight (แก้ด้วย L3 เมื่อมี root/VM)
- 3 GB RAM จำกัดการทดสอบแบบขนาน — v1 จึงรันทีละ session
- โมเดลที่ไม่มี prompt caching จะได้ประโยชน์น้อยลง (ยังทำงานได้)
- harness ที่ไม่จำกัดโมเดล = ต้องพึ่ง scope gate ให้ดี ถ้า scope ผิด result ผิดทันที

## 17. ชื่อและของที่ผมเลือกเอง (แก้ได้)

- ชื่อโปรเจกต์ `nightjar`, daemon `nightjard`
- TypeScript/Node 26, zero native dep (ยกเว้น preload shim ที่ compile ด้วย gcc)
- SQLite ผ่าน `node:sqlite`
- TUI แบบ ANSI streaming
