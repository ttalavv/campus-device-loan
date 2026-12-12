import { CosmosClient, type Container, ErrorResponse } from "@azure/cosmos";
import { DefaultAzureCredential } from "@azure/identity";
import type { Device, DeviceModel } from "../domain/types.js";
import type { CatalogueRepository } from "./repository.js";

/**
 * Cosmos DB (NoSQL API) implementation.
 * Container "devices", partition key /modelId: a model document and all its
 * physical devices live in the same logical partition, so availability is a
 * single-partition query.
 *
 * Authentication: in Azure the Function App uses its managed identity with a
 * Cosmos DB data-plane RBAC role (no keys). Locally COSMOS_KEY can be used
 * (e.g. with the Cosmos emulator).
 */
export class CosmosCatalogueRepository implements CatalogueRepository {
  constructor(private readonly container: Container) {}

  static fromEnv(env: NodeJS.ProcessEnv = process.env): CosmosCatalogueRepository {
    const endpoint = env.COSMOS_ENDPOINT;
    if (!endpoint) throw new Error("COSMOS_ENDPOINT must be configured");
    const client = env.COSMOS_KEY
      ? new CosmosClient({ endpoint, key: env.COSMOS_KEY })
      : new CosmosClient({ endpoint, aadCredentials: new DefaultAzureCredential() });
    const container = client
      .database(env.COSMOS_DATABASE ?? "catalogue")
      .container(env.COSMOS_DEVICES_CONTAINER ?? "devices");
    return new CosmosCatalogueRepository(container);
  }

  async listModels() {
    const { resources } = await this.container.items
      .query<DeviceModel>("SELECT * FROM c WHERE c.type = 'model'")
      .fetchAll();
    return resources;
  }

  async getModel(modelId: string) {
    try {
      const { resource } = await this.container.item(modelId, modelId).read<DeviceModel>();
      return resource?.type === "model" ? resource : null;
    } catch (e) {
      if (isStatus(e, 404)) return null;
      throw e;
    }
  }

  async listDevices(modelId?: string) {
    const query = modelId
      ? { query: "SELECT * FROM c WHERE c.type = 'device' AND c.modelId = @m", parameters: [{ name: "@m", value: modelId }] }
      : { query: "SELECT * FROM c WHERE c.type = 'device'" };
    const { resources } = await this.container.items
      .query<Device>(query, modelId ? { partitionKey: modelId } : {})
      .fetchAll();
    return resources;
  }

  async tryClaimDevice(modelId: string, deviceId: string, loanId: string) {
    try {
      // Server-side conditional patch: only succeeds if the device is still available.
      // Two concurrent requests for the same device => exactly one wins, the other gets 412.
      await this.container.item(deviceId, modelId).patch({
        condition: "FROM c WHERE c.status = 'available'",
        operations: [
          { op: "set", path: "/status", value: "reserved" },
          { op: "set", path: "/loanId", value: loanId },
          { op: "set", path: "/updatedAt", value: new Date().toISOString() },
        ],
      });
      return true;
    } catch (e) {
      if (isStatus(e, 412) || isStatus(e, 404)) return false;
      throw e;
    }
  }

  async releaseDevice(modelId: string, loanId: string) {
    const device = await this.findByLoan(modelId, loanId);
    if (!device) return null;
    try {
      const { resource } = await this.container.item(device.id, modelId).patch<Device>({
        condition: `FROM c WHERE c.loanId = '${loanId.replace(/'/g, "")}'`,
        operations: [
          { op: "set", path: "/status", value: "available" },
          { op: "set", path: "/loanId", value: null },
          { op: "set", path: "/updatedAt", value: new Date().toISOString() },
        ],
      });
      return resource ?? null;
    } catch (e) {
      if (isStatus(e, 412)) return null; // already released (idempotent)
      throw e;
    }
  }

  async findByLoan(modelId: string, loanId: string) {
    const { resources } = await this.container.items
      .query<Device>(
        {
          query: "SELECT * FROM c WHERE c.type = 'device' AND c.loanId = @l",
          parameters: [{ name: "@l", value: loanId }],
        },
        { partitionKey: modelId },
      )
      .fetchAll();
    return resources[0] ?? null;
  }

  async tryLock(modelId: string, loanId: string) {
    try {
      // `create` fails with 409 if the id exists in the partition => atomic lock
      await this.container.items.create({
        id: `lock-${loanId}`,
        type: "reservation-lock",
        modelId,
        loanId,
        createdAt: new Date().toISOString(),
        ttl: 7 * 24 * 3600,
      });
      return true;
    } catch (e) {
      if (isStatus(e, 409)) return false;
      throw e;
    }
  }

  async unlock(modelId: string, loanId: string) {
    try {
      await this.container.item(`lock-${loanId}`, modelId).delete();
    } catch (e) {
      if (!isStatus(e, 404)) throw e;
    }
  }

  async ping() {
    await this.container.read();
  }
}

function isStatus(e: unknown, code: number) {
  return (e as ErrorResponse)?.code === code || (e as { statusCode?: number })?.statusCode === code;
}
