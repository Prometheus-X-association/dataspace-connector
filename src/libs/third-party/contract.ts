import axios from 'axios';
import { BilateralResponseType } from '../../utils/responses/bilateral.response';
import { ContractResponseType } from '../../utils/responses/contract.response';
import {checkConnectorProxy} from "./proxy";
import {getProxy} from "../loaders/configuration";
import {
    assertTrustedContractUrl,
    getTrustedContractOrigins,
    refuseRedirectOutside,
} from '../../utils/trustedOrigins';

/**
 * GET a contract, only from the configured contract manager (or PDC_TRUSTED_CONTRACT_ORIGINS)
 * @param contractUri
 */
export const getContract = async (
    contractUri: string
): Promise<ContractResponseType | BilateralResponseType> => {
    const url = await assertTrustedContractUrl(contractUri);
    return await axios.get(url, {
        ...(await checkConnectorProxy({
            configProxy: getProxy(),
        })),
        beforeRedirect: refuseRedirectOutside(
            await getTrustedContractOrigins()
        ),
    });
};

export const getContractData = async (
    contractUri: string
): Promise<ContractResponseType> => {
    const response: any = await getContract(contractUri);
    return response.data;
};
