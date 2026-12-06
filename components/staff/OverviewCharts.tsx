"use client";

import { useState } from "react";
import Link from "next/link";

type Day = { day: string; users: number; books: number };
type Category = { label: string; count: number };
const colors = ["#53633d", "#879565", "#b5a77d", "#82735d", "#a5ad8e", "#c5bda8"];
const card = "min-w-0 rounded-2xl border border-[#e3dfd2] bg-[#fffdf7] p-5 shadow-sm";
const fmt = (d: string) => d.slice(8,10) + "." + d.slice(5,7);

export default function OverviewCharts({ days, categories }: { days: Day[]; categories: Category[] }) {
  const [period, setPeriod] = useState(7);
  const [selected, setSelected] = useState<string | null>(null);
  const visible = days.slice(-period);
  const step = period === 7 ? 1 : period === 30 ? 3 : 7;
  const groups = Array.from({ length: Math.ceil(visible.length / step) }, (_, i) => {
    const chunk = visible.slice(i * step, (i + 1) * step);
    return { day: chunk[0].day, label: chunk.length === 1 ? fmt(chunk[0].day) : `${fmt(chunk[0].day)}–${fmt(chunk[chunk.length - 1].day)}`, users: chunk.reduce((s,d) => s+d.users,0), books: chunk.reduce((s,d) => s+d.books,0) };
  });
  const peak = Math.max(1, ...groups.flatMap(d => [d.users,d.books]));
  const tick = Math.max(1, Math.ceil(peak / 4));
  const max = tick * 4;
  const ticks = [4, 3, 2, 1, 0].map(n => n * tick);
  const active = groups.find(d => d.day === selected);
  const total = categories.reduce((s,c) => s+c.count,0);
  let offset = 0;
  const segments = categories.map((c,i) => { const start = offset; offset += total ? c.count / total * 100 : 0; return `${colors[i % colors.length]} ${start}% ${offset}%`; });
  return <div className="grid gap-4 xl:grid-cols-2">
    <section className={card}>
      <div className="flex flex-wrap items-center justify-between gap-3"><h2 className="text-lg">Динамика активности</h2><div className="flex rounded-lg bg-[#eeeade] p-1" aria-label="Период статистики">{[7,30,90].map(p => <button key={p} type="button" aria-pressed={p===period} onClick={() => {setPeriod(p);setSelected(null);}} className={`rounded-md px-2 py-1 text-xs ${p===period ? "bg-[#53633d] text-white" : "text-stone-600"}`}>{p} дн.</button>)}</div></div>
      <div className="mt-4 flex flex-wrap gap-x-5 gap-y-2 text-xs text-stone-700" aria-label="Легенда графика">
        <span className="flex items-center gap-2"><span className="size-3 rounded-sm bg-[#53633d]"/>Новые пользователи: {visible.reduce((s,d)=>s+d.users,0)}</span>
        <span className="flex items-center gap-2"><span className="size-3 rounded-sm bg-[#b5a77d]"/>Новые объявления: {visible.reduce((s,d)=>s+d.books,0)}</span>
      </div>
      <div className="mt-4 min-h-8 text-xs text-stone-600" aria-live="polite">{active ? `${active.label}: пользователей — ${active.users}, объявлений — ${active.books}` : "Наведите на столбцы или выберите дату для просмотра значений"}</div>
      <p className="mb-2 text-xs text-stone-500">Количество</p>
      <div className="flex gap-2">
        <div className="relative h-40 w-9 shrink-0 text-right text-[10px] tabular-nums text-stone-500" aria-hidden="true">
          {ticks.map(n => <span key={n} className="absolute right-0 -translate-y-1/2" style={{top:`${100-n/max*100}%`}}>{n}</span>)}
        </div>
        <div className="min-w-0 flex-1 overflow-x-auto pb-2">
          <div style={{minWidth:groups.length*44}}>
            <div className="relative h-40 border-b border-l border-[#ddd8ca]">
              {ticks.filter(n=>n>0).map(n=><div key={n} aria-hidden="true" className="pointer-events-none absolute inset-x-0 border-t border-dashed border-[#e3dfd2]" style={{top:`${100-n/max*100}%`}}/>)}
              <div className="relative flex h-full items-end gap-1">
                {groups.map(d => <button type="button" key={d.day} title={`${d.label}: пользователей — ${d.users}, объявлений — ${d.books}`} aria-label={`${d.label}: пользователей — ${d.users}, объявлений — ${d.books}`} aria-pressed={selected===d.day} onFocus={()=>setSelected(d.day)} onMouseEnter={()=>setSelected(d.day)} onClick={()=>setSelected(d.day)} className={`flex h-full min-w-0 flex-1 items-end justify-center gap-1 rounded-t hover:bg-[#f0ede3] focus-visible:outline ${selected===d.day ? "bg-[#f0ede3]/60" : ""}`}><span className="w-[35%] max-w-5 rounded-t bg-[#53633d]" style={{height:`${d.users/max*100}%`}}/><span className="w-[35%] max-w-5 rounded-t bg-[#b5a77d]" style={{height:`${d.books/max*100}%`}}/></button>)}
              </div>
            </div>
            <div className="mt-2 flex gap-1 text-center text-[10px] text-stone-500">{groups.map(d=><span key={d.day} className="min-w-0 flex-1 break-words">{d.label}</span>)}</div>
          </div>
        </div>
      </div>
      <p className="mt-2 text-xs text-stone-500">{period===7 ? "По дням" : `Сумма за интервалы до ${step} дней`} · Даты UTC</p>
    </section>
    <section className={card}>
      <div className="flex items-center justify-between gap-2"><h2 className="text-lg">Структура каталога</h2><Link href="/admin/categories" className="text-xs text-[#596740] hover:underline">Категории →</Link></div>
      <div className="mt-5 flex flex-wrap items-center gap-5"><div role="img" aria-label={`Всего изданий: ${total}`} className="relative mx-auto flex size-36 shrink-0 items-center justify-center rounded-full" style={{background:total ? `conic-gradient(${segments.join(",")})` : "#e8e3d7"}}><div className="flex size-28 flex-col items-center justify-center rounded-full bg-[#fffdf7]"><strong className="text-2xl">{total}</strong><span className="text-xs text-stone-500">изданий</span></div></div><ul className="min-w-[140px] flex-1 space-y-3">{categories.map((c,i)=><li key={`${c.label}-${i}`} className="flex items-center gap-2 text-xs"><span className="size-2.5 shrink-0 rounded-full" style={{background:colors[i%colors.length]}}/><span className="min-w-0 flex-1 break-words">{c.label}</span><strong>{c.count}</strong><span className="w-9 text-right text-stone-500">{total ? Math.round(c.count/total*100) : 0}%</span></li>)}</ul></div>
    </section>
  </div>;
}
