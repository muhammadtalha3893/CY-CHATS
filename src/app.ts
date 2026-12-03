import { ApiError, apiRequest, formatCountdown, withButtonBusy } from './api';
import { createE2eeCallController, type CallMediaKind } from './calls';
import {
  type CanonicalRsaPublicJwk,
  type EncryptedAttachmentMeta,
  type LiveTamperFixture,
  type MessageReactionSummary,
  type StoredMessageRecord,
  type WrappedPrivateKeyBundle,
  computeFingerprint,
  computeSafetyNumber,
  createLiveTamperFixture,
  decryptBinaryMediaBlob,
  decryptMessageEnvelope,
  encryptBinaryMediaFile,
  encryptMessageEnvelope,
  generateAndWrapIdentityKeys,
  truncateToUtf8Bytes,
  unwrapPrivateKey,
  utf8ByteLength,
  verifyLiveTamperCiphertext,
} from './crypto';
import {
  EMOJI_CATEGORIES,
  type EmojiCategoryId,
  filterEmojis,
  QUICK_REACTION_SIX,
} from './emojis';
import { esc, formatShortDate, formatShortTimestamp, ico, initialsFromIdentity } from './icons';
import {
  type PinEvaluation,
  cacheWrappedBundleLocally,
  clearCachedWrappedBundleLocally,
  evaluateContactPin,
  listPinnedContacts,
  loadCachedWrappedBundle,
  saveContactPin,
} from './pins';
import { renderQrSvg } from './qr';
import {
  type ScreenDefinition,
  buildScreens,
  renderDesignNotesFooterHtml,
  renderEmptyMailboxHtml,
  renderFirstContactModalHtml,
  renderKeyChangeModalHtml,
  renderReauthModalHtml,
} from './screens';

type DeviceKeyState = 'locked' | 'unlocked';
type ThemeMode = 'light' | 'dark';
type AuthMode = 'login' | 'signup';
type ContactsTab = 'contacts' | 'requests' | 'add';
type MailFolder = 'inbox' | 'sent' | 'archived';

const THEME_STORAGE_KEY = 'cy-theme';
const REACTION_EMOJIS = QUICK_REACTION_SIX;

interface AcceptedContactItem {
  user_id: string;
  username?: string;
  display_name: string;
  has_keys: boolean;
  key_fingerprint?: string;
}

interface PendingContactRequestItem {
  request_id: string;
  user_id: string;
  username?: string;
  display_name: string;
  created_ts: string;
}

interface ActiveRecipientLookup {
  userId: string;
  displayName: string;
  hasKey: boolean;
  publicJwk: CanonicalRsaPublicJwk | null;
  fingerprint: string | null;
  safetyNumber: string | null;
  pin: PinEvaluation | null;
}

interface AppState {
  isDev: boolean;
  theme: ThemeMode;
  authMode: AuthMode;
  contactsTab: ContactsTab;
  focusEmailOnSignIn: boolean;
  openReactionTrayMsgId: string | null;
  lastPoppedReactionKey: string | null;
  authenticated: boolean;
  userId: string;
  username: string;
  email: string;
  displayName: string;
  totpEnrolled: boolean;
  mfaVerified: boolean;
  hasKeys: boolean;
  publicJwk: CanonicalRsaPublicJwk | null;
  wrappedPrivateKey: WrappedPrivateKeyBundle | null;
  ownFingerprint: string | null;
  keyState: DeviceKeyState;
  privateKeyInMemory: CryptoKey | null;
  issuedRecoveryCodes: string[] | null;
  lastRecoveryNotice: string | null;
  folder: MailFolder;
  selectedChatPeerId: string;
  editingMessageId: string | null;
  editingUsername: boolean;
  inbox: StoredMessageRecord[];
  sent: StoredMessageRecord[];
  archived: StoredMessageRecord[];
  messagesLoading: boolean;
  contacts: AcceptedContactItem[];
  incomingRequests: PendingContactRequestItem[];
  outgoingRequests: PendingContactRequestItem[];
  composeRecipientUserIdPrefill: string;
  activeRecipient: ActiveRecipientLookup | null;
  rateLimitUntilMs: number;
}

const G = <T extends Element = HTMLElement>(sel: string): T | null => document.querySelector<T>(sel);

function resolveInitialTheme(): ThemeMode {
  const fromDom = document.documentElement.dataset.theme;
  if (fromDom === 'dark' || fromDom === 'light') {
    return fromDom;
  }
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === 'dark' || saved === 'light') {
      return saved;
    }
  } catch {
    // Ignore storage read errors
  }
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

async function sha256Prefix24(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input.toLowerCase().trim());
  const buf = new Uint8Array(bytes.byteLength);
  buf.set(bytes);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', buf.buffer));
  let hex = '';
  for (let i = 0; i < 12; i++) hex += digest[i].toString(16).padStart(2, '0');
  return hex;
}

async function purgeLegacyBrowserTraces(): Promise<void> {
  const revokedHash = '5db0f02f63d0c08ef61bf16b';
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (!k) continue;
      // Remove legacy email-keyed v1 pin maps and legacy sb-* keys
      if (k.startsWith('sb-') || k === '__cy_ephemeral_oauth' || k.startsWith('cy_chats_pins_v1:')) {
        localStorage.removeItem(k);
        continue;
      }
      if (k.startsWith('cy_chats_wrapped_key_v1:')) {
        const suffix = k.slice(k.indexOf(':') + 1);
        if ((await sha256Prefix24(suffix)) === revokedHash) {
          localStorage.removeItem(k);
        }
      }
    }
    for (let i = sessionStorage.length - 1; i >= 0; i--) {
      const sk = sessionStorage.key(i);
      if (sk && sk.startsWith('sb-')) {
        sessionStorage.removeItem(sk);
      }
    }
  } catch {
    // Ignore storage access errors
  }
}

