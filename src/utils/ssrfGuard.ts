import axios, { AxiosRequestConfig, AxiosResponse } from 'axios';
import dns from 'dns';
import net from 'net';

/**
 * Error raised when an outbound URL is refused by the SSRF guard
 */
export class SsrfError extends Error {
    statusCode: number;

    constructor(message: string) {
        super(message);
        this.name = 'SsrfError';
        this.statusCode = 400;
    }
}

export type SsrfGuardOptions = {
    /**
     * Origins configured by the operator (own endpoint...) that bypass the address check
     */
    trustedOrigins?: string[];
    /**
     * True when the request leaves through a forward proxy that resolves names itself
     */
    proxied?: boolean;
};

type Range = { bytes: number[]; prefix: number };

const MAX_REDIRECTS = 5;
const REDIRECT_STATUS = [301, 302, 303, 307, 308];

const BLOCKED_V4: Range[] = [
    { bytes: [0, 0, 0, 0], prefix: 8 },
    { bytes: [10, 0, 0, 0], prefix: 8 },
    { bytes: [100, 64, 0, 0], prefix: 10 },
    { bytes: [127, 0, 0, 0], prefix: 8 },
    { bytes: [169, 254, 0, 0], prefix: 16 },
    { bytes: [172, 16, 0, 0], prefix: 12 },
    { bytes: [192, 168, 0, 0], prefix: 16 },
    { bytes: [224, 0, 0, 0], prefix: 3 },
];

const BLOCKED_V6: Range[] = [
    { bytes: [0xfc, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], prefix: 7 },
    { bytes: [0xfe, 0x80, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], prefix: 10 },
    { bytes: [0xff, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], prefix: 8 },
];

