/** Measures the Docker data volume and the space consumed by local images. */
import { statfs } from "node:fs/promises";
import type { Docker } from "./docker.js";

/**
 * Where docker keeps this node's images and how full that disk is. The place is
 * set at the installation (DATA_DIR, the portal's ADR 0447: install.sh binds /var/lib/docker onto the
 * data disk); the agent only reports it, so the console can check the room before it assigns images.
 */
export interface ImageStorage {
  dir: string;
  totalMb: number;
  freeMb: number;
  /** What docker's images take in all (shared layers once), when docker says. */
  usedMb?: number;
}

const UNITS: Record<string, number> = { B: 1, kB: 1e3, KB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12 };

/** A size as docker prints it ("3.172GB", "512MB", "0B": decimal units) in MiB; null when it isn't one. */
export function dockerSizeMb(text: string): number | null {
  const m = /^(\d+(?:\.\d+)?)\s*(B|kB|KB|MB|GB|TB)$/.exec(text.trim());
  if (!m) return null;
  return Math.round((Number(m[1]) * UNITS[m[2]!]!) / 2 ** 20);
}

/** docker's root folder, its disk and what its images take; undefined when docker or the disk can't be read. */
export async function imageStorage(
  docker: Docker,
  stat: (path: string) => Promise<{ blocks: number; bavail: number; bsize: number }> = statfs,
): Promise<ImageStorage | undefined> {
  const dir = String((await docker(["info", "--format", "{{.DockerRootDir}}"], 30_000).catch(() => "")) ?? "").trim();
  if (!dir.startsWith("/") || dir.length > 200) return undefined;
  // The folder itself is root's (710); statfs needs only the way to it.
  const fs = await stat(dir).catch(() => null);
  if (!fs) return undefined;
  const df = String((await docker(["system", "df", "--format", "{{.Type}}={{.Size}}"], 60_000).catch(() => "")) ?? "");
  const line = df.split(/\r?\n/).find((l) => l.startsWith("Images="));
  const used = line ? dockerSizeMb(line.slice("Images=".length)) : null;
  return {
    dir,
    totalMb: Math.round((fs.blocks * fs.bsize) / 2 ** 20),
    freeMb: Math.round((fs.bavail * fs.bsize) / 2 ** 20),
    ...(used === null ? {} : { usedMb: used }),
  };
}
