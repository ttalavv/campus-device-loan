import { config } from "./config";

export interface PublicModel {
  id: string;
  brand: string;
  model: string;
  category: string;
}
export interface ModelAvailability extends PublicModel {
  totalDevices: number;
  availableDevices: number;
}
export interface Loan {
  id: string;
  userId: string;
  userEmail: string | null;
  modelId: string;
  deviceId: string;
  assetTag: string;
  status: "reserved" | "collected" | "returned";
  reservedAt: string;
  dueDate: string;
  collectedAt: string | null;
  returnedAt: string | null;
}
export interface Subscription {
  id: string;
  modelId: string;
  active: boolean;
  createdAt: string;
  notifiedAt: string | null;
}

export class ApiError extends Error {
  constructor(public status: number, message: string, public correlationId?: string) {
    super(message);
  }
}

type TokenFn = () => Promise<string>;

async function request<T>(base: string, path: string, opts: { method?: string; body?: unknown; token?: TokenFn; headers?: Record<string, string> } = {}): Promise<T> {
  const correlationId = crypto.randomUUID();
  const headers: Record<string, string> = { accept: "application/json", "x-correlation-id": correlationId, ...opts.headers };
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  if (opts.token) headers.authorization = `Bearer ${await opts.token()}`;

  let res: Response;
  try {
    res = await fetch(`${base}${path}`, {
      method: opts.method ?? "GET",
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
  } catch {
    throw new ApiError(0, "The service could not be reached. Please try again.", correlationId);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new ApiError(res.status, (data as { detail?: string }).detail ?? `Request failed (${res.status})`, correlationId);
  }
  return data as T;
}

export const api = {
  listDevices: () => request<{ items: PublicModel[] }>(config.catalogueUrl, "/api/devices"),
  availability: (token: TokenFn) =>
    request<{ items: ModelAvailability[]; stale: boolean; asOf: string }>(config.catalogueUrl, "/api/devices/availability", { token }),
  reserve: (token: TokenFn, modelId: string) =>
    request<Loan>(config.loansUrl, "/api/loans", {
      method: "POST",
      body: { modelId },
      token,
      // A fresh key per click; the backend de-duplicates network retries of the same request.
      headers: { "idempotency-key": crypto.randomUUID() },
    }),
  myLoans: (token: TokenFn) => request<{ items: Loan[] }>(config.loansUrl, "/api/loans/me", { token }),
  allLoans: (token: TokenFn, status?: string) =>
    request<{ items: Loan[] }>(config.loansUrl, `/api/loans${status ? `?status=${status}` : ""}`, { token }),
  collect: (token: TokenFn, id: string) => request<Loan>(config.loansUrl, `/api/loans/${id}/collect`, { method: "POST", token }),
  returnLoan: (token: TokenFn, id: string) =>
    request<{ loan: Loan; waitlistNotified: number }>(config.loansUrl, `/api/loans/${id}/return`, { method: "POST", token }),
  subscribe: (token: TokenFn, modelId: string) =>
    request<Subscription>(config.loansUrl, "/api/subscriptions", { method: "POST", body: { modelId }, token }),
  mySubscriptions: (token: TokenFn) => request<{ items: Subscription[] }>(config.loansUrl, "/api/subscriptions/me", { token }),
};
