import { apiRequest } from './api';
import {
  type CanonicalRsaPublicJwk,
  computeDtlsCallSas,
  decryptCallSignalEnvelope,
  encryptCallSignalEnvelope,
  encryptMessageEnvelope,
} from './crypto';
import { esc, ico } from './icons';

export type CallMediaKind = 'audio' | 'video';
export type CallOutcome = 'completed' | 'missed' | 'declined';

interface IncomingSignalRecord {
  id: number;
  call_id: string;
  from_id: string;
  from_name: string;
  from_username: string;
  signal_type: 'offer' | 'answer' | 'ice' | 'hangup';
  iv: string;
  wrapped_key: string;
  ciphertext: string;
  tag: string;
}

interface CallManagerDeps {
  getOwnAuth: () => {
    authenticated: boolean;
    mfaVerified: boolean;
    userId: string;
    publicJwk: CanonicalRsaPublicJwk | null;
    privateKey: CryptoKey | null;
  };
  lookupContactKey: (peerUserId: string) => Promise<{
    displayName: string;
    publicJwk: CanonicalRsaPublicJwk;
  }>;
  onCallHistoryEvent: () => void;
  onToast: (msg: string) => void;
  onError: (msg: string) => void;
}

const DEFAULT_STUN: RTCIceServer[] = [
  { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
];

function extractSdpDtlsFingerprint(sdp?: string | null): string | null {
  if (!sdp) return null;
  const match = sdp.match(/^a=fingerprint:([^\r\n]+)/m);
  return match ? match[1].trim().toUpperCase() : null;
}

export function createE2eeCallController(deps: CallManagerDeps) {
  let lastSignalId = 0;
  let sseSource: EventSource | null = null;
  let activeCallId: string | null = null;
  let callState: 'idle' | 'outgoing' | 'incoming' | 'active' | 'ended' = 'idle';
  let peerUserId: string | null = null;
  let peerDisplayName = '';
  let peerPublicJwk: CanonicalRsaPublicJwk | null = null;
  let callKind: CallMediaKind = 'audio';
  let isCallerRole = false;
  let pc: RTCPeerConnection | null = null;
  let localStream: MediaStream | null = null;
  let remoteStream: MediaStream | null = null;
  let localDtlsFingerprint: string | null = null;
  let remoteDtlsFingerprint: string | null = null;
  let dtlsSasDigits = '';
  let dtlsSasVerified = false;
  let micMuted = false;
  let camOff = false;
  let callTimerId: number | undefined;
  let ringTimeoutId: number | undefined;
  let endedDismissTimerId: number | undefined;
  let callConnectedAt = 0;
  let precomputedByeBody: string | null = null;
  let pendingIceQueue: RTCIceCandidateInit[] = [];
  let incomingPendingOffer: {
    callId: string;
    fromId: string;
    fromName: string;
    fromUsername: string;
    sdp: RTCSessionDescriptionInit;
    kind: CallMediaKind;
  } | null = null;

  const overlay = document.getElementById('callOverlay');

  function formatDuration(sec: number): string {
    const m = Math.floor(sec / 60);
    const s = String(sec % 60).padStart(2, '0');
    return `${m}:${s}`;
  }

  function clearTimersAndMedia(): void {
    if (callTimerId !== undefined) {
      window.clearInterval(callTimerId);
      callTimerId = undefined;
    }
    if (ringTimeoutId !== undefined) {
      window.clearTimeout(ringTimeoutId);
      ringTimeoutId = undefined;
    }
    if (localStream) {
      localStream.getTracks().forEach((t) => t.stop());
      localStream = null;
    }
    if (pc) {
      try {
        pc.close();
      } catch {
        // Ignore
      }
      pc = null;
    }
    remoteStream = null;
    precomputedByeBody = null;
    pendingIceQueue = [];
    localDtlsFingerprint = null;
    remoteDtlsFingerprint = null;
    dtlsSasDigits = '';
    dtlsSasVerified = false;
    micMuted = false;
    camOff = false;
    callConnectedAt = 0;
  }

  function fullReset(): void {
    clearTimersAndMedia();
    if (endedDismissTimerId !== undefined) {
      window.clearTimeout(endedDismissTimerId);
      endedDismissTimerId = undefined;
    }
    activeCallId = null;
    callState = 'idle';
    peerUserId = null;
    peerPublicJwk = null;
    incomingPendingOffer = null;
    if (overlay) {
      overlay.classList.remove('open');
      overlay.innerHTML = '';
    }
  }

  // Auto-hangup on tab close (beforeunload / pagehide) using pre-encrypted bye signal + keepalive fetch
  const onUnloadBye = () => {
    if (precomputedByeBody && (callState === 'outgoing' || callState === 'incoming' || callState === 'active')) {
      try {
        void fetch('/api/calls', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: precomputedByeBody,
          keepalive: true,
          credentials: 'same-origin',
        });
      } catch {
        // Ignore unload network error
      }
    }
  };
  window.addEventListener('beforeunload', onUnloadBye);
  window.addEventListener('pagehide', onUnloadBye);

  async function preparePrecomputedBye(toId: string, callId: string, recipJwk: CanonicalRsaPublicJwk): Promise<void> {
    try {
      const env = await encryptCallSignalEnvelope(JSON.stringify({ reason: 'bye' }), recipJwk);
      precomputedByeBody = JSON.stringify({
        call_id: callId,
        to_user_id: toId,
        signal_type: 'hangup',
        ...env,
      });
    } catch {
      precomputedByeBody = null;
    }
  }

  async function sendEncryptedSignal(
    toId: string,
    callId: string,
    signalType: 'offer' | 'answer' | 'ice' | 'hangup',
    payloadObj: unknown,
    recipJwk: CanonicalRsaPublicJwk
  ): Promise<void> {
    const env = await encryptCallSignalEnvelope(JSON.stringify(payloadObj), recipJwk);
    await apiRequest('/calls', {
      method: 'POST',
      body: {
        call_id: callId,
        to_user_id: toId,
        signal_type: signalType,
        ...env,
      },
    });
  }

  // Persist encrypted call timeline event {type:"call", duration, outcome, kind} so both histories match
  async function persistEncryptedCallTimelineEvent(
    targetId: string,
    recipJwk: CanonicalRsaPublicJwk,
    durationSeconds: number,
    outcome: CallOutcome,
    kind: CallMediaKind
  ): Promise<void> {
    const own = deps.getOwnAuth();
    if (!own.publicJwk) return;
    try {
      const eventPlain = JSON.stringify({
        type: 'call',
        duration: Math.max(0, Math.round(durationSeconds)),
        outcome,
        kind,
      });
      const env = await encryptMessageEnvelope(eventPlain, targetId, recipJwk, own.publicJwk);
      await apiRequest('/messages', {
        method: 'POST',
        body: env,
      });
      deps.onCallHistoryEvent();
    } catch {
      // Non-fatal if call event persistence fails
    }
  }

  async function fetchShortLivedIceServers(): Promise<RTCIceServer[]> {
    try {
      const res = await apiRequest<{ ice_servers?: RTCIceServer[] }>('/calls?ice=1');
      if (Array.isArray(res?.ice_servers) && res.ice_servers.length > 0) {
        return res.ice_servers;
      }
    } catch {
      // Fallback to STUN
    }
    return DEFAULT_STUN;
  }

  // Pre-flight device & permission check with graceful error messages
  async function preflightAcquireMedia(kind: CallMediaKind): Promise<MediaStream> {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('WebRTC microphone/camera capture is not available in this browser.');
    }

    if (navigator.mediaDevices.enumerateDevices) {
      const devices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
      if (devices.length > 0) {
        const hasMic = devices.some((d) => d.kind === 'audioinput');
        const hasCam = devices.some((d) => d.kind === 'videoinput');
        if (!hasMic && !hasCam) {
          throw new Error('No microphone or camera was detected on this device.');
        }
        if (kind === 'video' && !hasCam && hasMic) {
          throw new Error('No camera detected — start or answer as a voice call instead.');
        }
      }
    }

    try {
      return await navigator.mediaDevices.getUserMedia({
        audio: true,
        video: kind === 'video' ? { width: { ideal: 640 }, height: { ideal: 480 } } : false,
      });
    } catch (err: any) {
      const name = err?.name || '';
      if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
        throw new Error(
          `Microphone${kind === 'video' ? '/camera' : ''} permission was denied. Allow access in your browser's address bar and try again.`
        );
      }
      if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
        throw new Error(`Required ${kind === 'video' ? 'camera or microphone' : 'microphone'} device was not found.`);
      }
      if (name === 'NotReadableError') {
        throw new Error('Your camera or microphone is currently in use by another application.');
      }
      throw new Error(err?.message || 'Unable to access microphone or camera.');
    }
  }

  async function refreshDtlsSasFromSession(): Promise<void> {
    const own = deps.getOwnAuth();
    if (!own.userId || !peerUserId || !pc) return;

    // Try WebRTC certificate stats first when DTLS is connected, fallback to negotiated SDP fingerprints
    if (pc.getStats) {
      try {
        const stats = await pc.getStats();
        let activePair: any = null;
        stats.forEach((report) => {
          if (report.type === 'candidate-pair' && (report.nominated || report.state === 'succeeded')) {
            activePair = report;
          }
        });
        if (activePair) {
          let transportReport: any = null;
          stats.forEach((r) => {
            if (r.type === 'transport' && r.selectedCandidatePairId === activePair.id) {
              transportReport = r;
            }
          });
          if (transportReport?.localCertificateId && transportReport?.remoteCertificateId) {
            const locCert = stats.get(transportReport.localCertificateId);
            const remCert = stats.get(transportReport.remoteCertificateId);
            if (locCert?.fingerprint && remCert?.fingerprint) {
              localDtlsFingerprint = `${String(locCert.fingerprintAlgorithm || 'sha-256').toUpperCase()} ${String(locCert.fingerprint).toUpperCase()}`;
              remoteDtlsFingerprint = `${String(remCert.fingerprintAlgorithm || 'sha-256').toUpperCase()} ${String(remCert.fingerprint).toUpperCase()}`;
            }
          }
        }
      } catch {
        // Fallback to SDP DTLS fingerprint attributes
      }
    }

    if (!localDtlsFingerprint) {
      localDtlsFingerprint = extractSdpDtlsFingerprint(pc.localDescription?.sdp);
    }
    if (!remoteDtlsFingerprint) {
      remoteDtlsFingerprint = extractSdpDtlsFingerprint(pc.remoteDescription?.sdp);
    }

    if (localDtlsFingerprint && remoteDtlsFingerprint) {
      dtlsSasDigits = await computeDtlsCallSas(
        own.userId,
        localDtlsFingerprint,
        peerUserId,
        remoteDtlsFingerprint
      );
      renderCallModal();
    }
  }

  function renderEndedCallModal(summaryText: string): void {
    callState = 'ended';
    if (!overlay) return;
    overlay.classList.add('open');
    overlay.innerHTML = `
      <div class="call-card">
        <div class="chip" style="margin-bottom:12px">${ico('phone')}<span>Call ended</span></div>
        <h3 style="margin-bottom:6px">${esc(peerDisplayName || 'Contact')}</h3>
        <div class="muted" style="font-size:14px;margin-bottom:18px">${esc(summaryText)}</div>
        <button type="button" class="btn btn-ghost btn-sm" id="btnDismissEndedCall">Close</button>
      </div>
    `;
    document.getElementById('btnDismissEndedCall')?.addEventListener('click', () => fullReset());
    if (endedDismissTimerId !== undefined) window.clearTimeout(endedDismissTimerId);
    endedDismissTimerId = window.setTimeout(() => {
      if (callState === 'ended') fullReset();
    }, 2800);
  }

  function renderCallModal(): void {
    if (!overlay) return;
    if (callState === 'idle') {
      overlay.classList.remove('open');
      overlay.innerHTML = '';
      return;
    }
    overlay.classList.add('open');

    // State 1: Incoming Modal (Accept video / Accept voice / Decline)
    if (callState === 'incoming' && incomingPendingOffer) {
      const callerHandle = incomingPendingOffer.fromUsername
        ? `@${incomingPendingOffer.fromUsername}`
        : incomingPendingOffer.fromName;
      overlay.innerHTML = `
        <div class="call-card">
          <div class="chip chip-lime" style="margin-bottom:12px">${ico('lock')}Incoming E2EE ${esc(incomingPendingOffer.kind)} call</div>
          <h2 style="margin-bottom:6px">${esc(incomingPendingOffer.fromName)}</h2>
          <div class="mono muted tiny" style="margin-bottom:18px">${esc(callerHandle)}</div>
          <div style="display:flex;gap:10px;justify-content:center;flex-wrap:wrap">
            <button type="button" class="btn btn-primary btn-sm" id="btnAcceptCallVideo">${ico('video')}Accept video</button>
            <button type="button" class="btn btn-ghost btn-sm" id="btnAcceptCallVoice">${ico('phone')}Accept voice</button>
            <button type="button" class="btn btn-danger btn-sm" id="btnDeclineCall">${ico('x')}Decline</button>
          </div>
        </div>
      `;
      document.getElementById('btnAcceptCallVideo')?.addEventListener('click', () => void acceptIncomingCall('video'));
      document.getElementById('btnAcceptCallVoice')?.addEventListener('click', () => void acceptIncomingCall('audio'));
      document.getElementById('btnDeclineCall')?.addEventListener('click', () => void declineIncomingCall());
      return;
    }

    // State 2: Outgoing (Ringing, Cancel)
    if (callState === 'outgoing') {
      overlay.innerHTML = `
        <div class="call-card">
          <div class="chip caution" style="margin-bottom:12px">${ico('phone')}Ringing…</div>
          <h2 style="margin-bottom:6px">${esc(peerDisplayName)}</h2>
          <div class="tiny muted" style="margin-bottom:16px">1:1 DTLS-SRTP encrypted ${esc(callKind)} call</div>
          <div class="call-videos" style="${callKind === 'audio' ? 'display:none' : 'margin-bottom:16px'}">
            <video id="localCallVideo" autoplay muted playsinline class="call-remote-video"></video>
          </div>
          <button type="button" class="btn btn-danger btn-sm" id="btnCancelOutgoingCall">Cancel</button>
        </div>
      `;
      const locEl = document.getElementById('localCallVideo') as HTMLVideoElement | null;
      if (locEl && localStream) locEl.srcObject = localStream;
      document.getElementById('btnCancelOutgoingCall')?.addEventListener('click', () => void finishAndCloseCall('missed', true));
      return;
    }

    // State 3: Active Call (Timer, Mute Mic, Camera On/Off, DTLS 60-digit SAS + Caution/Verified Chip, Hangup)
    if (callState === 'active') {
      const elapsedSec = callConnectedAt > 0 ? Math.floor((Date.now() - callConnectedAt) / 1000) : 0;
      const sasChipHtml = dtlsSasVerified
        ? `<span class="chip success" id="callSasStatusChip">${ico('shield')}DTLS call verified</span>`
        : `<span class="chip caution" id="callSasStatusChip">${ico('warn')}Unverified DTLS session — compare SAS</span>`;

      const sasBlockHtml = dtlsSasDigits
        ? `<div style="margin-top:12px;text-align:left;background:var(--surface-alt);border:1px solid var(--hairline);border-radius:10px;padding:11px 12px">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:6px">
              <span class="tiny" style="font-weight:700">Verify this call:</span>
              ${
                dtlsSasVerified
                  ? '<span class="tiny" style="color:var(--success);font-weight:700">Verified</span>'
                  : '<button type="button" class="btn btn-primary btn-sm" id="btnMarkCallSasVerified" style="min-height:28px;padding:3px 10px;font-size:12px">Mark verified</button>'
              }
            </div>
            <div class="mono tiny" style="letter-spacing:.7px;line-height:1.75;word-spacing:3px">${esc(dtlsSasDigits)}</div>
          </div>`
        : `<div class="tiny muted" style="margin-top:10px">Negotiating DTLS-SRTP session fingerprint…</div>`;

      overlay.innerHTML = `
        <div class="call-card call-stage">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:10px">
            ${sasChipHtml}
            <span class="mono tiny muted" id="callStatusTimer">${callConnectedAt > 0 ? formatDuration(elapsedSec) : 'Connecting…'}</span>
          </div>
          <h3 style="margin-bottom:10px">${esc(peerDisplayName)}</h3>
          <div class="call-videos" style="${callKind === 'audio' ? 'min-height:96px' : ''}">
            <video id="remoteCallVideo" autoplay playsinline class="call-remote-video" style="${callKind === 'audio' ? 'height:86px;opacity:.2' : ''}"></video>
            <video id="localCallVideo" autoplay muted playsinline class="call-local-video" style="${callKind === 'audio' ? 'display:none' : ''}"></video>
          </div>
          ${sasBlockHtml}
          <div style="display:flex;gap:10px;justify-content:center;margin-top:16px;flex-wrap:wrap">
            <button type="button" class="btn btn-ghost btn-sm" id="btnToggleMic">${micMuted ? 'Unmute mic' : 'Mute mic'}</button>
            ${callKind === 'video' ? `<button type="button" class="btn btn-ghost btn-sm" id="btnToggleCam">${camOff ? 'Camera on' : 'Camera off'}</button>` : ''}
            <button type="button" class="btn btn-danger btn-sm" id="btnHangupCall">Hang up</button>
          </div>
        </div>
      `;

      const remEl = document.getElementById('remoteCallVideo') as HTMLVideoElement | null;
      const locEl = document.getElementById('localCallVideo') as HTMLVideoElement | null;
      if (remEl && remoteStream) remEl.srcObject = remoteStream;
      if (locEl && localStream) locEl.srcObject = localStream;

      document.getElementById('btnMarkCallSasVerified')?.addEventListener('click', () => {
        dtlsSasVerified = true;
        renderCallModal();
      });

      document.getElementById('btnToggleMic')?.addEventListener('click', () => {
        micMuted = !micMuted;
        localStream?.getAudioTracks().forEach((t) => {
          t.enabled = !micMuted;
        });
        const b = document.getElementById('btnToggleMic');
        if (b) b.textContent = micMuted ? 'Unmute mic' : 'Mute mic';
      });

      document.getElementById('btnToggleCam')?.addEventListener('click', () => {
        camOff = !camOff;
        localStream?.getVideoTracks().forEach((t) => {
          t.enabled = !camOff;
        });
        const b = document.getElementById('btnToggleCam');
        if (b) b.textContent = camOff ? 'Camera on' : 'Camera off';
      });

      document.getElementById('btnHangupCall')?.addEventListener('click', () =>
        void finishAndCloseCall(callConnectedAt > 0 ? 'completed' : 'missed', true)
      );
    }
  }

  function markCallConnected(): void {
    if (ringTimeoutId !== undefined) {
      window.clearTimeout(ringTimeoutId);
      ringTimeoutId = undefined;
    }
    if (callConnectedAt === 0) {
      callConnectedAt = Date.now();
    }
    callState = 'active';
    if (callTimerId !== undefined) window.clearInterval(callTimerId);
    callTimerId = window.setInterval(() => {
      const el = document.getElementById('callStatusTimer');
      if (el && callConnectedAt > 0) {
        el.textContent = formatDuration(Math.floor((Date.now() - callConnectedAt) / 1000));
      }
    }, 1000);
    void refreshDtlsSasFromSession();
  }

  async function createConfiguredPeerConnection(
    targetId: string,
    callId: string,
    recipJwk: CanonicalRsaPublicJwk
  ): Promise<RTCPeerConnection> {
    const iceServers = await fetchShortLivedIceServers();
    const connection = new RTCPeerConnection({ iceServers });
    remoteStream = new MediaStream();

    connection.ontrack = (ev) => {
      ev.streams[0]?.getTracks().forEach((t) => remoteStream?.addTrack(t));
      const remEl = document.getElementById('remoteCallVideo') as HTMLVideoElement | null;
      if (remEl && remoteStream) remEl.srcObject = remoteStream;
    };

    connection.onicecandidate = (ev) => {
      if (ev.candidate) {
        void sendEncryptedSignal(targetId, callId, 'ice', { candidate: ev.candidate.toJSON() }, recipJwk).catch(
          () => {}
        );
      }
    };

    connection.onconnectionstatechange = () => {
      if (connection.connectionState === 'connected') {
        markCallConnected();
      } else if (connection.connectionState === 'failed' || connection.connectionState === 'disconnected') {
        void finishAndCloseCall(callConnectedAt > 0 ? 'completed' : 'missed', false);
      }
    };

    return connection;
  }

  async function finishAndCloseCall(outcome: CallOutcome, notifyRemote: boolean): Promise<void> {
    const cid = activeCallId;
    const pid = peerUserId;
    const jwk = peerPublicJwk;
    const kind = callKind;
    const wasCaller = isCallerRole;
    const durationSec = callConnectedAt > 0 ? Math.floor((Date.now() - callConnectedAt) / 1000) : 0;

    clearTimersAndMedia();
    activeCallId = null;

    const summary =
      outcome === 'missed'
        ? 'Missed · unanswered'
        : outcome === 'declined'
          ? 'Declined'
          : `Duration · ${formatDuration(durationSec)}`;
    renderEndedCallModal(summary);

    if (notifyRemote && cid && pid && jwk) {
      await sendEncryptedSignal(pid, cid, 'hangup', { reason: outcome, duration: durationSec }, jwk).catch(() => {});
    }

    // Persist matching encrypted call timeline event once (by initiator or declining recipient)
    if (pid && jwk && (notifyRemote || (wasCaller && outcome === 'missed'))) {
      await persistEncryptedCallTimelineEvent(pid, jwk, durationSec, outcome, kind);
    }
  }

  async function startOutgoingCall(targetUserId: string, kind: CallMediaKind): Promise<void> {
    const own = deps.getOwnAuth();
    if (!own.authenticated || !own.mfaVerified || !own.privateKey || !own.publicJwk) {
      deps.onError('Unlock your private key on the Dashboard before starting an encrypted call.');
      return;
    }
    if (callState !== 'idle' && callState !== 'ended') {
      deps.onError('Only one active call is allowed at a time.');
      return;
    }
    fullReset();

    try {
      const peerInfo = await deps.lookupContactKey(targetUserId);
      localStream = await preflightAcquireMedia(kind);

      activeCallId = crypto.randomUUID();
      peerUserId = targetUserId;
      peerDisplayName = peerInfo.displayName;
      peerPublicJwk = peerInfo.publicJwk;
      callKind = kind;
      isCallerRole = true;
      callState = 'outgoing';

      await preparePrecomputedBye(targetUserId, activeCallId, peerInfo.publicJwk);
      pc = await createConfiguredPeerConnection(targetUserId, activeCallId, peerInfo.publicJwk);
      for (const track of localStream.getTracks()) {
        pc.addTrack(track, localStream);
      }

      renderCallModal();

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      localDtlsFingerprint = extractSdpDtlsFingerprint(pc.localDescription?.sdp);

      await sendEncryptedSignal(
        targetUserId,
        activeCallId,
        'offer',
        { sdp: pc.localDescription, kind },
        peerInfo.publicJwk
      );

      // 35s unanswered ring timeout -> missed call
      ringTimeoutId = window.setTimeout(() => {
        if (callState === 'outgoing') {
          void finishAndCloseCall('missed', true);
        }
      }, 35_000);
    } catch (err) {
      fullReset();
      deps.onError(err instanceof Error ? err.message : 'Unable to start call.');
    }
  }

  async function acceptIncomingCall(answerKind: CallMediaKind): Promise<void> {
    if (!incomingPendingOffer) return;
    const offerInfo = incomingPendingOffer;
    const own = deps.getOwnAuth();
    if (!own.privateKey || !own.publicJwk) {
      deps.onError('Unlock your private key on the Dashboard first to answer encrypted calls.');
      fullReset();
      return;
    }

    try {
      const peerInfo = await deps.lookupContactKey(offerInfo.fromId);
      localStream = await preflightAcquireMedia(answerKind);

      activeCallId = offerInfo.callId;
      peerUserId = offerInfo.fromId;
      peerDisplayName = offerInfo.fromName;
      peerPublicJwk = peerInfo.publicJwk;
      callKind = answerKind;
      isCallerRole = false;
      incomingPendingOffer = null;
      callState = 'active';

      await preparePrecomputedBye(offerInfo.fromId, offerInfo.callId, peerInfo.publicJwk);
      pc = await createConfiguredPeerConnection(offerInfo.fromId, offerInfo.callId, peerInfo.publicJwk);
      for (const track of localStream.getTracks()) {
        pc.addTrack(track, localStream);
      }

      await pc.setRemoteDescription(new RTCSessionDescription(offerInfo.sdp));
      remoteDtlsFingerprint = extractSdpDtlsFingerprint(offerInfo.sdp.sdp);

      for (const c of pendingIceQueue) {
        await pc.addIceCandidate(new RTCIceCandidate(c)).catch(() => {});
      }
      pendingIceQueue = [];

      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      localDtlsFingerprint = extractSdpDtlsFingerprint(pc.localDescription?.sdp);

      await sendEncryptedSignal(
        offerInfo.fromId,
        offerInfo.callId,
        'answer',
        { sdp: pc.localDescription, kind: answerKind },
        peerInfo.publicJwk
      );

      renderCallModal();
      await refreshDtlsSasFromSession();
    } catch (err) {
      fullReset();
      deps.onError(err instanceof Error ? err.message : 'Could not answer encrypted call.');
    }
  }

  async function declineIncomingCall(): Promise<void> {
    if (!incomingPendingOffer) {
      fullReset();
      return;
    }
    const targetId = incomingPendingOffer.fromId;
    const cid = incomingPendingOffer.callId;
    const kind = incomingPendingOffer.kind;
    peerDisplayName = incomingPendingOffer.fromName;
    incomingPendingOffer = null;

    try {
      const peerInfo = await deps.lookupContactKey(targetId);
      await sendEncryptedSignal(targetId, cid, 'hangup', { reason: 'declined', duration: 0 }, peerInfo.publicJwk);
      await persistEncryptedCallTimelineEvent(targetId, peerInfo.publicJwk, 0, 'declined', kind);
    } catch {
      // Ignore
    }
    renderEndedCallModal('Declined');
  }

  async function handleIncomingSignalRecord(s: IncomingSignalRecord): Promise<void> {
    if (s.id <= lastSignalId) return;
    lastSignalId = s.id;

    const own = deps.getOwnAuth();
    if (!own.privateKey) return;

    let parsed: any;
    try {
      const plain = await decryptCallSignalEnvelope(s, own.privateKey);
      parsed = JSON.parse(plain);
    } catch {
      return;
    }

    if (s.signal_type === 'offer') {
      // Simultaneous-call limit: auto-reject with busy hangup if already in a call
      if (callState === 'outgoing' || callState === 'incoming' || callState === 'active') {
        try {
          const peerInfo = await deps.lookupContactKey(s.from_id);
          await sendEncryptedSignal(s.from_id, s.call_id, 'hangup', { reason: 'declined', busy: true }, peerInfo.publicJwk);
        } catch {
          // Ignore
        }
        return;
      }

      if (endedDismissTimerId !== undefined) window.clearTimeout(endedDismissTimerId);
      activeCallId = s.call_id;
      peerUserId = s.from_id;
      peerDisplayName = s.from_name;
      incomingPendingOffer = {
        callId: s.call_id,
        fromId: s.from_id,
        fromName: s.from_name,
        fromUsername: s.from_username,
        sdp: parsed.sdp,
        kind: parsed.kind === 'video' ? 'video' : 'audio',
      };
      callState = 'incoming';
      renderCallModal();
      return;
    }

    if (s.signal_type === 'answer' && pc && s.call_id === activeCallId) {
      await pc.setRemoteDescription(new RTCSessionDescription(parsed.sdp));
      remoteDtlsFingerprint = extractSdpDtlsFingerprint(parsed.sdp?.sdp);
      for (const c of pendingIceQueue) {
        await pc.addIceCandidate(new RTCIceCandidate(c)).catch(() => {});
      }
      pendingIceQueue = [];
      callState = 'active';
      renderCallModal();
      await refreshDtlsSasFromSession();
      return;
    }

    if (s.signal_type === 'ice') {
      if (pc && pc.remoteDescription && s.call_id === activeCallId) {
        await pc.addIceCandidate(new RTCIceCandidate(parsed.candidate)).catch(() => {});
      } else if (s.call_id === activeCallId || s.call_id === incomingPendingOffer?.callId) {
        pendingIceQueue.push(parsed.candidate);
      }
      return;
    }

    if (s.signal_type === 'hangup') {
      if (s.call_id === activeCallId || s.call_id === incomingPendingOffer?.callId) {
        const reason: CallOutcome =
          parsed?.reason === 'declined'
            ? 'declined'
            : callConnectedAt > 0
              ? 'completed'
              : 'missed';
        const dur =
          typeof parsed?.duration === 'number'
            ? parsed.duration
            : callConnectedAt > 0
              ? Math.floor((Date.now() - callConnectedAt) / 1000)
              : 0;
        clearTimersAndMedia();
        activeCallId = null;
        incomingPendingOffer = null;
        renderEndedCallModal(
          reason === 'declined'
            ? 'Call declined'
            : reason === 'missed'
              ? 'Missed · unanswered'
              : `Duration · ${formatDuration(dur)}`
        );
        deps.onCallHistoryEvent();
      }
    }
  }

  function startSseSignalling(): void {
    if (sseSource || typeof EventSource === 'undefined') return;
    try {
      sseSource = new EventSource(`/api/calls?stream=1&since_id=${lastSignalId}`, {
        withCredentials: true,
      });
      sseSource.addEventListener('signal', (ev: MessageEvent) => {
        try {
          const sig = JSON.parse(ev.data) as IncomingSignalRecord;
          void handleIncomingSignalRecord(sig);
        } catch {
          // Ignore malformed SSE frame
        }
      });
      sseSource.onerror = () => {
        // Browser EventSource automatically reconnects with Last-Event-ID
      };
    } catch {
      sseSource = null;
    }
  }

  function stopSseSignalling(): void {
    if (sseSource) {
      sseSource.close();
      sseSource = null;
    }
  }

  async function pollIncomingSignals(): Promise<void> {
    const own = deps.getOwnAuth();
    if (!own.authenticated || !own.mfaVerified || !own.privateKey) {
      stopSseSignalling();
      return;
    }
    startSseSignalling();
    try {
      const res = await apiRequest<{ signals: IncomingSignalRecord[] }>(`/calls?since_id=${lastSignalId}`);
      for (const s of res?.signals || []) {
        await handleIncomingSignalRecord(s);
      }
    } catch {
      // Ignore transient poll errors
    }
  }

  return {
    startOutgoingCall,
    pollIncomingSignals,
    reset: () => {
      stopSseSignalling();
      fullReset();
    },
  };
}
