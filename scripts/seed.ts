/**
 * Seeds the Catalogue database with demo device models and physical devices.
 * Idempotent (upsert) - safe to re-run on every deployment.
 *
 *   PowerShell:
 *     $env:COSMOS_ENDPOINT = "https://<account>.documents.azure.com:443/"
 *     $env:COSMOS_KEY      = "<primary key from the portal>"   # or omit and use `az login` (RBAC)
 *     npm run seed
 */
import { CosmosClient } from "@azure/cosmos";
import { DefaultAzureCredential } from "@azure/identity";

type Category = "laptop" | "tablet" | "camera";
const catalogue: Array<{ id: string; brand: string; model: string; category: Category; description: string; devices: number }> = [
  { id: "mdl-dell-latitude-5440", brand: "Dell", model: "Latitude 5440", category: "laptop", description: "14\" Windows 11 laptop, 16GB RAM", devices: 4 },
  { id: "mdl-apple-macbook-air-13", brand: "Apple", model: "MacBook Air 13 (M2)", category: "laptop", description: "macOS laptop for media work", devices: 3 },
  { id: "mdl-lenovo-thinkpad-x1", brand: "Lenovo", model: "ThinkPad X1 Carbon", category: "laptop", description: "Lightweight 14\" business laptop", devices: 2 },
  { id: "mdl-apple-ipad-10", brand: "Apple", model: "iPad (10th gen)", category: "tablet", description: "10.9\" tablet with Apple Pencil", devices: 3 },
  { id: "mdl-samsung-tab-s9", brand: "Samsung", model: "Galaxy Tab S9", category: "tablet", description: "11\" Android tablet with S Pen", devices: 2 },
  { id: "mdl-microsoft-surface-go-4", brand: "Microsoft", model: "Surface Go 4", category: "tablet", description: "10.5\" Windows tablet", devices: 1 },
  { id: "mdl-canon-eos-r50", brand: "Canon", model: "EOS R50", category: "camera", description: "Mirrorless camera with 18-45mm lens", devices: 2 },
  { id: "mdl-sony-zv-e10", brand: "Sony", model: "ZV-E10", category: "camera", description: "Vlogging camera", devices: 1 },
  { id: "mdl-gopro-hero-12", brand: "GoPro", model: "HERO12 Black", category: "camera", description: "Action camera", devices: 2 },
];

async function main() {
  const endpoint = process.env.COSMOS_ENDPOINT;
  if (!endpoint) throw new Error("Set COSMOS_ENDPOINT (and COSMOS_KEY, or use az login)");
  const client = process.env.COSMOS_KEY
    ? new CosmosClient({ endpoint, key: process.env.COSMOS_KEY })
    : new CosmosClient({ endpoint, aadCredentials: new DefaultAzureCredential() });
  const container = client.database(process.env.COSMOS_DATABASE ?? "catalogue").container("devices");

  let devices = 0;
  for (const m of catalogue) {
    await container.items.upsert({
      id: m.id,
      type: "model",
      modelId: m.id,
      brand: m.brand,
      model: m.model,
      category: m.category,
      description: m.description,
    });
    for (let i = 1; i <= m.devices; i++) {
      const id = `${m.id}-${String(i).padStart(3, "0")}`;
      // Do not reset devices that are currently on loan when re-seeding.
      const existing = await container.item(id, m.id).read().catch(() => ({ resource: undefined }));
      if (existing.resource) continue;
      await container.items.create({
        id,
        type: "device",
        modelId: m.id,
        assetTag: `CDL-${m.category.slice(0, 3).toUpperCase()}-${m.id.split("-")[1].toUpperCase()}-${String(i).padStart(3, "0")}`,
        status: "available",
        loanId: null,
        updatedAt: new Date().toISOString(),
      });
      devices++;
    }
  }
  console.log(`Seeded ${catalogue.length} models and ${devices} new devices into ${endpoint}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
