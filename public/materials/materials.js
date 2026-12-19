"use strict";
const el = id => document.getElementById(id);
const language = new URLSearchParams(location.search).get("lang");
const th = language ? language === "th" : navigator.language.startsWith("th");
const t = (a,b) => th ? a : b;
const fmt = (n,d=2) => n.toLocaleString("en-US",{maximumFractionDigits:d,minimumFractionDigits:2});
const time = x => new Date(x).toLocaleString("en-GB",{timeZone:"Asia/Bangkok",dateStyle:"medium",timeStyle:"short"})+" ICT";
const title = r => th ? r.th : r.en;
const unit = r => th ? ({pound:"ปอนด์","metric tonne":"ตัน",barrel:"บาร์เรล"}[r.unit] || r.unit) : r.unit;
const label = r => r.currency+"/"+unit(r);
const fields = ["qty","quote","freight","fee"];
let selected;
document.documentElement.lang = t("th","en");
el("lang").textContent = t("English","ไทย");
el("lang").onclick = () => {const url=new URL(location.href); url.searchParams.set("lang",t("en","th")); location.assign(url)};
el("title").textContent=t("เทียบราคาเสนอซื้อวัตถุดิบ","Compare supplier quotes");
el("note").textContent=t("ราคาอ้างอิงจากสัญญาล่วงหน้าต่อเนื่อง อาจเปลี่ยนเมื่อเปลี่ยนเดือนสัญญา ตรวจสอบเกรดสินค้าและวันส่งมอบก่อนเทียบราคา ข้อมูลที่กรอกใช้ในหน้านี้เท่านั้น","Continuous futures can shift at contract rollover. Check grade and delivery dates before comparing. Your inputs stay on this page.");
el("question").textContent=t("ถามผู้ขายว่าราคารวมค่าแปรรูปหรือขนส่งแล้วหรือยัง เพื่อไม่ให้บวกซ้ำ ยอดนี้ยังไม่รวมภาษีและค่าใช้จ่ายอื่น","Ask whether processing or freight is already included to avoid double counting. Totals exclude taxes and other charges.");
el("print").textContent=t("พิมพ์สรุป","Print summary");
el("print").onclick=()=>window.print();
function calculate(){
  const out=el("result");
  const [qty,quote,freight,fee]=fields.map(id=>el(id).value===""?null:Number(el(id).value));
  const cost=materialCost(selected,qty,quote);
  if(!cost || fields.some(id=>!el(id).validity.valid) || freight>1e12 || fee>1e12 ||
     Date.now()-Date.parse(selected.receivedAt)>36*3600000 || Date.now()-Date.parse(selected.barTime)>72*3600000){
    out.textContent=t("ตรวจจำนวน ราคา และอายุข้อมูล แล้วโหลดใหม่หากข้อมูลเก่า","Check quantity, prices and timestamps. Reload if outdated.");return;
  }
  const cash=n=>fmt(n)+" "+cost.currency;
  const lines=[t("มูลค่าอ้างอิง","Benchmark total")+"  "+cash(cost.reference)];
  if(quote!=null) lines.push(t("ยอดเสนอของผู้ขาย","Supplier subtotal")+"  "+cash(cost.supplier),
    t("ราคาเสนอลบราคาอ้างอิงต่อหน่วย","Quote minus benchmark per unit")+"  "+fmt(quote-selected.price,5)+" "+label(selected),
    t("ส่วนต่างรวมก่อนค่าใช้จ่าย","Total difference before extras")+"  "+cash(cost.difference)+" ("+fmt(cost.difference/cost.reference*100)+"%)",
    t("ยอดผู้ขายรวมขนส่งและแปรรูป","Supplier total incl. freight and processing")+"  "+cash(cost.supplier+(fee??0)+(freight??0)));
  else lines.push(t("ใส่ราคาเสนอเพื่อดูส่วนต่าง","Enter a supplier quote to compare."));
  out.textContent=lines.join("\n");
}
function choose(r){
  selected=r;
  fields.forEach(id=>el(id).value="");
  el("qty").value="1";
  const currency=r.currency==="US cents"?"USD":r.currency;
  el("ref").textContent=t("อ้างอิง ","Reference ")+fmt(r.price,6)+" "+label(r)+" · "+t("รับเมื่อ ","Received ")+time(r.receivedAt);
  el("qtyLabel").textContent=t("จำนวน","Quantity")+" ("+unit(r)+")";
  el("quoteLabel").textContent=t("ราคาผู้ขาย","Supplier price")+" ("+label(r)+")";
  el("freightLabel").textContent=t("ค่าขนส่งรวม","Total freight")+" ("+currency+")";
  el("feeLabel").textContent=t("ค่าแปรรูปรวม","Total processing")+" ("+currency+")";
  calculate();
}
function select(r){
  el("panel").hidden=false;
  el("name").textContent=title(r);
  for(const b of el("list").children)b.setAttribute("aria-pressed",String(b.dataset.id===r.symbol));
  const options=r.unit==="pound"?[r,tonneRow(r)]:[r];
  el("unit").replaceChildren(...options.map((x,i)=>new Option(label(x),i)));
  el("unit").onchange=()=>choose(options[el("unit").selectedIndex]);
  choose(r);
}
fields.forEach(id=>el(id).oninput=calculate);
async function load(){
  const status=el("status");
  status.textContent=t("กำลังตรวจสิทธิ์","Checking membership…");
  const token=localStorage.getItem("savepulse_session");
  const res=token && await fetch("/api/v1/business/materials",{cache:"no-store",headers:{authorization:"Bearer "+token}});
  if(!res || [401,403].includes(res.status)){
    status.textContent=t("สำหรับสมาชิก Business เท่านั้น กรุณายืนยันอีเมลสมาชิกแล้วกลับมาหน้านี้","Business members only. Verify your membership email and return here.");
    el("login").hidden=false;el("login").textContent=t("ยืนยันอีเมล","Verify email");return;
  }
  if(!res.ok) throw Error();
  const {materials}=await res.json();
  const ready=materials.filter(r=>r.state==="available");
  status.textContent=ready.length+" / "+materials.length+t(" รายการพร้อมเทียบราคา · เวลาไทย"," available · Bangkok time");
  for(const r of materials){
    const b=document.createElement("button"),price=document.createElement("b"),stamp=document.createElement("small");
    b.dataset.id=r.symbol;b.disabled=r.state!=="available";
    price.textContent=b.disabled?t("รอข้อมูล","Pending"):fmt(r.price,5)+" "+label(r);
    stamp.textContent=r.receivedAt?t("รับเมื่อ ","Received ")+time(r.receivedAt):"—";
    b.append(title(r),price,stamp);b.onclick=()=>{select(r);el("panel").scrollIntoView({block:"nearest"})};el("list").append(b);
  }
  if(ready.length) select(ready.find(r=>r.symbol===new URLSearchParams(location.search).get("symbol"))||ready[0]);
}
load().catch(()=>el("status").textContent=t("โหลดข้อมูลไม่ได้ กรุณาลองใหม่","Could not load prices. Please retry."));
