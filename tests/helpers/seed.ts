import type { Device, DeviceModel } from "../../services/catalogue/src/domain/types.js";

/** Small deterministic data set for tests. */
export function testCatalogue(devicesPerModel: Record<string, number> = { "mdl-laptop": 3, "mdl-tablet": 1, "mdl-camera": 0 }) {
  const meta: Record<string, Omit<DeviceModel, "id" | "modelId" | "type">> = {
    "mdl-laptop": { brand: "Dell", model: "Latitude 5440", category: "laptop" },
    "mdl-tablet": { brand: "Apple", model: "iPad 10th Gen", category: "tablet" },
    "mdl-camera": { brand: "Canon", model: "EOS R50", category: "camera" },
  };
  const models: DeviceModel[] = Object.keys(devicesPerModel).map((id) => ({
    id,
    modelId: id,
    type: "model",
    ...(meta[id] ?? { brand: "Generic", model: id, category: "laptop" }),
  }));
  const devices: Device[] = Object.entries(devicesPerModel).flatMap(([modelId, n]) =>
    Array.from({ length: n }, (_, i) => ({
      id: `${modelId}-dev-${i + 1}`,
      type: "device" as const,
      modelId,
      assetTag: `${modelId.toUpperCase()}-${String(i + 1).padStart(3, "0")}`,
      status: "available" as const,
      loanId: null,
      updatedAt: "2026-12-01T00:00:00.000Z",
    })),
  );
  return { models, devices };
}
