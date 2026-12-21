/**
 * Settings of the alert review queue, kept in the finance store as one
 * `setting` entity so every device reads the same values: today only the
 * account Universal Pension contributions are paid from.
 *
 * Before round 4c's fix the value lived in this device's finance.config.json;
 * `migrateAlertSettings` moves such a value into the store once and removes
 * it from the file.
 */

import { CONFIG_FILE, loadOrCreateConfig, updateConfig } from '../store/local.js';
import type { EventPayload } from '../store/events.js';
import type { FinanceStoreApi, ReadResult } from '../store/store.js';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

export const ALERT_SETTINGS_ID = 'alerts';

export interface AlertSettings {
  /** The account Universal Pension contributions are paid from; unset means every receipt asks for it. */
  pensionFundingAccountId?: string | null;
}

interface SettingRecord extends AlertSettings {
  id: string;
}

/** True once any device has saved the alert settings (even to clear them). */
export function hasStoredAlertSettings(read: ReadResult): boolean {
  return read.events.some((e) => e.entity === 'setting' && e.payload.id === ALERT_SETTINGS_ID);
}

/** The alert settings as the merged store holds them. */
export function alertSettingsOf(read: ReadResult): AlertSettings {
  const record = read.state.setting.get(ALERT_SETTINGS_ID)?.payload as SettingRecord | undefined;
  return { pensionFundingAccountId: typeof record?.pensionFundingAccountId === 'string' && record.pensionFundingAccountId ? record.pensionFundingAccountId : null };
}

/** The event that saves a change to the alert settings, merged over the current ones. */
export function alertSettingsEvent(read: ReadResult, change: AlertSettings) {
  const payload: SettingRecord = { id: ALERT_SETTINGS_ID, ...alertSettingsOf(read), ...change };
  return { entity: 'setting' as const, op: 'put' as const, payload: payload as unknown as EventPayload };
}

/** Saves a change to the alert settings: one event, read by every device after its next refresh. */
export async function setAlertSettings(store: FinanceStoreApi, change: AlertSettings): Promise<AlertSettings> {
  const read = await store.readAll();
  const event = alertSettingsEvent(read, change);
  await store.append([event]);
  return { pensionFundingAccountId: (event.payload as SettingRecord).pensionFundingAccountId ?? null };
}

/**
 * Moves a `pensionFundingAccountId` found in this device's finance.config.json
 * into the store, once: only when no device has saved alert settings yet.
 * The key is then removed from the file either way, so it is never read again.
 */
export async function migrateAlertSettings(store: FinanceStoreApi, home: string): Promise<'migrated' | 'dropped' | 'none'> {
  if (!existsSync(join(home, CONFIG_FILE))) return 'none';
  const config = loadOrCreateConfig(home);
  if (!('pensionFundingAccountId' in config)) return 'none';
  const value = config.pensionFundingAccountId ?? null;
  const read = await store.readAll();
  const migrate = value !== null && !hasStoredAlertSettings(read);
  if (migrate) await store.append([alertSettingsEvent(read, { pensionFundingAccountId: value })]);
  updateConfig(home, (c) => {
    const next = { ...c };
    delete next.pensionFundingAccountId;
    return next;
  });
  return migrate ? 'migrated' : 'dropped';
}
