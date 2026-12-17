import { app, type InvocationContext } from "@azure/functions";
import { authConfigFromEnv, createAuthenticator, createLogger, withHttp } from "@cdl/shared";
import { HttpCatalogueClient } from "./clients/catalogueClient.js";
import { ClientCredentialsTokenProvider } from "./clients/tokenProvider.js";
import {
  CosmosLoansRepository,
  CosmosNotificationStore,
  CosmosSubscriptionRepository,
  loansDatabaseFromEnv,
} from "./data/cosmosRepository.js";
import { LoansService } from "./domain/loansService.js";
import type { NotificationMessage } from "./domain/types.js";
import { createLoansHandlers, createNotificationJob } from "./handlers.js";
import { emailSenderFromEnv } from "./notifications/emailSender.js";
import { NOTIFICATIONS_QUEUE, StorageNotificationQueue } from "./notifications/queue.js";

/** Azure Functions (v4) entry point for the Loans service. Config via env vars only. */
const SERVICE = "loans";
const version = process.env.APP_VERSION ?? "dev";
const catalogueUrl = process.env.CATALOGUE_BASE_URL;
if (!catalogueUrl) throw new Error("CATALOGUE_BASE_URL must be configured");

const db = loansDatabaseFromEnv();
const notificationStore = new CosmosNotificationStore(db.container("notifications"));

const service = new LoansService({
  loans: new CosmosLoansRepository(db.container("loans")),
  subscriptions: new CosmosSubscriptionRepository(db.container("subscriptions")),
  catalogue: new HttpCatalogueClient({ baseUrl: catalogueUrl, tokens: ClientCredentialsTokenProvider.fromEnv() }),
  queue: StorageNotificationQueue.fromEnv(),
});

const h = createLoansHandlers({ service, auth: createAuthenticator(authConfigFromEnv()), version });

const http = (name: string, route: string, methods: ("GET" | "POST")[], handler: (typeof h)[keyof typeof h]) =>
  app.http(name, { route, methods, authLevel: "anonymous", handler: withHttp(SERVICE, name, handler) });

http("reserveLoan", "loans", ["POST"], h.reserve);
http("listAllLoans", "loans", ["GET"], h.allLoans);
http("listMyLoans", "loans/me", ["GET"], h.myLoans);
http("collectLoan", "loans/{loanId}/collect", ["POST"], h.collect);
http("returnLoan", "loans/{loanId}/return", ["POST"], h.returnLoan);
http("subscribe", "subscriptions", ["POST"], h.subscribe);
http("listMySubscriptions", "subscriptions/me", ["GET"], h.mySubscriptions);
http("health", "health", ["GET"], h.health);
http("ready", "ready", ["GET"], h.ready);

// Asynchronous notification job. The email provider is chosen per environment
// by EMAIL_PROVIDER (acs | smtp | mock) - real emails in Azure, mock locally.
const emailSender = emailSenderFromEnv(notificationStore);

app.storageQueue("sendNotification", {
  queueName: NOTIFICATIONS_QUEUE,
  connection: "AzureWebJobsStorage",
  handler: async (message: unknown, context: InvocationContext) => {
    const job = createNotificationJob(emailSender, (cid) =>
      createLogger(SERVICE, cid, {
        log: (...a) => context.log(...a),
        warn: (...a) => context.warn(...a),
        error: (...a) => context.error(...a),
      }),
    );
    await job(message as NotificationMessage);
  },
});
