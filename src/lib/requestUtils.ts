/**
 * Used to switch how authentication/requests work under the hood
 */
export const REST_CLIENT_TYPE_ENUM = {
  /** Spot */
  main: 'main',
  /** Futures */
  derivatives: 'derivatives',
  /** Institutional */
  institutional: 'institutional',
  /** Partner */
  partner: 'partner',
  /** Affiliate reporting */
  affiliate: 'affiliate',
} as const;

export type RestClientType =
  (typeof REST_CLIENT_TYPE_ENUM)[keyof typeof REST_CLIENT_TYPE_ENUM];

const krakenURLMap = {
  [REST_CLIENT_TYPE_ENUM.main]: 'https://api.kraken.com',
  [REST_CLIENT_TYPE_ENUM.derivatives]: 'https://futures.kraken.com',
  [REST_CLIENT_TYPE_ENUM.institutional]: 'https://api.kraken.com',
  [REST_CLIENT_TYPE_ENUM.partner]: 'https://embed.kraken.com',
  [REST_CLIENT_TYPE_ENUM.affiliate]: 'https://api.kraken.com',
} as const;

/**
 * Kraken decommissioned demo-futures.kraken.com at 13:00 UTC on 14 July 2026.
 * No replacement demo host exists, and Spot never had a testnet.
 */
export const KRAKEN_FUTURES_TESTNET_RETIRED_ERROR =
  'Kraken retired its Futures demo (testnet) environment on 14 July 2026, so testnet is no longer available. See https://support.kraken.com/articles/360024809011-api-testing-environment-derivatives';

export interface CustomFetchRequestInit {
  method: string;
  headers: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}

export interface CustomFetchResponse {
  status: number;
  statusText: string;
  headers: { forEach(callback: (value: string, key: string) => void): void };
  text(): Promise<string>;
}

export type CustomFetch = (
  url: string,
  init: CustomFetchRequestInit,
) => Promise<CustomFetchResponse>;

// --- BEGIN shared customFetchFn transport ---
/**
 * Shared custom fetch transport skeleton. Keep this block identical across Siebly SDKs so a fix can be copied everywhere.
 *
 * Requires `CustomFetchRequestInit` and `CustomFetchResponse` in scope.
 * URL building, content-type defaults and non-2xx handling stay in each SDK.
 */
export const CUSTOM_FETCH_FN_UNSUPPORTED_BODY_ERROR =
  'customFetchFn does not support binary/multipart request bodies; use the default axios transport for this endpoint';

const CUSTOM_FETCH_FN_UNSUPPORTED_TAGS = [
  '[object ArrayBuffer]',
  '[object SharedArrayBuffer]',
  '[object Blob]',
  '[object File]',
  '[object FormData]',
];

/**
 * Reject binary, multipart and stream values, including nested values.
 * Call it on the original params before signing, and again on the final body.
 */
export function assertCustomFetchFnParamsSupported(
  value: unknown,
  seen = new WeakSet<object>(),
): void {
  if (value === null || typeof value !== 'object' || seen.has(value)) {
    return;
  }
  const candidate = value as Record<string | symbol, unknown>;
  if (
    ArrayBuffer.isView(value) ||
    CUSTOM_FETCH_FN_UNSUPPORTED_TAGS.includes(
      Object.prototype.toString.call(value),
    ) ||
    typeof candidate.pipe === 'function' ||
    typeof candidate.getReader === 'function' ||
    typeof candidate[Symbol.asyncIterator] === 'function'
  ) {
    throw new Error(CUSTOM_FETCH_FN_UNSUPPORTED_BODY_ERROR);
  }
  seen.add(value);
  for (const nestedValue of Object.values(value)) {
    assertCustomFetchFnParamsSupported(nestedValue, seen);
  }
}

export interface CustomFetchFnRequest {
  /** Final request URL, including any query string. */
  url: string;
  method?: string;
  headers?: object | null;
  data?: unknown;
  timeout?: number;
}

export interface CustomFetchFnResult {
  data: any;
  status: number;
  statusText: string;
  headers: Record<string, string>;
}

/**
 * Send one request through a fetch-compatible function and return an axios-like response.
 * Errors thrown by fetchFn are not caught. Non-2xx responses are returned, not thrown.
 */
export async function sendCustomFetchFn(
  fetchFn: (
    url: string,
    init: CustomFetchRequestInit,
  ) => Promise<CustomFetchResponse>,
  request: CustomFetchFnRequest,
): Promise<CustomFetchFnResult> {
  assertCustomFetchFnParamsSupported(request.data);

  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(request.headers || {})) {
    if (value !== undefined && value !== null && value !== false) {
      headers[key] = String(value);
    }
  }
  const headerKeys = Object.keys(headers);
  const contentTypeKey = headerKeys.find(
    (key) => key.toLowerCase() === 'content-type',
  );
  if (
    contentTypeKey &&
    headers[contentTypeKey].toLowerCase().includes('multipart/')
  ) {
    throw new Error(CUSTOM_FETCH_FN_UNSUPPORTED_BODY_ERROR);
  }
  if (!headerKeys.some((key) => key.toLowerCase() === 'accept')) {
    headers.Accept = 'application/json, text/plain, */*';
  }

  const init: CustomFetchRequestInit = {
    method: String(request.method || 'GET').toUpperCase(),
    headers,
  };
  if (request.data !== undefined && request.data !== null) {
    init.body =
      typeof request.data === 'string'
        ? request.data
        : JSON.stringify(request.data);
  }
  if (
    request.timeout &&
    typeof AbortSignal !== 'undefined' &&
    typeof AbortSignal.timeout === 'function'
  ) {
    init.signal = AbortSignal.timeout(request.timeout);
  }

  const response = await fetchFn(request.url, init);
  const responseText = await response.text();
  let responseData: any = responseText;
  try {
    responseData = JSON.parse(responseText);
  } catch {
    // Keep non-JSON bodies as text, as axios does.
  }
  const responseHeaders: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    responseHeaders[key.toLowerCase()] = value;
  });
  return {
    data: responseData,
    status: response.status,
    statusText: response.statusText,
    headers: responseHeaders,
  };
}
// --- END shared customFetchFn transport ---

