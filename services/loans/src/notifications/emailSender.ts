import type { Logger } from "@cdl/shared";
import type { NotificationStore } from "../data/repository.js";
import type { NotificationMessage } from "../domain/types.js";

/**
 * Email delivery port. Per the Stage 2 development plan, the external email
 * provider is MOCKED: MockEmailSender writes a structured "email_sent" log line
 * and stores the message in the Cosmos "notifications" container as evidence.
 * A real provider (e.g. Azure Communication Services Email) would implement
 * the same interface without changing any business logic.
 */
export interface EmailSender {
  send(message: NotificationMessage, log: Logger): Promise<void>;
}

export class MockEmailSender implements EmailSender {
  constructor(private readonly store: NotificationStore) {}

  async send(message: NotificationMessage, log: Logger) {
    const sentAt = new Date().toISOString();
    await this.store.save({ ...message, sentAt, channel: "mock-email" });
    log.info("email_sent", {
      channel: "mock-email",
      notificationId: message.id,
      kind: message.kind,
      to: message.to,
      subject: message.subject,
      loanId: message.loanId,
      modelId: message.modelId,
    });
  }
}
