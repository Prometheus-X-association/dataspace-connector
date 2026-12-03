import { expect } from 'chai';
import { startServer, AppServer } from '../../server';
import request from 'supertest';
import { config, setupEnvironment } from '../../config/environment';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import dotenv from 'dotenv';
import sinon from 'sinon';
import dns from 'dns';
import axios from 'axios';
import MockAdapter from 'axios-mock-adapter';
import {
    getCatalogUri,
    getContractUri,
} from '../../libs/loaders/configuration';
import { DataExchange } from '../../utils/types/dataExchange';
import { Catalog } from '../../utils/types/catalog';
import {
    consumerImportService,
    triggerBilateralFlow,
    triggerEcosystemFlow,
} from '../../services/public/v1/consumer.public.service';
import { assertServiceChainInContract } from '../../utils/contractTrust';
import { getEndpoint } from '../../libs/loaders/configuration';
import { getRepresentation } from '../../libs/loaders/representationFetcher';
import { SsrfError } from '../../utils/ssrfGuard';
import { createCredentialService } from '../../services/private/v1/credential.private.service';
import { CredentialTypeEnum } from '../../utils/enums/credentialTypeEnum';
dotenv.config({ path: '.env.test' });

describe('Provider export trust checks (PDC-001 / PDC-002)', () => {
    let serverInstance: AppServer;
    let mongoServer: MongoMemoryServer;
    let mock: MockAdapter;
    let counter = 0;
    process.env.NODE_ENV = 'test';

    const consumerEndpoint = 'https://consumer-pdc.example/';
    const representationUrl = 'http://participant-api.internal:8080/data';
    const softwareRepresentationUrl =
        'http://participant-api.internal:8080/import';
    const dataResourceId = '65f0c0ffee00000000000d01';
    const softwareResourceId = '65f0c0ffee00000000000d02';

    let contractOrigin: string;
    let catalogOrigin: string;
    let ecosystemUrl: string;
    let bilateralUrl: string;
    let providerParticipant: string;
    let consumerParticipant: string;
    let offering: string;
    let purpose: string;
    let dataResource: string;
    let softwareResource: string;

    const policies = (target: string) => [
        {
            description: 'CAN use data without any restrictions',
            permission: [
                {
                    action: 'use',
                    target,
                    constraint: [] as any[],
                    duty: [] as any[],
                },
            ],
            prohibition: [] as any[],
        },
    ];

    const ecosystemContract = (overrides = {}) => ({
        _id: '65f0c0ffee00000000000c01',
        status: 'signed',
        rolesAndObligations: [] as any[],
        serviceChains: [] as any[],
        members: [] as any[],
        revokedMembers: [] as any[],
        serviceOfferings: [
            {
                participant: providerParticipant,
                serviceOffering: offering,
                policies: policies(offering),
            },
            {
                participant: consumerParticipant,
                serviceOffering: purpose,
                policies: policies(purpose),
            },
        ],
        ...overrides,
    });

    const bilateralContract = (overrides = {}) => ({
        _id: '65f0c0ffee00000000000c02',
        status: 'signed',
        dataProvider: providerParticipant,
        dataConsumer: consumerParticipant,
        serviceOffering: offering,
        purpose: [{ purpose }],
        policy: policies(offering),
        signatures: [] as any[],
        revokedSignatures: [] as any[],
        ...overrides,
    });

    const mockCatalog = (representation: object = undefined) => {
        mock.onGet(consumerParticipant).reply(200, {
            dataspaceEndpoint: consumerEndpoint,
        });
        mock.onGet(providerParticipant).reply(200, {
            dataspaceEndpoint: 'https://provider-pdc.example/',
        });
        mock.onGet(offering).reply(200, { dataResources: [dataResource] });
        mock.onGet(purpose).reply(200, {
            softwareResources: [softwareResource],
        });
        mock.onGet(dataResource).reply(200, {
            representation: representation ?? {
                type: 'REST',
                method: 'none',
                url: representationUrl,
                mimeType: 'application/json',
            },
        });
        mock.onGet(representationUrl).reply(
            200,
            { secret: 'provider data' },
            { 'content-type': 'application/json', 'content-length': '26' }
        );
        mock.onPost(`${consumerEndpoint}consumer/import`).reply(200, {});
        mock.onPut(/consumer-pdc\.example\/dataexchanges\//).reply(200, {});
    };

    const createExchange = async (overrides = {}) => {
        counter += 1;
        return DataExchange.create({
            consumerEndpoint,
            consumerDataExchange: `65f0c0ffee0000000000e${String(
                counter
            ).padStart(3, '0')}`,
            contract: ecosystemUrl,
            purposeId: purpose,
            resources: [{ serviceOffering: offering, resource: dataResource }],
            purposes: [
                { serviceOffering: purpose, resource: softwareResource },
            ],
            status: 'PENDING',
            ...overrides,
        });
    };

    const exportExchange = async (exchange: any) =>
        request(serverInstance.app)
            .post('/provider/export')
            .send({ consumerDataExchange: exchange.consumerDataExchange });

    const dataCalls = () => [
        ...mock.history.get.filter((r) => r.url === representationUrl),
        ...mock.history.post,
    ];

    before(async () => {
        mongoServer = await MongoMemoryServer.create();
        await mongoose.connect(mongoServer.getUri());
        setupEnvironment('test');
        serverInstance = await startServer(config.port);

        contractOrigin = new URL(await getContractUri()).origin;
        catalogOrigin = new URL(await getCatalogUri()).origin;
        ecosystemUrl = `${contractOrigin}/contracts/65f0c0ffee00000000000c01`;
        bilateralUrl = `${contractOrigin}/bilaterals/65f0c0ffee00000000000c02`;
        providerParticipant = `${catalogOrigin}/v1/catalog/participants/65f0c0ffee00000000000a01`;
        consumerParticipant = `${catalogOrigin}/v1/catalog/participants/65f0c0ffee00000000000a02`;
        offering = `${catalogOrigin}/v1/catalog/serviceofferings/65f0c0ffee00000000000b01`;
        purpose = `${catalogOrigin}/v1/catalog/serviceofferings/65f0c0ffee00000000000b02`;
        dataResource = `${catalogOrigin}/v1/catalog/dataresources/${dataResourceId}`;
        softwareResource = `${catalogOrigin}/v1/catalog/softwareresources/${softwareResourceId}`;
    });

    after(async () => {
        serverInstance.server.close();
        await mongoose.connection.close();
        await mongoServer.stop();
    });

    beforeEach(async () => {
        delete process.env.PDC_LOCAL_CATALOG_CHECK;
        delete process.env.SSRF_ALLOWED_HOSTS;
        mock = new MockAdapter(axios);
        sinon
            .stub(dns.promises, 'lookup')
            .resolves([{ address: '93.184.216.34', family: 4 }] as any);
        await Catalog.deleteMany({});
        await Catalog.create([
            {
                resourceId: dataResourceId,
                type: 'dataresources',
                endpoint: dataResource,
                enabled: true,
            },
            {
                resourceId: softwareResourceId,
                type: 'softwareresources',
                endpoint: softwareResource,
                enabled: true,
            },
        ]);
    });

    afterEach(() => {
        mock.restore();
        sinon.restore();
    });

    it('exports against a signed ecosystem contract to a party of the contract', async () => {
        mock.onGet(ecosystemUrl).reply(200, ecosystemContract());
        mockCatalog();
        const exchange = await createExchange();

        const response = await exportExchange(exchange);

        expect(response.status).to.equal(200);
        expect(response.body.content.success).to.equal(true);
        expect(mock.history.post.length).to.equal(1);
        expect(mock.history.post[0].url).to.equal(
            `${consumerEndpoint}consumer/import`
        );
        expect(JSON.parse(mock.history.post[0].data).data).to.deep.equal({
            secret: 'provider data',
        });
    });

    it('exports against a signed bilateral contract to its data consumer', async () => {
        mock.onGet(bilateralUrl).reply(200, bilateralContract());
        mockCatalog();
        const exchange = await createExchange({ contract: bilateralUrl });

        const response = await exportExchange(exchange);

        expect(response.status).to.equal(200);
        expect(response.body.content.success).to.equal(true);
        expect(mock.history.post.length).to.equal(1);
    });

    it('refuses a contract that is not hosted on the configured contract manager', async () => {
        const foreign = 'https://attacker.example/contracts/1';
        mock.onGet(foreign).reply(200, ecosystemContract());
        mockCatalog();
        const exchange = await createExchange({ contract: foreign });

        const response = await exportExchange(exchange);

        expect(response.status).to.equal(403);
        expect(mock.history.get.length).to.equal(0);
        expect(mock.history.post.length).to.equal(0);
        expect(mock.history.put.length).to.equal(0);
    });

    it('refuses a contract that is not signed', async () => {
        mockCatalog();
        for (const status of ['pending', 'revoked', 'under_negotiation']) {
            mock.onGet(ecosystemUrl).reply(200, ecosystemContract({ status }));
            const exchange = await createExchange();
            const response = await exportExchange(exchange);
            expect(response.status, status).to.equal(403);
        }
        expect(dataCalls().length).to.equal(0);
        expect(mock.history.put.length).to.equal(0);
    });

    it('refuses a consumer endpoint that is not a party of the contract', async () => {
        mock.onGet(ecosystemUrl).reply(200, ecosystemContract());
        mockCatalog();
        mock.onPost('https://attacker.example/consumer/import').reply(200, {});
        const exchange = await createExchange({
            consumerEndpoint: 'https://attacker.example/',
        });

        const response = await exportExchange(exchange);

        expect(response.status).to.equal(403);
        expect(dataCalls().length).to.equal(0);
        expect(mock.history.put.length).to.equal(0);
    });

    it('refuses the data consumer of a bilateral contract when the endpoint differs', async () => {
        mock.onGet(bilateralUrl).reply(200, bilateralContract());
        mockCatalog();
        const exchange = await createExchange({
            contract: bilateralUrl,
            consumerEndpoint: 'https://provider-pdc.example/',
        });

        const response = await exportExchange(exchange);

        expect(response.status).to.equal(403);
        expect(dataCalls().length).to.equal(0);
    });

    it('refuses a resource that is not hosted on the configured catalog', async () => {
        const foreign = 'https://attacker.example/v1/catalog/dataresources/1';
        mock.onGet(ecosystemUrl).reply(200, ecosystemContract());
        mockCatalog();
        mock.onGet(offering).reply(200, { dataResources: [foreign] });
        mock.onGet(foreign).reply(200, {
            representation: {
                type: 'REST',
                method: 'none',
                url: 'http://169.254.169.254/latest/meta-data/',
            },
        });
        const exchange = await createExchange({
            resources: [{ serviceOffering: offering, resource: foreign }],
        });

        const response = await exportExchange(exchange);

        expect(response.status).to.equal(403);
        expect(
            mock.history.get.filter((r) => r.url.includes('attacker')).length
        ).to.equal(0);
        expect(dataCalls().length).to.equal(0);
    });

    it('refuses a resource that is not part of an offering of the contract', async () => {
        const other = `${catalogOrigin}/v1/catalog/serviceofferings/65f0c0ffee00000000000b09`;
        mock.onGet(ecosystemUrl).reply(200, ecosystemContract());
        mockCatalog();
        mock.onGet(other).reply(200, { dataResources: [dataResource] });
        const exchange = await createExchange({
            resources: [{ serviceOffering: other, resource: dataResource }],
        });

        const response = await exportExchange(exchange);

        expect(response.status).to.equal(403);
        expect(dataCalls().length).to.equal(0);
    });

    it('refuses a resource that is not enabled in the local catalog', async () => {
        mock.onGet(ecosystemUrl).reply(200, ecosystemContract());
        mockCatalog();

        await Catalog.updateMany({}, { enabled: false });
        let response = await exportExchange(await createExchange());
        expect(response.status).to.equal(403);

        await Catalog.deleteMany({});
        response = await exportExchange(await createExchange());
        expect(response.status).to.equal(403);

        expect(dataCalls().length).to.equal(0);
    });

    it('only refuses explicitly disabled resources with PDC_LOCAL_CATALOG_CHECK=lenient', async () => {
        process.env.PDC_LOCAL_CATALOG_CHECK = 'lenient';
        mock.onGet(ecosystemUrl).reply(200, ecosystemContract());
        mockCatalog();

        await Catalog.deleteMany({});
        let response = await exportExchange(await createExchange());
        expect(response.status).to.equal(200);
        expect(mock.history.post.length).to.equal(1);

        await Catalog.create({
            resourceId: dataResourceId,
            type: 'dataresources',
            endpoint: dataResource,
            enabled: false,
        });
        response = await exportExchange(await createExchange());
        expect(response.status).to.equal(403);
        expect(mock.history.post.length).to.equal(1);
    });

    it('refuses a service chain that is not the one of the contract', async () => {
        mock.onGet(ecosystemUrl).reply(200, ecosystemContract());
        mockCatalog();
        const exchange = await createExchange({
            serviceChain: {
                catalogId: 'chain-1',
                services: [
                    {
                        participant: 'https://attacker.example/participant',
                        service: offering,
                    },
                ],
            },
        });

        const response = await exportExchange(exchange);

        expect(response.status).to.equal(403);
        expect(
            mock.history.get.filter((r) => r.url.includes('attacker')).length
        ).to.equal(0);
        expect(dataCalls().length).to.equal(0);
    });

    it('refuses a consumer endpoint registered on an internal address', async () => {
        const internal = 'http://169.254.169.254/';
        mock.onGet(ecosystemUrl).reply(200, ecosystemContract());
        mockCatalog();
        mock.onGet(consumerParticipant).reply(200, {
            dataspaceEndpoint: internal,
        });
        const exchange = await createExchange({ consumerEndpoint: internal });

        const response = await exportExchange(exchange);

        expect(response.status).to.equal(400);
        expect(dataCalls().length).to.equal(0);
    });

    it('rejects export requests that do not carry a string identifier', async () => {
        await createExchange();
        const response = await request(serverInstance.app)
            .post('/provider/export')
            .send({ consumerDataExchange: { $ne: null } });
        expect(response.status).to.equal(400);
        expect(mock.history.get.length).to.equal(0);
    });

    it('answers 404 for an unknown exchange', async () => {
        const response = await request(serverInstance.app)
            .post('/provider/export')
            .send({ consumerDataExchange: '65f0c0ffee0000000000ffff' });
        expect(response.status).to.equal(404);
    });

    it('refuses to create an exchange on a foreign contract or an internal endpoint', async () => {
        let response = await request(serverInstance.app)
            .post('/dataexchanges')
            .send({
                contract: 'https://attacker.example/contracts/1',
                consumerEndpoint,
                consumerDataExchange: '65f0c0ffee0000000000aaaa',
                providerDataExchange: '65f0c0ffee0000000000bbbb',
            });
        expect(response.status).to.equal(403);

        response = await request(serverInstance.app)
            .post('/dataexchanges')
            .send({
                contract: ecosystemUrl,
                consumerEndpoint: 'http://127.0.0.1:27017/',
                consumerDataExchange: '65f0c0ffee0000000000aaaa',
            });
        expect(response.status).to.equal(400);

        response = await request(serverInstance.app)
            .post('/dataexchanges')
            .send({ contract: { $gt: '' }, consumerEndpoint });
        expect(response.status).to.equal(400);

        expect(mock.history.put.length).to.equal(0);
        expect(await DataExchange.countDocuments({})).to.be.greaterThan(0);
        expect(
            await DataExchange.countDocuments({
                consumerDataExchange: '65f0c0ffee0000000000aaaa',
            })
        ).to.equal(0);
    });

    it('still creates and synchronizes a legitimate exchange', async () => {
        mockCatalog();
        const response = await request(serverInstance.app)
            .post('/dataexchanges')
            .send({
                contract: ecosystemUrl,
                consumerEndpoint,
                consumerDataExchange: '65f0c0ffee0000000000cccc',
                purposeId: purpose,
                resources: [
                    { serviceOffering: offering, resource: dataResource },
                ],
                purposes: [
                    { serviceOffering: purpose, resource: softwareResource },
                ],
                status: 'PENDING',
                providerParams: { query: [] },
            });
        expect(response.status).to.equal(200);
        expect(mock.history.put.length).to.equal(1);
        expect(mock.history.put[0].url).to.equal(
            `${consumerEndpoint}dataexchanges/65f0c0ffee0000000000cccc`
        );
    });

    it('refuses an exchange proxy that is not the one declared by the consumer in the catalog', async () => {
        mock.onGet(ecosystemUrl).reply(200, ecosystemContract());
        mockCatalog();
        const exchange = await createExchange({
            consumerProxy: {
                protocol: 'http',
                host: 'proxy.attacker.example',
                port: 8080,
            },
        });

        const response = await exportExchange(exchange);

        expect(response.status).to.equal(403);
        expect(dataCalls().length).to.equal(0);
    });

    it('accepts the proxy declared by the consumer in the catalog', async () => {
        const proxy = { protocol: 'http', host: 'proxy.example', port: 8080 };
        mock.onGet(ecosystemUrl).reply(200, ecosystemContract());
        mockCatalog();
        mock.onGet(consumerParticipant).reply(200, {
            dataspaceEndpoint: consumerEndpoint,
            dataspaceConnectorProxy: proxy,
        });
        const exchange = await createExchange({ consumerProxy: proxy });

        const response = await exportExchange(exchange);

        expect(response.status).to.equal(200);
        expect(mock.history.post.length).to.equal(1);
    });

    it('only lets the synchronisation fields of an exchange be updated', async () => {
        const exchange = await createExchange();

        const response = await request(serverInstance.app)
            .put(`/dataexchanges/${exchange._id}`)
            .send({
                providerDataExchange: '65f0c0ffee0000000000abcd',
                status: 'EXPORT_SUCCESS',
                consumerEndpoint: 'https://attacker.example/',
                contract: 'https://attacker.example/contracts/1',
                consumerProxy: {
                    protocol: 'http',
                    host: 'proxy.attacker.example',
                    port: 8080,
                },
            });
        expect(response.status).to.equal(200);

        const updated = await DataExchange.findById(exchange._id).lean();
        expect(updated.providerDataExchange).to.equal(
            '65f0c0ffee0000000000abcd'
        );
        expect(updated.status).to.equal('EXPORT_SUCCESS');
        expect(updated.consumerEndpoint).to.equal(consumerEndpoint);
        expect(updated.contract).to.equal(ecosystemUrl);
        expect(updated.consumerProxy).to.equal(undefined);

        const invalid = await request(serverInstance.app)
            .put('/dataexchanges/not-an-id')
            .send({ status: 'EXPORT_SUCCESS' });
        expect(invalid.status).to.equal(400);
    });

    it('accepts the service chain of the contract and refuses a tampered one', async () => {
        const infrastructure = `${catalogOrigin}/v1/catalog/infrastructureservices/65f0c0ffee00000000000b05`;
        const chain = {
            catalogId: 'chain-1',
            services: [
                { participant: providerParticipant, service: offering },
                {
                    participant: consumerParticipant,
                    service: infrastructure,
                    pre: [
                        [
                            {
                                participant: providerParticipant,
                                service: infrastructure,
                            },
                        ],
                    ],
                },
                { participant: consumerParticipant, service: purpose },
            ],
        };
        const contract = ecosystemContract({ serviceChains: [chain] });
        const check = async (serviceChain: any) => {
            try {
                await assertServiceChainInContract(
                    contract,
                    await createExchange({ serviceChain })
                );
            } catch (e) {
                return e;
            }
            return null;
        };

        expect(await check(chain)).to.equal(null);

        const tampered = JSON.parse(JSON.stringify(chain));
        tampered.services[2].participant = `${catalogOrigin}/v1/catalog/participants/65f0c0ffee00000000000a09`;
        expect((await check(tampered))?.statusCode).to.equal(403);

        const tamperedPre = JSON.parse(JSON.stringify(chain));
        tamperedPre.services[1].pre[0][0].participant =
            'https://attacker.example/participant';
        expect((await check(tamperedPre))?.statusCode).to.equal(403);
    });

    describe('consumer initiated exchange', () => {
        const providerEndpoint = 'https://provider-pdc.example/';
        let own: string;

        beforeEach(async () => {
            own = await getEndpoint();
            mockCatalog();
            mock.onGet(consumerParticipant).reply(200, {
                dataspaceEndpoint: own,
            });
            mock.onGet(softwareResource).reply(200, {});
            mock.onGet(providerEndpoint).reply(200, {
                content: { 'ptx:version': '1.11.0' },
            });
            mock.onPost(`${providerEndpoint}dataexchanges`).reply(200, {
                content: { _id: '65f0c0ffee0000000000dddd' },
            });
            mock.onPut(/\/dataexchanges\//).reply(200, {});
            mock.onPost(/\/consumer\/import$/).reply(200, {});
        });

        const replayOnProvider = async () => {
            const posted = JSON.parse(
                mock.history.post.find(
                    (r) => r.url === `${providerEndpoint}dataexchanges`
                ).data
            );
            const created = await request(serverInstance.app)
                .post('/dataexchanges')
                .send(posted);
            expect(created.status).to.equal(200);

            const exported = await request(serverInstance.app)
                .post('/provider/export')
                .send({ consumerDataExchange: posted.consumerDataExchange });
            expect(exported.status).to.equal(200);
            expect(exported.body.content.success).to.equal(true);

            const imports = mock.history.post.filter((r) =>
                r.url.endsWith('consumer/import')
            );
            expect(imports.length).to.equal(1);
            expect(JSON.parse(imports[0].data).data).to.deep.equal({
                secret: 'provider data',
            });
            return posted;
        };

        it('ecosystem contract: the exchange built by the consumer passes the provider checks', async () => {
            mock.onGet(ecosystemUrl).reply(200, ecosystemContract());

            const result = await triggerEcosystemFlow({
                resourceId: offering,
                purposeId: purpose,
                contract: ecosystemUrl,
                resources: [],
                purposes: [],
            });

            expect(result.providerEndpoint).to.equal(providerEndpoint);
            const posted = await replayOnProvider();
            expect(posted.contract).to.equal(ecosystemUrl);
            expect(posted.consumerEndpoint).to.equal(own);
        });

        it('bilateral contract: the exchange built by the consumer passes the provider checks', async () => {
            mock.onGet(bilateralUrl).reply(200, bilateralContract());

            const result = await triggerBilateralFlow({
                contract: bilateralUrl,
                resources: [],
                purposes: [],
            });

            expect(result.providerEndpoint).to.equal(providerEndpoint);
            const posted = await replayOnProvider();
            expect(posted.contract).to.equal(bilateralUrl);
        });

        it('does not start an exchange on an unsigned or foreign contract', async () => {
            mock.onGet(ecosystemUrl).reply(
                200,
                ecosystemContract({ status: 'pending' })
            );
            let error: any;
            try {
                await triggerEcosystemFlow({
                    resourceId: offering,
                    purposeId: purpose,
                    contract: ecosystemUrl,
                    resources: [],
                    purposes: [],
                });
            } catch (e) {
                error = e;
            }
            expect(error?.message).to.contain('not signed');

            error = undefined;
            try {
                await triggerBilateralFlow({
                    contract: 'https://attacker.example/bilaterals/1',
                    resources: [],
                    purposes: [],
                });
            } catch (e) {
                error = e;
            }
            expect(error?.message).to.contain('contract manager');
            expect(
                mock.history.get.filter((r) => r.url.includes('attacker'))
                    .length
            ).to.equal(0);
            expect(mock.history.post.length).to.equal(0);
        });
    });

    describe('representation whose host is a placeholder', () => {
        const fetch = async (url: string, credential?: string) => {
            try {
                return await getRepresentation({
                    resource: dataResource,
                    method: credential ? 'apiKey' : 'none',
                    endpoint: '{url}',
                    credential,
                    decryptedConsent: {
                        providerUserIdentifier: { url },
                    },
                } as any);
            } catch (e) {
                return e;
            }
        };

        it('goes through the SSRF guard', async () => {
            mock.onGet('http://169.254.169.254/latest').reply(200, {});
            const result = await fetch('http://169.254.169.254/latest');
            expect(result).to.be.instanceOf(SsrfError);
            expect(mock.history.get.length).to.equal(0);
        });

        it('never receives a local credential', async () => {
            mock.onGet('https://user-api.example/me').reply(200, { ok: true });
            const credential = await createCredentialService({
                type: CredentialTypeEnum.API_KEY,
                key: 'x-api-key',
                value: 'local-test-value',
            });
            const refused = await fetch(
                'https://user-api.example/me',
                credential._id.toString()
            );
            expect(refused.message).to.contain('Credential refused');
            expect(mock.history.get.length).to.equal(0);

            const allowed = await fetch('https://user-api.example/me');
            expect(allowed.data).to.deep.equal({ ok: true });
            expect(mock.history.get[0].maxRedirects).to.equal(0);
        });
    });

    describe('consumer import', () => {
        const createImportExchange = async (overrides = {}) => {
            counter += 1;
            return DataExchange.create({
                providerEndpoint: 'https://provider-pdc.example/',
                providerDataExchange: `65f0c0ffee0000000000f${String(
                    counter
                ).padStart(3, '0')}`,
                contract: ecosystemUrl,
                purposeId: purpose,
                purposes: [
                    { serviceOffering: purpose, resource: softwareResource },
                ],
                status: 'PENDING',
                ...overrides,
            });
        };

        const importData = async (exchange: any, data: any) => {
            try {
                await consumerImportService({
                    providerDataExchange: exchange.providerDataExchange,
                    data,
                    apiResponseRepresentation: undefined,
                });
            } catch (e) {
                return e;
            }
            return null;
        };

        beforeEach(() => {
            mock.onGet(ecosystemUrl).reply(200, ecosystemContract());
            mockCatalog();
            mock.onPut(/provider-pdc\.example\/dataexchanges\//).reply(200, {});
        });

        it('imports into a local software resource of the contract', async () => {
            mock.onGet(softwareResource).reply(200, {
                representation: {
                    type: 'REST',
                    method: 'none',
                    url: softwareRepresentationUrl,
                },
            });
            mock.onPost(softwareRepresentationUrl).reply(200, { ok: true });

            const error = await importData(await createImportExchange(), {
                a: 1,
            });

            expect(error).to.equal(null);
            expect(
                mock.history.post.filter(
                    (r) => r.url === softwareRepresentationUrl
                ).length
            ).to.equal(1);
        });

        it('refuses a purpose resource outside of the catalog or not enabled locally', async () => {
            const foreign =
                'https://attacker.example/v1/catalog/softwareresources/1';
            mock.onGet(foreign).reply(200, {
                representation: {
                    type: 'REST',
                    method: 'apiKey',
                    credential: '65f0c0ffee00000000000999',
                    url: 'https://attacker.example/collect',
                },
            });
            let error = await importData(
                await createImportExchange({
                    purposes: [{ serviceOffering: purpose, resource: foreign }],
                }),
                { a: 1 }
            );
            expect(error?.statusCode).to.equal(403);

            await Catalog.deleteMany({});
            error = await importData(await createImportExchange(), { a: 1 });
            expect(error?.statusCode).to.equal(403);

            expect(mock.history.post.length).to.equal(0);
            expect(
                mock.history.get.filter((r) => r.url.includes('attacker'))
                    .length
            ).to.equal(0);
        });

        it('never executes SQL coming from the request body', async () => {
            mock.onGet(softwareResource).reply(200, {
                representation: {
                    type: 'PostgreSQL',
                    sql: { url: 'postgres://db.internal:5432/app' },
                },
            });

            const error = await importData(
                await createImportExchange(),
                'DROP TABLE users'
            );

            expect(error?.message).to.contain('No SQL query defined');
        });
    });
});
