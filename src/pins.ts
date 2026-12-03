import type { WrappedPrivateKeyBundle } from './crypto';

export interface PinnedContactEntry {
  userId: string;
  displayName: string;
  fingerprint: string;
  verifiedAt: string;
}

export type PinEvaluation =
  | { status: 'first'; currentFingerprint: string }
  | { status: 'pinned'; currentFingerprint: string; verifiedAt: string }
  | { status: 'changed'; oldFingerprint: string; newFingerprint: string; verifiedAt: string };

const WRAPPED_BUNDLE_PREFIX = 'cy_chats_wrapped_key_v1:';

function storageKeyForPins(ownerId: string): string {
  return `cy_chats_pins_v2:${ownerId.toLowerCase().trim()}`;
}

function storageKeyForWrappedBundle(ownerKey: string): string {
  return `${WRAPPED_BUNDLE_PREFIX}${ownerKey.toLowerCase().trim()}`;
}

export function loadPinMap(ownerId: string): Record<string, PinnedContactEntry> {
  if (!ownerId) return {};
  try {
    const raw = localStorage.getItem(storageKeyForPins(ownerId));
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function evaluateContactPin(
  ownerId: string,
  contactUserId: string,
  remoteFingerprint: string
): PinEvaluation {
  const map = loadPinMap(ownerId);
  const key = contactUserId.toLowerCase().trim();
  const existing = map[key];
  if (!existing) {
    return { status: 'first', currentFingerprint: remoteFingerprint };
  }
  if (existing.fingerprint === remoteFingerprint) {
    return {
      status: 'pinned',
      currentFingerprint: remoteFingerprint,
      verifiedAt: existing.verifiedAt,
    };
  }
  return {
    status: 'changed',
    oldFingerprint: existing.fingerprint,
    newFingerprint: remoteFingerprint,
    verifiedAt: existing.verifiedAt,
  };
}

export function saveContactPin(
  ownerId: string,
  contactUserId: string,
  displayName: string,
  fingerprint: string
): PinnedContactEntry {
  const map = loadPinMap(ownerId);
  const normalized = contactUserId.toLowerCase().trim();
  const entry: PinnedContactEntry = {
    userId: normalized,
    displayName: displayName || 'Contact',
    fingerprint,
    verifiedAt: new Date().toISOString(),
  };
  map[normalized] = entry;
  try {
    localStorage.setItem(storageKeyForPins(ownerId), JSON.stringify(map));
  } catch {
    // Ignore storage quota failure
  }
  return entry;
}

export function listPinnedContacts(ownerId: string): PinnedContactEntry[] {
  const map = loadPinMap(ownerId);
  return Object.values(map).sort((a, b) => b.verifiedAt.localeCompare(a.verifiedAt));
}

// Cache ONLY the PBKDF2-wrapped ciphertext bundle locally — NEVER the unwrapped key or passphrase
export function cacheWrappedBundleLocally(ownerKey: string, bundle: WrappedPrivateKeyBundle): void {
  if (!ownerKey || !bundle) return;
  try {
    localStorage.setItem(storageKeyForWrappedBundle(ownerKey), JSON.stringify(bundle));
  } catch {
    // Ignore storage errors
  }
}

export function loadCachedWrappedBundle(ownerKey: string): WrappedPrivateKeyBundle | null {
  if (!ownerKey) return null;
  try {
    const raw = localStorage.getItem(storageKeyForWrappedBundle(ownerKey));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && parsed.iv && parsed.ct && parsed.salt && parsed.iter) {
      return parsed as WrappedPrivateKeyBundle;
    }
    return null;
  } catch {
    return null;
  }
}

export function clearCachedWrappedBundleLocally(ownerKey?: string): void {
  try {
    if (ownerKey) {
      localStorage.removeItem(storageKeyForWrappedBundle(ownerKey));
    }
    const toRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(WRAPPED_BUNDLE_PREFIX)) {
        toRemove.push(k);
      }
    }
    toRemove.forEach((k) => localStorage.removeItem(k));
  } catch {
    // Ignore storage errors
  }
}
