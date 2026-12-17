import { EmailClient } from "@azure/communication-email";
import nodemailer from "nodemailer";
import type { Logger } from "@cdl/shared";
import type { NotificationStore } from "../data/repository.js";
import type { NotificationMessage } from "../domain/types.js";

/**
 * Email delivery port. The business logic only knows this interface, so the
 * provider is chosen by configuration (EMAIL_PROVIDER) without code changes:
 *   - "acs"  : Azure Communication Services Email (real delivery, default in Azure)
 *   - "smtp" : any SMTP server, e.g. Gmail with an app password (real delivery)
 *   - "mock" : no delivery, used by local development and automated tests
 * Every sent message is also stored in the Cosmos "notifications" container as
 * evidence, and logged as a structured "email_sent" event.
 */
export interface EmailSender {
  send(message: NotificationMessage, log: Logger): Promise<void>;
}

export type EmailChannel = "acs-email" | "smtp-email" | "mock-email";

/** The minimum a real provider must do: deliver one email, return its provider id. */
export interface EmailTransport {
  readonly channel: EmailChannel;
  deliver(email: { to: string; subject: string; text: string; html: string }): Promise<string | undefined>;
}

/** Simple HTML version of the plain-text body, so the email looks professional. */
export function toHtml(message: NotificationMessage): string {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return [
    `<div style="font-family:Arial,sans-serif;font-size:14px;color:#222">`,
    `<h2 style="color:#1F4E79;margin:0 0 12px">Campus Device Loans</h2>`,
    `<p>${esc(message.body)}</p>`,
    `<p style="color:#777;font-size:12px">Reference: ${esc(message.loanId ?? message.modelId)} &middot; ${esc(message.correlationId)}</p>`,
    `</div>`,
  ].join("");
}

/**
 * Sends through a transport and records the result. Messages without a
 * recipient (user has no email claim) are recorded and skipped, not failed,
 * so they do not end up in the poison queue.
 */
export class TransportEmailSender implements EmailSender {
  constructor(
    private readonly transport: EmailTransport,
    private readonly store: NotificationStore,
  ) {}

  async send(message: NotificationMessage, log: Logger) {
    const channel = this.transport.channel;
    if (!message.to) {
      await this.store.save({ ...message, sentAt: null, channel, status: "skipped_no_recipient" });
      log.warn("email_skipped_no_recipient", { notificationId: message.id, kind: message.kind, userId: message.userId });
      return;
    }
    const started = performance.now();
    // Throws on provider failure: the queue trigger retries, then poison-queues.
    const providerMessageId = await this.transport.deliver({
      to: message.to,
      subject: message.subject,
      text: message.body,
      html: toHtml(message),
    });
    const sentAt = new Date().toISOString();
    await this.store.save({ ...message, sentAt, channel, status: "sent", providerMessageId });
    log.info("email_sent", {
      channel,
      notificationId: message.id,
      kind: message.kind,
      to: maskEmail(message.to),
      subject: message.subject,
      loanId: message.loanId,
      modelId: message.modelId,
      providerMessageId,
    });
    log.metric("email_send_duration_ms", Math.round(performance.now() - started), { channel, kind: message.kind });
  }
}

/** Mock transport: delivers nothing (local development and tests). */
export class MockTransport implements EmailTransport {
  readonly channel = "mock-email" as const;
  readonly sent: { to: string; subject: string; text: string; html: string }[] = [];
  async deliver(email: { to: string; subject: string; text: string; html: string }) {
    this.sent.push(email);
    return `mock-${this.sent.length}`;
  }
}

/** Kept for backwards compatibility with existing code and tests. */
export class MockEmailSender extends TransportEmailSender {
  constructor(store: NotificationStore) {
    super(new MockTransport(), store);
  }
}

