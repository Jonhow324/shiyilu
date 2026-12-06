"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { hostOf } from "@/components/Favicon";

interface Props {
  url: string;
  title: string;
  version: string;
}

/**
 * 封面：请求自己的 /api/cover，浏览器不直接联系截图服务。
 *
 * 占位层永远垫在下面。封面加载完成后显示，挂载时也检查浏览器缓存里的图。
 */
const RETRY_LIMIT = 6;
const RETRY_MS = 5000;

export default function Cover({ url, title, version }: Props) {
  const host = hostOf(url);
  const initial = (host || title).trim().slice(0, 1).toUpperCase() || "·";
  const [attempt, setAttempt] = useState(0);
  const [loadedSrc, setLoadedSrc] = useState<string | null>(null);
  const retryTimer = useRef<number | null>(null);
  const src = `/api/cover?url=${encodeURIComponent(url)}&v=${version}&t=${attempt}`;
  const checkCachedImage = useCallback((img: HTMLImageElement | null) => {
    if (img?.complete && img.naturalWidth > 0) setLoadedSrc(src);
  }, [src]);

  useEffect(() => () => {
    if (retryTimer.current !== null) window.clearTimeout(retryTimer.current);
  }, []);

  return (
    <div className="exhibit-cover relative w-full overflow-hidden bg-[#e8e3d6]">
      <div className="absolute inset-0 flex flex-col justify-between p-5">
        <span className="font-mono text-[10px] uppercase tracking-[0.16em] text-ink-soft">
          {host}
        </span>
        <div>
          <span className="block font-serif-en text-[5.5rem] leading-[0.85] text-ink/20">
            {initial}
          </span>
          <span className="mt-3 block font-mono text-[10px] uppercase tracking-[0.24em] text-ink-soft">
            显影中
          </span>
        </div>
      </div>

      {/* eslint-disable-next-line @next/next/no-img-element -- 截图由 /api/cover 代理，不走 next/image */}
      <img
        ref={checkCachedImage}
        key={src}
        src={src}
        alt=""
        loading="lazy"
        onLoad={() => setLoadedSrc(src)}
        onError={() => {
          setLoadedSrc(null);
          // 后台还在抓。隔几秒再问一次，问够了就停在「显影中」。
          if (attempt >= RETRY_LIMIT || retryTimer.current !== null) return;
          retryTimer.current = window.setTimeout(() => {
            retryTimer.current = null;
            setAttempt(attempt + 1);
          }, RETRY_MS);
        }}
        className={`absolute inset-0 h-full w-full object-cover transition-opacity duration-200 ${
          loadedSrc === src ? "opacity-100" : "opacity-0"
        }`}
      />
    </div>
  );
}
