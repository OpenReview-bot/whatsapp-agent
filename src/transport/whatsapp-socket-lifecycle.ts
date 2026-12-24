import { DisconnectReason, Browsers } from '@whiskeysockets/baileys';
import QRCode from 'qrcode';
import pino from 'pino';
import { describeErrorDetail, logEvent } from '../observability/safe-log';
import {
  MAX_QR_CYCLES,
  MAX_RECONNECT_ATTEMPTS,
  VALID_PINO_LEVELS,
  type WhatsAppSocketPort,
  classifyDisconnect,
} from './whatsapp-socket-types';
import { WhatsAppSocketEvents } from './whatsapp-socket-events';

/** Socket start, reconnect, connection handling and disconnect. */
export class WhatsAppSocketLifecycle extends WhatsAppSocketEvents {
  /**
   * #451: recycle a silent-dead socket — end the current generation and
   * reconnect through the normal start machinery, without flushing
   * credentials (FL-055: a post-pairing session must survive reconnects).
   * Only a connected or stuck-connecting socket may recycle; QR pairing,
   * terminal failure and explicit disconnects belong to the owner. Returns
   * false when a guard refuses, so the watchdog can count the attempt
   * without pretending a recycle happened.
   */
  async recycle(): Promise<boolean> {
    const state = this.currentState.state;
    if (state !== 'connected' && state !== 'connecting') return false;
    if (this.isExplicitlyClosed || this.pendingLogoutPurge ||
        this.uncertainTeardown || this.uncertainCredentialWrites) return false;
    if (this.activeStarts > 0 || this.activeTeardowns > 0) return false;
    if (state === 'connecting' && !this.sock) return false;
    logEvent('warn', 'whatsapp_socket_recycle', { state });
    await this.start(undefined, { viaReconnect: true, recycle: true });
    return true;
  }

  /**
   * Initializes and starts the WhatsApp socket connection with serialization mutex
   */
  async start(pairingPhoneNumber?: string, options?: { refresh?: boolean; viaReconnect?: boolean; recycle?: boolean }): Promise<void> {
    // A deliberate start (UI, pairing request) is a new pairing epoch: retry budgets reset.
    // Timer-driven restarts keep counting so WA-014's bounded budget can actually exhaust.
    if (!options?.viaReconnect) {
      this.reconnectAttempts = 0;
      this.qrCycleCount = 0;
    }
    const queuedGeneration = this.socketGeneration;
    this.activeStarts++;
    const priorMutex = this.startMutex;
    let releaseMutex!: () => void;
    this.startMutex = new Promise<void>((resolve) => { releaseMutex = resolve; });
    await priorMutex.catch((err) => {
      logEvent('warn', 'whatsapp_start_previous_failed', { error: describeErrorDetail(err) });
    });

    try {
      if ((options?.viaReconnect || this.isExplicitlyClosed) && queuedGeneration !== this.socketGeneration) return;
      await this.internalStart(pairingPhoneNumber, options);
    } finally {
      releaseMutex();
      this.activeStarts--;
      this.releaseSessionIfIdle();
    }
  }