/** Narrow view of the ACS EmailClient, so it can be faked in unit tests. */
export interface AcsEmailClientLike {
  beginSend(message: {
    senderAddress: string;
    content: { subject: string; plainText: string; html: string };
    recipients: { to: { address: string }[] };
  }): Promise<{ pollUntilDone(): Promise<{ id: string; status: string; error?: { message?: string } }> }>;
}

/** Azure Communication Services Email transport. */
export class AcsTransport implements EmailTransport {
  readonly channel = "acs-email" as const;
  constructor(
    private readonly client: AcsEmailClientLike,
    private readonly senderAddress: string,
  ) {}

  async deliver(email: { to: string; subject: string; text: string; html: string }) {
    const poller = await this.client.beginSend({
      senderAddress: this.senderAddress,
      content: { subject: email.subject, plainText: email.text, html: email.html },
      recipients: { to: [{ address: email.to }] },
    });
    const result = await poller.pollUntilDone();
    if (result.status !== "Succeeded") {
      throw new Error(`ACS email ${result.status}: ${result.error?.message ?? "unknown error"}`);
    }
    return result.id;
  }
}

/** Narrow view of a nodemailer transporter, so it can be faked in unit tests. */
export interface SmtpClientLike {
  sendMail(mail: { from: string; to: string; subject: string; text: string; html: string }): Promise<{ messageId?: string }>;
}

/** SMTP transport (e.g. Gmail with an app password). */
export class SmtpTransport implements EmailTransport {
  readonly channel = "smtp-email" as const;
  constructor(
    private readonly client: SmtpClientLike,
    private readonly from: string,
  ) {}

  async deliver(email: { to: string; subject: string; text: string; html: string }) {
    const info = await this.client.sendMail({ from: this.from, ...email });
    return info.messageId;
  }
}

/** Hides most of an address in logs (privacy), e.g. "ta***@gmail.com". */
export function maskEmail(address: string): string {
  const [user, domain] = address.split("@");
  if (!domain) return "***";
  return `${user.slice(0, 2)}***@${domain}`;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`${name} must be configured when EMAIL_PROVIDER=${env.EMAIL_PROVIDER}`);
  return value;
}

/**
 * Chooses the email provider from configuration (per environment).
 * Secrets (ACS connection string, SMTP password) come only from app settings.
 */
export function emailSenderFromEnv(
  store: NotificationStore,
  env: NodeJS.ProcessEnv = process.env,
  factories: {
    acs?: (connectionString: string) => AcsEmailClientLike;
    smtp?: (options: { host: string; port: number; user: string; pass: string }) => SmtpClientLike;
  } = {},
): EmailSender {
  const provider = (env.EMAIL_PROVIDER ?? "mock").toLowerCase();
  switch (provider) {
    case "acs": {
      const conn = required(env, "ACS_CONNECTION_STRING");
      const sender = required(env, "EMAIL_SENDER_ADDRESS");
      const client = (factories.acs ?? ((c) => new EmailClient(c) as unknown as AcsEmailClientLike))(conn);
      return new TransportEmailSender(new AcsTransport(client, sender), store);
    }
    case "smtp": {
      const options = {
        host: env.SMTP_HOST ?? "smtp.gmail.com",
        port: Number(env.SMTP_PORT ?? 465),
        user: required(env, "SMTP_USER"),
        pass: required(env, "SMTP_PASSWORD"),
      };
      const client = (
        factories.smtp ??
        ((o) =>
          nodemailer.createTransport({
            host: o.host,
            port: o.port,
            secure: o.port === 465, // TLS
            auth: { user: o.user, pass: o.pass },
          }) as unknown as SmtpClientLike)
      )(options);
      const from = env.EMAIL_SENDER_ADDRESS ?? `Campus Device Loans <${options.user}>`;
      return new TransportEmailSender(new SmtpTransport(client, from), store);
    }
    case "mock":
      return new MockEmailSender(store);
    default:
      throw new Error(`Unknown EMAIL_PROVIDER "${env.EMAIL_PROVIDER}" (use acs, smtp or mock)`);
  }
}
