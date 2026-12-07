import { Logger } from '../loggers';
import axios from 'axios';
import {
    getConsentUri,
    getSecretKey,
    getServiceKey,
} from '../loaders/configuration';
import { urlChecker } from '../../utils/urlChecker';
import { Configuration } from '../../utils/types/configuration';
import { Request } from 'express';
import { decryptJWT } from '../../utils/decryptJWT';
import { User } from '../../utils/types/user';

/**
 * use the /consents/:userId route of the consent manager
 * @param userId
 */
export const consentServiceGetUserConsent = async (userId: string) => {
    try {
        const response = await axios.get(
            await verifyConsentUri(`consents/participants/${userId}`),
            await verifyConsentAuth()
        );
        return response.data.consents;
    } catch (e) {
        Logger.error({
            message: e.message,
            location: e.stack,
        });

        throw e;
    }
};

/**
 * use the /consents/:userId/:id route of the consent manager
 * @param userId
 * @param id
 */
export const consentServiceGetUserConsentById = async (
    userId: string,
    id: string
) => {
    try {
        const response = await axios.get(
            await verifyConsentUri(`consents/participants/${userId}/${id}`),
            await verifyConsentAuth()
        );

        return response.data;
    } catch (e) {
        Logger.error({
            message: e.message,
            location: e.stack,
        });

        throw e;
    }
};

/**
 * use the /consents/:userId/:providerId/:consumerId route of the consent manager
 * @param req
 */
export const consentServiceGetPrivacyNotices = async (req: Request) => {
    try {
        await getUserIdentifier(req);
        const { userId, providerSd, consumerSd } = req.params;

        const response = await axios.get(
            await verifyConsentUri(
                `consents/${userId}/${providerSd}/${consumerSd}`
            ),
            await userKeyAuth(userId)
        );

        return response.data;
    } catch (e) {
        Logger.error({
            message: e.message,
            location: e.stack,
        });

        throw e;
    }
};

/**
 * use the /consents/:userId/:providerId/:consumerId/:contractId route of the consent manager
 * @param req
 */
export const consentServiceGetPrivacyNoticesByContract = async (
    req: Request
) => {
    try {
        await getUserIdentifier(req);
        const { userId, providerSd, consumerSd, contractSd } = req.params;

        const response = await axios.get(
            await verifyConsentUri(
                `consents/${userId}/${providerSd}/${consumerSd}/${contractSd}`
            ),
            await userKeyAuth(userId)
        );

        return response.data;
    } catch (e) {
        Logger.error({
            message: e.message,
            location: e.stack,
        });

        throw e;
    }
};

/**
 * use the /consents/:privacyNoticeId route of the consent manager
 * @param req
 */
export const consentServiceGetPrivacyNoticeById = async (req: Request) => {
    try {
        await getUserIdentifier(req);
        const { userId, privacyNoticeId } = req.params;

        const response = await axios.get(
            await verifyConsentUri(
                `consents/privacy-notices/${privacyNoticeId}`
            ),
            await userKeyAuth(userId)
        );

        // still usefull since the consent populate ?
        //     await populate(response);

        return response.data;
    } catch (e) {
        Logger.error({
            message: e.message,
            location: e.stack,
        });

        throw e;
    }
};

/**
 * use the /consents/:id route of the consent manager
 * @param req
 */
export const consentServiceGiveConsent = async (req: Request) => {
    try {
        const { triggerDataExchange } = req.query;
        await getUserIdentifier(req);

        const response = await axios.post(
            await verifyConsentUri(
                `consents${
                    triggerDataExchange
                        ? `?triggerDataExchange=${triggerDataExchange}`
                        : ''
                }`
            ),
            { ...req.body },
            await userKeyAuth(req.params.userId)
        );

        return response.data;
    } catch (e) {
        Logger.error({
            message: e.message,
            location: e.stack,
        });

        throw e;
    }
};

/**
 * use the /consents/:consentId/data-exchange route of the consent manager
 * @param req
 */
export const consentServiceDataExchange = async (req: Request) => {
    try {
        await getUserIdentifier(req);
        const { consentId } = req.params;
        const response = await axios.post(
            await verifyConsentUri(`consents/${consentId}/data-exchange`),
            {},
            await userKeyAuth(req.params.userId)
        );

        return response.data;
    } catch (e) {
        Logger.error({
            message: e.message,
            location: e.stack,
        });

        throw e;
    }
};

/**
 * use the /users/login route of the consent manager
 * Log the user in the consent manager
 * @param email
 * @param password
 */
export const consentServiceUserLogin = async (
    email: string,
    password: string
) => {
    try {
        const response = await axios.post(
            await verifyConsentUri('users/login'),
            {
                email,
                password,
            }
        );
        return response.data;
    } catch (e) {
        Logger.error({
            message: e.message,
            location: e.stack,
        });

        throw e;
    }
};