  protected async internalStart(pairingPhoneNumber?: string, options?: { refresh?: boolean; viaReconnect?: boolean; recycle?: boolean }): Promise<void> {
    if (this.pendingLogoutPurge) {
      this.setState({ state: 'failed', error: 'Session logout cleanup is still pending' });
      return;
    }
    if (this.activeTeardowns) {
      this.setState({ state: 'failed', error: 'Previous transport shutdown is still pending; retry after shutdown' });
      return;
    }
    // #494: an invalid proxy config refuses the connection outright.
    // Connecting direct would silently defeat the owner's egress policy,
    // so the failure is terminal until the config is fixed or unset.
    if (this.egressProxyResolution.kind === 'invalid') {
      this.isConnecting = false;
      this.setState({
        state: 'failed',
        error: `Egress proxy configuration is invalid: ${this.egressProxyResolution.error}. Fix WA_EGRESS_PROXY_URL or unset it to restore direct egress; the socket will not connect directly while a proxy is configured.`,
      });
      return;
    }
    // #451: a watchdog recycle replaces a stuck-connecting socket instead of
    // deferring to it; unlike refresh it never clears credentials.
    if (this.isConnecting && !options?.refresh && !options?.recycle) return;
    const generation = ++this.socketGeneration;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.isExplicitlyClosed = false;

    try {
      this.ensureSessionOwnership();
    } catch (error) {
      this.isConnecting = false;
      this.setState({ state: 'failed', error: error instanceof Error ? error.message : 'Session ownership unavailable' });
      return;
    }

    if (pairingPhoneNumber) {
      this.pairingCodeRequestedNumber = pairingPhoneNumber.replace(/\D/g, '');
    } else if (options?.refresh || !pairingPhoneNumber) {
      this.pairingCodeRequestedNumber = null;
    }

    // Clean up any existing socket before reconnecting to prevent session conflicts
    if (this.sock) {
      await this.endCurrentSocket('whatsapp_socket_cleanup_failed');
      if (generation !== this.socketGeneration) return;
    }

    this.isConnecting = true;
    this.setState({ state: 'connecting', error: undefined });

    try {
      if (options?.viaReconnect && this.credentialWrites.size) {
        await Promise.allSettled(this.credentialWrites);
        if (generation !== this.socketGeneration) return;
      }
      if (this.uncertainTeardown || this.uncertainCredentialWrites) throw new Error('Previous WhatsApp transport shutdown or credential writes are uncertain; restart the owning runtime');
      if (this.credentialWrites.size) throw new Error('Previous session credential writes are pending; retry after they settle');
      const owner = this.ensureSessionOwnership();
      if (options?.refresh) {
        this.clearOwnedCredentials();
      }
      const { state, saveCreds, connect } = await this.loadSocket(owner.sessionDir, (write) => this.trackCredentialWrite(generation, write));

      // NOTE: We intentionally do NOT auto-flush credentials here based on `registered: false`.
      // After a successful QR scan, Baileys saves credentials with `me` populated but `registered: false`.
      // The `registered` flag is only set to `true` later, inside messages-recv.js after CB:success.
      // Auto-flushing on `me && !registered` wipes a valid post-pairing session and forces a new QR —
      // that is the exact login-loop bug. Session cleanup only happens on an explicit logout (401).

      // WA-013: a disconnect() or a newer start() that landed during the auth await
      // owns the lifecycle now; this older attempt must stop before touching the socket.
      if (generation !== this.socketGeneration) return;

      this.authState = state;
      const { version } = await this.versionProvider();
      if (generation !== this.socketGeneration) return;

      const requestedLevel = (process.env.BAILEYS_LOG_LEVEL ?? '').trim().toLowerCase();
      const logger = pino({ level: VALID_PINO_LEVELS.has(requestedLevel) ? requestedLevel : 'warn' });

      let sock: WhatsAppSocketPort;
      try {
        sock = connect({
          version,
          logger,
          printQRInTerminal: false,
          browser: Browsers.ubuntu('Chrome'),
          syncFullHistory: false,
          // #331: online_when_replying connects invisibly and only appears
          // around sends; always_online keeps the historical behavior.
          markOnlineOnConnect: this.presenceModeProvider?.() !== 'online_when_replying',
          connectTimeoutMs: 60_000,
          defaultQueryTimeoutMs: 60_000,
          // #494: the same agent serves the ws upgrade (agent) and media
          // upload/download (fetchAgent), so no Baileys egress path can
          // bypass the configured proxy.
          ...(this.egressProxyAgent ? { agent: this.egressProxyAgent, fetchAgent: this.egressProxyAgent } : {}),
          // #497: Baileys decrypts poll votes on receive only when getMessage
          // can return the poll creation message (its messageSecret). Serve
          // the raw cache first, then the durable poll store, so votes keep
          // decrypting after restarts and cache evictions.
          getMessage: async (key) => {
            if (!key?.id || !key.remoteJid) return undefined;
            const cached = this.rawMessages.get(this.quoteKey(key.remoteJid, key.id));
            if (cached?.message) return cached.message;
            if (!this.pollDecryptionContext) return undefined;
            try {
              const chatId = await this.canonicalizeJid(key.remoteJid, key.remoteJidAlt);
              const context = await this.pollDecryptionContext(chatId, key.id);
              return context ? { messageContextInfo: { messageSecret: context.secret } } : undefined;
            } catch {
              return undefined;
            }
          }
        });
      } catch (error) {
        this.uncertainTeardown = true;
        throw error;
      }
      // A factory may synchronously re-enter disconnect(). Never attach or leak
      // a socket whose generation lost ownership during construction.
      if (!this.adoptSocket(sock, generation)) {
        await this.retireSocket(sock, 'whatsapp_stale_socket_cleanup_failed');
        return;
      }

      this.attachConnectionHandlers(sock, generation, saveCreds);
      this.attachReceiptHandlers(sock, generation);
      this.attachSocketEventHandlers(sock, generation);
      this.attachMessageHandlers(sock, generation);
    } catch (err: unknown) {
      if (generation !== this.socketGeneration) return;
      this.isConnecting = false;
      if (!this.sock && !this.uncertainTeardown && !this.uncertainCredentialWrites) {
        this.isExplicitlyClosed = true;
        this.authState = null;
      }
      this.setState({ state: 'failed', error: err instanceof Error ? err.message : String(err) });
    }
  }

