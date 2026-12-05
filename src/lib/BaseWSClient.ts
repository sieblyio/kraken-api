import { EventEmitter } from 'events';
import WebSocket from 'isomorphic-ws';

import {
  isMessageEvent,
  MessageEventLike,
} from '../types/websockets/ws-events.js';
import {
  WebsocketClientOptions,
  WSClientConfigurableOptions,
  WsEventInternalSrc,
} from '../types/websockets/ws-general.js';
import { WSTopic } from '../types/websockets/ws-subscriptions.js';
import { checkWebCryptoAPISupported } from './webCryptoAPI.js';
import { DefaultLogger } from './websocket/logger.js';
import {
  getNormalisedTopicRequests,
  safeTerminateWs,
  WSOperation,
  WSTopicRequest,
  WSTopicRequestOrStringTopic,
} from './websocket/websocket-util.js';
import { WsStore } from './websocket/WsStore.js';
import {
  WSConnectedResult,
  WsConnectionStateEnum,
} from './websocket/WsStore.types.js';

type UseTheExceptionEventInstead = never;

interface WSClientEventMap<WsKey extends string> {
  /** Connection opened. If this connection was previously opened and reconnected, expect the reconnected event instead */
  open: (evt: {
    wsKey: WsKey;
    event: any;
    wsUrl: string;
    ws: WebSocket;
  }) => void;

  /** Reconnecting a dropped connection */
  reconnecting: (evt: { wsKey: WsKey; event: any }) => void;

  /** Successfully reconnected a connection that dropped */
  reconnected: (evt: {
    wsKey: WsKey;
    event: any;
    wsUrl: string;
    ws: WebSocket;
  }) => void;

  /** Connection closed */
  close: (evt: { wsKey: WsKey; event: any }) => void;

  /** Received reply to websocket command (e.g. after subscribing to topics) */
  response: (response: any & { wsKey: WsKey }) => void;

  /** Received data for topic */
  message: (response: any & { wsKey: WsKey }) => void;

  /** Exception from ws client OR custom listeners (e.g. if you throw inside your event handler) */
  exception: (response: any & { wsKey: WsKey }) => void;

  /**
   * See for more information: https://github.com/tiagosiebler/bybit-api/issues/413
   * @deprecated Use the 'exception' event instead. The 'error' event had the unintended consequence of throwing an unhandled promise rejection.
   */
  error: UseTheExceptionEventInstead;

  /** Confirmation that a connection successfully authenticated */
  authenticated: (event: { wsKey: WsKey; event: any }) => void;
}

export interface EmittableEvent<
  TEventType extends
    keyof WSClientEventMap<string> = keyof WSClientEventMap<string>,
> {
  eventType:
    | TEventType
    | 'pong'
    | 'connectionReady' // tied to "requireConnectionReadyConfirmation";
    | 'connectionReadyForAuth'; // tied to specific events we need to wait for, before we can begin post-connect auth
  event: Parameters<WSClientEventMap<string>[TEventType]>[0];
  isWSAPIResponse?: boolean;
}

// Type safety for on and emit handlers: https://stackoverflow.com/a/61609010/880837
export interface BaseWebsocketClient<
  TWSKey extends string,
  TWSRequestEvent extends object,
> {
  on<U extends keyof WSClientEventMap<TWSKey>>(
    event: U,
    listener: WSClientEventMap<TWSKey>[U],
  ): this;

  emit<U extends keyof WSClientEventMap<TWSKey>>(
    event: U,
    ...args: Parameters<WSClientEventMap<TWSKey>[U]>
  ): boolean;
}

/**
 * A midflight WS request event (e.g. subscribe to these topics).
 *
 * - requestKey: unique identifier for this request, if available. Can be anything as a string.
 * - requestEvent: the raw request, as an object, that will be sent on the ws connection. This may contain multiple topics/requests in one object, if the exchange supports it.
 */
export interface MidflightWsRequestEvent<TEvent = object> {
  requestKey: string | number;
  requestEvent: TEvent;
}

/**
 * Appends wsKey and isWSAPIResponse to all events.
 * Some events are arrays, this handles that nested scenario too.
 */
function getFinalEmittable(
  emittable: EmittableEvent | EmittableEvent[],
  wsKey: any,
  isWSAPIResponse?: boolean,
): any {
  if (Array.isArray(emittable)) {
    return emittable.map((subEvent) =>
      getFinalEmittable(subEvent, wsKey, isWSAPIResponse),
    );
  }

  if (Array.isArray(emittable.event)) {
    // Some topics just emit an array.
    // This is consistent with how it was before the WS API upgrade:
    return emittable.event.map((subEvent) =>
      getFinalEmittable(subEvent, wsKey, isWSAPIResponse),
    );

    // const { event, ...others } = emittable;
    // return {
    //   ...others,
    //   event: event.map((subEvent) =>
    //     getFinalEmittable(subEvent, wsKey, isWSAPIResponse),
    //   ),
    // };
  }

  if (emittable.event) {
    return {
      ...emittable.event,
      wsKey: wsKey,
      isWSAPIResponse: !!isWSAPIResponse,
    };
  }

  return {
    ...emittable,
    wsKey: wsKey,
    isWSAPIResponse: !!isWSAPIResponse,
  };
}

// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging
export abstract class BaseWebsocketClient<
  TWSKey extends string,
  TWSRequestEvent extends object,
