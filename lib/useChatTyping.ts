"use client";

import { useEffect, useRef, useState } from "react";

export function useChatTyping(chat: string) {
  const [typing, setTyping] = useState(false);
  const last = useRef(0);
  const active = useRef(false);
  const queue = useRef<Promise<void>>(Promise.resolve());
  function publish(value: boolean) {
    queue.current = queue.current.then(async () => {
      await fetch("/api/chat/typing", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat, typing: value }),
        keepalive: true,
      });
    }).catch(() => undefined);
  }
  function stop() {
    if (!active.current) return;
    active.current = false;
    last.current = 0;
    publish(false);
  }
  function change(value: string) {
    if (!value.trim()) { stop(); return; }
    const now = Date.now();
    if (now - last.current < 900) return;
    last.current = now;
    active.current = true;
    publish(true);
  }
  useEffect(() => {
    let disposed = false;
    let busy = false;
    const controller = new AbortController();
    async function poll() {
      if (busy || disposed || document.visibilityState !== "visible") return;
      busy = true;
      try {
        const response = await fetch(`/api/chat/typing?chat=${encodeURIComponent(chat)}`, { cache: "no-store", signal: controller.signal });
        const data = response.ok ? await response.json() : null;
        if (!disposed) setTyping(data?.typing === true);
      } catch {
        if (!disposed) setTyping(false);
      } finally { busy = false; }
    }
    void poll();
    const timer = setInterval(poll, 2000); // индикатор живёт 3 с, раз в 2 с достаточно (раньше каждую секунду)
    return () => {
      disposed = true;
      controller.abort();
      clearInterval(timer);
      if (active.current) {
        active.current = false;
        last.current = 0;
        queue.current = queue.current.then(async () => {
          await fetch("/api/chat/typing", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ chat, typing: false }), keepalive: true });
        }).catch(() => undefined);
      }
    };
  }, [chat]);
  return { typing, change, stop };
}