  /** Credential flushes and connection lifecycle for one socket generation. */
  protected attachConnectionHandlers(sock: WhatsAppSocketPort, generation: number, saveCreds: () => Promise<void>): void {
    // WA-013: credential writes flush only while this socket generation is current.
    sock.ev.on('creds.update', async () => {
      if (generation !== this.socketGeneration) return;
      try {
        await saveCreds();
      } catch (err) {
        logEvent('error', 'whatsapp_credentials_save_failed', { error: describeErrorDetail(err) });
      }
    });

    sock.ev.on('connection.update', async (update) => {
      if (generation !== this.socketGeneration) return;
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        this.isConnecting = false;
        const socket = this.sock;
        if (socket && this.pairingCodeRequestedNumber && !socket.authState?.creds?.registered) {
          try {
            const code = await socket.requestPairingCode(this.pairingCodeRequestedNumber);
            if (generation !== this.socketGeneration || this.sock !== socket) return;
            this.setState({
              state: 'pairing_code_ready',
              pairingCode: code,
              qrDataUrl: undefined,
              error: undefined
            });
          } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            this.setState({ error: `Failed to request pairing code: ${msg}` });
          }
        } else {
          try {
            const dataUrl = await QRCode.toDataURL(qr, { margin: 2, scale: 6 });
            if (generation !== this.socketGeneration || this.sock !== socket) return;
            this.pairingQr = qr;
            this.setState({
              state: 'qr_ready',
              qrDataUrl: dataUrl,
              pairingCode: undefined,
              error: undefined // Clear any transient reconnect error once fresh QR is ready
            });
          } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            this.setState({ error: `Failed to render QR code: ${msg}` });
          }
        }
      }

      if (connection === 'open') {
        if (this.reconnectTimer) {
          clearTimeout(this.reconnectTimer);
          this.reconnectTimer = null;
        }
        this.reconnectAttempts = 0;
        this.qrCycleCount = 0;
        this.isConnecting = false;
        const user = this.sock?.user;
        this.setState({
          state: 'connected',
          qrDataUrl: undefined,
          pairingCode: undefined,
          error: undefined,
          connectedUser: user
            ? {
                id: user.id,
                name: user.name,
                phone: user.id.split(':')[0] || user.id.split('@')[0]
              }
            : undefined
        });
      }

