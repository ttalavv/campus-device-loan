import { CosmosClient, type Container, type Database, type PatchOperation } from "@azure/cosmos";
import { DefaultAzureCredential } from "@azure/identity";
import type { Loan, LoanStatus, NotificationMessage, Subscription } from "../domain/types.js";
import type { LoansRepository, NotificationStore, SubscriptionRepository } from "./repository.js";

/**
 * Cosmos DB implementations for the Loans service (database "loans").
 *  - loans          partition key /id
 *  - subscriptions  partition key /modelId  (waitlist lookup on return is single-partition)
 *  - notifications  partition key /userId
 * Managed identity + Cosmos data-plane RBAC in Azure; COSMOS_KEY only for local dev.
 */
export function loansDatabaseFromEnv(env: NodeJS.ProcessEnv = process.env): Database {
  const endpoint = env.COSMOS_ENDPOINT;
  if (!endpoint) throw new Error("COSMOS_ENDPOINT must be configured");
  const client = env.COSMOS_KEY
    ? new CosmosClient({ endpoint, key: env.COSMOS_KEY })
    : new CosmosClient({ endpoint, aadCredentials: new DefaultAzureCredential() });
  return client.database(env.COSMOS_DATABASE ?? "loans");
}

const status = (e: unknown) => (e as { code?: number; statusCode?: number })?.code ?? (e as { statusCode?: number })?.statusCode;

export class CosmosLoansRepository implements LoansRepository {
  constructor(private readonly c: Container) {}

  async create(loan: Loan) {
    try {
      await this.c.items.create(loan);
      return "created" as const;
    } catch (e) {
      if (status(e) === 409) return "exists" as const;
      throw e;
    }
  }

  async get(id: string) {
    try {
      const { resource } = await this.c.item(id, id).read<Loan>();
      return resource ?? null;
    } catch (e) {
      if (status(e) === 404) return null;
      throw e;
    }
  }

  async listByUser(userId: string) {
    const { resources } = await this.c.items
      .query<Loan>({
        query: "SELECT * FROM c WHERE c.userId = @u ORDER BY c.reservedAt DESC",
        parameters: [{ name: "@u", value: userId }],
      })
      .fetchAll();
    return resources;
  }

  async list(st?: LoanStatus) {
    const { resources } = await this.c.items
      .query<Loan>(
        st
          ? { query: "SELECT * FROM c WHERE c.status = @s ORDER BY c.reservedAt DESC", parameters: [{ name: "@s", value: st }] }
          : { query: "SELECT * FROM c ORDER BY c.reservedAt DESC" },
      )
      .fetchAll();
    return resources;
  }

  async transition(id: string, from: LoanStatus, changes: Partial<Loan>) {
    const operations: PatchOperation[] = Object.entries(changes).map(([k, v]) => ({ op: "set", path: `/${k}`, value: v }));
    try {
      const { resource } = await this.c.item(id, id).patch<Loan>({
        condition: `FROM c WHERE c.status = '${from}'`,
        operations,
      });
      return resource ?? null;
    } catch (e) {
      if (status(e) === 412 || status(e) === 404) return null;
      throw e;
    }
  }

  async ping() {
    await this.c.read();
  }
}

export class CosmosSubscriptionRepository implements SubscriptionRepository {
  constructor(private readonly c: Container) {}

  async upsert(sub: Subscription) {
    await this.c.items.upsert(sub);
    return sub;
  }
  async listActiveForModel(modelId: string) {
    const { resources } = await this.c.items
      .query<Subscription>(
        { query: "SELECT * FROM c WHERE c.active = true", parameters: [] },
        { partitionKey: modelId },
      )
      .fetchAll();
    return resources;
  }
  async listByUser(userId: string) {
    const { resources } = await this.c.items
      .query<Subscription>({ query: "SELECT * FROM c WHERE c.userId = @u", parameters: [{ name: "@u", value: userId }] })
      .fetchAll();
    return resources;
  }
  async markNotified(sub: Subscription, at: string) {
    await this.c.item(sub.id, sub.modelId).patch([
      { op: "set", path: "/active", value: false },
      { op: "set", path: "/notifiedAt", value: at },
    ]);
  }
}

export class CosmosNotificationStore implements NotificationStore {
  constructor(private readonly c: Container) {}
  async save(message: NotificationMessage & { sentAt: string; channel: string }) {
    await this.c.items.upsert(message);
  }
}
