import { books as staticBooks } from "@/data/books";
import { notify, resolveUserId } from "@/lib/notifications";
import { supabase } from "@/lib/supabase-server";
import { invalidateBooksCache } from "@/lib/supabase-books";

export type BookingStatus =
  | "reserved"
  | "borrowed"
  | "returned"
  | "cancelled"
  | "overdue";

export type BookingAction = "cancel" | "issue" | "return" | "extend";

export interface Booking {
  id: string;
  userId: string;
  userName?: string;
  bookId: number;
  bookTitle: string;
  bookAuthor: string;
  status: Exclude<BookingStatus, "overdue">;
  createdAt: string;
  startDate: string;
  dueDate: string;
  returnedAt?: string;
  /** заемщик скрыл отмененную бронь из своего списка */
  hiddenByBorrower?: boolean;
}

export type BookingView = Omit<Booking, "status"> & {
  status: BookingStatus;
  reliability?: Reliability;
  allowedActions?: BookingAction[];
};

const LOAN_DAYS = 14;

const day = (d = new Date()) => d.toISOString().slice(0, 10);

function plusDays(iso: string, n: number) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return day(d);
}

type Row = Record<string, any>;

const PAGE = 1000;
const d10 = (v: unknown) => (v == null ? undefined : String(v).slice(0, 10));
const isId = (v: unknown) => Number.isSafeInteger(Number(v)) && Number(v) >= 0;

/** Все строки таблицы постранично (PostgREST отдаёт не больше 1000 за запрос). */
async function selectAll(table: string, columns: string, filter?: (q: any) => any): Promise<Row[]> {
  const out: Row[] = [];
  for (let from = 0; ; from += PAGE) {
    let q: any = supabase.from(table).select(columns);
    if (filter) q = filter(q);
    const { data, error } = await q.order("id").range(from, from + PAGE - 1);
    if (error) throw new Error(`${table}: ${error.message}`);
    out.push(...(data as Row[]));
    if ((data?.length ?? 0) < PAGE) return out;
  }
}

/**
 * Строка bookings -> Booking.
 * Книга определяется по legacy_book_id: у исторических броней book_id может быть null
 * (книги уже нет), такие записи остаются в выдаче и никогда не удаляются.
 */
function toBooking(row: Row): Booking | null {
  const bookId = Number(row.legacy_book_id ?? row.book_id);
  if (!Number.isFinite(bookId)) return null;
  let status = String(row.status);
  if (status === "given") status = "borrowed";
  if (status === "confirmed") status = "reserved";
  if (!["reserved", "borrowed", "returned", "cancelled"].includes(status)) status = "reserved";
  const createdAt = new Date(row.created_at).toISOString();
  const startDate = d10(row.start_date) ?? createdAt.slice(0, 10);
  return {
    id: String(row.id),
    userId: String(row.user_id ?? row.legacy_user_id),
    userName: row.user_name ?? undefined,
    bookId,
    bookTitle: row.book_title,
    bookAuthor: row.book_author ?? "",
    status: status as Booking["status"],
    createdAt,
    startDate,
    dueDate: d10(row.due_date) ?? plusDays(startDate, LOAN_DAYS),
    returnedAt: d10(row.returned_at),
    hiddenByBorrower: row.hidden_by_borrower === true,
  };
}

function viewStatus(b: Booking): BookingStatus {
  if (b.status === "borrowed" && b.dueDate < day()) return "overdue";
  return b.status;
}

/** Только нужные колонки — не тянем лишние поля из PostgREST. */
const BOOKING_COLS =
  "id,user_id,legacy_user_id,user_name,book_id,legacy_book_id,book_title,book_author,status,created_at,start_date,due_date,returned_at,hidden_by_borrower";

/**
 * Короткий кэш списка броней: профиль, «Транзакции», уведомления и админка читают всю таблицу bookings.
 * Кэш на 5 с + общий inflight; создание/действие/скрытие брони сбрасывают его (invalidateBookStates).
 */
