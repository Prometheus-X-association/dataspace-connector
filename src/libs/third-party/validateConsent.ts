import axios from 'axios';
import { decryptSignedConsent } from '../../utils/decryptConsent';
import { ValidationData } from '../../utils/types/validationData';
import { IDecryptedConsent } from '../../utils/types/decryptConsent';
import { getConsentUri } from '../loaders/configuration';
import { generateBearerTokenFromSecret } from '../jwt';
import { urlChecker } from '../../utils/urlChecker';
import { Logger } from '../loggers';
import {
    assertConsentMatchesAuthority,
    ConsentRole,
    ConsentVerificationError,
    isConsentSignatureRequired,
} from '../../utils/consentVerification';

export type ConsentCheckOptions = {
    /**
     * Signature of the consent manager received next to the consent
     */
    consentSignature?: string;

    /**
     * false before the exchange token is attached to the consent (consent export)
     */
    requireToken?: boolean;

    /**
     * Roles this connector must hold on the consent, at least one of them
     */
    roles?: ConsentRole[];
};

export type VerifiedConsent = {
    decryptedConsent: IDecryptedConsent;
    validation: ValidationData;
};

/**
 * Decrypts a received consent, verifies its signature, validates it with the consent manager
 * and cross-checks its content against the record the consent manager returns.
 * Throws when the consent is not signed for this connector, not granted, not for this connector or altered.
 * @param signedConsent The signed consent as per received
 * @param encrypted
 * @param options
 */
export const verifyConsent = async (
    signedConsent: string,
    encrypted: string,
    options: ConsentCheckOptions = {}
): Promise<VerifiedConsent> => {
    const requireToken = options.requireToken !== false;
    const decryptedConsent = await decryptSignedConsent(
        signedConsent,
        encrypted,
        options.consentSignature
    );
    const { _id, token } = decryptedConsent;

    if (!_id || (requireToken && !token))
        throw new Error(
            'Missing critical info consentId or token from the signedConsent'
        );

    if (
        !/^[a-f0-9]{24}$/i.test(String(_id)) ||
        (requireToken && typeof token !== 'string')
    )
        throw new ConsentVerificationError('Invalid consentId or token');

    const { token: authToken } = await generateBearerTokenFromSecret();

    let validation: ValidationData;
    try {
        const response = await axios({
            method: 'POST',
            url: urlChecker(await getConsentUri(), `consents/${_id}/validate`),
            data: requireToken ? { token } : {},
            headers: {
                'content-type': 'application/json',
                authorization: `Bearer ${authToken}`,
            },
        });
        validation = response.data as ValidationData;
    } catch (e) {
        if (
            !requireToken &&
            !isConsentSignatureRequired() &&
            e.response?.status === 400
        ) {
            Logger.warn({
                message:
                    'Consent accepted without consent manager record because CONSENT_SIGNATURE_REQUIRED is false',
                location: 'verifyConsent',
            });
            return {
                decryptedConsent,
                validation: { verified: false } as ValidationData,
            };
        }
        throw e;
    }

    if (requireToken && !validation?.verified)
        throw new ConsentVerificationError('consent not verified.');

    if (!Array.isArray(validation?.callerRoles)) {
        if (isConsentSignatureRequired())
            throw new ConsentVerificationError(
                'the consent manager did not return the consent record'
            );
        Logger.warn({
            message:
                'Consent accepted without consent manager record because CONSENT_SIGNATURE_REQUIRED is false',
            location: 'verifyConsent',
        });
        return { decryptedConsent, validation };
    }

    if (validation.callerRoles.length === 0 || !validation.consent)
        throw new ConsentVerificationError(
            'this connector is not a party to the consent'
        );

    if (
        options.roles &&
        !options.roles.some((role) => validation.callerRoles.includes(role))
    )
        throw new ConsentVerificationError(
            'this connector does not hold the expected role on the consent'
        );

    assertConsentMatchesAuthority(decryptedConsent, validation.consent);

    return { decryptedConsent, validation };
};

/**
 * Verifies with VisionsTrust the validity of the consent and returns user data as well as DataType information and the endpoint to which the data needs to be sent back.
 * The consent content is cross-checked against the consent manager record, see verifyConsent.
 * @param signedConsent The signed consent as per received from the import service
 * @param encrypted
 * @param options
 * @returns The validation request data
 */
export const validateConsent = async (
    signedConsent: string,
    encrypted: string,
    options: ConsentCheckOptions = {}
) => {
    const { validation } = await verifyConsent(
        signedConsent,
        encrypted,
        options
    );
    return validation;
};