const EMBEDDED_V4: { range: Range; offset: number }[] = [
    {
        range: {
            bytes: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 0, 0, 0, 0],
            prefix: 96,
        },
        offset: 12,
    },
    {
        range: {
            bytes: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
            prefix: 96,
        },
        offset: 12,
    },
    {
        range: {
            bytes: [0, 0x64, 0xff, 0x9b, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
            prefix: 96,
        },
        offset: 12,
    },
    {
        range: {
            bytes: [0x20, 0x02, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
            prefix: 16,
        },
        offset: 2,
    },
];

const parseIPv4 = (ip: string): number[] | null => {
    const parts = ip.split('.');
    if (parts.length !== 4 || parts.some((p) => !/^\d{1,3}$/.test(p))) {
        return null;
    }
    const bytes = parts.map(Number);
    return bytes.every((b) => b <= 255) ? bytes : null;
};

const parseIPv6 = (ip: string): number[] | null => {
    let address = ip.split('%')[0];
    const lastColon = address.lastIndexOf(':');
    const tail = address.slice(lastColon + 1);
    if (tail.includes('.')) {
        const v4 = parseIPv4(tail);
        if (!v4) return null;
        address = `${address.slice(0, lastColon + 1)}${(
            (v4[0] << 8) |
            v4[1]
        ).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`;
    }
    const halves = address.split('::');
    if (halves.length > 2) return null;
    const head = halves[0] ? halves[0].split(':') : [];
    const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
    const missing = 8 - head.length - rest.length;
    if (halves.length === 1 ? missing !== 0 : missing < 0) return null;
    const groups = [
        ...head,
        ...Array(halves.length === 2 ? missing : 0).fill('0'),
        ...rest,
    ];
    const bytes: number[] = [];
    for (const group of groups) {
        if (!/^[0-9a-f]{1,4}$/i.test(group)) return null;
        const value = parseInt(group, 16);
        bytes.push(value >> 8, value & 0xff);
    }
    return bytes;
};

const inRange = (bytes: number[], range: Range): boolean => {
    if (bytes.length !== range.bytes.length) return false;
    let remaining = range.prefix;
    for (let i = 0; i < bytes.length && remaining > 0; i++) {
        const bits = Math.min(8, remaining);
        const mask = (0xff << (8 - bits)) & 0xff;
        if ((bytes[i] & mask) !== (range.bytes[i] & mask)) return false;
        remaining -= bits;
    }
    return true;
};

/**
 * Parses an IP literal to its bytes, IPv4 addresses embedded in IPv6 are returned as IPv4
 */
const toBytes = (ip: string): number[] | null => {
    const family = net.isIP(ip.split('%')[0]);
    if (family === 4) return parseIPv4(ip);
    if (family !== 6) return null;
    return parseIPv6(ip);
};

const embeddedIPv4 = (bytes: number[]): number[] | null => {
    if (bytes.length !== 16) return null;
    const match = EMBEDDED_V4.find(({ range }) => inRange(bytes, range));
    return match ? bytes.slice(match.offset, match.offset + 4) : null;
};

/**
 * Tells if an IP literal targets a loopback, private, link-local, CGNAT, unique-local, multicast or unspecified address
 */
export const isForbiddenAddress = (ip: string): boolean => {
    const bytes = toBytes(ip);
    if (!bytes) return true;
    if (bytes.length === 4) {
        return BLOCKED_V4.some((range) => inRange(bytes, range));
    }
    if (bytes.every((b, i) => (i === 15 ? b <= 1 : b === 0))) return true;
    if (BLOCKED_V6.some((range) => inRange(bytes, range))) return true;
    const embedded = embeddedIPv4(bytes);
    return embedded
        ? BLOCKED_V4.some((range) => inRange(embedded, range))
        : false;
};

const allowlistEntries = (): string[] =>
    (process.env.SSRF_ALLOWED_HOSTS ?? '')
        .split(',')
        .map((entry) => entry.trim().toLowerCase())
        .filter(Boolean);

const isAllowlistedHost = (hostname: string): boolean =>
    allowlistEntries().includes(hostname.toLowerCase());

const isAllowlistedAddress = (ip: string): boolean => {
    let bytes = toBytes(ip);
    if (!bytes) return false;
    bytes = embeddedIPv4(bytes) ?? bytes;
    return allowlistEntries().some((entry) => {
        const [base, prefix] = entry.split('/');
        let baseBytes = toBytes(base);
        if (!baseBytes) return false;
        baseBytes = embeddedIPv4(baseBytes) ?? baseBytes;
        const size = baseBytes.length * 8;
        const parsedPrefix = prefix === undefined ? size : Number(prefix);
        if (
            !Number.isInteger(parsedPrefix) ||
            parsedPrefix < 0 ||
            parsedPrefix > size
        ) {
            return false;
        }
        return inRange(bytes, { bytes: baseBytes, prefix: parsedPrefix });
    });
};

const isAddressAllowed = (ip: string): boolean =>
    !isForbiddenAddress(ip) || isAllowlistedAddress(ip);

const originOf = (url: string): string | null => {
    try {
        return new URL(url).origin;
    } catch (e) {
        return null;
    }
};

/**
 * Refuses a URL that is not http(s) or that resolves to an internal address, unless it is allowlisted through SSRF_ALLOWED_HOSTS
 */
export const assertPublicUrl = async (
    rawUrl: string,
    options: SsrfGuardOptions = {}
): Promise<URL> => {
    let url: URL;
    try {
        url = new URL(rawUrl);
    } catch (e) {
        throw new SsrfError('Outbound URL is not valid');
    }

    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        throw new SsrfError(`Outbound protocol ${url.protocol} is not allowed`);
    }

    if (url.username || url.password) {
        throw new SsrfError('Outbound URL must not carry credentials');
    }

    if (
        (options.trustedOrigins ?? [])
            .map((origin) => originOf(origin))
            .includes(url.origin)
    ) {
        return url;
    }

    const hostname = url.hostname.replace(/^\[|\]$/g, '');

    if (isAllowlistedHost(hostname)) return url;

    if (net.isIP(hostname)) {
        if (!isAddressAllowed(hostname)) {
            throw new SsrfError(`Outbound host ${hostname} is not allowed`);
        }
        return url;
    }

    let addresses: { address: string }[];
    try {
        addresses = await dns.promises.lookup(hostname, { all: true });
    } catch (e) {
        if (options.proxied) return url;
        throw new SsrfError(`Outbound host ${hostname} can not be resolved`);
    }

    if (
        addresses.length === 0 ||
        addresses.some(({ address }) => !isAddressAllowed(address))
    ) {
        throw new SsrfError(`Outbound host ${hostname} is not allowed`);
    }

    return url;
};

