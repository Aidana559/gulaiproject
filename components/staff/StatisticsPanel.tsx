"use client";

import { useEffect, useState } from "react";

type Metric = { key: string; label: string; count: number };
type EventRow = { id: string; type: string; label: string; date: string; detail: string };
type Series = { key: string; previous: number; days: Record<string, number>; statuses: Record<string, number> };
type Rank = { label: string; count: number };
type Details = { categories: Rank[]; authors: Rank[]; popular: Rank[]; owners: number; borrowers: number; moderation: Rank[] };
type Result = { details: Details; series: Series[]; metrics: Metric[]; events: EventRow[] };
const labels: Record<string,string> = { users: "Новые пользователи", books: "Добавлено книг", bookings: "Бронирования", returned: "Возвращено книг", cancelled: "Отменено броней", reports: "Обработано жалоб", moderation: "Действия модерации", reviews: "Отзывы", messages: "Сообщения" };
const card = "rounded-2xl border border-[#e3dfd2] bg-[#fffdf7] p-5 shadow-sm";
const control = "rounded-xl border border-stone-300 bg-white/70 px-3 py-2 transition-colors duration-200 enabled:cursor-pointer enabled:hover:border-[#596740] enabled:hover:bg-[#596740] enabled:hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#596740]/40 disabled:cursor-not-allowed disabled:opacity-50";
function range(days: number) {
  const now = Date.now() + 18000000;
  return { from: new Date(now - (days - 1)*86400000).toISOString().slice(0,10), to: new Date(now).toISOString().slice(0,10) };
}
function csvCell(value: string | number) {
  const text = String(value);
  return '"' + (/^[\s]*[=+@-]/.test(text) ? "'" + text : text).replace(/"/g,'""') + '"';
}
export default function StatisticsPanel() {
  const [period,setPeriod] = useState("7");
  const [dates,setDates] = useState(() => range(7));
  const [applied,setApplied] = useState(() => range(7));
  const [data,setData] = useState<Result | null>(null);
  const [error,setError] = useState("");
  const [busy,setBusy] = useState(true);
  const [section,setSection] = useState("bookings");
  const [refresh,setRefresh] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setBusy(true); setError(""); setData(null);
    fetch(`/api/admin/statistics?${new URLSearchParams(applied)}`, { cache: "no-store", signal: controller.signal }).then(async r => {
      const result = await r.json();
      if (!r.ok) throw new Error(result.error ?? "Ошибка загрузки");
      if (!controller.signal.aborted) setData(result);
    }).catch(e => { if (!controller.signal.aborted) setError(e.message); }).finally(() => { if (!controller.signal.aborted) setBusy(false); });
    return () => controller.abort();
  }, [applied,refresh]);
  const events = data?.events ?? [];
  const colors: Record<string, string> = { books: "#596740", users: "#b6a27b", bookings: "#986f50" };
  const series = data?.series ?? [];
  const days = Array.from({ length: Math.max(0, Math.min(366, Math.round((Date.parse(applied.to)-Date.parse(applied.from))/86400000)+1)) }, (_, i) => new Date(Date.parse(applied.from)+i*86400000).toISOString().slice(0,10));
  const peak = Math.max(1, ...series.flatMap(s => Object.values(s.days)));
  const step = Math.max(1, Math.ceil(peak/4));
  const x = (i: number) => 42 + i*680/Math.max(1,days.length-1);
  const y = (n: number) => 180 - n*150/(step*4);
  const statuses = series.find(s=>s.key==="bookings")?.statuses ?? {};
  const parts = [{label:"Возвращено",count:statuses.returned??0,color:"#596740"},{label:"Активные",count:(statuses.reserved??0)+(statuses.borrowed??0),color:"#b6a27b"},{label:"Отменено",count:statuses.cancelled??0,color:"#986f50"}];
  const total = Object.values(statuses).reduce((a,b)=>a+b,0);
  const other = total-parts.reduce((a,b)=>a+b.count,0);
  if(other>0) parts.push({label:"Другие",count:other,color:"#99958a"});
  function download() {
    if (!data) return;
    const rows = [["Период с",applied.from],["Период по",applied.to],["Показатель","Количество"],...data.metrics.map(m => [labels[m.key] ?? m.label,m.count]),[],["Последние 100 событий каждого типа"],["Дата (ISO)","Событие","Описание"],...events.map(e => [e.date,e.label,e.detail])];
    const url = URL.createObjectURL(new Blob(["\ufeff"+rows.map(r => r.map(csvCell).join(";")).join("\r\n")],{type:"text/csv;charset=utf-8"}));
    const a = document.createElement("a"); a.href=url; a.download=`statistics-${applied.from}-${applied.to}.csv`; a.click(); setTimeout(() => URL.revokeObjectURL(url),1000);
  }
  return <div className="mt-5 space-y-5">
    <div className={card}>
      <div className="flex flex-wrap gap-2">{["7","30","90","custom"].map(p => <button key={p} type="button" className={`${control} ${period===p ? "!bg-[#596740] text-white" : ""}`} onClick={() => {setPeriod(p);if(p!=="custom"){const r=range(Number(p));setDates(r);setApplied(r);}}}>{p==="custom"?"Свой период":`${p} дней`}</button>)}</div>
      <form className="mt-4 flex flex-wrap items-end gap-3" onSubmit={e=>{e.preventDefault();setApplied({...dates});}}>
        <label className="text-sm">С<input className={`${control} block`} type="date" required value={dates.from} max={dates.to} onChange={e=>{setPeriod("custom");setDates({...dates,from:e.target.value});}}/></label>
        <label className="text-sm">По<input className={`${control} block`} type="date" required value={dates.to} min={dates.from} onChange={e=>{setPeriod("custom");setDates({...dates,to:e.target.value});}}/></label>
        <button className={control} type="submit">Применить</button><button className={control} type="button" onClick={()=>setRefresh(n=>n+1)}>Обновить</button><button className={control} type="button" disabled={!data||busy} onClick={download}>Скачать CSV</button>
      </form>
    </div>
    {busy && <p role="status">Загрузка статистики...</p>}{error && <p role="alert" className="text-red-700">{error}</p>}
    {data && <>
    <section className={card}>
      <div className="grid gap-5 sm:grid-cols-3 sm:divide-x sm:divide-stone-200">
        {series.map(s=>{const count=data.metrics.find(m=>m.key===s.key)?.count??0;const delta=count-s.previous;return <div key={s.key} className="sm:px-4"><p className="text-sm text-stone-600">{labels[s.key]}</p><p className="my-2 text-4xl text-[#485735]">{count}</p><p className="text-sm text-stone-600">{delta>0?"+":""}{delta} к предыдущему периоду</p></div>;})}
      </div>
      <div className="mt-6 border-t border-stone-200 pt-5"><h2 className="text-xl">Динамика активности</h2><div className="my-3 flex flex-wrap gap-4">{series.map(s=><span key={s.key} className="flex items-center gap-2 text-sm"><span className="h-3 w-3 rounded-full" style={{background:colors[s.key]}}/>{labels[s.key]}</span>)}</div>
      <div className="overflow-x-auto"><svg viewBox="0 0 750 215" className="min-w-[500px] w-full" role="img" aria-label="Динамика активности по дням">
      {Array.from({length:5},(_,i)=><g key={i}><line x1={42} x2={722} y1={y(i*step)} y2={y(i*step)} stroke="#ded8ca" strokeDasharray="4 4"/><text x={34} y={y(i*step)+4} textAnchor="end" fontSize="11" fill="#78716c">{i*step}</text></g>)}
      {days.map((d,i)=>(i%Math.max(1,Math.ceil(days.length/8))===0||i===days.length-1)&&<text key={d} x={x(i)} y={202} textAnchor="middle" fontSize="11" fill="#78716c">{d.slice(8)}.{d.slice(5,7)}</text>)}
      {series.map(s=><g key={s.key}><polyline points={days.map((d,i)=>`${x(i)},${y(s.days[d]??0)}`).join(" ")} fill="none" stroke={colors[s.key]} strokeWidth="2.5" strokeLinejoin="round"/>{days.map((d,i)=><circle key={d} cx={x(i)} cy={y(s.days[d]??0)} r={days.length>90?2:4} fill={colors[s.key]}><title>{d}: {labels[s.key]} — {s.days[d]??0}</title></circle>)}</g>)}
      </svg></div></div>
    </section>
    <section className={card}><h2 className="text-xl">Результаты бронирований</h2><p className="mt-1 text-sm text-stone-500">Текущие статусы бронирований, созданных за выбранный период.</p><div className="mt-4 flex flex-wrap items-center gap-8"><svg viewBox="0 0 120 120" className="w-36" role="img" aria-label={`Всего бронирований: ${total}`}><circle cx="60" cy="60" r="46" fill="none" stroke="#e2ddcf" strokeWidth="14"/>{parts.map((p,i)=><circle key={p.label} cx="60" cy="60" r="46" fill="none" stroke={p.color} strokeWidth="14" strokeDasharray={`${total?p.count/total*289.0265:0} 289.0265`} strokeDashoffset={total?-parts.slice(0,i).reduce((a,b)=>a+b.count,0)/total*289.0265:0} transform="rotate(-90 60 60)"/>)}<text x="60" y="60" textAnchor="middle" fontSize="24" fill="#485735">{total}</text><text x="60" y="75" textAnchor="middle" fontSize="10" fill="#78716c">Всего</text></svg><div className="min-w-40 flex-1 space-y-3">{parts.map(p=><div key={p.label} className="flex items-center gap-2"><span className="h-3 w-3 rounded-full" style={{background:p.color}}/><span className="flex-1">{p.label}</span><strong>{p.count}</strong></div>)}</div></div></section>
    <section className={card}><h2 className="text-xl">Другие показатели</h2><div className="mt-3 grid gap-3 sm:grid-cols-3">{data.metrics.filter(m=>!colors[m.key]).map(m=><div key={m.key} className="border-b border-stone-200 pb-2"><span className="text-sm text-stone-600">{labels[m.key]}</span><p className="text-xl text-[#485735]">{m.count}</p></div>)}</div></section>
    <section className={card}>
      <h2 className="text-xl">Детальная статистика</h2>
      <div className="my-4 flex flex-wrap gap-2" role="group" aria-label="Направление статистики">
        {[["books","Книги"],["users","Пользователи"],["bookings","Бронирования"],["moderation","Модерация"]].map(([key,label])=><button key={key} type="button" aria-pressed={section===key} className={`${control} ${section===key?"!bg-[#596740] text-white":""}`} onClick={()=>setSection(key)}>{label}</button>)}
      </div>
      {section==="books" && <div className="grid gap-6 lg:grid-cols-2"><Ranking title="Категории новых книг" rows={data.details.categories}/><Ranking title="Авторы новых книг (по указанному имени)" rows={data.details.authors}/></div>}
      {section==="users" && <div className="grid gap-4 sm:grid-cols-3">{[["Новые пользователи",data.metrics.find(m=>m.key==="users")?.count??0],["Добавляли книги",data.details.owners],["Создавали бронирования",data.details.borrowers]].map(([label,count])=><div key={label} className="border-b border-stone-200 pb-3"><p className="text-sm text-stone-600">{label}</p><p className="text-3xl text-[#485735]">{count}</p></div>)}</div>}
      {section==="bookings" && <div className="space-y-5"><div><h3 className="mb-3">Текущие статусы броней периода</h3><div className="flex h-4 overflow-hidden rounded-full bg-[#e9e4d7]">{parts.filter(p=>p.count>0).map(p=><div key={p.label} style={{background:p.color,flex:p.count}}/>)}</div><div className="mt-3 space-y-2">{parts.map(p=><div key={p.label} className="flex items-center gap-3 text-sm"><span className="h-3 w-3 rounded-sm" style={{background:p.color}}/><span className="flex-1">{p.label}</span><strong>{p.count}</strong><span className="w-14 text-right text-stone-500">{total?(p.count/total*100).toFixed(1):"0"}%</span></div>)}</div></div><Ranking title="Самые бронируемые книги" rows={data.details.popular}/></div>}
      {section==="moderation" && <div className="space-y-4"><p>Обработано жалоб: <strong>{data.metrics.find(m=>m.key==="reports")?.count??0}</strong></p><Ranking title="Действия модерации" rows={data.details.moderation}/></div>}
    </section></>}
  </div>;
}
function Ranking({title,rows}:{title:string;rows:Rank[]}) {
  const max = Math.max(1,...rows.map(r=>r.count));
  return <div><h3 className="mb-4 text-lg">{title}</h3>{!rows.length && <p className="text-sm text-stone-500">Нет данных за выбранный период.</p>}<div className="space-y-4">{rows.map((r,i)=><div key={i} className="flex items-center gap-3"><span className="text-sm text-stone-500">{String(i+1).padStart(2,"0")}</span><div className="min-w-0 flex-1"><p className="mb-1 break-words text-sm">{r.label}</p><div className="h-2 rounded-full bg-[#e9e4d7]"><div className="h-2 rounded-full bg-[#78845e]" style={{width:`${r.count/max*100}%`}}/></div></div><strong>{r.count}</strong></div>)}</div></div>;
}
