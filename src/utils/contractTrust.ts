import { Catalog } from './types/catalog';
import { IData, IDataExchange } from './types/dataExchange';
import { handle } from '../libs/loaders/handler';
import { getCatalogData } from '../libs/third-party/catalog';
import { getContract } from '../libs/third-party/contract';
import {
    assertTrustedCatalogUrl,
    assertTrustedContractUrl,
    TrustError,
} from './trustedOrigins';

export type TrustedContract = {
    contractUrl: string;
    contract: any;
};

const MAX_PARTY_LOOKUPS = 30;

const trimSlashes = (value: string) => value.replace(/\/+$/, '');

const lastSegment = (value: unknown): string =>
    trimSlashes(String(value ?? '').split(/[?#]/)[0])
        .split('/')
        .pop();

const sameReference = (a: unknown, b: unknown): boolean =>
    !!a && !!b && (a === b || lastSegment(a) === lastSegment(b));

/**
 * Compares two connector endpoints, ignoring host case and trailing slashes
 */
export const sameEndpoint = (a?: string, b?: string): boolean => {
    try {
        const [x, y] = [new URL(a), new URL(b)];
        return (
            x.origin === y.origin &&
            trimSlashes(x.pathname) === trimSlashes(y.pathname)
        );
    } catch (e) {
        return false;
    }
};

const proxyKey = (proxy: any): string =>
    proxy?.host
        ? [
              proxy.protocol,
              proxy.host,
              proxy.port,
              proxy.username ?? '',
              proxy.password ?? '',
          ].join('|')
        : '';

const isEcosystem = (contract: any): boolean =>
    Array.isArray(contract?.serviceOfferings) &&
    contract.serviceOfferings.length > 0;

const toPlain = (value: any) =>
    typeof value?.toObject === 'function' ? value.toObject() : value;

/**
 * Stable key of a contract for the usage counters, insensitive to URL variants
 */
export const contractKey = (contractUrl: string): string =>
    Buffer.from(contractUrl.toLowerCase()).toString('base64');

/**
 * Fetches a contract from the trusted contract manager only
 */
export const fetchTrustedContract = async (
    contractUrl: string
): Promise<TrustedContract> => {
    const url = await assertTrustedContractUrl(contractUrl);
    let response: any;
    try {
        response = await getContract(url);
    } catch (e) {
        if (e instanceof TrustError) throw e;
        throw new TrustError(
            `Contract can not be retrieved: ${e.message}`,
            e?.response?.status === 404 ? 404 : 502
        );
    }
    const contract = response?.data;
    if (!contract || typeof contract !== 'object') {
        throw new TrustError('Contract can not be retrieved', 502);
    }
    return { contractUrl: url, contract };
};

/**
 * Only a contract signed by its parties and not revoked can be used
 */
export const assertContractSigned = (contract: any) => {
    if (contract?.status !== 'signed') {
        throw new TrustError(
            `Contract is not signed (status: ${contract?.status ?? 'unknown'})`
        );
    }
};

const contractOfferings = (contract: any): string[] =>
    isEcosystem(contract)
        ? contract.serviceOfferings.map((so: any) => so?.serviceOffering)
        : [contract?.serviceOffering];

const contractPurposes = (contract: any): string[] =>
    isEcosystem(contract)
        ? contract.serviceOfferings.map((so: any) => so?.serviceOffering)
        : (contract?.purpose ?? []).map((p: any) => p?.purpose);

const matchesMember = (member: any, participant: string, endpoint: string) =>
    sameReference(member?.participant, participant) ||
    sameEndpoint(member?.dataspaceEndpoint, endpoint);

const isRevokedMember = (
    contract: any,
    participant: string,
    endpoint: string
): boolean =>
    (contract?.revokedMembers ?? []).some((member: any) =>
        matchesMember(member, participant, endpoint)
    ) &&
    !(contract?.members ?? []).some((member: any) =>
        matchesMember(member, participant, endpoint)
    );

const consumerCandidates = (
    contract: any,
    dataExchange: IDataExchange
): string[] => {
    if (!isEcosystem(contract)) {
        return [contract?.dataConsumer].filter(Boolean);
    }
    const hints = [
        dataExchange.purposeId,
        ...((dataExchange.purposes ?? []) as IData[]).map(
            (p) => p?.serviceOffering
        ),
    ].filter(Boolean);
    const offerings = contract.serviceOfferings.filter(
        (so: any) => so?.participant
    );
    const hinted = offerings.filter((so: any) =>
        hints.some((hint) => sameReference(hint, so.serviceOffering))
    );
    return Array.from(
        new Set<string>(
            (hinted.length > 0 ? hinted : offerings).map(
                (so: any) => so.participant
            )
        )
    ).slice(0, MAX_PARTY_LOOKUPS);
};

/**
 * The endpoint receiving the data must be the connector of a party of the contract, resolved through the trusted catalog.
 * A proxy carried by the exchange must be the one this party declares in the catalog.
 */
export const assertConsumerIsParty = async (
    contract: any,
    dataExchange: IDataExchange
) => {
    const endpoint = dataExchange.consumerEndpoint;
    for (const participant of consumerCandidates(contract, dataExchange)) {
        if (isRevokedMember(contract, participant, endpoint)) continue;
        try {
            const [participantSD] = await handle(getCatalogData(participant));
            if (sameEndpoint(participantSD?.dataspaceEndpoint, endpoint)) {
                const proxy = proxyKey(toPlain(dataExchange.consumerProxy));
                if (
                    proxy &&
                    proxy !== proxyKey(participantSD?.dataspaceConnectorProxy)
                ) {
                    break;
                }
                return;
            }
        } catch (e) {
            continue;
        }
    }
    throw new TrustError('Consumer endpoint is not a party of the contract');
};

const chainPairs = (services: any[]): string[] =>
    (services ?? []).flatMap((service: any) => [
        `${service?.participant}|${service?.service}`,
        ...(service?.pre ?? []).flatMap((pre: any) =>
            chainPairs(Array.isArray(pre) ? pre : [pre])
        ),
    ]);

const chainParticipants = (services: any[]): string[] =>
    (services ?? []).flatMap((service: any) => [
        service?.participant,
        ...(service?.pre ?? []).flatMap((pre: any) =>
            chainParticipants(Array.isArray(pre) ? pre : [pre])
        ),
    ]);

/**
 * A service chain carried by an exchange must be one of the contract, with the same participants and services
 */
export const assertServiceChainInContract = async (
    contract: any,
    dataExchange: IDataExchange
) => {
    const chain: any = toPlain(dataExchange.serviceChain);
    if (!chain?.services || chain.services.length === 0) return;

    const reference = (contract?.serviceChains ?? []).find(
        (element: any) =>
            !!chain.catalogId &&
            (element?.catalogId === chain.catalogId ||
                element?.serviceChainId === chain.catalogId)
    );
    if (!reference) {
        throw new TrustError('Service chain is not part of the contract');
    }

    const allowed = new Set(chainPairs(reference.services));
    if (chainPairs(chain.services).some((pair) => !allowed.has(pair))) {
        throw new TrustError('Service chain does not match the contract');
    }

    for (const participant of chainParticipants(chain.services)) {
        await assertTrustedCatalogUrl(participant);
    }
};

/**
 * A resource must be registered and enabled in the local catalog of this connector.
 * PDC_LOCAL_CATALOG_CHECK=lenient only refuses resources explicitly disabled.
 */
export const assertLocalResourceEnabled = async (
    resourceUrl: string,
    mode?: 'strict' | 'lenient'
) => {
    const strict =
        (mode ?? process.env.PDC_LOCAL_CATALOG_CHECK) !== 'lenient';
    const entries = await Catalog.find({
        resourceId: lastSegment(resourceUrl),
    }).lean();
    if (entries.some((entry: any) => entry.enabled === true)) return;
    if (entries.length > 0 || strict) {
        throw new TrustError(
            'Resource is not enabled in the catalog of this connector'
        );
    }
};

const declaredResources = async (
    offering: string,
    type: 'dataResources' | 'softwareResources'
): Promise<string[]> => {
    await assertTrustedCatalogUrl(offering);
    let offeringSD: any;
    try {
        [offeringSD] = await handle(getCatalogData(offering));
    } catch (e) {
        throw new TrustError('Service offering can not be retrieved', 502);
    }
    return (offeringSD?.[type] ?? []).map((element: any) =>
        typeof element === 'string' ? element : element?.resource
    );
};

/**
 * Provider side: every resource must come from the trusted catalog, belong to an offering of the contract and be enabled locally
 */
export const assertResourcesTrusted = async (
    contract: any,
    dataExchange: IDataExchange
) => {
    const all: IData[] = dataExchange.resources ?? [];
    const resources = all.filter((element) => element?.resource);
    if (resources.length === 0) {
        throw new TrustError('No resource to export', 400);
    }

    const offering = all[0]?.serviceOffering;
    if (
        !offering ||
        resources.some((element) => element.serviceOffering !== offering)
    ) {
        throw new TrustError(
            'Resources must belong to one service offering',
            400
        );
    }

    if (!contractOfferings(contract).some((so) => sameReference(so, offering))) {
        throw new TrustError(
            'Service offering is not referenced by the contract'
        );
    }

    await assertLocalResourceEnabled(offering, 'lenient');
    const declared = await declaredResources(offering, 'dataResources');

    for (const element of resources) {
        await assertTrustedCatalogUrl(element.resource);
        if (!declared.includes(element.resource)) {
            throw new TrustError(
                'Resource is not part of the service offering'
            );
        }
        await assertLocalResourceEnabled(element.resource);
    }
};

/**
 * Consumer side: every purpose must come from the trusted catalog, belong to an offering of a signed trusted contract and be enabled locally
 */
export const assertPurposesTrusted = async (dataExchange: IDataExchange) => {
    const { contract } = await fetchTrustedContract(dataExchange.contract);
    assertContractSigned(contract);

    const declared: { [offering: string]: string[] } = {};

    const purposes: IData[] = dataExchange.purposes ?? [];

    for (const purpose of purposes) {
        await assertTrustedCatalogUrl(purpose?.resource);
        const offering = purpose.serviceOffering;
        if (
            !offering ||
            !contractPurposes(contract).some((so) => sameReference(so, offering))
        ) {
            throw new TrustError('Purpose is not referenced by the contract');
        }
        declared[offering] =
            declared[offering] ??
            (await declaredResources(offering, 'softwareResources'));
        if (!declared[offering].includes(purpose.resource)) {
            throw new TrustError('Resource is not part of the purpose');
        }
        await assertLocalResourceEnabled(purpose.resource);
    }
};

/**
 * Provider side gate: trusted signed contract, consumer endpoint party of it, service chain and resources covered by it
 */
export const authorizeProviderExport = async (
    dataExchange: IDataExchange,
    hasPayload: boolean
): Promise<TrustedContract> => {
    const trusted = await fetchTrustedContract(dataExchange.contract);
    assertContractSigned(trusted.contract);

    const chain: any = toPlain(dataExchange.serviceChain);
    const hasChain = chain?.services?.length > 0;

    if (dataExchange.consumerEndpoint) {
        await assertConsumerIsParty(trusted.contract, dataExchange);
    } else if (!hasChain) {
        throw new TrustError('No consumer endpoint to export to', 400);
    }

    await assertServiceChainInContract(trusted.contract, dataExchange);

    if (!hasPayload) {
        await assertResourcesTrusted(trusted.contract, dataExchange);
    }

    return trusted;
};
