# คำถามก่อนลงมือสร้าง nightjar

ตอบในไฟล์นี้ (แก้ใต้แต่ละข้อ) หรือตอบในแชทเป็นข้อ ๆ ก็ได้
ข้อไหนไม่ตอบ = ผมใช้ **[default]** ที่พิมพ์ไว้
ข้อที่ขึ้น ⛔ = จำเป็นต่อการรันจริง (ถ้าไม่มี ผมสร้างโค้ดได้แต่ dogfood ไม่ได้)

---

## A. รูปแบบงาน

**A1.** agent ควรทำอะไรได้เอง vs ต้องรอผู้ใช้สั่ง
- a) ผู้ใช้ให้เป้า+scope แล้วมันล่าเองจนจบ (แนะนำ)
- b) ผู้ใช้สั่งทีละขั้น
- c) ทั้งสองโหมด สลับได้
**[default: c — `nightjar run` = ล่าเอง, `nightjar chat` = สั่งทีละขั้น]**

**A2.** ให้ auto-submit report เข้า HackerOne/Bugcrowd API ไหม
- a) แค่ draft markdown ในเครื่อง
- b) draft + ปุ่มกดส่ง (manual)
- c) ยิง API อัตโนมัติเมื่อ verify ผ่าน
**[default: a]**

**A3.** ภาษา report: EN / TH / ทั้งคู่ (EN เป็นหลัก, TH เป็นสรุปให้คุณอ่าน)
**[default: EN ตัว report + TH summary.md]**

**A4.** ระดับความก้าวร้าว: ยอมให้พิสูจน์ผลกระทบแบบ destructive ไหม (เช่น ลบข้อมูล 1 record ใน lab ของเราเองเพื่อพิสูจน์ RCE/IDOR)
- a) ห้ามทุกกรณี
- b) อนุญาตเฉพาะ target ที่ทำเครื่องหมาย `lab: true` ใน scope
**[default: b]**

**A5.** เอา target อะไรมาทดสอบ harness ตัวเองก่อน (dogfood)
- a) เขียน vulnerable app เองด้วย Node (ไม่มี dependency, RAM ต่ำ) — ผมแนะนำ
- b) ใช้ของจริงที่คุณมีสิทธิ์ (ต้องบอกว่าเป็นตัวไหน)
- c) public lab (DVWA/Juice Shop) — ต้องโหลด/docker ซึ่งเครื่องยังไม่มี
**[default: a — ผมเขียน lab เอง ครอบคลุม IDOR, SQLi, SSRF, XSS, auth bypass, path traversal, deserialization, race]**

**A6.** ให้ agent เริ่มจาก recon เอง (ไล่ enumerate endpoint จากหน้าที่เจอ) หรือยิงเฉพาะ endpoint ที่ผู้ใช้ให้
**[default: ทำได้ทั้งคู่ แต่ unattended เริ่มจาก seed URL ที่ผู้ใช้ให้]**

---

## B. โมเดล / Provider

**B1.** ⛔ base URL + ชื่อโมเดลที่จะใช้ทดสอบ (เว้นว่างได้ถ้ายังไม่มี แต่จะรันไม่ได้)

**B2.** context window ของโมเดลนั้นเท่าไหร่ — 32k / 128k / 200k / 1M / อื่น ๆ
**[default: 128k, ตั้งได้ใน config]**

**B3.** งบต่อ run: tokens / จำนวน request / เวลา — เท่าไหร่
**[default: 2M tokens, 5000 requests, 4 ชั่วโมง]**

**B4.** temperature / top_p / reasoning effort default
**[default: temperature ตาม provider (ไม่ตั้ง), reasoning effort = provider default, เปิดให้ override ต่อ run]**

**B5.** ใช้ parallel tool calls (โมเดลเรียกหลาย tool พร้อมกันใน 1 turn) ไหม
**[default: เปิด ถ้า provider รองรับ]**

**B6.** ต้องรองรับ provider ที่ไม่มี tool_calls (ต้องใช้ JSON mode + parse เอง) ไหม
**[default: ไม่ทำใน v1 — ต้องมี tool_calls]**

**B7.** ต้องการ model router ไหม (โมเดลใหญ่ล่า + โมเดลเล็กร่าง notes/สรุป เพื่อประหยัด)
**[default: ไม่ทำใน v1 — โมเดลเดียว ง่ายกว่าและ context ต่อเนื่องกว่า]**

**B8.** ต้องรองรับ `responses` API ของ OpenAI (สำหรับ reasoning model) ไหม
**[default: ทำ เพราะเป็น endpoint หลักของ OpenAI ตอนนี้]**

**B9.** เก็บ reasoning/thinking ของโมเดลลง log ไหม
**[default: เก็บลง events.jsonl แต่ไม่ echo กลับถ้า provider ไม่ต้องการ]**

---

## C. Scope & ความปลอดภัย

