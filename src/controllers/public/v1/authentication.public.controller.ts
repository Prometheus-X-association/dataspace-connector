import crypto from 'crypto';
import { Request, Response, NextFunction } from 'express';
import { Configuration } from '../../../utils/types/configuration';
import { errorRes } from '../../../libs/api/APIResponse';
import {
    generateBearerTokenForLoginRoutes,
    refreshToken,
    regenerateToken,
} from '../../../libs/jwt';
import { restfulResponse } from '../../../libs/api/RESTfulResponse';

/**
 * Compares two secrets in constant time.
 */
const isSameSecret = (provided: string, expected: unknown): boolean => {
    if (typeof expected !== 'string' || !expected) return false;
    const a = Buffer.from(provided);
    const b = Buffer.from(expected);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
};

/**
 * Login a participant into the connector.
 * Credentials must be non-empty strings; the secret is checked in constant time.
 */
export const login = async (
    req: Request,
    res: Response,
    next: NextFunction
) => {
    try {
        const { serviceKey, secretKey } = req.body ?? {};

        if (
            typeof serviceKey !== 'string' ||
            typeof secretKey !== 'string' ||
            !serviceKey ||
            !secretKey
        )
            return errorRes({
                req,
                res,
                code: 400,
                errorMsg: 'Invalid credentials format',
                message: 'serviceKey and secretKey must be strings',
            });

        const config = await Configuration.findOne({ serviceKey }).lean();

        if (!config || !isSameSecret(secretKey, config.secretKey))
            return errorRes({
                req,
                res,
                code: 404,
                errorMsg: 'Wrong credentials',
                message: 'Wrong credentials',
            });

        const token = await generateBearerTokenForLoginRoutes(
            serviceKey,
            secretKey
        );

        return restfulResponse(res, 200, token);
    } catch (err) {
        next(err);
    }
};

/**
 * Refresh JWT and refresh Token
 */
export const refresh = async (
    req: Request,
    res: Response,
    next: NextFunction
) => {
    try {
        //refresh jwt and refresh from valid jwt or refreshToken
        const token = await refreshToken(req.body.refreshToken);

        return restfulResponse(res, 200, token);
    } catch (err) {
        next(err);
    }
};

/**
 * Refresh JWT and refresh Token
 */
export const regenerate = async (
    req: Request,
    res: Response,
    next: NextFunction
) => {
    try {
        //refresh jwt and refresh from valid jwt or refreshToken
        const token = await regenerateToken(req.body.refreshToken);

        return restfulResponse(res, 200, token);
    } catch (err) {
        next(err);
    }
};
