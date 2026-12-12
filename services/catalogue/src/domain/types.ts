/** A device model (e.g. "Apple MacBook Air 13"). Browsable by anyone. */
export interface DeviceModel {
  id: string;
  type: "model";
  modelId: string; // partition key (same as id for model documents)
  brand: string;
  model: string;
  category: "laptop" | "tablet" | "camera" | string;
  description?: string;
}

export type DeviceStatus = "available" | "reserved";

/** A physical device. There can be many devices of one model. */
export interface Device {
  id: string;
  type: "device";
  modelId: string; // partition key
  assetTag: string;
  status: DeviceStatus;
  /** Loan currently holding this device (set while reserved / on loan). */
  loanId: string | null;
  updatedAt: string;
}

export interface ModelAvailability {
  id: string;
  brand: string;
  model: string;
  category: string;
  totalDevices: number;
  availableDevices: number;
}
