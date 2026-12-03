import { expect } from 'chai';
import { startServer, AppServer } from '../../server';
import request from 'supertest';
import sinon from 'sinon';
import fs from 'fs';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import axios from 'axios';
import MockAdapter from 'axios-mock-adapter';
import { config, setupEnvironment } from '../../config/environment';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import dotenv from 'dotenv';
import { Configuration } from '../../utils/types/configuration';
import { DataExchange } from '../../utils/types/dataExchange';
import { User } from '../../utils/types/user';
import { decryptSignedConsent } from '../../utils/decryptConsent';
import {
    assertConsentMatchesAuthority,
    consentAudienceOf,
} from '../../utils/consentVerification';
import { getIframeURL } from '../../controllers/private/v1/pdi.private.controller';
import * as pep from '../../utils/pepVerification';
import * as catalog from '../../libs/third-party/catalog';
import * as representations from '../../libs/loaders/representationFetcher';
import * as leftOperands from '../../utils/leftOperandProcessor';
dotenv.config({ path: '.env.test' });

const CM_URI = 'https://cm.security.test/v1/';
const SERVICE_KEY = crypto.randomBytes(24).toString('hex');
const OTHER_SERVICE_KEY = crypto.randomBytes(24).toString('hex');
const CONSENT_ID = '65eed1cd59f9242b784f2494';
const OTHER_CONSENT_ID = '65eed1cd59f9242b784f2495';
const PROVIDER_EXPORT = 'https://provider.security.test/data/export';
const CONSUMER_IMPORT = 'https://consumer.security.test/data/import';
const ATTACKER_IMPORT = 'https://attacker.security.test/data/import';

const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const aesKey = crypto.randomBytes(16).toString('hex');

/**
 * Builds the consent the consent manager holds, as it is serialized into the encrypted payload.
 */
const makeConsent = (overrides: Record<string, unknown> = {}) => ({
    _id: CONSENT_ID,
    status: 'granted',
    consented: true,
    contract: 'https://contract.security.test/bilaterals/1',
    dataProvider: {
        _id: '65eed1cd59f9242b784f24a1',
        selfDescriptionURL: 'https://catalog.security.test/participants/p',
        dataspaceEndpoint: 'https://provider.security.test/',
        endpoints: {
            dataExport: PROVIDER_EXPORT,
            dataImport: 'https://provider.security.test/data/import',
            consentImport: 'https://provider.security.test/consent/import',
            consentExport: 'https://provider.security.test/consent/export',
        },
    },
    dataConsumer: {
        _id: '65eed1cd59f9242b784f24a2',
        selfDescriptionURL: 'https://catalog.security.test/participants/c',
        dataspaceEndpoint: 'https://consumer.security.test/',
        endpoints: {
            dataExport: 'https://consumer.security.test/data/export',
            dataImport: CONSUMER_IMPORT,
            consentImport: 'https://consumer.security.test/consent/import',
            consentExport: 'https://consumer.security.test/consent/export',
        },
    },
    providerUserIdentifier: {
        _id: '65eed1cd59f9242b784f24b1',
        identifier: 'provider-user-1',
    },
    consumerUserIdentifier: {
        _id: '65eed1cd59f9242b784f24b2',
        identifier: 'consumer-user-1',
    },
    data: [
        {
            resource: 'https://catalog.security.test/dataresources/1',
            serviceOffering: 'https://catalog.security.test/serviceofferings/1',
        },
    ],
    purposes: [
        {
            resource: 'https://catalog.security.test/softwareresources/1',
            serviceOffering: 'https://catalog.security.test/serviceofferings/2',
        },
    ],
    token: 'exchange-token',
    ...overrides,
});

/**
 * Record returned by the consent manager validation route for a consent.
 */
const authorityOf = (consent: any) => ({
    _id: consent._id,
    status: consent.status,
    consented: consent.consented,
    contract: consent.contract,
    dataProvider: consent.dataProvider,
    dataConsumer: consent.dataConsumer,
    providerUserIdentifier: consent.providerUserIdentifier,
    consumerUserIdentifier: consent.consumerUserIdentifier,
    data: consent.data,
    purposes: consent.purposes,
    recipientThirdParties: consent.recipientThirdParties ?? null,
});

