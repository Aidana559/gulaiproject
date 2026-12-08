import Image from "next/image";
import type { Book } from "@/data/books";
import CategoryIcon from "./CategoryIcon";

type BookWithCover = Book & { coverUrl?: string | null };

/**
 * Свои загруженные обложки (Supabase Storage, до 5 МБ) отдаём через next/image:
 * он уменьшает их под размер карточки и сжимает в WebP/AVIF. Остальные (мелкие превью Google Books и т.п.)
 * остаются обычным <img>: хост не обязан быть в next.config, а оптимизация для них почти ничего не даёт.
 */
function isOptimizable(src: string) {
  if (src.startsWith("/") && !src.startsWith("//")) return true;
  try {
    const u = new URL(src);
    return u.protocol === "https:" && u.hostname.endsWith(".supabase.co");
  } catch {
    return false;
  }
}

/** Обложка: фото из /uploads или CSS-градиент */
export default function BookCover({
  book,
  large = false,
  compact = false,
}: {
  book: BookWithCover;
  large?: boolean;
  /** маленькая обложка для горизонтальных карточек каталога */
  compact?: boolean;
}) {
  if (book.coverUrl) {
    return (
      <div
        className={`relative aspect-[3/4] w-full overflow-hidden rounded-lg shadow-md ${
          large ? "max-w-xs" : ""
        }`}
      >
        {isOptimizable(book.coverUrl) ? (
          <Image
            src={book.coverUrl}
            alt={book.title}
            fill
            loading={large ? "eager" : "lazy"}
            quality={75}
            sizes={large ? "(max-width: 640px) 80vw, 320px" : compact ? "96px" : "(max-width: 640px) 40vw, 160px"}
            className="object-cover"
          />
        ) : (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={book.coverUrl}
          alt={book.title}
          // ленивая загрузка: обложки ниже экрана не качаются, пока до них не докрутили (крупная — сразу)
          loading={large ? "eager" : "lazy"}
          decoding="async"
          // подсказка браузеру: типичные размеры карточки каталога / крупной обложки
          width={large ? 320 : compact ? 96 : 160}
          height={large ? 427 : compact ? 128 : 213}
          sizes={large ? "(max-width: 640px) 80vw, 320px" : compact ? "96px" : "(max-width: 640px) 40vw, 160px"}
          className="h-full w-full object-cover"
        />
        )}
      </div>
    );
  }

  return (
    <div
      className={`relative flex aspect-[3/4] w-full flex-col justify-between overflow-hidden rounded-lg bg-gradient-to-br ${book.gradient} text-white shadow-md ${
        compact ? "p-2" : "p-4"
      } ${large ? "max-w-xs" : ""}`}
    >
      <div className="absolute inset-y-0 left-0 w-2 bg-black/20" />
      <CategoryIcon category={book.category} className={compact ? "text-lg drop-shadow" : "text-2xl drop-shadow"} />
      <div className="pl-2">
        <p
          className={`${large ? "text-2xl" : compact ? "line-clamp-4 text-[11px]" : "text-base"} font-bold leading-tight drop-shadow`}
        >
          {book.title}
        </p>
        <p className={`${large ? "text-sm" : compact ? "line-clamp-1 text-[10px]" : "text-xs"} mt-1 opacity-90`}>
          {book.author}
        </p>
      </div>
    </div>
  );
}
