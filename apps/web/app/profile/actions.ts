"use server";

import { LocationPolicySchema } from "@hh/core";
import { setKeyValueFact, setSetting } from "@hh/db";
import { revalidatePath } from "next/cache";
import YAML from "yaml";

export async function saveLocationPolicy(yamlText: string): Promise<{ ok: boolean; error?: string }> {
  let raw: unknown;
  try {
    raw = YAML.parse(yamlText);
  } catch (e) {
    return { ok: false, error: `YAML: ${(e as Error).message}` };
  }
  const parsed = LocationPolicySchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") };
  }
  await setSetting("location_policy", parsed.data);
  await setKeyValueFact("preference", "location_policy_confirmed", true, "user_edit");
  revalidatePath("/profile");
  return { ok: true };
}

export async function saveLogistics(key: string, value: string): Promise<{ ok: boolean; error?: string }> {
  let v: unknown = value;
  if (/^-?\d+(\.\d+)?$/.test(value.trim())) v = Number(value);
  else if (value === "true" || value === "false") v = value === "true";
  else if (value.trim().startsWith("[") || value.trim().startsWith("{")) {
    try {
      v = JSON.parse(value);
    } catch {}
  }
  await setKeyValueFact("logistics", key, v, "user_edit");
  revalidatePath("/profile");
  return { ok: true };
}
