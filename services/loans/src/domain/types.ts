export type LoanStatus = "reserved" | "collected" | "returned";

export interface Loan {
  id: string;
  userId: string; // Auth0 subject
  userEmail: string | null;
  modelId: string;
  deviceId: string;
  assetTag: string;
  status: LoanStatus;
  reservedAt: string;
  /** Return date assigned automatically on reservation (standard loan = 2 days). */
  dueDate: string;
  collectedAt: string | null;
  collectedBy: string | null;
  returnedAt: string | null;
  returnedBy: string | null;
}

/** A student's request to be emailed when a model becomes available (waitlist). */
export interface Subscription {
  id: string; // `${modelId}:${userId}`
  modelId: string; // partition key
  userId: string;
  email: string | null;
  active: boolean;
  createdAt: string;
  notifiedAt: string | null;
}

export type NotificationKind = "collection_confirmed" | "return_confirmed" | "model_available";

/** Message placed on the notifications queue and processed asynchronously. */
export interface NotificationMessage {
  id: string;
  kind: NotificationKind;
  to: string | null;
  userId: string;
  subject: string;
  body: string;
  modelId: string;
  loanId?: string;
  correlationId: string;
  createdAt: string;
}
