import fs, { readFileSync } from 'fs';
import path from 'path';
import crypto from 'crypto';
import { IDecryptedConsent } from './types/decryptConsent';
import {
    getConsentUri,
    getProxy,
    getServiceKey,
} from '../libs/loaders/configuration';
import axios from 'axios';
import { urlChecker } from './urlChecker';
import { Logger } from '../libs/loggers';
import { consentManagerLogin } from '../controllers/private/v1/user.private.controller';
import {checkConnectorProxy} from "../libs/third-party/proxy";
import { verifyConsentSignature } from './consentVerification';

/**
 * Decrypts a consent received from the consent manager and verifies its signature:
 * RS256 with the stored consent manager key, not expired, covering this exact signedConsent,
 * issued for the decrypted consent id and for this connector.
 * Signature enforcement follows CONSENT_SIGNATURE_REQUIRED, see verifyConsentSignature.
 */
export const decryptSignedConsent = async (
    signedConsent: string,
    encrypted?: string,
    consentSignature?: string
): Promise<IDecryptedConsent> => {
    let publicKeyFromFile;
    try {
        const keyPath = path.join(__dirname, '../keys/consentSignature.pem');
        publicKeyFromFile = readFileSync(keyPath).toString();
    } catch (error) {
        // If the file doesn't exist, create it with default values and raise error
        if (error.code === 'ENOENT') {
            //login
            const consentJWT = await consentManagerLogin();

            const consentSignatureResponse = await getConsentSignaturePem(
                consentJWT
            );

            const publicKey = atob(consentSignatureResponse.key);

            fs.writeFileSync(
                path.join(__dirname, '..', './keys/consentSignature.pem'),
                publicKey
            );

            const keyPath = path.join(
                __dirname,
                '../keys/consentSignature.pem'
            );
            publicKeyFromFile = readFileSync(keyPath).toString();
        }
    }

    const publicKey = crypto.createPublicKey(publicKeyFromFile);

    const decryptedKey = crypto.publicDecrypt(
        {
            key: publicKey,
            padding: crypto.constants.RSA_PKCS1_PADDING,
        },
        Buffer.from(encrypted, 'base64')
    );

    // Convert the decrypted AES key to a buffer
    const aesKeyBuffer = Buffer.from(decryptedKey.toString(), 'hex');

    const textParts = signedConsent.split(':');
    const iv = Buffer.from(textParts[0], 'hex');
    const encryptedText = Buffer.from(textParts[1], 'hex');

    // Decrypt the data using AES
    const decipher = crypto.createDecipheriv(
        'aes-256-cbc',
        aesKeyBuffer.toString('hex'),
        iv
    );

    const decryptedData = Buffer.concat([
        decipher.update(Buffer.from(encryptedText)),
        decipher.final(),
    ]);

    const decryptedConsent: IDecryptedConsent = JSON.parse(
        decryptedData.toString('utf-8')
    );

    verifyConsentSignature({
        signedConsent,
        consentSignature,
        publicKey: publicKeyFromFile,
        consentId: decryptedConsent?._id,
        serviceKey: await getServiceKey(),
    });

    return decryptedConsent;
};

/**
 * get de consentSignaturePEm from consent
 * @param jwt
 */
const getConsentSignaturePem = async (jwt: string) => {
    try {
        if (!(await getConsentUri())) {
            throw Error('Consent URI not setup.');
        }
        const res = await axios.get(
            urlChecker(await getConsentUri(), 'participants/consent-signature'),
            {
                headers: {
                    Authorization: `Bearer ${jwt}`,
                },
                ...(await checkConnectorProxy({
                    configProxy: getProxy()
                }))
            },

        );

        if (!res) {
            throw Error('User registration error.');
        }

        return res.data;
    } catch (e) {
        Logger.error({
            message: e.message,
            location: e.stack,
        });
    }
};
