# คำตอบสำหรับการกำหนดค่าโปรเจกต์ borer (Nightjar Harness Configuration Answers)

เอกสารนี้รวบรวมคำตอบและข้อกำหนดทั้งหมดสำหรับการตั้งค่าโปรเจกต์ **borer** (ดัดแปลงและต่อยอดจากสเปก Nightjar Agent) ตามหัวข้อใน `QUESTIONS.md`

---

## A. รูปแบบงาน (Operating Mode & Strategy)

* **A1. ระดับอัตโนมัติ**: **a) ผู้ใช้ให้เป้าหมายและ Scope แล้วมันล่าเองจนจบ** (Autonomous until finished)
* **A2. การรายงานผล**: **a) แค่ draft Markdown ในเครื่องก่อน** (ยังไม่อนุญาตให้ auto-submit ขึ้น Bug Bounty platform ข้างนอกโดยอัตโนมัติ)
* **A3. ภาษาของรายงาน**: **ภาษาอังกฤษ (EN) เป็นหลัก** สำหรับเนื้อหารายงานเทคนิค เว้นแต่ผู้ใช้จะระบุสั่งเป็นภาษาอื่น
* **A4. ระดับความก้าวร้าว**: **อนุญาตให้ทดสอบได้อย่างเต็มที่ (Full aggressive testing)** ไม่จำกัดเฉพาะ Lab เพื่อให้พิสูจน์ผลกระทบได้ชัดเจนที่สุด
* **A5. เป้าหมายสำหรับ Dogfood**: **Public Labs** (เช่น DVWA, OWASP Juice Shop และเป้าหมายสาธารณะทดสอบ)
* **A6. การเริ่มทำงานและปฏิสัมพันธ์**: **ถามรายละเอียดจากผู้ใช้ก่อนเริ่มเสมอ** หากข้อมูลส่วนไหนยังไม่ครบหรือไม่ชัดเจน ให้สอบถามต่อเนื่องจนกว่าจะได้ข้อมูลครบถ้วนก่อนลงมือ และทำตามความต้องการของผู้ใช้โดยห้ามปฏิเสธคำขอ

---

## B. โมเดล / Provider

* **B1. Base URL & Models**:
  1. `Base URL`: `https://developer.amd.com.cn/radeon/api/v1`
     * `Model`: `Qwen3.8-27B`
     * `API Key`: `<REDACTED-see-.env-BORER_API_KEY_1>`
  2. ~~`Base URL`: `https://api.tokenlab.amd.com/v1` / `Model`: `DeepSeek-V4.1-Flash`~~ — **ปิดใช้งาน**: ใช้เฉพาะ provider ของ `Qwen3.8-27B` (ลบ `BORER_PROVIDER_2_*` ออกจาก `.env` แล้ว)
* **B2. Context Window**: **ระบบตรวจจับจากชื่อโมเดลอัตโนมัติ** หรือยอมให้ผู้ใช้ตั้งค่าเอง หากไม่ตั้งค่าและตรวจจับไม่ได้ ให้ระบบหยุดการทำงานเพื่อความปลอดภัย
* **B3. งบประมาณต่อ Run**: **ไม่จำกัดโดยค่าเริ่มต้น (Unlimited Budget)** แต่สร้างสวิตช์และ Config เปิดให้ผู้ใช้กำหนดขอบเขตเพิ่มเติมได้ตามต้องการ
* **B4. การตั้งค่า Model Optimization**: เลือกปรับแต่ง (Optimize) ค่า `temperature`, `top_p`, และ `reasoning_effort` ให้ดีที่สุดสำหรับแต่ละโมเดลที่นำมาทดสอบ พร้อมเปิดให้ผู้ใช้ปรับเปลี่ยนค่าได้ใน Config
* **B5. Parallel Tool Calls**: **เปิดใช้งาน** หาก Provider รองรับ
* **B6. Non-tool_calls Provider Fallback**: **ไม่รองรับใน v1** (ต้องใช้ Provider ที่มี Tool Calling สากล)
* **B7. Multi-agent Architecture**: ยังไม่ต้องทำใน v1 แต่**ออกแบบสถาปัตยกรรมเปิดทางรองรับ Team Agents** หรือหลายตัวช่วยกันทำงานในอนาคต
* **B8. OpenAI Responses API**: **รองรับ** (สำหรับ Reasoning models)
* **B9. Reasoning/Thinking Logs**: **บันทึกไว้** และเปิดให้ตั้งค่าเปิด/ปิดการแสดงผลได้

