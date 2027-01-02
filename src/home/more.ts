import { Names, type TitleRow } from "../lib/homeRows";
import { type Ask, fillRow, goesOn, type Held, nextReason, type Reason, type ReasonSort, type Shown } from "../lib/moreRows";
import { laneOf, type Taste } from "../lib/taste";
import type { Media, MediaDetail } from "../lib/types";

/**
 * Home's rows below the first eight, made a few at a time while someone goes down. A row that is
 * placed keeps its place and its titles until Home is opened anew: what changes meanwhile counts for
 * the rows still to come.
 */

/** Rows ready below the one they are on. */
export const AHEAD = 6;
/** Rows asked for at the same moment. */
const AT_ONCE = 3;
/** One that takes longer is passed over, and placed when it comes. */
const SLOW_MS = 4000;
/** Without internet only what is kept on this PC can answer, and that is quick. */
const KEPT_MS = 1500;
const RETRY_MS = 45_000;
const TRIES = 2;
/** After so many in a row without an answer nothing is asked for a while: the catalogue is down. */
const STRIKES = 4;
/** So many pages of a list are looked through for enough good titles. */
const PAGES = 3;
/** Opened again after this long, Home looks for something new. */
const KEEP_MS = 3 * 3_600_000;

export interface Answer {
  items: readonly Media[];
  /** Of a title they know: what it is about and who made it lead to more rows. */
  detail?: MediaDetail;
}

/** Where the titles come from. */
export interface Source {
  /** `beside`: lists that are wanted soon, for a catalogue that answers several at once. */
  load: (ask: Ask, page: number, beside: readonly Ask[]) => Promise<Answer>;
  /** How long until this may be asked, so that the catalogue's limit is never reached. */
  wait: (ask: Ask) => number;
  /** Whether it can be answered without internet. */
  kept: (ask: Ask) => boolean;
}

export interface MoreInput {
  /** The reasons there are, now that these details are known, and how well a title suits them. */
  plan: (details: readonly MediaDetail[]) => { reasons: Reason[]; fit: (m: Media) => number };
  /** Home's own rows, from top to bottom, and the reasons among them. */
  above: readonly Shown[];
  used: ReadonlySet<string>;
  /** On Home already, seen, saved, or turned away. */
  taken: (m: Media) => boolean;
  taste: Taste;
  held: Partial<Record<Held, readonly Media[]>>;
  online: boolean;
}

export interface MoreState {
  rows: readonly TitleRow[];
  /** More are on their way, or can be. */
  more: boolean;
}

export class MoreRows {
  private state: MoreState = { rows: [], more: true };
  private shown: Shown[] = [];
  private titles = new Names();
  private answers = new Map<string, { pools: Media[][]; page: number; over: boolean }>();
  private busy = new Map<string, number>();
  private failed = new Map<string, { at: number; tries: number }>();
  private strikes = 0;
  private restUntil = 0;
  /** Too little of it was good, or it was placed. */
  private spent = new Set<string>();
  /** Not kept on this PC, and there is no internet to ask. */
  private unknown = new Set<string>();
  private details = new Map<string, MediaDetail>();
  private input?: MoreInput;
  private planned?: { input: MoreInput; of: number; reasons: Reason[]; fit: (m: Media) => number };
  private goal = 0;
  private who?: string;
  private account = "";
  private since = 0;
  /** Which plan this is: answers meant for an earlier one are not used. */
  private turn = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private listeners = new Set<() => void>();

