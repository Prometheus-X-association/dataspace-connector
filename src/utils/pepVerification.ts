import { AccessRequest, PEP } from '../access-control/PolicyEnforcementPoint';
import { Regexes } from './regexes';
import { Logger } from '../libs/loggers';
import { config } from '../config/environment';
import jwt from 'jsonwebtoken';
import { getEndpoint } from '../libs/loaders/configuration';
import { urlChecker } from './urlChecker';
import Billing, { BillingTypes } from '../access-control/Billing';
import {
    assertContractSigned,
    contractKey,
    fetchTrustedContract,
} from './contractTrust';
import { assertTrustedContractUrl } from './trustedOrigins';

export type PEPResult = {
    success: boolean;
    contractID: string;
    resourceID: string;
};
export type PEPVerificationPayload = {
    consumerID?: string;
    targetResource: string;
    referenceURL: string;
    referenceData?: any;
};

/**
 * PEP verification against a signed contract of the trusted contract manager
 * @param params
 */
export const pepVerification = async (
    params: PEPVerificationPayload
): Promise<PEPResult> => {
    let resourceID;

    try {
        const trusted = params.referenceData
            ? {
                  contractUrl: await assertTrustedContractUrl(
                      params.referenceURL
                  ),
                  contract: params.referenceData,
              }
            : await fetchTrustedContract(params.referenceURL);
        assertContractSigned(trusted.contract);

        const contractSD = trusted.contractUrl;
        const contract = { data: trusted.contract };
        const accessRequest = new AccessRequest(
            params.targetResource,
            contractSD
        );
        accessRequest.setReferenceData(trusted.contract);
        const { consumerID } = params;

        if (
            contractSD.includes('contracts') &&
            contract.data.serviceOfferings?.length > 0
        ) {
            accessRequest.setDataPath('serviceOfferings.policies');
            const target = params.targetResource;

            if (target?.match(Regexes.http)) {
                // Split the string by backslash and get the last element
                const pathElements = params.targetResource.split('/');
                resourceID = pathElements[pathElements.length - 1];
            } else {
                resourceID = params.targetResource;
            }
        } else {
            accessRequest.setDataPath('policy');
            const target = params.targetResource;

            // why ?
            if (target.match(Regexes.http)) {
                // Split the string by backslash and get the last element
                const pathElements = params.targetResource.split('/');
                resourceID = pathElements[pathElements.length - 1];
            } else {
                resourceID = params.targetResource;
            }
        }
        const contractID = contractKey(contractSD);
        const token = jwt.sign({ internal: true }, config.jwtInternalSecretKey);

        accessRequest.addFetcherConfig('count', {
            url: urlChecker(
                await getEndpoint(),
                `internal/leftoperands/count/${contractID}/${resourceID}`
            ),
            remoteValue: 'content.count',
            token,
        });

        // Add fetcher config for leftOperand used in billing rules
        accessRequest.addFetcherConfig(BillingTypes.payAmount, {
            payload: {
                consumerID,
                contractID,
                resourceID,
            },
            service: Billing.payAmount,
            // path to the data if needed
            remoteValue: 'payAmount',
        });
        accessRequest.addFetcherConfig(BillingTypes.limitDate, {
            payload: {
                consumerID,
                contractID,
                resourceID,
            },
            service: Billing.limitDate,
            remoteValue: 'limitDate',
        });
        accessRequest.addFetcherConfig(BillingTypes.usageCount, {
            payload: {
                consumerID,
                contractID,
                resourceID,
            },
            service: Billing.usageCount,
            remoteValue: 'usageCount',
        });

        const success = await PEP.requestAction(accessRequest);
        // // Note: In a generic scenario, and in some cases, this processing
        // // should be handled by the provider supplying the target resource.
        // if (success) {
        //     // Assuming the resource will indeed be accessed.
        //     await processLeftOperands(['count'], contractID, resourceID);
        // }
        return { success, contractID, resourceID };
    } catch (e) {
        Logger.error({
            message: e.message,
            location: e.stack,
        });
        throw e;
    }
};

export const pepLeftOperandsVerification = async (params: {
    targetResource: string;
}): Promise<string[]> => {
    try {
        return await PEP.listResourceLeftOperands({
            targetResource: params.targetResource,
        });
    } catch (e) {
        Logger.error({
            message: e.message,
            location: e.stack,
        });
        throw e;
    }
};