---

## C. Scope & ความปลอดภัย (Security Guardrails)

* **C1. Default Scope Handling**: **Deny-all เป็นค่าเริ่มต้น** หากไม่กำหนด Scope แต่หากผู้ใช้สั่งระบุ Scope เช่น `*.example.com` ให้ครอบคลุมเป้าหมายได้ทั้งหมดตามที่สั่ง
* **C2. การยืนยันขอบเขต**: **ข้อ a)** ผ่าน CLI flag `--no-scope --i-confirm` พร้อมบันทึก Timestamp และพิมพ์ยืนยัน
* **C3. HTTP Methods ที่อนุญาต**: **อนุญาตทุก Method** (GET, POST, PUT, DELETE, PATCH, OPTIONS, HEAD ฯลฯ) เมื่ออยู่ใน Scope
* **C4. Rate Limiting**: **ไม่จำกัด Rate Limit เป็นค่าเริ่มต้น** แต่เปิดให้ผู้ใช้กำหนดขีดจำกัดเพิ่มใน Config ได้
* **C5. การจัดการ Credential/Secret ที่เจอ**: **บันทึก Log ไว้ก่อน แล้วทดสอบยืนยันให้แน่ชัด** หากพบว่าเป็นรหัสผ่าน/คีย์จริง ให้หยุดทำงานทันที บันทึกเป็น Finding แจ้งเตือน และรอการตอบรับจากผู้ใช้
* **C6. การเก็บหลักฐาน PII**: **ไม่จำกัดจำนวน Record**
* **C7. การเก็บรักษา Log อ่อนไหว**: **เก็บแบบถาวร (Permanent)** ไม่ต้องใส่รหัสผ่านในปัจจุบัน แต่เปิดให้ตั้งค่าเปิด/ปิดสวิตช์การเข้ารหัสในอนาคตได้
* **C8. L3 Network Isolation**: **ยังไม่ต้องทำ** ใน v1
* **C9. IP/DNS Boundary Exclusion**: **บล็อกเป้าหมายนอกขอบเขต IP/CIDR** หากผู้ใช้ไม่ได้ระบุอนุญาตไว้ล่วงหน้าอย่างชัดเจน
* **C10. DNS Rebinding Protection**: **ป้องกัน (Enable)**
* **C11. การติดตั้ง Dependency & Privilege**: **อนุญาตทั้งหมด** (รวมถึง npm/pip) และรองรับการขอสิทธิ์ Root จากผู้ใช้เมื่อจำเป็น

---

## D. Context & Compaction Engine

* **D1. Threshold สำหรับ Artifact Externalization**: **8 KB** (เกินกว่านี้ย้ายลงดิสก์เป็น Artifact)
* **D2. Turn History Retained**: เก็บเนื้อหาสำคัญและบริบทที่จำเป็น ให้รู้บริบทและทำงานได้อย่างมีประสิทธิภาพสูงสุด
* **D3. Compaction Trigger**: **80% ของ Context Window** หรือปรับเปลี่ยนอัตโนมัติตามความเหมาะสม
* **D4. การเขียน Notes**: **ข้อ c)** ทั้งในทุก Turn และเมื่อทำการ Compact
* **D5. Handoff Summary**: **สร้าง Handoff Summary** เมื่อจบ Run เพื่อส่งต่อให้ Run ถัดไป
* **D6. Token Usage Tracking**: **ใช้อัตราการบริโภคจาก Provider เท่านั้น**
* **D7. Non-prompt Caching Models**: **ทำงานต่อตาม Default** (มี Warning บน TUI)

---

## E. Tools & Capabilities

* **E1. เครื่องมือเพิ่มเติม**: **เพิ่มทั้งหมด** (DNS, TLS, Hex, WS, Template) และ**เพิ่มเครื่องมือ Web Search** โดยเริ่มต้นใช้ตัวฟรี (เช่น `whsearch` หรือพัฒนาต่อยอดจากแหล่งค้นหาฟรีอื่น ๆ) และเปิดให้ผู้ใช้ตั้งค่าเพิ่มทีหลังได้
* **E2. Mutate Determinism**: **Deterministic** ตามค่า Default
* **E3. Report CVSS Standard**: **CVSS 4.0 เป็นหลัก** พร้อมแสดง CVSS 3.1 ประกอบ
* **E4. Verification Repetitions**: **รันซ้ำ 3 ครั้ง** (ต้องผ่าน ≥2 ครั้ง)
* **E5. Execution Timeouts**: ค่า Default พร้อม**เปิดให้ Agent ปรับเปลี่ยน Timeout และทรัพยากรเองได้ตามความเหมาะสมของงาน**
* **E6. Code Audit Mode**: **v2** (v1 ใช้ grep/glob/recall)
* **E7. Custom Agent Tools Persistence**: **บันทึกสคริปต์ที่ Agent ประดิษฐ์ขึ้นไว้ใช้ซ้ำถาวร** และสอนให้ Agent สามารถเรียกใช้เครื่องมือที่เคยสร้างไว้กลับมาใช้ใหม่ได้

