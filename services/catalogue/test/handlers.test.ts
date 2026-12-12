import { describe, expect, it } from "vitest";
import { InMemoryCatalogueRepository } from "../src/data/memoryRepository.js";
import { CatalogueService } from "../src/domain/catalogueService.js";
import { createCatalogueHandlers } from "../src/handlers.js";
import { createTestIdP } from "../../../tests/helpers/auth.js";
import { invoke } from "../../../tests/helpers/http.js";
import { testCatalogue } from "../../../tests/helpers/seed.js";

describe("Catalogue HTTP endpoints (auth + RBAC)", async () => {
  const idp = await createTestIdP();
  const make = () => {
    const repo = new InMemoryCatalogueRepository(testCatalogue());
    return { repo, h: createCatalogueHandlers({ service: new CatalogueService(repo), auth: idp.authenticator, version: "test" }) };
  };

  it("GET /devices is public", async () => {
    const res = await invoke(make().h.listDevices);
    expect(res.status).toBe(200);
    expect(res.json.items[0]).not.toHaveProperty("availableDevices");
  });

  it("GET /devices/availability requires a token (401)", async () => {
    expect((await invoke(make().h.listAvailability)).status).toBe(401);
  });

  it("GET /devices/availability works for students", async () => {
    const res = await invoke(make().h.listAvailability, { headers: { authorization: await idp.bearer() } });
    expect(res.status).toBe(200);
    expect(res.json.items[0]).toHaveProperty("availableDevices");
  });

  it("internal reserve endpoint rejects a student token (403)", async () => {
    const res = await invoke(make().h.reserve, {
      method: "POST",
      params: { modelId: "mdl-laptop" },
      body: { loanId: "loan-00000001" },
      headers: { authorization: await idp.bearer({ roles: ["student"] }) },
    });
    expect(res.status).toBe(403);
  });

  it("internal reserve endpoint rejects a staff token too (403) - only the Loans service may call it", async () => {
    const res = await invoke(make().h.reserve, {
      method: "POST",
      params: { modelId: "mdl-laptop" },
      body: { loanId: "loan-00000001" },
      headers: { authorization: await idp.bearer({ roles: ["staff"] }) },
    });
    expect(res.status).toBe(403);
  });

  it("internal reserve accepts the Loans service M2M token", async () => {
    const res = await invoke(make().h.reserve, {
      method: "POST",
      params: { modelId: "mdl-laptop" },
      body: { loanId: "loan-00000001" },
      headers: { authorization: await idp.bearer({ m2m: true }) },
    });
    expect(res.status).toBe(201);
    expect(res.json).toMatchObject({ modelId: "mdl-laptop", loanId: "loan-00000001" });
  });

  it("validates the request body (400)", async () => {
    const res = await invoke(make().h.reserve, {
      method: "POST",
      params: { modelId: "mdl-laptop" },
      body: { loanId: "x" },
      headers: { authorization: await idp.bearer({ m2m: true }) },
    });
    expect(res.status).toBe(400);
  });

  it("health is always ok; ready reports 503 when Cosmos is down", async () => {
    const { repo, h } = make();
    expect((await invoke(h.health)).status).toBe(200);
    expect((await invoke(h.ready)).status).toBe(200);
    repo.failing = true;
    expect((await invoke(h.ready)).status).toBe(503);
  });
});
