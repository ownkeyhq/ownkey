import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";

type Client = "fantasma" | "oner";
type Source = Client | "critical" | "notice" | "signup";
type Crossings = { email_70?: number; email_90?: number; email_spike?: number };

const day = 86_400_000;
const tenMinutes = 600_000;

export function emailQuota(env: Pick<Env, "EMAIL_QUOTA">) {
  return env.EMAIL_QUOTA.getByName("account");
}

// Only this entrypoint is shared with other Workers. The caller cannot claim operator priority.
export class EmailBudget extends WorkerEntrypoint<Env> {
  async reserve(source: Client): Promise<boolean> {
    if (source !== "fantasma" && source !== "oner") throw new TypeError("Unknown mail source");
    return emailQuota(this.env).reserve(source);
  }
}

export class EmailQuota extends DurableObject<Env> {
  crossings(): Crossings {
    return this.ctx.storage.kv.get<Crossings>("crossings") ?? {};
  }

  // A different object holds half the emergency reserve, independent of the shared counter.
  reserveAlert(): boolean {
    const now = Date.now();
    const { kv } = this.ctx.storage;
    const alerts = (kv.get<number[]>("alerts") ?? []).filter((at) => at > now - day);
    if (alerts.length >= 50) return false;
    alerts.push(now);
    kv.put("alerts", alerts);
    return true;
  }

  // Synchronous SQLite KV operations, with no intervening await: the check, reservation and
  // threshold crossings commit together before any caller can act on the result.
  reserve(source: Source): boolean {
    const now = Date.now();
    const { kv } = this.ctx.storage;
    const slots = kv.get<Record<Source, number[]>>("slots") ?? {
      critical: [],
      notice: [],
      signup: [],
      fantasma: [],
      oner: [],
    };
    for (const kind of Object.keys(slots) as Source[]) {
      slots[kind] = slots[kind].filter((at) => at > now - day);
    }

    const background = slots.notice.length + slots.signup.length;
    const ownkey = slots.critical.length + background;
    const total = ownkey + slots.fantasma.length + slots.oner.length;
    if (total >= 1900) return false;
    if (source === "fantasma" && slots.fantasma.length >= 400) return false;
    if (source === "oner" && slots.oner.length >= 100) return false;

    // Leave at least 1,050 of Ownkey's 1,400 slots for sign-ins and transactions. Those can
    // also borrow unused client capacity, even during a release-day surge.
    if ((source === "signup" || source === "notice") && (ownkey >= 1400 || background >= 350))
      return false;
    const recent = (times: number[]) => times.filter((at) => at > now - tenMinutes).length;
    const burst =
      recent(slots.critical) +
      recent(slots.notice) +
      recent(slots.signup) +
      recent(slots.fantasma) +
      recent(slots.oner);
    if (source === "signup" && (slots.signup.length >= 100 || recent(slots.signup) >= 30))
      return false;
    if (source === "notice" && (slots.notice.length >= 300 || burst >= 50)) return false;

    slots[source].push(now);
    kv.put("slots", slots);
    const threshold = total + 1 === 1400 ? "email_70" : total + 1 === 1800 ? "email_90" : null;
    const spike = burst + 1 === 100;
    if (threshold || spike) {
      const crossings = this.crossings();
      if (threshold) crossings[threshold] = now;
      if (spike) crossings.email_spike = now;
      kv.put("crossings", crossings);
    }
    return true;
  }
}
