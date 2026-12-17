import { describe, expect, it } from "vitest";
import { silentLogger } from "@cdl/shared";
import { InMemoryNotificationStore } from "../src/data/memoryRepository.js";
import type { NotificationMessage } from "../src/domain/types.js";
import {
  AcsTransport,
  MockEmailSender,
  SmtpTransport,
  TransportEmailSender,
  emailSenderFromEnv,
  maskEmail,
  toHtml,
  type AcsEmailClientLike,
  type SmtpClientLike,
} from "../src/notifications/emailSender.js";

const message = (over: Partial<NotificationMessage> = {}): NotificationMessage => ({
  id: "n-1",
  kind: "collection_confirmed",
  to: "student@example.com",
  userId: "auth0|student",
  subject: "Device collected - Campus Device Loans",
  body: "You collected device LAP-001. Please return it by 2026-12-20.",
  modelId: "laptop-x1",
  loanId: "loan-1",
  correlationId: "corr-123",
  createdAt: "2026-12-18T10:00:00.000Z",
  ...over,
});

/** Fake ACS client: records requests and returns a chosen final status. */
function fakeAcs(status = "Succeeded") {
  const requests: Parameters<AcsEmailClientLike["beginSend"]>[0][] = [];
  const client: AcsEmailClientLike = {
    async beginSend(req) {
      requests.push(req);
      return { pollUntilDone: async () => ({ id: "acs-op-1", status, error: status === "Succeeded" ? undefined : { message: "rejected" } }) };
    },
  };
  return { client, requests };
}

/** Fake SMTP client (nodemailer-like). */
function fakeSmtp(fail = false) {
  const mails: Parameters<SmtpClientLike["sendMail"]>[0][] = [];
  const client: SmtpClientLike = {
    async sendMail(mail) {
      if (fail) throw new Error("SMTP 535 authentication failed");
      mails.push(mail);
      return { messageId: "<smtp-1@gmail.com>" };
    },
  };
  return { client, mails };
}

describe("Email delivery - Azure Communication Services transport", () => {
  it("sends subject, text and HTML to the recipient from the configured sender", async () => {
    const { client, requests } = fakeAcs();
    const store = new InMemoryNotificationStore();
    await new TransportEmailSender(new AcsTransport(client, "DoNotReply@cdl.azurecomm.net"), store).send(message(), silentLogger());

    expect(requests).toHaveLength(1);
    expect(requests[0].senderAddress).toBe("DoNotReply@cdl.azurecomm.net");
    expect(requests[0].recipients.to[0].address).toBe("student@example.com");
    expect(requests[0].content.subject).toBe("Device collected - Campus Device Loans");
    expect(requests[0].content.html).toContain("LAP-001");
  });

  it("records the sent email with its channel and provider id as evidence", async () => {
    const store = new InMemoryNotificationStore();
    await new TransportEmailSender(new AcsTransport(fakeAcs().client, "x@y.net"), store).send(message(), silentLogger());

    expect(store.sent).toHaveLength(1);
    expect(store.sent[0]).toMatchObject({ channel: "acs-email", status: "sent", providerMessageId: "acs-op-1" });
    expect(store.sent[0].sentAt).not.toBeNull();
  });

  it("throws when ACS does not succeed, so the queue retries and nothing is recorded as sent", async () => {
    const store = new InMemoryNotificationStore();
    const sender = new TransportEmailSender(new AcsTransport(fakeAcs("Failed").client, "x@y.net"), store);

    await expect(sender.send(message(), silentLogger())).rejects.toThrow(/ACS email Failed/);
    expect(store.sent).toHaveLength(0);
  });
});

