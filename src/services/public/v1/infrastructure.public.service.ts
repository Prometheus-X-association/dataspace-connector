import axios from 'axios';
import { handle } from '../../../libs/loaders/handler';
import { Logger } from '../../../libs/loggers';
import { ContractServiceChain } from '../../../utils/types/contractServiceChain';
import { IDataExchange } from '../../../utils/types/dataExchange';
import { NodeConfig } from 'dpcp-library/lib';
import { SupervisorContainer } from '../../../libs/loaders/nodeSupervisor';
import { getAppKey, getEndpoint } from '../../../libs/loaders/configuration';

/**
 * Trigger Infrastructure Flow Service
 * @param props
 */
export const triggerInfrastructureFlowService = async (props: {
     serviceChain: ContractServiceChain,
     dataExchange: IDataExchange,
     data: any,
     signedConsent?: any,
     encrypted?: any,
     consentSignature?: any,
     dataPayload?: boolean
}) => {
    try {

        const { serviceChain, dataExchange, data, signedConsent, encrypted, consentSignature, dataPayload } = props;

        // library implementation
        const nodeSupervisor = await SupervisorContainer.getInstance(
            await getAppKey()
        );

        const chainConfig: NodeConfig[] = [];

        for (const [index, service] of serviceChain.services.entries()) {
            // Get the infrastructure service information
            const [participantResponse] = await handle(
                axios.get(service.participant)
            );

            // Find the participant endpoint
            const participantEndpoint = participantResponse.dataspaceEndpoint;

            //case of directResponseVisualization and chain without data provider
            if(dataPayload && participantEndpoint !== (await getEndpoint()) && index === 0) {
                chainConfig.push({
                    services: [],
                    location: 'local',
                    monitoringHost: await getEndpoint(),
                    chainId: '',
                });
            }

            if (participantEndpoint === (await getEndpoint()) && index === 0) {
                chainConfig.push({
                    services: [],
                    location: 'local',
                    monitoringHost: await getEndpoint(),
                    chainId: '',
                });
            } else {
                chainConfig.push(
                    ...(await nodeSupervisor.processingChainConfigConverter({
                        serviceChain: service,
                        participantEndpoint: participantEndpoint,
                        participantName: participantResponse.name,
                        participantCatalogId: participantResponse._id,
                        dataExchange:
                            dataExchange?._id.toString() ??
                            dataExchange.consumerDataExchange,
                        signedConsent: signedConsent,
                        encrypted: encrypted,
                        consentSignature: consentSignature,
                        isLast: index === serviceChain.services.length - 1,
                    }))
                );
            }
        }

        await dataExchange.completeServiceChain(
            dataExchange.serviceChain.services[0].service
        );

        await nodeSupervisor.createAndStartChain(chainConfig, data);

        return true;
    } catch (error) {
        Logger.error({
            message: `Failed to trigger data exchange flow: ${error.message}`,
            location: error.stack,
        });
        throw error;
    }
};
