'use server';

import { revalidatePath, updateTag } from 'next/cache';
import { z } from 'zod';
import { deliver, siteUrl } from '@/lib/alerts/notify';
import { isAdmin, signIn, signOut } from '@/lib/auth';
import { readSettings } from '@/lib/run';
import { isPublicUrl } from '@/lib/sources/http';
import { PATHS, writeDoc } from '@/lib/store';
import { DEFAULT_SETTINGS, type Settings } from '@/lib/types';

export type FormState = { ok?: string; error?: string };

async function requireAdmin() {
  if (!(await isAdmin())) throw new Error('Not signed in');
}

export async function loginAction(_: FormState, form: FormData): Promise<FormState> {
  const ok = await signIn(String(form.get('token') ?? ''));
  if (!ok) return { error: 'That token is not correct.' };
  revalidatePath('/settings');
  return {};
}

export async function logoutAction() {
  await signOut();
  revalidatePath('/settings');
}

const clamp = (v: FormDataEntryValue | null, min: number, max: number, fallback: number) => {
  if (v == null || String(v).trim() === '') return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};

export async function saveSettingsAction(_: FormState, form: FormData): Promise<FormState> {
  await requireAdmin();
  const webhookUrl = String(form.get('webhookUrl') ?? '').trim();
  if (webhookUrl && !(webhookUrl.startsWith('https://') && (await isPublicUrl(webhookUrl)))) return { error: 'The webhook URL must be a public https:// address.' };
  const rawEmail = form.get('emailTo');
  const emailTo = rawEmail === null ? null : String(rawEmail).trim();
  if (emailTo && !z.string().email().safeParse(emailTo).success) return { error: 'That email address does not look valid.' };
  const states = String(form.get('states') ?? '').toUpperCase().split(/[\s,]+/).filter((s) => /^[A-Z]{2}$/.test(s));

  let current: Settings;
  try {
    // Strict, because saving over settings that failed to load would wipe them.
    current = await readSettings();
  } catch (err) {
    console.error('read settings failed:', err);
    return { error: 'Could not save settings. Try again in a minute.' };
  }

  const simultaneousAreas = Math.round(clamp(form.get('simultaneousAreas'), 0, 20, current.simultaneousAreas));
  if (simultaneousAreas === 1) return { error: 'Simultaneous areas must be 0 (off) or at least 2.' };

  const next: Settings = {
    ...current,
    thresholdPeople: clamp(form.get('thresholdPeople'), 500, 10_000_000, DEFAULT_SETTINGS.thresholdPeople),
    peoplePerCustomer: clamp(form.get('peoplePerCustomer'), 1, 5, DEFAULT_SETTINGS.peoplePerCustomer),
    confirmPolls: Math.round(clamp(form.get('confirmPolls'), 1, 12, DEFAULT_SETTINGS.confirmPolls)),
    clearPolls: Math.round(clamp(form.get('clearPolls'), 1, 48, DEFAULT_SETTINGS.clearPolls)),
    escalateFactor: clamp(form.get('escalateFactor'), 1.25, 10, DEFAULT_SETTINGS.escalateFactor),
    // A blank value would read as 0, which would silently turn this alert off.
    unexplainedCustomers: Math.round(clamp(form.get('unexplainedCustomers'), 0, 10_000_000, current.unexplainedCustomers)),
    watchCustomers: Math.round(clamp(form.get('watchCustomers'), 0, 10_000_000, current.watchCustomers)),
    simultaneousAreas,
    simultaneousCustomers: Math.round(clamp(form.get('simultaneousCustomers'), 1_000, 10_000_000, current.simultaneousCustomers)),
    states,
    webhookUrl: webhookUrl || undefined,
    emailTo: emailTo === null ? current.emailTo : emailTo || undefined,
  };
  try {
    await writeDoc(PATHS.settings, next);
  } catch (err) {
    console.error('write settings failed:', err);
    return { error: 'Could not save settings. Try again in a minute.' };
  }
  updateTag('settings');
  revalidatePath('/', 'layout');
  return { ok: 'Saved. The next poll uses these settings.' };
}

export async function testAlertAction(): Promise<FormState> {
  await requireAdmin();
  try {
    const settings = await readSettings();
    // Only the owner's channels: browser subscribers are the public.
    const { channels, errors } = await deliver(
      { title: 'GridAlert test', body: 'This is a test alert. Delivery is working.', url: `${siteUrl()}/alerts` },
      settings,
    );
    return { ok: `Sent via ${channels.join(', ')}.${errors.length ? ` Failed: ${errors.join('; ')}` : ''}` };
  } catch (err) {
    return { error: (err as Error).message };
  }
}