describe("Email delivery - SMTP transport", () => {
  it("sends through SMTP with the configured from address", async () => {
    const { client, mails } = fakeSmtp();
    const store = new InMemoryNotificationStore();
    await new TransportEmailSender(new SmtpTransport(client, "CDL <me@gmail.com>"), store).send(message(), silentLogger());

    expect(mails[0]).toMatchObject({ from: "CDL <me@gmail.com>", to: "student@example.com" });
    expect(store.sent[0]).toMatchObject({ channel: "smtp-email", providerMessageId: "<smtp-1@gmail.com>" });
  });

  it("propagates SMTP failures (retry / poison queue)", async () => {
    const sender = new TransportEmailSender(new SmtpTransport(fakeSmtp(true).client, "me@gmail.com"), new InMemoryNotificationStore());
    await expect(sender.send(message(), silentLogger())).rejects.toThrow(/535/);
  });
});

describe("Email delivery - recipients and privacy", () => {
  it("skips (does not fail) a message without a recipient and records why", async () => {
    const { client, requests } = fakeAcs();
    const store = new InMemoryNotificationStore();
    await new TransportEmailSender(new AcsTransport(client, "x@y.net"), store).send(message({ to: null }), silentLogger());

    expect(requests).toHaveLength(0);
    expect(store.sent[0]).toMatchObject({ status: "skipped_no_recipient", sentAt: null });
  });

  it("masks email addresses for logs", () => {
    expect(maskEmail("student@example.com")).toBe("st***@example.com");
    expect(maskEmail("not-an-email")).toBe("***");
  });

  it("escapes HTML in the message body", () => {
    expect(toHtml(message({ body: "<script>x</script>" }))).not.toContain("<script>");
  });

  it("keeps the mock sender for local development", async () => {
    const store = new InMemoryNotificationStore();
    await new MockEmailSender(store).send(message(), silentLogger());
    expect(store.sent[0].channel).toBe("mock-email");
  });
});

describe("Email provider configuration per environment", () => {
  const store = new InMemoryNotificationStore();

  it("defaults to the mock provider when EMAIL_PROVIDER is not set", async () => {
    const s = emailSenderFromEnv(store, {});
    await s.send(message({ id: "n-default" }), silentLogger());
    expect(store.sent.at(-1)?.channel).toBe("mock-email");
  });

  it("builds the ACS provider from its connection string and sender", async () => {
    const seen: string[] = [];
    const s = emailSenderFromEnv(
      store,
      { EMAIL_PROVIDER: "acs", ACS_CONNECTION_STRING: "endpoint=https://x;accesskey=k", EMAIL_SENDER_ADDRESS: "DoNotReply@x.net" },
      { acs: (c) => (seen.push(c), fakeAcs().client) },
    );
    await s.send(message({ id: "n-acs" }), silentLogger());
    expect(seen).toEqual(["endpoint=https://x;accesskey=k"]);
    expect(store.sent.at(-1)?.channel).toBe("acs-email");
  });

  it("builds the SMTP provider with Gmail defaults (port 465, TLS)", () => {
    const opts: unknown[] = [];
    emailSenderFromEnv(store, { EMAIL_PROVIDER: "smtp", SMTP_USER: "me@gmail.com", SMTP_PASSWORD: "app-pass" }, { smtp: (o) => (opts.push(o), fakeSmtp().client) });
    expect(opts[0]).toEqual({ host: "smtp.gmail.com", port: 465, user: "me@gmail.com", pass: "app-pass" });
  });

  it("fails fast when a real provider is missing its secret", () => {
    expect(() => emailSenderFromEnv(store, { EMAIL_PROVIDER: "acs", EMAIL_SENDER_ADDRESS: "x@y.net" })).toThrow(/ACS_CONNECTION_STRING/);
    expect(() => emailSenderFromEnv(store, { EMAIL_PROVIDER: "smtp", SMTP_USER: "me@gmail.com" })).toThrow(/SMTP_PASSWORD/);
  });

  it("rejects an unknown provider", () => {
    expect(() => emailSenderFromEnv(store, { EMAIL_PROVIDER: "carrier-pigeon" })).toThrow(/Unknown EMAIL_PROVIDER/);
  });
});
