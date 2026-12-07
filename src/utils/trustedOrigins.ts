import {
    getCatalogUri,
    getContractUri,
    getEndpoint,
    getProxy,
} from '../libs/loaders/configuration';
import { SsrfGuardOptions } from './ssrfGuard';

/**
 * Error raised when a contract, a resource or a party can not be trusted
 */
export class TrustError extends Error {
    statusCode: number;

    constructor(message: string, statusCode = 403) {
        super(message);
        this.name = 'TrustError';
        this.statusCode = statusCode;
    }
}

const parseHttpUrl = (rawUrl: unknown): URL | null => {
    if (typeof rawUrl !== 'string') return null;
    try {
        const url = new URL(rawUrl.trim());
        if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
        return url.username || url.password ? null : url;
    } catch (e) {
        return null;
    }
};

const toOrigins = (configured: string, extra?: string): string[] =>
    [configured, ...(extra ?? '').split(',')]
        .map((value) => parseHttpUrl(value)?.origin)
        .filter(Boolean);

/**
 * Origins accepted for contracts: the configured contractUri and PDC_TRUSTED_CONTRACT_ORIGINS
 */
export const getTrustedContractOrigins = async (): Promise<string[]> =>
    toOrigins(await getContractUri(), process.env.PDC_TRUSTED_CONTRACT_ORIGINS);

/**
 * Origins accepted for catalog documents: the configured catalogUri and PDC_TRUSTED_CATALOG_ORIGINS
 */
export const getTrustedCatalogOrigins = async (): Promise<string[]> =>
    toOrigins(await getCatalogUri(), process.env.PDC_TRUSTED_CATALOG_ORIGINS);

/**
 * Checks that a contract URL is hosted on a trusted contract manager and returns its canonical form
 */
export const assertTrustedContractUrl = async (
    rawUrl: string
): Promise<string> => {
    const url = parseHttpUrl(rawUrl);
    if (!url || /[?#%\\]/.test(rawUrl)) {
        throw new TrustError('Contract URL is not valid', 400);
    }
    if (!(await getTrustedContractOrigins()).includes(url.origin)) {
        throw new TrustError(
            'Contract is not hosted on the configured contract manager'
        );
    }
    return `${url.origin}${url.pathname
        .replace(/\/{2,}/g, '/')
        .replace(/\/$/, '')}`;
};

/**
 * Checks that a catalog URL (participant, offering, resource) is hosted on a trusted catalog
 */
export const assertTrustedCatalogUrl = async (
    rawUrl: string
): Promise<string> => {
    const url = parseHttpUrl(rawUrl);
    if (!url) {
        throw new TrustError('Catalog URL is not valid', 400);
    }
    if (!(await getTrustedCatalogOrigins()).includes(url.origin)) {
        throw new TrustError(
            'Resource is not hosted on the configured catalog'
        );
    }
    return url.toString();
};

/**
 * SSRF guard options for calls to peer connectors: own endpoint is trusted, names are left to the configured proxy when there is one
 */
export const peerGuardOptions = async (): Promise<SsrfGuardOptions> => {
    const proxy = getProxy();
    return {
        trustedOrigins: [await getEndpoint()].filter(Boolean),
        proxied: !!(proxy?.host && proxy?.port),
    };
};

/**
 * Axios beforeRedirect hook refusing a redirect that leaves the given origins
 */
export const refuseRedirectOutside =
    (origins: string[]) => (options: { href?: string }) => {
        const target = parseHttpUrl(options?.href);
        if (!target || !origins.includes(target.origin)) {
            throw new TrustError('Redirect outside of the trusted origin');
        }
    };