export interface RestClientOptions {
  /** Your API key */
  apiKey?: string;

  /** Your API secret */
  apiSecret?: string;

  /**
   * Kraken retired the Futures demo (testnet) environment on 14 July 2026.
   * There is no replacement demo host, and Spot never had a testnet.
   *
   * Setting this to `true` throws. The live environment is used when it is omitted or `false`.
   *
   * See https://support.kraken.com/articles/360024809011-api-testing-environment-derivatives
   */
  testnet?: boolean;

  /**
   * Use an OAuth2 Bearer token instead of API key signing for private requests. For guidance refer to: https://github.com/sieblyio/kucoin-api/issues/2
   */
  apiAccessToken?: string;

  /** Default: false. If true, we'll throw errors if any params are undefined */
  strictParamValidation?: boolean;

  /**
   * Optionally override API protocol + domain
   * e.g baseUrl: 'https://api.kraken.com'
   **/
  baseUrl?: string;

  /**
   * Default: true. Whether to post-process request exceptions (and throw them).
   * Setting false returns raw errors, which may contain credentials; do not log them directly.
   */
  parseExceptions?: boolean;

  customTimestampFn?: () => number;

  /**
   * Enable keep alive for REST API requests (via axios).
   */
  keepAlive?: boolean;

  /**
   * When using HTTP KeepAlive, how often to send TCP KeepAlive packets over sockets being kept alive. Default = 1000.
   * Only relevant if keepAlive is set to true.
   * Default: 1000 (defaults comes from https agent)
   */
  keepAliveMsecs?: number;

  /**
   * Allows you to provide a custom "signMessage" function, e.g. to use node's much faster createHmac method
   *
   * Look in the examples folder for a demonstration on using node's createHmac instead.
   */
  customSignMessageFn?: (message: string, secret: string) => Promise<string>;

  /**
   * Set customFetchFn to use native fetch or a fetch-compatible wrapper instead of axios
   * (e.g. a Workers fetcher adding an AbortSignal or cache: 'no-store'). Default: axios.
   * Axios-only settings (networkOptions, adapters, agents, interceptors) are ignored,
   * except timeout, which uses AbortSignal.timeout() when available.
   */
  customFetchFn?: (
    url: string,
    init: CustomFetchRequestInit,
  ) => Promise<CustomFetchResponse>;
}

/** Copy diagnostic data without retaining credentials or live request objects. */
export function redactErrorData(value: any, seen = new WeakSet<object>()): any {
  if (typeof value === 'function') {
    return undefined;
  }
  if (!value || typeof value !== 'object') {
    return value;
  }
  if (seen.has(value)) {
    return 'omittedFromError';
  }
  seen.add(value);

  const result = Array.isArray(value)
    ? value.map((item) => redactErrorData(item, seen))
    : Object.fromEntries(
        Object.entries(value).map(([key, item]) => [
          key,
          /^(apikey|apisecret|apipassphrase|apiaccesstoken|apisign|apinonce|authent|authorization|proxyauthorization|auth|cookie|setcookie|nonce|otp|token|accesstoken|refreshtoken|password|passphrase|secret|signature|sign)$/i.test(
            key.replace(/[-_]/g, ''),
          )
            ? 'omittedFromError'
            : redactErrorData(item, seen),
        ]),
      );

  seen.delete(value);
  return result;
}

export function serializeParams<T extends Record<string, any> | undefined = {}>(
  params: T,
  strict_validation: boolean | undefined,
  encodeValues: boolean,
  prefixWith: string,
  repeatArrayValuesAsKVPairs: boolean,
): string {
  if (!params) {
    return '';
  }

  const queryString = Object.keys(params)
    .sort()
    .map((key) => {
      const value = params[key];
      if (strict_validation === true && typeof value === 'undefined') {
        throw new Error(
          'Failed to sign API request due to undefined parameter',
        );
      }

      if (repeatArrayValuesAsKVPairs && Array.isArray(value)) {
        const values = value.map((subValue) => {
          const encodedValue = encodeValues
            ? encodeURIComponent(subValue)
            : subValue;
          return `${key}=${encodedValue}`;
        });

        return values.join('&');
      }
      const encodedValue = encodeValues ? encodeURIComponent(value) : value;
      return `${key}=${encodedValue}`;
    })
    .join('&');

  // Only prefix if there's a value
  return queryString ? prefixWith + queryString : queryString;
}

export const APIIDMainKey = 'broker';
export const APIIDMain = 'AA56 N84G TOOP ELJQ';

export function isEmptyObject(obj: any, acceptStringIfNotEmpty: boolean) {
  if (obj && acceptStringIfNotEmpty && typeof obj === 'string') {
    return false;
  }
  if (!obj || typeof obj !== 'object') {
    return true;
  }
  for (const _i in obj) {
    return false;
  }
  return true;
}

export function getRestBaseUrl(
  restClientOptions: RestClientOptions,
  restClientType: RestClientType,
): string {
  if (restClientOptions.testnet) {
    throw new Error(KRAKEN_FUTURES_TESTNET_RETIRED_ERROR);
  }

  if (restClientOptions.baseUrl) {
    return restClientOptions.baseUrl;
  }

  return krakenURLMap[restClientType];
}
