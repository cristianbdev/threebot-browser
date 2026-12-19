import fs from "node:fs";
import path from "node:path";
import type { DeviceRecord } from "../core/devices.mts";

export interface BotTokenRecord {
  botSlug: string;
  tokenHash: string;
  createdAt: number;
}

export interface AuditEntry {
  ts: string;
  event: string;
  botSlug?: string;
  deviceId?: string;
  host?: string;
  outcome: "ok" | "denied" | "error";
  detail?: string;
}

export class JsonFileStore {
  private dir: string;

  constructor(dir: string) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  private atomicWriteJson(filePath: string, data: unknown): void {
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, filePath);
  }

  loadDevices(): DeviceRecord[] {
    const p = path.join(this.dir, "devices.json");
    if (!fs.existsSync(p)) return [];
    const parsed = JSON.parse(fs.readFileSync(p, "utf8"));
    return Array.isArray(parsed?.devices) ? parsed.devices : [];
  }

  saveDevices(devices: DeviceRecord[]): void {
    this.atomicWriteJson(path.join(this.dir, "devices.json"), { version: 1, devices });
  }

  loadBots(): BotTokenRecord[] {
    const p = path.join(this.dir, "bots.json");
    if (!fs.existsSync(p)) return [];
    const parsed = JSON.parse(fs.readFileSync(p, "utf8"));
    return Array.isArray(parsed?.bots) ? parsed.bots : [];
  }

  saveBots(bots: BotTokenRecord[]): void {
    this.atomicWriteJson(path.join(this.dir, "bots.json"), { version: 1, bots });
  }

  appendAudit(entry: Omit<AuditEntry, "ts">): void {
    const line = JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n";
    const p = path.join(this.dir, "audit.jsonl");
    fs.appendFileSync(p, line, { mode: 0o600 });
  }
}