/**
 * use the /consents/me route of the consent manager
 * @param req
 */
export const consentServiceMe = async (req: Request) => {
    try {
        await getUserIdentifier(req);
        const response = await axios.get(
            await verifyConsentUri('consents/me'),
            await userKeyAuth(req.params.userId)
        );
        return response.data.consents;
    } catch (e) {
        Logger.error({
            message: e.message,
            location: e.stack,
        });

        throw e;
    }
};

/**
 * use the /consents/:consentId route of the consent manager
 * @param req
 */
export const consentServiceRevoke = async (req: Request) => {
    try {
        await getUserIdentifier(req);
        const response = await axios.delete(
            await verifyConsentUri(`consents/${req.params.consentId}`),
            await userKeyAuth(req.params.userId)
        );
        return response.data;
    } catch (e) {
        Logger.error({
            message: e.message,
            location: e.stack,
        });

        throw e;
    }
};

/**
 * use the /consents/me/:id route of the consent manager
 * @param req
 */
export const consentServiceMeConsentById = async (req: Request) => {
    try {
        await getUserIdentifier(req);
        const response = await axios.get(
            await verifyConsentUri(`consents/me/${req.params.id}`),
            await userKeyAuth(req.params.userId)
        );

        await populate(response);

        return response.data;
    } catch (e) {
        Logger.error({
            message: e.message,
            location: e.stack,
        });

        throw e;
    }
};

/**
 * Log the participant in the consent manager
 */
export const consentServiceParticipantLogin = async () => {
    try {
        const loginResponse = await axios.post(
            await verifyConsentUri('participants/login'),
            {
                clientID: await getServiceKey(),
                clientSecret: await getSecretKey(),
            }
        );

        await Configuration.findOneAndUpdate(
            {},
            {
                consentJWT: loginResponse.data.jwt,
            }
        );

        return loginResponse.data;
    } catch (e) {
        Logger.error({
            message: e.message,
            location: e.stack,
        });

        throw e;
    }
};

/**
 * use the /exchanges/:as route of the consent manager
 * @param req
 */
export const consentServiceAvailableExchanges = async (req: Request) => {
    try {
        const response = await axios.get(
            await verifyConsentUri(`consents/exchanges/${req.params.as}`),
            await verifyConsentAuth()
        );

        return response?.data;
    } catch (e) {
        Logger.error({
            message: e.message,
            location: e.stack,
        });

        throw e;
    }
};

/**
 * use the /consents/:consentId/resume route of the consent manager
 * @param userId
 * @param consentId
 */
export const consentServiceResume = async (
    userId: string,
    consentId: string
) => {
    try {
        const user = await User.findOne({
            internalID: userId,
        });

        const response = await axios.post(
            await verifyConsentUri(`consents/${consentId}/resume`),
            {
                internalID: user.internalID,
                email: user.email,
            },
            await verifyConsentAuth()
        );

        if (
            response.status === 200 &&
            response?.data &&
            response?.data?.consumerUserIdentifier
        ) {
            user.userIdentifier = response?.data?.consumerUserIdentifier;
            await user.save();
        }

        return response.data;
    } catch (e) {
        Logger.error({
            message: e.message,
            location: e.stack,
        });

        throw e;
    }
};

/**
 * use the /consents/pdi/ticket route of the consent manager
 * Requests, server-side, a single-use ticket that opens the PDI for one user identifier of this participant
 * @param userIdentifier
 */
export const consentServiceGetPdiTicket = async (
    userIdentifier: string
): Promise<string> => {
    try {
        const response = await axios.post(
            await verifyConsentUri('consents/pdi/ticket'),
            { userIdentifier },
            await verifyConsentAuth()
        );

        if (typeof response?.data?.ticket !== 'string') {
            throw new Error('The consent manager did not return a PDI ticket');
        }

        return response.data.ticket;
    } catch (e) {
        Logger.error({
            message: e.message,
            location: e.stack,
        });

        throw e;
    }
};

/**
 * Check if the consent URI is configured and check URI string
 * @param route
 */
const verifyConsentUri = async (route: string) => {
    const uri = await getConsentUri();
    if (!uri) {
        Logger.error({
            message: 'No valid consent URI',
            location: 'Consent service',
        });
    }
    return urlChecker(uri, route);
};

/**
 * Check if the participant need to be login in the consent manager
 */