/**
 * Encrypts a consent the way the consent manager does, which anyone holding the public key can reproduce once the AES key is recovered.
 */
const encryptConsent = (consent: object) => {
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv('aes-256-cbc', aesKey, iv);
    const content = Buffer.concat([
        cipher.update(JSON.stringify(consent), 'utf-8'),
        cipher.final(),
    ]);
    const encrypted = crypto.privateEncrypt(
        { key: privateKey, padding: crypto.constants.RSA_PKCS1_PADDING },
        Buffer.from(aesKey)
    );
    return {
        signedConsent: `${iv.toString('hex')}:${content.toString('hex')}`,
        encrypted: JSON.parse(JSON.stringify(encrypted)),
    };
};

/**
 * Signs a consent envelope like the consent manager.
 */
const signEnvelope = (
    signedConsent: string,
    options: {
        consentId?: string;
        audience?: string[];
        expiresIn?: number;
        key?: string;
        algorithm?: jwt.Algorithm;
    } = {}
) =>
    jwt.sign(
        {
            consentId: options.consentId ?? CONSENT_ID,
            digest: crypto
                .createHash('sha256')
                .update(signedConsent)
                .digest('base64url'),
        },
        options.key ?? privateKey,
        {
            algorithm: options.algorithm ?? 'RS256',
            expiresIn: options.expiresIn ?? 3600,
            jwtid: crypto.randomUUID(),
            issuer: CM_URI,
            audience: options.audience ?? [
                consentAudienceOf(SERVICE_KEY),
                consentAudienceOf(OTHER_SERVICE_KEY),
            ],
            header: {
                alg: options.algorithm ?? 'RS256',
                typ: 'consent+jws',
            },
            allowInsecureKeySizes: true,
            allowInvalidAsymmetricKeyTypes: true,
        }
    );

/**
 * Builds a genuine envelope: encrypted consent plus consent manager signature.
 */
const sealConsent = (consent: any) => {
    const envelope = encryptConsent(consent);
    return {
        ...envelope,
        consentSignature: signEnvelope(envelope.signedConsent, {
            consentId: consent._id,
        }),
    };
};

/**
 * Expects a promise to reject with a message matching the pattern.
 */
const expectRejection = async (promise: Promise<unknown>, pattern: RegExp) => {
    let error: Error | undefined;
    try {
        await promise;
    } catch (e) {
        error = e;
    }
    expect(error, 'expected a rejection').to.be.instanceOf(Error);
    expect(error.message).to.match(pattern);
};