const ALL_TTL_MS = 5_000;
const ALL_STALE_MS = 60_000; // после TTL отдаём прежний список сразу, а свежий грузим в фоне
type AllCache = { at: number; data: Booking[] | null; inflight: Promise<Booking[]> | null; gen: number };
const ga = globalThis as unknown as { __bookingsAll?: AllCache };
const allCache = (ga.__bookingsAll ??= { at: 0, data: null, inflight: null, gen: 0 });

async function readAll(): Promise<Booking[]> {
  const age = allCache.data ? Date.now() - allCache.at : Infinity;
  if (allCache.data && age < ALL_TTL_MS) return structuredClone(allCache.data);
  if (allCache.data && age < ALL_STALE_MS) {
    void loadAll().catch(() => undefined);
    return structuredClone(allCache.data);
  }
  return structuredClone(await loadAll());
}

function loadAll(): Promise<Booking[]> {
  if (!allCache.inflight) {
    const gen = allCache.gen;
    const run: Promise<Booking[]> = selectAll("bookings", BOOKING_COLS)
      .then((rows) => {
        const list = rows.flatMap((r) => toBooking(r) ?? []);
        if (gen === allCache.gen) { allCache.data = list; allCache.at = Date.now(); }
        return list;
      })
      .finally(() => {
        if (allCache.inflight === run) allCache.inflight = null;
      });
    allCache.inflight = run;
  }
  return allCache.inflight as Promise<Booking[]>;
}

/** Для админ-панели: все брони (без обращения к книгам). */
export const listAllBookings = readAll;

async function getBooking(id: string): Promise<Booking | null> {
  const { data, error } = await supabase.from("bookings").select(BOOKING_COLS).eq("id", id).maybeSingle();
  if (error) throw new Error(error.message);
  return data ? toBooking(data) : null;
}

/** Номера книг, на которые уже ссылаются брони, транзакции и отзывы (чтобы не выдавать их id заново). */
export async function referencedBookIds(): Promise<Set<number>> {
  const used = new Set<number>();
  const add = (v: unknown) => { if (v != null && isId(v)) used.add(Number(v)); };
  for (const r of await selectAll("bookings", "id,legacy_book_id")) add(r.legacy_book_id);
  for (const r of await selectAll("transactions", "id,legacy_book_id")) add(r.legacy_book_id);
  for (const r of await selectAll("reviews", "id,target_id", (q) => q.eq("target_type", "book"))) add(r.target_id);
  return used;
}

export async function resolveBookOwner(bookId: number): Promise<{
  ownerId?: string;
  ownerName?: string;
}> {
  try {
    const { getBook } = await import("@/lib/books-store");
    const b = await getBook(String(bookId), { includeHidden: true });
    if (b) {
      return {
        ownerId: b.ownerId != null ? String(b.ownerId) : undefined,
        ownerName: b.owner,
      };
    }
  } catch {

  }
  const s = staticBooks.find((x) => x.id === bookId);
  return s ? { ownerName: s.owner } : {};
}

function canManageBook(
  actor: { id: string; name: string; role?: string },
  owner: { ownerId?: string; ownerName?: string },
) {
  if (actor.role === "admin" || actor.role === "moderator") return true;
  if (owner.ownerId && String(owner.ownerId) === String(actor.id)) return true;
  if (owner.ownerName && owner.ownerName === actor.name) return true;
  return false;
}

export function allowedActionsFor(
  b: Booking,
  actor: { id: string; name: string; role?: string } | null,
  owner: { ownerId?: string; ownerName?: string },
): BookingAction[] {
  if (!actor) return [];
  const actions: BookingAction[] = [];
  const isBorrower = String(b.userId) === String(actor.id);
  const isMgr = canManageBook(actor, owner);
  const st = b.status;

  if ((isBorrower || isMgr) && st === "reserved") {
    if (isMgr) actions.push("issue");
    actions.push("cancel");
  }
  if (isMgr && st === "borrowed") {
    actions.push("return");
    actions.push("extend");
  }
  return actions;
}

