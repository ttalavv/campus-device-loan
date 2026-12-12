import type { Loan, LoanStatus, NotificationMessage, Subscription } from "../domain/types.js";
import type { LoansRepository, NotificationStore, SubscriptionRepository } from "./repository.js";

const tick = () => new Promise((r) => setImmediate(r));

/** In-memory fakes (tests + local development). Same semantics as the Cosmos versions. */
export class InMemoryLoansRepository implements LoansRepository {
  readonly loans = new Map<string, Loan>();
  failing = false;

  private async guard() {
    await tick();
    if (this.failing) throw new Error("Simulated database outage");
  }

  async create(loan: Loan) {
    await this.guard();
    if (this.loans.has(loan.id)) return "exists" as const;
    this.loans.set(loan.id, structuredClone(loan));
    return "created" as const;
  }
  async get(id: string) {
    await this.guard();
    const l = this.loans.get(id);
    return l ? structuredClone(l) : null;
  }
  async listByUser(userId: string) {
    await this.guard();
    return [...this.loans.values()].filter((l) => l.userId === userId).map((l) => structuredClone(l));
  }
  async list(status?: LoanStatus) {
    await this.guard();
    return [...this.loans.values()].filter((l) => !status || l.status === status).map((l) => structuredClone(l));
  }
  async transition(id: string, from: LoanStatus, changes: Partial<Loan>) {
    await this.guard();
    const l = this.loans.get(id);
    if (!l || l.status !== from) return null;
    Object.assign(l, changes);
    return structuredClone(l);
  }
  async ping() {
    await this.guard();
  }
}

export class InMemorySubscriptionRepository implements SubscriptionRepository {
  readonly subs = new Map<string, Subscription>();
  async upsert(sub: Subscription) {
    await tick();
    this.subs.set(sub.id, structuredClone(sub));
    return sub;
  }
  async listActiveForModel(modelId: string) {
    await tick();
    return [...this.subs.values()].filter((s) => s.modelId === modelId && s.active).map((s) => structuredClone(s));
  }
  async listByUser(userId: string) {
    await tick();
    return [...this.subs.values()].filter((s) => s.userId === userId).map((s) => structuredClone(s));
  }
  async markNotified(sub: Subscription, at: string) {
    await tick();
    const s = this.subs.get(sub.id);
    if (s) Object.assign(s, { active: false, notifiedAt: at });
  }
}

export class InMemoryNotificationStore implements NotificationStore {
  readonly sent: Array<NotificationMessage & { sentAt: string; channel: string }> = [];
  async save(message: NotificationMessage & { sentAt: string; channel: string }) {
    await tick();
    this.sent.push(message);
  }
}
