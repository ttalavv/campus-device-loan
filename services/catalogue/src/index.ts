import { app } from "@azure/functions";
import { authConfigFromEnv, createAuthenticator, withHttp } from "@cdl/shared";
import { CosmosCatalogueRepository } from "./data/cosmosRepository.js";
import { CatalogueService } from "./domain/catalogueService.js";
import { createCatalogueHandlers } from "./handlers.js";

/**
 * Azure Functions (v4 programming model) entry point for the Catalogue service.
 * All configuration comes from environment variables (App Settings per environment).
 * Functions are stateless: the only state is in Cosmos DB, so instances can scale out freely.
 */
const SERVICE = "catalogue";
const version = process.env.APP_VERSION ?? "dev";

const handlers = createCatalogueHandlers({
  service: new CatalogueService(CosmosCatalogueRepository.fromEnv()),
  auth: createAuthenticator(authConfigFromEnv()),
  version,
});

app.http("listDevices", {
  route: "devices",
  methods: ["GET"],
  authLevel: "anonymous",
  handler: withHttp(SERVICE, "listDevices", handlers.listDevices),
});

app.http("listAvailability", {
  route: "devices/availability",
  methods: ["GET"],
  authLevel: "anonymous", // JWT validated in code
  handler: withHttp(SERVICE, "listAvailability", handlers.listAvailability),
});

app.http("reserveDevice", {
  route: "internal/models/{modelId}/reservations",
  methods: ["POST"],
  authLevel: "anonymous", // M2M JWT validated in code
  handler: withHttp(SERVICE, "reserveDevice", handlers.reserve),
});

app.http("releaseDevice", {
  route: "internal/models/{modelId}/reservations/{loanId}",
  methods: ["DELETE"],
  authLevel: "anonymous",
  handler: withHttp(SERVICE, "releaseDevice", handlers.release),
});

app.http("health", {
  route: "health",
  methods: ["GET"],
  authLevel: "anonymous",
  handler: withHttp(SERVICE, "health", handlers.health),
});

app.http("ready", {
  route: "ready",
  methods: ["GET"],
  authLevel: "anonymous",
  handler: withHttp(SERVICE, "ready", handlers.ready),
});
