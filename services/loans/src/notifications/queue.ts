import { QueueClient } from "@azure/storage-queue";
import type { NotificationMessage } from "../domain/types.js";

/**
 * Asynchronous notification flow: the HTTP request only enqueues a message
 * (fast, does not fail the user's action if email is slow), and a
 * queue-triggered function delivers it. Failed deliveries are retried by the
 * Functions runtime and end up in the poison queue after 5 attempts.
 */
export interface NotificationQueue {
  enqueue(messages: NotificationMessage[]): Promise<void>;
}

export const NOTIFICATIONS_QUEUE = "notifications";

export class StorageNotificationQueue implements NotificationQueue {
  private created = false;
  constructor(private readonly client: QueueClient) {}

  static fromEnv(env: NodeJS.ProcessEnv = process.env) {
    const conn = env.AzureWebJobsStorage;
    if (!conn) throw new Error("AzureWebJobsStorage must be configured");
    return new StorageNotificationQueue(new QueueClient(conn, env.NOTIFICATIONS_QUEUE ?? NOTIFICATIONS_QUEUE));
  }

  async enqueue(messages: NotificationMessage[]) {
    if (!this.created) {
      await this.client.createIfNotExists();
      this.created = true;
    }
    // Functions queue trigger expects base64-encoded messages by default.
    await Promise.all(
      messages.map((m) => this.client.sendMessage(Buffer.from(JSON.stringify(m)).toString("base64"))),
    );
  }
}

export class InMemoryNotificationQueue implements NotificationQueue {
  readonly messages: NotificationMessage[] = [];
  async enqueue(messages: NotificationMessage[]) {
    this.messages.push(...messages);
  }
}