export function bootCyChats(): void {
  void purgeLegacyBrowserTraces();
  const isDev = new URLSearchParams(window.location.search).get('dev') === '1';

  const state: AppState = {
    isDev,
    theme: resolveInitialTheme(),
    authMode: 'login',
    contactsTab: 'contacts',
    focusEmailOnSignIn: false,
    openReactionTrayMsgId: null,
    lastPoppedReactionKey: null,
    authenticated: false,
    userId: '',
    username: '',
    email: '',
    displayName: '',
    totpEnrolled: false,
    mfaVerified: false,
    hasKeys: false,
    publicJwk: null,
    wrappedPrivateKey: null,
    ownFingerprint: null,
    keyState: 'locked',
    privateKeyInMemory: null,
    issuedRecoveryCodes: null,
    lastRecoveryNotice: null,
    folder: 'inbox',
    selectedChatPeerId: '',
    editingMessageId: null,
    editingUsername: false,
    inbox: [],
    sent: [],
    archived: [],
    messagesLoading: false,
    contacts: [],
    incomingRequests: [],
    outgoingRequests: [],
    composeRecipientUserIdPrefill: '',
    activeRecipient: null,
    rateLimitUntilMs: 0,
  };

  // Track outgoing requests by user_id -> display_name to surface live acceptance toast
  const knownOutgoingByUserId = new Map<string, string>();
  let hasHydratedContactsOnce = false;
  // Track known inbox message IDs to pop out sender-username-only notifications on new incoming messages
  const knownInboxMessageIds = new Set<string>();
  let hasHydratedInboxOnce = false;
  const decryptedEditDrafts = new Map<string, string>();
  const decryptedMediaUrlCache = new Map<string, { url: string; mime: string; name: string }>();
  let pendingMediaFile: File | null = null;
  let emojiPickerOpen = false;
  let emojiPickerCategory: EmojiCategoryId = 'all';
  let emojiPickerQuery = '';

  const callController = createE2eeCallController({
    getOwnAuth: () => ({
      authenticated: state.authenticated,
      mfaVerified: state.mfaVerified,
      userId: state.userId,
      publicJwk: state.publicJwk,
      privateKey: state.privateKeyInMemory,
    }),
    lookupContactKey: async (peerUserId: string) => {
      const res = await apiRequest<{
        user_id: string;
        display_name: string;
        has_key: boolean;
        public_jwk: CanonicalRsaPublicJwk | null;
      }>(`/auth/keys?user_id=${encodeURIComponent(peerUserId)}`);
      if (!res.has_key || !res.public_jwk) {
        throw new Error('This contact has not set up their encryption key yet.');
      }
      return { displayName: res.display_name || 'Contact', publicJwk: res.public_jwk };
    },
    onCallHistoryEvent: () => {
      void fetchMessages(true);
    },
    onToast: (msg) => showSuccessToast(msg),
    onError: (msg) => renderInlineError(SCREENS[currentIdx]?.num === 13 ? '#contactsErr' : '#dashBannerInfo', new Error(msg)),
  });

  function showSenderOnlyMessageNotification(senderUsernameRaw: string): void {
    const cleanHandle = senderUsernameRaw.replace(/^@+/, '').trim() || 'contact';
    const stack = G('#notifyStack');
    if (stack) {
      const card = document.createElement('div');
      card.className = 'notify-card';
      card.setAttribute('role', 'alert');
      card.innerHTML = `
        <div class="notify-icon">${ico('lock')}</div>
        <div class="notify-body">
          <div class="eyebrow" style="font-size:10px;margin-bottom:2px">NEW ENCRYPTED MESSAGE</div>
          <div style="font-weight:700;font-size:14px;color:var(--ink)">Message received from <span class="mono">@${esc(cleanHandle)}</span></div>
          <div class="tiny muted" style="margin-top:2px">Content hidden — open Messages to decrypt on this device.</div>
          <div style="margin-top:8px">
            <button type="button" class="btn btn-primary btn-sm" data-notify-open style="padding:5px 12px;min-height:30px;font-size:12.5px">Open Messages</button>
          </div>
        </div>
        <button type="button" class="notify-close" data-notify-close aria-label="Dismiss notification">${ico('x')}</button>
      `;
      stack.appendChild(card);

      const dismiss = () => {
        if (card.isConnected) card.remove();
      };
      const autoTimer = window.setTimeout(dismiss, 6500);
      card.querySelector('[data-notify-close]')?.addEventListener('click', () => {
        window.clearTimeout(autoTimer);
        dismiss();
      });
      card.querySelector('[data-notify-open]')?.addEventListener('click', () => {
        window.clearTimeout(autoTimer);
        dismiss();
        state.folder = 'inbox';
        goToScreenNumber(8);
      });
    }

    // Optional OS browser notification — strictly sender @username ONLY, never message text
    if (typeof Notification !== 'undefined' && Notification.permission === 'granted' && document.visibilityState !== 'visible') {
      try {
        new Notification('CY-CHATS · New message', {
          body: `From @${cleanHandle}`,
          tag: `cy-msg-${Date.now()}`,
        });
      } catch {
        // Ignore browser notification errors
      }
    }
  }

  function applyTheme(mode: ThemeMode, persist = true): void {
    state.theme = mode;
    document.documentElement.dataset.theme = mode;
    if (persist) {
      try {
        localStorage.setItem(THEME_STORAGE_KEY, mode);
      } catch {
        // Ignore storage write errors
      }
    }
    const isDark = mode === 'dark';
    const label = isDark ? 'Switch to light theme' : 'Switch to dark theme';
    const iconSvg = isDark ? ico('sun') : ico('moon');
    document.querySelectorAll<HTMLButtonElement>('[data-theme-toggle]').forEach((btn) => {
      btn.setAttribute('aria-pressed', isDark ? 'true' : 'false');
      btn.setAttribute('aria-label', label);
      btn.setAttribute('title', label);
      btn.innerHTML = iconSvg;
    });
  }

  const mql = window.matchMedia?.('(prefers-color-scheme: dark)');
  mql?.addEventListener?.('change', (ev) => {
    try {
      const saved = localStorage.getItem(THEME_STORAGE_KEY);
      if (saved !== 'light' && saved !== 'dark') {
        applyTheme(ev.matches ? 'dark' : 'light', false);
      }
    } catch {
      applyTheme(ev.matches ? 'dark' : 'light', false);
    }
  });

  const SCREENS: ScreenDefinition[] = buildScreens();
  const screensEl = G('#screens')!;
  SCREENS.forEach((s) => {
    const sec = document.createElement('section');
    sec.className = 'screen';
    sec.id = `screen-${s.num}`;
    sec.setAttribute('role', 'region');
    sec.setAttribute('aria-label', s.title);
    sec.innerHTML = s.html;
    screensEl.appendChild(sec);
  });

  const footer = document.createElement('footer');
  footer.className = 'container designnotes';
  footer.innerHTML = renderDesignNotesFooterHtml();
  const backdropEl = G<HTMLElement>('#backdrop')!;
  document.body.insertBefore(footer, backdropEl);

  applyTheme(state.theme, false);

  if (state.isDev) {
    const switcherEl = document.createElement('nav');
    switcherEl.className = 'switcher';
    switcherEl.id = 'switcher';
    switcherEl.setAttribute('aria-label', 'Developer screen switcher');
    switcherEl.innerHTML = `
      <div class="sw-head">
        <strong>Screens (dev)</strong>
        <div class="sw-arrows" style="display:flex;gap:5px">
          <button id="swPrev" aria-label="Previous screen" title="Previous (←)">‹</button>
          <button id="swNext" aria-label="Next screen" title="Next (→)">›</button>
          <button class="sw-toggle" id="swToggle" aria-label="Collapse screen switcher" title="Collapse">–</button>
        </div>
      </div>
      <div class="sw-body" id="swBody"></div>
    `;
    document.body.insertBefore(switcherEl, backdropEl);

    const swBody = switcherEl.querySelector<HTMLElement>('#swBody')!;
    SCREENS.forEach((s, idx) => {
      const b = document.createElement('button');
      b.className = 'sw-item';
      b.dataset.idx = String(idx);
      b.innerHTML = `<span class="num">${String(s.num).padStart(2, '0')}</span><span>${esc(s.title)}</span>`;
      b.addEventListener('click', () => showByIndex(idx, true));
      swBody.appendChild(b);
    });
    const hint = document.createElement('div');
    hint.className = 'sw-hint';
    hint.textContent = '← → to move · number keys 1–9 · Esc closes dialogs';
    swBody.appendChild(hint);

    G('#swPrev')?.addEventListener('click', () => showByIndex(currentIdx - 1, true));
    G('#swNext')?.addEventListener('click', () => showByIndex(currentIdx + 1, true));
    G('#swToggle')?.addEventListener('click', () => {
      switcherEl.classList.toggle('collapsed');
      const t = G('#swToggle');
      if (t) t.textContent = switcherEl.classList.contains('collapsed') ? '+' : '–';
    });

    document.addEventListener('keydown', (e) => {
      const target = e.target as HTMLElement | null;
      if (target && target.matches('input,textarea,select')) return;
      if (G('#backdrop')?.classList.contains('open')) return;
      if (e.key === 'ArrowLeft') showByIndex(currentIdx - 1, true);
      else if (e.key === 'ArrowRight') showByIndex(currentIdx + 1, true);
      else if (/^[1-9]$/.test(e.key)) {
        const n = parseInt(e.key, 10);
        const idx = SCREENS.findIndex((s) => s.num === n);
        if (idx >= 0) showByIndex(idx, true);
      } else if (e.key === '0') {
        const idx = SCREENS.findIndex((s) => s.num === 10);
        if (idx >= 0) showByIndex(idx, true);
      }
    });
  }

  /* ============== Toast (ONLY called on real succeeded actions) ============== */
  let toastTimer: number | undefined;
  function showSuccessToast(msg: string): void {
    const t = G('#toast');
    if (!t) return;
    t.innerHTML = `${ico('check')}<span>${esc(msg)}</span>`;
    t.classList.add('show');
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => t.classList.remove('show'), 3600);
  }

  /* ============== Modal ============== */
  let lastFocus: HTMLElement | null = null;
  function openModal(html: string): void {
    const bd = G('#backdrop');
    const box = G('#modalBox');
    if (!bd || !box) return;
    box.innerHTML = html;
    bd.classList.add('open');
    lastFocus = document.activeElement as HTMLElement | null;
    const first = box.querySelector<HTMLElement>('button,input,a');
    first?.focus();
    tickRings();
  }

  function closeModal(): void {
    const bd = G('#backdrop');
    if (!bd) return;
    bd.classList.remove('open');
    lastFocus?.focus?.();
  }

  G('#backdrop')?.addEventListener('click', (e) => {
    if ((e.target as HTMLElement)?.id === 'backdrop') closeModal();
  });

  document.addEventListener('keydown', (e) => {
    const bd = G('#backdrop');
    if (!bd || !bd.classList.contains('open')) return;
    if (e.key === 'Escape') {
      closeModal();
      return;
    }
    if (e.key === 'Tab') {
      const box = G('#modalBox');
      if (!box) return;
      const focusable = Array.from(
        box.querySelectorAll<HTMLElement>('button,input,a,[tabindex]:not([tabindex="-1"])')
      ).filter((el) => !(el as HTMLButtonElement).disabled && el.offsetParent !== null);
      if (!focusable.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  });

  document.addEventListener('click', (e) => {
    const target = e.target as HTMLElement | null;
    if (target?.closest('[data-close-modal]')) closeModal();
  });

  /* ============== Real-time 30-second TOTP countdown ring ============== */
  const CIRC = 119.4;
  function tickRings(): void {
    const nowSec = Date.now() / 1000;
    const elapsed = nowSec % 30;
    const frac = elapsed / 30;
    const remain = Math.max(1, Math.ceil(30 - elapsed));
    document.querySelectorAll<SVGCircleElement>('.ring .prog').forEach((c) => {
      c.setAttribute('stroke-dashoffset', (CIRC * frac).toFixed(2));
    });
    document.querySelectorAll<HTMLElement>('[data-ring-txt]').forEach((el) => {
      el.textContent = `New code in ${remain}s`;
    });
  }
  window.setInterval(tickRings, 500);
  tickRings();

  /* ============== Real 429 Rate-Limit Countdown Rendering ============== */
  const activeRateTargets = new Map<HTMLElement, number>();
  function renderInlineError(containerSel: string, err: unknown): void {
    const container = G(containerSel);
    if (!container) return;

    if (err instanceof ApiError && err.status === 429) {
      const seconds = err.retryAfter && err.retryAfter > 0 ? err.retryAfter : 60;
      const untilMs = Date.now() + seconds * 1000;
      state.rateLimitUntilMs = untilMs;
      activeRateTargets.set(container, untilMs);
      updateRateLimitNodes();
      return;
    }

    activeRateTargets.delete(container);
    const msg = err instanceof Error ? err.message : String(err || 'Operation failed.');
    container.innerHTML = `<div class="alert danger" style="margin-bottom:16px">${ico('warn')}<span>${esc(msg)}</span></div>`;
  }

  function clearInlineError(containerSel: string): void {
    const container = G(containerSel);
    if (!container) return;
    activeRateTargets.delete(container);
    container.innerHTML = '';
  }

  function updateRateLimitNodes(): void {
    const now = Date.now();
    for (const [el, untilMs] of activeRateTargets.entries()) {
      if (!el.isConnected) {
        activeRateTargets.delete(el);
        continue;
      }
      const remSec = Math.ceil((untilMs - now) / 1000);
      if (remSec <= 0) {
        activeRateTargets.delete(el);
        el.innerHTML = '';
      } else {
        el.innerHTML = `<div class="alert caution" style="margin-bottom:16px">${ico('clockm')}<span>Too many attempts — try again in <span class="mono">${formatCountdown(remSec)}</span>.</span></div>`;
      }
    }

    const globalRl = G('#globalRateLimitStatus');
    if (globalRl) {
      const rem = Math.ceil((state.rateLimitUntilMs - now) / 1000);
      if (rem > 0) {
        globalRl.innerHTML = `<div class="alert caution">${ico('clockm')}<span>Too many attempts — try again in <span class="mono">${formatCountdown(rem)}</span>.</span></div>`;
      }
    }
  }
  window.setInterval(updateRateLimitNodes, 1000);

  /* ============== Single Source of Truth for Device Key State ============== */
  function setDeviceKeyState(nextState: DeviceKeyState, unlockedKey: CryptoKey | null): void {
    state.keyState = unlockedKey ? nextState : 'locked';
    state.privateKeyInMemory = state.keyState === 'unlocked' ? unlockedKey : null;
    syncAllBoundUi();
  }

  function syncAllBoundUi(): void {
    const isUnlocked = state.keyState === 'unlocked' && state.privateKeyInMemory !== null;

    document.querySelectorAll<HTMLElement>('[data-key-unlock-chip]').forEach((chip) => {
      chip.classList.toggle('caution', !isUnlocked);
      chip.classList.toggle('success', isUnlocked);
      const dot = chip.querySelector<HTMLElement>('.dot');
      if (dot) {
        dot.style.background = isUnlocked ? 'var(--success)' : 'var(--caution-text)';
      }
      const lbl = chip.querySelector<HTMLElement>('[data-key-chip-label]');
      if (lbl) {
        lbl.textContent = isUnlocked ? 'Key unlocked on this device' : 'Key locked on this device';
      }
      const tip = chip.querySelector<HTMLElement>('[data-key-chip-tip]');
      if (tip) {
        tip.textContent = isUnlocked
          ? 'Your private key is unlocked in browser memory for this session, so you can read and write messages.'
          : 'Your private key is still encrypted on this device. Enter your passphrase below to unlock messages.';
      }
    });

    const lockedBanner = G<HTMLElement>('#lockedBanner');
    if (lockedBanner) {
      lockedBanner.style.display = isUnlocked ? 'none' : 'flex';
    }

    // Session owner's own avatar & own account chip keep showing session owner's own email (Part B & C)
    const initials = state.authenticated ? initialsFromIdentity(state.displayName, state.email) : '--';
    document.querySelectorAll<HTMLElement>('[data-user-avatar]').forEach((av) => {
      av.textContent = initials;
      av.title = state.authenticated ? state.email : 'Not signed in';
    });

    const welcomeH2 = G('#dashWelcomeTitle');
    if (welcomeH2) {
      const firstName = state.displayName ? state.displayName.split(/\s+/)[0] : '';
      welcomeH2.textContent = state.authenticated && firstName ? `Welcome back, ${firstName}` : 'Welcome back';
    }

    const statAcc = G('#statAccountEmail');
    if (statAcc) {
      statAcc.textContent = state.authenticated
        ? state.username
          ? `@${state.username}`
          : state.email
        : 'Not signed in';
    }
    const statRec = G('#statReceivedCount');
    if (statRec) statRec.textContent = String(state.inbox.length);
    const statSent = G('#statSentCount');
    if (statSent) statSent.textContent = String(state.sent.length);
    const tabArchCnt = G('#tabArchivedCount');
    if (tabArchCnt) {
      tabArchCnt.textContent = state.archived.length > 0 ? `(${state.archived.length})` : '';
    }

    document.querySelectorAll<HTMLElement>('[data-own-fingerprint]').forEach((el) => {
      el.textContent = state.ownFingerprint || 'Not yet generated';
    });

    const recoveryNoticeEl = G('#dashBannerInfo');
    if (recoveryNoticeEl) {
      recoveryNoticeEl.innerHTML = state.lastRecoveryNotice
        ? `<div class="alert info" style="margin-bottom:18px">${ico('info')}<span>${esc(state.lastRecoveryNotice)}</span></div>`
        : '';
    }
  }

  /* ============== Screen Navigation & Auth Guards ============== */
  let currentIdx = 0;

  function resolveRequiredScreenForSession(): number {
    if (!state.authenticated) return 1;
    if (!state.totpEnrolled) return 3;
    if (!state.mfaVerified) return 4;
    if (state.issuedRecoveryCodes && state.issuedRecoveryCodes.length > 0) return 6;
    if (!state.hasKeys) return 7;
    return 8;
  }

  function goToScreenNumber(screenNum: number, bypassGuard = false): void {
    let targetNum = screenNum;
    if (!bypassGuard && !state.isDev) {
      const publicScreens = new Set([1, 2, 14]);
      if (!state.authenticated && !publicScreens.has(targetNum)) {
        targetNum = 2;
      } else if (state.authenticated) {
        if (!state.totpEnrolled && targetNum !== 3 && targetNum !== 14) {
          targetNum = 3;
        } else if (state.totpEnrolled && !state.mfaVerified && targetNum !== 4 && targetNum !== 5) {
          targetNum = 4;
        } else if (state.issuedRecoveryCodes && state.issuedRecoveryCodes.length > 0 && targetNum !== 6) {
          targetNum = 6;
        } else if (state.mfaVerified && !state.hasKeys && targetNum !== 7 && targetNum !== 6 && targetNum !== 14) {
          targetNum = 7;
        }
      }
    }
    const idx = SCREENS.findIndex((s) => s.num === targetNum);
    if (idx >= 0) showByIndex(idx, bypassGuard);
  }

  function showByIndex(idx: number, _fromSwitcher = false): void {
    currentIdx = (idx + SCREENS.length) % SCREENS.length;
    document.querySelectorAll<HTMLElement>('.screen').forEach((el, i) => {
      el.classList.toggle('active', i === currentIdx);
    });
    document.querySelectorAll<HTMLElement>('.sw-item').forEach((el, i) => {
      el.classList.toggle('on', i === currentIdx);
    });
    const num = SCREENS[currentIdx].num;
    // Remove Design notes from Login / Signup (and auth onboarding screens); show only under Security inspector
    footer.style.display = num === 14 ? 'block' : 'none';
    closeModal();
    window.scrollTo({ top: 0, behavior: 'auto' });
    syncAllBoundUi();
    void onEnterScreen(num);
    const activeSw = document.querySelector<HTMLElement>('.sw-item.on');
    activeSw?.scrollIntoView({ block: 'nearest' });
  }

  function setContactsTab(tab: ContactsTab): void {
    state.contactsTab = tab;
    document.querySelectorAll<HTMLButtonElement>('[data-contacts-tab]').forEach((btn) => {
      const on = btn.dataset.contactsTab === tab;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    const pContacts = G('#contactsPaneContacts');
    const pReqs = G('#contactsPaneRequests');
    const pAdd = G('#contactsPaneAdd');
    if (pContacts) pContacts.style.display = tab === 'contacts' ? 'block' : 'none';
    if (pReqs) pReqs.style.display = tab === 'requests' ? 'block' : 'none';
    if (pAdd) pAdd.style.display = tab === 'add' ? 'block' : 'none';
  }

  // Delegated handlers
  document.addEventListener('click', (e) => {
    const target = e.target as HTMLElement | null;
    if (!target) return;

    const themeBtn = target.closest<HTMLButtonElement>('[data-theme-toggle]');
    if (themeBtn) {
      e.preventDefault();
      applyTheme(state.theme === 'dark' ? 'light' : 'dark', true);
      return;
    }

    const authModeBtn = target.closest<HTMLButtonElement>('[data-auth-mode]');
    if (authModeBtn) {
      e.preventDefault();
      const m = authModeBtn.dataset.authMode;
      if (m === 'login' || m === 'signup') {
        setAuthMode(m);
      }
      return;
    }

    const contactsTabBtn = target.closest<HTMLButtonElement>('[data-contacts-tab]');
    if (contactsTabBtn) {
      e.preventDefault();
      const ct = contactsTabBtn.dataset.contactsTab;
      if (ct === 'contacts' || ct === 'requests' || ct === 'add') {
        setContactsTab(ct);
      }
      return;
    }

    const reactChoiceBtn = target.closest<HTMLButtonElement>('[data-react-emoji][data-react-msg]');
    if (reactChoiceBtn) {
      e.preventDefault();
      const msgId = reactChoiceBtn.dataset.reactMsg || '';
      const emoji = reactChoiceBtn.dataset.reactEmoji || '';
      if (msgId && emoji) {
        void handleToggleReaction(msgId, emoji);
      }
      return;
    }

    const openTrayBtn = target.closest<HTMLButtonElement>('[data-open-react-tray]');
    if (openTrayBtn) {
      e.preventDefault();
      const msgId = openTrayBtn.dataset.openReactTray || '';
      state.openReactionTrayMsgId = state.openReactionTrayMsgId === msgId ? null : msgId;
      void renderMailbox();
      return;
    }

    if (state.openReactionTrayMsgId && !target.closest('.react-cluster')) {
      state.openReactionTrayMsgId = null;
      void renderMailbox();
    }

    const acceptReqBtn = target.closest<HTMLButtonElement>('[data-accept-req]');
    if (acceptReqBtn) {
      e.preventDefault();
      const reqId = acceptReqBtn.dataset.acceptReq || '';
      if (reqId) void handleContactRequestAction(acceptReqBtn, reqId, 'accept');
      return;
    }

    const declineReqBtn = target.closest<HTMLButtonElement>('[data-decline-req]');
    if (declineReqBtn) {
      e.preventDefault();
      const reqId = declineReqBtn.dataset.declineReq || '';
      if (reqId) void handleContactRequestAction(declineReqBtn, reqId, 'decline');
      return;
    }

    const cancelReqBtn = target.closest<HTMLButtonElement>('[data-cancel-req]');
    if (cancelReqBtn) {
      e.preventDefault();
      const reqId = cancelReqBtn.dataset.cancelReq || '';
      if (reqId) void handleContactRequestAction(cancelReqBtn, reqId, 'cancel');
      return;
    }

    const removeContactBtn = target.closest<HTMLButtonElement>('[data-remove-contact]');
    if (removeContactBtn) {
      e.preventDefault();
      const cid = removeContactBtn.dataset.removeContact || '';
      if (cid) void handleRemoveContact(removeContactBtn, cid);
      return;
    }

    const filterPeerBtn = target.closest<HTMLButtonElement>('[data-filter-peer]');
    if (filterPeerBtn) {
      e.preventDefault();
      state.selectedChatPeerId = filterPeerBtn.dataset.filterPeer || '';
      void renderMailbox();
      return;
    }

    const archiveMsgBtn = target.closest<HTMLButtonElement>('[data-archive-msg]');
    if (archiveMsgBtn) {
      e.preventDefault();
      const mid = archiveMsgBtn.dataset.archiveMsg || '';
      const mode = archiveMsgBtn.dataset.archiveMode === 'unarchive' ? 'unarchive' : 'archive';
      if (mid) void handleArchiveMessage(archiveMsgBtn, mid, mode);
      return;
    }

    const deleteMsgBtn = target.closest<HTMLButtonElement>('[data-delete-msg]');
    if (deleteMsgBtn) {
      e.preventDefault();
      const mid = deleteMsgBtn.dataset.deleteMsg || '';
      if (mid) void handleDeleteMessage(deleteMsgBtn, mid);
      return;
    }

    const startEditMsgBtn = target.closest<HTMLButtonElement>('[data-edit-msg]');
    if (startEditMsgBtn) {
      e.preventDefault();
      const mid = startEditMsgBtn.dataset.editMsg || '';
      state.editingMessageId = state.editingMessageId === mid ? null : mid;
      void renderMailbox();
      return;
    }

    const cancelEditMsgBtn = target.closest<HTMLButtonElement>('[data-cancel-edit-msg]');
    if (cancelEditMsgBtn) {
      e.preventDefault();
      state.editingMessageId = null;
      void renderMailbox();
      return;
    }

    const saveEditMsgBtn = target.closest<HTMLButtonElement>('[data-save-edit-msg]');
    if (saveEditMsgBtn) {
      e.preventDefault();
      const mid = saveEditMsgBtn.dataset.saveEditMsg || '';
      if (mid) void handleSaveEditedMessage(saveEditMsgBtn, mid);
      return;
    }

    const archiveChatBtn = target.closest<HTMLButtonElement>('[data-archive-chat]');
    if (archiveChatBtn) {
      e.preventDefault();
      const pid = archiveChatBtn.dataset.archiveChat || '';
      const mode = archiveChatBtn.dataset.archiveChatMode === 'unarchive_chat' ? 'unarchive_chat' : 'archive_chat';
      if (pid) void handleArchiveChatThread(archiveChatBtn, pid, mode);
      return;
    }

    const deleteChatBtn = target.closest<HTMLButtonElement>('[data-delete-chat]');
    if (deleteChatBtn) {
      e.preventDefault();
      const pid = deleteChatBtn.dataset.deleteChat || '';
      if (pid) void handleDeleteChatThread(deleteChatBtn, pid);
      return;
    }

    const toggleEditUname = target.closest<HTMLButtonElement>('[data-toggle-edit-username]');
    if (toggleEditUname) {
      e.preventDefault();
      state.editingUsername = !state.editingUsername;
      renderContactsDom();
      return;
    }

    const saveUnameBtn = target.closest<HTMLButtonElement>('[data-save-username]');
    if (saveUnameBtn) {
      e.preventDefault();
      void handleSaveOwnUsername(saveUnameBtn);
      return;
    }

    const startCallBtn = target.closest<HTMLButtonElement>('[data-start-call]');
    if (startCallBtn) {
      e.preventDefault();
      const pid = startCallBtn.dataset.startCall || '';
      const kind: CallMediaKind = startCallBtn.dataset.callKind === 'video' ? 'video' : 'audio';
      if (pid) void callController.startOutgoingCall(pid, kind);
      return;
    }

    const zoomImg = target.closest<HTMLImageElement>('[data-zoom-src]');
    if (zoomImg && zoomImg.dataset.zoomSrc) {
      e.preventDefault();
      openModal(
        `<div id="modalTitle" style="position:absolute;left:-9999px">Encrypted attachment preview</div>
         <img src="${esc(zoomImg.dataset.zoomSrc)}" alt="${esc(zoomImg.alt || 'Attachment')}" style="max-width:100%;max-height:74vh;border-radius:12px;display:block;margin:0 auto">
         <div style="text-align:right;margin-top:14px"><button type="button" class="btn btn-ghost btn-sm" data-close-modal>Close</button></div>`
      );
      return;
    }

    const logoutBtn = target.closest<HTMLButtonElement>('[data-action="logout"]');
    if (logoutBtn) {
      e.preventDefault();
      void handleLogout(logoutBtn);
      return;
    }

    const msgContactBtn = target.closest<HTMLElement>('[data-message-userid]');
    if (msgContactBtn) {
      e.preventDefault();
      state.composeRecipientUserIdPrefill = msgContactBtn.dataset.messageUserid || '';
      goToScreenNumber(9);
      return;
    }

    const goEl = target.closest<HTMLElement>('[data-go]');
    if (goEl) {
      e.preventDefault();
      const n = parseInt(goEl.dataset.go || '1', 10);
      goToScreenNumber(n, state.isDev);
    }
  });

  /* ============== Email + Scrypt Auth -> Backend Session Cookie ============== */
  function setAuthMode(mode: AuthMode): void {
    state.authMode = mode;
    clearInlineError('#signinErr');
    const isSignup = mode === 'signup';
    document.querySelectorAll<HTMLButtonElement>('[data-auth-mode]').forEach((tab) => {
      const on = tab.dataset.authMode === mode;
      tab.classList.toggle('active', on);
      tab.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    const heading = G('#authHeading');
    if (heading) heading.textContent = isSignup ? 'Create your CY-CHATS account' : 'Sign in to CY-CHATS';
    const sub = G('#authSubcopy');
    if (sub) {
      sub.textContent = isSignup
        ? 'Register with your email address and a strong account password.'
        : 'Sign in with your email address and account password.';
    }
    const nameWrap = G('#authNameWrap');
    if (nameWrap) nameWrap.classList.toggle('is-hidden', !isSignup);
    const unameWrap = G('#authUsernameWrap');
    if (unameWrap) unameWrap.classList.toggle('is-hidden', !isSignup);
    const emailLabel = G('#authEmailLabel');
    if (emailLabel) emailLabel.textContent = isSignup ? 'Email address' : 'Email or @username';
    const emailInput = G<HTMLInputElement>('#authEmail');
    if (emailInput) {
      emailInput.placeholder = isSignup ? 'you@domain.com' : 'you@domain.com or @username';
    }
    const pwInput = G<HTMLInputElement>('#authPassword');
    if (pwInput) {
      pwInput.placeholder = isSignup ? 'Create a password (8+ characters)' : 'Your account password';
      pwInput.autocomplete = isSignup ? 'new-password' : 'current-password';
    }
    const submitBtn = G<HTMLButtonElement>('#btnSubmitEmailAuth');
    if (submitBtn) {
      submitBtn.innerHTML = `${ico('mail')}<span>${isSignup ? 'Create account' : 'Sign in'}</span>`;
    }
  }

  async function handleEmailAuthSubmit(ev: Event): Promise<void> {
    ev.preventDefault();
    clearInlineError('#signinErr');
    const emailInput = G<HTMLInputElement>('#authEmail');
    const pwInput = G<HTMLInputElement>('#authPassword');
    const nameInput = G<HTMLInputElement>('#authName');
    const unameInput = G<HTMLInputElement>('#authUsername');
    const submitBtn = G<HTMLButtonElement>('#btnSubmitEmailAuth');

    const rawIdentifier = (emailInput?.value || '').trim();
    const password = pwInput?.value || '';
    const displayName = (nameInput?.value || '').trim();
    const chosenUsername = (unameInput?.value || '').trim().replace(/^@+/, '').toLowerCase();

    if (state.authMode === 'signup') {
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawIdentifier.toLowerCase())) {
        renderInlineError('#signinErr', new Error('Enter a valid email address to create an account.'));
        emailInput?.focus();
        return;
      }
      if (chosenUsername && !/^[a-z0-9_.]{3,24}$/.test(chosenUsername)) {
        renderInlineError(
          '#signinErr',
          new Error('Username must be 3–24 characters using letters, numbers, underscores, or periods.')
        );
        unameInput?.focus();
        return;
      }
      if (password.length < 8) {
        renderInlineError('#signinErr', new Error('Choose an account password with at least 8 characters.'));
        pwInput?.focus();
        return;
      }
    } else if (!rawIdentifier) {
      renderInlineError('#signinErr', new Error('Enter your email address or @username.'));
      emailInput?.focus();
      return;
    }

    if (!password) {
      renderInlineError('#signinErr', new Error('Enter your account password.'));
      pwInput?.focus();
      return;
    }

    const endpoint = state.authMode === 'signup' ? '/auth/signup' : '/auth/login';
    const busyText = state.authMode === 'signup' ? 'Creating account…' : 'Signing in…';

    await withButtonBusy(submitBtn, busyText, async () => {
      try {
        const authRes = await apiRequest(endpoint, {
          method: 'POST',
          body:
            state.authMode === 'signup'
              ? {
                  email: rawIdentifier.toLowerCase(),
                  username: chosenUsername || undefined,
                  password,
                  display_name: displayName || undefined,
                  provider: 'password',
                }
              : {
                  identifier: rawIdentifier,
                  email: rawIdentifier,
                  password,
                  provider: 'password',
                },
        });

        if (pwInput) pwInput.value = '';
        state.authenticated = true;
        state.userId = authRes.user_id || '';
        state.username = authRes.username || '';
        state.email = authRes.email;
        state.displayName = authRes.display_name || authRes.username || authRes.email.split('@')[0];
        state.totpEnrolled = Boolean(authRes.totp_enrolled);
        state.mfaVerified = Boolean(authRes.mfa_verified);
        state.hasKeys = Boolean(authRes.has_keys);
        setDeviceKeyState('locked', null);

        if (!state.totpEnrolled) {
          goToScreenNumber(3, true);
        } else {
          goToScreenNumber(4, true);
        }
      } catch (err) {
        renderInlineError('#signinErr', err);
      }
    });
  }

  async function loadTotpEnrollment(): Promise<void> {
    const qrBox = G('#enrollQrBox');
    const keyEl = G('#enrollSetupKey');
    clearInlineError('#enrollErr');
    if (!state.authenticated) {
      if (qrBox) {
        qrBox.innerHTML = `<div class="tiny muted" style="text-align:center;padding:24px">Sign in first to generate your personal authenticator QR code.</div>`;
      }
      if (keyEl) keyEl.textContent = 'Sign in required';
      return;
    }

    try {
      const data = await apiRequest<{ otpauth_url: string; secret: string; issuer: string }>('/auth/enroll', {
        method: 'POST',
        body: {},
      });
      if (qrBox) {
        qrBox.innerHTML = renderQrSvg(data.otpauth_url);
      }
      if (keyEl) {
        const grouped = (data.secret.match(/.{1,4}/g) || [data.secret]).join(' ');
        keyEl.textContent = grouped;
      }
    } catch (err) {
      renderInlineError('#enrollErr', err);
      if (qrBox) {
        qrBox.innerHTML = `<div class="tiny muted" style="text-align:center;padding:24px">Unable to load enrollment QR.</div>`;
      }
    }
  }

  async function handleConfirmEnrollment(): Promise<void> {
    const btn = G<HTMLButtonElement>('#btnConfirmEnroll');
    const codeInput = G<HTMLInputElement>('#enrollCode');
    const code = (codeInput?.value || '').replace(/\s+/g, '');
    clearInlineError('#enrollErr');

    if (!/^\d{6}$/.test(code)) {
      renderInlineError('#enrollErr', new Error('Enter the 6-digit numeric code from your authenticator app.'));
      codeInput?.focus();
      return;
    }

    await withButtonBusy(btn, 'Verifying code…', async () => {
      try {
        const res = await apiRequest<{ ok: boolean; recovery_codes: string[] }>('/auth/enroll/confirm', {
          method: 'POST',
          body: { code },
        });
        state.totpEnrolled = true;
        state.mfaVerified = true;
        state.issuedRecoveryCodes = Array.isArray(res.recovery_codes) ? res.recovery_codes : [];
        // Hydrate user_id if not yet fetched
        if (!state.userId) {
          const me = await apiRequest<any>('/auth/me').catch(() => null);
          if (me?.user_id) state.userId = me.user_id;
        }
        if (codeInput) codeInput.value = '';
        showSuccessToast('Authenticator connected.');
        goToScreenNumber(6, true);
      } catch (err) {
        renderInlineError('#enrollErr', err);
      }
    });
  }

  async function hydrateAuthenticatedKeyMetadata(payload: any): Promise<void> {
    if (payload.user_id) state.userId = payload.user_id;
    if (payload.username) state.username = payload.username;
    state.hasKeys = Boolean(payload.has_keys || payload.public_jwk);
    state.publicJwk = payload.public_jwk || null;
    const bundleOwnerKey = state.userId || state.email;
    if (payload.wrapped_private_key) {
      state.wrappedPrivateKey = payload.wrapped_private_key;
      if (bundleOwnerKey) cacheWrappedBundleLocally(bundleOwnerKey, payload.wrapped_private_key);
    } else if (bundleOwnerKey) {
      state.wrappedPrivateKey = loadCachedWrappedBundle(bundleOwnerKey);
    }
    state.ownFingerprint = state.publicJwk ? await computeFingerprint(state.publicJwk) : null;
  }

  async function handleVerifyTotpMfa(): Promise<void> {
    const btn = G<HTMLButtonElement>('#btnVerifyMfa');
    const input = G<HTMLInputElement>('#mfaCode');
    const code = (input?.value || '').replace(/\s+/g, '');
    clearInlineError('#mfaErr');

    if (!/^\d{6}$/.test(code)) {
      renderInlineError('#mfaErr', new Error('Enter the current 6-digit code from your authenticator app.'));
      input?.focus();
      return;
    }

    await withButtonBusy(btn, 'Verifying…', async () => {
      try {
        const res = await apiRequest('/auth/verify', {
          method: 'POST',
          body: { code },
        });
        state.mfaVerified = true;
        state.lastRecoveryNotice = null;
        if (!state.userId) {
          const me = await apiRequest<any>('/auth/me').catch(() => null);
          if (me?.user_id) state.userId = me.user_id;
        }
        await hydrateAuthenticatedKeyMetadata(res);
        setDeviceKeyState('locked', null);
        if (input) input.value = '';

        if (!state.hasKeys) {
          goToScreenNumber(7, true);
        } else {
          goToScreenNumber(8, true);
        }
      } catch (err) {
        renderInlineError('#mfaErr', err);
      }
    });
  }

  async function handleVerifyRecoveryCode(): Promise<void> {
    const btn = G<HTMLButtonElement>('#btnVerifyRecovery');
    const input = G<HTMLInputElement>('#recInput');
    const raw = (input?.value || '').trim();
    clearInlineError('#recErr');

    if (raw.replace(/[^A-Za-z0-9]/g, '').length < 6) {
      renderInlineError('#recErr', new Error('Enter one of your saved backup recovery codes.'));
      input?.focus();
      return;
    }

    await withButtonBusy(btn, 'Verifying recovery code…', async () => {
      try {
        const res = await apiRequest('/auth/verify', {
          method: 'POST',
          body: { recovery_code: raw },
        });
        state.mfaVerified = true;
        const rem = typeof res.remaining_recovery_codes === 'number' ? res.remaining_recovery_codes : null;
        state.lastRecoveryNotice =
          rem !== null
            ? `Recovery code accepted and permanently deactivated — it cannot be used again. You have ${rem} unused backup code${rem === 1 ? '' : 's'} remaining.`
            : 'Recovery code accepted and permanently deactivated — it cannot be used again.';

        if (!state.userId) {
          const me = await apiRequest<any>('/auth/me').catch(() => null);
          if (me?.user_id) state.userId = me.user_id;
        }
        await hydrateAuthenticatedKeyMetadata(res);
        setDeviceKeyState('locked', null);
        if (input) input.value = '';

        if (!state.hasKeys) {
          goToScreenNumber(7, true);
        } else {
          goToScreenNumber(8, true);
        }
      } catch (err) {
        renderInlineError('#recErr', err);
      }
    });
  }

  async function handleLogout(btn?: HTMLButtonElement): Promise<void> {
    await withButtonBusy(btn || null, 'Signing out…', async () => {
      const prevOwnerKey = state.userId || state.email;
      await apiRequest('/auth/logout', { method: 'POST', body: {} }).catch(() => {});
      clearCachedWrappedBundleLocally(prevOwnerKey);
      stopMessagePolling();
      callController.reset();
      for (const item of decryptedMediaUrlCache.values()) {
        URL.revokeObjectURL(item.url);
      }
      decryptedMediaUrlCache.clear();
      pendingMediaFile = null;
      emojiPickerOpen = false;
      knownOutgoingByUserId.clear();
      hasHydratedContactsOnce = false;
      knownInboxMessageIds.clear();
      hasHydratedInboxOnce = false;
      decryptedEditDrafts.clear();
      state.authenticated = false;
      state.userId = '';
      state.username = '';
      state.email = '';
      state.displayName = '';
      state.totpEnrolled = false;
      state.mfaVerified = false;
      state.hasKeys = false;
      state.publicJwk = null;
      state.wrappedPrivateKey = null;
      state.ownFingerprint = null;
      state.issuedRecoveryCodes = null;
      state.lastRecoveryNotice = null;
      state.folder = 'inbox';
      state.selectedChatPeerId = '';
      state.editingMessageId = null;
      state.editingUsername = false;
      state.inbox = [];
      state.sent = [];
      state.archived = [];
      state.contacts = [];
      state.incomingRequests = [];
      state.outgoingRequests = [];
      state.activeRecipient = null;
      setDeviceKeyState('locked', null);
      showSuccessToast('Signed out and wiped cached key material.');
      goToScreenNumber(1, true);
    });
  }

  /* ============== Passphrase Rules & Real Key Creation ============== */
  function evaluatePassphraseRules(v: string) {
    return {
      len: v.length >= 12,
      case: /[a-z]/.test(v) && /[A-Z]/.test(v),
      num: /\d/.test(v),
      sym: /[^A-Za-z0-9]/.test(v),
    };
  }

  function isStrongPassphrase(v: string): boolean {
    const r = evaluatePassphraseRules(v);
    return r.len && r.case && r.num && r.sym;
  }

  function wireScreen7Passphrase(): void {
    const pw = G<HTMLInputElement>('#ppNew');
    const cf = G<HTMLInputElement>('#ppConfirm');
    const bar = G<HTMLElement>('#ppBar');
    const lbl = G<HTMLElement>('#ppStrength');
    const btn = G<HTMLButtonElement>('#createKeys');
    const match = G<HTMLElement>('#ppMatch');
    if (!pw || !cf || !bar || !lbl || !btn || !match) return;

    const evalPw = () => {
      const v = pw.value;
      const r = evaluatePassphraseRules(v);
      let passed = 0;
      document.querySelectorAll<HTMLElement>('#ppRules li').forEach((li) => {
        const ruleName = li.dataset.rule as keyof typeof r;
        const ok = Boolean(r[ruleName]);
        li.classList.toggle('ok', ok);
        if (ok) passed++;
      });
      const score = passed + (v.length >= 16 ? 1 : 0) + (v.length >= 20 ? 1 : 0);
      const pct = Math.min(100, (score / 6) * 100);
      const colors = [
        'var(--meter-weak)',
        'var(--meter-weak)',
        'var(--meter-fair)',
        'var(--meter-fair)',
        'var(--meter-good)',
        'var(--success)',
      ];
      bar.style.width = `${pct}%`;
      bar.style.background = colors[Math.min(score, 5)];
      const words = ['too short', 'weak', 'fair', 'okay', 'strong', 'very strong'];
      lbl.textContent = `Strength — ${v ? words[Math.min(score, 5)] : 'start typing'}`;

      const allRules = r.len && r.case && r.num && r.sym;
      const matched = cf.value.length > 0 && cf.value === pw.value;
      if (cf.value.length) {
        match.textContent = matched ? 'Passphrases match.' : "Passphrases don't match yet.";
        match.style.color = matched ? 'var(--success)' : 'var(--danger-text)';
      } else {
        match.textContent = '';
      }
      btn.disabled = !(allRules && matched);
    };

    pw.oninput = evalPw;
    cf.oninput = evalPw;
    evalPw();

    btn.onclick = async (e) => {
      e.preventDefault();
      if (btn.disabled) return;
      clearInlineError('#ppErr');
      const passphrase = pw.value;

      await withButtonBusy(btn, 'Generating RSA-OAEP-2048 keys…', async () => {
        try {
          const generated = await generateAndWrapIdentityKeys(passphrase);
          await apiRequest('/auth/keys', {
            method: 'POST',
            body: {
              public_jwk: generated.publicJwk,
              wrapped_private_key: generated.wrappedPrivateKey,
            },
          });

          pw.value = '';
          cf.value = '';
          state.hasKeys = true;
          state.publicJwk = generated.publicJwk;
          state.wrappedPrivateKey = generated.wrappedPrivateKey;
          state.ownFingerprint = generated.fingerprint;
          const ownerKey = state.userId || state.email;
          if (ownerKey) cacheWrappedBundleLocally(ownerKey, generated.wrappedPrivateKey);
          setDeviceKeyState('unlocked', generated.privateKey);

          showSuccessToast('Encryption keys generated and unlocked on this device.');
          goToScreenNumber(8, true);
        } catch (err) {
          renderInlineError('#ppErr', err);
        }
      });
    };
  }

  /* ============== Real Unlock & Live Email-Free Messaging ============== */
  async function handleUnlockPrivateKey(): Promise<void> {
    const btn = G<HTMLButtonElement>('#unlockBtn');
    const ppInput = G<HTMLInputElement>('#unlockPp');
    clearInlineError('#unlockErr');

    const passphrase = ppInput?.value || '';
    if (!passphrase) {
      renderInlineError('#unlockErr', new Error('Enter your encryption passphrase to unlock your key.'));
      ppInput?.focus();
      return;
    }

    const ownerKey = state.userId || state.email;
    const bundle = state.wrappedPrivateKey || (ownerKey ? loadCachedWrappedBundle(ownerKey) : null);
    if (!bundle) {
      renderInlineError(
        '#unlockErr',
        new Error('No encrypted private key bundle found for this account. Complete key setup first.')
      );
      return;
    }

    await withButtonBusy(btn, 'Unlocking…', async () => {
      try {
        const unwrappedKey = await unwrapPrivateKey(bundle, passphrase);
        if (ppInput) ppInput.value = '';
        clearInlineError('#unlockErr');
        setDeviceKeyState('unlocked', unwrappedKey);
        await renderMailbox();
        showSuccessToast('Key unlocked on this device.');
      } catch {
        setDeviceKeyState('locked', null);
        renderInlineError(
          '#unlockErr',
          new Error('Incorrect passphrase — AES-GCM authentication failed. Your key remains locked.')
        );
      }
    });
  }

  function renderReactionsBarHtml(
    messageId: string,
    reactions: MessageReactionSummary[] = []
  ): string {
    const pills = reactions
      .map((r) => {
        const popKey = `${messageId}:${r.emoji}`;
        const popped = state.lastPoppedReactionKey === popKey ? ' just-popped' : '';
        const mine = r.reacted_by_me ? ' mine' : '';
        const who = Array.isArray(r.users) && r.users.length > 0 ? `Reacted: ${r.users.join(', ')}` : 'Encrypted reaction';
        return `<button type="button" class="react-pill${mine}${popped}" data-react-msg="${esc(messageId)}" data-react-emoji="${esc(r.emoji)}" aria-pressed="${r.reacted_by_me ? 'true' : 'false'}" title="${esc(who)}"><span>${esc(r.emoji)}</span><span>${r.count}</span></button>`;
      })
      .join('');

    const isOpen = state.openReactionTrayMsgId === messageId;
    const tray = isOpen
      ? `<div class="react-tray" role="group" aria-label="Choose encrypted reaction">${REACTION_EMOJIS.map(
          (em) =>
            `<button type="button" class="react-choice" data-react-msg="${esc(messageId)}" data-react-emoji="${esc(em)}" aria-label="React with ${esc(em)}">${em}</button>`
        ).join('')}</div>`
      : '';

    return `<div class="react-cluster">
      ${pills}
      <button type="button" class="react-trigger" data-open-react-tray="${esc(messageId)}" aria-expanded="${isOpen ? 'true' : 'false'}" aria-label="Add encrypted reaction" title="Add encrypted reaction">${ico('smile')}<span>+</span></button>
      ${tray}
    </div>`;
  }

  function renderHoverQuickReactBarHtml(messageId: string): string {
    return `<div class="msg-hover-bar" role="group" aria-label="Quick encrypted reactions">${REACTION_EMOJIS.map(
      (em) =>
        `<button type="button" class="react-choice" data-react-msg="${esc(messageId)}" data-react-emoji="${esc(em)}" aria-label="React ${esc(em)}" style="width:28px;height:28px;font-size:15px">${em}</button>`
    ).join('')}</div>`;
  }

  // Long-press touch gesture support for mobile encrypted reactions (Part A)
  let longPressTimer: number | undefined;
  document.addEventListener(
    'touchstart',
    (ev) => {
      const msgCard = (ev.target as HTMLElement | null)?.closest<HTMLElement>('article.msg');
      if (!msgCard) return;
      window.clearTimeout(longPressTimer);
      longPressTimer = window.setTimeout(() => {
        document.querySelectorAll('article.msg.touch-react-open').forEach((el) => el.classList.remove('touch-react-open'));
        msgCard.classList.add('touch-react-open');
      }, 420);
    },
    { passive: true }
  );
  document.addEventListener(
    'touchend',
    () => {
      window.clearTimeout(longPressTimer);
    },
    { passive: true }
  );

  // Part A: Encrypted reactions — sends a tiny E2EE envelope {type:"reaction", emoji, target_id} via POST /api/messages
  async function handleToggleReaction(messageId: string, emoji: string): Promise<void> {
    state.openReactionTrayMsgId = null;
    document.querySelectorAll('article.msg.touch-react-open').forEach((el) => el.classList.remove('touch-react-open'));

    if (state.keyState !== 'unlocked' || !state.privateKeyInMemory || !state.publicJwk) {
      renderInlineError('#dashBannerInfo', new Error('Unlock your private key above to send end-to-end encrypted reactions.'));
      return;
    }

    const allMsgs = [...state.inbox, ...state.sent, ...state.archived];
    const targetMsg = allMsgs.find((m) => m.id === messageId);
    if (!targetMsg) return;

    const peerId = targetMsg.sender_id === state.userId ? targetMsg.recipient_id : targetMsg.sender_id;

    try {
      const keyData = await apiRequest<{
        user_id: string;
        has_key: boolean;
        public_jwk: CanonicalRsaPublicJwk | null;
      }>(`/auth/keys?user_id=${encodeURIComponent(peerId)}`);
      if (!keyData.has_key || !keyData.public_jwk) {
        throw new Error('Contact public key unavailable for encrypted reaction.');
      }

      const reactionPlaintext = JSON.stringify({
        type: 'reaction',
        emoji,
        target_id: messageId,
      });
      const envelope = await encryptMessageEnvelope(
        reactionPlaintext,
        peerId,
        keyData.public_jwk,
        state.publicJwk
      );
      await apiRequest('/messages', {
        method: 'POST',
        body: envelope,
      });

      state.lastPoppedReactionKey = `${messageId}:${emoji}`;
      await fetchMessages(true);
      window.setTimeout(() => {
        state.lastPoppedReactionKey = null;
      }, 450);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to send encrypted reaction.';
      renderInlineError('#dashBannerInfo', new Error(msg));
    }
  }

  async function resolveDecryptedMediaObjectUrl(
    meta: EncryptedAttachmentMeta
  ): Promise<{ url: string; mime: string; name: string } | null> {
    const cached = decryptedMediaUrlCache.get(meta.blob_id);
    if (cached) return cached;
    try {
      const blobRes = await apiRequest<{ blob_id: string; ciphertext_b64: string }>(
        `/media?id=${encodeURIComponent(meta.blob_id)}`
      );
      const decryptedBlob = await decryptBinaryMediaBlob(
        blobRes.ciphertext_b64,
        meta.file_key,
        meta.file_iv,
        meta.mime
      );
      const url = URL.createObjectURL(decryptedBlob);
      const entry = { url, mime: decryptedBlob.type, name: meta.name || 'attachment' };
      decryptedMediaUrlCache.set(meta.blob_id, entry);
      return entry;
    } catch {
      return null;
    }
  }

  async function handleArchiveMessage(
    btn: HTMLButtonElement,
    messageId: string,
    mode: 'archive' | 'unarchive'
  ): Promise<void> {
    await withButtonBusy(btn, mode === 'archive' ? 'Archiving…' : 'Restoring…', async () => {
      try {
        await apiRequest('/messages', {
          method: 'PUT',
          body: { action: mode, message_id: messageId },
        });
        state.editingMessageId = null;
        await fetchMessages(true);
        showSuccessToast(mode === 'archive' ? 'Message archived.' : 'Message restored from archive.');
      } catch (err) {
        renderInlineError('#dashBannerInfo', err);
      }
    });
  }

  async function handleDeleteMessage(btn: HTMLButtonElement, messageId: string): Promise<void> {
    await withButtonBusy(btn, 'Deleting…', async () => {
      try {
        await apiRequest('/messages', {
          method: 'DELETE',
          body: { message_id: messageId },
        });
        state.editingMessageId = null;
        decryptedEditDrafts.delete(messageId);
        await fetchMessages(true);
        showSuccessToast('Message deleted.');
      } catch (err) {
        renderInlineError('#dashBannerInfo', err);
      }
    });
  }

  async function handleArchiveChatThread(
    btn: HTMLButtonElement,
    peerUserId: string,
    mode: 'archive_chat' | 'unarchive_chat'
  ): Promise<void> {
    await withButtonBusy(btn, mode === 'archive_chat' ? 'Archiving chat…' : 'Restoring chat…', async () => {
      try {
        await apiRequest('/messages', {
          method: 'PUT',
          body: { action: mode, peer_user_id: peerUserId },
        });
        state.selectedChatPeerId = '';
        await fetchMessages(true);
        showSuccessToast(mode === 'archive_chat' ? 'Chat archived.' : 'Chat restored from archive.');
      } catch (err) {
        renderInlineError('#dashBannerInfo', err);
      }
    });
  }

  async function handleDeleteChatThread(btn: HTMLButtonElement, peerUserId: string): Promise<void> {
    await withButtonBusy(btn, 'Deleting chat…', async () => {
      try {
        await apiRequest('/messages', {
          method: 'DELETE',
          body: { scope: 'chat', peer_user_id: peerUserId },
        });
        state.selectedChatPeerId = '';
        await fetchMessages(true);
        showSuccessToast('Chat deleted.');
      } catch (err) {
        renderInlineError('#dashBannerInfo', err);
      }
    });
  }

  async function handleSaveEditedMessage(btn: HTMLButtonElement, messageId: string): Promise<void> {
    if (state.keyState !== 'unlocked' || !state.privateKeyInMemory || !state.publicJwk) {
      renderInlineError('#dashBannerInfo', new Error('Unlock your private key before editing a message.'));
      return;
    }

    const ta = G<HTMLTextAreaElement>(`#editMsgInput-${messageId}`);
    const newText = (ta?.value || '').trim();
    if (!newText) {
      renderInlineError('#dashBannerInfo', new Error('Edited message cannot be empty.'));
      ta?.focus();
      return;
    }
    if (utf8ByteLength(newText) > 2000) {
      renderInlineError('#dashBannerInfo', new Error('Edited message exceeds the 2,000-byte limit.'));
      return;
    }

    const allMsgs = [...state.sent, ...state.archived, ...state.inbox];
    const targetMsg = allMsgs.find((m) => m.id === messageId);
    if (!targetMsg) return;

    await withButtonBusy(btn, 'Re-encrypting…', async () => {
      try {
        const keyRes = await apiRequest<{
          user_id: string;
          has_key: boolean;
          public_jwk: CanonicalRsaPublicJwk | null;
        }>(`/auth/keys?user_id=${encodeURIComponent(targetMsg.recipient_id)}`);
        if (!keyRes.has_key || !keyRes.public_jwk) {
          throw new Error('Recipient encryption key is unavailable.');
        }

        const envelope = await encryptMessageEnvelope(
          newText,
          targetMsg.recipient_id,
          keyRes.public_jwk,
          state.publicJwk!
        );
        const updatedRow = await apiRequest<StoredMessageRecord>('/messages', {
          method: 'PUT',
          body: {
            action: 'edit',
            message_id: messageId,
            iv: envelope.iv,
            wrapped_key: envelope.wrapped_key,
            sender_wrapped_key: envelope.sender_wrapped_key,
            ciphertext: envelope.ciphertext,
            tag: envelope.tag,
            recipient_fingerprint: envelope.recipient_fingerprint,
            char_length: envelope.char_length,
          },
        });

        state.editingMessageId = null;
        decryptedEditDrafts.set(messageId, newText);
        const replaceUpdated = (arr: StoredMessageRecord[]) =>
          arr.map((item) => (item.id === messageId ? { ...item, ...updatedRow } : item));
        state.sent = replaceUpdated(state.sent);
        state.archived = replaceUpdated(state.archived);
        await renderMailbox();
        showSuccessToast('Message edited and re-encrypted.');
        void fetchMessages(true);
      } catch (err) {
        renderInlineError('#dashBannerInfo', err);
      }
    });
  }

  function renderChatThreadFilterBar(folderList: StoredMessageRecord[]): void {
    const bar = G('#chatThreadBar');
    if (!bar) return;
    if (!state.authenticated || folderList.length === 0) {
      bar.innerHTML = '';
      return;
    }

    const peers = new Map<string, { id: string; handle: string; name: string }>();
    for (const m of folderList) {
      const isOwnSent = m.sender_id === state.userId;
      const pid = isOwnSent ? m.recipient_id : m.sender_id;
      const uname = (isOwnSent ? m.recipient_username : m.sender_username) || '';
      const pname = (isOwnSent ? m.recipient_name : m.sender_name) || 'Contact';
      if (pid && !peers.has(pid)) {
        peers.set(pid, { id: pid, handle: uname ? `@${uname}` : pname, name: pname });
      }
    }

    if (state.selectedChatPeerId && !peers.has(state.selectedChatPeerId)) {
      state.selectedChatPeerId = '';
    }

    const pills = [
      `<button type="button" class="chat-pill${state.selectedChatPeerId === '' ? ' active' : ''}" data-filter-peer="">All chats</button>`,
      ...Array.from(peers.values()).map(
        (p) =>
          `<button type="button" class="chat-pill${state.selectedChatPeerId === p.id ? ' active' : ''}" data-filter-peer="${esc(p.id)}">${esc(p.handle)}</button>`
      ),
    ].join('');

    const isArchivedView = state.folder === 'archived';
    const threadActions = state.selectedChatPeerId
      ? `<div class="msg-actions">
          <button type="button" class="msg-act-btn" data-start-call="${esc(state.selectedChatPeerId)}" data-call-kind="audio" title="Encrypted voice call">${ico('phone')}<span>Voice</span></button>
          <button type="button" class="msg-act-btn" data-start-call="${esc(state.selectedChatPeerId)}" data-call-kind="video" title="Encrypted video call">${ico('video')}<span>Video</span></button>
          <button type="button" class="msg-act-btn" data-archive-chat="${esc(state.selectedChatPeerId)}" data-archive-chat-mode="${isArchivedView ? 'unarchive_chat' : 'archive_chat'}">${ico('archive')}<span>${isArchivedView ? 'Unarchive chat' : 'Archive chat'}</span></button>
          <button type="button" class="msg-act-btn danger" data-delete-chat="${esc(state.selectedChatPeerId)}">${ico('trash')}<span>Delete chat</span></button>
        </div>`
      : '';

    bar.innerHTML = `<div class="chat-filter-bar"><div class="chat-pills">${pills}</div>${threadActions}</div>`;
  }

  async function renderMailbox(): Promise<void> {
    const box = G('#mailbox');
    if (!box) return;

    if (!state.authenticated) {
      const bar = G('#chatThreadBar');
      if (bar) bar.innerHTML = '';
      box.innerHTML = renderEmptyMailboxHtml('Sign in with your email to view your end-to-end encrypted mailbox.');
      return;
    }

    if (state.messagesLoading && state.inbox.length === 0 && state.sent.length === 0 && state.archived.length === 0) {
      box.innerHTML = [0, 1]
        .map(
          () =>
            `<div class="card" style="padding:18px 20px;margin-bottom:14px;display:flex;gap:12px"><div class="skel" style="width:38px;height:38px;border-radius:10px;flex:none"></div><div style="flex:1"><div class="skel" style="height:12px;width:40%;margin-bottom:8px"></div><div class="skel" style="height:10px;width:90%;margin-bottom:6px"></div><div class="skel" style="height:10px;width:65%"></div></div></div>`
        )
        .join('');
      return;
    }

    const baseList =
      state.folder === 'inbox'
        ? state.inbox
        : state.folder === 'sent'
          ? state.sent
          : state.archived;

    renderChatThreadFilterBar(baseList);

    const list = state.selectedChatPeerId
      ? baseList.filter(
          (m) => m.sender_id === state.selectedChatPeerId || m.recipient_id === state.selectedChatPeerId
        )
      : baseList;

    if (list.length === 0) {
      const emptyMsg =
        state.folder === 'archived'
          ? 'No archived messages yet.'
          : 'No messages in this folder yet.';
      box.innerHTML = renderEmptyMailboxHtml(emptyMsg);
      return;
    }

    const isUnlocked = state.keyState === 'unlocked' && state.privateKeyInMemory !== null;

    // Pre-pass when unlocked: decrypt all envelopes across inbox + sent + archived to fold E2EE {type:"reaction"} chips
    const decryptedCache = new Map<string, string>();
    const encryptedReactionsByTarget = new Map<string, MessageReactionSummary[]>();

    if (isUnlocked && state.privateKeyInMemory) {
      const uniqueAll = new Map<string, StoredMessageRecord>();
      for (const item of [...state.inbox, ...state.sent, ...state.archived]) {
        uniqueAll.set(item.id, item);
      }
      const chronological = Array.from(uniqueAll.values()).sort((a, b) =>
        a.created_at.localeCompare(b.created_at)
      );

      // target_id -> emoji -> sender_id -> { name, count }
      const ledger = new Map<string, Map<string, Map<string, { name: string; count: number }>>>();

      await Promise.all(
        chronological.map(async (item) => {
          try {
            const plain = await decryptMessageEnvelope(
              item,
              state.privateKeyInMemory!,
              item.sender_id === state.userId
            );
            decryptedCache.set(item.id, plain);
          } catch {
            // Leave absent from decryptedCache -> renders undecryptable placeholder
          }
        })
      );

      for (const item of chronological) {
        const plain = decryptedCache.get(item.id);
        if (!plain || !plain.startsWith('{')) continue;
        try {
          const parsed = JSON.parse(plain);
          if (
            parsed &&
            parsed.type === 'reaction' &&
            typeof parsed.target_id === 'string' &&
            typeof parsed.emoji === 'string'
          ) {
            let emojiMap = ledger.get(parsed.target_id);
            if (!emojiMap) {
              emojiMap = new Map();
              ledger.set(parsed.target_id, emojiMap);
            }
            let senderMap = emojiMap.get(parsed.emoji);
            if (!senderMap) {
              senderMap = new Map();
              emojiMap.set(parsed.emoji, senderMap);
            }
            const cur = senderMap.get(item.sender_id) || {
              name: item.sender_username ? `@${item.sender_username}` : item.sender_name || 'Contact',
              count: 0,
            };
            cur.count += 1;
            senderMap.set(item.sender_id, cur);
          }
        } catch {
          // Regular plain text starting with '{'
        }
      }

      for (const [targetId, emojiMap] of ledger.entries()) {
        const summaries: MessageReactionSummary[] = [];
        for (const [emoji, senderMap] of emojiMap.entries()) {
          const activeSenders: string[] = [];
          let byMe = false;
          for (const [sid, info] of senderMap.entries()) {
            // Odd toggle count = active reaction chip
            if (info.count % 2 === 1) {
              activeSenders.push(info.name);
              if (sid === state.userId) byMe = true;
            }
          }
          if (activeSenders.length > 0) {
            summaries.push({
              emoji,
              count: activeSenders.length,
              reacted_by_me: byMe,
              users: activeSenders,
            });
          }
        }
        if (summaries.length > 0) {
          encryptedReactionsByTarget.set(targetId, summaries);
        }
      }
    }

    const cards = await Promise.all(
      list.map(async (m) => {
        const isSentByMe = m.sender_id === state.userId;
        const peerId = isSentByMe ? m.recipient_id : m.sender_id;
        const peerName = (isSentByMe ? m.recipient_name : m.sender_name) || 'Contact';
        const peerUsername = (isSentByMe ? m.recipient_username : m.sender_username) || '';
        const peerLabel = peerUsername ? `${esc(peerName)} <span class="mono tiny muted">@${esc(peerUsername)}</span>` : esc(peerName);
        const initials = initialsFromIdentity(peerName, null);
        const timeStr = formatShortTimestamp(m.created_at);
        const editedBadge = m.edited_at ? ' · <span class="tag" style="padding:1px 6px;font-size:10.5px">Edited</span>' : '';
        const titleLine = isSentByMe ? `To · ${peerLabel}` : peerLabel;

        const isMsgArchived = state.folder === 'archived' || Boolean(m.archived);
        const archiveBtnHtml = `<button type="button" class="msg-act-btn" data-archive-msg="${esc(m.id)}" data-archive-mode="${isMsgArchived ? 'unarchive' : 'archive'}" title="${isMsgArchived ? 'Unarchive message' : 'Archive message'}">${ico('archive')}<span>${isMsgArchived ? 'Unarchive' : 'Archive'}</span></button>`;
        const deleteBtnHtml = `<button type="button" class="msg-act-btn danger" data-delete-msg="${esc(m.id)}" title="Delete message">${ico('trash')}<span>Delete</span></button>`;

        if (!isUnlocked || !state.privateKeyInMemory) {
          return `<article class="msg undecryptable">
            <div class="msg-top">
              <div class="msg-meta"><div class="avatar">${esc(initials)}</div><div><div style="font-weight:600;font-size:14.5px">${titleLine}</div><div class="tiny muted">${esc(timeStr)}${editedBadge}</div></div></div>
              <span class="lock-tag locked">${ico('lock')}Key locked</span>
            </div>
            <p class="muted" style="margin:6px 0 12px;font-size:14px;font-style:italic">Ciphertext stored — unlock your private key above to decrypt this message on this device.</p>
            <div class="msg-footer">
              <div></div>
              <div class="msg-actions">
                ${archiveBtnHtml}
                ${deleteBtnHtml}
                <button class="link-btn" data-message-userid="${esc(peerId)}">Reply ${ico('reply')}</button>
              </div>
            </div>
          </article>`;
        }

        if (!decryptedCache.has(m.id)) {
          return `<article class="msg undecryptable">
            <div class="msg-top">
              <div class="msg-meta"><div class="avatar">${esc(initials)}</div><div><div style="font-weight:600;font-size:14.5px">${titleLine}</div><div class="tiny muted">${esc(timeStr)}${editedBadge}</div></div></div>
              <span class="lock-tag locked">${ico('warn')}Previous key</span>
            </div>
            <p class="muted" style="margin:6px 0 12px;font-size:14px;font-style:italic">Encrypted to a key this device no longer holds</p>
            <div class="msg-footer">
              <div></div>
              <div class="msg-actions">
                ${archiveBtnHtml}
                ${deleteBtnHtml}
                <button class="link-btn" data-message-userid="${esc(peerId)}">Reply ${ico('reply')}</button>
              </div>
            </div>
          </article>`;
        }

        const rawPlaintext = decryptedCache.get(m.id)!;
        let displayBodyText = rawPlaintext;
        let mediaMeta: EncryptedAttachmentMeta | null = null;
        let callEventMeta: { duration: number; outcome: string; kind?: string } | null = null;

        if (rawPlaintext.startsWith('{')) {
          try {
            const parsed = JSON.parse(rawPlaintext);
            if (parsed && parsed.type === 'reaction' && parsed.target_id) {
              return '';
            }
            if (parsed && parsed.type === 'media' && parsed.media?.blob_id) {
              displayBodyText = typeof parsed.text === 'string' ? parsed.text : '';
              mediaMeta = parsed.media as EncryptedAttachmentMeta;
            } else if (parsed && parsed.type === 'call' && typeof parsed.outcome === 'string') {
              callEventMeta = {
                duration: Number(parsed.duration || 0),
                outcome: parsed.outcome,
                kind: parsed.kind === 'video' ? 'video' : 'voice',
              };
            }
          } catch {
            // Regular text message
          }
        }

        if (callEventMeta) {
          const mins = Math.floor(callEventMeta.duration / 60);
          const secs = String(callEventMeta.duration % 60).padStart(2, '0');
          const callSummary =
            callEventMeta.outcome === 'missed'
              ? `Missed ${callEventMeta.kind} call`
              : callEventMeta.outcome === 'declined'
                ? `Declined ${callEventMeta.kind} call`
                : `Encrypted ${callEventMeta.kind} call · ${mins}:${secs}`;
          const badgeCls = callEventMeta.outcome === 'completed' ? 'chip success' : 'chip caution';

          return `<article class="msg" data-msg-card="${esc(m.id)}">
            <div class="msg-top">
              <div class="msg-meta"><div class="avatar">${esc(initials)}</div><div><div style="font-weight:600;font-size:14.5px">${titleLine}</div><div class="tiny muted">${esc(timeStr)}</div></div></div>
              <span class="${badgeCls}">${ico(callEventMeta.kind === 'video' ? 'video' : 'phone')}<span>${esc(callSummary)}</span></span>
            </div>
            <div class="msg-footer">
              <div></div>
              <div class="msg-actions">
                <button type="button" class="msg-act-btn" data-start-call="${esc(peerId)}" data-call-kind="${callEventMeta.kind === 'video' ? 'video' : 'audio'}">${ico('phone')}<span>Call back</span></button>
                ${archiveBtnHtml}
                ${deleteBtnHtml}
              </div>
            </div>
          </article>`;
        }

        decryptedEditDrafts.set(m.id, displayBodyText);
        let mediaBlockHtml = '';
        if (mediaMeta) {
          const resolvedMedia = await resolveDecryptedMediaObjectUrl(mediaMeta);
          if (resolvedMedia) {
            if (resolvedMedia.mime.startsWith('video/')) {
              mediaBlockHtml = `<div class="chat-media-box">
                <video controls playsinline preload="metadata" src="${esc(resolvedMedia.url)}" class="chat-video"></video>
                <div class="tiny muted" style="margin-top:4px">${esc(resolvedMedia.name)} · <a href="${esc(resolvedMedia.url)}" download="${esc(resolvedMedia.name)}">Save decrypted video</a></div>
              </div>`;
            } else {
              mediaBlockHtml = `<div class="chat-media-box">
                <img src="${esc(resolvedMedia.url)}" data-zoom-src="${esc(resolvedMedia.url)}" alt="${esc(resolvedMedia.name)}" class="chat-img">
                <div class="tiny muted" style="margin-top:4px">${esc(resolvedMedia.name)} · <a href="${esc(resolvedMedia.url)}" download="${esc(resolvedMedia.name)}">Save decrypted image</a></div>
              </div>`;
            }
          } else {
            mediaBlockHtml = `<div class="alert caution" style="margin:8px 0">${ico('warn')}<span>Encrypted attachment could not be retrieved or decrypted.</span></div>`;
          }
        }

        const canEdit = isSentByMe && !mediaMeta;
        const editBtnHtml = canEdit
          ? `<button type="button" class="msg-act-btn" data-edit-msg="${esc(m.id)}" title="Edit encrypted message">${ico('edit')}<span>Edit</span></button>`
          : '';

        const isEditingThis = canEdit && state.editingMessageId === m.id;
        const bodyOrEditorHtml = isEditingThis
          ? `<div class="inline-edit-box">
              <textarea id="editMsgInput-${esc(m.id)}" rows="3" style="min-height:84px;margin-bottom:8px">${esc(displayBodyText)}</textarea>
              <div style="display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap">
                <button type="button" class="btn btn-ghost btn-sm" data-cancel-edit-msg>Cancel</button>
                <button type="button" class="btn btn-primary btn-sm" data-save-edit-msg="${esc(m.id)}">${ico('lock')}Save encrypted edit</button>
              </div>
            </div>`
          : displayBodyText
            ? `<p class="msg-body">${esc(displayBodyText)}</p>`
            : '';

        const reactHtml = renderReactionsBarHtml(m.id, encryptedReactionsByTarget.get(m.id) || []);
        const hoverQuickBar = renderHoverQuickReactBarHtml(m.id);

        return `<article class="msg" data-msg-card="${esc(m.id)}">
          ${hoverQuickBar}
          <div class="msg-top">
            <div class="msg-meta"><div class="avatar">${esc(initials)}</div><div><div style="font-weight:600;font-size:14.5px">${titleLine}</div><div class="tiny muted">${esc(timeStr)}${editedBadge}</div></div></div>
            <span class="lock-tag">${ico('lock')}E2EE</span>
          </div>
          ${mediaBlockHtml}
          ${bodyOrEditorHtml}
          <div class="msg-footer">
            ${reactHtml}
            <div class="msg-actions">
              ${editBtnHtml}
              ${archiveBtnHtml}
              ${deleteBtnHtml}
              <button class="link-btn" data-message-userid="${esc(peerId)}">Reply ${ico('reply')}</button>
            </div>
          </div>
        </article>`;
      })
    );

    const visibleCards = cards.filter(Boolean);
    box.innerHTML =
      visibleCards.length > 0
        ? visibleCards.join('')
        : renderEmptyMailboxHtml(
            state.folder === 'archived' ? 'No archived messages yet.' : 'No messages in this folder yet.'
          );
  }

  async function fetchMessages(quiet = false): Promise<void> {
    if (!state.authenticated || !state.mfaVerified) return;
    if (!quiet) state.messagesLoading = true;
    try {
      const data = await apiRequest<any>('/messages');
      let nextInbox: StoredMessageRecord[] = [];
      let nextSent: StoredMessageRecord[] = [];
      let nextArchived: StoredMessageRecord[] = [];

      if (Array.isArray(data)) {
        nextInbox = data.filter((m) => m.recipient_id === state.userId && !m.archived);
        nextSent = data.filter((m) => m.sender_id === state.userId && !m.archived);
        nextArchived = data.filter((m) => Boolean(m.archived));
      } else {
        nextInbox = Array.isArray(data?.inbox) ? data.inbox : [];
        nextSent = Array.isArray(data?.sent) ? data.sent : [];
        nextArchived = Array.isArray(data?.archived) ? data.archived : [];
      }

      // Pop-out notification for newly arrived messages — shows ONLY sender @username, NEVER message content!
      if (hasHydratedInboxOnce) {
        for (const m of nextInbox) {
          if (!knownInboxMessageIds.has(m.id) && m.sender_id !== state.userId) {
            let isSilentReaction = false;
            if (state.keyState === 'unlocked' && state.privateKeyInMemory) {
              try {
                const dec = await decryptMessageEnvelope(m, state.privateKeyInMemory, false);
                if (dec.startsWith('{') && JSON.parse(dec)?.type === 'reaction') {
                  isSilentReaction = true;
                }
              } catch {
                // Keep notification for opaque ciphertext
              }
            }
            if (!isSilentReaction) {
              showSenderOnlyMessageNotification(m.sender_username || m.sender_name || 'contact');
            }
          }
        }
      }
      for (const m of [...nextInbox, ...nextArchived]) {
        knownInboxMessageIds.add(m.id);
      }
      hasHydratedInboxOnce = true;

      state.inbox = nextInbox;
      state.sent = nextSent;
      state.archived = nextArchived;
      state.messagesLoading = false;
      syncAllBoundUi();
      if (SCREENS[currentIdx]?.num === 8 && !state.editingMessageId) {
        await renderMailbox();
      }
    } catch (err) {
      state.messagesLoading = false;
      if (err instanceof ApiError && err.status === 401) {
        state.authenticated = false;
        setDeviceKeyState('locked', null);
        stopMessagePolling();
      }
    }
  }

  let pollIntervalId: number | undefined;
  let callPollIntervalId: number | undefined;
  function startMessagePolling(): void {
    stopMessagePolling();
    pollIntervalId = window.setInterval(() => {
      if (document.visibilityState === 'visible' && state.authenticated && state.mfaVerified) {
        void fetchMessages(true);
        void fetchContactsData(true);
      }
    }, 5000);
    callPollIntervalId = window.setInterval(() => {
      if (document.visibilityState === 'visible' && state.authenticated && state.mfaVerified) {
        void callController.pollIncomingSignals();
      }
    }, 2500);
  }

  function stopMessagePolling(): void {
    if (pollIntervalId !== undefined) {
      window.clearInterval(pollIntervalId);
      pollIntervalId = undefined;
    }
    if (callPollIntervalId !== undefined) {
      window.clearInterval(callPollIntervalId);
      callPollIntervalId = undefined;
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.authenticated && state.mfaVerified) {
      void fetchMessages(true);
      void fetchContactsData(true);
    }
  });

  /* ============== "My contacts" — Contacts, Requests & Add Contact by @username ============== */
  function renderAcceptedContactRowHtml(c: AcceptedContactItem, showRemove = true): string {
    const initials = initialsFromIdentity(c.display_name, null);
    const primaryAction = c.has_keys
      ? `<button type="button" class="btn btn-ghost btn-sm" data-message-userid="${esc(c.user_id)}">Message ${ico('arrow')}</button>
         <button type="button" class="btn btn-ghost btn-sm" data-start-call="${esc(c.user_id)}" data-call-kind="audio" title="Voice call">${ico('phone')}</button>
         <button type="button" class="btn btn-ghost btn-sm" data-start-call="${esc(c.user_id)}" data-call-kind="video" title="Video call">${ico('video')}</button>`
      : '<span class="chip caution">Setup pending</span>';
    const removeAction = showRemove
      ? `<button type="button" class="btn btn-ghost btn-sm" data-remove-contact="${esc(c.user_id)}" title="Remove contact">Remove contact</button>`
      : '';
    const unameBadge = c.username ? `<span class="mono tiny muted">@${esc(c.username)}</span>` : '';

    return `<div class="member">
      <div class="avatar">${esc(initials)}</div>
      <div class="mi">
        <div class="nm">${esc(c.display_name)} ${unameBadge}</div>
        ${c.key_fingerprint ? `<div class="em mono">${esc(c.key_fingerprint)}</div>` : ''}
      </div>
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
        ${primaryAction}
        ${removeAction}
      </div>
    </div>`;
  }

  async function handleSaveOwnUsername(btn: HTMLButtonElement): Promise<void> {
    clearInlineError('#contactsErr');
    const inp = G<HTMLInputElement>('#ownUsernameInput');
    const candidate = (inp?.value || '').trim().replace(/^@+/, '').toLowerCase();
    if (!/^[a-z0-9_.]{3,24}$/.test(candidate)) {
      renderInlineError(
        '#contactsErr',
        new Error('Username must be 3–24 characters using letters, numbers, underscores, or periods.')
      );
      inp?.focus();
      return;
    }

    await withButtonBusy(btn, 'Saving…', async () => {
      try {
        const res = await apiRequest<{ ok: boolean; username: string }>('/auth/me', {
          method: 'PUT',
          body: { username: candidate },
        });
        state.username = res.username;
        state.editingUsername = false;
        syncAllBoundUi();
        renderContactsDom();
        showSuccessToast(`Username updated to @${res.username}.`);
      } catch (err) {
        renderInlineError('#contactsErr', err);
      }
    });
  }

  async function handleSendContactRequest(ev: Event): Promise<void> {
    ev.preventDefault();
    const input = G<HTMLInputElement>('#contactReqUsername');
    const btn = G<HTMLButtonElement>('#btnSendContactReq');
    const fb = G('#contactReqFeedback');
    clearInlineError('#contactReqFeedback');

    const username = (input?.value || '').trim().replace(/^@+/, '').toLowerCase();
    if (!/^[a-z0-9_.]{3,24}$/.test(username)) {
      renderInlineError(
        '#contactReqFeedback',
        new Error('Enter a valid @username (3–24 letters, numbers, underscores, or periods).')
      );
      input?.focus();
      return;
    }

    await withButtonBusy(btn, 'Sending…', async () => {
      try {
        const res = await apiRequest<{ status: 'sent' | 'incoming'; request_id?: string }>('/contacts/request', {
          method: 'POST',
          body: { username },
        });
        if (input) input.value = '';

        if (res.status === 'incoming' && res.request_id) {
          if (fb) {
            fb.innerHTML = `<div class="alert info" style="margin-bottom:14px;align-items:center;justify-content:space-between;flex-wrap:wrap">
              <div style="display:flex;gap:10px;align-items:center">${ico('info')}<span>@${esc(username)} already sent you a pending friend request.</span></div>
              <button type="button" class="btn btn-primary btn-sm" data-accept-req="${esc(res.request_id)}">Accept instead</button>
            </div>`;
          }
        } else {
          showSuccessToast('Request sent.');
          if (fb) fb.innerHTML = '';
        }

        await fetchContactsData(false);
      } catch (err) {
        renderInlineError('#contactReqFeedback', err);
      }
    });
  }

  async function handleContactRequestAction(
    btn: HTMLButtonElement,
    requestId: string,
    action: 'accept' | 'decline' | 'cancel'
  ): Promise<void> {
    clearInlineError('#contactsErr');
    const label = action === 'accept' ? 'Accepting…' : action === 'decline' ? 'Declining…' : 'Cancelling…';
    const incomingMatch = state.incomingRequests.find((r) => r.request_id === requestId);

    await withButtonBusy(btn, label, async () => {
      try {
        if (action === 'cancel') {
          await apiRequest(`/contacts/requests/${encodeURIComponent(requestId)}`, {
            method: 'DELETE',
          });
        } else {
          await apiRequest(`/contacts/requests/${encodeURIComponent(requestId)}/${action}`, {
            method: 'POST',
            body: {},
          });
          if (action === 'accept' && incomingMatch) {
            showSuccessToast(`You and ${incomingMatch.display_name} can now exchange encrypted messages.`);
          }
        }
        clearInlineError('#contactReqFeedback');
        await fetchContactsData(true);
      } catch (err) {
        renderInlineError('#contactsErr', err);
      }
    });
  }

  async function handleRemoveContact(btn: HTMLButtonElement, contactUserId: string): Promise<void> {
    clearInlineError('#contactsErr');
    await withButtonBusy(btn, 'Removing…', async () => {
      try {
        await apiRequest(`/contacts/${encodeURIComponent(contactUserId)}`, {
          method: 'DELETE',
        });
        showSuccessToast('Contact removed.');
        await fetchContactsData(true);
      } catch (err) {
        renderInlineError('#contactsErr', err);
      }
    });
  }

  async function fetchContactsData(silentPoll = false): Promise<void> {
    if (!state.authenticated || !state.mfaVerified) {
      renderContactsDom();
      return;
    }
    if (!silentPoll) clearInlineError('#contactsErr');
    try {
      const [accepted, incoming, outgoing] = await Promise.all([
        apiRequest<AcceptedContactItem[]>('/contacts'),
        apiRequest<PendingContactRequestItem[]>('/contacts/requests?box=incoming'),
        apiRequest<PendingContactRequestItem[]>('/contacts/requests?box=outgoing'),
      ]);

      const nextContacts = Array.isArray(accepted) ? accepted : [];
      const nextIncoming = Array.isArray(incoming) ? incoming : [];
      const nextOutgoing = Array.isArray(outgoing) ? outgoing : [];

      // Detect newly accepted outgoing request -> show "X accepted your request — you can now exchange encrypted messages."
      if (hasHydratedContactsOnce) {
        for (const c of nextContacts) {
          const pendingName = knownOutgoingByUserId.get(c.user_id);
          if (pendingName) {
            showSuccessToast(`${c.display_name || pendingName} accepted your request — you can now exchange encrypted messages.`);
            knownOutgoingByUserId.delete(c.user_id);
          }
        }
      }

      knownOutgoingByUserId.clear();
      for (const o of nextOutgoing) {
        knownOutgoingByUserId.set(o.user_id, o.display_name);
      }
      hasHydratedContactsOnce = true;

      state.contacts = nextContacts;
      state.incomingRequests = nextIncoming;
      state.outgoingRequests = nextOutgoing;
      renderContactsDom();
      populateComposeContactSelect();
    } catch (err) {
      if (!silentPoll) renderInlineError('#contactsErr', err);
    }
  }

  function populateComposeContactSelect(): void {
    const sel = G<HTMLSelectElement>('#recipientSelect');
    if (sel) {
      const prevVal = state.composeRecipientUserIdPrefill || sel.value;
      const opts = [
        `<option value="">${
          state.contacts.length === 0 ? 'No accepted contacts yet' : 'Select an accepted contact…'
        }</option>`,
        ...state.contacts.map(
          (c) =>
            `<option value="${esc(c.user_id)}">${esc(c.display_name)}${c.username ? ` (@${esc(c.username)})` : ''}${c.has_keys ? '' : ' — Setup pending'}</option>`
        ),
      ];
      sel.innerHTML = opts.join('');
      if (prevVal && state.contacts.some((c) => c.user_id === prevVal)) {
        sel.value = prevVal;
      }
    }

    const inspSel = G<HTMLSelectElement>('#inspectorPeerSelect');
    if (inspSel) {
      const prev = inspSel.value;
      inspSel.innerHTML = [
        `<option value="">${
          state.contacts.length === 0 ? 'No accepted contacts yet' : 'Select an accepted contact…'
        }</option>`,
        ...state.contacts.map(
          (c) =>
            `<option value="${esc(c.user_id)}">${esc(c.display_name)}${c.username ? ` (@${esc(c.username)})` : ''}${c.has_keys ? '' : ' — Setup pending'}</option>`
        ),
      ].join('');
      if (prev && state.contacts.some((c) => c.user_id === prev)) {
        inspSel.value = prev;
      }
    }
  }

  function renderContactsDom(): void {
    const countLabel = `(${state.contacts.length})`;
    const dashTotal = G('#dashContactsTotal');
    if (dashTotal) dashTotal.textContent = countLabel;
    const dirTotal = G('#myContactsTotalCount');
    if (dirTotal) dirTotal.textContent = countLabel;

    // Own card in directory header shows YOUR @username + YOUR email + inline @username editor
    const ownHeaderCard = G('#ownContactHeaderCard');
    if (ownHeaderCard) {
      if (state.authenticated) {
        const myInit = initialsFromIdentity(state.displayName, state.email);
        const handleEditorHtml = state.editingUsername
          ? `<div style="display:flex;gap:8px;align-items:center;margin-top:10px;flex-wrap:wrap">
              <input type="text" id="ownUsernameInput" value="${esc(state.username)}" placeholder="your_handle" maxlength="24" style="max-width:220px;padding:7px 11px;font-size:13.5px">
              <button type="button" class="btn btn-primary btn-sm" data-save-username>Save @username</button>
              <button type="button" class="btn btn-ghost btn-sm" data-toggle-edit-username>Cancel</button>
            </div>`
          : '';
        ownHeaderCard.innerHTML = `<div class="member" style="border-bottom:none;padding:4px 0;flex-wrap:wrap">
          <div class="avatar you-badge">${esc(myInit)}</div>
          <div class="mi">
            <div class="nm">${esc(state.displayName)} ${state.username ? `<span class="mono tiny muted">@${esc(state.username)}</span>` : ''} <span class="tag">You</span></div>
            <div class="em">${esc(state.email)}</div>
            ${handleEditorHtml}
          </div>
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
            ${!state.editingUsername ? `<button type="button" class="btn btn-ghost btn-sm" data-toggle-edit-username>Edit @username</button>` : ''}
            ${state.hasKeys ? '<span class="chip success">Keys active</span>' : '<span class="chip caution">Setup pending</span>'}
          </div>
        </div>`;
      } else {
        ownHeaderCard.innerHTML = `<div class="tiny muted" style="padding:4px 0">Sign in to view your @username and contacts.</div>`;
      }
    }

    const tabContactsCount = G('#tabContactsCount');
    if (tabContactsCount) {
      tabContactsCount.textContent = state.contacts.length > 0 ? `(${state.contacts.length})` : '';
    }
    const totalPending = state.incomingRequests.length + state.outgoingRequests.length;
    const tabRequestsCount = G('#tabRequestsCount');
    if (tabRequestsCount) {
      tabRequestsCount.textContent = totalPending > 0 ? `(${totalPending})` : '';
    }

    // Dashboard compact contacts panel
    const compactEl = G('#dashContactsCompact');
    if (compactEl) {
      if (!state.authenticated) {
        compactEl.innerHTML = `<div class="tiny muted" style="padding:14px 4px">Sign in to view your contacts.</div>`;
      } else if (state.contacts.length === 0 && state.incomingRequests.length === 0) {
        compactEl.innerHTML = `<div class="tiny muted" style="padding:14px 4px">No contacts yet. Someone has to send the first request.</div>`;
      } else {
        const pendingNotice =
          state.incomingRequests.length > 0
            ? `<div class="alert info" style="margin:8px 0">${ico('info')}<span>You have <strong>${state.incomingRequests.length}</strong> incoming contact request${state.incomingRequests.length === 1 ? '' : 's'}. <button type="button" class="link-btn" data-go="13">Review requests</button></span></div>`
            : '';
        compactEl.innerHTML =
          pendingNotice +
          (state.contacts.length > 0
            ? state.contacts.slice(0, 4).map((c) => renderAcceptedContactRowHtml(c, false)).join('')
            : '');
      }
    }

    // Tab 1: Accepted Contacts
    const dirList = G('#contactsList');
    if (dirList) {
      if (!state.authenticated || state.contacts.length === 0) {
        dirList.innerHTML = `<div class="muted" style="padding:20px 4px;font-size:14px">No contacts yet. Someone has to send the first request.</div>`;
      } else {
        dirList.innerHTML = state.contacts.map((c) => renderAcceptedContactRowHtml(c, true)).join('');
      }
    }

    // Tab 2: Requests (Incoming + Outgoing, display name & time ONLY — NO emails)
    const reqEmptyNotice = G('#requestsEmptyNotice');
    const reqGroupsGrid = G('#requestsGroupsGrid');
    if (reqEmptyNotice && reqGroupsGrid) {
      if (totalPending === 0) {
        reqEmptyNotice.innerHTML = `<div class="card" style="padding:24px;margin-bottom:18px"><div class="muted" style="font-size:14px">No pending requests.</div></div>`;
      } else {
        reqEmptyNotice.innerHTML = '';
      }
    }

    const inCount = G('#incomingReqCount');
    if (inCount) inCount.textContent = `(${state.incomingRequests.length})`;
    const inList = G('#incomingReqList');
    if (inList) {
      if (state.incomingRequests.length === 0) {
        inList.innerHTML = `<div class="tiny muted">No pending requests.</div>`;
      } else {
        inList.innerHTML = state.incomingRequests
          .map(
            (r) => `<div class="member">
              <div class="avatar">${esc(initialsFromIdentity(r.display_name, null))}</div>
              <div class="mi">
                <div class="nm">${esc(r.display_name)} ${r.username ? `<span class="mono tiny muted">@${esc(r.username)}</span>` : ''}</div>
                <div class="em">${esc(formatShortTimestamp(r.created_ts))}</div>
              </div>
              <div style="display:flex;gap:6px;flex-wrap:wrap">
                <button type="button" class="btn btn-primary btn-sm" data-accept-req="${esc(r.request_id)}">Accept</button>
                <button type="button" class="btn btn-ghost btn-sm" data-decline-req="${esc(r.request_id)}">Decline</button>
              </div>
            </div>`
          )
          .join('');
      }
    }

    const outCount = G('#outgoingReqCount');
    if (outCount) outCount.textContent = `(${state.outgoingRequests.length})`;
    const outList = G('#outgoingReqList');
    if (outList) {
      if (state.outgoingRequests.length === 0) {
        outList.innerHTML = `<div class="tiny muted">No pending requests.</div>`;
      } else {
        outList.innerHTML = state.outgoingRequests
          .map(
            (r) => `<div class="member">
              <div class="avatar">${esc(initialsFromIdentity(r.display_name, null))}</div>
              <div class="mi">
                <div class="nm">${esc(r.display_name)} ${r.username ? `<span class="mono tiny muted">@${esc(r.username)}</span>` : ''} <span class="tag">Pending</span></div>
                <div class="em">${esc(formatShortTimestamp(r.created_ts))}</div>
              </div>
              <button type="button" class="btn btn-ghost btn-sm" data-cancel-req="${esc(r.request_id)}">Cancel</button>
            </div>`
          )
          .join('');
      }
    }
  }

  /* ============== Compose, Contact Key Pinning & Key-Change Blocking Modal ============== */
  let lookupSeq = 0;

  function renderPinnedSidebar(): void {
    const container = G('#pinnedContactsList');
    if (!container) return;
    const ownerKey = state.userId || state.email;
    if (!state.authenticated || !ownerKey) {
      container.innerHTML = `<div class="tiny muted">Sign in to manage pinned contact keys on this device.</div>`;
      return;
    }
    const pins = listPinnedContacts(ownerKey);
    if (pins.length === 0) {
      container.innerHTML = `<div class="tiny muted" style="padding:10px 0">No verified keys pinned on this browser yet. Select an accepted contact and mark their safety number as verified.</div>`;
      return;
    }
    container.innerHTML = pins
      .map(
        (p) => `<div style="padding:9px 0;border-bottom:1px solid var(--hairline)">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
            <strong style="font-size:13px;word-break:break-all">${esc(p.displayName)}</strong>
            <button class="link-btn" data-select-pinned-id="${esc(p.userId)}" style="font-size:12px">Select</button>
          </div>
          <div class="mono tiny muted" style="margin-top:3px;word-break:break-all">${esc(p.fingerprint)}</div>
          <div class="tiny muted">Pinned ${esc(formatShortDate(p.verifiedAt))}</div>
        </div>`
      )
      .join('');
  }

  function renderComposeKeyStatusUI(): void {
    const statusEl = G('#keyStatus');
    const sendBtn = G<HTMLButtonElement>('#sendBtn');
    if (!statusEl || !sendBtn) return;

    const ownerKey = state.userId || state.email;
    const rec = state.activeRecipient;
    if (!rec) {
      if (state.authenticated && state.contacts.length === 0) {
        statusEl.innerHTML = `<div class="keyrow first"><div class="krtop">${ico('info')}No contacts yet</div><div style="margin-top:5px">Add and accept a contact first in <button type="button" class="link-btn" data-go="13">My contacts</button> before sending an encrypted message.</div></div>`;
        sendBtn.disabled = true;
        sendBtn.innerHTML = `${ico('lock')}Select an accepted contact`;
        return;
      }
      statusEl.innerHTML = '';
      sendBtn.disabled = state.keyState !== 'unlocked';
      sendBtn.innerHTML =
        state.keyState !== 'unlocked'
          ? `${ico('lock')}Unlock your key on Dashboard before sending`
          : `${ico('lock')}Send encrypted message`;
      return;
    }

    if (!rec.hasKey || !rec.publicJwk || !rec.fingerprint || !rec.pin) {
      statusEl.innerHTML = `<div class="keyrow first"><div class="krtop">${ico('clockm')}Setup pending</div><div style="margin-top:5px">${esc(rec.displayName)} has not uploaded an encryption public key yet.</div></div>`;
      sendBtn.disabled = true;
      sendBtn.innerHTML = `${ico('lock')}Recipient setup pending`;
      return;
    }

    const pin = rec.pin;
    if (pin.status === 'pinned') {
      statusEl.innerHTML = `<div class="keyrow pinned">
        <div class="krtop">${ico('shield')}Key pinned · verified</div>
        <div style="margin-top:5px">fingerprint <span class="mono">${esc(pin.currentFingerprint)}</span> · verified ${esc(formatShortDate(pin.verifiedAt))}</div>
        <div style="margin-top:8px"><button class="btn btn-ghost btn-sm" id="showSafetyPinned">${ico('eye')}Show safety number</button></div>
        <div id="safetyBox"></div>
      </div>`;
      sendBtn.disabled = state.keyState !== 'unlocked';
      sendBtn.innerHTML =
        state.keyState !== 'unlocked'
          ? `${ico('lock')}Unlock your key before sending`
          : `${ico('lock')}Send encrypted message`;

      G('#showSafetyPinned')?.addEventListener('click', () => {
        const b = G('#safetyBox');
        if (!b || !rec.safetyNumber) return;
        b.innerHTML = b.innerHTML ? '' : `<div class="safety">${esc(rec.safetyNumber)}</div>`;
      });
      return;
    }

    if (pin.status === 'first') {
      statusEl.innerHTML = `<div class="keyrow first">
        <div class="krtop">${ico('warn')}New key — never seen before</div>
        <div style="margin-top:6px">Fingerprint <span class="mono">${esc(pin.currentFingerprint)}</span></div>
        <div style="margin-top:6px">Compare safety numbers with ${esc(rec.displayName)} in person or on a call to be sure nobody is in the middle.</div>
        <div style="display:flex;gap:8px;margin-top:10px;flex-wrap:wrap">
          <button class="btn btn-ghost btn-sm" id="showSafety">${ico('eye')}Show safety number</button>
          <button class="btn btn-primary btn-sm" id="markVerified">Mark as verified</button>
        </div>
        <div id="safetyBox"></div>
      </div>`;
      sendBtn.disabled = state.keyState !== 'unlocked';
      sendBtn.innerHTML =
        state.keyState !== 'unlocked'
          ? `${ico('lock')}Unlock your key before sending`
          : `${ico('lock')}Send encrypted message`;

      G('#showSafety')?.addEventListener('click', () => {
        const b = G('#safetyBox');
        if (!b || !rec.safetyNumber) return;
        b.innerHTML = b.innerHTML ? '' : `<div class="safety">${esc(rec.safetyNumber)}</div>`;
      });

      G('#markVerified')?.addEventListener('click', () => {
        if (!rec.fingerprint || !ownerKey) return;
        const saved = saveContactPin(ownerKey, rec.userId, rec.displayName, rec.fingerprint);
        rec.pin = {
          status: 'pinned',
          currentFingerprint: saved.fingerprint,
          verifiedAt: saved.verifiedAt,
        };
        renderComposeKeyStatusUI();
        renderPinnedSidebar();
        showSuccessToast('Key marked as verified and pinned on this device.');
      });
      return;
    }

    statusEl.innerHTML = `<div class="keyrow changed">
      <div class="krtop">${ico('warn')}This person's encryption key changed</div>
      <div style="margin-top:6px">Sending is blocked until you confirm the new key. This can happen after a passphrase reset — or indicate interception.</div>
      <div style="margin-top:10px"><button class="btn btn-danger btn-sm" id="openKeyChange2">Review key change</button></div>
    </div>`;
    sendBtn.disabled = true;
    sendBtn.innerHTML = `${ico('lock')}Sending blocked — resolve key change`;

    G('#openKeyChange2')?.addEventListener('click', () => {
      openBlockingKeyChangeModal(rec);
    });
  }

  function openBlockingKeyChangeModal(rec: ActiveRecipientLookup): void {
    if (!rec.pin || rec.pin.status !== 'changed') return;
    const ownerKey = state.userId || state.email;
    openModal(renderKeyChangeModalHtml(rec.displayName, rec.pin.oldFingerprint, rec.pin.newFingerprint));

    G('#kcShow')?.addEventListener('click', () => {
      const b = G('#kcSafety');
      if (!b || !rec.safetyNumber) return;
      b.innerHTML = b.innerHTML ? '' : `<div class="safety" style="margin-top:12px">${esc(rec.safetyNumber)}</div>`;
    });

    G('#kcConfirm')?.addEventListener('click', () => {
      if (!rec.fingerprint || !ownerKey) return;
      const saved = saveContactPin(ownerKey, rec.userId, rec.displayName, rec.fingerprint);
      rec.pin = {
        status: 'pinned',
        currentFingerprint: saved.fingerprint,
        verifiedAt: saved.verifiedAt,
      };
      closeModal();
      renderComposeKeyStatusUI();
      renderPinnedSidebar();
      showSuccessToast('New key confirmed and pinned.');
    });
  }

  async function lookupRecipientKeyByUserId(rawUserId: string): Promise<void> {
    const targetUserId = rawUserId.trim();
    const statusEl = G('#keyStatus');
    clearInlineError('#composeErr');

    if (!targetUserId) {
      state.activeRecipient = null;
      renderComposeKeyStatusUI();
      return;
    }

    if (!state.authenticated || !state.publicJwk || !state.userId) {
      if (statusEl) {
        statusEl.innerHTML = `<div class="keyrow first"><div class="krtop">${ico('info')}Sign in required</div><div style="margin-top:4px">Sign in and generate your own keypair to verify contacts and send encrypted messages.</div></div>`;
      }
      return;
    }

    const seq = ++lookupSeq;
    if (statusEl) {
      statusEl.innerHTML = `<div class="tiny muted" style="margin-top:8px">Fetching contact's public key…</div>`;
    }

    try {
      const data = await apiRequest<{
        user_id: string;
        display_name: string;
        has_key: boolean;
        public_jwk: CanonicalRsaPublicJwk | null;
      }>(`/auth/keys?user_id=${encodeURIComponent(targetUserId)}`);
      if (seq !== lookupSeq) return;

      if (!data.has_key || !data.public_jwk) {
        state.activeRecipient = {
          userId: data.user_id,
          displayName: data.display_name || 'Contact',
          hasKey: false,
          publicJwk: null,
          fingerprint: null,
          safetyNumber: null,
          pin: null,
        };
        renderComposeKeyStatusUI();
        return;
      }

      const [remoteFp, safetyNum] = await Promise.all([
        computeFingerprint(data.public_jwk),
        computeSafetyNumber(state.userId, state.publicJwk, data.user_id, data.public_jwk),
      ]);
      if (seq !== lookupSeq) return;

      const ownerKey = state.userId || state.email;
      const pinEval = evaluateContactPin(ownerKey, data.user_id, remoteFp);
      const active: ActiveRecipientLookup = {
        userId: data.user_id,
        displayName: data.display_name || 'Contact',
        hasKey: true,
        publicJwk: data.public_jwk,
        fingerprint: remoteFp,
        safetyNumber: safetyNum,
        pin: pinEval,
      };
      state.activeRecipient = active;
      renderComposeKeyStatusUI();

      if (pinEval.status === 'changed') {
        openBlockingKeyChangeModal(active);
      }
    } catch (err) {
      if (seq !== lookupSeq) return;
      state.activeRecipient = null;
      if (statusEl) {
        const msg = err instanceof Error ? err.message : 'Unable to look up contact key.';
        statusEl.innerHTML = `<div class="keyrow changed"><div class="krtop">${ico('warn')}${esc(msg)}</div></div>`;
      }
      const sendBtn = G<HTMLButtonElement>('#sendBtn');
      if (sendBtn) sendBtn.disabled = true;
    }
  }

  function renderComposerEmojiPicker(): void {
    const host = G('#emojiPickerHost');
    const toggleBtn = G<HTMLButtonElement>('#btnToggleEmojiPicker');
    if (!host) return;
    if (toggleBtn) toggleBtn.setAttribute('aria-expanded', emojiPickerOpen ? 'true' : 'false');
    if (!emojiPickerOpen) {
      host.innerHTML = '';
      return;
    }

    const matches = filterEmojis(emojiPickerQuery, emojiPickerCategory);
    host.innerHTML = `<div class="emoji-popover" role="region" aria-label="Emoji picker">
      <div class="emoji-cats" role="tablist">
        ${EMOJI_CATEGORIES.map(
          (cat) =>
            `<button type="button" class="emoji-cat-btn${emojiPickerCategory === cat.id ? ' active' : ''}" data-emoji-cat="${cat.id}" role="tab" aria-selected="${emojiPickerCategory === cat.id ? 'true' : 'false'}"><span>${cat.icon}</span><span>${esc(cat.label)}</span></button>`
        ).join('')}
      </div>
      <input type="text" id="emojiSearchInput" value="${esc(emojiPickerQuery)}" placeholder="Search emojis (e.g. smile, lock, family, rainbow)…" autocomplete="off" style="padding:8px 11px;font-size:13.5px">
      <div class="emoji-grid" id="emojiGridCells">
        ${
          matches.length > 0
            ? matches
                .map(
                  (it) =>
                    `<button type="button" class="emoji-cell" data-insert-emoji="${esc(it.e)}" title="${esc(it.n)}">${it.e}</button>`
                )
                .join('')
            : `<div class="tiny muted" style="grid-column:1/-1;padding:10px 4px">No matching emojis.</div>`
        }
      </div>
    </div>`;

    const searchInp = G<HTMLInputElement>('#emojiSearchInput');
    if (searchInp) {
      searchInp.oninput = () => {
        emojiPickerQuery = searchInp.value;
        const grid = G('#emojiGridCells');
        if (!grid) return;
        const filtered = filterEmojis(emojiPickerQuery, emojiPickerCategory);
        grid.innerHTML =
          filtered.length > 0
            ? filtered
                .map(
                  (it) =>
                    `<button type="button" class="emoji-cell" data-insert-emoji="${esc(it.e)}" title="${esc(it.n)}">${it.e}</button>`
                )
                .join('')
            : `<div class="tiny muted" style="grid-column:1/-1;padding:10px 4px">No matching emojis.</div>`;
      };
    }

    host.querySelectorAll<HTMLButtonElement>('[data-emoji-cat]').forEach((btn) => {
      btn.onclick = () => {
        emojiPickerCategory = (btn.dataset.emojiCat as EmojiCategoryId) || 'all';
        renderComposerEmojiPicker();
      };
    });

    host.onclick = (ev) => {
      const cell = (ev.target as HTMLElement | null)?.closest<HTMLButtonElement>('[data-insert-emoji]');
      if (!cell || !cell.dataset.insertEmoji) return;
      const ta = G<HTMLTextAreaElement>('#composeBody');
      const cnt = G('#composeCount');
      if (!ta) return;
      const em = cell.dataset.insertEmoji;
      const start = ta.selectionStart ?? ta.value.length;
      const end = ta.selectionEnd ?? ta.value.length;
      const candidate = ta.value.slice(0, start) + em + ta.value.slice(end);
      const bounded = truncateToUtf8Bytes(candidate, 2000);
      ta.value = bounded;
      const cursor = Math.min(bounded.length, start + em.length);
      ta.focus();
      ta.setSelectionRange(cursor, cursor);
      if (cnt) cnt.textContent = String(utf8ByteLength(ta.value));
    };
  }

  function renderPendingMediaPreview(): void {
    const box = G('#attachedMediaPreview');
    if (!box) return;
    if (!pendingMediaFile) {
      box.innerHTML = '';
      return;
    }
    const kb = Math.max(1, Math.round(pendingMediaFile.size / 1024));
    box.innerHTML = `<div class="media-preview-chip">
      ${ico('lock')}
      <span>${esc(pendingMediaFile.name)} (${kb} KB · encrypted before upload)</span>
      <button type="button" class="notify-close" id="btnClearMedia" aria-label="Remove attachment">${ico('x')}</button>
    </div>`;
    G('#btnClearMedia')?.addEventListener('click', () => {
      pendingMediaFile = null;
      const inp = G<HTMLInputElement>('#mediaFileInput');
      if (inp) inp.value = '';
      renderPendingMediaPreview();
    });
  }

  async function executeEncryptedSend(): Promise<void> {
    const sendBtn = G<HTMLButtonElement>('#sendBtn');
    const ta = G<HTMLTextAreaElement>('#composeBody');
    const cnt = G('#composeCount');
    clearInlineError('#composeErr');

    if (state.keyState !== 'unlocked' || !state.privateKeyInMemory || !state.publicJwk) {
      renderInlineError('#composeErr', new Error('Unlock your private key on the Dashboard before sending messages.'));
      return;
    }

    const rec = state.activeRecipient;
    if (!rec || !rec.hasKey || !rec.publicJwk || !rec.pin) {
      renderInlineError('#composeErr', new Error('Select an accepted contact with an active encryption key.'));
      return;
    }
    if (rec.pin.status === 'changed') {
      openBlockingKeyChangeModal(rec);
      return;
    }

    const bodyText = ta?.value || '';
    const textBytes = utf8ByteLength(bodyText);
    if (!bodyText.trim() && !pendingMediaFile) {
      renderInlineError('#composeErr', new Error('Write a message or attach an image/video before sending.'));
      ta?.focus();
      return;
    }
    if (textBytes > 2000) {
      renderInlineError('#composeErr', new Error('Message exceeds the 2,000-byte UTF-8 limit.'));
      return;
    }

    const ownerKey = state.userId || state.email;
    if (rec.pin.status === 'first' && rec.safetyNumber && rec.fingerprint) {
      openModal(renderFirstContactModalHtml(rec.displayName, rec.safetyNumber));
      G('#fcVerify')?.addEventListener('click', () => {
        if (!rec.fingerprint || !ownerKey) return;
        const saved = saveContactPin(ownerKey, rec.userId, rec.displayName, rec.fingerprint);
        rec.pin = {
          status: 'pinned',
          currentFingerprint: saved.fingerprint,
          verifiedAt: saved.verifiedAt,
        };
        closeModal();
        renderComposeKeyStatusUI();
        renderPinnedSidebar();
        void executeEncryptedSend();
      });
      return;
    }

    await withButtonBusy(sendBtn, pendingMediaFile ? 'Encrypting attachment & sending…' : 'Encrypting & sending…', async () => {
      try {
        let payloadPlaintext = bodyText;
        let maxEnvBytes = 2000;
        let uploadedMediaBlobId: string | undefined;

        if (pendingMediaFile) {
          const encryptedMedia = await encryptBinaryMediaFile(pendingMediaFile);
          const upRes = await apiRequest<{ blob_id: string }>('/media', {
            method: 'POST',
            body: {
              to_user_id: rec.userId,
              ciphertext_b64: encryptedMedia.ciphertextB64,
            },
          });
          uploadedMediaBlobId = upRes.blob_id;
          const meta: EncryptedAttachmentMeta = {
            blob_id: upRes.blob_id,
            mime: pendingMediaFile.type,
            name: pendingMediaFile.name,
            size: pendingMediaFile.size,
            file_key: encryptedMedia.fileKeyB64,
            file_iv: encryptedMedia.fileIvB64,
          };
          payloadPlaintext = JSON.stringify({
            type: 'media',
            text: bodyText,
            media: meta,
          });
          maxEnvBytes = 3800;
        }

        const envelope = await encryptMessageEnvelope(
          payloadPlaintext,
          rec.userId,
          rec.publicJwk!,
          state.publicJwk!,
          {
            maxEnvelopeBytes: maxEnvBytes,
            reportedTextBytes: Math.max(1, textBytes),
            mediaBlobId: uploadedMediaBlobId,
          }
        );
        await apiRequest('/messages', {
          method: 'POST',
          body: envelope,
        });
        if (ta) ta.value = '';
        if (cnt) cnt.textContent = '0';
        pendingMediaFile = null;
        emojiPickerOpen = false;
        renderComposerEmojiPicker();
        renderPendingMediaPreview();
        const fileInp = G<HTMLInputElement>('#mediaFileInput');
        if (fileInp) fileInp.value = '';
        showSuccessToast('End-to-end encrypted message sent.');
        await fetchMessages(true);
      } catch (err) {
        renderInlineError('#composeErr', err);
      }
    });
  }

  /* ============== Re-Auth Keypair Replacement Modal ============== */
  function launchReauthReplaceModal(): void {
    openModal(renderReauthModalHtml());
    const btn = G<HTMLButtonElement>('#raGo');
    btn?.addEventListener('click', async () => {
      clearInlineError('#raErr');
      const pp1 = G<HTMLInputElement>('#raPp')?.value || '';
      const pp2 = G<HTMLInputElement>('#raPp2')?.value || '';
      const code = (G<HTMLInputElement>('#raCode')?.value || '').replace(/\s+/g, '');

      if (!isStrongPassphrase(pp1)) {
        renderInlineError(
          '#raErr',
          new Error('Passphrase must be at least 12 characters and include upper/lowercase letters, a number, and a symbol.')
        );
        return;
      }
      if (pp1 !== pp2) {
        renderInlineError('#raErr', new Error('Passphrases do not match.'));
        return;
      }
      if (!/^\d{6}$/.test(code)) {
        renderInlineError('#raErr', new Error('Enter the current 6-digit code from your authenticator app.'));
        return;
      }

      await withButtonBusy(btn, 'Replacing keypair…', async () => {
        try {
          const generated = await generateAndWrapIdentityKeys(pp1);
          await apiRequest('/auth/keys', {
            method: 'POST',
            body: {
              public_jwk: generated.publicJwk,
              wrapped_private_key: generated.wrappedPrivateKey,
              totp_code: code,
            },
          });

          state.hasKeys = true;
          state.publicJwk = generated.publicJwk;
          state.wrappedPrivateKey = generated.wrappedPrivateKey;
          state.ownFingerprint = generated.fingerprint;
          const ownerKey = state.userId || state.email;
          if (ownerKey) cacheWrappedBundleLocally(ownerKey, generated.wrappedPrivateKey);
          setDeviceKeyState('unlocked', generated.privateKey);

          closeModal();
          showSuccessToast('New keypair created. Ask contacts to verify your updated safety number.');
          goToScreenNumber(8, true);
        } catch (err) {
          renderInlineError('#raErr', err);
        }
      });
    });
  }

  /* ============== Security Inspector Live View & Real Web Crypto AEAD Tamper Lab ============== */
  let tamperFixture: LiveTamperFixture | null = null;

  async function renderSecurityInspector(): Promise<void> {
    syncAllBoundUi();
    if (state.authenticated && state.mfaVerified && state.contacts.length === 0) {
      await fetchContactsData(true);
    }
    populateComposeContactSelect();

    const vaultEl = G('#inspectorVault');
    if (vaultEl) {
      if (state.publicJwk && state.wrappedPrivateKey) {
        const pubPreview = {
          kty: state.publicJwk.kty,
          alg: state.publicJwk.alg,
          e: state.publicJwk.e,
          n: `${state.publicJwk.n.slice(0, 28)}…${state.publicJwk.n.slice(-14)}`,
        };
        const privPreview = {
          iv: state.wrappedPrivateKey.iv,
          salt: state.wrappedPrivateKey.salt,
          iter: state.wrappedPrivateKey.iter,
          ct: `${state.wrappedPrivateKey.ct.slice(0, 32)}… (${state.wrappedPrivateKey.ct.length} b64 chars)`,
        };
        vaultEl.innerHTML = `<span class="k">public_key (JWK)</span><br>${esc(JSON.stringify(pubPreview))}<br><br><span class="k">private_key (encrypted bundle)</span><br>${esc(JSON.stringify(privPreview))}<br><br><span class="note">// wrapped locally with your passphrase via PBKDF2-SHA256 (${state.wrappedPrivateKey.iter} iterations).<br>// unwrapped CryptoKey lives only in browser memory (${state.keyState}).</span>`;
      } else {
        vaultEl.innerHTML = `<span class="note">// Not signed in or keys not yet generated in this session.<br>// When you create your RSA-OAEP-2048 keypair in Step 03, your real JWK and PBKDF2-wrapped bundle appear here.</span>`;
      }
    }

    const storedCipherEl = G('#inspectorStoredCipher');
    const decViewEl = G('#inspectorDecryptedView');
    const latestMsg = state.inbox[0] || state.sent[0] || null;
    if (storedCipherEl && decViewEl) {
      if (!latestMsg) {
        storedCipherEl.innerHTML = `<span class="note">// No encrypted messages stored in your mailbox yet.<br>// Send a message to inspect the exact server-stored ciphertext envelope here.</span>`;
        decViewEl.innerHTML = `<span class="muted tiny">A fresh start — send or receive a message to compare ciphertext vs local decryption.</span>`;
      } else {
        const isSent = latestMsg.sender_id === state.userId;
        storedCipherEl.innerHTML = `{<br>&nbsp;"to_user_id":"${esc(latestMsg.recipient_id)}",<br>&nbsp;"iv":"<span class="vault-val">${esc(latestMsg.iv)}</span>",<br>&nbsp;"wrapped_key":"<span class="vault-val">${esc(latestMsg.wrapped_key.slice(0, 28))}…</span>",<br>&nbsp;"ciphertext":"<span class="vault-val">${esc(latestMsg.ciphertext.slice(0, 34))}…</span>",<br>&nbsp;"tag":"<span class="vault-val">${esc(latestMsg.tag || '')}</span>"<br>}`;
        if (state.keyState === 'unlocked' && state.privateKeyInMemory) {
          try {
            const plain = await decryptMessageEnvelope(latestMsg, state.privateKeyInMemory, isSent);
            decViewEl.textContent = plain;
          } catch {
            decViewEl.innerHTML = `<em class="muted">Encrypted to a key this device no longer holds</em>`;
          }
        } else {
          decViewEl.innerHTML = `<em class="muted">Private key is locked on this device — unlock on Dashboard to view decrypted plaintext.</em>`;
        }
      }
    }

    const peerBtn = G<HTMLButtonElement>('#btnInspectorSafety');
    const peerSel = G<HTMLSelectElement>('#inspectorPeerSelect');
    const peerOut = G('#inspectorSafetyOutput');
    if (peerBtn && peerSel && peerOut) {
      peerBtn.onclick = async () => {
        const peerId = peerSel.value.trim();
        if (!state.authenticated || !state.publicJwk || !state.userId) {
          peerOut.innerHTML = `<div class="alert caution">${ico('info')}<span>Sign in and create your keypair first to compute a bilateral safety number.</span></div>`;
          return;
        }
        if (!peerId) {
          peerOut.innerHTML = `<div class="alert danger">${ico('warn')}<span>Select one of your accepted contacts first.</span></div>`;
          return;
        }
        await withButtonBusy(peerBtn, 'Computing…', async () => {
          try {
            const data = await apiRequest<{
              user_id: string;
              display_name: string;
              has_key: boolean;
              public_jwk: CanonicalRsaPublicJwk | null;
            }>(`/auth/keys?user_id=${encodeURIComponent(peerId)}`);
            if (!data.has_key || !data.public_jwk) {
              peerOut.innerHTML = `<div class="alert caution">${ico('clockm')}<span>${esc(data.display_name || 'Contact')} has not uploaded an encryption key yet (Setup pending).</span></div>`;
              return;
            }
            const sn = await computeSafetyNumber(state.userId, state.publicJwk!, data.user_id, data.public_jwk);
            peerOut.innerHTML = `<div class="safety">${esc(sn)}</div>`;
          } catch (err) {
            const msg = err instanceof Error ? err.message : 'Lookup failed.';
            peerOut.innerHTML = `<div class="alert danger">${ico('warn')}<span>${esc(msg)}</span></div>`;
          }
        });
      };
    }

    if (!tamperFixture) {
      tamperFixture = await createLiveTamperFixture();
    }
    const tamperBox = G<HTMLTextAreaElement>('#tamperBox');
    const tamperRes = G('#tamperResult');
    const tamperReset = G<HTMLButtonElement>('#tamperReset');
    if (tamperBox && tamperRes && tamperReset && tamperFixture) {
      if (!tamperBox.value) {
        tamperBox.value = tamperFixture.originalBase64;
      }
      const runCheck = async () => {
        if (!tamperFixture) return;
        const res = await verifyLiveTamperCiphertext(tamperFixture, tamperBox.value);
        if (res.valid) {
          tamperRes.innerHTML = `<span class="chip success">${ico('check')}Integrity verified (Web Crypto AES-GCM)</span>`;
        } else {
          tamperRes.innerHTML = `<span class="chip danger">${ico('warn')}Integrity tag mismatch — decryption refused</span>`;
        }
      };
      tamperBox.oninput = () => void runCheck();
      tamperReset.onclick = () => {
        if (!tamperFixture) return;
        tamperBox.value = tamperFixture.originalBase64;
        void runCheck();
      };
      await runCheck();
    }
  }

  /* ============== Per-Screen Entry Wiring ============== */
  async function onEnterScreen(num: number): Promise<void> {
    applyTheme(state.theme, false);

    if (num === 1) {
      const btnEmail = G<HTMLButtonElement>('#btnLandingEmail');
      if (btnEmail) {
        btnEmail.onclick = () => {
          if (state.authenticated) {
            goToScreenNumber(resolveRequiredScreenForSession(), true);
          } else {
            state.focusEmailOnSignIn = true;
            goToScreenNumber(2, true);
          }
        };
      }
    }

    if (num === 2) {
      setAuthMode(state.authMode);
      const emailForm = G<HTMLFormElement>('#emailAuthForm');
      if (emailForm) {
        emailForm.onsubmit = (ev) => void handleEmailAuthSubmit(ev);
      }
      if (state.focusEmailOnSignIn) {
        state.focusEmailOnSignIn = false;
        G<HTMLInputElement>('#authEmail')?.focus();
      }
    }

    if (num === 3) {
      const btn = G<HTMLButtonElement>('#btnConfirmEnroll');
      if (btn) btn.onclick = () => void handleConfirmEnrollment();
      const input = G<HTMLInputElement>('#enrollCode');
      if (input) {
        input.onkeydown = (e) => {
          if (e.key === 'Enter') void handleConfirmEnrollment();
        };
      }
      await loadTotpEnrollment();
    }

    if (num === 4) {
      const btn = G<HTMLButtonElement>('#btnVerifyMfa');
      if (btn) btn.onclick = () => void handleVerifyTotpMfa();
      const input = G<HTMLInputElement>('#mfaCode');
      if (input) {
        input.onkeydown = (e) => {
          if (e.key === 'Enter') void handleVerifyTotpMfa();
        };
        input.focus();
      }
    }

    if (num === 5) {
      const btn = G<HTMLButtonElement>('#btnVerifyRecovery');
      if (btn) btn.onclick = () => void handleVerifyRecoveryCode();
      const input = G<HTMLInputElement>('#recInput');
      if (input) {
        input.onkeydown = (e) => {
          if (e.key === 'Enter') void handleVerifyRecoveryCode();
        };
        input.focus();
      }
    }

    if (num === 6) {
      const grid = G('#recoveryCodes');
      const cb = G<HTMLInputElement>('#savedCheck');
      const cont = G<HTMLButtonElement>('#continueAccount');
      const copyBtn = G<HTMLButtonElement>('#copyCodes');

      if (grid) {
        if (state.issuedRecoveryCodes && state.issuedRecoveryCodes.length > 0) {
          grid.innerHTML = state.issuedRecoveryCodes.map((c) => `<div>${esc(c)}</div>`).join('');
        } else {
          grid.innerHTML = `<div style="grid-column:1/-1;font-family:var(--sans);font-size:13.5px" class="muted">Recovery codes are shown only once immediately after authenticator enrollment.</div>`;
        }
      }
      if (cb && cont) {
        cb.checked = false;
        cont.disabled = !state.issuedRecoveryCodes || state.issuedRecoveryCodes.length === 0 || !cb.checked;
        cb.onchange = () => {
          cont.disabled = !cb.checked;
        };
        cont.onclick = () => {
          state.issuedRecoveryCodes = null;
          goToScreenNumber(state.hasKeys ? 8 : 7, true);
        };
      }
      if (copyBtn) {
        copyBtn.onclick = () => {
          if (!state.issuedRecoveryCodes?.length) return;
          const txt = state.issuedRecoveryCodes.join('\n');
          navigator.clipboard?.writeText(txt).then(() => {
            showSuccessToast('Recovery codes copied to clipboard.');
          });
        };
      }
    }

    if (num === 7) {
      wireScreen7Passphrase();
    }

    if (num === 8) {
      const ti = G<HTMLButtonElement>('#tabInbox');
      const ts = G<HTMLButtonElement>('#tabSent');
      const ta = G<HTMLButtonElement>('#tabArchived');
      const syncFolderTabs = (next: MailFolder) => {
        state.folder = next;
        state.editingMessageId = null;
        ti?.classList.toggle('active', next === 'inbox');
        ts?.classList.toggle('active', next === 'sent');
        ta?.classList.toggle('active', next === 'archived');
        void renderMailbox();
      };
      if (ti && ts && ta) {
        ti.classList.toggle('active', state.folder === 'inbox');
        ts.classList.toggle('active', state.folder === 'sent');
        ta.classList.toggle('active', state.folder === 'archived');
        ti.onclick = () => syncFolderTabs('inbox');
        ts.onclick = () => syncFolderTabs('sent');
        ta.onclick = () => syncFolderTabs('archived');
      }

      const alertBtn = G<HTMLButtonElement>('#btnToggleAlerts');
      if (alertBtn && typeof Notification !== 'undefined' && Notification.permission === 'default') {
        alertBtn.style.display = 'inline-flex';
        alertBtn.onclick = async () => {
          const perm = await Notification.requestPermission();
          if (perm === 'granted') {
            alertBtn.style.display = 'none';
            showSuccessToast('Sender-only message alerts enabled.');
          }
        };
      } else if (alertBtn) {
        alertBtn.style.display = 'none';
      }

      const unlockBtn = G<HTMLButtonElement>('#unlockBtn');
      const unlockPp = G<HTMLInputElement>('#unlockPp');
      if (unlockBtn) unlockBtn.onclick = () => void handleUnlockPrivateKey();
      if (unlockPp) {
        unlockPp.onkeydown = (e) => {
          if (e.key === 'Enter') void handleUnlockPrivateKey();
        };
      }

      const refreshBtn = G<HTMLButtonElement>('#refreshMsgs');
      if (refreshBtn) {
        refreshBtn.onclick = () =>
          withButtonBusy(refreshBtn, 'Refreshing…', async () => {
            await Promise.all([fetchMessages(false), fetchContactsData(false)]);
          });
      }

      await renderMailbox();
      if (state.authenticated && state.mfaVerified) {
        startMessagePolling();
        await Promise.all([fetchMessages(false), fetchContactsData(false)]);
      } else {
        renderContactsDom();
      }
    }

    if (num === 9) {
      if (state.authenticated && state.mfaVerified && state.contacts.length === 0) {
        await fetchContactsData(true);
      }
      populateComposeContactSelect();
      renderPinnedSidebar();

      const recSel = G<HTMLSelectElement>('#recipientSelect');
      const ta = G<HTMLTextAreaElement>('#composeBody');
      const cnt = G('#composeCount');
      const sendBtn = G<HTMLButtonElement>('#sendBtn');

      if (ta && cnt) {
        cnt.textContent = String(utf8ByteLength(ta.value));
        ta.oninput = () => {
          if (utf8ByteLength(ta.value) > 2000) {
            ta.value = truncateToUtf8Bytes(ta.value, 2000);
          }
          cnt.textContent = String(utf8ByteLength(ta.value));
        };
      }

      const emojiToggleBtn = G<HTMLButtonElement>('#btnToggleEmojiPicker');
      if (emojiToggleBtn) {
        emojiToggleBtn.onclick = () => {
          emojiPickerOpen = !emojiPickerOpen;
          renderComposerEmojiPicker();
        };
      }
      renderComposerEmojiPicker();

      const attachBtn = G<HTMLButtonElement>('#btnAttachMedia');
      const mediaInp = G<HTMLInputElement>('#mediaFileInput');
      if (attachBtn && mediaInp) {
        attachBtn.onclick = () => mediaInp.click();
        mediaInp.onchange = () => {
          clearInlineError('#composeErr');
          const f = mediaInp.files?.[0] || null;
          if (f) {
            if (!f.type.startsWith('image/') && !f.type.startsWith('video/')) {
              renderInlineError('#composeErr', new Error('Choose an image or video file.'));
              mediaInp.value = '';
              return;
            }
            if (f.size > 3 * 1024 * 1024) {
              renderInlineError('#composeErr', new Error('Attachment must be 3 MB or smaller.'));
              mediaInp.value = '';
              return;
            }
            pendingMediaFile = f;
          }
          renderPendingMediaPreview();
        };
      }
      renderPendingMediaPreview();

      if (recSel) {
        if (state.composeRecipientUserIdPrefill) {
          recSel.value = state.composeRecipientUserIdPrefill;
          state.composeRecipientUserIdPrefill = '';
        }
        recSel.onchange = () => {
          void lookupRecipientKeyByUserId(recSel.value);
        };
        if (recSel.value.trim()) {
          await lookupRecipientKeyByUserId(recSel.value);
        } else {
          state.activeRecipient = null;
          renderComposeKeyStatusUI();
        }
      }

      const pinsBox = G('#pinnedContactsList');
      if (pinsBox && recSel) {
        pinsBox.onclick = (e) => {
          const sel = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-select-pinned-id]');
          if (sel && sel.dataset.selectPinnedId) {
            recSel.value = sel.dataset.selectPinnedId;
            void lookupRecipientKeyByUserId(recSel.value);
          }
        };
      }

      if (sendBtn) {
        sendBtn.onclick = () => void executeEncryptedSend();
      }
    }

    if (num === 10) {
      const host = G('#keyChangeScreenHost');
      if (host) {
        if (state.activeRecipient?.pin?.status === 'changed') {
          const r = state.activeRecipient;
          host.innerHTML = `<div class="alert danger" style="margin-bottom:14px">${ico('warn')}<span>Active key change detected for <strong>${esc(r.displayName)}</strong>.</span></div>
            <button class="btn btn-danger" id="btnOpenLiveKeyChange">Review blocking key-change dialog</button>`;
          G('#btnOpenLiveKeyChange')?.addEventListener('click', () => openBlockingKeyChangeModal(r));
        } else {
          host.innerHTML = `<div class="alert soft">${ico('shield')}<span>No unconfirmed key changes right now. If any pinned contact replaces their RSA-OAEP-2048 keypair, Compose automatically launches the blocking comparison dialog with their old vs new SHA-256 fingerprint and 60-digit safety number.</span></div>`;
        }
      }
    }

    if (num === 11) {
      const startBtn = G<HTMLButtonElement>('#startNewKeypair');
      if (startBtn) {
        startBtn.onclick = () => {
          goToScreenNumber(12, true);
          window.setTimeout(() => launchReauthReplaceModal(), 80);
        };
      }
    }

    if (num === 12) {
      const openBtn = G<HTMLButtonElement>('#openReauth');
      if (openBtn) openBtn.onclick = () => launchReauthReplaceModal();
    }

    if (num === 13) {
      setContactsTab(state.contactsTab);
      const reqForm = G<HTMLFormElement>('#contactRequestForm');
      if (reqForm) {
        reqForm.onsubmit = (ev) => void handleSendContactRequest(ev);
      }
      const refreshBtn = G<HTMLButtonElement>('#refreshContacts');
      if (refreshBtn) {
        refreshBtn.onclick = () =>
          withButtonBusy(refreshBtn, 'Refreshing…', async () => {
            await fetchContactsData(false);
          });
      }
      await fetchContactsData(false);
    }

    if (num === 14) {
      await renderSecurityInspector();
    }

    if (num === 15) {
      updateRateLimitNodes();
      const healthBox = G('#globalHealthStatus');
      const checkBtn = G<HTMLButtonElement>('#btnCheckHealth');
      const runHealth = async () => {
        if (!healthBox) return;
        try {
          const res = await apiRequest<{ ok: boolean; status?: string }>('/health');
          healthBox.innerHTML = `<div class="alert soft">${ico('check')}<span>Backend reachable via same-origin proxy (<code>/api/health</code> · ${esc(res.status || 'healthy')}).</span></div>`;
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Backend unavailable.';
          healthBox.innerHTML = `<div class="alert danger">${ico('warn')}<span>${esc(msg)}</span></div>`;
        }
      };
      if (checkBtn) {
        checkBtn.onclick = () => withButtonBusy(checkBtn, 'Checking…', runHealth);
      }
      await runHealth();
    }
  }

  /* ============== Initial Bootstrap (/api/auth/me) ============== */
  async function bootstrap(): Promise<void> {
    setDeviceKeyState('locked', null);
    showByIndex(0, true);

    try {
      const me = await apiRequest<any>('/auth/me');
      if (me && me.authenticated !== false && me.email) {
        state.authenticated = true;
        state.userId = me.user_id || '';
        state.username = me.username || '';
        state.email = me.email;
        state.displayName = me.display_name || me.username || me.email.split('@')[0];
        state.totpEnrolled = Boolean(me.totp_enrolled);
        state.mfaVerified = Boolean(me.mfa_verified);
        await hydrateAuthenticatedKeyMetadata(me);
        setDeviceKeyState('locked', null);
        if (state.mfaVerified) {
          startMessagePolling();
          void fetchMessages(true);
        }

        const targetScreen = resolveRequiredScreenForSession();
        goToScreenNumber(targetScreen, true);
      }
    } catch {
      state.authenticated = false;
      setDeviceKeyState('locked', null);
      goToScreenNumber(1, true);
    }
  }

  void bootstrap();
}
