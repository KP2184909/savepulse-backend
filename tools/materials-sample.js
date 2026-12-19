"use strict";
// Render an internal review copy only. No mail transport or subscriber lookup.
const {materialsFor}=require("../src/materials");
const {materialCost,tonneRow}=require("../public/materials/cost");
const fmt=(x,d=2)=>x.toLocaleString("en-US",{minimumFractionDigits:2,maximumFractionDigits:d});
const time=x=>new Date(x).toLocaleString("th-TH",{timeZone:"Asia/Bangkok",dateStyle:"medium",timeStyle:"short"});
const signals=Object.fromEntries(JSON.parse(require("node:fs").readFileSync(0,"utf8")).assets.map(x=>[x.symbol,x]));
const rows=materialsFor({paidPlan:"business"},signals);
if(rows.some(r=>r.state!=="available")) throw Error("Incomplete sample");
const units={pound:"ปอนด์",barrel:"บาร์เรล","metric tonne":"ตัน",MMBtu:"MMBtu"};
const copper=tonneRow(rows.find(r=>r.symbol==="COPPERUSD"));
const quote=12300, freight=1200, processing=800;
const cost=materialCost(copper,10,quote);
const table=rows.map(r=>`<tr><td style="padding:10px 4px;border-bottom:1px solid #dfecea">${r.th}<br><small style="color:#54716e">${time(r.receivedAt)}</small></td><td align="right" style="border-bottom:1px solid #dfecea"><b>${fmt(r.price,5)}</b><br>${r.currency==="US cents"?"เซนต์สหรัฐ":r.currency}/${units[r.unit]}</td></tr>`).join("");
const html=`<div lang="th" style="max-width:600px;margin:auto;color:#103d40;font:16px/1.65 Arial,sans-serif">
<div style="background:#084e51;color:white;padding:20px;border-radius:14px">SavePulse Business · $59 / เดือน<h2 style="margin:6px 0">ตรวจใบเสนอราคาวัตถุดิบ</h2>ตัวอย่างภายใน · ${time(new Date())} น. เวลาไทย</div>
<p>ถ้าโรงงานสั่งทองแดง 10 ตันที่ราคาเสนอสมมติ 12,300 USD/ตัน ราคาวัตถุดิบรวมจะสูงกว่าราคาอ้างอิง <b>${fmt(cost.difference)} USD (${fmt(100*cost.difference/cost.reference)}%)</b> ก่อนรวมค่าใช้จ่ายอื่น</p>
<div style="background:#eaf6f3;padding:16px;border-radius:12px"><b>ตัวอย่างสำหรับโรงงานสายไฟ</b><br>
ราคาอ้างอิง ${fmt(copper.price)} USD/ตัน × 10 ตัน ≈ ${fmt(cost.reference)} USD<br>
ยอดเสนอสมมติ ${fmt(cost.supplier)} USD<br>
ส่วนต่างต่อหนึ่งตัน ${fmt(quote-copper.price)} USD<br>
ค่าขนส่งสมมติ 1,200 USD · ค่าแปรรูปสมมติ 800 USD<br>
<b>ยอดรวมตามตัวอย่าง ${fmt(cost.supplier+freight+processing)} USD</b> ก่อนภาษีและค่าใช้จ่ายอื่น</div>
<p>ถามผู้ขายก่อนเทียบว่าเกรดทองแดงและวันส่งมอบตรงกันไหม รวมค่าขนส่งหรือแปรรูปแล้วหรือยัง ส่วนต่างนี้ยังสรุปเป็นเงินประหยัดไม่ได้</p>
<h3>ราคาอ้างอิง 7 รายการ</h3><table width="100%" style="border-collapse:collapse;font-size:15px"><tr><th align="left">สินค้าและเวลาที่ระบบรับ (ไทย)</th><th align="right">ราคาต่อหน่วย</th></tr>${table}</table>
<p style="color:#496663;font-size:14px">ข้อมูลรายวันจากระบบ SavePulse ใช้สัญญาล่วงหน้าต่อเนื่องซึ่งอาจเปลี่ยนเมื่อเปลี่ยนเดือนสัญญา ราคาเสนอจริงขึ้นกับผู้ขาย ตารางแสดงเวลารับข้อมูล ราคาทองแดงแปลงจากปอนด์โดยใช้ 1 ปอนด์ = 0.45359237 กก. คำนวณก่อนปัดเศษ</p>
<p>ช่วยตรวจว่าหน่วยที่ใช้ตรงกับใบเสนอราคาของทีมจัดซื้อหรือไม่ และอยากเห็นตัวอย่างสินค้าชนิดใดเป็นอันดับถัดไปครับ</p></div>`;
process.stdout.write(html);
