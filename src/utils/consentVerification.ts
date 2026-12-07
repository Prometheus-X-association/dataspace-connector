import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { config } from '../config/environment';
import { Logger } from '../libs/loggers';

export const CONSENT_SIGNATURE_TYP = 'consent+jws';
const CLOCK_TOLERANCE_SECONDS = 60;

export type ConsentRole = 'provider' | 'consumer' | 'thirdParty';

/**
 * Consent record returned by the consent manager on validation
 */
export type AuthoritativeConsent = {
    _id: string;
    status: string;
    consented?: boolean;
    contract: string;
    privacyNotice?: string;
    dataProvider: AuthoritativeParty | null;
    dataConsumer: AuthoritativeParty | null;
    providerUserIdentifier: AuthoritativeUserIdentifier | null;
    consumerUserIdentifier: AuthoritativeUserIdentifier | null;
    data: { resource: string; serviceOffering: string }[];
    purposes: { resource: string; serviceOffering: string }[];
    recipientThirdParties?: unknown;
};

export type AuthoritativeParty = {
    _id: string;
    selfDescriptionURL?: string;
    dataspaceEndpoint?: string;
    endpoints?: {
        dataExport?: string;
        dataImport?: string;
        consentImport?: string;
        consentExport?: string;
    };
};

export type AuthoritativeUserIdentifier = {
    _id: string;
    identifier?: string;
    url?: string;
};

export class ConsentVerificationError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'ConsentVerificationError';
    }
}

/**
 * Tells if a consent without a valid consent manager signature must be rejected
 */
export const isConsentSignatureRequired = () =>
    config.consentSignatureRequired !== false;

/**
 * Audience value of a connector: base64url SHA-256 of its service key
 */
export const consentAudienceOf = (serviceKey: string) =>
    crypto.createHash('sha256').update(serviceKey).digest('base64url');

/**
 * Digest of the exact signedConsent string, as carried by the signature
 */
export const consentDigestOf = (signedConsent: string) =>
    crypto.createHash('sha256').update(signedConsent).digest('base64url');

/**
 * Verifies the consent manager signature of a received consent.
 * A missing signature is rejected when CONSENT_SIGNATURE_REQUIRED is on and only logged otherwise; an invalid one is always rejected.
 * @returns true when a signature was present and valid
 */
export const verifyConsentSignature = (params: {
    signedConsent: string;
    consentSignature?: unknown;
    publicKey: string;
    consentId: unknown;
    serviceKey: string;
}): boolean => {
    const { signedConsent, consentSignature, publicKey, consentId, serviceKey } =
        params;

    if (consentSignature === undefined || consentSignature === null) {
        if (isConsentSignatureRequired()) {
            throw new ConsentVerificationError('consent signature is missing');
        }
        Logger.warn({
            message:
                'Consent accepted without signature because CONSENT_SIGNATURE_REQUIRED is false',
            location: 'verifyConsentSignature',
        });
        return false;
    }

    if (typeof consentSignature !== 'string' || !serviceKey) {
        throw new ConsentVerificationError('consent signature is invalid');
    }

    let decoded: jwt.Jwt;
    try {
        decoded = jwt.verify(consentSignature, publicKey, {
            algorithms: ['RS256'],
            audience: consentAudienceOf(serviceKey),
            clockTolerance: CLOCK_TOLERANCE_SECONDS,
            complete: true,
        });
    } catch (e) {
        throw new ConsentVerificationError(
            `consent signature is invalid: ${e.message}`
        );
    }

    const payload = decoded.payload as jwt.JwtPayload;
    if (
        decoded.header.typ !== CONSENT_SIGNATURE_TYP ||
        typeof payload !== 'object' ||
        typeof payload.exp !== 'number' ||
        typeof payload.jti !== 'string'
    ) {
        throw new ConsentVerificationError('consent signature is invalid');
    }

    if (payload.digest !== consentDigestOf(signedConsent)) {
        throw new ConsentVerificationError(
            'consent signature does not cover the received consent'
        );
    }

    if (!consentId || payload.consentId !== String(consentId)) {
        throw new ConsentVerificationError(
            'consent signature was issued for another consent'
        );
    }

    return true;
};

