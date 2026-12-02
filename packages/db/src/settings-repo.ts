import { type AllSettings, parseSetting, SETTINGS, type SettingsKey, type SettingsValue } from "@hh/core";
import { eq } from "drizzle-orm";
import { getDb } from "./client";
import { publish } from "./events";
import { settings } from "./schema";

export async function getSetting<K extends SettingsKey>(key: K): Promise<SettingsValue<K>> {
  const rows = await getDb().select().from(settings).where(eq(settings.key, key)).limit(1);
  return parseSetting(key, rows[0]?.value);
}

export async function getAllSettings(): Promise<AllSettings> {
  const rows = await getDb().select().from(settings);
  const byKey = new Map(rows.map((r) => [r.key, r.value]));
  return Object.fromEntries(
    (Object.keys(SETTINGS) as SettingsKey[]).map((k) => [k, parseSetting(k, byKey.get(k))]),
  ) as AllSettings;
}

export async function setSetting<K extends SettingsKey>(key: K, value: SettingsValue<K>): Promise<SettingsValue<K>> {
  const parsed = SETTINGS[key].schema.parse(value) as SettingsValue<K>;
  await getDb()
    .insert(settings)
    .values({ key, value: parsed as unknown as object })
    .onConflictDoUpdate({ target: settings.key, set: { value: parsed as unknown as object, updatedAt: new Date() } });
  await publish({ type: "settings.changed", key });
  return parsed;
}

/** Read-modify-write for object settings. */
export async function patchSetting<K extends SettingsKey>(
  key: K,
  fn: (current: SettingsValue<K>) => SettingsValue<K>,
): Promise<SettingsValue<K>> {
  return setSetting(key, fn(await getSetting(key)));
}

export async function setPaused(paused: boolean): Promise<void> {
  await setSetting("global_pause", paused);
  await publish({ type: "pause.changed", paused });
}
