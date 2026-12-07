import { guardedPost } from '../../utils/ssrfGuard';
import { peerGuardOptions } from '../../utils/trustedOrigins';
import { urlChecker } from '../../utils/urlChecker';
import {checkConnectorProxy} from "./proxy";
import {getProxy} from "../loaders/configuration";

/**
 * POST the data to the consumer connector, the endpoint is a peer value and goes through the SSRF guard
 */
export const consumerImport = async (
    endpoint: string,
    dataExchangeId: string,
    data: any,
    apiResponseRepresentation?: any,
    mimeType?: string
) => {
    if (!mimeType || mimeType === 'application/json') {
        return guardedPost(
            urlChecker(endpoint, 'consumer/import'),
            {
                providerDataExchange: dataExchangeId,
                data,
                apiResponseRepresentation,
            },
            {
                headers: {
                    'x-provider-data-exchange': dataExchangeId,
                    'x-api-response-representation': apiResponseRepresentation,
                    'Content-Type': 'application/json',
                },
                ...(await checkConnectorProxy({
                    dataExchangeId,
                    endpoint: endpoint,
                    configProxy: getProxy()
                }))
            },
            await peerGuardOptions()
        );
    } else {
        return guardedPost(
            urlChecker(endpoint, 'consumer/import'),
            data,
            {
                headers: {
                    'x-provider-data-exchange': dataExchangeId,
                    'x-api-response-representation': apiResponseRepresentation,
                    'content-Type': mimeType,
                },
                maxBodyLength: Infinity,
                ...(await checkConnectorProxy({
                    dataExchangeId,
                    endpoint: endpoint,
                    configProxy: getProxy()
                }))
            },
            await peerGuardOptions()
        );
    }
};