  constructor(private source: Source) {}

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  };
  get = () => this.state;

  /**
   * Home is opened by `who`. Coming back to it, everything is where it was; opened anew, the rows are
   * made again if what they watched, saved or rated has changed (`account`), or some hours have passed.
   */
  visit(who: string | undefined, account: string, back: boolean) {
    const now = Date.now();
    if (this.since && who === this.who && ((back && this.state.rows.length) || (account === this.account && now - this.since < KEEP_MS))) return;
    if (who !== this.who) this.details.clear();
    this.who = who;
    this.account = account;
    this.since = now;
    this.turn++;
    this.shown = [];
    this.titles = new Names();
    this.answers.clear();
    this.busy.clear();
    this.failed.clear();
    this.spent.clear();
    this.unknown.clear();
    this.strikes = this.restUntil = 0;
    this.planned = undefined;
    this.goal = 0;
    this.say([], true);
  }

  update(input: MoreInput) {
    if (input.online && !this.input?.online) {
      this.unknown.clear();
      this.strikes = this.restUntil = 0;
    }
    this.input = input;
    this.go();
  }

  /** So many rows are left below the one they are on. */
  reach(left: number) {
    this.goal = Math.max(this.goal, this.state.rows.length + AHEAD - left);
    this.go();
  }

  private say(rows: readonly TitleRow[], more: boolean) {
    if (rows === this.state.rows && more === this.state.more) return;
    this.state = { rows, more };
    this.listeners.forEach((fn) => fn());
  }

  private plan(input: MoreInput) {
    if (this.planned?.input !== input || this.planned.of !== this.details.size) this.planned = { input, of: this.details.size, ...input.plan([...this.details.values()]) };
    return this.planned;
  }

  private go() {
    const input = this.input;
    if (!input || this.goal <= this.state.rows.length) return;
    clearTimeout(this.timer);
    const { reasons, fit } = this.plan(input);
    const now = Date.now();
    let wake = Infinity;
    let left = reasons.filter((r) => !this.spent.has(r.id) && !this.unknown.has(r.id) && !input.used.has(r.id));
    if (!input.online)
      left = left.filter((r) => {
        const kept = this.answers.has(r.id) || this.busy.has(r.id) || r.asks.some((a) => this.kept(a));
        if (!kept) this.unknown.add(r.id);
        return kept;
      });
    /** Whether anything can be had from it for the moment. */
    const ready = (r: Reason) => {
      const since = this.busy.get(r.id);
      if (since === undefined && this.answers.has(r.id)) return true;
      if (since === undefined && input.online && this.restUntil > now && r.asks.some((a) => a.from !== "held")) return false;
      const wait = since !== undefined ? since + SLOW_MS - now : Math.max((this.failed.get(r.id)?.at ?? 0) - now, input.online ? Math.max(...r.asks.map(this.source.wait)) : 0);
      if (wait > 0) wake = Math.min(wake, wait);
      return since !== undefined ? wait > 0 : wait <= 0;
    };

    // What has answered takes its place, in the order of the plan.
    const rows = [...this.state.rows];
    while (rows.length < this.goal) {
      const r = nextReason(left.filter(ready), [...input.above, ...this.shown], input.taste);
      const answer = r && this.answers.get(r.id);
      if (!answer || this.busy.has(r.id)) break;
      const items = fillRow(r, answer.pools, { taken: (m) => this.titles.has(m) || input.taken(m), fit, taste: input.taste });
      if (!items.length && goesOn(r) && !answer.over && answer.page < PAGES && input.online) {
        this.ask(r, answer.page + 1, left);
        continue;
      }
      (items.length || input.online ? this.spent : this.unknown).add(r.id);
      this.answers.delete(r.id);
      left = left.filter((x) => x !== r);
      if (!items.length) continue;
      items.forEach(this.titles.add);
      this.shown.push({ sort: r.sort, lanes: items.map(laneOf) });
      rows.push({ id: r.id, title: r.title, items: items.map((media) => ({ media })) });
    }

    // Ask for the ones after that.
    const to: Shown[] = [...input.above, ...this.shown];
    let open = rows.length < this.goal ? left.filter(ready) : [];
    for (let n = rows.length; n < this.goal && this.busy.size < AT_ONCE; n++) {
      const r = nextReason(open, to, input.taste);
      if (!r) break;
      open = open.filter((x) => x !== r);
      to.push({ sort: r.sort, lanes: r.lane ? [r.lane] : [] });
      if (!this.answers.has(r.id) && !this.busy.has(r.id)) this.ask(r, 1, left);
    }

    const resting = input.online && this.restUntil > now;
    if (resting) wake = Math.min(wake, this.restUntil - now);
    if (wake < Infinity) this.timer = setTimeout(() => this.go(), Math.max(50, wake));
    // While the catalogue is down Home ends here, and goes on by itself afterwards.
    const more = nextReason(resting ? left.filter((r) => ready(r) || this.busy.has(r.id)) : left, [...input.above, ...this.shown], input.taste) !== undefined;
    this.say(rows.length === this.state.rows.length ? this.state.rows : rows, more);
  }

  private kept = (a: Ask) => (a.from === "held" ? Boolean(this.input!.held[a.list]?.length) : this.source.kept(a));

  private ask(r: Reason, page: number, left: readonly Reason[]) {
    const { turn } = this;
    const online = this.input!.online;
    this.busy.set(r.id, Date.now());
    const lists = (x: Reason) => x.asks.filter((a) => a.from === "anime");
    const beside = page === 1 && lists(r).length ? left.filter((x) => x !== r && !this.answers.has(x.id) && !this.busy.has(x.id)).flatMap(lists).slice(0, 3) : [];
    const load = async (a: Ask): Promise<Answer> => {
      if (!online && !this.kept(a)) throw new Error("not kept");
      if (a.from !== "held") return this.source.load(a, page, beside);
      const items = this.input!.held[a.list];
      if (!items) throw new Error("not loaded");
      return { items };
    };
    const quick = online ? undefined : new Promise<never>((_, no) => setTimeout(() => no(new Error("not kept")), KEPT_MS));
    void Promise.allSettled(r.asks.map((a) => (quick ? Promise.race([load(a), quick]) : load(a)))).then((all) => {
      if (turn !== this.turn) return;
      this.busy.delete(r.id);
      const got = all.map((x) => (x.status === "fulfilled" ? x.value : undefined));
      if (got.some(Boolean)) {
        this.strikes = 0;
        const had = this.answers.get(r.id)?.pools;
        this.answers.set(r.id, { page, pools: got.map((x, i) => [...(had?.[i] ?? []), ...(x?.items ?? [])]), over: got.every((x) => !x?.items.length) });
        for (const x of got) if (x?.detail) this.details.set(x.detail.key, x.detail);
      } else if (!online) this.unknown.add(r.id);
      else {
        const tries = (this.failed.get(r.id)?.tries ?? 0) + 1;
        // A further page that doesn't come: the row is made of what there is, or not at all.
        const had = this.answers.get(r.id);
        if (had) had.over = true;
        else if (tries > TRIES) this.spent.add(r.id);
        else this.failed.set(r.id, { at: Date.now() + RETRY_MS, tries });
        if (++this.strikes >= STRIKES) {
          this.strikes = 0;
          this.restUntil = Date.now() + RETRY_MS;
        }
      }
      this.go();
    });
  }
}

/** The rows without what has meanwhile been seen, saved, turned away, or taken by a row above. One with hardly any left goes. */
export function stillGood(rows: readonly TitleRow[], taken: (m: Media) => boolean, least = 3): TitleRow[] {
  return rows.flatMap((row) => {
    const items = row.items.filter((it) => !taken(it.media));
    return items.length === row.items.length ? row : items.length < least ? [] : { ...row, items };
  });
}

const SORT_OF: Record<string, ReasonSort | undefined> = { because: "because", maker: "people", gems: "genre", hot: "chart", new: "chart" };
/** Home's own rows, as the rows under them see them. */
export const shownAs = (rows: readonly TitleRow[]): Shown[] =>
  rows.flatMap((r) => {
    const sort = SORT_OF[r.id];
    return sort ? { sort, lanes: r.items.map((it) => laneOf(it.media)) } : [];
  });
