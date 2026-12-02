"use server";

import { SETTINGS, type SettingsKey } from "@hh/core";
import { setSetting } from "@hh/db";
import { revalidatePath } from "next/cache";

/** Validates against the settings zod schema and saves. Returns an error message instead of throwing. */
export async function saveSettingAction(key: string, value: unknown): Promise<{ ok: boolean; error?: string }> {
  if (!(key in SETTINGS)) return { ok: false, error: `unknown setting ${key}` };
  const k = key as SettingsKey;
  const parsed = SETTINGS[k].schema.safeParse(value);
  if (!parsed.success)
    return { ok: false, error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") };
  await setSetting(k, parsed.data as never);
  revalidatePath("/settings");
  return { ok: true };
}