**C1.** ถ้าไม่มีไฟล์ scope เลย → ปฏิเสธทุก network call (deny-all) ใช่ไหม
**[default: deny-all]**

**C2.** "ผู้ใช้ยืนยันว่าไม่มี scope" ต้องทำผ่านอะไร
- a) CLI flag `--no-scope --i-confirm` + บันทึก timestamp + ต้องพิมพ์ชื่อยืนยัน
- b) แค่ flag
**[default: a]**

**C3.** default method ที่อนุญาตเมื่อ scope ไม่ระบุ
- a) GET/HEAD/OPTIONS เท่านั้น
- b) ทุก method
**[default: a]**

**C4.** rate limit default — rps และ max_requests
**[default: 5 rps, 5000 requests/run, body cap 256 KB]**

**C5.** เมื่อเจอ credential/secret จริงของระบบเป้าหมาย ให้ทำอะไร
- a) หยุดใช้ต่อทันที + บันทึกเป็น finding + แจ้งเตือน (แนะนำ)
- b) ทดสอบต่อแบบไม่ทำลาย
**[default: a]**

**C6.** ข้อมูล PII ที่เจอ: เก็บสูงสุดกี่ record เป็นหลักฐาน
**[default: 5 records, redact field: password/token/ssn/card]**

**C7.** log ที่มีข้อมูลอ่อนไหว: เก็บนานแค่ไหน / เข้ารหัสไหม
**[default: เก็บ 30 วัน, ไม่เข้ารหัส (เครื่องส่วนตัว), มี `nightjar purge`]**

**C8.** L3 enforcement (network namespace + iptables) ทำเลยไหม — ต้อง root
**[default: ทำ interface ไว้, ยังไม่ทำ implementation ใน v1]**

**C9.** ถ้า scope มี wildcard `*.example.com` แล้วเจอ host ที่ resolve ไป IP นอก CIDR ที่อนุญาต → block ใช่ไหม
**[default: block + log]**

**C10.** ต้องกัน DNS rebinding (resolve แล้วเช็ค IP จริงทุกครั้ง รวม redirect) ไหม
**[default: กัน]**

**C11.** อนุญาตให้ agent ติดตั้ง dependency จาก internet (npm/pip) ระหว่างทำงานไหม
- a) ห้าม
- b) อนุญาตแต่ต้องผ่าน scope gate + log
**[default: b เฉพาะ npm/pip registry ที่อยู่ใน scope allowlist]**

---

## D. Context / Compaction

**D1.** tool result ใหญ่แค่ไหนถึงย้ายไป artifact
**[default: 8 KB inline, เกินกว่านั้น → artifact + descriptor]**

**D2.** เก็บ turn ล่าสุดแบบคำต่อคำกี่ turn
**[default: 12 turn หรือ 30% ของ budget แล้วแต่ค่าไหนน้อยกว่า]**

**D3.** compact ที่กี่ % ของ context
**[default: 80%]**

**D4.** ให้โมเดลเขียน notes เองตอนไหน
- a) ทุก turn (harness เตือนให้เขียนเมื่อมีของใหม่)
- b) เฉพาะตอน compact
- c) ทั้งสอง
**[default: c]**

**D5.** จบ run ต้องสร้าง "handoff summary" ให้ run ถัดไปอ่านไหม (ทำงานต่อจากรอบก่อน)
**[default: ทำ]**

**D6.** token นับจาก usage ของ provider เท่านั้น หรือมี local counter ไว้ pre-check ก่อนยิง
**[default: usage เป็นหลัก + local estimate เป็น safety margin]**

**D7.** ถ้าโมเดลไม่รองรับ prompt caching → ยังรันไหม (ช้ากว่า แพงกว่า)
**[default: รันได้, TUI แสดง warning]**

---

## E. Tools

**E1.** 12 ตัวใน spec พอไหม อยากเพิ่มอะไรอีก — ตัวที่ผมกำลังชั่งใจ:
- `dns` (resolve/records/reverse, ผ่าน scope gate)
- `tls` (อ่าน cert chain, SNI, ALPN, cipher — ไม่ใช้ openssl)
- `hex`/`disasm` (hexdump, strings, ELF header parse — สำหรับ binary target)
- `ws` (websocket client)
- `graphql` (introspection + query builder)
- `template` (สร้างไฟล์สคริปต์จาก template ให้โมเดลแก้ต่อ — ประหยัด token)
- `doc` (อ่าน PDF/DOCX/XLSX ในเครื่องเพื่อหา endpoint/credential ที่ฝังอยู่)
- `apk` (apktool มีแล้ว: unzip/extract manifest/strings)
- `search_web` (ค้นเว็บ — มีประโยชน์เรื่อง CVE/tech fingerprint แต่กินเครดิต)
**[default: เพิ่ม dns, tls, hex, ws, template; ไม่เพิ่ม search_web ใน v1; doc/apk/graphql ไว้ v2]**