/**
 * Refuses a forward proxy carried by an exchange or a peer when it targets an internal address
 */
export const assertPublicProxy = async (
    proxy: { protocol?: string; host?: string; port?: number | string },
    options: SsrfGuardOptions = {}
) => {
    if (!proxy?.host) return;
    const host =
        net.isIP(String(proxy.host)) === 6 ? `[${proxy.host}]` : proxy.host;
    await assertPublicUrl(`http://${host}:${proxy.port ?? 80}/`, {
        ...options,
        trustedOrigins: [],
    });
};

/**
 * DNS lookup used at connection time so that a name can not be re-bound to an internal address after the check
 */
const guardedLookup = (hostname: string, options: any, callback: any) => {
    dns.lookup(
        hostname,
        { ...(typeof options === 'object' ? options : {}), all: true },
        (err: Error | null, addresses: any) => {
            if (err) return callback(err);
            const list: { address: string; family: number }[] = Array.isArray(
                addresses
            )
                ? addresses
                : [addresses];
            if (
                !isAllowlistedHost(hostname) &&
                list.some(({ address }) => !isAddressAllowed(address))
            ) {
                return callback(
                    new SsrfError(`Outbound host ${hostname} is not allowed`)
                );
            }
            return callback(null, list);
        }
    );
};

const isProxied = (config: AxiosRequestConfig): boolean =>
    !!(
        config?.httpAgent ||
        config?.httpsAgent ||
        config?.proxy ||
        process.env.HTTP_PROXY ||
        process.env.http_proxy ||
        process.env.HTTPS_PROXY ||
        process.env.https_proxy
    );

const guardedConfig = (
    url: URL,
    config: AxiosRequestConfig,
    options: SsrfGuardOptions
): AxiosRequestConfig => {
    const trusted = (options.trustedOrigins ?? [])
        .map((origin) => originOf(origin))
        .includes(url.origin);
    return {
        ...config,
        maxRedirects: 0,
        ...(isProxied(config) || trusted ? {} : { lookup: guardedLookup }),
    };
};

/**
 * GET a URL influenced by a request or a peer, every redirect hop is checked again
 */
export const guardedGet = async (
    url: string,
    config: AxiosRequestConfig = {},
    options: SsrfGuardOptions = {}
): Promise<AxiosResponse> => {
    let current = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        const checked = await assertPublicUrl(current, {
            ...options,
            proxied: isProxied(config),
        });
        const response = await axios.get(current, {
            ...guardedConfig(checked, config, options),
            validateStatus: (status: number) => status >= 200 && status < 400,
        });
        const location = response.headers?.location;
        if (REDIRECT_STATUS.includes(response.status) && location) {
            current = new URL(location, current).toString();
            continue;
        }
        if (response.status >= 300) {
            throw new Error(
                `Request failed with status code ${response.status}`
            );
        }
        return response;
    }
    throw new SsrfError('Too many redirects');
};

/**
 * POST to a URL influenced by a request or a peer, redirects are not followed
 */
export const guardedPost = async (
    url: string,
    data?: any,
    config: AxiosRequestConfig = {},
    options: SsrfGuardOptions = {}
): Promise<AxiosResponse> => {
    const checked = await assertPublicUrl(url, {
        ...options,
        proxied: isProxied(config),
    });
    return axios.post(url, data, guardedConfig(checked, config, options));
};

/**
 * PUT to a URL influenced by a request or a peer, redirects are not followed
 */
export const guardedPut = async (
    url: string,
    data?: any,
    config: AxiosRequestConfig = {},
    options: SsrfGuardOptions = {}
): Promise<AxiosResponse> => {
    const checked = await assertPublicUrl(url, {
        ...options,
        proxied: isProxied(config),
    });
    return axios.put(url, data, guardedConfig(checked, config, options));
};
