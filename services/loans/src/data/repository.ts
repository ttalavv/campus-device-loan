import type { Loan, LoanStatus, NotificationMessage, Subscription } from "../domain/types.js";

export interface LoansRepository {
  /** Create a loan; returns "exists" if a loan with this id already exists (idempotency). */
  create(loan: Loan): Promise<"created" | "exists">;
  get(id: string): Promise<Loan | null>;
  listByUser(userId: string): Promise<Loan[]>;
  list(status?: LoanStatus): Promise<Loan[]>;
  /**
   * Atomic state transition: applies `changes` only if the loan is currently in
   * `from`. Returns the updated loan, or null if the precondition failed
   * (e.g. two staff members pressing "collect" at the same time).
   */
  transition(id: string, from: LoanStatus, changes: Partial<Loan>): Promise<Loan | null>;
  ping(): Promise<void>;
}

export interface SubscriptionRepository {
  upsert(sub: Subscription): Promise<Subscription>;
  listActiveForModel(modelId: string): Promise<Subscription[]>;
  listByUser(userId: string): Promise<Subscription[]>;
  markNotified(sub: Subscription, at: string): Promise<void>;
}

export type NotificationRecord = NotificationMessage & {
  sentAt: string | null;
  channel: string;
  status?: "sent" | "skipped_no_recipient";
  providerMessageId?: string;
};

export interface NotificationStore {
  /** Record of every email sent (or skipped) - evidence for the demo. */
  save(message: NotificationRecord): Promise<void>;
}