**E2.** `mutate` ต้อง deterministic (seed เดียวได้ผลเดิม) ไหม
**[default: deterministic + seed บันทึกใน event log]**

**E3.** `report` ใช้ CVSS 3.1 / 4.0 / ทั้งคู่
**[default: 4.0 เป็นหลัก + แสดง 3.1 ประกอบ]**

**E4.** `verify` รัน PoC ซ้ำกี่ครั้ง default และถ้าผลไม่คงที่ให้ตัดสินยังไง
**[default: 3 ครั้ง, ต้องผ่าน ≥2 ถึงนับว่ายืนยัน]**

**E5.** `bash` timeout / memory / output cap
**[default: timeout 120s (override ได้ถึง 900s), ulimit -v ไม่ตั้งใน v1, output ไม่ตัดแต่เกิน 8KB ไป artifact]**

**E6.** ต้องมี mode "อ่านโค้ดทั้ง repo" (white-box audit) ที่ index ไฟล์ทั้งโปรเจกต์ไหม
**[default: มีใน v2 — v1 ใช้ grep/glob/recall พอ]**

**E7.** tool ที่ agent สร้างเอง (เขียนสคริปต์แล้วรันซ้ำ) ควรถูกบันทึกเป็น tool ถาวรไหม
**[default: บันทึกเป็น `tools/local/<name>` ใน workspace แต่ไม่ auto-register เข้า schema]**

---

## F. UX

**F1.** ต้องมี interactive chat mode (`nightjar chat`) ไหม หรือ run-only
**[default: มี]**

**F2.** ภาษา UI: TH / EN / ผสม
**[default: EN สำหรับ log/technical, TH สำหรับข้อความสรุป]**

**F3.** คำสั่งใน chat ที่อยากได้ (`/stop`, `/scope`, `/notes`, `/budget`, `/fork`, `/verify`, อื่น ๆ)

**F4.** แสดงอะไรใน TUI ทุก turn
**[default: turn #, tokens used/cached, tool ที่รัน, artifact id, เวลาที่ใช้]**

**F5.** ต้องการให้แสดง "โมเดลกำลังคิดอะไร" (ถ้า provider ส่ง reasoning ออกมา) หรือซ่อน
**[default: แสดงแบบจาง ๆ ปิดได้ด้วย flag]**

---

## G. Unattended runner

**G1.** เรียกยังไง — `nightjar run --scope scope.yaml --targets targets.txt` แล้วจบ / หรือมี daemon รัน cron
**[default: ทั้งคู่ — CLI ครั้งเดียว + `nightjard` สำหรับ cron]**

**G2.** notification: Telegram / Discord webhook / generic webhook / ไม่ต้อง
**[default: generic webhook + เปิด Telegram ได้ถ้าใส่ token]**

**G3.** budget หมดกลางคัน: หยุดเงียบ / หยุด + summary + แจ้งเตือน
**[default: หยุด + เขียน summary + แจ้ง]**

**G4.** watcher ควรTrigger จากอะไร (เพราะไม่มี third-party recon tools) — จากไฟล์ `targets.txt` ที่เปลี่ยน / จาก cron / จาก seed URL ใน DB
**[default: cron + diff ของ targets.txt]**

**G5.** ต้องการ queue ข้ามคืนหลายเป้าไหม (รันเป้าละ 4 ชม. × 3 เป้า)
**[default: มี queue, รันทีละเป้า (RAM)]**

---

## H. Engineering

**H1.** test: unit + integration กับ lab (A5) พอไหม หรืออยากได้ coverage ขั้นต่ำเท่าไหร่
**[default: unit ต่อ tool + integration 3 scenario กับ lab]**

**H2.** packaging: `npm link` ให้มีคำสั่ง `nightjar` / single-file bundle / ปล่อยเป็น npm package
**[default: npm link + `bin/nightjar`]**

**H3.** ชื่อ `nightjar` โอเคไหม (เปลี่ยนได้)
**[default: nightjar]**

**H4.** repo public หรือ private / ต้องการ LICENSE ไหม
**[default: private, ยังไม่ใส่ license]**

**H5.** ให้ผม commit git ทุกขั้นหรือปล่อยให้ commit ตอนจบ
**[default: commit ต่อ milestone]**

**H6.** ต้องการ CI (GitHub Actions) ไหม
**[default: ไม่ต้องใน v1]**

---

## I. อนุมัติ

**I1.** spec ใน `docs/superpowers/specs/2026-11-09-nightjar-design.md` — อนุมัติ / แก้ข้อไหน

**I2.** ลำดับสร้างตามข้อ 14 ของ spec ไหม (loop → context → tools → scope → ...)

**I3.** ให้ผมเริ่มได้เมื่อไหร่ — ตอนนี้เลย (ใช้ default ทุกข้อ) / รอคุณตอบก่อน