const refId = (ref: any) =>
    ref === undefined || ref === null ? '' : String(ref._id ?? ref);

const sameText = (a: unknown, b: unknown) => String(a ?? '') === String(b ?? '');

const canonical = (value: any): string => {
    if (value === undefined || value === null) return 'null';
    if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
    if (typeof value === 'object') {
        return `{${Object.keys(value)
            .filter((key) => value[key] !== undefined)
            .sort()
            .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
            .join(',')}}`;
    }
    return JSON.stringify(value);
};

const partyMatches = (received: any, authority: AuthoritativeParty | null) => {
    if (!authority || refId(received) !== authority._id) return false;
    if (typeof received !== 'object') return true;
    return (
        sameText(received.dataspaceEndpoint, authority.dataspaceEndpoint) &&
        sameText(received.selfDescriptionURL, authority.selfDescriptionURL) &&
        ['dataExport', 'dataImport', 'consentImport', 'consentExport'].every(
            (key) =>
                sameText(
                    received.endpoints?.[key],
                    (authority.endpoints as any)?.[key]
                )
        )
    );
};

const userIdentifierMatches = (
    received: any,
    authority: AuthoritativeUserIdentifier | null
) => {
    if (!refId(received) && !authority) return true;
    if (!authority || refId(received) !== authority._id) return false;
    if (typeof received !== 'object') return true;
    return (
        sameText(received.identifier, authority.identifier) &&
        sameText(received.url, authority.url)
    );
};

const resourcesMatch = (received: any, authority: any) => {
    const keysOf = (items: any) =>
        (Array.isArray(items) ? items : [])
            .map((item: any) =>
                JSON.stringify([
                    item?.resource ?? null,
                    item?.serviceOffering ?? null,
                ])
            )
            .sort();
    return canonical(keysOf(received)) === canonical(keysOf(authority));
};

/**
 * Cross-checks a decrypted consent against the record of the consent manager and rejects any difference
 * on the consent id, status, contract, parties and their endpoints, user identifiers, resources, purposes and service chain
 */
export const assertConsentMatchesAuthority = (
    decryptedConsent: any,
    authority: AuthoritativeConsent
) => {
    const mismatches: string[] = [];

    if (!authority || refId(decryptedConsent) !== authority._id)
        mismatches.push('_id');
    if (authority?.status !== 'granted') mismatches.push('status');
    if (!sameText(decryptedConsent?.contract, authority?.contract))
        mismatches.push('contract');
    if (!partyMatches(decryptedConsent?.dataProvider, authority?.dataProvider))
        mismatches.push('dataProvider');
    if (!partyMatches(decryptedConsent?.dataConsumer, authority?.dataConsumer))
        mismatches.push('dataConsumer');
    if (
        !userIdentifierMatches(
            decryptedConsent?.providerUserIdentifier,
            authority?.providerUserIdentifier
        )
    )
        mismatches.push('providerUserIdentifier');
    if (
        !userIdentifierMatches(
            decryptedConsent?.consumerUserIdentifier,
            authority?.consumerUserIdentifier
        )
    )
        mismatches.push('consumerUserIdentifier');
    if (!resourcesMatch(decryptedConsent?.data, authority?.data))
        mismatches.push('data');
    if (!resourcesMatch(decryptedConsent?.purposes, authority?.purposes))
        mismatches.push('purposes');
    if (
        canonical(decryptedConsent?.recipientThirdParties) !==
        canonical(authority?.recipientThirdParties)
    )
        mismatches.push('recipientThirdParties');

    if (mismatches.length > 0) {
        throw new ConsentVerificationError(
            `consent does not match the consent manager record: ${mismatches.join(
                ', '
            )}`
        );
    }
};