export async function getBookingsByUser(userId: string) {
  const all = await readAll();
  return all
    .filter((b) => b.userId === userId && !b.hiddenByBorrower)
    .map((b) => ({ ...b, status: viewStatus(b) }))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

type Owner = { ownerId?: string; ownerName?: string };

/**
 * Владельцы всех книг одним проходом. Раньше resolveBookOwner вызывался для КАЖДОЙ брони
 * и каждый раз перечитывал каталог и статусы (N × несколько файлов).
 * Правила те же, что у resolveBookOwner: книга из каталога/объявлений, иначе — статические данные.
 */
async function ownersIndex(): Promise<(bookId: number) => Owner> {
  const { getAllBooks } = await import("@/lib/books-store");
  const byId = new Map<string, Owner>();
  for (const b of await getAllBooks({ includeHidden: true })) {
    byId.set(String(b.id), { ownerId: b.ownerId != null ? String(b.ownerId) : undefined, ownerName: b.owner });
  }
  return (bookId) => {
    const hit = byId.get(String(bookId));
    if (hit) return hit;
    const s = staticBooks.find((x) => x.id === bookId);
    return s ? { ownerName: s.owner } : {};
  };
}

export async function listBookingsForActor(actor: {
  id: string;
  name: string;
  role?: string;
}): Promise<BookingView[]> {
  const all = await readAll();
  const ownerOf = await ownersIndex();
  const result: BookingView[] = [];
  const reliabilityCache = new Map<string, Reliability>();
  for (const b of all) {
    const owner = ownerOf(b.bookId);
    const isBorrower = String(b.userId) === String(actor.id);
    const isMgr = canManageBook(actor, owner);

    // Видят только участники брони: читатель, владелец книги, админ/модератор.
    if (!isBorrower && !isMgr) continue;
    // «Удалённая» читателем отменённая бронь в БД остаётся (история), но участникам её не показываем
    if (b.hiddenByBorrower && b.status === "cancelled" && actor.role !== "admin" && actor.role !== "moderator") continue;

    result.push({
      ...b,
      status: viewStatus(b),
      allowedActions: allowedActionsFor(b, actor, owner),
      reliability: reliabilityFor(all, [], reliabilityCache, b.userId, b.userName),
    });
  }
  return result.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/**
 * «Удаление» отменённой брони читателем. Запись в БД остаётся (история операций),
 * ставится флаг hidden_by_borrower — после этого бронь не показывается ни читателю, ни владельцу.
 */
export async function deleteCancelledBookingForBorrower(userId: string, id: string): Promise<boolean> {
  const { data, error } = await supabase.rpc("kitapta_booking_hide", { p_id: id, p_user_id: String(userId) });
  if (error) throw new Error(error.message);
  invalidateBookStates();
  return data === true;
}

export async function isBookTaken(bookId: number) {
  const id = String(bookId);
  if (!isId(id)) return false;
  const active = await supabase
    .from("bookings").select("id").in("status", ["reserved", "borrowed"])
    .or(`legacy_book_id.eq.${id},book_id.eq.${id}`).limit(1);
  if (active.error) throw new Error(active.error.message);
  if ((active.data?.length ?? 0) > 0) return true;
  return String(bookId) in demoStates(await readDemoState(true));
}

/**
 * Демо-транзакции (страница «Транзакции») хранятся на клиенте, а их копия синхронизируется
 * в таблицу transactions, чтобы каталог и «Транзакции» считали одно и то же.
 * Строки, которые клиент удалил, остаются в таблице (status = cancelled, legacy_data.removed) и сюда не попадают.
 */
const ACTIVE_DEMO = ["reserved", "borrowed", "overdue"];

export async function readDemoState(activeOnly = false): Promise<DemoTx[]> {
  const rows = await selectAll(
    "transactions",
    "id,book_id,legacy_book_id,person,status,start_date,due_date,legacy_data",
    activeOnly ? (q) => q.in("status", ACTIVE_DEMO) : undefined,
  );
  return rows
    .filter((r) =>
  r.legacy_data?.removed !== true &&
  Number.isSafeInteger(Number(r.id))
)
    .map((r) => ({
      id: Number(r.id),
      bookId: Number(r.legacy_book_id ?? r.book_id),
      person: String(r.person ?? ""),
      status: String(r.status),
      startDate: d10(r.start_date) ?? "",
      dueDate: d10(r.due_date) ?? "",
    }));
}

/** items — актуальный список клиента, removed — id, удалённые клиентом. Ничего физически не удаляется. */
export async function writeDemoState(items: DemoTx[], removed: string[] = []) {
  const { error } = await supabase.rpc("kitapta_transactions_sync", { p_items: items, p_removed: removed });
  if (error) throw new Error(error.message);
}

function demoStates(list: DemoTx[]) {
  const states: Record<string, "reserved" | "given"> = {};
  for (const t of list) {
    const key = String(t.bookId);
    if (t.status === "borrowed" || t.status === "overdue") states[key] = "given";
    else if ((t.status === "reserved" || t.status === "confirmed") && states[key] !== "given") {
      states[key] = "reserved";
    }
  }
  return states;
}

/** Краткий кеш статусов книг: каталог и карточки часто дергают подряд. */
const STATES_TTL_MS = 8_000;
const STATES_STALE_MS = 60_000;
type BookStates = Record<string, "reserved" | "given">;
let statesCache: { at: number; value: BookStates } | null = null;
let statesInflight: Promise<BookStates> | null = null;
let statesGen = 0;

export async function getBookStates(): Promise<BookStates> {
  const age = statesCache ? Date.now() - statesCache.at : Infinity;
  if (statesCache && age < STATES_TTL_MS) return statesCache.value;
  if (statesCache && age < STATES_STALE_MS) {
    void loadBookStates().catch(() => undefined);
    return statesCache.value;
  }
  return loadBookStates();
}

function loadBookStates(): Promise<BookStates> {
  if (!statesInflight) {
    const gen = statesGen;
    const run: Promise<BookStates> = fetchBookStates(gen).finally(() => {
      if (statesInflight === run) statesInflight = null;
    });
    statesInflight = run;
  }
  return statesInflight as Promise<BookStates>;
}

async function fetchBookStates(gen: number): Promise<BookStates> {
  const [active, demoList] = await Promise.all([
    selectAll("bookings", "id,book_id,legacy_book_id,status", (q) => q.in("status", ["reserved", "borrowed"])),
    readDemoState(true),
  ]);
  const states: Record<string, "reserved" | "given"> = demoStates(demoList);
  for (const b of active) {
    const key = String(b.legacy_book_id ?? b.book_id);
    if (states[key] === "given") continue;
    states[key] = b.status === "borrowed" ? "given" : "reserved";
  }
  if (gen === statesGen) statesCache = { at: Date.now(), value: states };
  return states;
}

/** Сброс кеша после изменения брони (issue/return/cancel). */
export function invalidateBookStates() {
  statesCache = null;
  statesInflight = null;
  statesGen++;
  allCache.gen++;
  allCache.data = null;
  allCache.inflight = null;
  invalidateBooksCache(); // брони меняют и статус книги в таблице books
}

/**
 * Живой статус КАЖДОЙ книги, у которой он не «Доступна»: reserved / given / returned.
 * Берётся из броней (таблица bookings) и демо-транзакций (таблица transactions) — теми же правилами, что и в каталоге
 * (getBookStates), поэтому профиль, каталог и «Транзакции» всегда совпадают и обновляются сами
 * при бронировании, выдаче, возврате и отмене. «returned» — когда последняя бронь книги завершена
 * возвратом и новой активной нет. Отдаёт только статусы: без имён читателей и дат.
 */
export async function getBookLiveStatuses(): Promise<Record<string, "reserved" | "given" | "returned">> {
  const out: Record<string, "reserved" | "given" | "returned"> = { ...(await getBookStates()) };
  const latest = new Map<string, { status: string; createdAt: string }>();
  for (const b of await selectAll("bookings", "id,book_id,legacy_book_id,status,created_at")) {
    const k = String(b.legacy_book_id ?? b.book_id);
    const at = new Date(b.created_at).toISOString();
    const cur = latest.get(k);
    if (!cur || at > cur.createdAt) latest.set(k, { status: b.status, createdAt: at });
  }
  for (const [k, b] of latest) {
    if (!(k in out) && b.status === "returned") out[k] = "returned";
  }
  return out;
}

const RPC_ERRORS: [RegExp, string][] = [
  [/BOOK_TAKEN/, "Эта книга уже забронирована"],
  [/BOOK_NOT_FOUND/, "Книга не найдена"],
  [/OWN_BOOK/, "Нельзя бронировать собственную книгу"],
];

export async function createBooking(input: {
  userId: string;
  userName?: string;
  bookId: number;
  bookTitle: string;
  bookAuthor: string;
}) {
  if (input.bookId == null || Number.isNaN(Number(input.bookId))) {
    throw new Error("bookId обязателен");
  }

  // Проверка «книга свободна?», запись брони, журнал и статус книги — одна транзакция в БД
  // с блокировкой по книге, плюс уникальный индекс «одна активная бронь на книгу».
  const { data, error } = await supabase.rpc("kitapta_booking_create", {
    p_user_id: String(input.userId),
    p_user_name: input.userName ?? null,
    p_book_id: String(input.bookId),
    p_title: input.bookTitle,
    p_author: input.bookAuthor,
    p_loan_days: LOAN_DAYS,
  });
  if (error) {
    throw new Error(RPC_ERRORS.find(([re]) => re.test(error.message))?.[1] ?? error.message);
  }
  invalidateBookStates();
  const booking = toBooking(data as Row);
  if (!booking) throw new Error("Не удалось создать бронь");
  return booking;
}

export async function applyAction(
  actor: { id: string; name: string; role?: string },
  id: string,
  action: BookingAction,
): Promise<BookingView | null> {
  const current = await getBooking(id);
  if (!current) return null;
  const owner = await resolveBookOwner(current.bookId);
  if (!allowedActionsFor(current, actor, owner).includes(action)) return null;

  // Повторная проверка перехода и сама запись — атомарно в БД (строка брони заблокирована,
  // статус книги и журнал операций обновляются в той же транзакции).
  const { data, error } = await supabase.rpc("kitapta_booking_apply", {
    p_id: id,
    p_action: action,
    p_actor_id: String(actor.id),
    p_actor_name: actor.name,
    p_actor_role: actor.role ?? "user",
    p_is_manager: canManageBook(actor, owner),
    p_loan_days: LOAN_DAYS,
    p_extend_days: 7,
  });
  if (error) throw new Error(error.message);
  invalidateBookStates();
  const b = data ? toBooking(data as Row) : null;
  if (!b) return null;

  // Бронь уже сохранена: сбой уведомления не должен превращать успешное действие в ошибку
  try {
    const ownerUserId = await resolveUserId(owner);
    // key делает уведомление идемпотентным: повтор того же действия не создаёт дубль
    const key = (who: string) => `booking:${b.id}:${action}:${b.dueDate}:${who}`;
    const byBorrower = String(b.userId) === String(actor.id);
    const title = `«${b.bookTitle}»`;
    switch (action) {
      case "cancel":
        if (byBorrower) {
          await notify(ownerUserId, {
            type: "booking",
            text: `${b.userName ?? "Читатель"} отменил(а) бронь книги ${title}.`,
            href: "/transactions",
            key: key("owner"),
          });
        } else {
          await notify(b.userId, {
            type: "booking",
            text: `Бронь книги ${title} отменена владельцем.`,
            href: "/transactions",
            key: key("borrower"),
          });
        }
        break;
      case "issue":
        await notify(b.userId, {
          type: "booking",
          text: `Книга ${title} выдана вам. Вернуть нужно до ${b.dueDate}.`,
          href: "/transactions",
          key: key("borrower"),
        });
        break;
      case "return":
        await notify(b.userId, {
          type: "booking",
          text: `Возврат книги ${title} принят. Спасибо!`,
          href: "/transactions",
          key: key("borrower"),
        });
        break;
      case "extend":
        await notify(b.userId, {
          type: "return",
          text: `Срок возврата книги ${title} продлён до ${b.dueDate}.`,
          href: "/transactions",
          key: key("borrower"),
        });
        break;
    }
  } catch (e) {
    console.error("Booking notification failed", e);
  }

  return {
    ...b,
    status: viewStatus(b),
    allowedActions: allowedActionsFor(b, actor, owner),
  };
}

export const cancelBooking = (actor: { id: string; name: string; role?: string }, id: string) =>
  applyAction(actor, id, "cancel");


export type Reliability = {
  onTime: number;
  late: number;
  notReturned: number;
  total: number;
  percent: number | null;
};

export type DemoTx = {
  id: number;
  bookId: number;
  person: string;
  status: string;
  startDate: string;
  dueDate: string;
};

type Loan = { status: string; dueDate: string; returnedAt?: string };

function summarize(loans: Loan[]): Reliability {
  const today = day();
  let onTime = 0;
  let late = 0;
  let notReturned = 0;
  for (const l of loans) {
    if (l.status === "returned") {
      if (!l.returnedAt || l.returnedAt <= l.dueDate) onTime++;
      else late++;
    } else if (l.status === "overdue" || (l.status === "borrowed" && l.dueDate < today)) {
      notReturned++;
    }
  }
  const total = onTime + late + notReturned;
  return {
    onTime,
    late,
    notReturned,
    total,
    percent: total ? Math.round((onTime / total) * 100) : null,
  };
}

function reliabilityFor(
  all: Booking[],
  demo: DemoTx[],
  cache: Map<string, Reliability>,
  userId?: string,
  name?: string,
): Reliability {
  const key = `${userId ?? ""}|${name ?? ""}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const loans: Loan[] = all.filter((b) => userId && String(b.userId) === String(userId));
  if (!userId && name) loans.push(...demo.filter((d) => d.person === name));
  const r = summarize(loans);
  cache.set(key, r);
  return r;
}

export async function getReliability(userId?: string, name?: string): Promise<Reliability> {
  const [all, demo] = await Promise.all([readAll(), !userId && name ? readDemoState() : Promise.resolve([])]);
  return reliabilityFor(all, demo, new Map(), userId, name);
}

export type Borrower = {
  key: string;
  userId?: string;
  name: string;
  status: BookingStatus;
  startDate: string;
  dueDate: string;
  returnedAt?: string;
  reliability: Reliability;
};

export async function getBookBorrowers(bookId: number): Promise<Borrower[]> {
  const [all, demo] = await Promise.all([readAll(), readDemoState()]);
  const cache = new Map<string, Reliability>();

  const fromServer: Borrower[] = all
    .filter((b) => b.bookId === bookId && b.status !== "cancelled")
    .map((b) => ({
      key: b.id,
      userId: b.userId,
      name: b.userName || "Читатель",
      status: viewStatus(b),
      startDate: b.startDate,
      dueDate: b.dueDate,
      returnedAt: b.returnedAt,
      reliability: reliabilityFor(all, demo, cache, b.userId, b.userName),
    }));

  const fromDemo: Borrower[] = demo
    .filter((d) => d.bookId === bookId && d.status !== "cancelled")
    .map((d) => ({
      key: `demo-${d.id}`,
      name: d.person,
      status: (d.status === "borrowed" && d.dueDate < day() ? "overdue" : d.status) as BookingStatus,
      startDate: d.startDate,
      dueDate: d.dueDate,
      reliability: reliabilityFor(all, demo, cache, undefined, d.person),
    }));

  return [...fromServer, ...fromDemo].sort((a, b) => b.startDate.localeCompare(a.startDate));
}