      if (connection === 'close') {
        this.isConnecting = false;
        if (this.isExplicitlyClosed) {
          this.setState({
            state: 'disconnected',
            error: undefined,
            qrDataUrl: undefined,
            pairingCode: undefined
          });
          return;
        }

        const error = lastDisconnect?.error;
        const output = error && 'output' in error ? error.output : undefined;
        const statusCode = output && typeof output === 'object' && 'statusCode' in output &&
          typeof output.statusCode === 'number' ? output.statusCode : undefined;
        const kind = classifyDisconnect(statusCode);

        // WA-014: terminal codes never auto-retry - evading provider restrictions is not allowed.
        if (statusCode === DisconnectReason.loggedOut) {
          this.pendingLogoutPurge = true;
          await this.disconnect();
          return;
        }
        if (kind === 'terminal') {
          this.setState({
            state: 'failed',
            error: `Connection terminated (${statusCode ?? 'unknown'}). Owner action required: review the session and reconnect manually.`
          });
          return;
        }

        if (kind === 'qr_cycle') {
          // During QR pairing, 408 (timeout), 500, and 515 are routine cycling events.
          this.qrCycleCount++;
          if (this.qrCycleCount > MAX_QR_CYCLES) {
            this.setState({
              state: 'failed',
              error: `Pairing did not complete: QR restart budget exhausted after ${MAX_QR_CYCLES} cycles. Owner action required to pair again.`
            });
            return;
          }
          this.setState({ state: 'connecting', error: undefined });
          this.scheduleReconnect(generation, this.reconnectDelays.baseMs * 3);
          return;
        }

        // transient: bounded retry with exponential backoff
        this.reconnectAttempts++;
        if (this.reconnectAttempts > MAX_RECONNECT_ATTEMPTS) {
          this.setState({
            state: 'failed',
            error: `Reconnect budget exhausted after ${MAX_RECONNECT_ATTEMPTS} attempts (last disconnect code ${statusCode ?? 'unknown'}). Owner action required.`
          });
          return;
        }
        const { baseMs, maxMs } = this.reconnectDelays;
        const maxBackoff = Math.min(baseMs * 2 * Math.pow(1.5, this.reconnectAttempts), maxMs);
        const backoff = Math.floor(baseMs + Math.random() * Math.max(1, maxBackoff - baseMs));
        this.setState({
          state: 'connecting',
          error: `Connection lost. Reconnecting in ${Math.max(1, Math.round(backoff / 1000))}s...`
        });
        this.scheduleReconnect(generation, backoff);
      }
    });
  }

  /**
   * WA-013/WA-014: schedules a restart owned by the socket generation that closed. If the
   * generation moved on (disconnect() or a manual start() landed first), the timer is inert.
   */
  protected scheduleReconnect(generation: number, delayMs: number): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
    }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (generation !== this.socketGeneration) return;
      void this.start(this.pairingCodeRequestedNumber || undefined, { viaReconnect: true });
    }, delayMs);
  }

  /**
   * Disconnects the socket
   */
  async disconnect(clearSession: boolean = false): Promise<void> {
    // A non-owner cannot remove credentials even if it never started a socket.
    if (clearSession) this.ensureSessionOwnership();
    const generation = ++this.socketGeneration;
    this.isExplicitlyClosed = true;
    this.activeTeardowns++;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    try {
      await this.endCurrentSocket('whatsapp_socket_disconnect_failed');
      if (generation !== this.socketGeneration) {
        if (clearSession) throw new Error('Session cleanup superseded by a newer lifecycle request');
        return;
      }
      this.isConnecting = false;
      if (clearSession) {
        if (this.activeStarts || this.activeTeardowns !== 1 || this.credentialWrites.size || this.uncertainTeardown || this.uncertainCredentialWrites) {
          throw new Error('Session cleanup is unsafe while transport shutdown or credential writes are pending; retry after shutdown');
        }
        this.clearOwnedCredentials();
      }
      const uncertain = this.uncertainTeardown || this.uncertainCredentialWrites;
      this.setState({
        state: uncertain ? 'failed' : 'disconnected',
        error: uncertain ? 'Previous WhatsApp transport shutdown or credential writes are uncertain; restart the owning runtime' : undefined,
        qrDataUrl: undefined,
        pairingCode: undefined
      });
    } catch (error) {
      if (generation === this.socketGeneration) {
        this.isConnecting = false;
        this.setState({ state: 'failed', error: error instanceof Error ? error.message : 'Session shutdown failed', qrDataUrl: undefined, pairingCode: undefined });
      }
      throw error;
    } finally {
      this.activeTeardowns--;
      this.releaseSessionIfIdle();
    }
  }
}