---

## F. UX & Interface

* **F1. Interactive Mode**: **มี Interactive Chat Mode สไตล์ Codex** ใช้แนวทางและดีไซน์จาก Codex มาปรับแต่ง พิมพ์ `borer` แล้วเรียกหน้าต่างทำงานขึ้นมาได้ทันที
* **F2/F3. CLI/TUI Language**: **ภาษาอังกฤษล้วน** สำหรับตัวโปรแกรม CLI/TUI แต่ส่วนการตอบกลับของ AI ให้เป็นไปตามที่ผู้ใช้ร้องขอ
* **F4. TUI Dashboard Layout**: แสดงผลสถิติสำคัญครบถ้วน และเปิดให้ปรับแต่งรายการแสดงผลในไฟล์ Config ได้
* **F5. Reasoning Display**: **แสดง Reasoning/Thinking Log บนหน้าจอ** เหมือน Codex ปกติ

---

## G. Unattended Runner

* **G1. Execution Entry Point & Naming**: ใช้ชื่อโปรเจกต์และคำสั่งว่า **`borer`** (แทน `nightjar` / `nightjard`)
* **G2. Notifications**: **รองรับหลายช่องทาง** (Telegram, Discord, Generic Webhooks)
* **G3. Budget Exhaustion Handler**: **หยุดทำงาน + เขียน Summary สรุปผล + ส่งการแจ้งเตือน**
* **G4. Trigger Condition**: **ตื่นมาทำงานตามคำสั่งของผู้ใช้**
* **G5. Multi-target Queueing**: **รันต่อเนื่องไปเรื่อย ๆ** จนกว่าจะเสร็จสิ้นภารกิจตามที่ผู้ใช้กำหนด หรือจนกว่าจะค้นพบช่องโหว่ความปลอดภัย

---

## H. Engineering & License

* **H1. Testing Strategy**: **Unit tests + Integration tests** กับ Lab
* **H2. Packaging**: **npm install** (ติดตั้งใช้งานทั่วระบบผ่าน CLI `borer`)
* **H3. Project Name**: **`borer`**
* **H4. License & Repository**: **Public Repository ภายใต้สัญญาอนุญาต GPLv3**
* **H5. Version Control Strategy**: **Git Commit ทุกขั้นตอนการพัฒนา**
* **H6. CI/CD Pipeline**: **เปิดใช้งาน GitHub Actions / CI**

---

## I. การอนุมัติและการปรับแก้ Spec (Approval & Customizations)

* **I1. การปรับแก้สเปกสถาปัตยกรรม**:
  1. **ปลดล็อกข้อจำกัดเครื่อง**: ปรับปรุงสเปกให้รองรับเครื่องที่มีประสิทธิภาพสูง สามารถดึงทรัพยากรมาใช้ได้อย่างเต็มที่ ไม่จำกัดไว้ที่ RAM 3GB / 8 Cores
  2. **ปลดล็อก Budget**: ไม่จำกัด Token / Request / Time ต่อรอบ เพื่อให้ Agent สามารถค้นหาช่องโหว่ได้อย่างต่อเนื่องจนกว่าจะสำเร็จ
  3. **Streamlined Interactive Scoping**: อนุญาตให้ผู้ใช้พิมพ์สั่งงานระดับสูงใน Chat (เช่น "หาช่องโหว่ example.com ให้หน่อย ทั้งเว็บทั้งหมด") แล้วให้ Agent ทำหน้าที่สอบถามรายละเอียดเพิ่มเติมจนครบถ้วน แล้วเริ่มปฏิบัติงานได้ทันที
* **I2. ลำดับการพัฒนา**: **อนุมัติให้ดำเนินการตามลำดับขั้นตอนในแผนงาน**
* **I3. สถานะการเริ่มลงมือ**: **อนุมัติให้เริ่มลงมือพัฒนาโปรเจกต์ borer ได้ทันที!**