describe('Consent signature, validation and PDI ticket (PDC-003, CM-006, CM-007)', () => {
    let serverInstance: AppServer;
    let mongoServer: MongoMemoryServer;
    let mock: MockAdapter;
    let validateCalls: any[];
    process.env.NODE_ENV = 'test';

    /**
     * Makes the consent manager answer the validation route with the given record and roles.
     */
    const mockValidation = (
        authority: any,
        callerRoles: string[] = ['provider', 'consumer'],
        id: string = CONSENT_ID
    ) => {
        mock.onPost(`${CM_URI}consents/${id}/validate`).reply((request) => {
            const body = JSON.parse(request.data || '{}');
            validateCalls.push(body);
            if (body.token !== undefined && body.token !== 'exchange-token') {
                return [400, { error: 'token does not match consent token' }];
            }
            if (authority.status !== 'granted') {
                return [403, { error: 'consent is not granted', verified: false }];
            }
            return [
                200,
                {
                    verified: body.token !== undefined,
                    callerRoles,
                    ...(callerRoles.length > 0 ? { consent: authority } : {}),
                },
            ];
        });
    };

    before(async () => {
        mongoServer = await MongoMemoryServer.create();
        await mongoose.connect(mongoServer.getUri());
        setupEnvironment('test');
        serverInstance = await startServer(config.port);
        await Configuration.findOneAndUpdate(
            {},
            {
                serviceKey: SERVICE_KEY,
                secretKey: crypto.randomBytes(24).toString('hex'),
                endpoint: 'https://provider.security.test/',
                consentUri: CM_URI,
                consentJWT: jwt.sign({ sub: 'participant' }, 'cm-secret', {
                    expiresIn: 3600,
                }),
            },
            { upsert: true }
        );
    });

    after(async () => {
        serverInstance.server.close();
        await mongoose.connection.close();
        await mongoServer.stop();
    });

    beforeEach(() => {
        config.consentSignatureRequired = true;
        validateCalls = [];
        const readFileSync = fs.readFileSync;
        sinon.stub(fs, 'readFileSync').callsFake(((file: any, ...args: any[]) =>
            typeof file === 'string' && file.endsWith('consentSignature.pem')
                ? Buffer.from(publicKey)
                : (readFileSync as any)(file, ...args)) as any);
        mock = new MockAdapter(axios);
    });

    afterEach(() => {
        mock.restore();
        sinon.restore();
        config.consentSignatureRequired = true;
    });

    describe('signature verification', () => {
        it('accepts a genuine consent', async () => {
            const envelope = sealConsent(makeConsent());
            const decrypted = await decryptSignedConsent(
                envelope.signedConsent,
                envelope.encrypted,
                envelope.consentSignature
            );
            expect(decrypted._id).to.equal(CONSENT_ID);
        });

        it('rejects a tampered signedConsent presented with a valid older signature', async () => {
            const genuine = sealConsent(makeConsent());
            const recoveredKey = crypto
                .publicDecrypt(
                    {
                        key: publicKey,
                        padding: crypto.constants.RSA_PKCS1_PADDING,
                    },
                    Buffer.from(genuine.encrypted)
                )
                .toString();
            expect(recoveredKey).to.equal(aesKey);
            const forged = encryptConsent(
                makeConsent({
                    providerUserIdentifier: {
                        _id: '65eed1cd59f9242b784f24ff',
                        identifier: 'victim',
                    },
                })
            );
            await expectRejection(
                decryptSignedConsent(
                    forged.signedConsent,
                    genuine.encrypted,
                    genuine.consentSignature
                ),
                /does not cover the received consent/
            );
        });

        it('rejects a re-encrypted consent without signature when the flag is on', async () => {
            const forged = encryptConsent(makeConsent());
            await expectRejection(
                decryptSignedConsent(forged.signedConsent, forged.encrypted),
                /signature is missing/
            );
        });

        it('accepts a missing signature but still rejects an invalid one when the flag is off', async () => {
            config.consentSignatureRequired = false;
            const forged = encryptConsent(makeConsent());
            const decrypted = await decryptSignedConsent(
                forged.signedConsent,
                forged.encrypted
            );
            expect(decrypted._id).to.equal(CONSENT_ID);

            const other = sealConsent(makeConsent());
            await expectRejection(
                decryptSignedConsent(
                    forged.signedConsent,
                    forged.encrypted,
                    other.consentSignature
                ),
                /does not cover the received consent/
            );
            await expectRejection(
                decryptSignedConsent(
                    forged.signedConsent,
                    forged.encrypted,
                    'not.a.jws'
                ),
                /signature is invalid/
            );
        });

        it('rejects a signature issued for other connectors', async () => {
            const envelope = encryptConsent(makeConsent());
            await expectRejection(
                decryptSignedConsent(
                    envelope.signedConsent,
                    envelope.encrypted,
                    signEnvelope(envelope.signedConsent, {
                        audience: [consentAudienceOf(OTHER_SERVICE_KEY)],
                    })
                ),
                /audience/
            );
        });

        it('rejects an expired signature', async () => {
            const envelope = encryptConsent(makeConsent());
            await expectRejection(
                decryptSignedConsent(
                    envelope.signedConsent,
                    envelope.encrypted,
                    signEnvelope(envelope.signedConsent, { expiresIn: -120 })
                ),
                /expired/
            );
        });

        it('rejects a signature issued for another consent id', async () => {
            const envelope = encryptConsent(makeConsent());
            await expectRejection(
                decryptSignedConsent(
                    envelope.signedConsent,
                    envelope.encrypted,
                    signEnvelope(envelope.signedConsent, {
                        consentId: OTHER_CONSENT_ID,
                    })
                ),
                /another consent/
            );
        });

        it('rejects an HMAC signature keyed with the public key', async () => {
            const envelope = encryptConsent(makeConsent());
            await expectRejection(
                decryptSignedConsent(
                    envelope.signedConsent,
                    envelope.encrypted,
                    signEnvelope(envelope.signedConsent, {
                        key: publicKey,
                        algorithm: 'HS256',
                    })
                ),
                /signature is invalid/
            );
        });
    });

    describe('cross-check against the consent manager record', () => {
        it('accepts an identical consent', () => {
            const consent = makeConsent();
            assertConsentMatchesAuthority(consent, authorityOf(consent));
        });

        it('names every altered field', () => {
            const authority = authorityOf(makeConsent());
            const altered = makeConsent({
                contract: 'https://attacker.security.test/contracts/1',
                data: [
                    {
                        resource: 'https://catalog.security.test/dataresources/9',
                        serviceOffering:
                            'https://catalog.security.test/serviceofferings/1',
                    },
                ],
                recipientThirdParties: { services: [{ participant: 'x' }] },
            });
            (altered.dataConsumer as any).endpoints.dataImport = ATTACKER_IMPORT;
            (altered.providerUserIdentifier as any).identifier = 'victim';
            expect(() => assertConsentMatchesAuthority(altered, authority))
                .to.throw(Error)
                .with.property('message')
                .that.include('contract')
                .and.include('dataConsumer')
                .and.include('providerUserIdentifier')
                .and.include('data')
                .and.include('recipientThirdParties');
        });

        it('rejects a consent that is not granted any more', () => {
            const consent = makeConsent();
            expect(() =>
                assertConsentMatchesAuthority(consent, {
                    ...authorityOf(consent),
                    status: 'revoked',
                })
            ).to.throw(/status/);
        });
    });

    describe('POST /data/export', () => {
        let exchangeId: string;

        beforeEach(async () => {
            const exchange = await DataExchange.create({
                providerEndpoint: 'https://provider.security.test/',
                consumerEndpoint: 'https://consumer.security.test/',
                resources: [],
                contract: 'https://contract.security.test/bilaterals/1',
                status: 'PENDING',
                consentId: CONSENT_ID,
                createdAt: new Date(),
            });
            exchangeId = exchange._id.toString();
            sinon.stub(pep, 'pepVerification').resolves({ success: true } as any);
            sinon.stub(pep, 'pepLeftOperandsVerification').resolves([] as any);
            sinon.stub(leftOperands, 'processLeftOperands').resolves();
            sinon.stub(catalog, 'getCatalogData').resolves({
                data: {
                    representation: {
                        url: 'https://source.test/data',
                        method: 'none',
                    },
                },
            } as any);
            sinon
                .stub(representations, 'getRepresentation')
                .resolves({ data: { secret: 'personal data' } } as any);
            mock.onPut(/\/dataexchanges\//).reply(200, {});
        });

        it('sends the data to the import endpoint recorded by the consent manager and forwards the signature', async () => {
            const consent = makeConsent({ providerDataExchangeId: exchangeId });
            const envelope = sealConsent(consent);
            mockValidation(authorityOf(consent), ['provider']);
            let imported: any;
            mock.onPost(CONSUMER_IMPORT).reply((request) => {
                imported = JSON.parse(request.data);
                return [200, { message: 'OK' }];
            });

            const response = await request(serverInstance.app)
                .post('/data/export')
                .send(envelope);

            expect(response.status).to.equal(200);
            expect(validateCalls).to.deep.equal([{ token: 'exchange-token' }]);
            expect(imported.user).to.equal('consumer-user-1');
            expect(imported.consentSignature).to.equal(
                envelope.consentSignature
            );
            expect(imported.signedConsent).to.equal(envelope.signedConsent);
        });

        it('rejects a forged consent that keeps a valid id and token but targets another user and import endpoint', async () => {
            config.consentSignatureRequired = false;
            const genuine = makeConsent({ providerDataExchangeId: exchangeId });
            const forgedConsent = makeConsent({
                providerDataExchangeId: exchangeId,
                providerUserIdentifier: {
                    _id: '65eed1cd59f9242b784f24ff',
                    identifier: 'victim',
                },
            });
            (forgedConsent.dataConsumer as any).endpoints.dataImport =
                ATTACKER_IMPORT;
            const forged = encryptConsent(forgedConsent);
            mockValidation(authorityOf(genuine), ['provider']);
            let leaked = false;
            mock.onPost(ATTACKER_IMPORT).reply(() => {
                leaked = true;
                return [200, { message: 'OK' }];
            });

            await request(serverInstance.app).post('/data/export').send(forged);

            expect(validateCalls).to.have.length(1);
            expect(leaked).to.equal(false);
            expect(
                (representations.getRepresentation as sinon.SinonStub).called
            ).to.equal(false);
            const exchange = await DataExchange.findById(exchangeId).lean();
            expect(exchange.status).to.equal('CONSENT_EXPORT_ERROR');
        });

        it('rejects an unsigned consent before any call when the flag is on', async () => {
            const consent = makeConsent({ providerDataExchangeId: exchangeId });
            mockValidation(authorityOf(consent), ['provider']);

            const response = await request(serverInstance.app)
                .post('/data/export')
                .send(encryptConsent(consent));

            expect(response.status).to.equal(400);
            expect(validateCalls).to.have.length(0);
            const exchange = await DataExchange.findById(exchangeId).lean();
            expect(exchange.status).to.equal('PENDING');
        });

        it('rejects a consent on which this connector is not the provider', async () => {
            const consent = makeConsent({ providerDataExchangeId: exchangeId });
            mockValidation(authorityOf(consent), ['consumer']);

            await request(serverInstance.app)
                .post('/data/export')
                .send(sealConsent(consent));

            expect(
                (representations.getRepresentation as sinon.SinonStub).called
            ).to.equal(false);
        });
    });

    describe('POST /data/import', () => {
        let importStub: sinon.SinonStub;

        beforeEach(() => {
            sinon.stub(pep, 'pepVerification').resolves({ success: true } as any);
            sinon.stub(catalog, 'getCatalogData').resolves({
                data: {
                    representation: {
                        url: 'https://sink.test/data',
                        method: 'none',
                    },
                },
            } as any);
            mock.onPut(/\/dataexchanges\//).reply(200, {});
            importStub = sinon
                .stub(representations, 'postOrPutRepresentation')
                .resolves({} as any);
        });

        /**
         * Posts a data import with the given consent envelope.
         */
        const importWith = (envelope: object, user = 'consumer-user-1') =>
            request(serverInstance.app)
                .post('/data/import')
                .send({ data: { any: 'data' }, user, ...envelope });

        it('imports data under a genuine consent validated by the consent manager', async () => {
            const providerDataExchangeId = new mongoose.Types.ObjectId().toString();
            await DataExchange.create({
                providerEndpoint: 'https://provider.security.test/',
                resources: [],
                contract: 'https://contract.security.test/bilaterals/1',
                status: 'PENDING',
                consentId: CONSENT_ID,
                providerDataExchange: providerDataExchangeId,
                createdAt: new Date(),
            });
            const consent = makeConsent({ providerDataExchangeId });
            mockValidation(authorityOf(consent), ['consumer']);

            const response = await importWith(sealConsent(consent));

            expect(response.status).to.equal(200);
            expect(validateCalls).to.deep.equal([{ token: 'exchange-token' }]);
            expect(importStub.calledOnce).to.equal(true);
        });

        it('rejects a consent the consent manager does not validate', async () => {
            const consent = makeConsent({ token: 'stale-token' });
            mockValidation(authorityOf(consent), ['consumer']);

            const response = await importWith(sealConsent(consent));

            expect(response.status).to.equal(400);
            expect(validateCalls).to.deep.equal([{ token: 'stale-token' }]);
            expect(importStub.called).to.equal(false);
        });

        it('rejects a revoked consent', async () => {
            const consent = makeConsent();
            mockValidation(
                { ...authorityOf(consent), status: 'revoked' },
                ['consumer']
            );

            const response = await importWith(sealConsent(consent));

            expect(response.status).to.equal(400);
            expect(importStub.called).to.equal(false);
        });

        it('rejects an import when the consent manager cannot be reached', async () => {
            const response = await importWith(sealConsent(makeConsent()));

            expect(response.status).to.equal(400);
            expect(importStub.called).to.equal(false);
        });

        it('rejects a forged consent naming another consumer user', async () => {
            config.consentSignatureRequired = false;
            const forged = encryptConsent(
                makeConsent({
                    consumerUserIdentifier: {
                        _id: '65eed1cd59f9242b784f24ff',
                        identifier: 'victim',
                    },
                })
            );
            mockValidation(authorityOf(makeConsent()), ['consumer']);

            const response = await importWith(forged, 'victim');

            expect(response.status).to.equal(400);
            expect(validateCalls).to.have.length(1);
            expect(importStub.called).to.equal(false);
        });

        it('rejects data addressed to a user the consent does not name', async () => {
            const consent = makeConsent();
            mockValidation(authorityOf(consent), ['consumer']);

            const response = await importWith(sealConsent(consent), 'victim');

            expect(response.status).to.equal(400);
            expect(importStub.called).to.equal(false);
        });

        it('rejects an unsigned consent accepted by an older consent manager when the flag is on', async () => {
            mock.onPost(`${CM_URI}consents/${CONSENT_ID}/validate`).reply(200, {
                verified: true,
            });

            const response = await importWith(encryptConsent(makeConsent()));

            expect(response.status).to.equal(400);
            expect(importStub.called).to.equal(false);
        });
    });

    describe('POST /consent/export', () => {
        it('does not register a token for a forged consent carrying the id of a real one', async () => {
            config.consentSignatureRequired = false;
            const genuine = makeConsent({ token: '' });
            const forgedConsent = makeConsent({ token: '' });
            (forgedConsent.dataConsumer as any).dataspaceEndpoint =
                'https://attacker.security.test/';
            mockValidation(authorityOf(genuine), ['provider']);
            let tokenPosted = false;
            mock.onPost(`${CM_URI}consents/${CONSENT_ID}/token`).reply(() => {
                tokenPosted = true;
                return [200, {}];
            });
            const before = await DataExchange.countDocuments({});

            const response = await request(serverInstance.app)
                .post('/consent/export')
                .send(encryptConsent(forgedConsent));

            expect(response.status).to.equal(400);
            expect(response.body).to.not.have.property('token');
            expect(validateCalls).to.deep.equal([{}]);
            expect(tokenPosted).to.equal(false);
            expect(await DataExchange.countDocuments({})).to.equal(before);
        });

        it('rejects an unsigned consent when the flag is on', async () => {
            const response = await request(serverInstance.app)
                .post('/consent/export')
                .send(encryptConsent(makeConsent({ token: '' })));

            expect(response.status).to.equal(400);
            expect(validateCalls).to.have.length(0);
        });

        it('accepts a genuine consent without returning the exchange token to the caller', async () => {
            const consent = makeConsent({ token: '' });
            mockValidation(authorityOf(consent), ['provider']);
            mock.onPost(`${CM_URI}consents/${CONSENT_ID}/token`).reply(200, {});

            const response = await request(serverInstance.app)
                .post('/consent/export')
                .send(sealConsent(consent));

            expect(response.status).to.equal(200);
            expect(response.body.dataExchangeId).to.be.a('string');
            expect(response.body).to.not.have.property('token');
            expect(validateCalls).to.deep.equal([{}]);
        });
    });

    describe('POST /consent/import', () => {
        it('only requests the data from the export endpoint of the consent data provider', async () => {
            const consent = makeConsent();
            const envelope = sealConsent(consent);
            mockValidation(authorityOf(consent), ['consumer']);
            let attackerCalled = false;
            mock.onPost('https://attacker.security.test/collect').reply(() => {
                attackerCalled = true;
                return [200, {}];
            });
            let forwarded: any;
            mock.onPost(PROVIDER_EXPORT).reply((request) => {
                forwarded = JSON.parse(request.data);
                return [200, {}];
            });

            const refused = await request(serverInstance.app)
                .post('/consent/import')
                .send({
                    ...envelope,
                    dataProviderEndpoint:
                        'https://attacker.security.test/collect',
                });
            expect(refused.status).to.equal(400);
            expect(attackerCalled).to.equal(false);

            const accepted = await request(serverInstance.app)
                .post('/consent/import')
                .send({ ...envelope, dataProviderEndpoint: PROVIDER_EXPORT });
            expect(accepted.status).to.equal(200);
            await new Promise((resolve) => setTimeout(resolve, 50));
            expect(forwarded.consentSignature).to.equal(
                envelope.consentSignature
            );
        });
    });

    describe('PDI iframe url', () => {
        /**
         * Calls the iframe url controller with a fake response and returns what it answered.
         */
        const callIframeURL = async (query: Record<string, unknown>) => {
            const result: { status?: number; body?: any; error?: any } = {};
            const res: any = {
                status: (code: number) => {
                    result.status = code;
                    return res;
                },
                json: (body: any) => {
                    result.body = body;
                    return res;
                },
            };
            await getIframeURL({ query } as any, res, (err?: any) => {
                result.error = err;
            });
            return result;
        };

        before(async () => {
            await User.create({
                internalID: 'pdi-user-1',
                email: 'pdi-user-1@security.test',
                userIdentifier: '65eed1cd59f9242b784f24c1',
            });
        });

        it('builds the url from a server-side ticket, without participant token or user identifier', async () => {
            const ticket = crypto.randomBytes(32).toString('hex');
            let ticketRequest: any;
            mock.onPost(`${CM_URI}consents/pdi/ticket`).reply((request) => {
                ticketRequest = request;
                return [201, { ticket, expiresIn: 60 }];
            });

            const result = await callIframeURL({
                userId: 'pdi-user-1',
                privacyNoticeId: CONSENT_ID,
            });

            expect(result.status).to.equal(200);
            const url = new URL(result.body.content.url);
            expect(url.origin + url.pathname).to.equal(
                `${CM_URI}consents/pdi/iframe`
            );
            expect([...url.searchParams.keys()]).to.have.members([
                'ticket',
                'privacyNoticeId',
            ]);
            expect(url.searchParams.get('ticket')).to.equal(ticket);
            expect(JSON.parse(ticketRequest.data)).to.deep.equal({
                userIdentifier: '65eed1cd59f9242b784f24c1',
            });
            const stored = await Configuration.findOne({}).lean();
            expect(ticketRequest.headers.Authorization).to.equal(
                `Bearer ${stored.consentJWT}`
            );
            expect(result.body.content.url).to.not.include(stored.consentJWT);
            expect(result.body.content.url).to.not.include(
                '65eed1cd59f9242b784f24c1'
            );
        });

        it('does not fall back to a participant token when the consent manager has no ticket route', async () => {
            const result = await callIframeURL({ userId: 'pdi-user-1' });

            expect(result.status).to.equal(undefined);
            expect(result.error).to.be.instanceOf(Error);
        });

        it('rejects a non-string user id', async () => {
            const result = await callIframeURL({ userId: { $ne: null } });

            expect(result.status).to.equal(400);
        });
    });
});