const verifyConsentAuth = async () => {
    try {
        let conf = await Configuration.findOne({}).lean();
        //check if doesn't exist
        if (!conf.consentJWT) {
            await consentServiceParticipantLogin();
            conf = await Configuration.findOne({}).lean();
        }

        //check if token is valid
        if (!verifyConsentJWTValidity(conf.consentJWT)) {
            await consentServiceParticipantLogin();
            conf = await Configuration.findOne({}).lean();
        }

        return {
            headers: {
                Authorization: `Bearer ${conf.consentJWT}`,
            },
        };
    } catch (e) {
        Logger.error({
            message: e.message,
            location: e.stack,
        });
    }
};

/**
 * Request config acting for one of this participant's users: its consent manager JWT, which must own the user identifier, and the x-user-key
 * @param userIdentifier
 */
const userKeyAuth = async (userIdentifier: string) => {
    const auth = await verifyConsentAuth();
    return {
        headers: {
            ...(auth?.headers ?? {}),
            'x-user-key': userIdentifier,
        },
    };
};

/**
 * Check the date validity of the participant consent JWT stored in database
 * @param jwt
 */
const verifyConsentJWTValidity = (jwt: string) => {
    const decodedJWT = decryptJWT(jwt);

    const yourDate = new Date(decodedJWT.exp * 1000);

    const currentDate = new Date();

    if (yourDate > currentDate) {
        return true;
    } else if (yourDate < currentDate) {
        return false;
    }
};

const getUserIdentifier = async (req: Request) => {
    const { userId: userIdParams } = req.params;
    const { userId: userIdBody } = req.body;
    let userId;

    if (userIdParams) userId = userIdParams;
    else if (userIdBody) userId = userIdBody;

    if (typeof userId !== 'string' || !userId) {
        Logger.error({
            message: 'No userId find in params',
            location: 'getUserPrivacyNotices',
        });
        throw new Error('No userId find in params');
    }
    const user = await User.findOne({
        internalID: userId,
    }).lean();

    if (!user) {
        Logger.error({
            message: 'User not found',
            location: 'getUserPrivacyNotices',
        });
        throw new Error('User not found');
    }

    if (!user?.userIdentifier) {
        Logger.error({
            message: 'UserIdentifier not found',
            location: 'getUserPrivacyNotices',
        });
        throw new Error('UserIdentifier not found');
    }

    req.params.userId = user.userIdentifier;
    return req;
};

const populate = async (response: any) => {
    const [contractResp, dataProviderResp] = await Promise.all([
        axios.get(response?.data?.contract),
        response?.data?.dataProvider.includes('http')
            ? axios.get(response?.data?.dataProvider)
            : null,
    ]);

    const [...dataResponses] = await Promise.all([
        ...response?.data?.data.map(async (dt: { resource: string }) => {
            const response = await axios.get(dt.resource);
            response.data.resource = dt.resource;
            return response;
        }),
    ]);

    const [...recipientsResponses] = await Promise.all([
        ...response?.data?.recipients.map((dt: string) => axios.get(dt)),
    ]);

    const [...purposeResponses] = await Promise.all([
        ...response?.data?.purposes.map(
            async (purpose: { resource: string }) => {
                const response = await axios.get(purpose?.resource);
                response.data.resource = purpose?.resource;
                return response;
            }
        ),
    ]);

    const dataResponsesMap = dataResponses?.map(
        (dt: { data: any }) => dt?.data
    );
    const purposeResponsesMap = purposeResponses?.map(
        (dt: { data: any }) => dt?.data
    );
    const recipientsResponsesMap = recipientsResponses?.map(
        (dt: { data: any }) => dt?.data
    );

    // await Promise.all(
    //     dataResponsesMap.map(async (data: any) => {
    //         const [...dataResourceResponses] = await Promise.all([
    //             ...data?.dataResources.map((resource: string) => axios.get(resource))
    //         ])
    //         data.dataResources = dataResourceResponses?.map((dt: {data: any}) => dt?.data);
    //         return data;
    //     }));
    //
    // await Promise.all(
    //     purposeResponsesMap.map(async (data: any) => {
    //         const [...softwareResourceResponses] = await Promise.all([
    //             ...data?.softwareResources.map((resource: string) => axios.get(resource))
    //         ])
    //         data.softwareResources = softwareResourceResponses?.map((dt: {data: any}) => dt?.data);
    //         return data;
    //     }));

    if (contractResp && contractResp.status === 200 && contractResp.data)
        response.data.contract = contractResp.data;
    if (
        dataProviderResp &&
        dataProviderResp.status === 200 &&
        dataProviderResp.data
    )
        response.data.dataProvider = dataProviderResp.data;
    if (dataResponses && dataResponsesMap.length > 0)
        response.data.data = dataResponsesMap;
    if (recipientsResponses && recipientsResponsesMap.length > 0)
        response.data.recipients = recipientsResponsesMap;
    if (purposeResponses && purposeResponsesMap.length > 0)
        response.data.purposes = purposeResponsesMap;

    return response;
};