> extends EventEmitter {
  private wsStore: WsStore<TWSKey, WSTopicRequest<WSTopic>>;

  protected logger: DefaultLogger;

  protected options: WebsocketClientOptions;

  private wsApiRequestId: number = 0;

  private connectionAttempts = new Map<TWSKey, symbol>();

  private timeOffsetMs: number = 0;

  private WS_LOGGER_CATEGORY: object;

  constructor(
    options?: WSClientConfigurableOptions & { wsLoggerCategory: string },
    logger?: DefaultLogger,
  ) {
    super();

    this.logger = logger || DefaultLogger;

    this.WS_LOGGER_CATEGORY = {
      category: options?.wsLoggerCategory || 'WsClient',
    };

    this.wsStore = new WsStore(this.logger);

    this.options = {
      pongTimeout: 5000,
      pingInterval: 10000,
      reconnectTimeout: 500,
      recvWindow: 5000,

      // Requires a confirmation "response" from the ws connection before assuming it is ready
      requireConnectionReadyConfirmation: false,

      // Automatically auth after opening a connection?
      authPrivateConnectionsOnConnect: false,

      // Automatically include auth/sign/token with every WS request.
      // Automatically handled during getWsRequestEvents.
      authPrivateRequests: true,

      // Automatically re-auth WS API, if we were auth'd before and get reconnected
      reauthWSAPIOnReconnect: true,

      // Whether to use native heartbeats (depends on the exchange)
      useNativeHeartbeats: true,

      ...options,
    };

    // Check Web Crypto API support when credentials are provided and no custom sign function is used
    if (
      this.options.apiKey &&
      this.options.apiSecret &&
      !this.options.customSignMessageFn
    ) {
      checkWebCryptoAPISupported();
    }
  }

  /**
   * Return true if this wsKey connection should automatically authenticate immediately after connecting
   */
  protected abstract isAuthOnConnectWsKey(wsKey: TWSKey): boolean;

  protected abstract isCustomReconnectionNeeded(wsKey: TWSKey): boolean;

  protected abstract triggerCustomReconnectionWorkflow(
    wsKey: TWSKey,
  ): Promise<void>;

  protected abstract sendPingEvent(wsKey: TWSKey, ws: WebSocket): void;

  protected abstract sendPongEvent(wsKey: TWSKey, ws: WebSocket): void;

  protected abstract isWsPing(data: any): boolean;

  protected abstract isWsPong(data: any): boolean;

  protected abstract authPrivateConnectionsOnConnect(_wsKey: TWSKey): boolean;

  /**
   * Return the event sent to the server to trigger authentication. If the event requires waiting for another event first (e.g. a challenge), return 'waitForEvent' and the library will wait for that event before calling this method again.
   *
   * Usually only called once per connection, unless the connection drops/is reset.
   */
  protected abstract getWsAuthRequestEvent(
    wsKey: TWSKey,
    eventToAuth?: object,
  ): Promise<object | string | 'waitForEvent' | void>;

  protected abstract isPrivateTopicRequest(
    request: WSTopicRequest<WSTopic>,
    wsKey: TWSKey,
  ): boolean;

  /**
   * Returns a list of string events that can be individually sent upstream to complete subscribing/unsubscribing/etc to these topics
   */
  // protected abstract getWsOperationEventsForTopics(
  //   topics: WsTopicRequest<WSTopic>[],
  //   wsKey: TWSKey,
  //   operation: WsOperation,
  // ): Promise<string[]>;

  protected abstract getPrivateWSKeys(): TWSKey[];

  protected abstract getWsUrl(wsKey: TWSKey): Promise<string>;

  protected abstract getMaxTopicsPerSubscribeEvent(
    wsKey: TWSKey,
  ): number | null;

  /**
   * @returns one or more correctly structured request events for performing a operations over WS. This can vary per exchange spec.
   */
  protected abstract getWsRequestEvents(
    wsKey: TWSKey,
    operation: WSOperation,
    requests: WSTopicRequest<WSTopic>[],
  ): Promise<MidflightWsRequestEvent<TWSRequestEvent>[]>;

  /**
   * Abstraction called to sort ws events into emittable event types (response to a request, data update, etc)
   */
  protected abstract resolveEmittableEvents(
    wsKey: TWSKey,
    event: MessageEventLike,
  ): EmittableEvent[];

  /**
   * Request connection of all dependent (public & private) websockets, instead of waiting for automatic connection by library
   */
  protected abstract connectAll(): Promise<WSConnectedResult | undefined>[];

  protected isPrivateWsKey(wsKey: TWSKey): boolean {
    return this.getPrivateWSKeys().includes(wsKey);
  }

  /** Returns auto-incrementing request ID, used to track promise references for async requests */
  protected getNewRequestId(): number {
    return ++this.wsApiRequestId;
  }

  protected abstract sendWSAPIRequest(
    wsKey: TWSKey,
    operation: string,
    params?: any,
  ): Promise<unknown>;

  protected abstract sendWSAPIRequest(
    wsKey: TWSKey,
    channel: string,
    params: any,
  ): Promise<unknown>;

  public getTimeOffsetMs() {
    return this.timeOffsetMs;
  }

  public setTimeOffsetMs(newOffset: number) {
    this.timeOffsetMs = newOffset;
  }

  /**
   * Don't call directly! Use subscribe() instead!
   *
   * Subscribe to one or more topics on a WS connection (identified by WS Key).
   *
   * - Topics are automatically cached
   * - Connections are automatically opened, if not yet connected
   * - Authentication is automatically handled
   * - Topics are automatically resubscribed to, if something happens to the connection, unless you call unsubsribeTopicsForWsKey(topics, key).
   *
   * @param wsTopicRequests array of topics to subscribe to
   * @param wsKey ws key referring to the ws connection these topics should be subscribed on
   */
  protected async subscribeTopicsForWsKey(
    wsTopicRequests: WSTopicRequestOrStringTopic<WSTopic>[],
    wsKey: TWSKey,
  ) {
    const normalisedTopicRequests = getNormalisedTopicRequests(wsTopicRequests);

    // Store topics, so future automation (post-auth, post-reconnect) has everything needed to resubscribe automatically
    for (const topic of normalisedTopicRequests) {
      this.wsStore.addTopic(wsKey, topic);
    }

    const isConnected = this.wsStore.isConnectionState(
      wsKey,
      WsConnectionStateEnum.CONNECTED,
    );

    const isConnectionInProgress =
      this.wsStore.isConnectionAttemptInProgress(wsKey);

    // start connection process if it hasn't yet begun. Topics are automatically subscribed to on-connect
    if (!isConnected && !isConnectionInProgress) {
      return this.connect(wsKey);
    }

    // Subscribe should happen automatically once connected, nothing to do here after topics are added to wsStore.
    if (!isConnected) {
      /**
       * Are we in the process of connection? Nothing to send yet.
       */
      this.logger.trace(
        'WS not connected - requests queued for retry once connected.',
        {
          ...this.WS_LOGGER_CATEGORY,
          wsKey,
          wsTopicRequests,
        },
      );
      return isConnectionInProgress;
    }

    // We're connected. Check if auth is needed and if already authenticated
    const isPrivateConnection = this.isPrivateWsKey(wsKey);
    const isAuthenticated = this.wsStore.get(wsKey)?.isAuthenticated;
    if (isPrivateConnection && !isAuthenticated) {
      /**
       * If not authenticated yet and auth is required, don't request topics yet.
       *
       * Auth should already automatically be in progress, so no action needed from here. Topics will automatically subscribe post-auth success.
       */
      this.logger.trace(
        'WS connected but not authenticated yet - awaiting auth before subscribing',
      );
      return false;
    }

    // Finally, request subscription to topics if the connection is healthy and ready
    return this.requestSubscribeTopics(wsKey, normalisedTopicRequests);
  }

  protected observeSubscriptionPromise(
    wsKey: TWSKey,
    promise: Promise<unknown>,
  ): void {
    const attempt = this.connectionAttempts.get(wsKey);
    void promise.catch((error) => {
      // Closing clears the attempt. Connection failures clear it and report via parseWsError.
      if (
        attempt !== undefined &&
        this.connectionAttempts.get(wsKey) !== attempt
      ) {
        return;
      }

      this.emitInternalException(wsKey, error);
    });
  }

  protected async unsubscribeTopicsForWsKey(
    wsTopicRequests: WSTopicRequestOrStringTopic<WSTopic>[],
    wsKey: TWSKey,
  ): Promise<unknown> {
    const normalisedTopicRequests = getNormalisedTopicRequests(wsTopicRequests);

    // Store topics, so future automation (post-auth, post-reconnect) has everything needed to resubscribe automatically
    for (const topic of normalisedTopicRequests) {
      this.wsStore.deleteTopic(wsKey, topic);
    }

    const isConnected = this.wsStore.isConnectionState(
      wsKey,
      WsConnectionStateEnum.CONNECTED,
    );

    // If not connected, don't need to do anything.
    // Removing the topic from the store is enough to stop it from being resubscribed to on reconnect.
    if (!isConnected) {
      return;
    }

    // We're connected. Check if auth is needed and if already authenticated
    const isPrivateConnection = this.isPrivateWsKey(wsKey);
    const isAuthenticated = this.wsStore.get(wsKey)?.isAuthenticated;
    if (isPrivateConnection && !isAuthenticated) {
      /**
       * If not authenticated yet and auth is required, don't need to do anything.
       * We don't subscribe to topics until auth is complete anyway.
       */
      return;
    }

    // Finally, request subscription to topics if the connection is healthy and ready
    return this.requestUnsubscribeTopics(wsKey, normalisedTopicRequests);
  }

  /**
   * Splits topic requests into two groups, public & private topic requests
   */
  private sortTopicRequestsIntoPublicPrivate(
    wsTopicRequests: WSTopicRequest<WSTopic>[],
    wsKey: TWSKey,
  ): {
    publicReqs: WSTopicRequest<WSTopic>[];
    privateReqs: WSTopicRequest<WSTopic>[];
  } {
    const publicTopicRequests: WSTopicRequest<WSTopic>[] = [];
    const privateTopicRequests: WSTopicRequest<WSTopic>[] = [];

    for (const topic of wsTopicRequests) {
      if (this.isPrivateTopicRequest(topic, wsKey)) {
        privateTopicRequests.push(topic);
      } else {
        publicTopicRequests.push(topic);
      }
    }

    return {
      publicReqs: publicTopicRequests,
      privateReqs: privateTopicRequests,
    };
  }

  /** Get the WsStore that tracks websockets & topics */
  public getWsStore(): WsStore<TWSKey, WSTopicRequest<WSTopic>> {
    return this.wsStore;
  }

  public close(wsKey: TWSKey, force?: boolean) {
    this.logger.info('Closing connection', {
      ...this.WS_LOGGER_CATEGORY,
      wsKey,
    });
    this.setWsState(wsKey, WsConnectionStateEnum.CLOSING);
    this.clearTimers(wsKey);

    const error = new Error(
      `WS connection to "${wsKey}" was closed before it finished connecting or authenticating`,
    );
    this.rejectConnectionAttempt(wsKey, error);

    const ws = this.getWs(wsKey);
    if (!ws || ws.readyState === ws.CLOSED) {
      this.wsStore.rejectAllDeferredPromises(wsKey, error);
      this.onWsClose(undefined, wsKey);
      return;
    }
    // Preserve the existing close reason, even if a replacement starts before onclose.
    this.wsStore.rejectAllDeferredPromises(wsKey, 'disconnected');
    ws.close();
    if (force) {
      safeTerminateWs(ws, false);
    }
  }

  public closeAll(force?: boolean) {
    const keys = this.wsStore.getKeys();

    this.logger.info(`Closing all ws connections: ${keys}`);

    keys.forEach((key: TWSKey) => {
      this.close(key, force);
    });
  }

  public isConnected(wsKey: TWSKey): boolean {
    return this.wsStore.isConnectionState(
      wsKey,
      WsConnectionStateEnum.CONNECTED,
    );
  }

  /**
   * Request connection to a specific websocket, instead of waiting for automatic connection.
   */
  public async connect(
    wsKey: TWSKey,
    customUrl?: string | undefined,
    throwOnError?: boolean,
  ): Promise<WSConnectedResult | undefined> {
    // Keep the parameter for callers using the existing signature.
    void throwOnError;

    if (this.wsStore.isWsOpen(wsKey)) {
      this.logger.error(
        'Refused to connect to ws with existing active connection',
        { ...this.WS_LOGGER_CATEGORY, wsKey },
      );
      return { wsKey, ws: this.wsStore.getWs(wsKey)! };
    }

    const existing = this.wsStore.getConnectionInProgressPromise(wsKey);
    if (existing) {
      return existing.promise;
    }

    if (
      !this.wsStore.isConnectionState(
        wsKey,
        WsConnectionStateEnum.RECONNECTING,
      ) &&
      !this.wsStore.isConnectionState(wsKey, WsConnectionStateEnum.ERROR)
    ) {
      this.setWsState(wsKey, WsConnectionStateEnum.CONNECTING);
    }

    const attempt = Symbol(wsKey);
    this.connectionAttempts.set(wsKey, attempt);
    const deferred = this.wsStore.createConnectionInProgressPromise(
      wsKey,
      false,
    );

    // Return the shared promise immediately, even while URL resolution is pending.
    void this.startConnectionAttempt(wsKey, attempt, customUrl).catch((error) =>
      this.emitInternalException(wsKey, error),
    );

    return deferred.promise;
  }

  private async startConnectionAttempt(
    wsKey: TWSKey,
    attempt: symbol,
    customUrl?: string,
  ): Promise<void> {
    try {
      const url = customUrl || (await this.getWsUrl(wsKey));
      if (this.connectionAttempts.get(wsKey) !== attempt) {
        return;
      }
      const ws = this.connectToWsUrl(url, wsKey);
      this.wsStore.setWs(wsKey, ws);
    } catch (err) {
      if (this.connectionAttempts.get(wsKey) !== attempt) {
        return;
      }
      const error = err instanceof Error ? err : new Error(String(err));
      this.rejectConnectionAttempt(wsKey, error);
      this.wsStore.rejectAllDeferredPromises(wsKey, error);
      const canRetry = this.parseWsError('Connection failed', err, wsKey);
      if (canRetry) {
        this.reconnectWithDelay(wsKey, this.options.reconnectTimeout!);
      } else {
        this.logger.info(
          'Preventing retry due to error type to prevent deadlock',
        );
      }
    }
  }

  private emitInternalException(wsKey: TWSKey, error: unknown): void {
    try {
      this.emit('exception', { wsKey, error });
    } catch (listenerError) {
      this.logger.error('Exception in exception event listener', listenerError);
    }
  }

  private rejectConnectionAttempt(wsKey: TWSKey, error: Error): void {
    this.connectionAttempts.delete(wsKey);
    const state = this.wsStore.get(wsKey);
    if (state) {
      state.isAuthenticated = false;
    }
    this.wsStore.rejectDeferredPromise(
      wsKey,
      'CONNECTION_IN_PROGRESS',
      error,
      true,
    );
    this.wsStore.rejectDeferredPromise(
      wsKey,
      'AUTHENTICATION_IN_PROGRESS',
      error,
      true,
    );
  }

  private rejectAuthentication(wsKey: TWSKey, response: any): Error {
    const message = response?.message || response?.error || String(response);
    const error = Object.assign(
      new Error(`WS authentication failed for wsKey "${wsKey}": ${message}`),
      { response },
    );
    const state = this.wsStore.get(wsKey);
    if (state) {
      state.isAuthenticated = false;
    }
    this.wsStore.rejectDeferredPromise(
      wsKey,
      'AUTHENTICATION_IN_PROGRESS',
      error,
      true,
    );
    this.wsStore.rejectAllDeferredPromises(wsKey, error);
    return error;
  }

  private connectToWsUrl(url: string, wsKey: TWSKey): WebSocket {
    this.logger.trace(`Opening WS connection to URL: ${url}`, {
      ...this.WS_LOGGER_CATEGORY,
      wsKey,
    });

    const { protocols = [], ...wsOptions } = this.options.wsOptions || {};
    const ws: WebSocket & { wsKey?: string } = new WebSocket(
      url,
      protocols,
      wsOptions,
    );

    const attempt = this.connectionAttempts.get(wsKey);
    const isCurrent = () =>
      this.getWs(wsKey) === ws &&
      this.connectionAttempts.get(wsKey) === attempt;
    ws.onopen = (event: any) => {
      if (!isCurrent()) {
        ws.close();
        return;
      }
      void this.onWsOpen(event, wsKey, url, ws).catch((error) =>
        this.emitInternalException(wsKey, error),
      );
    };
    ws.onmessage = (event: any) => {
      if (isCurrent()) this.onWsMessage(event, wsKey, ws);
    };
    ws.onerror = (event: any) => {
      if (isCurrent()) this.parseWsError('WebSocket onWsError', event, wsKey);
    };
    ws.onclose = (event: any) => {
      if (
        isCurrent() ||
        (this.getWs(wsKey) === ws && !this.connectionAttempts.has(wsKey))
      ) {
        this.onWsClose(event, wsKey);
      }
    };

    //
    if (this.options.useNativeHeartbeats) {
      if (typeof ws.on === 'function') {
        ws.on('ping', (event: any) => {
          if (isCurrent()) this.onWsPing(event, wsKey, ws, 'frame');
        });
        ws.on('pong', (event: any) => {
          if (isCurrent()) this.onWsPong(event, wsKey, 'frame');
        });
      }
    }

    ws.wsKey = wsKey;

    return ws;
  }

  private parseWsError(context: string, error: any, wsKey: TWSKey): boolean {
    if (this.wsStore.isConnectionAttemptInProgress(wsKey)) {
      this.setWsState(wsKey, WsConnectionStateEnum.ERROR);
    }

    // Allow retry by default (in some places that call this). Prevent deadloop in hard failure (401)
    let canRetry = true;

    if (!error.message) {
      this.logger.error(`${context} due to unexpected error: `, error);
      this.emit('response', { ...error, wsKey });
      this.emit('exception', { ...error, wsKey });
      return canRetry;
    }

    switch (error.message) {
      case 'Unexpected server response: 401':
        this.logger.error(`${context} due to 401 authorization failure.`, {
          ...this.WS_LOGGER_CATEGORY,
          wsKey,
        });
        canRetry = false;
        break;

      default:
        if (error?.code === 'ENOTFOUND') {
          this.logger.error(
            `${context} due to lookup exception: "${
              error?.msg || error?.message || error
            }"`,
            {
              ...this.WS_LOGGER_CATEGORY,
              wsKey,
              error,
              connectionState: this.wsStore.getConnectionState(wsKey),
            },
          );
          canRetry = true;
          break;
        }

        if (error?.code === 401) {
          this.logger.error(`${context} due to 401 authorization failure.`, {
            ...this.WS_LOGGER_CATEGORY,
            wsKey,
          });
          canRetry = false;
          break;
        }

        if (
          this.wsStore.getConnectionState(wsKey) !==
          WsConnectionStateEnum.CLOSING
        ) {
          this.logger.error(
            `${context} due to unexpected response error: "${
              error?.msg || error?.message || error
            }"`,
            { ...this.WS_LOGGER_CATEGORY, wsKey, error },
          );

          canRetry = true;
        } else {
          this.logger.info(
            `${wsKey} socket forcefully closed. Will not reconnect.`,
          );
        }
        break;
    }

    this.emit('response', { ...error, wsKey });
    this.emit('exception', { ...error, wsKey });

    return canRetry;
  }

  /** Get a signature, build the auth request and send it */
  private async sendAuthRequest(
    wsKey: TWSKey,
    eventToAuth?: object,
  ): Promise<unknown> {
    const deferred = this.wsStore.createAuthenticationInProgressPromise(
      wsKey,
      false,
    );
    const isCurrent = () =>
      this.wsStore.getAuthenticationInProgressPromise(wsKey) === deferred;

    void (async () => {
      try {
        await this.assertIsConnected(wsKey);
        if (!isCurrent()) return;

        const request = await this.getWsAuthRequestEvent(wsKey, eventToAuth);
        if (!isCurrent()) return;

        if (!request) {
          this.wsStore.get(wsKey, true).isAuthenticated = true;
          this.wsStore.resolveDeferredPromise(
            wsKey,
            'AUTHENTICATION_IN_PROGRESS',
            undefined,
            true,
          );
          return;
        }
        if (request === 'waitForEvent') return;

        this.tryWsSend(
          wsKey,
          typeof request === 'string' ? request : JSON.stringify(request),
          true,
        );
      } catch (error) {
        if (isCurrent()) this.rejectAuthentication(wsKey, error);
      }
    })().catch((error) => this.emitInternalException(wsKey, error));

    return deferred.promise;
  }

  private reconnectWithDelay(wsKey: TWSKey, connectionDelayMs: number) {
    this.clearTimers(wsKey);

    if (!this.wsStore.isConnectionAttemptInProgress(wsKey)) {
      this.setWsState(wsKey, WsConnectionStateEnum.RECONNECTING);
    }

    this.logger.info('Reconnecting to websocket with delay...', {
      ...this.WS_LOGGER_CATEGORY,
      wsKey,
      connectionDelayMs,
    });

    if (this.wsStore.get(wsKey)?.activeReconnectTimer) {
      this.clearReconnectTimer(wsKey);
    }

    this.wsStore.get(wsKey, true).activeReconnectTimer = setTimeout(() => {
      this.clearReconnectTimer(wsKey);

      // Some streams need a specialist reconnection workflow.
      // E.g. the user data stream can't just be reconnected as is.
      if (this.isCustomReconnectionNeeded(wsKey)) {
        this.wsStore.delete(wsKey);

        void this.triggerCustomReconnectionWorkflow(wsKey).catch((error) =>
          this.emitInternalException(wsKey, error),
        );
        return;
      }

      this.logger.info('Reconnecting to websocket', {
        ...this.WS_LOGGER_CATEGORY,
        wsKey,
      });
      void this.connect(wsKey).catch((error) =>
        this.emitInternalException(wsKey, error),
      );
    }, connectionDelayMs);
  }

  private ping(wsKey: TWSKey) {
    if (this.wsStore.get(wsKey, true).activePongTimer) {
      return;
    }

    this.clearPongTimer(wsKey);

    this.logger.trace('Sending ping', { ...this.WS_LOGGER_CATEGORY, wsKey });
    const ws = this.wsStore.get(wsKey, true).ws;

    if (!ws) {
      this.logger.error(
        `Unable to send ping for wsKey "${wsKey}" - no connection found`,
      );
      return;
    }
    this.sendPingEvent(wsKey, ws);

    this.wsStore.get(wsKey, true).activePongTimer = setTimeout(
      () => this.executeReconnectableClose(wsKey, 'Pong timeout'),
      this.options.pongTimeout,
    );
  }

  /**
   * Closes a connection, if it's even open. If open, this will trigger a reconnect asynchronously.
   * If closed, trigger a reconnect immediately
   */
  protected executeReconnectableClose(wsKey: TWSKey, reason: string) {
    this.logger.info(`${reason} - closing socket to reconnect`, {
      ...this.WS_LOGGER_CATEGORY,
      wsKey,
      reason,
    });

    const wasOpen = this.wsStore.isWsOpen(wsKey);

    this.clearPingTimer(wsKey);
    this.clearPongTimer(wsKey);

    const ws = this.getWs(wsKey);
    const error = new Error(
      `WS connection to "${wsKey}" terminated: ${reason}`,
    );
    this.rejectConnectionAttempt(wsKey, error);
    this.wsStore.rejectAllDeferredPromises(
      wsKey,
      ws && ws.readyState !== ws.CLOSED
        ? 'connection lost, reconnecting'
        : error,
    );

    if (ws) {
      ws.close();
      safeTerminateWs(ws, false);
    }

    if (!wasOpen) {
      this.logger.info(
        `${reason} - socket already closed - trigger immediate reconnect`,
        {
          ...this.WS_LOGGER_CATEGORY,
          wsKey,
          reason,
        },
      );
      this.reconnectWithDelay(wsKey, this.options.reconnectTimeout);
    }
  }

  private clearTimers(wsKey: TWSKey) {
    this.clearPingTimer(wsKey);
    this.clearPongTimer(wsKey);
    this.clearReconnectTimer(wsKey);
  }

  // Send a ping at intervals
  private clearPingTimer(wsKey: TWSKey) {
    const wsState = this.wsStore.get(wsKey);
    if (wsState?.activePingTimer) {
      clearInterval(wsState.activePingTimer);
      wsState.activePingTimer = undefined;
    }
  }

  // Expect a pong within a time limit
  private clearPongTimer(wsKey: TWSKey) {
    const wsState = this.wsStore.get(wsKey);
    if (wsState?.activePongTimer) {
      clearTimeout(wsState.activePongTimer);
      wsState.activePongTimer = undefined;
      // this.logger.trace(`Cleared pong timeout for "${wsKey}"`);
    } else {
      // this.logger.trace(`No active pong timer for "${wsKey}"`);
    }
  }

  private clearReconnectTimer(wsKey: TWSKey) {
    const wsState = this.wsStore.get(wsKey);
    if (wsState?.activeReconnectTimer) {
      clearTimeout(wsState.activeReconnectTimer);
      wsState.activeReconnectTimer = undefined;
    }
  }

  /**
   * Returns a list of string events that can be individually sent upstream to complete subscribing/unsubscribing/etc to these topics
   *
   * If events are an object, these should be stringified (`return JSON.stringify(event);`)
   * Each event returned by this will be sent one at a time
   *
   * Events are automatically split into smaller batches, by this method, if needed.
   */
  protected async getWsOperationEventsForTopics(
    topics: WSTopicRequest<WSTopic>[],
    wsKey: TWSKey,
    operation: WSOperation,
  ): Promise<MidflightWsRequestEvent<TWSRequestEvent>[]> {
    if (!topics.length) {
      return [];
    }

    // Events that are ready to send (usually stringified JSON)
    const requestEvents: MidflightWsRequestEvent<TWSRequestEvent>[] = [];

    const maxTopicsPerEvent = this.getMaxTopicsPerSubscribeEvent(wsKey);
    if (
      maxTopicsPerEvent &&
      maxTopicsPerEvent !== null &&
      topics.length > maxTopicsPerEvent
    ) {
      for (let i = 0; i < topics.length; i += maxTopicsPerEvent) {
        const batch = topics.slice(i, i + maxTopicsPerEvent);
        const subscribeRequestEvents = await this.getWsRequestEvents(
          wsKey,
          operation,
          batch,
        );

        requestEvents.push(...subscribeRequestEvents);
      }

      return requestEvents;
    }

    const subscribeRequestEvents = await this.getWsRequestEvents(
      wsKey,
      operation,
      topics,
    );

    return subscribeRequestEvents;
  }

  /**
   * Simply builds and sends subscribe events for a list of topics for a ws key
   *
   * @private Use the `subscribe(topics)` or `subscribeTopicsForWsKey(topics, wsKey)` method to subscribe to topics. Send WS message to subscribe to topics.
   */
  private async requestSubscribeTopics(
    wsKey: TWSKey,
    wsTopicRequests: WSTopicRequest<WSTopic>[],
  ) {
    if (!wsTopicRequests.length) {
      return;
    }

    // Automatically splits requests into smaller batches, if needed
    const subscribeWsMessages = await this.getWsOperationEventsForTopics(
      wsTopicRequests,
      wsKey,
      'subscribe',
    );

    this.logger.trace(
      `Subscribing to ${wsTopicRequests.length} "${wsKey}" topics in ${subscribeWsMessages.length} batches.`, // Events: "${JSON.stringify(topics)}"
    );

    for (const midflightRequest of subscribeWsMessages) {
      const wsMessage = midflightRequest.requestEvent;

      this.logger.trace(
        `Sending batch via message: "${JSON.stringify(wsMessage)}", cached with key "${midflightRequest.requestKey}"`,
      );

      try {
        this.tryWsSend(wsKey, JSON.stringify(wsMessage), true);
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
      } catch (e) {
        throw e;
      }
    }

    this.logger.trace(
      `Finished subscribing to ${wsTopicRequests.length} "${wsKey}" topics in ${subscribeWsMessages.length} batches.`,
    );
  }

  /**
   * Simply builds and sends unsubscribe events for a list of topics for a ws key
   *
   * @private Use the `unsubscribe(topics)` method to unsubscribe from topics. Send WS message to unsubscribe from topics.
   */
  private async requestUnsubscribeTopics(
    wsKey: TWSKey,
    wsTopicRequests: WSTopicRequest<WSTopic>[],
  ) {
    if (!wsTopicRequests.length) {
      return;
    }

    const subscribeWsMessages = await this.getWsOperationEventsForTopics(
      wsTopicRequests,
      wsKey,
      'unsubscribe',
    );

    this.logger.trace(
      `Unsubscribing to ${wsTopicRequests.length} "${wsKey}" topics in ${subscribeWsMessages.length} batches. Events: "${JSON.stringify(wsTopicRequests)}"`,
    );

    for (const midflightRequest of subscribeWsMessages) {
      const wsMessage = midflightRequest.requestEvent;

      this.logger.trace(`Sending batch via message: "${wsMessage}"`);
      try {
        this.tryWsSend(wsKey, JSON.stringify(wsMessage));
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
      } catch (e) {
        throw e;
      }
    }

    this.logger.trace(
      `Finished unsubscribing to ${wsTopicRequests.length} "${wsKey}" topics in ${subscribeWsMessages.length} batches.`,
    );
  }

  /**
   * Try sending a string event on a WS connection (identified by the WS Key)
   */
  public tryWsSend(
    wsKey: TWSKey,
    wsMessage: string,
    throwExceptions?: boolean,
  ) {
    try {
      this.logger.trace('Sending upstream ws message: ', {
        ...this.WS_LOGGER_CATEGORY,
        wsMessage,
        wsKey,
      });
      if (!wsKey) {
        throw new Error(
          'Cannot send message due to no known websocket for this wsKey',
        );
      }
      const ws = this.getWs(wsKey);
      if (!ws) {
        throw new Error(
          `${wsKey} socket not connected yet, call "connectAll()" first then try again when the "open" event arrives`,
        );
      }
      ws.send(wsMessage);
    } catch (e) {
      this.logger.error('Failed to send WS message', {
        ...this.WS_LOGGER_CATEGORY,
        wsMessage,
        wsKey,
        exception: e,
      });
      if (throwExceptions) {
        throw e;
      }
    }
  }

  private async onWsOpen(
    event: WebSocket.Event,
    wsKey: TWSKey,
    url: string,
    ws: WebSocket,
  ) {
    const didReconnectSuccessfully =
      this.wsStore.isConnectionState(
        wsKey,
        WsConnectionStateEnum.RECONNECTING,
      ) || this.wsStore.isConnectionState(wsKey, WsConnectionStateEnum.ERROR);

    const isFreshConnectionAttempt = this.wsStore.isConnectionState(
      wsKey,
      WsConnectionStateEnum.CONNECTING,
    );

    if (isFreshConnectionAttempt) {
      this.logger.info('Websocket connected', {
        ...this.WS_LOGGER_CATEGORY,
        wsKey,
      });
      this.emit('open', { wsKey, event, wsUrl: url, ws });
    } else {
      this.logger.info('Websocket reconnected', {
        ...this.WS_LOGGER_CATEGORY,
        wsKey,
        didReconnectSuccessfully,
      });
      this.emit('reconnected', {
        wsKey,
        event,
        wsUrl: url,
        ws,
      });
    }

    if (this.getWs(wsKey) !== ws || !this.connectionAttempts.has(wsKey)) return;
    this.setWsState(wsKey, WsConnectionStateEnum.CONNECTED);

    this.logger.trace('Enabled ping timer', {
      ...this.WS_LOGGER_CATEGORY,
      wsKey,
    });

    this.wsStore.get(wsKey, true)!.activePingTimer = setInterval(
      () => this.ping(wsKey),
      this.options.pingInterval,
    );

    if (!this.options.requireConnectionReadyConfirmation) {
      return await this.onWsReadyForEvents(wsKey);
    } else {
      this.resolveConnectionInProgressPromise(wsKey);
    }

    this.wsStore.removeConnectingInProgressPromise(wsKey);
  }

  private resolveConnectionInProgressPromise(wsKey: TWSKey) {
    try {
      // Resolve & cleanup deferred "connection attempt in progress" promise
      const connectionInProgressPromise =
        this.wsStore.getConnectionInProgressPromise(wsKey);

      if (connectionInProgressPromise?.resolve) {
        connectionInProgressPromise.resolve({
          wsKey,
          ws: this.wsStore.getWs(wsKey)!,
        });
      }
    } catch (e) {
      this.logger.error(
        'Exception trying to resolve "connectionInProgress" promise',
        e,
      );
    }
  }

  /**
   * Called automatically once a connection is ready.
   * - Some exchanges are ready immediately after the connections open.
   * - Some exchanges send an event to confirm the connection is ready for us.
   *
   * This method is called to act when the connection is ready. Use `requireConnectionReadyConfirmation` to control how this is called.
   */
  private async onWsReadyForEvents(wsKey: TWSKey) {
    this.resolveConnectionInProgressPromise(wsKey);
    this.wsStore.removeConnectingInProgressPromise(wsKey);

    const ws = this.getWs(wsKey);
    // Some websockets require an auth packet to be sent after opening the connection
    if (this.authPrivateConnectionsOnConnect(wsKey)) {
      await this.assertIsAuthenticated(wsKey);
    }
    if (this.getWs(wsKey) !== ws || !this.connectionAttempts.has(wsKey)) return;

    // Reconnect to topics known before it connected
    const { privateReqs, publicReqs } = this.sortTopicRequestsIntoPublicPrivate(
      [...this.wsStore.getTopics(wsKey)],
      wsKey,
    );

    // Request sub to public topics, if any
    try {
      await this.requestSubscribeTopics(wsKey, publicReqs);
    } catch (e) {
      this.logger.error(
        `onWsOpen(): exception in public requestSubscribeTopics(${wsKey}): `,
        publicReqs,
        e,
      );
      this.emitInternalException(wsKey, e);
    }

    // Request sub to private topics, if auth on connect isn't needed
    if (!this.authPrivateConnectionsOnConnect(wsKey)) {
      try {
        await this.requestSubscribeTopics(wsKey, privateReqs);
      } catch (e) {
        this.logger.error(
          `onWsOpen(): exception in private requestSubscribeTopics(${wsKey}: `,
          privateReqs,
          e,
        );
        this.emitInternalException(wsKey, e);
      }
    }
  }

  /**
   * Handle subscription to private topics _after_ authentication successfully completes asynchronously.
   *
   * Only used for exchanges that require auth before sending private topic subscription requests
   */
  private onWsAuthenticated(
    wsKey: TWSKey,
    event: { isWSAPI?: boolean; WSAPIAuthChannel?: string },
  ) {
    const wsState = this.wsStore.get(wsKey, true);
    wsState.isAuthenticated = true;

    // Resolve & cleanup deferred "auth attempt in progress" promise
    try {
      const inProgressPromise =
        this.wsStore.getAuthenticationInProgressPromise(wsKey);

      if (inProgressPromise?.resolve) {
        inProgressPromise.resolve({
          wsKey,
          event,
          ws: wsState.ws!,
        });
      }
    } catch (e) {
      this.logger.error(
        'Exception trying to resolve "authenticationInProgress" promise',
        e,
      );
    }

    // Remove before continuing, in case there's more requests queued
    this.wsStore.removeAuthenticationInProgressPromise(wsKey);

    if (this.authPrivateConnectionsOnConnect(wsKey)) {
      const topics = [...this.wsStore.getTopics(wsKey)];
      const privateTopics = topics.filter((topic) =>
        this.isPrivateTopicRequest(topic, wsKey),
      );

      if (privateTopics.length) {
        void this.subscribeTopicsForWsKey(privateTopics, wsKey).catch((error) =>
          this.emitInternalException(wsKey, error),
        );
      }
    }

    if (event?.isWSAPI) {
      wsState.didAuthWSAPI = true;

      if (event?.WSAPIAuthChannel) {
        wsState.WSAPIAuthChannel = event.WSAPIAuthChannel;
      }
    }
  }

  private onWsPing(
    event: any,
    wsKey: TWSKey,
    ws: WebSocket,
    source: WsEventInternalSrc,
  ) {
    this.logger.trace(`Received PING ${source}`, {
      ...this.WS_LOGGER_CATEGORY,
      wsKey,
      event,
      source,
    });
    this.sendPongEvent(wsKey, ws);
  }

  private onWsPong(event: any, wsKey: TWSKey, source: WsEventInternalSrc) {
    this.logger.trace(`Received PONG ${source}`, {
      ...this.WS_LOGGER_CATEGORY,
      wsKey,
      event: (event as any)?.data,
      source,
    });
    // Necessary when native heartbeats are used
    this.clearPongTimer(wsKey);
    return;
  }

  private onWsMessage(event: unknown, wsKey: TWSKey, ws: WebSocket) {
    try {
      // console.log('onMessageRaw: ', (event as any).data);
      // any message can clear the pong timer - wouldn't get a message if the ws wasn't working
      this.clearPongTimer(wsKey);

      if (this.isWsPong(event)) {
        return this.onWsPong(event, wsKey, 'event');
      }

      if (this.isWsPing(event)) {
        return this.onWsPing(event, wsKey, ws, 'event');
      }

      if (isMessageEvent(event)) {
        const data = event.data;
        const dataType = event.type;

        const emittableEvents = this.resolveEmittableEvents(wsKey, event);

        if (!emittableEvents.length) {
          // console.log(`raw event: `, { data, dataType, emittableEvents });
          this.logger.error(
            'Unhandled/unrecognised ws event message - returned no emittable data',
            {
              ...this.WS_LOGGER_CATEGORY,
              message: data || 'no message',
              dataType,
              event,
              wsKey,
            },
          );

          return this.emit('message', { ...event, wsKey });
        }

        for (const emittable of emittableEvents) {
          if (this.isWsPong(emittable) || emittable.eventType === 'pong') {
            this.logger.trace('Received pong2', {
              ...this.WS_LOGGER_CATEGORY,
              wsKey,
              data,
            });
            continue;
          }

          this.logger.trace(
            'getFinalEmittable()->pre(): ',
            JSON.stringify(emittable),
          );
          const emittableFinalEvent = getFinalEmittable(
            emittable,
            wsKey,
            emittable.isWSAPIResponse,
          );

          if (emittable.eventType === 'connectionReady') {
            this.logger.trace(
              'Successfully connected - connection ready for events',
              {
                ...this.WS_LOGGER_CATEGORY,
                wsKey,
                emittable,
              },
            );

            const wsState = this.wsStore.get(wsKey);
            if (wsState && !this.authPrivateConnectionsOnConnect(wsKey)) {
              wsState.isAuthenticated = true;
            }

            this.emit('response', emittableFinalEvent);
            void this.onWsReadyForEvents(wsKey).catch((error) =>
              this.emitInternalException(wsKey, error),
            );
            continue;
          }

          // Not used for kraken. At least for spot, auth is included per req during subscribe
          if (emittable.eventType === 'connectionReadyForAuth') {
            this.logger.trace(
              'Ready for auth - requesting auth submission...',
              {
                ...this.WS_LOGGER_CATEGORY,
                wsKey,
              },
            );
            void this.sendAuthRequest(wsKey, emittable.event).catch((error) =>
              this.emitInternalException(wsKey, error),
            );
            continue;
          }

          // Not used for kraken. At least for spot, auth is included per req during subscribe
          if (emittable.eventType === 'authenticated') {
            this.logger.trace('Successfully authenticated', {
              ...this.WS_LOGGER_CATEGORY,
              wsKey,
              emittable,
            });
            this.emit(emittable.eventType, emittableFinalEvent);
            if (
              this.getWs(wsKey) === ws &&
              this.connectionAttempts.has(wsKey)
            ) {
              this.onWsAuthenticated(wsKey, emittable.event);
            }
            continue;
          }

          if (
            emittable.eventType === 'exception' &&
            this.wsStore.getAuthenticationInProgressPromise(wsKey)
          ) {
            this.rejectAuthentication(wsKey, emittable.event);
          }

          // Other event types are automatically emitted here
          this.logger.trace(
            `onWsMessage().emit(${emittable.eventType})`,
            emittableFinalEvent,
          );

          try {
            this.emit(emittable.eventType, emittableFinalEvent);
          } catch (e) {
            this.logger.error(
              `Exception in onWsMessage().emit(${emittable.eventType}) handler:`,
              e,
            );
          }
          // this.logger.trace(
          //   `onWsMessage().emit(${emittable.eventType}).done()`,
          //   emittableFinalEvent,
          // );
        }

        return;
      }

      this.logger.error(
        'Unhandled/unrecognised ws event message - unexpected message format',
        {
          ...this.WS_LOGGER_CATEGORY,
          message: event || 'no message',
          event,
          wsKey,
        },
      );
    } catch (e) {
      this.logger.error('Failed to parse ws event message', {
        ...this.WS_LOGGER_CATEGORY,
        error: e,
        event,
        wsKey,
      });
    }
  }

  private onWsClose(event: unknown, wsKey: TWSKey) {
    this.logger.info('Websocket connection closed', {
      ...this.WS_LOGGER_CATEGORY,
      wsKey,
    });

    const wsState = this.wsStore.get(wsKey, true);
    wsState.isAuthenticated = false;
    this.clearTimers(wsKey);
    this.rejectConnectionAttempt(
      wsKey,
      new Error(`WS connection to "${wsKey}" closed`),
    );

    const wsConnectionState = this.wsStore.getConnectionState(wsKey);

    if (wsConnectionState !== WsConnectionStateEnum.CLOSING) {
      // unintentional close, attempt recovery
      this.logger.trace(
        `onWsClose(${wsKey}): rejecting all deferred promises...`,
      );
      // clean up any pending promises for this connection
      this.getWsStore().rejectAllDeferredPromises(
        wsKey,
        'connection lost, reconnecting',
      );

      // this.clearTopicsPendingSubscriptions(wsKey, true, 'WS Closed');

      this.setWsState(wsKey, WsConnectionStateEnum.INITIAL);

      this.reconnectWithDelay(wsKey, this.options.reconnectTimeout!);
      this.emit('reconnecting', { wsKey, event });
    } else {
      // intentional close - clean up
      // clean up any pending promises for this connection
      this.logger.trace(
        `onWsClose(${wsKey}): rejecting all deferred promises...`,
      );
      this.getWsStore().rejectAllDeferredPromises(wsKey, 'disconnected');
      this.setWsState(wsKey, WsConnectionStateEnum.INITIAL);

      // This was an intentional close, delete all state for this connection, as if it never existed:
      this.wsStore.delete(wsKey);

      this.emit('close', { wsKey, event });
    }
  }

  private getWs(wsKey: TWSKey) {
    return this.wsStore.getWs(wsKey);
  }

  private setWsState(wsKey: TWSKey, state: WsConnectionStateEnum) {
    this.wsStore.setConnectionState(wsKey, state);
  }

  /**
   * Promise-driven method to assert that a ws has successfully connected (will await until connection is open)
   */
  protected async assertIsConnected(wsKey: TWSKey): Promise<unknown> {
    const isConnected = this.getWsStore().isConnectionState(
      wsKey,
      WsConnectionStateEnum.CONNECTED,
    );

    if (isConnected) {
      return true;
    }

    const inProgressPromise =
      this.getWsStore().getConnectionInProgressPromise(wsKey);

    // Already in progress? Await shared promise and retry
    if (inProgressPromise) {
      this.logger.trace('assertIsConnected(): awaiting...');
      await inProgressPromise.promise;
      this.logger.trace('assertIsConnected(): awaiting...connected!');
      return;
    }

    // Start connection, it should automatically store/return a promise.
    this.logger.trace('assertIsConnected(): connecting...');

    await this.connect(wsKey);

    this.logger.trace('assertIsConnected(): connecting...newly connected!');
  }

  /**
   * Promise-driven method to assert that a ws has been successfully authenticated (will await until auth is confirmed)
   */
  public async assertIsAuthenticated(wsKey: TWSKey): Promise<unknown> {
    const isConnected = this.getWsStore().isConnectionState(
      wsKey,
      WsConnectionStateEnum.CONNECTED,
    );

    if (!isConnected) {
      this.logger.trace('assertIsAuthenticated(): connecting...');
      await this.assertIsConnected(wsKey);
      if (
        !this.wsStore.isWsOpen(wsKey) ||
        !this.connectionAttempts.has(wsKey)
      ) {
        throw new Error(
          `WS connection to "${wsKey}" closed before authentication`,
        );
      }
    }

    const inProgressPromise =
      this.getWsStore().getAuthenticationInProgressPromise(wsKey);

    // Already in progress? Await shared promise and retry
    if (inProgressPromise) {
      this.logger.trace('assertIsAuthenticated(): awaiting...');
      await inProgressPromise.promise;
      this.logger.trace('assertIsAuthenticated(): authenticated!');
      return;
    }

    const isAuthenticated = this.wsStore.get(wsKey)?.isAuthenticated;
    if (isAuthenticated) {
      this.logger.trace('assertIsAuthenticated(): ok');
      return;
    }

    // Start authentication, it should automatically store/return a promise.
    this.logger.trace('assertIsAuthenticated(): authenticating...');

    await this.sendAuthRequest(wsKey);

    this.logger.trace('assertIsAuthenticated(): newly authenticated!');
  }
}
