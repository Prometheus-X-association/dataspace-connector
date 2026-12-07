import axios from 'axios';
import { Regexes } from '../../utils/regexes';
import { IDataExchange } from '../../utils/types/dataExchange';
import { paramsMapper } from '../../utils/paramsMapper';
import { handle } from './handler';
import { User } from '../../utils/types/user';
import {
    getCredential,
    getCredentialByIdService,
} from '../../services/private/v1/credential.private.service';
import { Headers } from '../../utils/types/headers';
import { IProxyRepresentation } from '../../utils/types/proxyRepresentation';
import {
    getPayloadType,
    postOrPutPayloadType,
} from '../../utils/types/representationFetcherType';
import {
    GetObjectCommand,
    PutObjectCommand,
    S3Client,
} from '@aws-sdk/client-s3';
import { Readable } from 'stream';
import { NodeHttpHandler } from '@aws-sdk/node-http-handler';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { randomUUID } from 'node:crypto';
import { assertPublicUrl } from '../../utils/ssrfGuard';

/**
 * Host written in the catalog representation, null when the host itself is a placeholder
 * @param template
 */
const catalogHost = (template: string): string | null => {
    const authority = template.match(/^https?:\/\/([^/?#]+)/i);
    if (!authority || authority[1].includes('{')) return null;
    try {
        return new URL(template.replace(/{([^}]*)}/g, 'x')).host;
    } catch (e) {
        return null;
    }
};

/**
 * A URL whose host does not come from the catalog representation goes through the SSRF guard and never receives a local credential,
 * unless PDC_ALLOW_CREDENTIAL_ON_DYNAMIC_HOST=true
 * @param template
 * @param url
 * @param withCredential
 * @returns true when the host does not come from the catalog
 */
const assertRepresentationTarget = async (
    template: string,
    url: string,
    withCredential: boolean
): Promise<boolean> => {
    let host: string;
    try {
        host = new URL(url).host;
    } catch (e) {
        throw new Error('Representation URL is not valid');
    }
    if (host === catalogHost(template)) return false;
    await assertPublicUrl(url);
    if (
        withCredential &&
        process.env.PDC_ALLOW_CREDENTIAL_ON_DYNAMIC_HOST !== 'true'
    ) {
        throw new Error(
            'Credential refused: the representation host does not come from the catalog'
        );
    }
    return true;
};

/**
 * POST data to given representation URL
 * @param {Object} params
 * @param {string} params.endpoint - URL of the representation
 * @param {string} params.method - none | basic | apiKey
 * @param {string} params.credential - id of the credential
 * @param params.data - the data that will be sent through the body payload
 * @param params.decryptedConsent - Decrypted consent
 * @param {IDataExchange} params.dataExchange - Data Exchange
 * @return Promise<any>
 */
export const postRepresentation = async (params: {
    resource?: any;
    method: string;
    endpoint: string;
    data: any;
    credential: string;
    decryptedConsent?: any;
    dataExchange?: IDataExchange;
    chainId?: string;
    nextTargetId?: string;
    previousTargetId?: string;
    nextNodeResolver?: string;
    targetId?: string;
    representationQueryParams?: string[];
    proxy?: IProxyRepresentation;
}) => {
    const {
        resource,
        endpoint,
        data,
        credential,
        decryptedConsent,
        dataExchange,
        representationQueryParams,
        chainId,
        nextTargetId,
        previousTargetId,
        targetId,
        proxy,
    } = params;

    let method = params.method;

    let cred;

    if (credential && method !== 'none') {
        cred = await getCredentialByIdService(credential);
    }

    // Process headers
    let headers = headerProcessing({
        decryptedConsent,
        dataExchange,
        chainId,
        nextTargetId,
        previousTargetId,
        targetId,
    });

    let url = endpoint;
    if (representationQueryParams?.length > 0) {
        const { url: urlWithParams } = await paramsMapper({
            resource,
            representationQueryParams,
            dataExchange,
            url,
            type: 'consumerParams',
        });
        url = urlWithParams;
    }

    const axiosProxy = await proxyProcessing(proxy);
    const proxyUrl = buildS3RequestHandlerFromProxy(axiosProxy);

    let s3Creds = null;

    if (credential && method !== 'none') {
        const { credentialResponse: cred, isS3 } = await getCredential(
            credential
        );
        // Loop through the cred array to dynamically add headers

        if (isS3) {
            method = 's3';
            s3Creds = cred;
        } else {
            cred.forEach(({ key, value }) => {
                headers = {
                    ...headers,
                    [key]: value,
                };
            });
        }
    }

    let useData = await getProcessedData(data, dataExchange, resource);

    switch (method) {
        case 'none':
            return await axios.post(url, useData, {
                headers: headers,
                ...(axiosProxy.host && axiosProxy.port
                    ? {
                          proxy: false,
                          httpsAgent: new HttpsProxyAgent({
                              host: axiosProxy.host,
                              port: axiosProxy.port.toString(),
                              // eslint-disable-next-line @typescript-eslint/ban-ts-comment
                              //@ts-ignore
                              rejectUnauthorized: false,
                          }),
                          httpAgent: new HttpsProxyAgent({
                              host: axiosProxy.host,
                              port: axiosProxy.port.toString(),
                              // eslint-disable-next-line @typescript-eslint/ban-ts-comment
                              //@ts-ignore
                              rejectUnauthorized: false,
                          }),
                      }
                    : {}),
            });
        case 'basic':
            return await axios.post(
                url,
                {
                    ...useData,
                    username: cred.key,
                    password: cred.value,
                },
                {
                    headers: headers,
                    ...(axiosProxy.host && axiosProxy.port
                        ? {
                              proxy: false,
                              httpsAgent: new HttpsProxyAgent({
                                  host: axiosProxy.host,
                                  port: axiosProxy.port.toString(),
                                  // eslint-disable-next-line @typescript-eslint/ban-ts-comment
                                  //@ts-ignore
                                  rejectUnauthorized: false,
                              }),
                              httpAgent: new HttpsProxyAgent({
                                  host: axiosProxy.host,
                                  port: axiosProxy.port.toString(),
                                  // eslint-disable-next-line @typescript-eslint/ban-ts-comment
                                  //@ts-ignore
                                  rejectUnauthorized: false,
                              }),
                          }
                        : {}),
                }
            );
        case 'apiKey':
            return await axios.post(url, useData, {
                headers: {
                    [cred.key]: cred.value,
                    ...headers,
                },
                ...(axiosProxy.host && axiosProxy.port
                    ? {
                          proxy: false,
                          httpsAgent: new HttpsProxyAgent({
                              host: axiosProxy.host,
                              port: axiosProxy.port.toString(),
                              // eslint-disable-next-line @typescript-eslint/ban-ts-comment
                              //@ts-ignore
                              rejectUnauthorized: false,
                          }),
                          httpAgent: new HttpsProxyAgent({
                              host: axiosProxy.host,
                              port: axiosProxy.port.toString(),
                              // eslint-disable-next-line @typescript-eslint/ban-ts-comment
                              //@ts-ignore
                              rejectUnauthorized: false,
                          }),
                      }
                    : {}),
            });
        case 's3': {
            const s3Cred = s3Creds?.find((c) => c.type === 's3');

            if (!s3Cred) {
                throw new Error('S3 credentials not found');
            }

            if (
                !s3Cred.content ||
                !s3Cred?.content?.accessKeyId ||
                !s3Cred?.content?.secretAccessKey
            ) {
                throw new Error('Missing S3 credential content');
            }

            // Parse the URL to get bucket and key
            const parsedUrl = new URL(url);
            const [, bucketFromUrl, ...keyParts] =
                parsedUrl.pathname.split('/');
            const keyFromUrl = keyParts.join('/');

            const requestHandler = new NodeHttpHandler({
                httpsAgent: new HttpsProxyAgent({
                    host: axiosProxy.host,
                    port: axiosProxy.port.toString(),
                    // eslint-disable-next-line @typescript-eslint/ban-ts-comment
                    //@ts-ignore
                    rejectUnauthorized: false,
                }),
                httpAgent: new HttpsProxyAgent({
                    host: axiosProxy.host,
                    port: axiosProxy.port.toString(),
                    // eslint-disable-next-line @typescript-eslint/ban-ts-comment
                    //@ts-ignore
                    rejectUnauthorized: false,
                }),
            });

            // Set up AWS credentials
            const s3Client = new S3Client({
                region: s3Cred?.content?.region ?? 'us-east-1',
                endpoint: `${parsedUrl.protocol}//${parsedUrl.host}`,
                credentials: {
                    accessKeyId: s3Cred.content.accessKeyId,
                    secretAccessKey: s3Cred.content.secretAccessKey,
                },
                forcePathStyle: true,
                ...(axiosProxy.host && axiosProxy.port
                    ? {
                          requestHandler: requestHandler as any,
                      }
                    : {}),
            });

            let dataBody: any;

            if (
                !dataExchange?.providerData?.mimetype ||
                dataExchange?.providerData?.mimetype === 'application/json'
            ) {
                dataExchange.providerData.fileName = `${randomUUID()}.json`;
                dataBody = JSON.stringify(data);
            } else {
                dataBody = data;
            }

            const command = new PutObjectCommand({
                Bucket: bucketFromUrl,
                Key: keyFromUrl
                    ? `${keyFromUrl}/${dataExchange.providerData.fileName}`
                    : dataExchange.providerData.fileName,
                ContentType: dataExchange.providerData.mimetype,
                Body: dataBody,
            });

            const response = await s3Client.send(command);

            return {
                status: 200,
                statusText: 'OK',
                headers: {
                    etag: response.ETag,
                    'content-type': dataExchange.providerData.mimetype,
                },
                data: {
                    bucket: bucketFromUrl,
                    key: keyFromUrl,
                    etag: response.ETag,
                    versionId: response.VersionId,
                },
                config: { url },
            };
        }
    }
};

/**
 * PUT data to given representation URL
 * @param {Object} params
 * @param {string} params.endpoint - URL of the representation
 * @param {string} params.method - none | basic | apiKey
 * @param {string} params.credential - id of the credential
 * @param params.data - the data that will be sent through the body payload
 * @param params.decryptedConsent - Decrypted consent
 * @param {IDataExchange} params.dataExchange - Data Exchange
 * @return Promise<any>
 */
export const putRepresentation = async (params: {
    method: string;
    endpoint: string;
    data: any;
    credential: string;
    decryptedConsent?: any;
    dataExchange?: IDataExchange;
    chainId?: string;
    nextTargetId?: string;
    previousTargetId?: string;
    nextNodeResolver?: string;
    targetId?: string;
    proxy?: IProxyRepresentation;
}) => {
    const {
        method,
        endpoint,
        data,
        credential,
        decryptedConsent,
        dataExchange,
        chainId,
        nextTargetId,
        previousTargetId,
        nextNodeResolver,
        targetId,
        proxy,
    } = params;

    let cred;

    if (credential && method !== 'none') {
        cred = await getCredentialByIdService(credential);
    }

    // Process headers
    const headers = headerProcessing({
        decryptedConsent,
        dataExchange,
        chainId,
        nextTargetId,
        previousTargetId,
        nextNodeResolver,
    });

    const axiosProxy = await proxyProcessing(proxy);

    switch (method) {
        case 'none':
            return await axios.put(endpoint, data, {
                headers: headers,
                ...(axiosProxy.host && axiosProxy.port
                    ? { proxy: axiosProxy }
                    : {}),
            });
        case 'basic':
            return await axios.put(
                endpoint,
                {
                    ...data,
                },
                {
                    headers: headers,
                    ...(axiosProxy.host && axiosProxy.port
                        ? { proxy: axiosProxy }
                        : {}),
                }
            );
        case 'apiKey':
            return await axios.put(endpoint, data, {
                headers: {
                    [cred.key]: cred.value,
                    ...headers,
                },
                ...(axiosProxy.host && axiosProxy.port
                    ? { proxy: axiosProxy }
                    : {}),
            });
    }
};

/**
 * GET the representation by making a GET request to the representation URL
 * @param {Object} params
 * @param {string} params.resource - Self description URL of the resource
 * @param {string} params.method - none | basic | apiKey
 * @param {string} params.endpoint - URL of the representation where the request will be made
 * @param {string} params.credential - id of the credential
 * @param params.decryptedConsent - Decrypted consent
 * @param {string[]} params.representationQueryParams - Query params added to the get request
 * @param {IDataExchange} params.dataExchange - Data Exchange
 * @return Promise<any>
 */
export const getRepresentation = async (params: getPayloadType) => {
    const {
        resource,
        mimeType,
        endpoint,
        credential,
        decryptedConsent,
        representationQueryParams,
        proxy,
        dataExchange,
        chainId,
        nextTargetId,
        previousTargetId,
        nextNodeResolver,
        targetId,
    } = params;

    let method = params.method;

    // Process headers
    let headers = headerProcessing({
        decryptedConsent,
        dataExchange,
        chainId,
        nextTargetId,
        previousTargetId,
        nextNodeResolver,
        targetId,
    });

    let s3Creds = null;

    if (credential && method !== 'none') {
        const { credentialResponse: cred, isS3 } = await getCredential(
            credential
        );
        // Loop through the cred array to dynamically add headers

        if (isS3) {
            method = 's3';
            s3Creds = cred;
        } else {
            cred.forEach(({ key, value }) => {
                headers = {
                    ...headers,
                    [key]: value,
                };
            });
        }
    }

    let url;

    if (endpoint.match(Regexes.userIdParams)) {
        url = endpoint.replace(Regexes.userIdParams, () => {
            return (decryptedConsent as any).providerUserIdentifier.identifier;
        });
    } else if (endpoint.match(Regexes.urlParams)) {
        url = endpoint.replace(Regexes.urlParams, () => {
            return (decryptedConsent as any).providerUserIdentifier.url;
        });
    } else {
        url = endpoint;
    }

    const dynamicHost = await assertRepresentationTarget(
        endpoint,
        url,
        !!credential && params.method !== 'none'
    );

    if (representationQueryParams?.length > 0) {
        const { url: urlWithParams } = await paramsMapper({
            resource,
            representationQueryParams,
            dataExchange,
            url,
            type: 'providerParams',
        });
        url = urlWithParams;
    }

    const axiosProxy = await proxyProcessing(proxy);
    const proxyUrl = buildS3RequestHandlerFromProxy(axiosProxy);

    switch (method) {
        case 'none':
            return await axios.get(url, {
                headers: headers,
                ...(axiosProxy.host && axiosProxy.port
                    ? {
                          proxy: false,
                          httpsAgent: new HttpsProxyAgent({
                              host: axiosProxy.host,
                              port: axiosProxy.port.toString(),
                              // eslint-disable-next-line @typescript-eslint/ban-ts-comment
                              //@ts-ignore
                              rejectUnauthorized: false,
                          }),
                          httpAgent: new HttpsProxyAgent({
                              host: axiosProxy.host,
                              port: axiosProxy.port.toString(),
                              // eslint-disable-next-line @typescript-eslint/ban-ts-comment
                              //@ts-ignore
                              rejectUnauthorized: false,
                          }),
                      }
                    : {}),
                ...(mimeType && !mimeType.includes('application/json')
                    ? { responseType: 'arraybuffer' }
                    : {}),
                ...(dynamicHost ? { maxRedirects: 0 } : {}),
            });
        case 'apiKey':
            return await axios.get(url, {
                headers: {
                    ...headers,
                },
                ...(axiosProxy.host && axiosProxy.port
                    ? {
                          proxy: false,
                          httpsAgent: new HttpsProxyAgent({
                              host: axiosProxy.host,
                              port: axiosProxy.port.toString(),
                              // eslint-disable-next-line @typescript-eslint/ban-ts-comment
                              //@ts-ignore
                              rejectUnauthorized: false,
                          }),
                          httpAgent: new HttpsProxyAgent({
                              host: axiosProxy.host,
                              port: axiosProxy.port.toString(),
                              // eslint-disable-next-line @typescript-eslint/ban-ts-comment
                              //@ts-ignore
                              rejectUnauthorized: false,
                          }),
                      }
                    : {}),
                ...(mimeType && !mimeType.includes('application/json')
                    ? { responseType: 'arraybuffer' }
                    : {}),
                ...(dynamicHost ? { maxRedirects: 0 } : {}),
            });
        case 's3': {
            const s3Cred = s3Creds?.find((c) => c.type === 's3');

            if (!s3Cred) {
                throw new Error('S3 credentials not found');
            }

            // Parse the URL to get bucket and key
            const parsedUrl = new URL(url);
            const [, bucketFromUrl, ...keyParts] =
                parsedUrl.pathname.split('/');
            const keyFromUrl = keyParts.join('/');

            const requestHandler = new NodeHttpHandler({
                httpsAgent: new HttpsProxyAgent({
                    host: axiosProxy.host,
                    port: axiosProxy.port.toString(),
                    // eslint-disable-next-line @typescript-eslint/ban-ts-comment
                    //@ts-ignore
                    rejectUnauthorized: false,
                }),
                httpAgent: new HttpsProxyAgent({
                    host: axiosProxy.host,
                    port: axiosProxy.port.toString(),
                    // eslint-disable-next-line @typescript-eslint/ban-ts-comment
                    //@ts-ignore
                    rejectUnauthorized: false,
                }),
            });

            // Set up AWS credentials
            const s3Client = new S3Client({
                region: s3Cred?.content?.region ?? 'us-east-1',
                endpoint: `${parsedUrl.protocol}//${parsedUrl.host}`,
                credentials: {
                    accessKeyId: s3Cred.content.accessKeyId,
                    secretAccessKey: s3Cred.content.secretAccessKey,
                },
                forcePathStyle: true,
                ...(axiosProxy.host && axiosProxy.port
                    ? {
                          requestHandler: requestHandler as any,
                      }
                    : {}),
            });

            const command = new GetObjectCommand({
                Bucket: bucketFromUrl,
                Key: keyFromUrl,
            });

            const response = await s3Client.send(command);

            const data = await new Promise<Buffer>((resolve, reject) => {
                const chunks: any[] = [];
                (response.Body as Readable).on('data', (chunk) =>
                    chunks.push(chunk)
                );
                (response.Body as Readable).on('error', reject);
                (response.Body as Readable).on('end', () =>
                    resolve(Buffer.concat(chunks))
                );
            });

            return {
                status: 200,
                statusText: 'OK',
                headers: {
                    'content-type': response.ContentType || 'application/json',
                    'content-length':
                        response.ContentLength?.toString() || undefined,
                    'content-file-name': keyFromUrl,
                },
                data,
                config: { url },
            };
        }
        default:
            return await axios.get(url, {
                headers: {
                    ...headers,
                },
                ...(axiosProxy.host && axiosProxy.port
                    ? {
                          proxy: false,
                          httpsAgent: new HttpsProxyAgent({
                              host: axiosProxy.host,
                              port: axiosProxy.port.toString(),
                              // eslint-disable-next-line @typescript-eslint/ban-ts-comment
                              //@ts-ignore
                              rejectUnauthorized: false,
                          }),
                          httpAgent: new HttpsProxyAgent({
                              host: axiosProxy.host,
                              port: axiosProxy.port.toString(),
                              // eslint-disable-next-line @typescript-eslint/ban-ts-comment
                              //@ts-ignore
                              rejectUnauthorized: false,
                          }),
                      }
                    : {}),
                ...(mimeType && !mimeType.includes('application/json')
                    ? { responseType: 'arraybuffer' }
                    : {}),
                ...(dynamicHost ? { maxRedirects: 0 } : {}),
            });
    }
};

/**
 * POST or PUT data to given representation
 * @param {Object} params
 * @param {string} params.representationUrl - URL of the representation
 * @param {string} params.method - none | basic | apiKey
 * @param {string} params.verb - POST | PUT | GET | DELETE | PATCH
 * @param {string} params.credential - id of the credential
 * @param {string} params.user - id of the user
 * @param params.data - the data that will be sent through the body payload
 * @param params.decryptedConsent - Decrypted consent
 * @param {IDataExchange} params.dataExchange - Data Exchange
 * @return Promise<any>
 */
export const postOrPutRepresentation = async (params: postOrPutPayloadType) => {
    const {
        resource,
        representationUrl,
        data,
        method,
        credential,
        verb,
        decryptedConsent,
        dataExchange,
        chainId,
        nextTargetId,
        previousTargetId,
        nextNodeResolver,
        targetId,
        representationQueryParams,
        proxy,
    } = params;
    // if contains params in URL is PUT Method
    if (representationUrl.match(Regexes.userIdParams)) {
        if (data._id) delete data._id;

        // replace params between {} by id in consent
        const url = representationUrl.replace(Regexes.userIdParams, () => {
            return params.user;
        });

        const [updateData] = await handle(
            putRepresentation({
                method,
                endpoint: url,
                data,
                credential,
                decryptedConsent,
                dataExchange,
                chainId,
                nextTargetId,
                previousTargetId,
                nextNodeResolver,
                targetId,
                proxy,
            })
        );

        return updateData;
    } else if (representationUrl.match(Regexes.urlParams)) {
        const user = await User.findOne({ internalID: params.user }).lean();
        // replace params between {url} by id in consent
        const url = params.representationUrl.replace(Regexes.urlParams, () => {
            return user.url;
        });

        const [postData] = await handle(
            postRepresentation({
                resource,
                method,
                endpoint: url,
                data,
                credential,
                decryptedConsent,
                dataExchange,
                chainId,
                nextTargetId,
                previousTargetId,
                nextNodeResolver,
                targetId,
                representationQueryParams,
                proxy,
            })
        );

        return postData;
    }
    //else we POST data
    else {
        switch (verb) {
            case 'POST': {
                const [postData] = await handle(
                    postRepresentation({
                        resource,
                        method,
                        endpoint: representationUrl,
                        data,
                        credential,
                        dataExchange,
                        chainId,
                        nextTargetId,
                        previousTargetId,
                        nextNodeResolver,
                        targetId,
                        representationQueryParams,
                        proxy,
                    })
                );

                return postData;
            }
            case 'PUT': {
                const [updateData] = await handle(
                    putRepresentation({
                        method,
                        endpoint: representationUrl,
                        data,
                        credential,
                        dataExchange,
                        chainId,
                        nextTargetId,
                        previousTargetId,
                        nextNodeResolver,
                        targetId,
                        proxy,
                    })
                );

                return updateData;
            }
            default: {
                const [postData] = await handle(
                    postRepresentation({
                        resource,
                        method,
                        endpoint: representationUrl,
                        data,
                        credential,
                        dataExchange,
                        chainId,
                        nextTargetId,
                        previousTargetId,
                        nextNodeResolver,
                        targetId,
                        representationQueryParams,
                        proxy,
                    })
                );

                return postData;
            }
        }
    }
};

/**
 * Process the header of the request made to the representation URL
 * @param {Object} params consent and dataExchange
 * @param {Object} params.decryptedConsent - Decrypted consent
 * @param {IDataExchange} params.dataExchange - Data exchange
 * @param params consent and dataExchange
 * @return object
 */
const headerProcessing = (params: {
    decryptedConsent?: any;
    dataExchange?: IDataExchange;
    chainId?: string;
    nextTargetId?: string;
    previousTargetId?: string;
    nextNodeResolver?: string;
    targetId?: string;
}): object => {
    const {
        decryptedConsent,
        dataExchange,
        chainId,
        nextTargetId,
        previousTargetId,
        nextNodeResolver,
        targetId,
    } = params;

    let headers: Headers = {
        ...(chainId ? { 'x-ptx-service-chain-id': chainId } : {}),
        ...(nextTargetId
            ? { 'x-ptx-service-chain-next-target': nextTargetId }
            : {}),
        ...(previousTargetId
            ? { 'x-ptx-service-chain-previous-target': previousTargetId }
            : {}),
        ...(nextNodeResolver
            ? { 'x-ptx-service-chain-next-node': nextNodeResolver }
            : {}),
        ...(targetId ? { 'x-ptx-target-id': targetId } : {}),
    };
    if (decryptedConsent) {
        headers = {
            ...headers,
            consentId: decryptedConsent?._id,
            'consent-id': decryptedConsent?._id,
            'x-ptx-consent-id': decryptedConsent?._id,
            'x-interlocutor-connector': (decryptedConsent as any)?.dataConsumer
                ?.selfDescriptionURL,
        };
    }

    if (dataExchange) {
        headers = {
            ...headers,
            'x-ptx-incomingDataspaceConnectorURI': dataExchange.consumerEndpoint
                ? dataExchange.consumerEndpoint
                : dataExchange.providerEndpoint,
            'x-ptx-dataExchangeId': dataExchange?._id.toString(),
            'x-ptx-contractId': dataExchange.contract.split('/').pop(),
            'x-ptx-contractURL': dataExchange.contract,
            'content-type':
                dataExchange?.providerData?.mimetype || 'application/json',
        };
    }

    return headers;
};

/**
 * Process the proxy information for axios request from the representation
 * @param proxy
 */
const proxyProcessing = async (proxy: IProxyRepresentation) => {
    const axiosProxy: {
        host: string;
        port: number;
        protocol?: string;
        auth?: {
            username: string;
            password: string;
        };
    } = {
        host: proxy?.host,
        port: proxy?.port,
        protocol: proxy?.protocol,
    };

    if (proxy?.credential) {
        const proxyCredential = await getCredentialByIdService(
            proxy?.credential
        );
        if (proxyCredential && proxyCredential.type === 'proxy') {
            axiosProxy.auth = {
                username: proxyCredential.key,
                password: proxyCredential.value,
            };
        }
    }

    return axiosProxy;
};

/**
 * Process the data based on skipBodyProcessing flag in dataExchange
 * @param data
 * @param dataExchange
 * @param resource
 */
const getProcessedData = async (data: any, dataExchange?: IDataExchange, resource?: any) => {
    if (dataExchange && resource) {
        const arraysToCheck = [
            dataExchange.purposes,
            dataExchange.resources,
            dataExchange.serviceChainParams,
        ];
        for (const arr of arraysToCheck) {
            if (Array.isArray(arr)) {
                const found = arr.find(
                    (item: any) =>
                        item.resource === resource &&
                        item.skipBodyProcessing === true
                );
                if (found) {
                    return data.data;
                }
            }
        }
    }
    return data;
}
/**
 * Build S3 Request Handler from Proxy information
 * @param axiosProxy
 */
const buildS3RequestHandlerFromProxy = (axiosProxy?: {
    host?: string;
    port?: number;
    protocol?: string;
    auth?: { username: string; password: string };
}) => {
    if (!axiosProxy?.host || !axiosProxy?.port) return undefined;

    const protocol = axiosProxy.protocol ?? 'http';
    const auth = axiosProxy.auth
        ? `${encodeURIComponent(axiosProxy.auth.username)}:${encodeURIComponent(
              axiosProxy.auth.password
          )}@`
        : '';
    const proxyUrl = `${protocol}://${auth}${axiosProxy.host}:${axiosProxy.port}`;

    // const agent =
    //     protocol === 'https'
    //         ? new HttpsProxyAgent(proxyUrl, { rejectUnauthorized: false })
    //         : new HttpProxyAgent(proxyUrl);
    //
    // return new NodeHttpHandler({
    //     httpAgent: agent,
    //     httpsAgent: agent,
    // });
    return proxyUrl;
};
